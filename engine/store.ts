// Product state shared by every running version of one product (one SQLite file, WAL mode).
// Shared on purpose: an approval requested by v1 can be decided after traffic moved to v2,
// and both versions must see the same record of which side effects already happened.

import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export type Store = ReturnType<typeof openStore>;

export function openStore(path: string) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS effects (
      key TEXT PRIMARY KEY, tool TEXT NOT NULL, args_json TEXT NOT NULL,
      status TEXT NOT NULL, result_json TEXT, version TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS approvals (
      approval_id TEXT PRIMARY KEY, ticket_id TEXT NOT NULL, plan_json TEXT NOT NULL,
      state TEXT NOT NULL, event_id TEXT, created_at TEXT NOT NULL, decided_at TEXT);
    CREATE TABLE IF NOT EXISTS events (event_id TEXT PRIMARY KEY, request_id TEXT, summary TEXT, processed_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS tickets (ticket_id TEXT PRIMARY KEY, state_json TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS cache (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS jobs (
      request_id TEXT PRIMARY KEY, delivery_json TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
      next_at INTEGER NOT NULL, state TEXT NOT NULL, last_error TEXT);
  `);
  const now = () => new Date().toISOString();

  return {
    db,
    now,

    getTicket<T = any>(id: string): T | null {
      const r = db.prepare(`SELECT state_json FROM tickets WHERE ticket_id = ?`).get(id) as { state_json: string } | undefined;
      return r ? (JSON.parse(r.state_json) as T) : null;
    },
    putTicket(id: string, state: unknown): void {
      db.prepare(
        `INSERT INTO tickets (ticket_id, state_json, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(ticket_id) DO UPDATE SET state_json = excluded.state_json, updated_at = excluded.updated_at`,
      ).run(id, JSON.stringify(state), now());
    },

    cacheGet<T = any>(key: string): T | null {
      const r = db.prepare(`SELECT value_json FROM cache WHERE key = ?`).get(key) as { value_json: string } | undefined;
      return r ? (JSON.parse(r.value_json) as T) : null;
    },
    cachePut(key: string, value: unknown): void {
      db.prepare(`INSERT OR IGNORE INTO cache (key, value_json, created_at) VALUES (?, ?, ?)`).run(key, JSON.stringify(value), now());
    },

    /** Records an event id; returns the earlier summary if it was already seen. */
    seenEvent(eventId: string): string | null {
      const r = db.prepare(`SELECT summary FROM events WHERE event_id = ?`).get(eventId) as { summary: string } | undefined;
      return r ? r.summary ?? '' : null;
    },
    markEvent(eventId: string, requestId: string, summary: string): void {
      db.prepare(`INSERT OR IGNORE INTO events (event_id, request_id, summary, processed_at) VALUES (?, ?, ?, ?)`).run(
        eventId,
        requestId,
        summary,
        now(),
      );
    },

    putApproval(approvalId: string, ticketId: string, plan: unknown): void {
      db.prepare(
        `INSERT OR IGNORE INTO approvals (approval_id, ticket_id, plan_json, state, created_at) VALUES (?, ?, ?, 'pending', ?)`,
      ).run(approvalId, ticketId, JSON.stringify(plan), now());
    },
    getApproval(approvalId: string): { approval_id: string; ticket_id: string; plan: any; state: string } | null {
      const r = db.prepare(`SELECT * FROM approvals WHERE approval_id = ?`).get(approvalId) as any;
      return r ? { approval_id: r.approval_id, ticket_id: r.ticket_id, plan: JSON.parse(r.plan_json), state: r.state } : null;
    },
    /** Moves an approval out of `pending` exactly once. Returns false if someone already did. */
    decideApproval(approvalId: string, state: 'approved' | 'rejected', eventId: string): boolean {
      const r = db
        .prepare(`UPDATE approvals SET state = ?, event_id = ?, decided_at = ? WHERE approval_id = ? AND state = 'pending'`)
        .run(state, eventId, now(), approvalId);
      return Number(r.changes) === 1;
    },
    finishApproval(approvalId: string): void {
      db.prepare(`UPDATE approvals SET state = 'done' WHERE approval_id = ?`).run(approvalId);
    },
  };
}
