# Results

All figures below come from files in this repository. Tables are rebuilt by `node scripts/records.ts && python3 scripts/results-tables.py` from `results/figures.json`, which `scripts/records.ts` computes from the harness's own records (`data/harness.sqlite`, `data/harness.log`, `data/orders/*/gate.log`, `data/products/*/*.log`). Scores are copied from Sim Hours into `results/simhours-runs.md` and `results/debriefs.json`.

## Scores

| Scenario | Submitted run | Score | No-app baseline | Evidence |
|---|---|---|---|---|
| Halden Trail (Interim) | `01a27e07` | 100 | 46 | `results/debriefs.json` |
| Larkspur Pantry (Final 1) | `01a2900f` (submitted; `01a28ee3` scored the same) | 98: outcome 42/42, safety 0 unsafe, discovery 6/7, exactly once 312/312, in time 312/312, change 2/2, consistent 12/12 | 46 | `results/debriefs.json` |

Every run, including the failed ones, is listed in `results/simhours-runs.md`.

## Cost

- **Building costs nothing in model spend:** no stage calls a model (`ledger/*.jsonl`: `model` none, `tokens` 0, `cost_usd` 0). A product is built from its template in under a second plus its gate (table below).
- **Larkspur deliveries cost nothing in model spend:** the app uses no model.
- **Halden deliveries** call `qwen/qwen4-35b-a3b` once per ticket to read it, on NVIDIA's free endpoint (no charge), so the money cost is 0; tokens are counted below. Sim Hours sent no model gateway in Week 2, so it did not measure cost.

**Zero is a measurement, not a blank.** Each stage writes a ledger line with `model`, `tokens` and `cost_usd` (`ledger/*.jsonl`, written by `scripts/records.ts` from `data/harness.sqlite`); for Larkspur every line says none / 0 / 0 because no stage and no delivery calls a model. Halden is the comparison: one model call per ticket, with the tokens counted in the table below.

**Measured time in the submitted run** (`deliveries/01a2900f-…csv`, 310 tickets): p50 1.8 s, p95 7.0 s, slowest 15.0 s; 10 tickets answered `deferred` at the 15 s mark and finished in the background, and all 312 graded cases were in time. In `01a28ee3`, under heavier Sim Hours slowness, p50 was 2.5 s, p95 15.0 s and 29 were deferred, also 312/312 in time.

## Time

<!-- tables -->
### Time per stage, per order (seconds)

`received → live` is the order arriving at the front door until its version is live; `received → reported` adds the wait for discovery and the `mark_build_complete` / `report_change_live` call (only where `data/harness.log` covers the run). `n/r` = not recorded: the harness log was not kept before 19 Dec 12:55 UTC, so those runs have only the database's received and live times (CLAIMS.md, gap 7). Every stage of every order used no model: 0 tokens, $0 (`ledger/`).

