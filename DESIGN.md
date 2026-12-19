# Design

The harness takes an order from Sim Hours, finds out what the client's people need, releases a checked app, serves its live traffic and ships a change while traffic continues. One Node process (`src/server.ts`) holds the front door, the pipeline and the traffic channel; each product version runs as its own child process.

## Front door

`src/tools.ts` implements Factory contract v1 (`describe`, `submit_order`, `order_status`, `deliver`) as an MCP server. Two transports carry the same tools:

- **HTTPS** (`src/server.ts`, `src/auth.ts`): stateless Streamable HTTP; every call is checked against its Standard Webhooks signature, a timestamp more than 5 minutes off is refused, and a `webhook-id` seen before returns the first answer.
- **Relay** (`src/relay.ts`, used for every graded run): the harness connects out to Sim Hours, keeps 3 pollers on `endpoint_inbox_next`, acknowledges each item, and answers with `endpoint_reply`. A failed poll retries after at most 2 s, so a 10-second `submit_order` is not missed during a busy spell (added after run `01a28ec8` lost its order).

`submit_order` answers `accepted` at once and works in the background. Orders are scoped by run (`src/orders.ts`), because Sim Hours reuses order and request ids across runs; the product id is a hash of run id and order id.

## Discovery and the mold

`discover()` in `src/pipeline.ts` reads `view`, the tool list and the policy pages, then asks each person one-topic questions chosen by their role (`ROLE_QUESTIONS`), follows up on "ask me about X" hints, and stops at 55 questions (Sim Hours allows 60). Every question and answer is saved to `data/orders/<order>/discovery.json` and exported to `conversations/`.

The mold of each product is in its template folder: `products/halden-trail/MOLD.md` and `products/larkspur-pantry/MOLD.md`, with the rules as data in `policy.v1.json` / `policy.v2.json`. Each mold names who disclosed each rule and marks every default nobody stated. **The molds were written by hand (with a coding agent, Claude Code) from the logged conversations; the harness does not yet turn a conversation into a mold by itself.** See CLAIMS.md.

## Stages and routing

Each order goes through the same stages, recorded in `ledger/<product>.jsonl` with times, outcome and commit:

| Stage | What runs | Routed to |
|---|---|---|
| discover | `view`, `ask_person`, policy pages | harness code, no model |
| build | copy the product's template and engine, pick the policy version, commit to the product repo | harness code, no model |
| gate | `node --test` on the template's checks | harness code |
| deploy | start the version on a free port, health check, switch live | harness code |
| report | `mark_build_complete` or `report_change_live` | harness code |

A model is used only inside the Halden Trail app, to read what a customer asks for (`engine/llm.ts`: main route `qwen/qwen4-35b-a3b` on NVIDIA, optional second provider `LLM2_*`, keyword reader when no model answers in time). Amounts and decisions never come from a model. The Larkspur app uses no model: its tickets are read with patterns, because every graded case moves money. Routing changes and their measured effects are in RESULTS.md.

## Checks and the gate

Each template lists its checks (`gate` in `TEMPLATES`, `src/pipeline.ts`): `test/halden-rules.test.ts`; `test/larkspur-rules.test.ts` and `test/larkspur-engine.test.ts`; `test/generic-desk.test.ts`. They live in the harness's `test/` folder, outside the product's template folder. The gate runs them before a version may start, writes `data/orders/<order>/gate.log`, and stops the release on any failure. A copy of the checks goes into the product repo so the repo shows what was checked.

