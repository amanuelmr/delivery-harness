// Talking to the scenario world (help desk, payments, team chat) over MCP.
// - Transient errors (503, timeouts, rate limits) are retried with backoff, within the delivery's deadline.
// - Every call that changes something carries an idempotency_key (see effects.ts).

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { log } from './log.ts';

export interface World {
  call(tool: string, args: Record<string, unknown>): Promise<any>;
}

export class WorldError extends Error {
  readonly retryable: boolean;
  readonly tool: string;
  constructor(tool: string, message: string, retryable: boolean) {
    super(`${tool}: ${message}`);
    this.tool = tool;
    this.retryable = retryable;
  }
}

/** Raised when a step could not finish before the deadline; the app answers `deferred` and retries later. */
export class NotYetError extends Error {}

const TRANSIENT = /\b(408|425|429|500|502|503|504)\b|unavailable|timed? ?out|temporar|try again|ECONNRESET|ECONNREFUSED|fetch failed|socket hang up|MCP error (0|-3200\d)\b|"code":"internal"/i;
export const isTransient = (msg: string): boolean => TRANSIENT.test(msg);

export function parseResult(tool: string, r: any): any {
  const text: string = (r?.content ?? []).filter((c: any) => c?.type === 'text').map((c: any) => c.text).join('\n');
  if (r?.isError) throw new WorldError(tool, text || 'tool error', isTransient(text));
  let body: any;
  if (r?.structuredContent !== undefined) body = r.structuredContent;
  else {
    try {
      body = JSON.parse(text);
    } catch {
      return text;
    }
  }
  return unwrap(tool, body);
}

/**
 * Sim Hours services answer in an envelope: {ok, data: {status, replayed, response, tool}, error, grade}.
 * The app wants the response itself; a refused call (ok false) is an error.
 */
export function unwrap(tool: string, body: any): any {
  if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.ok !== 'boolean' || !('data' in body || 'error' in body)) return body;
  if (body.ok === false) {
    const msg = JSON.stringify(body.error ?? 'refused');
    throw new WorldError(tool, msg, isTransient(msg));
  }
  const d = body.data;
  if (d && typeof d === 'object' && !Array.isArray(d) && 'response' in d && ('tool' in d || 'replayed' in d)) {
    // An injected outage comes back as ok:true with data.status "unavailable" and an error body
    // ({error: "service_unavailable", status: 503}). It did not happen: retry with the same key.
    // Business errors (data.status "error", e.g. out_of_stock) are returned for the app to read.
    const r = d.response;
    const code = r && typeof r === 'object' ? Number((r as any).status) : NaN;
    if (d.status === 'unavailable' || (r && typeof r === 'object' && typeof (r as any).error === 'string' && code >= 500)) {
      throw new WorldError(tool, `${JSON.stringify(r ?? d.status)} (unavailable)`, true);
    }
    return r;
  }
  return d;
}

interface ToolInfo {
  props: Set<string> | null; // argument names the schema lists, if it lists any
  enums: Map<string, string[]>; // argument name -> the values its schema allows, when it lists them
}

// When a schema allows only some values (e.g. ticket status open|pending|solved|closed) and ours
// is not one of them, the first allowed synonym is sent instead. Our words describe intent;
// the world's list says how it spells them.
const SYNONYMS: Record<string, string[]> = {
  with_person: ['with_person', 'escalated', 'pending', 'open'],
  waiting_on_customer: ['waiting_on_customer', 'pending_customer', 'pending', 'open'],
  pending: ['pending', 'open'],
  solved: ['solved', 'resolved', 'closed'],
  resolved: ['resolved', 'solved', 'closed'],
  closed: ['closed', 'solved'],
};

export function fitEnum(value: unknown, allowed: string[] | undefined): unknown {
  if (!allowed?.length || typeof value !== 'string' || allowed.includes(value)) return value;
  const pick = (SYNONYMS[value] ?? []).find((v) => allowed.includes(v));
  return pick ?? value;
}

/**
 * MCP client for the world. The token goes in the Authorization header.
 * On connect it reads tools/list, so it can (1) use the world's real name when a tool goes by
 * another name in the docs (alias groups, e.g. payments_refund / payments_refund_line), and
 * (2) send only the arguments the tool's schema lists, since world schemas may be strict.
 */
export class McpWorld implements World {
  private client: Client | null = null;
  private connecting: Promise<Client> | null = null;
  private readonly url: string;
  private readonly token: string;
  private readonly aliases: string[][];
  private tools: Map<string, ToolInfo> | null = null;
  constructor(url: string, token: string, opts: { aliases?: string[][] } = {}) {
    this.url = url;
    this.token = token;
    this.aliases = opts.aliases ?? [];
  }

