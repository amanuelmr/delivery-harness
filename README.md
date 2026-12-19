# delivery-harness

A verified delivery harness for Sim Hours (TRP2 Week 2). It serves the **Factory contract v1** front door. It takes an order, asks the client's people what they need, builds and releases the app, serves live traffic, and ships a change order without stopping traffic.

Results on Sim Hours (`results/simhours-runs.md`): Factory contract check 100. Halden Trail 53, 91, 94, then 100 (submitted). Larkspur Pantry, Friday's client: 57, 92, 98, then 98 again in run `01a2900f` (submitted); one run lost its order, and two scored 87 and 94 during Sim Hours outages.

Records: [DESIGN.md](DESIGN.md), [RELEASES.md](RELEASES.md), [RESULTS.md](RESULTS.md), [CLAIMS.md](CLAIMS.md), [ledger/](ledger), [conversations/](conversations), [deliveries/](deliveries), [results/](results). Rebuild them with `node scripts/records.ts && python3 scripts/results-tables.py`.

## How a request moves

1. **Order.** `submit_order` records the order. It is idempotent on `order_id` within a run. The pipeline then does five things:
   - reads the brief and the policy pages;
   - asks the people (discovery);
   - picks the product template and policy version;
   - commits the release to the product's own git repository;
   - runs the test gate, then starts the app, checks its health and reports `mark_build_complete`.
2. **Delivery.** `deliver` is deduplicated on `(product, request_id)`. A repeated delivery gets the saved answer and never acts twice. New deliveries go to the live version, and each answer records which version served it.
3. **Ticket.** The Halden app reads the ticket and finds the order, then applies the policy in a fixed order:
   - **missing order number or matching email:** ask the customer and do nothing else;
   - **injury, legal threat, open payment dispute, or more than 3 returns in 90 days:** hand to a person, with no refund decision;
   - **otherwise:** final sale, defects, return windows, gifts and kits, then the amount (shipping, missing parts, the cap on what was paid).
4. **Approval.** A refund or credit above the limit waits for approval in team chat. If it is rejected, the customer is told a person will follow up, and the ticket goes to a person with no money moved.
5. **Effects.** Every money call carries an idempotency key. A service that answers "unavailable" (503) is retried with the same key, so a retry never pays twice.
6. **Change order.** The next policy version is built and gated, then switched live blue-green. Open tickets keep their old terms, the old version drains and stops, and the switch is reported with `report_change_live`.

## Start it

```bash
cp .env.example .env    # set SIMHOURS_RELAY_KEY (Relay), or SIMHOURS_SIGNING_SECRET + PUBLIC_URL (HTTPS)
npm install
npm start               # front door on :8080, admin API on 127.0.0.1:8081
```

- **Relay (no public address).** Register an endpoint in Sim Hours (My agents → Endpoints, contract factory, transport Relay), put the key in `SIMHOURS_RELAY_KEY`, start the harness and press Check health.
- **GitHub App (product repositories).** Create a GitHub App with Administration, Contents and Issues (read & write), install it on an organization, save its private key as `data/github-app.pem`, and set `GITHUB_APP_ID` and `GITHUB_PRODUCTS_ORG`. The harness then creates a repository per product there, opens an issue per order and pushes each release as the App's bot. `npm run push-products` does this for products built earlier.
- **HTTPS.** Expose port 8080, register `https://<host>/mcp`, and set `SIMHOURS_SIGNING_SECRET` and `PUBLIC_URL`.
- **Local testing without a secret.** Set `ALLOW_UNSIGNED=1`.

### Docker (Sim Hours sandbox)

```bash
docker buildx build --platform linux/amd64 -t delivery-harness .
docker run -p 8080:8080 -e PORT=8080 -e SIMHOURS_RELAY_KEY=... delivery-harness
```

The image serves the front door on `$PORT` and keeps its working files in `SIMHOURS_WORKDIR` (default `/work`). It reads models from `SIMHOURS_MODEL_OPENAI_BASE_URL` and `SIMHOURS_MODEL_API_KEY` when `LLM_*` is not set. The apps it builds run as child processes in the same container.

## Test

```bash
npm run typecheck
npm test                       # policy rules, engine, discovery, status mapping, envelope handling
npm run smoke                  # front door: auth, idempotency, dedupe, version switch under traffic
npm run lock-checks            # examiner step: lock the gate's checks, write checks/COVERAGE.md
npm run planted-bugs           # break each rule in a scratch copy, record what the gate catches
npm run e2e                    # full flow on a fake Sim Hours world over HTTPS
E2E_TRANSPORT=relay npm run e2e   # the same over a fake relay
```

## Coding harnesses and models

- **Products.** Products are built from templates in this repository: `products/halden-trail` (the refund desk), `products/larkspur-pantry` (the meal-box desk) and `products/generic-desk` (hands every ticket to a person, for unknown clients). No coding agent writes product code during a run. `describe` reports `HARNESS_CODING_HARNESSES` and `HARNESS_MODELS` from the environment.
- **Models.** A model only reads the ticket: what the customer asks for, which item and why. Amounts and decisions never come from a model.
  - Main: `qwen/qwen4-35b-a3b` on NVIDIA, with thinking off.
  - Optional second provider: `LLM2_*`.
  - In the sandbox: the Sim Hours model gateway.
  - If no model answers in time, a keyword reader takes over.

## Layout

| Path | Role |
|---|---|
| `src/server.ts` | HTTPS front door (stateless MCP), world webhooks, localhost-only admin API |
| `src/relay.ts` | Relay transport: connects out, polls, acks, replies |
| `src/tools.ts` | the contract tools (`describe`, `submit_order`, `order_status`, `deliver`) |
| `src/orders.ts` | orders, scoped per Sim Hours run (ids are reused across runs) |
| `src/pipeline.ts` | discovery, template and policy, product repo commit, test gate, start, health, release, change order |
| `src/traffic.ts` | delivery dedupe and routing to the live version |
| `src/versions.ts` | version registry, health checks, blue-green switch, drain |
| `src/db.ts` | SQLite store (`node:sqlite`) |
| `src/checks.ts` | the gate's guards: checks must match `checks/lock.json`, every mold rule must have a check |
| `checks/` | `lock.json`, `COVERAGE.md` (rule → checks), `PLANTED-BUGS.md` (what the gate catches) |
| `src/github-app.ts` | the harness's GitHub identity: App JWT, installation token, product repository and issue creation |
| `engine/` | app runtime: world client (envelope, retries, status mapping), exactly-once effects, approvals, model extraction |
| `products/halden-trail/` | refund desk: `rules.ts` (policy as pure code), `policy.v1/v2.json`, `extract.ts`, `adapter.ts`, `reply.ts`, `MOLD.md` |
| `products/larkspur-pantry/` | meal-box desk: `rules.ts`, `policy.v1/v2.json`, `adapter.ts`, `reply.ts`, `index.ts`, `MOLD.md` |
| `test/` | unit tests; the build gate runs these before a version goes live |
| `scripts/` | smoke, end-to-end, model evaluation, `records.ts` (exports the records), `push-products.ts` |

## Credits

- **Libraries:** `@modelcontextprotocol/sdk` (MCP server and client), `express` and `zod`.
- **Contract:** the Factory contract and the Standard Webhooks signature scheme follow the Sim Hours documentation.
- **Coding agent:** the code was written with Claude Code (Anthropic) as a pair: I directed, reviewed and ran it; see CLAIMS.md, gap 1.
- **Everything else is my own code:** `src/`, `engine/`, `products/`, `test/`, `scripts/` and the `Dockerfile`.