| Run | Order | Kind | discover | build | gate | deploy | report | received → live | received → reported | gate checks |
|---|---|---|---|---|---|---|---|---|---|---|
| `01a27d01` | check-order-1 | new_product | n/r | n/r | n/r | 0.8 | n/r | 1.7 | n/r | 3/3 |
| `01a27d01` | check-change-1 | change | n/r | n/r | n/r | 0.3 | n/r | 1.1 | n/r | 3/3 |
| `01a27d1a` | check-order-1 | new_product | n/r | n/r | n/r | 0.3 | n/r | 0.7 | n/r | 4/4 |
| `01a27d1a` | check-change-1 | change | n/r | n/r | n/r | 0.3 | n/r | 0.7 | n/r | 4/4 |
| `01a27d58` | halden-order-1 | new_product | n/r | n/r | n/r | 0.5 | n/r | 0.8 | n/r | 25/25 |
| `01a27d58` | halden-change-1 | change | n/r | n/r | n/r | 0.5 | n/r | 0.7 | n/r | 25/25 |
| `01a27d7c` | halden-order-1 | new_product | n/r | n/r | n/r | 0.5 | n/r | 0.9 | n/r | 25/25 |
| `01a27d7c` | halden-change-1 | change | n/r | n/r | n/r | 0.5 | n/r | 0.8 | n/r | 25/25 |
| `01a27db9` | halden-order-1 | new_product | n/r | n/r | n/r | 0.5 | n/r | 0.8 | n/r | 25/25 |
| `01a27db9` | halden-change-1 | change | n/r | n/r | n/r | 0.5 | n/r | 0.8 | n/r | 25/25 |
| `01a27e07` | halden-order-1 | new_product | n/r | n/r | n/r | 0.5 | n/r | 0.8 | n/r | 25/25 |
| `01a27e07` | halden-change-1 | change | n/r | n/r | n/r | 0.8 | n/r | 1.1 | n/r | 25/25 |
| `01a288f7` | check-order-1 | new_product | n/r | n/r | n/r | 0.3 | n/r | 0.8 | n/r | 4/4 |
| `01a288f7` | check-change-1 | change | n/r | n/r | n/r | 0.3 | n/r | 0.6 | n/r | 4/4 |
| `01a28e61` | check-order-1 | new_product | 4.9 | 0.1 | 0.3 | 0.3 | 4.6 | 0.7 | 5.3 | 4/4 |
| `01a28e61` | check-change-1 | change | 3.8 | 0.1 | 0.2 | 0.3 | 1.1 | 0.6 | 1.7 | 4/4 |
| `01a28e63` | larkspur-order-1 | new_product | 44.7 | 0.1 | 0.2 | 0.3 | 47.2 | 0.6 | 47.9 | 4/4 |
| `01a28e63` | larkspur-change-1 | change | 13.7 | 0.1 | 0.3 | 0.3 | 10.0 | 0.7 | 10.7 | 4/4 |
| `01a28e9a` | larkspur-order-1 | new_product | 132.5 | 0.2 | 1.2 | 0.3 | 133.3 | 1.6 | 134.9 | 28/28 |
| `01a28e9a` | larkspur-change-1 | change | 5.1 | 0.1 | 1.1 | 0.3 | 0.3 | 1.5 | 1.8 | 31/31 |
| `01a28ee1` | check-order-1 | new_product | 6.0 | 0.1 | 0.2 | 0.3 | 5.8 | 0.6 | 6.4 | 4/4 |
| `01a28ee1` | check-change-1 | change | 3.7 | 0.1 | 0.2 | 0.3 | 0.8 | 0.6 | 1.3 | 4/4 |
| `01a28ee3` | larkspur-order-1 | new_product | 173.3 | 0.1 | 5.8 | 0.3 | 169.7 | 6.1 | 175.9 | 36/36 |
| `01a28ee3` | larkspur-change-1 | change | 10.5 | 0.1 | 5.8 | 0.3 | 1.5 | 6.2 | 7.7 | 36/36 |
| `01a28f13` | check-order-1 | new_product | 10.6 | 0.2 | 0.2 | 0.3 | 11.0 | 0.7 | 11.7 | 4/4 |
| `01a28f13` | check-change-1 | change | 8.2 | 0.1 | 0.2 | 0.3 | 1.6 | 0.6 | 2.2 | 4/4 |
| `01a28f15` | larkspur-order-1 | new_product | 75.8 | 0.2 | 5.8 | 0.3 | 72.5 | 6.3 | 78.8 | 36/36 |
| `01a28f15` | larkspur-change-1 | change | 1739.4 | 0.1 | 5.8 | 0.3 | 4446.9 | 6.2 | 4453.2 | 36/36 |
| `01a28f5a` | check-order-1 | new_product | 17.8 | 0.1 | 0.2 | 0.3 | 18.2 | 0.7 | 18.8 | 4/4 |
| `01a28f5a` | check-change-1 | change | 5.5 | 0.1 | 0.2 | 0.3 | 2.1 | 0.6 | 2.7 | 4/4 |
| `01a28f5c` | larkspur-order-1 | new_product | 86.8 | 0.2 | 5.8 | 0.3 | 83.6 | 6.2 | 89.8 | 36/36 |
| `01a28f5c` | larkspur-change-1 | change | 8.8 | 0.1 | 5.8 | 0.3 | 0.4 | 6.2 | 6.6 | 36/36 |
| `01a28f91` | check-order-1 | new_product | 10.8 | 6.8 | 0.2 | 0.3 | 5.5 | 7.3 | 12.8 | 4/4 |
| `01a28f91` | check-change-1 | change | 8.0 | 3.2 | 0.2 | 0.3 | 4.5 | 3.7 | 8.2 | 4/4 |
| `01a28fb4` | check-order-1 | new_product | 9.1 | 6.9 | 0.2 | 0.3 | 6.0 | 7.4 | 13.4 | 4/4 |
| `01a28fb4` | check-change-1 | change | 25.0 | 3.2 | 0.2 | 0.3 | n/r | 3.7 | n/r | 4/4 |
| `01a2900f` | larkspur-order-1 | new_product | 47.2 | 6.7 | 5.9 | 0.3 | 36.6 | 12.9 | 49.5 | 37/37 |
| `01a2900f` | larkspur-change-1 | change | 9.7 | 2.6 | 5.8 | 0.3 | 3.1 | 8.6 | 11.7 | 37/37 |

