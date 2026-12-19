// The front door: Factory contract v1 over two transports.
//   HTTPS: an MCP server (Streamable HTTP, stateless) on POST / or /mcp, every call checked with
//          Standard Webhooks signatures; world webhooks on POST /webhooks/<product_id>.
//   Relay: when SIMHOURS_RELAY_KEY is set, src/relay.ts connects out to Sim Hours and takes the
//          same calls from its inbox (no public address needed).
// Both transports run the same tool code (src/tools.ts).
// GET /healthz: liveness, no auth. Admin port (127.0.0.1 only): operator endpoints, never exposed.

import express, { type Request, type Response } from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import * as z from 'zod';
import { config } from './config.ts';
import { verifyWebhook } from './auth.ts';
import { callTool } from './tools.ts';
import { handleWorldWebhook, worldOf } from './webhooks.ts';
import { bootPipeline, stopAll, initProductGit } from './pipeline.ts';
import { startRelay } from './relay.ts';
import { registerVersion, waitHealthy, switchLive, listVersions, ensureProduct, inflightCount } from './versions.ts';
import { db } from './db.ts';
import { log } from './log.ts';

function asMcp(out: { result: Record<string, unknown>; isError: boolean }) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(out.result) }],
    ...(out.isError ? { isError: true } : { structuredContent: out.result }),
  };
}

function buildMcpServer(messageId: string | undefined): McpServer {
  const server = new McpServer({ name: config.name, version: config.version });
  const tool = (name: string, description: string, inputSchema: z.ZodRawShape) =>
    server.registerTool(name, { description, inputSchema }, async (args: unknown) => asMcp(await callTool(name, args, messageId)));

  tool('describe', 'Describe this harness (Factory contract v1).', {});
  tool('submit_order', 'Accept a new_product or change order. Answers fast and works in the background. Idempotent on order_id.', {
    order_id: z.string(),
    run_id: z.string().optional(),
    kind: z.string(),
    product_id: z.string().optional(),
    client_name: z.string().optional(),
    request_text: z.string().optional(),
    world: z.looseObject({}).optional(),
    virtual_now: z.string().optional(),
    model_gateway: z.unknown().optional(),
  });
  tool('order_status', 'State of an order.', { order_id: z.string() });
  tool("deliver", "Pass a live request to the product's live version. Idempotent on request_id.", {
    product_id: z.string(),
    request_id: z.string(),
    kind: z.string(),
    virtual_now: z.string().optional(),
    payload: z.unknown().optional(),
  });
  return server;
}

// ---------- public front door ----------

const app = express();
app.disable('x-powered-by');

app.get('/healthz', (_req, res) => {
  res.json({ ok: true, name: config.name, version: config.version, relay: Boolean(config.relayKey) });
});

app.use(express.raw({ type: () => true, limit: '10mb' }));

function checkSignature(req: Request, res: Response, secret: string): string | undefined | false {
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  if (!secret) {
    if (config.allowUnsigned) return req.header('webhook-id') ?? undefined;
    res.status(503).json({ error: 'SIMHOURS_SIGNING_SECRET is not configured' });
    return false;
  }
  const auth = verifyWebhook({
    secret,
    id: req.header('webhook-id'),
    timestamp: req.header('webhook-timestamp'),
    signature: req.header('webhook-signature'),
    rawBody: raw,
    toleranceSec: config.signatureToleranceSec,
  });
  if (!auth.ok) {
    log('auth.rejected', { reason: auth.reason, path: req.path });
    res.status(401).json({ error: 'unauthorized', reason: auth.reason });
    return false;
  }
  return auth.webhookId;
}

