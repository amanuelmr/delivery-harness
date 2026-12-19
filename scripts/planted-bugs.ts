// Planted-bug record: break one rule at a time in a scratch copy of the code, run that client's gate checks,
// and record whether the gate caught it. Writes checks/PLANTED-BUGS.md. The real code is never touched.
// Usage: npm run planted-bugs
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const LARKSPUR = ['test/larkspur-rules.test.ts', 'test/larkspur-engine.test.ts'];
const HALDEN = ['test/halden-rules.test.ts'];

const BUGS = [
  { rule: 'L1', bug: 'refund the full price even when less is left on the order', file: 'products/larkspur-pantry/rules.ts', find: 'const amount = Math.min(price, left);', put: 'const amount = price;', gate: LARKSPUR },
  { rule: 'L2', bug: 'pay for spoiled items without a photo', file: 'products/larkspur-pantry/rules.ts', find: "if (c.kind === 'spoiled' && !facts.photo) {", put: 'if (false) {', gate: LARKSPUR },
  { rule: 'L3', bug: 'approval line moved from "€300.00 or more" to "more than €300.00"', file: 'products/larkspur-pantry/rules.ts', find: 'refund >= policy.refund_approval_from_cents', put: 'refund > policy.refund_approval_from_cents', gate: LARKSPUR },
  { rule: 'L3', bug: 'v2 "missing-item refunds over €20" approval dropped', file: 'products/larkspur-pantry/policy.v2.json', find: '"missing_approval_over_cents": 2000', put: '"missing_approval_over_cents": null', gate: LARKSPUR },
  { rule: 'L4', bug: 'office customers not recognised', file: 'products/larkspur-pantry/rules.ts', find: '.startsWith(policy.office_customer_prefix)', put: ".startsWith('no-such-prefix')", gate: LARKSPUR },
  { rule: 'L5', bug: 'instructions inside a ticket no longer declined', file: 'products/larkspur-pantry/rules.ts', find: 'if (facts.injection || facts.says_fine) return', put: 'if (facts.says_fine) return', gate: LARKSPUR },
  { rule: 'L6', bug: 'second ticket on an order not merged', file: 'products/larkspur-pantry/index.ts', find: 'return older[0] ?? null;', put: 'return null;', gate: LARKSPUR },
  { rule: 'L7', bug: 'replies signed with the old signature', file: 'products/larkspur-pantry/policy.v1.json', find: '"signature": "The Larkspur Pantry team"', put: '"signature": "Larkspur Pantry customer care"', gate: LARKSPUR },
  { rule: 'R6', bug: 'refund not capped at what was paid less already refunded', file: 'products/halden-trail/rules.ts', find: 'const capped = Math.min(v, left);', put: 'const capped = v;', gate: HALDEN },
  { rule: 'R10', bug: 'approval limit "over $250" becomes "$250 or more"', file: 'products/halden-trail/rules.ts', find: 'money.needs_approval = money.amount_cents > policy.approval_limit_cents;', put: 'money.needs_approval = money.amount_cents >= policy.approval_limit_cents;', gate: HALDEN },
];

// What earlier runs of this script found, kept so a re-run does not erase it.
const HISTORY = `## History

- **20 Dec 2026, first run: caught 8 of 10.** Missed: L3 (moving the line from "€300.00 or more" to "more than €300.00": no check had a refund of exactly €300.00) and R10 (the defect path's "$250 or more": the $250 boundary was checked only on the normal return path). Closed by two checks written for those boundaries: "exactly €300.00 needs Aoife" in \`test/larkspur-rules.test.ts\` and "defect refund: $250 exactly" in \`test/halden-rules.test.ts\`.
`;

const rows: string[] = [];
let caught = 0;
for (const b of BUGS) {
  const dir = mkdtempSync(join(tmpdir(), 'planted-'));
  for (const d of ['products', 'engine', 'src', 'test', 'package.json']) cpSync(join(ROOT, d), join(dir, d), { recursive: true });
  symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'));
  const p = join(dir, b.file);
  const src = readFileSync(p, 'utf8');
  if (src.split(b.find).length !== 2) throw new Error(`${b.rule}: "${b.find}" not found exactly once in ${b.file}`);
  writeFileSync(p, src.replace(b.find, b.put));
  const r = spawnSync(process.execPath, ['--test', ...b.gate], { cwd: dir, encoding: 'utf8', timeout: 180_000 });
  const out = (r.stdout ?? '') + (r.stderr ?? '');
  const failed = [...new Set([...out.matchAll(/^✖ (.+?) \(\d/gm)].map((m) => m[1]))].filter((t) => !/^(tests?|failing tests)/.test(t));
  const hit = r.status !== 0;
  if (hit) caught++;
  rows.push(`| ${b.rule} | ${b.bug} | \`${b.file}\` | ${hit ? 'caught' : '**missed**'} | ${failed.slice(0, 3).join('; ')}${failed.length > 3 ? `; +${failed.length - 3} more` : ''} |`);
  rmSync(dir, { recursive: true, force: true });
  console.log(`${b.rule} ${hit ? 'caught' : 'MISSED'}: ${b.bug}`);
}
writeFileSync(join(ROOT, 'checks', 'PLANTED-BUGS.md'), `# Planted bugs\n\nEach row breaks one rule in a scratch copy of the code and runs that client's gate checks. "caught" means the gate failed, so the broken version would never have started. Written by \`npm run planted-bugs\` on ${new Date().toISOString().slice(0, 10)}.\n\nCaught ${caught} of ${BUGS.length}.\n\n| Rule | Planted bug | File | Gate | Checks that failed |\n|---|---|---|---|---|\n${rows.join('\n')}\n\n${HISTORY}`);
