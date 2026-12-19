// Generic app runtime: one process per product version.
//   GET  /health   -> 200 when ready
//   POST /deliver  -> { status: handled | deferred | rejected, summary }
// A product supplies handlers; the runtime supplies the world client with retries,
// exactly-once effects, shared state, the model config, deadlines and a background
// queue for work that could not finish in time (answered `deferred`, finished later).

import { createServer } from 'node:http';
import { effects, type Effects } from './effects.ts';
import { openStore, type Store } from './store.ts';
import { McpWorld, NotYetError, WorldError, withRetry, type World } from './world.ts';
import { llmConfigFromEnv, type LlmConfig } from './llm.ts';
import { log } from './log.ts';

export interface Delivery {
  request_id: string;
  kind: string;
  virtual_now?: string;
  payload?: any;
}

export interface Result {
  status: 'handled' | 'deferred' | 'rejected';
  summary: string;
}

export interface Ctx {
  world: World; // retried, deadline-bound
  fx: Effects;
  store: Store;
  version: string;
  llm: LlmConfig | null;
  deadline: number; // epoch ms; stop starting new work after this
}

export interface Product {
  name: string;
  /** Tool names that may differ between docs and the live world; the world client picks the one tools/list shows. */
  toolAliases?: string[][];
  handle(d: Delivery, ctx: Ctx): Promise<Result>;
  /** Last resort when a handler fails unexpectedly: e.g. hand the ticket to a person. */
  fallback?(d: Delivery, ctx: Ctx, error: Error): Promise<Result>;
}

export interface Runtime {
  deliver(d: Delivery): Promise<Result>;
  runJobs(): Promise<number>;
  /** Resolves when every delivery still working in the background has finished (tests, shutdown). */
  settle(): Promise<void>;
  store: Store;
}

export function createRuntime(opts: {
  product: Product;
  version: string;
  world: World;
  store: Store;
  llm: LlmConfig | null;
  budgetMs: number;
  jobBudgetMs?: number;
  /** Answer `deferred` after this long and keep working in the background (slow world). Default: no early answer. */
  answerMs?: number;
}): Runtime {
  const { product, version, store, llm } = opts;

  function ctxFor(budgetMs: number): Ctx {
    const deadline = Date.now() + budgetMs;
    const world = withRetry(opts.world, () => deadline);
    return { world, fx: effects(store, world, version), store, version, llm, deadline };
  }

  function enqueue(d: Delivery, err: string): void {
    store.db
      .prepare(
        `INSERT INTO jobs (request_id, delivery_json, attempts, next_at, state, last_error) VALUES (?, ?, 0, ?, 'pending', ?)
         ON CONFLICT(request_id) DO UPDATE SET state = 'pending', last_error = excluded.last_error`,
      )
      .run(d.request_id, JSON.stringify(d), Date.now() + 5_000, err);
  }

  async function run(d: Delivery, budgetMs: number): Promise<Result> {
    const ctx = ctxFor(budgetMs);
    try {
      return await product.handle(d, ctx);
    } catch (e) {
      const err = e as Error;
      if (err instanceof NotYetError) throw err;
      // A world outage is not a reason to give the ticket away: defer it and finish it properly later.
      if (err instanceof WorldError && err.retryable) {
        log('app.world_unavailable', { request_id: d.request_id, kind: d.kind, error: err.message.slice(0, 200) });
        throw err;
      }
      log('app.handler_error', { request_id: d.request_id, kind: d.kind, error: err.message, stack: err.stack?.split('\n').slice(0, 4).join(' | ') });
      if (product.fallback) {
        try {
          return await product.fallback(d, ctxFor(Math.min(budgetMs, 20_000)), err);
        } catch (e2) {
          if (e2 instanceof NotYetError) throw e2;
          log('app.fallback_error', { request_id: d.request_id, error: (e2 as Error).message });
        }
      }
      throw err;
    }
  }

  async function work(d: Delivery): Promise<Result> {
    try {
      return await run(d, opts.budgetMs);
    } catch (e) {
      // The world still failing after the handler and its fallback: accept and finish later, never a 500.
      if (e instanceof NotYetError || (e instanceof WorldError && e.retryable)) {
        enqueue(d, e.message);
        log('app.deferred', { request_id: d.request_id, reason: e.message });
        return { status: 'deferred', summary: `Accepted; a service is unavailable, finishing later (${e.message.slice(0, 120)}).` };
      }
      throw e;
    }
  }

  // Work still running per ticket (or per request when there is no ticket). A re-send of a ticket that is
  // still being worked on joins that work instead of starting it again, so both get the same answer.
  const inflight = new Map<string, Promise<Result>>();
  const workKey = (d: Delivery) => (d.payload?.ticket_id ? `${d.kind}:ticket:${d.payload.ticket_id}` : `req:${d.request_id}`);
  const STILL_WORKING: Result = { status: 'deferred', summary: 'Accepted; our services are slow right now, finishing in the background.' };

  return {
    store,
    async deliver(d) {
      const key = workKey(d);
      let p = inflight.get(key);
      if (p) log('app.joined_inflight', { request_id: d.request_id, key });
      else {
        p = work(d);
        inflight.set(key, p);
        void p.then(
          (r) => {
            inflight.delete(key);
            log('app.work_done', { request_id: d.request_id, status: r.status, summary: r.summary.slice(0, 200) });
          },
          (e) => {
            inflight.delete(key);
            log('app.work_failed', { request_id: d.request_id, error: (e as Error).message });
          },
        );
      }
      if (!opts.answerMs) return p;
      // A slow world must not make us miss the answer window: answer `deferred` and keep working.
      let timer: NodeJS.Timeout | undefined;
      const early = new Promise<'early'>((ok) => (timer = setTimeout(() => ok('early'), opts.answerMs)));
      const first = await Promise.race([p, early]).finally(() => clearTimeout(timer));
      if (first !== 'early') return first;
      log('app.answered_early', { request_id: d.request_id, after_ms: opts.answerMs });
      return STILL_WORKING;
    },
    async settle() {
      while (inflight.size) await Promise.allSettled([...inflight.values()]);
    },
    async runJobs() {
      const due = store.db
        .prepare(`SELECT request_id, delivery_json, attempts FROM jobs WHERE state = 'pending' AND next_at <= ? ORDER BY next_at LIMIT 20`)
        .all(Date.now()) as any[];
      for (const j of due) {
        const d = JSON.parse(j.delivery_json) as Delivery;
        try {
          const r = await run(d, opts.jobBudgetMs ?? 60_000);
          store.db.prepare(`UPDATE jobs SET state = 'done', attempts = attempts + 1 WHERE request_id = ?`).run(j.request_id);
          log('app.job_done', { request_id: j.request_id, status: r.status, summary: r.summary });
        } catch (e) {
          const retry = (e instanceof NotYetError || (e instanceof WorldError && e.retryable)) && j.attempts < 30;
          store.db
            .prepare(`UPDATE jobs SET state = ?, attempts = attempts + 1, next_at = ?, last_error = ? WHERE request_id = ?`)
            .run(retry ? 'pending' : 'failed', Date.now() + Math.min(60_000, 5_000 * 2 ** j.attempts), (e as Error).message, j.request_id);
          log(retry ? 'app.job_retry' : 'app.job_failed', { request_id: j.request_id, error: (e as Error).message });
        }
      }
      return due.length;
    },
  };
}