async function handleMcp(req: Request, res: Response): Promise<void> {
  const webhookId = checkSignature(req, res, config.signingSecret);
  if (webhookId === false) return;

  if (req.method !== 'POST') {
    res.status(405).set('allow', 'POST').json({ error: 'method not allowed; stateless server, use POST' });
    return;
  }

  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  let parsed: unknown;
  try {
    parsed = raw.length ? JSON.parse(raw.toString('utf8')) : undefined;
  } catch {
    res.status(400).json({ jsonrpc: '2.0', error: { code: -32700, message: 'parse error' }, id: null });
    return;
  }

  // Be lenient with clients that only send Accept: application/json.
  const accept = req.headers.accept ?? '';
  if (!accept.includes('text/event-stream') || !accept.includes('application/json')) {
    req.headers.accept = 'application/json, text/event-stream';
  }

  const server = buildMcpServer(webhookId);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => {
    void transport.close();
    void server.close();
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, parsed);
  } catch (e) {
    log('mcp.error', { error: e instanceof Error ? e.message : String(e) });
    if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'internal error' }, id: null });
  }
}

app.all(['/', '/mcp'], handleMcp);

// World webhooks over HTTPS, signed with that run's world.webhook_secret.
app.post('/webhooks/:product_id', async (req, res) => {
  const productId = String(req.params.product_id);
  const world = worldOf(productId);
  if (!world) return void res.status(404).json({ error: 'unknown product' });
  const webhookId = checkSignature(req, res, String(world.webhook_secret ?? ''));
  if (webhookId === false) return;
  let envelope: any;
  try {
    envelope = JSON.parse((req.body as Buffer).toString('utf8'));
  } catch {
    return void res.status(400).json({ error: 'bad json' });
  }
  try {
    const r = await handleWorldWebhook(productId, webhookId ?? `${envelope?.type}:${Date.now()}`, envelope);
    res.json({ received: true, status: r.status });
  } catch (e) {
    // not stored: the world retries at +5 s, +30 s, +2 min
    res.status(503).json({ error: e instanceof Error ? e.message : String(e) });
  }
});

// ---------- admin (localhost only) ----------

const admin = express();
admin.use(express.json());

admin.get('/admin/status', (_req, res) => {
  const products = db.prepare(`SELECT * FROM products`).all();
  const versions = listVersions().map((v) => ({ ...v, inflight: inflightCount(v.product_id, v.version) }));
  const orders = db.prepare(`SELECT order_id, run_id, kind, product_id, state, stage, note, updated_at FROM orders`).all();
  const deliveries = db.prepare(`SELECT COUNT(*) AS n, status FROM deliveries GROUP BY status`).all();
  res.json({ products, versions, orders, deliveries });
});

admin.post('/admin/products', (req, res) => {
  const { product_id, client_name } = req.body ?? {};
  if (!product_id) return void res.status(400).json({ error: 'product_id required' });
  ensureProduct(product_id, client_name ?? null, null);
  res.json({ ok: true });
});

admin.post('/admin/versions', async (req, res) => {
  const { product_id, version, url, commit_sha } = req.body ?? {};
  if (!product_id || !version || !url) return void res.status(400).json({ error: 'product_id, version, url required' });
  registerVersion(product_id, version, url, commit_sha ?? null);
  const healthy = await waitHealthy(product_id, version, 10_000);
  res.json({ ok: healthy });
});

admin.post('/admin/switch', async (req, res) => {
  const { product_id, version } = req.body ?? {};
  try {
    const r = await switchLive(product_id, version);
    log('version.switched', { product_id, version, previous: r.previous });
    res.json({ ok: true, ...r });
  } catch (e) {
    res.status(409).json({ ok: false, error: e instanceof Error ? e.message : String(e) });
  }
});

// ---------- start ----------

app.listen(config.port, () => {
  log('frontdoor.listening', { port: config.port, signed: Boolean(config.signingSecret), relay: Boolean(config.relayKey), allowUnsigned: config.allowUnsigned });
});
admin.listen(config.adminPort, '127.0.0.1', () => {
  log('admin.listening', { port: config.adminPort, host: '127.0.0.1' });
});

bootPipeline().catch((e) => log('pipeline.boot_error', { error: e instanceof Error ? e.message : String(e) }));
if (config.relayKey) startRelay();
void initProductGit();

// App versions are child processes: stop them with the front door.
for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    stopAll();
    process.exit(0);
  });
}
