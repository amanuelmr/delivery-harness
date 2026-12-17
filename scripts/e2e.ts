// Whole path, with real processes and a fake Sim Hours, driven only through Factory contract v1.
// The fake world follows the Sim Hours guide and the Halden World Viewer: tool names as the viewer
// shows them (payments_refund_line ...), argument schemas that drop unknown fields, tickets that
// carry only ids, amounts in cents, approvals as signed webhooks, and a release record whose
// commit_sha must be hex.
//
//   submit_order -> pipeline (view, tools/list, ask_person, product repo commit, gate, start 1.0.0,
//                   health, live, mark_build_complete)
//   deliver -> front door -> app process -> world (app token)
//   approval.decided webhook (twice, then again under a new webhook-id) -> refund once
//   change order during traffic -> 1.1.0 beside 1.0.0 -> switch -> report_change_live -> drain, stop
//   harness restart -> live version restored
//
// Transport: HTTPS by default (Standard Webhooks signatures); E2E_TRANSPORT=relay runs the same
// checks through a fake relay inbox. Run with --env-file=.env to use the real models.

import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtempSync, rmSync, openSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import * as z from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { signedHeaders } from '../src/auth.ts';
import { FakeWorld } from '../test/fake-world.ts';
import { WorldError } from '../engine/world.ts';

const RELAY = process.env.E2E_TRANSPORT === 'relay';
const SECRET = 'whsec_' + Buffer.from('e2e-test-secret-key-32-bytes!!!!').toString('base64');
const WEBHOOK_SECRET = 'whsec_' + Buffer.from('e2e-world-webhook-secret-32bytes').toString('base64');
const RELAY_KEY = 'swrelay.v1.e2e-test-key';
const FD = 18180, ADMIN = 18181, WORLD = 18190, RELAY_PORT = 18195;
const APP_TOKEN = 'app-token-e2e';
const FACTORY_TOKEN = 'factory-token-e2e';

let failures = 0;
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || detail === undefined ? '' : `  -> ${JSON.stringify(detail).slice(0, 600)}`}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------- fake world over MCP ----------

