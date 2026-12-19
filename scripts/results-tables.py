# Rebuild the tables in RESULTS.md from results/figures.json (written by scripts/records.ts).
import json, re
f = json.load(open('results/figures.json'))
s = lambda x: '' if x is None else f"{x/1000:.1f}"
out = ["### Time per stage, per order (seconds)", "",
       "`received → live` is the order arriving at the front door until its version is live; `received → reported` adds the wait for discovery and the `mark_build_complete` / `report_change_live` call (only where `data/harness.log` covers the run). Blank: not recorded for that run.", "",
       "| Run | Order | Kind | discover | build | gate | deploy | report | received → live | received → reported | gate checks |",
       "|---|---|---|---|---|---|---|---|---|---|---|"]
for o in f['orders']:
    st, g = o['stage_ms'], o['gate']
    out.append(f"| `{o['run_id'][:8]}` | {o['order_id']} | {o['kind']} | {s(st['discover'])} | {s(st['build'])} | {s(st['gate'])} | {s(st['deploy'])} | {s(st['report'])} | {s(o['received_to_live_ms'])} | {s(o['received_to_reported_ms'])} | {g['pass']}/{g['tests']} |")
out += ["", "### Time per delivery, per run", "",
        "| Run | Product | Submitted | Deliveries | handled | deferred | p50 ms | p95 ms | max ms | served by |",
        "|---|---|---|---|---|---|---|---|---|---|"]
for r in f['runs']:
    l = r['latency_ms']
    out.append(f"| `{r['run_id'][:8]}` | {', '.join(r['products'])} | {r['submitted'] or ''} | {r['deliveries']} | {r['handled']} | {r['deferred']} | {l['p50']} | {l['p95']} | {l['max']} | {', '.join(f'{k}: {v}' for k, v in r['by_version'].items())} |")
out += ["", "### Model calls and cost", "",
        "| Product | Model | Calls | Prompt tokens | Completion tokens | Mean ms | Cost USD |", "|---|---|---|---|---|---|---|"]
for m in f['models']:
    out.append(f"| {m['product_id']} | {m['model']} | {m['calls']} | {m['prompt_tokens']} | {m['completion_tokens']} | {m['mean_ms']} | {m['cost_usd']} |")
t = open('RESULTS.md').read()
t = re.sub(r'<!-- tables -->.*<!-- /tables -->', '<!-- tables -->\n' + '\n'.join(out) + '\n<!-- /tables -->', t, flags=re.S)
open('RESULTS.md', 'w').write(t)
