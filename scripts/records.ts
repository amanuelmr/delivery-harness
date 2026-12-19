// Write the harness's records from its own data, so every figure in the docs has a file behind it.
//   ledger/<product_id>.jsonl     every stage run for every product
//   deliveries/<run_id>.csv       every delivery served in a run: request id, version, status, times
//   conversations/<order>.md      the questions asked and the answers that produced each product's rules
//   RELEASES.md                   every release: product, version, commit, time, Sim Hours run
//   results/figures.json          the figures RESULTS.md quotes (stage, change and delivery times; model tokens)
// Sources: data/harness.sqlite, data/harness.log, data/orders/*/, data/products/*/*.log. Safe to run again.
// Usage: node scripts/records.ts

import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = resolve(import.meta.dirname, '..');
const DATA = join(ROOT, 'data');
const db = new DatabaseSync(join(DATA, 'harness.sqlite'), { readOnly: true });
const rows = (sql: string, ...a: any[]) => db.prepare(sql).all(...a) as any[];
const ms = (a?: string | null, b?: string | null) => (a && b ? Date.parse(b) - Date.parse(a) : null);
const out = (p: string, s: string) => {
  mkdirSync(join(ROOT, p, '..'), { recursive: true });
  writeFileSync(join(ROOT, p), s);
};
const readJsonl = (p: string) =>
  existsSync(p)
    ? readFileSync(p, 'utf8').split('\n').filter((l) => l.startsWith('{')).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean)
    : [];

// The runs submitted for grading (marked in Sim Hours).
const SUBMITTED: Record<string, string> = {
  '01a27e07-80fb-7144-bb69-5c0ccb2c83a4': 'Interim: Halden Trail',
  '01a2900f-4412-7375-9ab7-731e3eaedbe5': 'Final 1: Larkspur Pantry',
};

const orders = rows(`SELECT order_id, run_id, kind, product_id, client_name, state, created_at, updated_at, release_json FROM orders WHERE run_id NOT LIKE 'check-run%' ORDER BY created_at`);
const versions = rows(`SELECT v.product_id, v.version, v.commit_sha, v.state, v.created_at, v.live_at, d.template, d.policy FROM versions v LEFT JOIN deploys d USING (product_id, version)`);
const harnessLog = readJsonl(join(DATA, 'harness.log'));
const stateEvents = harnessLog.filter((e) => e.event === 'order.state');
const discoveredEvents = harnessLog.filter((e) => e.event === 'order.discovered');