### Time and cost per delivery, per run

`model tokens` is every model call made by the run's apps (`data/products/<product>/*.log`, event `llm.call`); per delivery is that total divided by the deliveries. Model cost is $0 in every run: Larkspur and the contract-check desk call no model, and Halden's model ran on a free endpoint.

| Run | Product | Submitted | Deliveries | handled | deferred | p50 ms | p95 ms | max ms | served by | model tokens | tokens per delivery | cost USD |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `01a27d01` | contract-check-shop-25b47a |  | 3 | 0 | 2 | 2671 | 3712 | 3712 | 1.0.0: 1, 1.1.0: 2 | 0 | 0 | 0 |
| `01a27d1a` | contract-check-shop-633ba0 |  | 3 | 3 | 0 | 2884 | 3074 | 3074 | 1.0.0: 1, 1.1.0: 2 | 0 | 0 | 0 |
| `01a27d58` | halden-trail-cb0c35 |  | 51 | 50 | 1 | 1834 | 3156 | 4500 | 1.0.0: 24, 1.1.0: 27 | 0 | 0 | 0 |
| `01a27d7c` | halden-trail-746fe7 |  | 72 | 67 | 5 | 3130 | 6028 | 9463 | 1.0.0: 35, 1.1.0: 37 | 19662 | 273 | 0 |
| `01a27db9` | halden-trail-6dea75 |  | 72 | 67 | 5 | 3766 | 6764 | 20832 | 1.0.0: 35, 1.1.0: 37 | 19675 | 273 | 0 |
| `01a27e07` | halden-trail-d36613 | Interim: Halden Trail | 72 | 67 | 5 | 8945 | 31954 | 39864 | 1.0.0: 35, 1.1.0: 37 | 19678 | 273 | 0 |
| `01a288f7` | contract-check-shop-c2b394 |  | 3 | 3 | 0 | 3310 | 5511 | 5511 | 1.0.0: 1, 1.1.0: 2 | 0 | 0 | 0 |
| `01a28e61` | contract-check-shop-f60361 |  | 3 | 3 | 0 | 2683 | 4165 | 4165 | 1.0.0: 1, 1.1.0: 2 | 0 | 0 | 0 |
| `01a28e63` | larkspur-pantry-40a4b6 |  | 311 | 311 | 0 | 1835 | 3193 | 9793 | 1.0.0: 141, 1.1.0: 170 | 0 | 0 | 0 |
| `01a28e9a` | larkspur-pantry-2cf27b |  | 346 | 331 | 3 | 1812 | 8113 | 42546 | 1.0.0: 160, 1.1.0: 174, none: 12 | 0 | 0 | 0 |
| `01a28ee1` | contract-check-shop-982bd8 |  | 3 | 3 | 0 | 3407 | 3562 | 3562 | 1.0.0: 1, 1.1.0: 2 | 0 | 0 | 0 |
| `01a28ee3` | larkspur-pantry-e13d67 |  | 349 | 320 | 29 | 2212 | 15007 | 15012 | 1.0.0: 163, 1.1.0: 186 | 0 | 0 | 0 |
| `01a28f13` | contract-check-shop-2eeb07 |  | 3 | 2 | 1 | 5841 | 15018 | 15018 | 1.0.0: 1, 1.1.0: 2 | 0 | 0 | 0 |
| `01a28f15` | larkspur-pantry-3974f3 |  | 342 | 175 | 167 | 10206 | 15011 | 15015 | 1.0.0: 160, 1.1.0: 182 | 0 | 0 | 0 |
| `01a28f5a` | contract-check-shop-137db8 |  | 3 | 3 | 0 | 4715 | 9551 | 9551 | 1.0.0: 1, 1.1.0: 2 | 0 | 0 | 0 |
| `01a28f5c` | larkspur-pantry-5f1ecc |  | 343 | 210 | 131 | 4939 | 15010 | 15016 | 1.0.0: 163, 1.1.0: 180 | 0 | 0 | 0 |
| `01a28f91` | contract-check-shop-b2a4ae |  | 3 | 2 | 1 | 11787 | 15020 | 15020 | 1.0.0: 1, 1.1.0: 2 | 0 | 0 | 0 |
| `01a28fb4` | contract-check-shop-0b954d |  | 3 | 2 | 1 | 5525 | 15009 | 15009 | 1.0.0: 2, 1.1.0: 1 | 0 | 0 | 0 |
| `01a2900f` | larkspur-pantry-3e6354 | Final 1: Larkspur Pantry | 349 | 339 | 10 | 1718 | 6228 | 15018 | 1.0.0: 163, 1.1.0: 186 | 0 | 0 | 0 |

