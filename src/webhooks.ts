// World -> app webhooks (approval.decided, refund.settled), from either transport:
//   HTTPS: POST /webhooks/<product_id>, signed with world.webhook_secret (Standard Webhooks)
//   Relay: an inbox item of kind "webhook"
// Each one becomes a delivery to the product's live version through the traffic channel,
// with request_id "wh:<webhook-id>", so a retried webhook is answered once and the delivery is
// recorded with the version that served it, like any other.

import { db } from './db.ts';
import { log } from './log.ts';
import { deliver, type DeliverResult } from './traffic.ts';

export interface Envelope {
  type: string;
  timestamp?: string;
  data?: Record<string, unknown>;
}

/** The world (with webhook_secret) of the latest order for a product. */
export function worldOf(productId: string): Record<string, any> | null {
  const row = db.prepare(`SELECT world_json FROM orders WHERE product_id = ? ORDER BY created_at DESC LIMIT 1`).get(productId) as
    | { world_json: string }
    | undefined;
  return row ? JSON.parse(row.world_json) : null;
}

/** Which product a run's webhook is for: the product of that run's orders, else the only live one. */
export function productForRun(runId: string | undefined): string | null {
  if (runId) {
    const r = db.prepare(`SELECT product_id FROM orders WHERE run_id = ? ORDER BY created_at DESC LIMIT 1`).get(runId) as { product_id: string } | undefined;
    if (r) return r.product_id;
  }
  const live = db.prepare(`SELECT product_id FROM products WHERE live_version IS NOT NULL ORDER BY created_at DESC`).all() as { product_id: string }[];
  return live.length ? live[0].product_id : null;
}

export async function handleWorldWebhook(productId: string, webhookId: string, envelope: Envelope): Promise<DeliverResult> {
  const kind = String(envelope.type ?? 'webhook');
  log('webhook.received', { product_id: productId, webhook_id: webhookId, type: kind });
  return deliver({
    product_id: productId,
    request_id: `wh:${webhookId}`,
    kind,
    virtual_now: envelope.timestamp,
    payload: { ...(envelope.data ?? {}), webhook_id: webhookId },
  });
}
