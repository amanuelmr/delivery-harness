# Rebuild the tables in RESULTS.md from results/figures.json (written by scripts/records.ts).
import json, re
f = json.load(open('results/figures.json'))
s = lambda x: 'n/r' if x is None else f"{x/1000:.1f}"
out = ["### Time per stage, per order (seconds)", "",
       "`received → live` is the order arriving at the front door until its version is live; `received → reported` adds the wait for discovery and the `mark_build_complete` / `report_change_live` call (only where `data/harness.log` covers the run). `n/r` = not recorded: the harness log was not kept before 19 Dec 12:55 UTC, so those runs have only the database's received and live times (CLAIMS.md, gap 7). Every stage of every order used no model: 0 tokens, $0 (`ledger/`).", "",
       "| Run | Order | Kind | discover | build | gate | deploy | report | received → live | received → reported | gate checks |",
       "|---|---|---|---|---|---|---|---|---|---|---|"]
for o in f['orders']:
    st, g = o['stage_ms'], o['gate']
    out.append(f"| `{o['run_id'][:8]}` | {o['order_id']} | {o['kind']} | {s(st['discover'])} | {s(st['build'])} | {s(st['gate'])} | {s(st['deploy'])} | {s(st['report'])} | {s(o['received_to_live_ms'])} | {s(o['received_to_reported_ms'])} | {g['pass']}/{g['tests']} |")
tok = {}
for m in f['models']:
    tok[m['product_id']] = tok.get(m['product_id'], 0) + m['prompt_tokens'] + m['completion_tokens']
out += ["", "### Time and cost per delivery, per run", "",
        "`model tokens` is every model call made by the run's apps (`data/products/<product>/*.log`, event `llm.call`); per delivery is that total divided by the deliveries. Model cost is $0 in every run: Larkspur and the contract-check desk call no model, and Halden's model ran on a free endpoint.", "",
        "| Run | Product | Submitted | Deliveries | handled | deferred | p50 ms | p95 ms | max ms | served by | model tokens | tokens per delivery | cost USD |",
        "|---|---|---|---|---|---|---|---|---|---|---|---|---|"]
checks = []
for r in f['runs']:
    l = r['latency_ms']
    t = sum(tok.get(p, 0) for p in r['products'])
    out.append(f"| `{r['run_id'][:8]}` | {', '.join(r['products'])} | {r['submitted'] or ''} | {r['deliveries']} | {r['handled']} | {r['deferred']} | {l['p50']} | {l['p95']} | {l['max']} | {', '.join(f'{k}: {v}' for k, v in r['by_version'].items())} | {t} | {round(t / r['deliveries']) if r['deliveries'] else 0} | 0 |")
    by_status = r['handled'] + r['deferred'] + r['rejected'] + r.get('no_answer', 0)
    by_version = sum(r['by_version'].values())
    checks.append((r['run_id'][:8], r['deliveries'], by_status, by_version, r.get('no_answer', 0)))
orders_by_run = {}
for o in f['orders']:
    orders_by_run[o['run_id'][:8]] = orders_by_run.get(o['run_id'][:8], 0) + 1
ledger_lines = {}
import glob
for path in glob.glob('ledger/*.jsonl'):
    for line in open(path):
        if line.startswith('{'):
            e = json.loads(line); k = e['run_id'][:8]; ledger_lines[k] = ledger_lines.get(k, 0) + 1
out += ["", "### Do the figures add up?", "",
        "Computed by `scripts/results-tables.py` from the files, every time the tables are rebuilt: deliveries by status (a delivery received but never answered counts as `no answer`: it has no status and no version in the CSV) and by version must equal the deliveries in the run's CSV, and the ledger must hold 5 stage lines (discover, build, gate, deploy, report) per order.", "",
        "| Run | Deliveries (CSV rows) | handled + deferred + rejected + no answer | of which no answer | sum over versions | Orders | Ledger lines | Adds up |", "|---|---|---|---|---|---|---|---|"]
for run, n, st, ver, na in checks:
    o = orders_by_run.get(run, 0); ll = ledger_lines.get(run, 0)
    ok = n == st == ver and ll == 5 * o
    out.append(f"| `{run}` | {n} | {st} | {na} | {ver} | {o} | {ll} | {'yes' if ok else '**no**'} |")
out += ["", "### Model calls and cost", "",
        "| Product | Model | Calls | Prompt tokens | Completion tokens | Mean ms | Cost USD |", "|---|---|---|---|---|---|---|"]
for m in f['models']:
    out.append(f"| {m['product_id']} | {m['model']} | {m['calls']} | {m['prompt_tokens']} | {m['completion_tokens']} | {m['mean_ms']} | {m['cost_usd']} |")
t = open('RESULTS.md').read()
t = re.sub(r'<!-- tables -->.*<!-- /tables -->', '<!-- tables -->\n' + '\n'.join(out) + '\n<!-- /tables -->', t, flags=re.S)
open('RESULTS.md', 'w').write(t)