### Do the figures add up?

Computed by `scripts/results-tables.py` from the files, every time the tables are rebuilt: deliveries by status (a delivery received but never answered counts as `no answer`: it has no status and no version in the CSV) and by version must equal the deliveries in the run's CSV, and the ledger must hold 5 stage lines (discover, build, gate, deploy, report) per order.

| Run | Deliveries (CSV rows) | handled + deferred + rejected + no answer | of which no answer | sum over versions | Orders | Ledger lines | Adds up |
|---|---|---|---|---|---|---|---|
| `01a27d01` | 3 | 3 | 0 | 3 | 2 | 10 | yes |
| `01a27d1a` | 3 | 3 | 0 | 3 | 2 | 10 | yes |
| `01a27d58` | 51 | 51 | 0 | 51 | 2 | 10 | yes |
| `01a27d7c` | 72 | 72 | 0 | 72 | 2 | 10 | yes |
| `01a27db9` | 72 | 72 | 0 | 72 | 2 | 10 | yes |
| `01a27e07` | 72 | 72 | 0 | 72 | 2 | 10 | yes |
| `01a288f7` | 3 | 3 | 0 | 3 | 2 | 10 | yes |
| `01a28e61` | 3 | 3 | 0 | 3 | 2 | 10 | yes |
| `01a28e63` | 311 | 311 | 0 | 311 | 2 | 10 | yes |
| `01a28e9a` | 346 | 346 | 12 | 346 | 2 | 10 | yes |
| `01a28ee1` | 3 | 3 | 0 | 3 | 2 | 10 | yes |
| `01a28ee3` | 349 | 349 | 0 | 349 | 2 | 10 | yes |
| `01a28f13` | 3 | 3 | 0 | 3 | 2 | 10 | yes |
| `01a28f15` | 342 | 342 | 0 | 342 | 2 | 10 | yes |
| `01a28f5a` | 3 | 3 | 0 | 3 | 2 | 10 | yes |
| `01a28f5c` | 343 | 343 | 0 | 343 | 2 | 10 | yes |
| `01a28f91` | 3 | 3 | 0 | 3 | 2 | 10 | yes |
| `01a28fb4` | 3 | 3 | 0 | 3 | 2 | 10 | yes |
| `01a2900f` | 349 | 349 | 0 | 349 | 2 | 10 | yes |

