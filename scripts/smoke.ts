// End-to-end smoke test of the front door, with no Sim Hours needed.
// Starts the harness on spare ports with a test secret, two fake app versions,
// then checks: auth, describe, submit_order idempotency, deliver dedupe
// (sequential and concurrent), version attribution, and a switch under traffic.

import { spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { signedHeaders } from '../src/auth.ts';

const SECRET = 'whsec_' + Buffer.from('smoke-test-secret-key-32-bytes!!').toString('base64');
const PORT = 18080;
const ADMIN = 18081;
const BASE = `http://127.0.0.1:${PORT}/mcp`;

let failures = 0;
function check(name: string, ok: boolean, detail?: unknown): void {
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || detail === undefined ? '' : `  -> ${JSON.stringify(detail)}`}`);
}

// ---- fake app versions: count calls per request_id ----
const calls = new Map<string, number>();
function fakeApp(version: string, port: number, delayMs: number): Promise<Server> {
  const srv = createServer(async (req, res) => {
    if (req.url === '/health') return void res.end('ok');
    let body = '';
    for await (const c of req) body += c;
    const { request_id } = JSON.parse(body);
    calls.set(request_id, (calls.get(request_id) ?? 0) + 1);
    await new Promise((r) => setTimeout(r, delayMs));
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ status: 'handled', summary: `done by ${version}` }));
  });
  return new Promise((r) => srv.listen(port, '127.0.0.1', () => r(srv)));
}

/** Set to resend the next call under a fixed webhook-id, as Sim Hours does on a retry. */
let nextWebhookId: string | undefined;

function signedFetch(secret: string) {
  return (url: string | URL, init?: RequestInit) => {
    const body = typeof init?.body === 'string' ? init.body : '';
    const headers = new Headers(init?.headers);
    for (const [k, v] of Object.entries(signedHeaders(secret, nextWebhookId ?? `msg_${randomUUID()}`, body))) headers.set(k, v);
    return fetch(url, { ...init, headers });
  };
}

async function connect(secret = SECRET): Promise<Client> {
  const client = new Client({ name: 'smoke', version: '0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(BASE), { fetch: signedFetch(secret) }));
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const r = await client.callTool({ name, arguments: args });
  return { isError: Boolean(r.isError), data: r.structuredContent as any, text: (r.content as any)?.[0]?.text };
}

const admin = (path: string, body?: unknown) =>
  fetch(`http://127.0.0.1:${ADMIN}${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  }).then((r) => r.json() as Promise<any>);

async function main(): Promise<void> {
  const dataDir = mkdtempSync(join(tmpdir(), 'harness-smoke-'));
  const harness = spawn(process.execPath, ['src/server.ts'], {
    env: { ...process.env, SIMHOURS_SIGNING_SECRET: SECRET, PORT: String(PORT), ADMIN_PORT: String(ADMIN), DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const logs: string[] = [];
  harness.stdout.on('data', (d) => logs.push(String(d)));
  const v1 = await fakeApp('v1', 19101, 300);
  const v2 = await fakeApp('v2', 19102, 300);

  try {
    for (let i = 0; i < 50; i++) {
      try {
        if ((await fetch(`http://127.0.0.1:${PORT}/healthz`)).ok) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 100));
    }

    // auth
    const unsigned = await fetch(BASE, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    check('unsigned call rejected with 401', unsigned.status === 401);
    let badRejected = false;
    try {
      await connect('wrong-secret');
    } catch {
      badRejected = true;
    }
    check('wrong secret rejected', badRejected);

    const client = await connect();
    const tools = (await client.listTools()).tools.map((t) => t.name).sort();
    check('lists the 4 contract tools', JSON.stringify(tools) === JSON.stringify(['deliver', 'describe', 'order_status', 'submit_order']), tools);

    const d = await call(client, 'describe');
    check('describe contract_version is "1"', d.data?.contract_version === '1', d.data);

    // submit_order idempotency
    const order = {
      order_id: 'ord-1',
      run_id: 'run-1',
      kind: 'new_product',
      client_name: 'Smoke Client',
      request_text: 'versions are set by hand below; the synthetic world keeps the pipeline from building',
      world: { mcp_url: 'synthetic://smoke', factory_token: 'f', app_token: 'a', expires_at: '2026-12-20T00:00:00Z' },
      virtual_now: '2026-12-14T09:00:00Z',
    };
    const s1 = await call(client, 'submit_order', order);
    const s2 = await call(client, 'submit_order', order);
    check('submit_order accepted', s1.data?.accepted === true, s1);
    check('same order_id gives the same product_id', s1.data?.product_id === s2.data?.product_id, [s1.data, s2.data]);
    const productId: string = s1.data.product_id;

    const st = await call(client, 'order_status', { order_id: 'ord-1' });
    check('order_status answers with a state', typeof st.data?.state === 'string', st.data);
    check('order_status release is absent or a string', st.data?.release === undefined || typeof st.data?.release === 'string', st.data);

    // no app yet -> a valid answer that acts on nothing
    const early = await call(client, 'deliver', { product_id: productId, request_id: 'r-early', kind: 'ticket.created', payload: {} });
    check('deliver before any app is a valid rejected answer', !early.isError && early.data?.status === 'rejected', early);

    // bring v1 live
    await admin('/admin/versions', { product_id: productId, version: 'v1', url: 'http://127.0.0.1:19101', commit_sha: 'aaa' });
    await admin('/admin/switch', { product_id: productId, version: 'v1' });

    const r0 = await call(client, 'deliver', { product_id: productId, request_id: 'r0', kind: 'ticket.created', payload: {} });
    check('first delivery after the switch is served by v1', r0.data?.status === 'handled' && r0.data?.served_by_version === 'v1', r0);

    // Check contract sends a synthetic world address: accept, answer, build nothing, never call it
    const syn = await call(client, 'submit_order', { order_id: 'ord-syn', run_id: 'run-syn', kind: 'new_product', client_name: 'Contract Check', request_text: 'anything', world: { mcp_url: 'synthetic://world', factory_token: 'f', app_token: 'a' } });
    let synState: any;
    for (let k = 0; k < 20 && synState?.state !== 'live'; k++) {
      synState = (await call(client, 'order_status', { order_id: 'ord-syn' })).data;
      if (synState?.state !== 'live') await new Promise((r) => setTimeout(r, 100));
    }
    check('synthetic world: order accepted and live with a release string', syn.data?.accepted === true && synState?.state === 'live' && synState?.release === '1.0.0', synState);
    const synD = await call(client, 'deliver', { product_id: syn.data.product_id, request_id: 'syn-1', kind: 'ticket.created', payload: { ticket_id: 'x', order_id: '' } });
    check('synthetic world: deliver answers with a valid status, not an error', !synD.isError && synD.data?.status === 'rejected', synD);
    const synC = await call(client, 'submit_order', { order_id: 'ord-syn-change', run_id: 'run-syn', kind: 'change', product_id: syn.data.product_id, client_name: 'Contract Check', request_text: 'change', world: { mcp_url: 'synthetic://world', factory_token: 'f', app_token: 'a' } });
    check('synthetic world: change order accepted', synC.data?.accepted === true, synC);

    // A later run reuses the same order id and request ids (factory-contract-check does): it is a fresh order
    const syn2 = await call(client, 'submit_order', { order_id: 'ord-syn', run_id: 'run-syn-2', kind: 'new_product', client_name: 'Contract Check', request_text: 'anything', world: { mcp_url: 'synthetic://world', factory_token: 'f', app_token: 'a' } });
    check('new run reusing an order id gets a new product', syn2.data?.accepted === true && syn2.data?.product_id !== syn.data.product_id && !/already received/.test(syn2.data?.message ?? ''), [syn.data, syn2.data]);
    let syn2State: any;
    for (let k = 0; k < 20 && syn2State?.state !== 'live'; k++) {
      syn2State = (await call(client, 'order_status', { order_id: 'ord-syn' })).data;
      if (syn2State?.state !== 'live') await new Promise((r) => setTimeout(r, 100));
    }
    check('new run: reused order id goes live again', syn2State?.state === 'live', syn2State);
    const synD2 = await call(client, 'deliver', { product_id: syn2.data.product_id, request_id: 'syn-1', kind: 'ticket.created', payload: { ticket_id: 'x', order_id: '' } });
    const rows = new DatabaseSync(join(dataDir, 'harness.sqlite'), { readOnly: true }).prepare(`SELECT product_id FROM deliveries WHERE request_id = 'syn-1'`).all() as { product_id: string }[];
    check('new run: a reused request_id is served afresh for the new product', !synD2.isError && rows.length === 2, rows);

    // a retried message (same webhook-id) returns the first result, even if its body differs
    nextWebhookId = 'msg_retry_1';
    const m1 = await call(client, 'deliver', { product_id: productId, request_id: 'rm-1', kind: 'ticket.created', payload: {} });
    const m2 = await call(client, 'deliver', { product_id: productId, request_id: 'rm-2', kind: 'ticket.created', payload: {} });
    nextWebhookId = undefined;
    check('same webhook-id twice: first result returned, not run again', m1.data?.request_id === 'rm-1' && m2.data?.request_id === 'rm-1', [m1.data, m2.data]);

    // sequential repeat
    const a = await call(client, 'deliver', { product_id: productId, request_id: 'r1', kind: 'ticket.created', payload: { x: 1 } });
    const b = await call(client, 'deliver', { product_id: productId, request_id: 'r1', kind: 'ticket.created', payload: { x: 1 } });
    check('repeat request_id returns the first result', JSON.stringify(a.data) === JSON.stringify(b.data), [a.data, b.data]);
    check('repeat request_id calls the app once', calls.get('r1') === 1, calls.get('r1'));

    // concurrent repeat
    const [c1, c2] = await Promise.all([
      call(client, 'deliver', { product_id: productId, request_id: 'r2', kind: 'ticket.created', payload: {} }),
      call(client, 'deliver', { product_id: productId, request_id: 'r2', kind: 'ticket.created', payload: {} }),
    ]);
    check('concurrent duplicates return the same result', JSON.stringify(c1.data) === JSON.stringify(c2.data), [c1.data, c2.data]);
    check('concurrent duplicates call the app once', calls.get('r2') === 1, calls.get('r2'));

    // switch under traffic: 20 deliveries spread over the switch, none may fail
    await admin('/admin/versions', { product_id: productId, version: 'v2', url: 'http://127.0.0.1:19102', commit_sha: 'bbb' });
    const burst = Array.from({ length: 20 }, (_, i) =>
      new Promise((r) => setTimeout(r, i * 50)).then(() =>
        call(client, 'deliver', { product_id: productId, request_id: `burst-${i}`, kind: 'ticket.created', payload: {} }),
      ),
    );
    await new Promise((r) => setTimeout(r, 400));
    const sw = await admin('/admin/switch', { product_id: productId, version: 'v2' });
    const results = await Promise.all(burst);
    check('switch to v2 succeeded', sw.ok === true, sw);
    check('no delivery failed during the switch', results.every((r) => !r.isError && r.data?.status === 'handled'), results.filter((r) => r.isError));
    const served = results.map((r) => r.data?.served_by_version);
    check('deliveries before the switch served by v1, after by v2', served.includes('v1') && served.includes('v2') && served.lastIndexOf('v1') < served.indexOf('v2'), served);

    const after = await call(client, 'deliver', { product_id: productId, request_id: 'r3', kind: 'ticket.created', payload: {} });
    check('new delivery after switch served by v2', after.data?.served_by_version === 'v2', after.data);
    const old = await call(client, 'deliver', { product_id: productId, request_id: 'r1', kind: 'ticket.created', payload: {} });
    check('old request_id still returns its v1 answer after the switch', old.data?.served_by_version === 'v1', old.data);

    await client.close();
  } finally {
    harness.kill();
    v1.close();
    v2.close();
    rmSync(dataDir, { recursive: true, force: true });
  }

  console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
  if (failures) {
    console.log('\nharness log:\n' + logs.join(''));
    process.exit(1);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
