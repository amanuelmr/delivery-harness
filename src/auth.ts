// Checks that an HTTPS call came from Sim Hours and is fresh (Standard Webhooks).
// Sim Hours sends:
//   webhook-id:        unique per message; a retry re-sends the same id with a new timestamp
//   webhook-timestamp: unix seconds
//   webhook-signature: "v1,<base64 HMAC-SHA256 of "{id}.{timestamp}.{raw body}">" (space-separated if several)
// keyed with the registration secret "whsec_<base64 key>". The same scheme signs the world's
// outbound webhooks (approval.decided, refund.settled) with world.webhook_secret.
// Over the Relay transport nothing is signed: the relay connection itself is authenticated.

import { createHmac, timingSafeEqual } from 'node:crypto';

export type AuthResult = { ok: true; webhookId: string } | { ok: false; reason: string };

function keyBytes(secret: string): Buffer {
  return secret.startsWith('whsec_') ? Buffer.from(secret.slice(6), 'base64') : Buffer.from(secret, 'utf8');
}

export function sign(secret: string, id: string, timestamp: number | string, rawBody: string | Buffer): string {
  return createHmac('sha256', keyBytes(secret)).update(`${id}.${timestamp}.`).update(rawBody).digest('base64');
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

export function verifyWebhook(opts: {
  secret: string;
  id: string | undefined;
  timestamp: string | undefined;
  signature: string | undefined;
  rawBody: Buffer;
  toleranceSec: number;
  nowSec?: number;
}): AuthResult {
  const { secret, id, timestamp, signature, rawBody, toleranceSec } = opts;
  if (!id || !timestamp || !signature) return { ok: false, reason: 'missing webhook-id, webhook-timestamp or webhook-signature' };
  const t = Number.parseInt(timestamp, 10);
  if (!Number.isFinite(t)) return { ok: false, reason: 'bad webhook-timestamp' };
  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000);
  if (Math.abs(nowSec - t) > toleranceSec) return { ok: false, reason: 'timestamp more than 5 minutes off' };

  const expected = sign(secret, id, timestamp, rawBody);
  const given = signature
    .split(' ')
    .map((s) => s.trim())
    .filter((s) => s.startsWith('v1,'))
    .map((s) => s.slice(3));
  if (!given.some((g) => safeEqual(g, expected))) return { ok: false, reason: 'signature mismatch' };
  return { ok: true, webhookId: id };
}

/** Headers for a signed request, for tests and for our own signed calls. */
export function signedHeaders(secret: string, id: string, rawBody: string, nowSec = Math.floor(Date.now() / 1000)): Record<string, string> {
  return { 'webhook-id': id, 'webhook-timestamp': String(nowSec), 'webhook-signature': `v1,${sign(secret, id, nowSec, rawBody)}` };
}