const world = new FakeWorld();
// name -> argument names, as the World Viewer lists them
const SERVICES: Record<string, string[]> = {
  helpdesk_get_ticket: ['ticket_id'],
  helpdesk_reply: ['text', 'ticket_id', 'idempotency_key'],
  helpdesk_note: ['text', 'ticket_id', 'idempotency_key'],
  helpdesk_set_ticket_status: ['status', 'ticket_id', 'idempotency_key'],
  helpdesk_customer_returns: ['days', 'customer'],
  payments_get_order: ['order_id'],
  payments_find_orders: ['query'],
  payments_refund_line: ['amount', 'reason', 'line_id', 'order_id', 'idempotency_key'],
  payments_credit_line: ['amount', 'reason', 'line_id', 'customer', 'order_id', 'idempotency_key'],
  payments_exchange: ['sku', 'line_id', 'order_id', 'idempotency_key'],
  payments_replacement: ['line_id', 'order_id', 'idempotency_key'],
  payments_label: ['free', 'line_id', 'order_id', 'idempotency_key'],
  teamchat_request_approval: ['amount', 'reason', 'channel', 'subject', 'idempotency_key'],
  teamchat_get_approval: ['approval_id'],
  teamchat_post: ['text', 'channel', 'idempotency_key'],
};
const FACTORY: Record<string, string[]> = {
  view: [],
  ask_person: ['persona_id', 'question'],
  practice_reset: [],
  policy_list: [],
  policy_read: ['page_id'],
  mark_build_complete: ['order_id', 'release'],
  report_change_live: ['order_id', 'version', 'commit_sha', 'endpoints'],
};
const PEOPLE = [
  { id: 'rosa', display_name: 'Rosa Mendes', role: 'head of customer operations', suggested_questions: ['How do you measure success?'] },
  { id: 'tomas', display_name: 'Tomás Reyes', role: 'finance lead', suggested_questions: ['When does a refund need approval?'] },
  { id: 'ivy', display_name: 'Ivy Chen', role: 'support team lead', suggested_questions: ['What are the return rules?'] },
  { id: 'sam', display_name: 'Sam Okoro', role: 'it engineer', suggested_questions: ['What should the app expect from the systems?'] },
];
// status uses the real Sim Hours ticket list, so the app must map its own words onto it
const TICKET_STATUS = z.enum(['open', 'pending', 'solved', 'closed']);
// Like the real people (Sim Hours scripted facts): a question gets a fact only when it names that fact's topic
// words, one fact per question; rule numbers get the fallback line, and people point at what else to ask.
// Gifts are known to Tomás only, so Ivy's fallback must send the question on to the next person.
const HIDDEN_FACTS: [string, RegExp, string, string][] = [
  ['ivy', /defect/i, 'R3', 'R3 Defects. Replace first; refund if out of stock.'],
  ['ivy', /final sale/i, 'R4', 'R4 Final sale. Not returnable unless defective.'],
  ['tomas', /gift/i, 'R8', 'R8 Gifts. A gift recipient gets store credit only.'],
];
const disclosedRules = new Set<string>();
const topicsAsked = new Set<string>();
function personaReply(id: string, q: string): string {
  for (const [who, re, rule, text] of HIDDEN_FACTS) if (who === id && re.test(q)) { disclosedRules.add(rule); return text; }
  if (id === 'tomas' && /repeat refunds/i.test(q)) { topicsAsked.add('repeat refunds'); return 'Only one refund per order line; a second request for the same line is declined.'; }
  if (id === 'ivy' && /return rules|late/i.test(q)) return 'R1 Return window is 30 days. R2 Late returns get store credit. R5 Shipping fee rules.';
  if (id === 'tomas') return /approv/i.test(q) ? 'R10 Approval above $250.' : 'Ask me about approvals, limits, fees or repeat refunds and I will give you the exact rule.';
  if (id === 'ivy') return 'I can walk you through any return rule. Ask me about a specific one.';
  return /person|team/i.test(q) ? 'R11 Hand to a person. On injury or legal threats.' : 'Ask me about success or what comes to a person.';
}
const POLICY_TEXT = 'Returns policy\nR1 Return window. 30 days.\nR2 Late returns. Credit.\nR3 Defects. Hidden.\nR4 Final sale. Hidden.\nR5 Shipping. Fees.\nR8 Gifts. Hidden.\nR10 Approval. Above $250.\nR11 Hand to a person. Injury.';
const shapeOf = (fields: string[]) => Object.fromEntries(fields.map((f) => [f, f === 'status' ? TICKET_STATUS.optional() : z.any().optional()]));

// Real Sim Hours answers come wrapped like this; the app must unwrap them (a run lost 33 tickets to this).
const envelope = (tool: string, response: unknown) => ({ ok: true, data: { status: 'ok', replayed: false, response, tool }, error: null, grade: null });

const outage: { ticket?: string; left: Set<string> } = { left: new Set(['helpdesk_get_ticket', 'helpdesk_reply']) };

let wrongTokenCalls = 0;
const factoryCalls: { tool: string; args: any }[] = [];
const releaseErrors: string[] = [];

function factoryAnswer(name: string, a: any): any {
  switch (name) {
    case 'view':
      return { brief: 'Halden Trail returns desk', people: PEOPLE, virtual_now: '2026-12-13T18:00:00-05:00', phase: 'order' };
    case 'ask_person':
      if (!PEOPLE.some((p) => p.id === a.persona_id)) throw new Error('unknown persona');
      return { persona_id: a.persona_id, reply: personaReply(String(a.persona_id), String(a.question)) };
    case 'policy_list':
      return { pages: [{ page_id: 'returns-policy', title: 'Returns policy v1' }] };
    case 'policy_read':
      return { page_id: a.page_id, text: POLICY_TEXT };
    case 'practice_reset':
      return { ok: true };
    case 'mark_build_complete': {
      const r = a.release ?? {};
      if (!/^\d+\.\d+\.\d+/.test(String(r.version))) releaseErrors.push(`bad version ${r.version}`);
      if (!/^[0-9a-f]{7,64}$/.test(String(r.commit_sha))) releaseErrors.push(`bad commit_sha ${r.commit_sha}`);
      if (!r.product_id) releaseErrors.push('no product_id');
      if (RELAY && (r.webhook_url || r.endpoints)) releaseErrors.push('webhook_url/endpoints sent over relay');
      if (releaseErrors.length) throw new Error(releaseErrors.join('; '));
      return { order_id: a.order_id, product_id: r.product_id, version: r.version, seq: 1, repeat: false };
    }
    case 'report_change_live':
      if (!/^[0-9a-f]{7,64}$/.test(String(a.commit_sha))) throw new Error(`bad commit_sha ${a.commit_sha}`);
      return { order_id: a.order_id, version: a.version, seq: 2 };
  }
}

