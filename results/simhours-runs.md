# Sim Hours runs of the `trp2-harness` endpoint

Copied from Sim Hours, My agents → Endpoints → trp2-harness (runs list), on 19 Dec 2026 at about 17:20 UTC. Times are as the page shows them, in East Africa Time (UTC+3). Run ids are from the harness's own order records (`data/harness.sqlite`, table `orders`) and from each run's Sim Hours page (`/practice/runs/<run_id>/debrief`).

| Scenario | Opened (EAT) | Score | Run id | Notes |
|---|---|---|---|---|
| factory-contract-check | 16 Dec 06:59 | 89 | 01a27d01-2bf4-73fd-b0bd-dfb5b6e579d8 | schedule-1 not handled |
| factory-contract-check | 16 Dec 07:13 | 0 | 01a27d0e… | stuck: order ids reused across runs (fixed) |
| factory-contract-check | 16 Dec 07:26 | 100 | 01a27d1a-04ed-7087-89c5-79ce1c1a0411 | |
| halden-trail | 16 Dec 08:34 | 53 | 01a27d58-c0cb-7013-80ba-c79f7a03bfe6 | |
| halden-trail | 16 Dec 09:13 | 91 | 01a27d7c-79f9-71e5-b97a-b609e4443124 | |
| halden-trail | 16 Dec 10:20 | 94 | 01a27db9-283c-7460-add9-488e6d44804b | |
| halden-trail | 16 Dec 11:45 | **100, submitted (Interim)** | 01a27e07-80fb-7144-bb69-5c0ccb2c83a4 | |
| factory-contract-check | 18 Dec 14:44 | 90 | 01a288f7-7a50-7618-b04a-8bc782bdadd5 | check-change-1 endpoint timeout |
| factory-contract-check | 19 Dec 15:57 | 100 | 01a28e61-3eb5-7231-9898-53f8a53eeacd | |
| larkspur-pantry | 19 Dec 16:00 | 57 | 01a28e63-e6a4-766e-96fe-da5534cff137 | first run: generic desk, Larkspur rules not built yet |
| larkspur-pantry | 19 Dec 17:00 | 92 | 01a28e9a-831c-75f0-8a0b-7d3a789f300d | |
| larkspur-pantry | 19 Dec 17:50 | 0 | 01a28ec8-88b0-7114-b8e8-e7a598fbc4c1 | submit_order never reached the harness (Sim Hours overload); run ended by us |
| factory-contract-check | 19 Dec 18:02 | 0 | 01a28ed3-34aa-7224-8ee5-d76f49af5ce4 | order lost during the same overload |
| factory-contract-check | 19 Dec 18:18 | 100 | 01a28ee1-9cf5-76b0-9a85-e931bd7abda8 | |
| larkspur-pantry | 19 Dec 18:20 | **98, best** | 01a28ee3-eb6e-7458-b364-763d7c72b782 | to be submitted as Final 1 |
| factory-contract-check | 19 Dec 19:12 | 100 | 01a28f13-3e28-7147-b26c-afe9d7b6a71f | |
| larkspur-pantry | 19 Dec 19:15 | 87 | 01a28f15-f4ac-764f-8aeb-cd92734ab4ff | world calls timed out 16:31–16:57 UTC |
| factory-contract-check | 19 Dec 20:30 | 100 | 01a28f5a-e731-70e2-8c74-9fc8208894bb | after the outage, before Larkspur run 6 |
| larkspur-pantry | 19 Dec 20:31 | 94 | 01a28f5c-36a0-71c3-95b8-2a97b20ebcb3 | world calls timed out again from about 17:51 UTC |
| factory-contract-check | 19 Dec 21:30 | 100 | 01a28f91-c5c2-774d-ba12-5bafd915d547 | first run with the GitHub App live: repo, issues and bot commits made during the run |
| factory-contract-check | 19 Dec 22:08 | change order failed | 01a28fb4-6d12-74b2-b8b3-f3e52daf75e4 | `report_change_live` queued behind a slow discovery answer; fixed in `0d8d484` |
| larkspur-pantry | 19 Dec 23:47 | 98 | 01a2900f-4412-7375-9ab7-731e3eaedbe5 | **submitted as Final 1**; GitHub App live: repo, issues #1 #2, bot commits `490b695` `ba86d5b` |

Per-axis results read from the debrief pages are in `results/debriefs.json`.
