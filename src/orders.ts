// Orders from Sim Hours: submit_order and order_status.
// submit_order must answer within 10 s, so it only records the order and starts the
// pipeline in the background. The same order_id twice is one order.

import { createHash } from 'node:crypto';
import { existsSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { config } from './config.ts';
import { db, nowIso } from './db.ts';
import { ensureProduct } from './versions.ts';
import { log } from './log.ts';

export type OrderState = 'queued' | 'discovering' | 'building' | 'testing' | 'deploying' | 'live' | 'failed';

export interface World {
  mcp_url: string;
  factory_token: string;
  app_token: string;
  expires_at?: string;
  [k: string]: unknown;
}

export interface SubmitOrderInput {
  order_id: string;
  run_id: string;
  kind: string; // new_product | change
  product_id?: string;
  client_name?: string;
  request_text: string;
  world: World;
  virtual_now?: string;
  model_gateway?: unknown;
}

export interface OrderRow {
  order_id: string;
  run_id: string;
  kind: string;
  product_id: string;
  client_name: string | null;
  request_text: string;
  world_json: string;
  virtual_now: string | null;
  model_gateway_json: string | null;
  state: OrderState;
  stage: string | null;
  note: string | null;
  release_json: string | null;
}

export type Pipeline = (order: OrderRow) => Promise<void>;

let pipeline: Pipeline = async (order) => {
  updateOrder(order.order_id, { note: 'no build pipeline installed yet' });
};

export function setPipeline(p: Pipeline): void {
  pipeline = p;
}

function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'product';
}

/** Deterministic, so a repeated order maps to the same product; the run is part of it,
 *  because Sim Hours reuses order ids (check-order-1) across runs and each run is a fresh world. */
function newProductId(clientName: string | undefined, orderId: string, runId: string): string {
  const h = createHash('sha256').update(`${runId}\u0000${orderId}`).digest('hex').slice(0, 6);
  return `${slug(clientName ?? 'product')}-${h}`;
}

export function getOrder(orderId: string): OrderRow | undefined {
  return db.prepare(`SELECT * FROM orders WHERE order_id = ?`).get(orderId) as OrderRow | undefined;
}

export function updateOrder(
  orderId: string,
  patch: Partial<Pick<OrderRow, 'state' | 'stage' | 'note'>> & { release?: unknown },
): void {
  const cur = getOrder(orderId);
  if (!cur) return;
  db.prepare(
    `UPDATE orders SET state = ?, stage = ?, note = ?, release_json = ?, updated_at = ? WHERE order_id = ?`,
  ).run(
    patch.state ?? cur.state,
    patch.stage !== undefined ? patch.stage : cur.stage,
    patch.note !== undefined ? patch.note : cur.note,
    patch.release !== undefined ? JSON.stringify(patch.release) : cur.release_json,
    nowIso(),
    orderId,
  );
  if (patch.state && patch.state !== cur.state) log('order.state', { order_id: orderId, from: cur.state, to: patch.state });
}

/** A new run reused this order id: keep the old run's order under `<order_id>@<run_id>` and start over. */
function archiveOrder(old: OrderRow): void {
  const archived = `${old.order_id}@${old.run_id}`;
  db.prepare(`UPDATE orders SET order_id = ? WHERE order_id = ?`).run(archived, old.order_id);
  const dir = join(config.dataDir, 'orders', old.order_id);
  const to = join(config.dataDir, 'orders', archived);
  try {
    if (existsSync(dir) && !existsSync(to)) renameSync(dir, to);
  } catch (e) {
    log('order.archive_dir_failed', { order_id: old.order_id, error: (e as Error).message });
  }
  log('order.archived', { order_id: old.order_id, run_id: old.run_id, as: archived });
}

export function submitOrder(input: SubmitOrderInput): { accepted: boolean; product_id: string; message: string } {
  let existing = getOrder(input.order_id);
  if (existing && input.run_id && existing.run_id !== input.run_id) {
    archiveOrder(existing);
    existing = undefined;
  }
  if (existing) {
    return { accepted: true, product_id: existing.product_id, message: `order already received; state ${existing.state}` };
  }

  let productId: string;
  if (input.kind === 'change') {
    if (!input.product_id) return { accepted: false, product_id: '', message: 'change order needs product_id' };
    productId = input.product_id;
  } else if (input.kind === 'new_product') {
    productId = newProductId(input.client_name, input.order_id, input.run_id);
  } else {
    return { accepted: false, product_id: '', message: `unknown kind ${input.kind}` };
  }

  const now = nowIso();
  db.prepare(
    `INSERT INTO orders (order_id, run_id, kind, product_id, client_name, request_text, world_json, virtual_now,
       model_gateway_json, state, stage, note, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', NULL, NULL, ?, ?)
     ON CONFLICT(order_id) DO NOTHING`,
  ).run(
    input.order_id,
    input.run_id,
    input.kind,
    productId,
    input.client_name ?? null,
    input.request_text,
    JSON.stringify(input.world),
    input.virtual_now ?? null,
    input.model_gateway ? JSON.stringify(input.model_gateway) : null,
    now,
    now,
  );
  ensureProduct(productId, input.client_name ?? null, input.run_id);
  log('order.received', { order_id: input.order_id, run_id: input.run_id, kind: input.kind, product_id: productId });

  const order = getOrder(input.order_id)!;
  setImmediate(() => {
    pipeline(order).catch((e) => {
      const msg = e instanceof Error ? e.message : String(e);
      log('order.pipeline_error', { order_id: order.order_id, error: msg });
      updateOrder(order.order_id, { state: 'failed', note: msg.slice(0, 500) });
    });
  });

  return { accepted: true, product_id: productId, message: 'order accepted; working in the background' };
}

export function orderStatus(orderId: string): {
  order_id: string;
  state: OrderState;
  stage: string | null;
  note: string | null;
  release?: string;
} {
  const o = getOrder(orderId);
  if (!o) return { order_id: orderId, state: 'failed', stage: null, note: 'no such order' };
  const rel = o.release_json ? JSON.parse(o.release_json) : null;
  const release = typeof rel === 'string' ? rel : rel?.version ? String(rel.version) : undefined;
  return {
    order_id: o.order_id,
    state: o.state,
    stage: o.stage,
    note: o.note,
    // The contract wants the release as a version string ("1.0.0"), not an object.
    ...(release ? { release } : {}),
  };
}