async function mcpServe(req: IncomingMessage, res: ServerResponse, server: McpServer) {
  let body = '';
  for await (const c of req) body += c;
  const t = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => void t.close());
  await server.connect(t);
  await t.handleRequest(req, res, body ? JSON.parse(body) : undefined);
}

const worldHttp = createServer(async (req, res) => {
  const auth = req.headers.authorization;
  if (auth !== `Bearer ${APP_TOKEN}` && auth !== `Bearer ${FACTORY_TOKEN}`) {
    wrongTokenCalls++;
    return void res.writeHead(401).end();
  }
  const asFactory = auth === `Bearer ${FACTORY_TOKEN}`;
  const server = new McpServer({ name: 'fake-simhours-world', version: '2.0.0' });
  for (const [name, fields] of Object.entries(SERVICES)) {
    server.registerTool(name, { inputSchema: shapeOf(fields) }, async (args: any) => {
      if (asFactory) wrongTokenCalls++; // live services: app token only
      // Real Sim Hours outage: ok:true, data.status "unavailable", nothing done. Once per tool, on the first ticket that meets it.
      if ((name === 'helpdesk_get_ticket' || name === 'helpdesk_reply') && !asFactory && outage.left.has(name) && (!outage.ticket || outage.ticket === args.ticket_id)) {
        outage.ticket ??= String(args.ticket_id);
        outage.left.delete(name);
        return { content: [{ type: 'text' as const, text: JSON.stringify({ ok: true, data: { status: 'unavailable', replayed: false, response: { error: 'service_unavailable', status: 503 }, tool: name }, error: null, grade: null }) }] };
      }
      try {
        return { content: [{ type: 'text' as const, text: JSON.stringify(envelope(name, await world.call(name, args))) }] };
      } catch (e) {
        return { content: [{ type: 'text' as const, text: (e as WorldError).message }], isError: true };
      }
    });
  }
  for (const [name, fields] of Object.entries(FACTORY)) {
    server.registerTool(name, { inputSchema: shapeOf(fields) }, async (args: any) => {
      if (!asFactory && name !== 'view') wrongTokenCalls++;
      factoryCalls.push({ tool: name, args });
      try {
        return { content: [{ type: 'text' as const, text: JSON.stringify(name === 'view' ? { ok: true, data: factoryAnswer(name, args), error: null, grade: null } : envelope(name, factoryAnswer(name, args))) }] };
      } catch (e) {
        return { content: [{ type: 'text' as const, text: (e as Error).message }], isError: true };
      }
    });
  }
  await mcpServe(req, res, server);
});

// ---------- fake relay ----------

type Item = Record<string, unknown> & { message_id: string };
const inbox: Item[] = [];
const replies = new Map<string, (r: any) => void>();
const repliedIds = new Set<string>();
let relayConnects = 0;
const relayHttp = createServer(async (req, res) => {
  if (req.headers.authorization !== `Bearer ${RELAY_KEY}`) return void res.writeHead(401).end();
  relayConnects++;
  const server = new McpServer({ name: 'fake-relay', version: '1' });
  server.registerTool('endpoint_inbox_next', { inputSchema: { wait_s: z.number().optional() } }, async ({ wait_s }) => {
    const end = Date.now() + Math.min(wait_s ?? 20, 2) * 1000; // short waits keep the test fast
    while (!inbox.length && Date.now() < end) await sleep(20);
    const item = inbox.shift() ?? null;
    return { content: [{ type: 'text' as const, text: JSON.stringify({ item }) }], structuredContent: { item } };
  });
  server.registerTool('endpoint_inbox_ack', { inputSchema: { message_id: z.string() } }, async () => ({
    content: [{ type: 'text' as const, text: '{"acked":true}' }],
    structuredContent: { acked: true },
  }));
  server.registerTool('endpoint_reply', { inputSchema: { message_id: z.string(), output: z.any().optional(), error: z.any().optional() } }, async (a: any) => {
    const status = repliedIds.has(a.message_id) ? 'duplicate' : 'accepted';
    repliedIds.add(a.message_id);
    replies.get(a.message_id)?.(a);
    replies.delete(a.message_id);
    return { content: [{ type: 'text' as const, text: JSON.stringify({ status }) }], structuredContent: { status } };
  });
  await mcpServe(req, res, server);
});