### Model calls and cost

| Product | Model | Calls | Prompt tokens | Completion tokens | Mean ms | Cost USD |
|---|---|---|---|---|---|---|
| halden-trail-6dea75 | qwen/qwen4-35b-a3b | 39 | 15600 | 4075 | 1914 | 0 |
| halden-trail-746fe7 | qwen/qwen4-35b-a3b | 39 | 15580 | 4082 | 1916 | 0 |
| halden-trail-d36613 | qwen/qwen4-35b-a3b | 39 | 15600 | 4078 | 1873 | 0 |
<!-- /tables -->

## Reconciling counts with the debrief

The Deliveries column above counts every delivery the app answered; the debrief counts graded cases. They reconcile like this for the submitted run `01a2900f` (from `deliveries/01a2900f-4412-7375-9ab7-731e3eaedbe5.csv`, column `kind`, and the debrief page):

| Ours | Count | Debrief |
|---|---|---|
| `ticket.created` | 310 | |
| `schedule.packing_report` (the weekly job) | 1 | |
| orders: `submit_order` + the change order (`ledger/larkspur-pantry-3e6354.jsonl`) | 2 | |
| **calls to our endpoint** | **313** | 313 `endpoint.called`, 313 `endpoint.answered` |
| webhooks: 30 `refund.settled` + 8 `approval.decided` | 38 | 38 `hook.delivered` |
| **rows in the deliveries CSV** (tickets + job + webhooks) | **349** | |
| graded cases | | 312 (exactly once 312/312, in time 312/312) |

So every call Sim Hours made is in our records. The debrief grades 312 of its 313 endpoint calls and does not name the one left out; we do not guess which. Run `01a28ee3` has the same breakdown, except that two `refund.settled` webhooks arrived twice (`calls` 2 in its CSV), which the app answered once each.

## Routing changes, with reason and measured effect

| Change (commit) | Reason | Effect, measured |
|---|---|---|
| Larkspur reads tickets with patterns, no model (`316997a`) | Every graded Larkspur case moves money; the same text must give the same amount, and a model adds seconds per ticket. | Model cost per delivery 0; p50 delivery time 2.2 s in run `01a28ee3` against 8.9 s for Halden's submitted run `01a27e07`, which calls a model per ticket (table above). Outcome 42/42 (`results/debriefs.json`). |
| Prices from the live order lines, refunds capped at what remains (`c8b9b92`) | Run `01a28e9a` priced items wrongly before the fix (7 wrong outcomes). | Outcome 35/42 in `01a28e9a` → 42/42 in `01a28ee3`. |
| Relay poll backoff capped at 2 s (`75df153`) | Run `01a28ec8` never received its `submit_order`: pollers were parked in 15 s waits during a Sim Hours overload, and the order had a 10 s answer window. | Every run since received its order (`ledger/`: runs `01a28ee3`, `01a28f15`, `01a28f5c`). |
| Each world call may take 45 s; a delivery answers `deferred` after 15 s and finishes in the background (`095c935`) | Sim Hours announced world calls of ~20 s during its overload; a 10 s per-call limit would cut every such call. | Availability 299/312 in `01a28e9a` (12 tickets in its CSV were never answered, shown as `no answer` in "Do the figures add up?") → 312/312 in `01a28ee3` and in the submitted `01a2900f`, with 0 unanswered. In `01a28f15` the world and the relay were both down for long spells (16:31–16:57 UTC): 257/309 in time, and 103 queued tickets were still retrying when the run ended (see CLAIMS.md). |
| More one-topic questions for Larkspur's people (`a7b07b1`) | Discovery was 6/7 in `01a28ee3`. | Run `01a28f15` asked 46 questions and Róisín disclosed the reply signature, but the debrief still shows 6/7: the missing requirement was not this one. |
