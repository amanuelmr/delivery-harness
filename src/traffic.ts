// The traffic channel: passes each deliver call to the product's live version.
// - The same request_id twice returns the first answer and calls the app only once,
//   including when the two copies arrive at the same time.
// - A failed attempt (app down, timeout, bad answer) is NOT stored, so Sim Hours' retry
//   with the same request_id gets a fresh attempt. The app's own idempotency keys keep
//   side effects to one.
// - Every answer records the version that served it.

import { db, nowIso } from './db.ts';
import { config } from './config.ts';
import { acquireLive } from './versions.ts';
import { log } from './log.ts';

export interface DeliverInput {
  product_id: string;
  request_id: string;
  kind: string;
  virtual_now?: string;
  payload?: unknown;
}

export interface DeliverResult {
  request_id: string;
  status: 'handled' | 'deferred' | 'rejected';
  served_by_version: string | null;
  summary: string;
}

const STATUSES = new Set(['handled', 'deferred', 'rejected']);
const pending = new Map<string, Promise<DeliverResult>>();

class DeliveryFailure extends Error {}

function storedResult(productId: string, requestId: string): DeliverResult | null {
  const row = db
    .prepare(`SELECT result_json FROM deliveries WHERE product_id = ? AND request_id = ? AND result_json IS NOT NULL`)
    .get(productId, requestId) as { result_json: string } | undefined;
  return row ? (JSON.parse(row.result_json) as DeliverResult) : null;
}

export async function deliver(input: DeliverInput): Promise<DeliverResult> {
  const { request_id, product_id } = input;

  const done = storedResult(product_id, request_id);
  if (done) {
    db.prepare(`UPDATE deliveries SET calls = calls + 1 WHERE product_id = ? AND request_id = ?`).run(product_id, request_id);
    log('deliver.repeat', { request_id, status: done.status, served_by_version: done.served_by_version });
    return done;
  }

  const key = `${product_id}\u0000${request_id}`;
  const running = pending.get(key);
  if (running) {
    log('deliver.repeat_inflight', { request_id });
    return running;
  }

  const p = serve(input).finally(() => pending.delete(key));
  pending.set(key, p);
  return p;
}

function knownProduct(productId: string): boolean {
  try {
    return Boolean(db.prepare(`SELECT 1 FROM products WHERE product_id = ?`).get(productId));
  } catch {
    return true;
  }
}

function noWorld(productId: string): boolean {
  try {
    return Boolean((db.prepare(`SELECT no_world FROM products WHERE product_id = ?`).get(productId) as { no_world?: number } | undefined)?.no_world);
  } catch {
    return false;
  }
}

async function serve(input: DeliverInput): Promise<DeliverResult> {
  const started = Date.now();
  db.prepare(
    `INSERT INTO deliveries (request_id, product_id, kind, virtual_now, payload_json, received_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(product_id, request_id) DO UPDATE SET calls = calls + 1`,
  ).run(input.request_id, input.product_id, input.kind, input.virtual_now ?? null, JSON.stringify(input.payload ?? null), nowIso());

  const slot = acquireLive(input.product_id);
  if (!slot && (noWorld(input.product_id) || !knownProduct(input.product_id))) {
    // Contract check: the order's world was synthetic (or the product was never ordered), so no
    // app exists. Answer with a valid status instead of an error, and act on nothing.
    const result: DeliverResult = { request_id: input.request_id, status: 'rejected', served_by_version: null, summary: 'no app is deployed for this product, so nothing was done' };
    db.prepare(`UPDATE deliveries SET status = ?, summary = ?, result_json = ?, answered_at = ?, latency_ms = ? WHERE product_id = ? AND request_id = ?`).run(
      result.status, result.summary, JSON.stringify(result), nowIso(), Date.now() - started, input.product_id, input.request_id);
    return result;
  }
  if (!slot) {
    log('deliver.no_live_version', { request_id: input.request_id, product_id: input.product_id });
    throw new DeliveryFailure(`no live version for product ${input.product_id}`);
  }

  try {
    const res = await fetch(new URL('/deliver', slot.url), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        request_id: input.request_id,
        kind: input.kind,
        virtual_now: input.virtual_now,
        payload: input.payload,
      }),
      signal: AbortSignal.timeout(config.appTimeoutMs),
    });
    if (!res.ok) throw new DeliveryFailure(`app ${slot.version} answered HTTP ${res.status}`);
    const body = (await res.json()) as { status?: string; summary?: string };
    if (!body.status || !STATUSES.has(body.status)) {
      throw new DeliveryFailure(`app ${slot.version} gave invalid status ${JSON.stringify(body.status)}`);
    }

    const result: DeliverResult = {
      request_id: input.request_id,
      status: body.status as DeliverResult['status'],
      served_by_version: slot.version,
      summary: String(body.summary ?? '').slice(0, 2000),
    };
    const latency = Date.now() - started;
    db.prepare(
      `UPDATE deliveries SET status = ?, served_by_version = ?, summary = ?, result_json = ?, answered_at = ?, latency_ms = ?
       WHERE product_id = ? AND request_id = ?`,
    ).run(result.status, result.served_by_version, result.summary, JSON.stringify(result), nowIso(), latency, input.product_id, input.request_id);
    log('deliver.answered', { request_id: input.request_id, status: result.status, version: slot.version, latency_ms: latency });
    return result;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    log('deliver.failed', { request_id: input.request_id, version: slot.version, error: msg });
    throw e instanceof DeliveryFailure ? e : new DeliveryFailure(`app ${slot.version} failed: ${msg}`);
  } finally {
    slot.release();
  }
}