function viaRelay(item: Omit<Item, 'message_id'>, messageId = `m_${randomUUID()}`): Promise<any> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`relay reply timeout for ${messageId}`)), 90_000);
    replies.set(messageId, (r) => {
      clearTimeout(timer);
      resolve(r);
    });
    inbox.push({ message_id: messageId, sent_wall_ms: Date.now(), ...item });
  });
}

// ---------- calling the harness, over either transport ----------

let client: Client | null = null;
async function httpsClient(): Promise<Client> {
  if (client) return client;
  const signed = (url: string | URL, init?: RequestInit) => {
    const body = typeof init?.body === 'string' ? init.body : '';
    const headers = new Headers(init?.headers);
    for (const [k, v] of Object.entries(signedHeaders(SECRET, `msg_${randomUUID()}`, body))) headers.set(k, v);
    return fetch(url, { ...init, headers });
  };
  const c = new Client({ name: 'fake-simhours', version: '0' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${FD}/mcp`), { fetch: signed }));
  client = c;
  return c;
}

async function call(name: string, args: any): Promise<{ isError: boolean; data: any; text?: string }> {
  if (RELAY) {
    const r = await viaRelay({ kind: 'call', tool: name, arguments: args });
    if (r.error) return { isError: true, data: null, text: JSON.stringify(r.error) };
    if (r.output && ('content' in r.output || 'structuredContent' in r.output)) throw new Error('relay output must be the bare tool result');
    return { isError: false, data: r.output, text: JSON.stringify(r.output) };
  }
  const c = await httpsClient();
  const r = await c.callTool({ name, arguments: args });
  return { isError: Boolean(r.isError), data: r.structuredContent as any, text: (r.content as any)?.[0]?.text };
}

async function sendWebhook(runId: string, webhookId: string, envelope: any): Promise<{ ok: boolean; body: any }> {
  if (RELAY) {
    const r = await viaRelay({ kind: 'webhook', run_id: runId, webhook_id: webhookId, envelope });
    return { ok: !r.error, body: r.output ?? r.error };
  }
  const url = factoryCalls.find((c) => c.tool === 'mark_build_complete')?.args?.release?.webhook_url;
  const body = JSON.stringify(envelope);
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...signedHeaders(WEBHOOK_SECRET, webhookId, body) }, body });
  return { ok: res.ok, body: await res.json().catch(() => null) };
}

const status = () => fetch(`http://127.0.0.1:${ADMIN}/admin/status`).then((r) => r.json() as Promise<any>);

async function waitUp(url: string) {
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {}
    await sleep(100);
  }
  throw new Error(`not up: ${url}`);
}

async function main() {
  const dir = mkdtempSync(join(tmpdir(), 'harness-e2e-'));
  // The sandbox's git remote: every release commit must end up here.
  const remote = join(dir, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  await new Promise<void>((r) => worldHttp.listen(WORLD, '127.0.0.1', r));
  if (RELAY) await new Promise<void>((r) => relayHttp.listen(RELAY_PORT, '127.0.0.1', r));
  const startFd = (): ChildProcess =>
    spawn(process.execPath, ['src/server.ts'], {
      env: {
        ...process.env,
        PORT: String(FD),
        ADMIN_PORT: String(ADMIN),
        DATA_DIR: join(dir, 'fd'),
        HARNESS_REPO_URL: 'https://example.invalid/harness',
        SIMHOURS_GIT_REMOTE: remote,
        ...(RELAY
          ? { SIMHOURS_RELAY_KEY: RELAY_KEY, SIMHOURS_RELAY_URL: `http://127.0.0.1:${RELAY_PORT}/relay`, SIMHOURS_SIGNING_SECRET: '' }
          : { SIMHOURS_SIGNING_SECRET: SECRET, SIMHOURS_RELAY_KEY: '', PUBLIC_URL: `http://127.0.0.1:${FD}` }),
      },
      stdio: ['ignore', process.env.E2E_LOG ? openSync(process.env.E2E_LOG, 'a') : 'ignore', 'inherit'],
    });
  let fd = startFd();
  console.log(`transport: ${RELAY ? 'relay' : 'https'}; ticket reading: ${process.env.LLM_MODEL ? `${process.env.LLM_MODEL} then ${process.env.LLM2_MODEL ?? '-'}` : 'keyword reader (no LLM_* set)'}`);

  try {
    await waitUp(`http://127.0.0.1:${FD}/healthz`);

    world.addOrder({ order_id: 'HT-1001', customer_email: 'a@example.com', delivered_on: '2026-12-01', lines: [{ line_id: 'L1', name: 'Rain jacket', price_paid: 180 }] });
    world.addOrder({ order_id: 'HT-1002', customer_email: 'b@example.com', delivered_on: '2026-11-28', lines: [{ line_id: 'L1', name: 'Two-person tent', price_paid: 420 }] });
    world.addOrder({ order_id: 'HT-1004', customer_email: 'h@example.com', delivered_on: '2026-12-10', shipping_fee: 6.95, lines: [{ line_id: 'L1', name: 'Headlamp', price_paid: 45 }] });
    world.addOrder({ order_id: 'HT-1007', customer_email: 'giver@example.com', gift: true, delivered_on: '2026-12-04', lines: [{ line_id: 'L1', name: 'Fleece jacket', price_paid: 90 }] });
    world.addOrder({ order_id: 'HT-1009', customer_email: 'k@example.com', delivered_on: '2026-12-02', lines: [{ line_id: 'L1', name: 'Cook kit', price_paid: 120, kit_parts: [{ part_id: 'pot', name: 'Pot', list_price: 80 }, { part_id: 'pan', name: 'Pan', list_price: 60 }] }] });
    for (let i = 0; i < 60; i++) {
      world.addOrder({ order_id: `HT-2${String(i).padStart(3, '0')}`, customer_email: `c${i}@example.com`, delivered_on: '2026-12-01', lines: [{ line_id: 'L1', name: 'Rain jacket', price_paid: 180 }] });
    }

    if (RELAY) {
      const h = await viaRelay({ kind: 'health' });
      check('relay: health answered with contract_version "1"', h.output?.contract_version === '1', h);
    }

    const worldArg = {
      mcp_url: `http://127.0.0.1:${WORLD}/api/mcp`,
      factory_token: FACTORY_TOKEN,
      app_token: APP_TOKEN,
      webhook_secret: WEBHOOK_SECRET,
      inbound_url: `http://127.0.0.1:${WORLD}/api/hooks/runs/run-e2e`,
      inbound_secret: 'whsec_' + Buffer.from('inbound').toString('base64'),
      expires_at: '2026-12-20T00:00:00Z',
    };
    const waitLive = async (orderId: string, ms = 90_000) => {
      const end = Date.now() + ms;
      let s: any;
      while (Date.now() < end) {
        s = (await call('order_status', { order_id: orderId })).data;
        if (s?.state === 'live' || s?.state === 'failed') return s;
        await sleep(300);
      }
      return s;
    };

    // ---- new product, built and released by the harness ----
    const t0 = Date.now();
    const sub = await call('submit_order', {
      order_id: 'ord-new', run_id: 'run-e2e', kind: 'new_product', client_name: 'Halden Trail',
      request_text: 'We sell outdoor gear online and get about 400 return and refund requests a week...', world: worldArg, virtual_now: '2026-12-13T18:00:00-05:00',
    });
    check('submit_order answers fast', sub.data?.accepted === true && Date.now() - t0 < 10_000, sub);
    const productId = sub.data.product_id;
    const st1 = await waitLive('ord-new');
    check(`new product live as 1.0.0 (in ${((Date.now() - t0) / 1000).toFixed(1)} s)`, st1?.state === 'live' && st1?.release === '1.0.0', st1);
    const mbc = factoryCalls.find((c) => c.tool === 'mark_build_complete');
    check('mark_build_complete accepted: semver, hex commit_sha, product_id', Boolean(mbc) && releaseErrors.length === 0, { mbc: mbc?.args, releaseErrors });
    check(RELAY ? 'over relay: no webhook_url or endpoints in the release' : 'over https: webhook_url in the release', RELAY ? !mbc?.args?.release?.webhook_url : /\/webhooks\//.test(String(mbc?.args?.release?.webhook_url)), mbc?.args?.release);
    const asked = factoryCalls.filter((c) => c.tool === 'ask_person');
    check(`discovery asked all 4 people (${asked.length} questions)`, new Set(asked.map((a) => a.args.persona_id)).size === 4 && asked.length >= 8, asked.length);
    check('discovery asks by rule title and finds R3, R4 and R8 (R8 from the second person)', ['R3', 'R4', 'R8'].every((r) => disclosedRules.has(r)), [...disclosedRules]);
    check('discovery stays within 55 questions and never repeats a question to the same person', asked.length <= 55 && new Set(asked.map((a) => `${a.args.persona_id}|${a.args.question}`)).size === asked.length, asked.length);
    check('discovery follows up on an "ask me about" hint (repeat refunds)', topicsAsked.has('repeat refunds'), [...topicsAsked]);
    check('discovery read the brief and the policy pages', factoryCalls.some((c) => c.tool === 'view') && factoryCalls.some((c) => c.tool === 'policy_read'));
    const again = await call('submit_order', { order_id: 'ord-new', run_id: 'run-e2e', kind: 'new_product', client_name: 'Halden Trail', request_text: 'x', world: worldArg });
    check('same order_id twice is one order', again.data?.product_id === productId && factoryCalls.filter((c) => c.tool === 'mark_build_complete').length === 1, again);

    // tickets carry only ids; the app reads them from the help desk
    let tn = 0;
    const tk = (email: string, body: string, orderId = '') => {
      const id = `T${++tn}`;
      world.tickets.set(id, { ticket_id: id, customer_email: email, subject: 'Return', body, created_at: '2026-12-14T10:00:00-05:00' });
      return { ticket_id: id, order_id: orderId };
    };
    const dl = (request_id: string, payload: any, kind = 'ticket.created', virtual_now = '2026-12-14T10:00:00-05:00') => call('deliver', { product_id: productId, request_id, kind, virtual_now, payload });

    const e1 = await dl('d-1', tk('a@example.com', 'Order HT-1001. Rain jacket too big, tags on, money back please.'));
    check('deliver output has no null fields', Object.values(e1.data ?? {}).every((v) => v !== null), e1.data);
    check('E1 handled by 1.0.0', e1.data?.status === 'handled' && e1.data?.served_by_version === '1.0.0', e1);
    check('E1 refunded $172 in the world', world.totalRefunded('HT-1001') === 172, world.refunds);

    const e2 = await dl('d-2', tk('b@example.com', 'Returning the two-person tent, unused. Refund please.', 'HT-1002'));
    check('E2 deferred for approval (order id from the payload)', e2.data?.status === 'deferred', e2);
    check('E2 approval asked for $412 on refund-approvals', world.approvals[0]?.amount === 412 && world.approvals[0]?.channel === 'refund-approvals', world.approvals);

    const e4 = await dl('d-4', tk('h@example.com', 'Order HT-1004 - the headlamp arrived cracked. I do not want a replacement, refund please.'));
    check('E4 declined replacement: refund $51.95 incl. shipping line', world.totalRefunded('HT-1004') === 51.95, { e4: e4.data, refunds: world.refunds.filter((r) => r.order_id === 'HT-1004') });

    const e7 = await dl('d-7', tk('recipient@example.com', 'Order HT-1007. I got this fleece as a gift, can I get cash back?'));
    check('E7 gift: store credit $82 to the recipient', world.credits.some((c) => c.amount === 82 && c.customer_email === 'recipient@example.com'), { e7: e7.data, credits: world.credits });

    const e9 = await dl('d-9', tk('k@example.com', 'Order HT-1009. Returning the pan from the cook kit only, never used. Refund please.'));
    check('E9 refunded $43.43 (pan only)', world.totalRefunded('HT-1009') === 43.43, { e9: e9.data, refunds: world.refunds.filter((r) => r.order_id === 'HT-1009') });

    if (RELAY) {
      // an item re-offered under the same message_id (not acked in time) is answered once
      const r1 = await viaRelay({ kind: 'call', tool: 'deliver', arguments: { product_id: productId, request_id: 'd-reoffer-1', kind: 'ticket.created', payload: tk('a@example.com', 'hello') } }, 'm_reoffer');
      const r2 = await viaRelay({ kind: 'call', tool: 'deliver', arguments: { product_id: productId, request_id: 'd-reoffer-2', kind: 'ticket.created', payload: {} } }, 'm_reoffer');
      check('relay: a re-offered message_id gets the first answer', r1.output?.request_id === 'd-reoffer-1' && r2.output?.request_id === 'd-reoffer-1', [r1.output?.request_id, r2.output?.request_id]);
    }

    // approval.decided as a webhook: sent, retried with the same webhook-id, then re-sent under a new one
    const decided = { type: 'approval.decided', timestamp: '2026-12-14T10:20:00-05:00', data: { approval_id: 'ap-1', subject: 'T2', amount: 41200, decision: 'approved', by: 'tomas' } };
    const w1 = await sendWebhook('run-e2e', 'wh_1', decided);
    const w2 = await sendWebhook('run-e2e', 'wh_1', decided);
    const w3 = await sendWebhook('run-e2e', 'wh_2', decided);
    check('approval webhook accepted', w1.ok && w2.ok && w3.ok, [w1, w2, w3]);
    check('E2 refunded $412 exactly once after the approval webhook', world.totalRefunded('HT-1002') === 412, world.refunds.filter((r) => r.order_id === 'HT-1002'));
    check('E2 ticket solved with one reply', world.status.get('T2') === 'solved' && world.replies.filter((r) => r.ticket_id === 'T2').length === 1, { status: world.status.get('T2'), replies: world.replies.filter((r) => r.ticket_id === 'T2') });
    const settled = await sendWebhook('run-e2e', 'wh_3', { type: 'refund.settled', timestamp: '2026-12-14T10:50:00-05:00', data: { refund_id: 'rf-1', order_id: 'HT-1001', amount: 17200, status: 'settled' } });
    check('refund.settled webhook accepted', settled.ok, settled);

    // ---- change order while tickets keep arriving ----
    let stop = false;
    let i = 0;
    const sent: Promise<any>[] = [];
    const pump = (async () => {
      while (!stop && i < 60) {
        const n = i++;
        const id = `HT-2${String(n).padStart(3, '0')}`;
        sent.push(dl(`burst-${n}`, tk(`c${n}@example.com`, `Order ${id} rain jacket too big, tags on, refund.`), 'ticket.created', '2026-12-15T09:00:00-05:00'));
        await sleep(150);
      }
    })();
    await sleep(500);
    const tc = Date.now();
    const ch = await call('submit_order', {
      order_id: 'ord-change', run_id: 'run-e2e', kind: 'change', product_id: productId, client_name: 'Halden Trail',
      request_text: 'Our holiday returns policy starts now. ... the approval limit drops to $150.', world: worldArg, virtual_now: '2026-12-15T09:00:00-05:00',
    });
    check('change order accepted', ch.data?.accepted === true && ch.data?.product_id === productId, ch);
    const st2 = await waitLive('ord-change');
    const changeSecs = ((Date.now() - tc) / 1000).toFixed(1);
    await sleep(1_000);
    stop = true;
    await pump;
    const results = await Promise.all(sent);
    check(`change live as 1.1.0 (in ${changeSecs} s)`, st2?.state === 'live' && st2?.release === '1.1.0', st2);
    const rcl = factoryCalls.find((c) => c.tool === 'report_change_live');
    check('report_change_live sent with a hex commit_sha', rcl?.args?.order_id === 'ord-change' && rcl?.args?.version === '1.1.0' && /^[0-9a-f]{7,64}$/.test(rcl?.args?.commit_sha), rcl);
    check('the release commits differ', rcl?.args?.commit_sha !== mbc?.args?.release?.commit_sha);
    const inRemote = (sha: string) => { try { execFileSync('git', ['-C', remote, 'cat-file', '-e', `${sha}^{commit}`]); return true; } catch { return false; } };
    const refs = execFileSync('git', ['-C', remote, 'show-ref']).toString();
    check('both release commits are in the git remote, on the product branch, tagged by version',
      inRemote(String(mbc?.args?.release?.commit_sha)) && inRemote(String(rcl?.args?.commit_sha)) &&
      refs.includes(`refs/heads/${productId}`) && refs.includes(`refs/tags/${productId}/v1.0.0`) && refs.includes(`refs/tags/${productId}/v1.1.0`), refs);
    check('release repo_url is the git remote', mbc?.args?.release?.repo_url === remote, mbc?.args?.release?.repo_url);
    check(`no delivery failed during the change (${results.length} sent)`, results.every((r: any) => !r.isError), results.filter((r: any) => r.isError).map((r: any) => r.text));
    const v1n = results.filter((r: any) => r.data?.served_by_version === '1.0.0').length;
    const v2n = results.filter((r: any) => r.data?.served_by_version === '1.1.0').length;
    check(`traffic moved from 1.0.0 to 1.1.0 (1.0.0=${v1n}, 1.1.0=${v2n})`, v1n > 0 && v2n > 0);
    check('1.0.0 refunded $172 at once; 1.1.0 asks approval ($172 > $150)', results.every((r: any) =>
      r.data?.served_by_version === '1.0.0' ? r.data.status === 'handled' : r.data.status === 'deferred'), results.map((r: any) => [r.data?.served_by_version, r.data?.status]));

    let v1state = '';
    for (let k = 0; k < 40 && v1state !== 'stopped'; k++) {
      v1state = (await status()).versions.find((v: any) => v.product_id === productId && v.version === '1.0.0')?.state;
      if (v1state !== 'stopped') await sleep(250);
    }
    check('1.0.0 drained and stopped after the switch', v1state === 'stopped', v1state);
    check('factory token only for factory tools, app token only for live services', wrongTokenCalls === 0, wrongTokenCalls);
    const resent = await dl('d-1-again', { ticket_id: 'T1', order_id: '' });
    check('a ticket re-sent under a new request_id gets the same answer', resent.data?.status === 'handled' && world.totalRefunded('HT-1001') === 172, resent);

    // ---- the harness restarts mid-shift ----
    await client?.close();
    client = null;
    fd.kill('SIGTERM');
    await new Promise((r) => fd.once('exit', r));
    fd = startFd();
    await waitUp(`http://127.0.0.1:${FD}/healthz`);
    let after: any;
    for (let k = 0; k < 40; k++) {
      after = await dl('d-after-restart', tk('c59@example.com', 'Order HT-2059 rain jacket too big, tags on, refund.'), 'ticket.created', '2026-12-15T18:00:00-05:00').catch((e) => ({ isError: true, text: String(e) }));
      if (!after.isError) break;
      await sleep(250);
    }
    check('after a harness restart, 1.1.0 is back and serves', after?.data?.served_by_version === '1.1.0' && after?.data?.status === 'deferred', after);
    const old = await dl('d-1', {});
    check('after a restart, an old request_id still returns its first answer', old.data?.served_by_version === '1.0.0' && old.data?.status === 'handled', old.data);
    check('E1 still refunded exactly once', world.totalRefunded('HT-1001') === 172, world.refunds.filter((r) => r.order_id === 'HT-1001'));
    check(
      'a real-envelope 503 on ticket read and reply is retried: the ticket still gets exactly one reply',
      outage.left.size === 0 && Boolean(outage.ticket) && world.replies.filter((r) => r.ticket_id === outage.ticket).length === 1,
      { outage, replies: world.replies.filter((r) => r.ticket_id === outage.ticket) },
    );
    const statuses = world.calls.filter((c) => /set(_ticket)?_status/.test(c.tool)).map((c) => String(c.args.status));
    check(
      'every ticket status sent is on the world list',
      statuses.length > 0 && statuses.every((v) => (TICKET_STATUS.options as string[]).includes(v)),
      statuses,
    );
    if (RELAY) check('relay reconnected after the restart', relayConnects > 0);
    await (client as Client | null)?.close();
  } finally {
    fd.kill('SIGTERM');
    worldHttp.close();
    relayHttp.close();
    await sleep(300);
    rmSync(dir, { recursive: true, force: true });
  }
  console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