// Who made each product commit, and which issue it names: read from the product's own git repository.
const PRODUCTS_ORG = process.env.GITHUB_PRODUCTS_ORG || 'amanuelmr-products';
const commitInfo = (pid: string, sha?: string | null) => {
  if (!sha || !existsSync(join(DATA, 'repos', pid))) return { author: null as string | null, issue: null as string | null };
  try {
    const [author, subject] = execFileSync('git', ['-C', join(DATA, 'repos', pid), 'show', '-s', '--format=%an%n%s', sha], { encoding: 'utf8' }).split('\n');
    return { author, issue: /\(#(\d+)\)$/.exec(subject ?? '')?.[1] ?? null };
  } catch {
    return { author: null, issue: null };
  }
};

const productLogs = new Map<string, any[]>();
for (const pid of existsSync(join(DATA, 'products')) ? readdirSync(join(DATA, 'products')) : []) {
  const dir = join(DATA, 'products', pid);
  productLogs.set(pid, readdirSync(dir).filter((f) => f.endsWith('.log')).flatMap((f) => readJsonl(join(dir, f)).map((e) => ({ ...e, version: f.replace(/\.log$/, '') }))));
}

const gateOf = (orderDir: string) => {
  const p = join(DATA, 'orders', orderDir, 'gate.log');
  if (!existsSync(p)) return null;
  const t = readFileSync(p, 'utf8');
  const n = (k: string) => Number(new RegExp(`ℹ ${k} ([\\d.]+)`).exec(t)?.[1] ?? NaN);
  return { tests: n('tests'), pass: n('pass'), fail: n('fail'), duration_ms: Math.round(n('duration_ms')) };
};
const discoveryOf = (orderDir: string): { persona_id: string; question: string; reply: string }[] => {
  const p = join(DATA, 'orders', orderDir, 'discovery.json');
  if (!existsSync(p)) return [];
  return JSON.parse(readFileSync(p, 'utf8')).map((x: any) => {
    let a = x.answer;
    if (typeof a === 'string') { try { a = JSON.parse(a.replace(/'/g, '"')); } catch { /* plain text */ } }
    const reply = typeof a === 'string' ? a : a?.reply ?? JSON.stringify(a);
    return { persona_id: x.persona_id, question: x.question, reply };
  });
};

// ---------- ledger ----------
const ledger = new Map<string, any[]>();
const figures: any = { generated_from: ['data/harness.sqlite', 'data/harness.log', 'data/orders/*/gate.log', 'data/orders/*/discovery.json', 'data/products/*/*.log'], orders: [], runs: [], models: [] };

for (const o of orders) {
  const base = o.order_id.split('@')[0];
  const v = versions.filter((x) => x.product_id === o.product_id).sort((a, b) => a.created_at.localeCompare(b.created_at))[o.kind === 'change' ? 1 : 0];
  const until = new Date(Date.parse(o.created_at) + 3 * 3600_000).toISOString();
  const ev = stateEvents.filter((e) => e.order_id === base && e.ts >= o.created_at && e.ts <= until);
  const at = (to: string) => ev.find((e) => e.to === to)?.ts ?? null;
  const gate = gateOf(o.order_id);
  const asked = discoveryOf(o.order_id).length;
  const entry = (stage: string, start: string | null, end: string | null, extra: Record<string, unknown>) => ({
    product_id: o.product_id, order_id: base, run_id: o.run_id, kind: o.kind, stage,
    harness: 'trp2-w2-harness pipeline', model: 'none', tokens: 0, cost_usd: 0,
    started_at: start, ended_at: end, duration_ms: ms(start, end), ...extra,
  });
  const precise = ev.length > 0;
  const discoveredAt = discoveredEvents.find((e) => e.order_id === base && e.ts >= o.created_at && e.ts <= until)?.ts ?? null;
  const ci = commitInfo(o.product_id, v?.commit_sha);
  const list = [
    entry('discover', o.created_at, discoveredAt, { outcome: asked ? `${asked} questions asked, answers in conversations/${o.order_id}.md` : 'no questions (change order: rules from the request and the next policy version)', runs_beside: 'build, gate and deploy (a new product is reported only after discovery ends; a change does not wait)', source: discoveredAt ? 'data/harness.log order.discovered' : 'not recorded: harness log not kept for this run' }),
    entry('build', precise ? at('building') : o.created_at, precise ? at('testing') : null, { outcome: `template ${v?.template ?? '?'} with policy v${v?.policy ?? '?'} committed`, commit: v?.commit_sha ?? null, commit_author: ci.author, issue: ci.issue ? Number(ci.issue) : null, repo: `https://github.com/${PRODUCTS_ORG}/${o.product_id}` }),
    entry('gate', precise ? at('testing') : null, precise ? at('deploying') : null, { outcome: gate ? (gate.fail === 0 ? `passed ${gate.pass}/${gate.tests}` : `failed ${gate.fail}/${gate.tests}`) : 'no gate log kept', gate_tests_ms: gate?.duration_ms ?? null, source_gate: gate ? `data/orders/${o.order_id}/gate.log` : null, commit: v?.commit_sha ?? null }),
    entry('deploy', precise ? at('deploying') : v?.created_at ?? null, v?.live_at ?? null, { outcome: v ? `version ${v.version} healthy and switched live` : 'not deployed', version: v?.version ?? null, commit: v?.commit_sha ?? null, source: 'data/harness.sqlite versions' }),
    entry('report', v?.live_at ?? null, precise ? at('live') : null, { outcome: o.kind === 'change' ? (o.state === 'live' ? 'report_change_live accepted' : `order ended ${o.state}`) : (o.state === 'live' ? 'mark_build_complete accepted' : `order ended ${o.state}`), version: v?.version ?? null }),
  ];
  ledger.set(o.product_id, [...(ledger.get(o.product_id) ?? []), ...list]);
  figures.orders.push({
    order_id: base, run_id: o.run_id, product_id: o.product_id, kind: o.kind, final_state: o.state,
    received_at: o.created_at, live_at: v?.live_at ?? null, received_to_live_ms: ms(o.created_at, v?.live_at),
    reported_at: precise ? at('live') : null, received_to_reported_ms: precise ? ms(o.created_at, at('live')) : null,
    stage_ms: Object.fromEntries(list.map((l) => [l.stage, l.duration_ms])), gate, questions: asked, version: v?.version, commit: v?.commit_sha,
  });
}
for (const [pid, list] of ledger) out(`ledger/${pid}.jsonl`, list.map((l) => JSON.stringify(l)).join('\n') + '\n');

// ---------- deliveries ----------
const pct = (xs: number[], p: number) => (xs.length ? xs[Math.min(xs.length - 1, Math.floor((p / 100) * xs.length))] : null);
const byRun = new Map<string, string[]>();
for (const o of orders) byRun.set(o.run_id, [...new Set([...(byRun.get(o.run_id) ?? []), o.product_id])]);
const deliveryIndex: string[] = [];
for (const [run, pids] of byRun) {
  const ds = rows(`SELECT request_id, product_id, kind, served_by_version, status, virtual_now, received_at, answered_at, latency_ms, calls FROM deliveries WHERE product_id IN (${pids.map(() => '?').join(',')}) ORDER BY received_at`, ...pids);
  if (!ds.length) continue;
  const csv = ['request_id,product_id,kind,served_by_version,status,virtual_now,received_at,answered_at,latency_ms,calls']
    .concat(ds.map((d) => [d.request_id, d.product_id, d.kind, d.served_by_version ?? '', d.status ?? '', d.virtual_now ?? '', d.received_at, d.answered_at ?? '', d.latency_ms ?? '', d.calls].map((x) => `"${String(x).replace(/"/g, '""')}"`).join(',')));
  out(`deliveries/${run}.csv`, csv.join('\n') + '\n');
  const lat = ds.map((d) => d.latency_ms).filter((x) => typeof x === 'number').sort((a, b) => a - b);
  const count = (k: string, v: any) => ds.filter((d) => d[k] === v).length;
  const run_fig = {
    run_id: run, products: pids, submitted: SUBMITTED[run] ?? null, deliveries: ds.length,
    handled: count('status', 'handled'), deferred: count('status', 'deferred'), rejected: count('status', 'rejected'), no_answer: ds.filter((d) => !d.status).length,
    repeated_calls: ds.reduce((s, d) => s + (d.calls > 1 ? d.calls - 1 : 0), 0),
    by_version: Object.fromEntries([...new Set(ds.map((d) => d.served_by_version))].map((v) => [v ?? 'none', count('served_by_version', v)])),
    latency_ms: { p50: pct(lat, 50), p95: pct(lat, 95), max: lat.at(-1) ?? null, mean: lat.length ? Math.round(lat.reduce((a, b) => a + b, 0) / lat.length) : null },
    file: `deliveries/${run}.csv`,
  };
  figures.runs.push(run_fig);
  deliveryIndex.push(`| \`${run}\` | ${pids.join(', ')} | ${SUBMITTED[run] ?? ''} | ${ds.length} | ${run_fig.handled} / ${run_fig.deferred} / ${run_fig.rejected} | [${run}.csv](${run}.csv) |`);
}
out('deliveries/README.md', `# Deliveries\n\nOne CSV per Sim Hours run: every delivery the harness served, with its request id, the version that served it, its status and its times. Generated by \`node scripts/records.ts\` from \`data/harness.sqlite\` (table \`deliveries\`).\n\n\`latency_ms\` is the time from the delivery reaching the front door to its answer. \`calls\` above 1 means Sim Hours sent the same request id again and got the first answer back.\n\n**Counting against the debrief.** A row is any delivery to the app, so the Deliveries column is larger than the debrief's case count. For the submitted run \`01a2900f\`: 349 rows = 310 \`ticket.created\` + 1 \`schedule.packing_report\` + 30 \`refund.settled\` + 8 \`approval.decided\`. The 38 webhooks match the debrief's 38 \`hook.delivered\`. The 310 tickets + 1 packing report + the run's 2 orders (\`submit_order\` and the change order, in \`ledger/larkspur-pantry-3e6354.jsonl\`) = 313, the debrief's 313 \`endpoint.called\` / \`endpoint.answered\`. The debrief grades 312 of them (exactly once 312/312, in time 312/312); it does not say which call it leaves out, so we do not claim to know. Same breakdown in run \`01a28ee3\` (two \`refund.settled\` webhooks were sent twice: \`calls\` 2). See RESULTS.md, \"Reconciling counts with the debrief\".\n\n| Run | Products | Submitted as | Deliveries | handled / deferred / rejected | File |\n|---|---|---|---|---|---|\n${deliveryIndex.join('\n')}\n`);

// ---------- model calls ----------
for (const [pid, evs] of productLogs) {
  const calls = evs.filter((e) => e.event === 'llm.call');
  if (!calls.length) continue;
  const models = [...new Set(calls.map((c) => c.model))];
  for (const m of models) {
    const c = calls.filter((x) => x.model === m);
    figures.models.push({
      product_id: pid, model: m, calls: c.length,
      prompt_tokens: c.reduce((s, x) => s + (x.prompt_tokens ?? 0), 0), completion_tokens: c.reduce((s, x) => s + (x.completion_tokens ?? 0), 0),
      mean_ms: Math.round(c.reduce((s, x) => s + (x.ms ?? 0), 0) / c.length), cost_usd: 0, cost_basis: 'NVIDIA free endpoint (build.nvidia.com), no charge',
      source: `data/products/${pid}/*.log (event llm.call)`,
    });
  }
}
out('results/figures.json', JSON.stringify(figures, null, 2) + '\n');

// ---------- conversations ----------
const FALLBACK = /^(Ask me about|We want every customer|I look after|Most tickets are|What would you like|At 09:00)/;
for (const o of orders) {
  const qa = discoveryOf(o.order_id);
  if (!qa.length) continue;
  const people = [...new Set(qa.map((x) => x.persona_id))];
  const body = people.map((p) => `## ${p}\n\n` + qa.filter((x) => x.persona_id === p).map((x) => `- **Q:** ${x.question}\n  **A:** ${x.reply}${FALLBACK.test(x.reply) ? '  _(general reply: no rule disclosed)_' : ''}`).join('\n')).join('\n\n');
  out(`conversations/${o.order_id}.md`, `# ${o.client_name ?? o.product_id}: ${o.order_id.split('@')[0]} (run ${o.run_id})\n\nProduct \`${o.product_id}\`. ${qa.length} questions asked through \`ask_person\` during the order phase, as saved by the harness in \`data/orders/${o.order_id}/discovery.json\`. The rules each answer fed are listed in \`conversations/README.md\`.\n\n${body}\n`);
}

// ---------- RELEASES.md ----------
const rel = versions
  .filter((v) => orders.some((o) => o.product_id === v.product_id))
  .sort((a, b) => a.created_at.localeCompare(b.created_at))
  .map((v) => {
    const o = orders.find((x) => x.product_id === v.product_id)!;
    const ci = commitInfo(v.product_id, v.commit_sha);
    const who = ci.author?.endsWith('[bot]') ? `${ci.author} (the App, live)` : ci.author ? `${ci.author} (local, pushed later)` : '';
    const issue = ci.issue ? `#${ci.issue}` : 'opened later, not named';
    return `| [${v.product_id}](https://github.com/${PRODUCTS_ORG}/${v.product_id}) | ${v.version} | \`${v.commit_sha}\` | ${issue} | ${who} | ${v.live_at ?? v.created_at} | \`${o.run_id}\`${SUBMITTED[o.run_id] ? ` (${SUBMITTED[o.run_id]})` : ''} | ${v.template} / policy v${v.policy} |`;
  });
out('RELEASES.md', `# Releases\n\nEvery release of every product the harness built in Sim Hours: its version, the commit in that product's repository, when it went live (UTC), and the run it was made in. Generated by \`node scripts/records.ts\` from \`data/harness.sqlite\` (tables \`versions\`, \`deploys\`, \`orders\`); each commit is in \`data/repos/<product_id>\` and pushed by the harness's GitHub App to its product repository. Each commit also appears in \`ledger/<product_id>.jsonl\` (stages build, gate and deploy).\n\n**Who made what.** Product commits are made by the harness, never by me: from run \`01a28f91\` on, live during the run by the harness's GitHub App, \`delivery-harness-amanuelmr[bot]\`, with the issue number in the subject and the run id in the body; before the App existed, by the harness under the local name \`trp2-harness\`, and pushed with their issues afterwards (CLAIMS.md, gap 4). Commits to the harness repository itself are mine (\`amanuelmr\`), as its developer.\n\n**Tracing the submitted release.** Larkspur 1.1.0: issue #2 (change order) → commit \`ba86d5b\` by the App → \`ledger/larkspur-pantry-3e6354.jsonl\` lines for build, gate (passed 37/37), deploy and report, \`model: none\` → live 21:05:13 UTC → served the deliveries marked \`1.1.0\` in \`deliveries/01a2900f-…csv\`.\n\nFriday's client (Larkspur Pantry) opened on Fri 18 Dec 06:00 UTC; all of its releases below are dated 19 Dec.\n\n| Product | Version | Commit | Issue | Committed by | Live at (UTC) | Sim Hours run | Template / policy |\n|---|---|---|---|---|---|---|---|\n${rel.join('\n')}\n`);

console.log(`ledger: ${ledger.size} products; deliveries: ${figures.runs.length} runs; conversations: ${orders.filter((o) => discoveryOf(o.order_id).length).length}; releases: ${rel.length}`);
