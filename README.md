# trp2-w2-harness

A verified delivery harness for TRP2 Week 2. It serves the Sim Hours **Factory contract v1** front door.

Status: the whole flow works against a fake Sim Hours shaped like the real one (Factory contract guide and the Halden World Viewer), over both HTTPS and Relay. `submit_order` builds and releases the Halden Trail app by itself (view, gate, start, health, live, `mark_build_complete`), a change order is shipped blue-green while traffic continues (`report_change_live`, old version drained and stopped), and live versions come back after a harness restart. Not yet run against the real Sim Hours world: the field names in `products/halden-trail/adapter.ts` are still guesses. Agent-built products (for the finals) are not built yet.

## Run

```bash
cp .env.example .env          # set SIMHOURS_RELAY_KEY (Relay) or SIMHOURS_SIGNING_SECRET + PUBLIC_URL (HTTPS)
npm install
npm start                     # front door on :8080, admin on 127.0.0.1:8081; with a relay key it also connects out
```

Relay (recommended): register an endpoint in Sim Hours (My agents -> Endpoints, contract factory, transport Relay), put the shown-once key in `SIMHOURS_RELAY_KEY`, start the harness, then press Check health.

HTTPS: `ngrok http --url=abridge-handsfree-lumping.ngrok-free.dev 8080`, register `https://abridge-handsfree-lumping.ngrok-free.dev/mcp`, put the `whsec_…` secret in `SIMHOURS_SIGNING_SECRET` and the address in `PUBLIC_URL`.

For local testing without a secret, set `ALLOW_UNSIGNED=1`.

What the harness keeps per order in `data/orders/<order_id>/`: `view.json`, `tools.json` (the world's real tool schemas), `policy_pages.json`, `discovery.json` (questions and answers), `gate.log`, `mark_build_complete.json`. Relay item shapes: `data/relay/items.jsonl` (keys only). Product repos: `data/repos/<product_id>`.

## Test

```bash
npm run typecheck
npm run smoke                 # front door: auth, idempotency, dedupe, version switch under traffic
npm test                      # Halden rules (E1-E10, edges, change order) + engine end to end on a fake world
npm run e2e                   # submit_order -> pipeline -> 1.0.0 live; webhooks; change under traffic -> 1.1.0; restart
E2E_TRANSPORT=relay npm run e2e              # the same through a fake relay inbox
node --env-file=.env scripts/e2e.ts          # the same with the real models from .env
node --env-file=.env scripts/model-eval.ts   # ticket reading per model: accuracy and time
```

## Models

Ticket reading only (amounts never come from a model). Main: `qwen/qwen4-35b-a3b` on NVIDIA with thinking off. Backup: `nvidia/nemotron-3.5-super-vl:free` on OpenRouter. If both fail within 35 s, the keyword reader answers. See `.env.example`.

## Layout

| File | Role |
|---|---|
| `src/server.ts` | HTTPS front door (stateless MCP), world webhook route, localhost-only admin API |
| `src/tools.ts` | the four contract tools, shared by both transports; answers a repeated message id once |
| `src/relay.ts` | Relay transport: connects out, polls the inbox, acks, handles, replies |
| `src/webhooks.ts` | world webhooks (approval.decided, refund.settled) to the live app version |
| `src/auth.ts` | Standard Webhooks signature check (`webhook-id`, `webhook-timestamp`, `webhook-signature`) |
| `src/orders.ts` | `submit_order` (idempotent on `order_id`), `order_status`, background pipeline hook |
| `src/pipeline.ts` | build and release: discovery (view, tools/list, policy pages, ask_person), template and policy, product repo commit, test gate, app processes, blue-green change, reporting to Sim Hours, restore after restart |
| `src/traffic.ts` | `deliver`: dedupe on `request_id`, route to the live version, record `served_by_version` |
| `src/versions.ts` | version registry, health checks, blue-green switch, in-flight drain |
| `src/db.ts` | SQLite store (built-in `node:sqlite`) |
| `engine/` | generic app runtime: world client with retries, exactly-once effects, shared state, approvals, model extraction, deferred-work queue |
| `products/halden-trail/` | the refund desk: `rules.ts` (pure policy), `policy.v1/v2.json`, `extract.ts` (model + keyword reader), `adapter.ts` (world field names), `index.ts` (handlers), `MOLD.md` |
| `test/` | rules tests, engine tests, fake world |

## Credits

Built on `@modelcontextprotocol/sdk`, `express` and `zod`. Everything in `src/`, `engine/`, `products/`, `test/` and `scripts/` is my own code.
