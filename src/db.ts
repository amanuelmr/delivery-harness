// SQLite store (Node's built-in node:sqlite, no native dependency).
// Holds orders, products, versions and every delivery with the version that served it.

import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { config } from './config.ts';

mkdirSync(config.dataDir, { recursive: true });

export const db = new DatabaseSync(join(config.dataDir, 'harness.sqlite'));

db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS orders (
  order_id      TEXT PRIMARY KEY,
  run_id        TEXT NOT NULL,
  kind          TEXT NOT NULL,
  product_id    TEXT NOT NULL,
  client_name   TEXT,
  request_text  TEXT NOT NULL,
  world_json    TEXT NOT NULL,
  virtual_now   TEXT,
  model_gateway_json TEXT,
  state         TEXT NOT NULL,
  stage         TEXT,
  note          TEXT,
  release_json  TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS products (
  product_id    TEXT PRIMARY KEY,
  client_name   TEXT,
  run_id        TEXT,
  live_version  TEXT,
  created_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS versions (
  product_id    TEXT NOT NULL,
  version       TEXT NOT NULL,
  url           TEXT NOT NULL,
  commit_sha    TEXT,
  state         TEXT NOT NULL,          -- starting | healthy | live | draining | stopped | failed
  created_at    TEXT NOT NULL,
  live_at       TEXT,
  PRIMARY KEY (product_id, version)
);

CREATE TABLE IF NOT EXISTS deliveries (
  request_id        TEXT NOT NULL,      -- unique within a product; Sim Hours reuses ids across runs
  product_id        TEXT NOT NULL,
  kind              TEXT NOT NULL,
  virtual_now       TEXT,
  payload_json      TEXT NOT NULL,
  status            TEXT,                -- handled | deferred | rejected; NULL until answered
  served_by_version TEXT,
  summary           TEXT,
  result_json       TEXT,
  received_at       TEXT NOT NULL,
  answered_at       TEXT,
  latency_ms        INTEGER,
  calls             INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (product_id, request_id)
);
`);

// Older databases keyed deliveries by request_id alone; a new run reusing CK-1 then got the old answer.
{
  const pk = db.prepare(`SELECT name FROM pragma_table_info('deliveries') WHERE pk > 0`).all() as { name: string }[];
  if (pk.length === 1) {
    const cols = 'request_id, product_id, kind, virtual_now, payload_json, status, served_by_version, summary, result_json, received_at, answered_at, latency_ms, calls';
    db.exec(`BEGIN;
      ALTER TABLE deliveries RENAME TO deliveries_v1;
      CREATE TABLE deliveries (
        request_id TEXT NOT NULL, product_id TEXT NOT NULL, kind TEXT NOT NULL, virtual_now TEXT, payload_json TEXT NOT NULL,
        status TEXT, served_by_version TEXT, summary TEXT, result_json TEXT, received_at TEXT NOT NULL, answered_at TEXT,
        latency_ms INTEGER, calls INTEGER NOT NULL DEFAULT 1, PRIMARY KEY (product_id, request_id));
      INSERT INTO deliveries (${cols}) SELECT ${cols} FROM deliveries_v1;
      DROP TABLE deliveries_v1;
      COMMIT;`);
  }
}

export const nowIso = (): string => new Date().toISOString();