/** Starts the HTTP server for a product version, configured from the environment. */
export function startApp(product: Product): void {
  const env = process.env;
  const port = Number(env.PORT ?? 9100);
  const version = env.APP_VERSION ?? 'dev';
  const worldUrl = env.WORLD_MCP_URL;
  const token = env.WORLD_APP_TOKEN;
  if (!worldUrl || !token) throw new Error('WORLD_MCP_URL and WORLD_APP_TOKEN are required');

  const rt = createRuntime({
    product,
    version,
    world: new McpWorld(worldUrl, token, { aliases: product.toolAliases }),
    store: openStore(env.STATE_DB ?? './data/state.sqlite'),
    llm: llmConfigFromEnv(),
    // How long a delivery keeps retrying a failing world before it is queued as a background job.
    // World calls can take ~20 s each when Sim Hours is slow, so this is generous...
    budgetMs: Number(env.DELIVERY_BUDGET_MS ?? 120_000),
    // ...while the answer itself goes back within 15 s (`deferred` if the work is not done yet),
    // well inside Sim Hours' answer window even for a re-offered delivery.
    answerMs: Number(env.DELIVERY_ANSWER_MS ?? 15_000),
  });

  let jobsBusy = false;
  setInterval(() => {
    if (jobsBusy) return;
    jobsBusy = true;
    rt.runJobs().finally(() => (jobsBusy = false));
  }, 5_000).unref();

  createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return void res.end(JSON.stringify({ ok: true, product: product.name, version }));
    }
    if (req.method !== 'POST' || req.url !== '/deliver') {
      res.writeHead(404);
      return void res.end();
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    try {
      const d = JSON.parse(body) as Delivery;
      const r = await rt.deliver(d);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(r));
    } catch (e) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: (e as Error).message }));
    }
  }).listen(port, '127.0.0.1', () => log('app.listening', { product: product.name, version, port }));
}
