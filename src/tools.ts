// The four Factory contract v1 tools, behind one function that both transports use:
// the HTTPS MCP server (src/server.ts) and the Relay client (src/relay.ts).
//
// Repeats are answered at two layers:
//   1. message id: a retried message (same webhook-id over HTTPS, same message id over Relay)
//      returns the first result, stored here, and is never run twice;
//   2. business id: submit_order is idempotent on order_id and deliver on request_id.
//
// Inputs are checked only for what each tool cannot work without. In particular the world
// object is never rejected over its format: Sim Hours sends submit_order once.

import { db, nowIso } from './db.ts';
import { config } from './config.ts';
import { log } from './log.ts';
import { submitOrder, orderStatus, type SubmitOrderInput } from './orders.ts';
import { deliver, type DeliverInput } from './traffic.ts';

db.exec(`
CREATE TABLE IF NOT EXISTS messages (
  message_id  TEXT PRIMARY KEY,         -- webhook-id (HTTPS) or relay message id
  tool        TEXT NOT NULL,
  result_json TEXT NOT NULL,
  is_error    INTEGER NOT NULL,
  created_at  TEXT NOT NULL
);
`);

export const TOOL_NAMES = ['describe', 'submit_order', 'order_status', 'deliver'] as const;

export interface ToolOutcome {
  result: Record<string, unknown>;
  isError: boolean;
}

class BadInput extends Error {}

const need = (args: any, ...keys: string[]) => {
  for (const k of keys) if (args?.[k] === undefined || args?.[k] === null || args?.[k] === '') throw new BadInput(`missing ${k}`);
};

export function describe(): Record<string, unknown> {
  return {
    contract_version: '1',
    name: config.name,
    version: config.version,
    repo_url: config.repoUrl,
    harnesses: config.harnesses,
    models: config.models,
  };
}

async function run(name: string, args: any): Promise<ToolOutcome> {
  try {
    switch (name) {
      case 'describe':
        return { result: describe(), isError: false };
      case 'submit_order':
        need(args, 'order_id', 'kind');
        return { result: submitOrder({ ...args, world: args.world ?? {} } as SubmitOrderInput), isError: false };
      case 'order_status':
        need(args, 'order_id');
        return { result: orderStatus(String(args.order_id)), isError: false };
      case 'deliver':
        need(args, 'product_id', 'request_id', 'kind');
        return { result: (await deliver(args as DeliverInput)) as unknown as Record<string, unknown>, isError: false };
      default:
        return { result: { error: `unknown tool ${name}` }, isError: true };
    }
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    log('tool.error', { tool: name, error: message });
    return { result: { error: message }, isError: true };
  }
}

const inflight = new Map<string, Promise<ToolOutcome>>();

/**
 * Run a tool once per message id. Errors are not stored, so a retry of a failed delivery
 * gets a fresh attempt (deliver's own request_id store keeps side effects to one).
 */
/**
 * Optional output fields are left out rather than sent as null: the contract's output schemas
 * type them as strings, and Check contract failed deliver's output_schema on served_by_version: null.
 */
function clean(out: ToolOutcome): ToolOutcome {
  if (!out.result || typeof out.result !== 'object' || Array.isArray(out.result)) return out;
  return { ...out, result: Object.fromEntries(Object.entries(out.result).filter(([, v]) => v !== null && v !== undefined)) };
}

export async function callTool(name: string, args: unknown, messageId?: string): Promise<ToolOutcome> {
  return clean(await callToolRaw(name, args, messageId));
}

async function callToolRaw(name: string, args: unknown, messageId?: string): Promise<ToolOutcome> {
  if (!messageId) return run(name, args);

  const row = db.prepare(`SELECT result_json, is_error FROM messages WHERE message_id = ?`).get(messageId) as
    | { result_json: string; is_error: number }
    | undefined;
  if (row) {
    log('message.repeat', { message_id: messageId, tool: name });
    return { result: JSON.parse(row.result_json), isError: Boolean(row.is_error) };
  }
  const running = inflight.get(messageId);
  if (running) {
    log('message.repeat_inflight', { message_id: messageId, tool: name });
    return running;
  }
  const p = run(name, args)
    .then((out) => {
      if (!out.isError) {
        db.prepare(`INSERT OR IGNORE INTO messages (message_id, tool, result_json, is_error, created_at) VALUES (?, ?, ?, 0, ?)`).run(
          messageId,
          name,
          JSON.stringify(out.result),
          nowIso(),
        );
      }
      return out;
    })
    .finally(() => inflight.delete(messageId));
  inflight.set(messageId, p);
  return p;
}
