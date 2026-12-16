// Exactly-once side effects.
// Each world call that changes something has a key derived from WHAT it does
// (ticket, action, line), never from the request that triggered it. So a retried delivery,
// a duplicate approval event, a re-sent request under a new id, or the same ticket handled
// by two versions during a switch all map to the same key.
// Two layers: the shared journal here (skip if already done), and the world's own
// idempotency_key (the world refuses a second act even if the journal was lost).

import type { Store } from './store.ts';
import type { World } from './world.ts';
import { log } from './log.ts';

export function effects(store: Store, world: World, version: string) {
  const { db, now } = store;

  async function waitForOther(key: string, ms: number): Promise<any | undefined> {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      const r = db.prepare(`SELECT status, result_json FROM effects WHERE key = ?`).get(key) as any;
      if (r?.status === 'done') return JSON.parse(r.result_json);
      if (!r || r.status === 'failed') return undefined;
      await new Promise((res) => setTimeout(res, 200));
    }
    return undefined;
  }

  return {
    /** Run `tool` once for `key`. Later calls with the same key return the first result. */
    async once(key: string, tool: string, args: Record<string, unknown>): Promise<any> {
      const fullArgs = { ...args, idempotency_key: key };
      const ins = db
        .prepare(
          `INSERT OR IGNORE INTO effects (key, tool, args_json, status, version, created_at, updated_at) VALUES (?, ?, ?, 'pending', ?, ?, ?)`,
        )
        .run(key, tool, JSON.stringify(fullArgs), version, now(), now());

      if (Number(ins.changes) === 0) {
        const r = db.prepare(`SELECT status, result_json FROM effects WHERE key = ?`).get(key) as any;
        if (r.status === 'done') {
          log('effect.skip_done', { key, tool });
          return JSON.parse(r.result_json);
        }
        if (r.status === 'pending') {
          // Someone else (another version or a concurrent duplicate) is doing it right now.
          const other = await waitForOther(key, 15_000);
          if (other !== undefined) return other;
        }
        db.prepare(`UPDATE effects SET status = 'pending', version = ?, updated_at = ? WHERE key = ?`).run(version, now(), key);
      }

      try {
        const result = await world.call(tool, fullArgs);
        db.prepare(`UPDATE effects SET status = 'done', result_json = ?, updated_at = ? WHERE key = ?`).run(
          JSON.stringify(result ?? null),
          now(),
          key,
        );
        log('effect.done', { key, tool });
        return result;
      } catch (e) {
        db.prepare(`UPDATE effects SET status = 'failed', result_json = ?, updated_at = ? WHERE key = ?`).run(
          JSON.stringify({ error: (e as Error).message }),
          now(),
          key,
        );
        throw e;
      }
    },

    done(key: string): boolean {
      const r = db.prepare(`SELECT status FROM effects WHERE key = ?`).get(key) as any;
      return r?.status === 'done';
    },
  };
}

export type Effects = ReturnType<typeof effects>;