  /** The world's tools as tools/list gave them (null until connected or if listing failed). */
  async listTools(): Promise<{ name: string; inputSchema?: unknown; description?: string }[] | null> {
    const c = await this.connect();
    try {
      const r = await c.listTools();
      return r.tools as any;
    } catch {
      return null;
    }
  }

  private async loadTools(c: Client): Promise<void> {
    try {
      const r = await c.listTools();
      this.tools = new Map(
        r.tools.map((t: any) => {
          const properties = t.inputSchema?.properties ?? {};
          const props = new Set(Object.keys(properties));
          const enums = new Map<string, string[]>();
          for (const [k, v] of Object.entries<any>(properties)) {
            if (Array.isArray(v?.enum) && v.enum.every((x: unknown) => typeof x === 'string')) enums.set(k, v.enum);
          }
          return [t.name, { props: props.size ? props : null, enums }];
        }),
      );
      log('world.tools', { count: this.tools.size, names: [...this.tools.keys()] });
    } catch (e) {
      log('world.tools_unavailable', { error: (e as Error).message });
    }
  }

  private resolve(tool: string): string {
    if (!this.tools || this.tools.has(tool)) return tool;
    const group = this.aliases.find((g) => g.includes(tool));
    const real = group?.find((n) => this.tools!.has(n));
    return real ?? tool;
  }

  private fitArgs(tool: string, args: Record<string, unknown>): Record<string, unknown> {
    const info = this.tools?.get(tool);
    const props = info?.props;
    if (!props) return args;
    const out: Record<string, unknown> = {};
    const dropped: string[] = [];
    for (const [k, v] of Object.entries(args)) {
      if (!props.has(k)) {
        if (v !== undefined) dropped.push(k);
        continue;
      }
      const fitted = fitEnum(v, info.enums.get(k));
      if (fitted !== v) log('world.arg_mapped', { tool, arg: k, from: v, to: fitted });
      out[k] = fitted;
    }
    if (dropped.length) log('world.args_dropped', { tool, dropped });
    return out;
  }

  private async connect(): Promise<Client> {
    if (this.client) return this.client;
    if (!this.connecting) {
      this.connecting = (async () => {
        const c = new Client({ name: 'halden-app', version: '1' });
        await c.connect(
          new StreamableHTTPClientTransport(new URL(this.url), {
            requestInit: { headers: { authorization: `Bearer ${this.token}` } },
          }),
        );
        if (!this.tools) await this.loadTools(c);
        this.client = c;
        return c;
      })().finally(() => {
        this.connecting = null;
      });
    }
    return this.connecting;
  }

  async call(tool: string, args: Record<string, unknown>): Promise<any> {
    let c: Client;
    try {
      c = await this.connect();
    } catch (e) {
      throw new WorldError(tool, `connect failed: ${(e as Error).message}`, true);
    }
    const name = this.resolve(tool);
    try {
      // A world call that hangs must not eat the whole delivery: give up after CALL_TIMEOUT_MS and retry
      // (same idempotency key, so a change that did go through is not made twice).
      return parseResult(tool, await c.callTool({ name, arguments: this.fitArgs(name, args) }, undefined, { timeout: CALL_TIMEOUT_MS }));
    } catch (e) {
      if (e instanceof WorldError) throw e;
      const msg = (e as Error).message ?? String(e);
      if (/session|not connected|closed/i.test(msg)) this.client = null;
      throw new WorldError(tool, msg, isTransient(msg) || /session|not connected|closed/i.test(msg));
    }
  }
}

// Sim Hours world calls can take ~20 s when a server is overloaded: allow them to finish.
const CALL_TIMEOUT_MS = Number(process.env.WORLD_CALL_TIMEOUT_MS ?? 45_000);

/** Wraps a world with retry and backoff that never runs past `deadline` (epoch ms). */
export function withRetry(world: World, deadline: () => number): World {
  return {
    async call(tool, args) {
      let delay = 300;
      for (let attempt = 1; ; attempt++) {
        try {
          return await world.call(tool, args);
        } catch (e) {
          const retryable = e instanceof WorldError ? e.retryable : isTransient(String((e as Error).message));
          if (!retryable) throw e;
          if (Date.now() + delay > deadline()) {
            log('world.give_up', { tool, attempt, error: (e as Error).message });
            throw new NotYetError(`${tool} still failing after ${attempt} attempts: ${(e as Error).message}`);
          }
          log('world.retry', { tool, attempt, delay_ms: delay, error: (e as Error).message });
          await new Promise((r) => setTimeout(r, delay));
          delay = Math.min(delay * 2, 5000);
        }
      }
    },
  };
}
