// Which versions of each product exist, which one is live, and how many deliveries each is serving.
// The live pointer is read once per delivery, so a switch never splits one request across versions:
// a delivery that started on v1 finishes on v1, and the next one goes to v2 (blue-green).

import { db, nowIso } from './db.ts';
import { config } from './config.ts';

export interface VersionRow {
  product_id: string;
  version: string;
  url: string;
  commit_sha: string | null;
  state: string;
  created_at: string;
  live_at: string | null;
}

const inflight = new Map<string, number>(); // key `${product}@${version}`
const drainWaiters = new Map<string, Array<() => void>>();
const key = (p: string, v: string) => `${p}@${v}`;

export function ensureProduct(productId: string, clientName: string | null, runId: string | null): void {
  db.prepare(
    `INSERT INTO products (product_id, client_name, run_id, created_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(product_id) DO NOTHING`,
  ).run(productId, clientName, runId, nowIso());
}

export function getProduct(productId: string): { product_id: string; live_version: string | null } | undefined {
  return db.prepare(`SELECT product_id, live_version FROM products WHERE product_id = ?`).get(productId) as
    | { product_id: string; live_version: string | null }
    | undefined;
}

export function getVersion(productId: string, version: string): VersionRow | undefined {
  return db.prepare(`SELECT * FROM versions WHERE product_id = ? AND version = ?`).get(productId, version) as
    | VersionRow
    | undefined;
}

export function listVersions(productId?: string): VersionRow[] {
  return (
    productId
      ? db.prepare(`SELECT * FROM versions WHERE product_id = ? ORDER BY created_at`).all(productId)
      : db.prepare(`SELECT * FROM versions ORDER BY product_id, created_at`).all()
  ) as unknown as VersionRow[];
}

export function registerVersion(productId: string, version: string, url: string, commitSha: string | null): void {
  db.prepare(
    `INSERT INTO versions (product_id, version, url, commit_sha, state, created_at) VALUES (?, ?, ?, ?, 'starting', ?)
     ON CONFLICT(product_id, version) DO UPDATE SET url = excluded.url, commit_sha = excluded.commit_sha, state = 'starting'`,
  ).run(productId, version, url, commitSha, nowIso());
}

function setState(productId: string, version: string, state: string): void {
  db.prepare(`UPDATE versions SET state = ? WHERE product_id = ? AND version = ?`).run(state, productId, version);
}

export async function checkHealth(url: string): Promise<boolean> {
  try {
    const res = await fetch(new URL('/health', url), { signal: AbortSignal.timeout(config.healthTimeoutMs) });
    return res.ok;
  } catch {
    return false;
  }
}

/** Wait until a version answers /health, up to `timeoutMs`. Marks it healthy or failed. */
export async function waitHealthy(productId: string, version: string, timeoutMs = 30_000): Promise<boolean> {
  const row = getVersion(productId, version);
  if (!row) throw new Error(`unknown version ${productId}@${version}`);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await checkHealth(row.url)) {
      setState(productId, version, 'healthy');
      return true;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  setState(productId, version, 'failed');
  return false;
}

/**
 * Point traffic at `version`. Refuses unless the version is healthy right now.
 * Returns the previous live version (now draining), if any.
 */
export async function switchLive(productId: string, version: string): Promise<{ previous: string | null }> {
  const row = getVersion(productId, version);
  if (!row) throw new Error(`unknown version ${productId}@${version}`);
  if (!(await checkHealth(row.url))) throw new Error(`${productId}@${version} is not healthy; not switching`);

  const product = getProduct(productId);
  const previous = product?.live_version ?? null;
  if (previous === version) return { previous: null };

  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(`UPDATE products SET live_version = ? WHERE product_id = ?`).run(version, productId);
    db.prepare(`UPDATE versions SET state = 'live', live_at = ? WHERE product_id = ? AND version = ?`).run(
      nowIso(),
      productId,
      version,
    );
    if (previous) setState(productId, previous, 'draining');
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return { previous };
}

/** Take a slot on the product's live version. Call release() when the delivery is answered. */
export function acquireLive(productId: string): { version: string; url: string; release: () => void } | null {
  const product = getProduct(productId);
  if (!product?.live_version) return null;
  const row = getVersion(productId, product.live_version);
  if (!row) return null;
  const k = key(productId, row.version);
  inflight.set(k, (inflight.get(k) ?? 0) + 1);
  let released = false;
  return {
    version: row.version,
    url: row.url,
    release: () => {
      if (released) return;
      released = true;
      const n = (inflight.get(k) ?? 1) - 1;
      inflight.set(k, n);
      if (n <= 0) {
        for (const w of drainWaiters.get(k) ?? []) w();
        drainWaiters.delete(k);
      }
    },
  };
}

export function inflightCount(productId: string, version: string): number {
  return inflight.get(key(productId, version)) ?? 0;
}

/** Resolves once no delivery is still being served by this version. */
export function waitDrained(productId: string, version: string): Promise<void> {
  const k = key(productId, version);
  if ((inflight.get(k) ?? 0) <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const list = drainWaiters.get(k) ?? [];
    list.push(resolve);
    drainWaiters.set(k, list);
  });
}

export function markStopped(productId: string, version: string): void {
  setState(productId, version, 'stopped');
}