Money-moving checks run against a fake world that injects 503s, duplicate approval decisions, re-sent tickets and slow calls (`test/larkspur-engine.test.ts`), so each payout path is exercised more than once. **One rule, its check, and what the check misses.** Rule L4 with L3 (MOLD.md: Tomás approves any office refund in #office-orders first; Aoife approves €300.00 or more in #accounts). Code: `products/larkspur-pantry/rules.ts`, where `isOffice` tests the customer id against `office_customer_prefix` and pushes `office_channel`, then the amount test against `refund_approval_from_cents` pushes the accounts channel. Checks: `test/larkspur-rules.test.ts` "LK-4" (299.99, no approval: the line is exactly €300), "LK-5" (office 300.01: `['office-orders', 'accounts']` in that order) and "LK-6" (office 19.00: Tomás only); `test/larkspur-engine.test.ts` "office order over €300" runs it end to end with a duplicate decision and checks one refund. What these checks cannot catch: (a) an office order placed under a customer id without the `office-` prefix goes straight to L3, because office status is read only from the id; (b) the €300 test is per decision, so one customer splitting a claim across two orders (L6 merges only tickets on the same order) gets two refunds under the line; (c) the tests use the policy file's thresholds, so a wrong number copied into `policy.v1.json` would be tested against itself.

**Guards before the checks run** (`src/checks.ts`, called first by `runGate`). The check files must match `checks/lock.json`; locking is its own step (`npm run lock-checks`), and the build stage writes only into the product's repository, so a builder cannot change a check without the gate failing. Every rule in the client's mold must be named by a check (`[L3]` at the start of a test title); `checks/COVERAGE.md` shows each rule and its checks. `checks/PLANTED-BUGS.md` breaks one rule at a time in a scratch copy and records whether the gate caught it: 8 of 10 at first, 10 of 10 after two boundary checks were added. The checks, templates and lock are still written by one person (CLAIMS.md, gap 3).

**What the gate does to traffic.** A version is started only after its gate passes. If the gate fails, `runOrder` stops before `deployVersion`: the new version never runs, `switchLive` is never called, and the live pointer stays on the version already serving, so customers see no change.

## Deployment and the traffic channel

`src/versions.ts` registers each version, starts it as a child process, waits for `/health`, and marks one version live per product. `src/traffic.ts` passes each `deliver` to the live version:

- the same `request_id` returns the first saved answer and calls the app once, even when two copies arrive together;
- a failed attempt is not saved, so Sim Hours' retry gets a fresh one; the app's own idempotency keys keep side effects to one;
- every answer records `served_by_version` (see `deliveries/`).

Inside the app (`engine/app.ts`) each money call carries a key built from ticket and line; a 503 is retried with the same key. A delivery still working after 15 s is answered `deferred` and finished in the background; a re-send of a ticket in progress joins that work. Webhooks (`approval.decided`) are deduplicated on the approval id and decision.

## How a change goes live

On a change order the pipeline builds the next policy version, gates it, starts it beside the live one, switches traffic once it is healthy, lets the old version drain its in-flight deliveries, stops it, and calls `report_change_live`. Tickets keep the policy they were opened under, and an approval asked under v1 is paid under v1 even when decided after the switch (state is one SQLite file shared across versions). Deliveries during the switch are served by whichever version is live when they arrive; none is dropped (`deliveries/*.csv`, column `served_by_version`).

## One request, end to end

A ticket in the submitted run: Sim Hours puts a `deliver` call in the relay inbox → a poller in `src/relay.ts` takes it and `handle` passes it to `callTool` (`src/tools.ts`) → `deliver` (`src/traffic.ts`) returns the stored answer if this `request_id` was answered before, or joins the same call if it is still running → otherwise `serve` saves the delivery, takes a slot on the live version with `acquireLive` (`src/versions.ts`) and posts it to that version's `/deliver` → inside the app (`engine/app.ts`) the Larkspur desk reads the ticket, decides with `decide` (`rules.ts`) and makes each money call with an idempotency key; if the work passes 15 s the app answers `deferred` and finishes it as a background job → `serve` stores the answer with `served_by_version`, releases the slot, and the relay replies to Sim Hours.

## Who commits where

Three identities, kept apart: commits to the harness repository are mine (`amanuelmr`), as its developer; product commits made live during a run are the harness's GitHub App, `delivery-harness-amanuelmr[bot]`, which authenticates with a JWT signed by the App's private key and exchanges it for an installation token (`src/github-app.ts`), never with my account; product commits from before the App existed were made by the harness locally as `trp2-harness` and pushed later (RELEASES.md shows which is which).

## Product repositories

Each product gets its own repository under the harness's GitHub App (`src/github-app.ts`): the App creates the repository in the harness's organization, opens an issue per order, and pushes each release as its bot user, with a tag per version. The release commit names its issue and its run. Locally every product repo is also kept in `data/repos/<product>`; `npm run push-products` gives products built before the App existed their repository and issues.
