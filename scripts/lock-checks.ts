// The examiner's step, separate from building: hash every gate check file into checks/lock.json and write
// the rule coverage table checks/COVERAGE.md. After this, a changed check fails the gate until it is locked again.
// Usage: npm run lock-checks
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { guardChecks, rulesOf, sha256, type Lock } from '../src/checks.ts';

const ROOT = resolve(import.meta.dirname, '..');
const TEMPLATES = [
  { id: 'larkspur-pantry', gate: ['test/larkspur-rules.test.ts', 'test/larkspur-engine.test.ts'], rules: { mold: 'products/larkspur-pantry/MOLD.md' } },
  { id: 'halden-trail', gate: ['test/halden-rules.test.ts'], rules: { ids: ['R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7', 'R8', 'R9', 'R10', 'R11', 'R12'] } },
  { id: 'generic-desk', gate: ['test/generic-desk.test.ts'], rules: { ids: ['G1'] } },
];

const files = TEMPLATES.flatMap((t) => t.gate);
const lock: Lock = { locked_at: new Date().toISOString(), files: Object.fromEntries(files.map((f) => [f, sha256(readFileSync(join(ROOT, f)))])) };
mkdirSync(join(ROOT, 'checks'), { recursive: true });
writeFileSync(join(ROOT, 'checks', 'lock.json'), JSON.stringify(lock, null, 2) + '\n');

const md = ['# Rule coverage', '', 'Every rule of each client and the gate checks that name it (`[L3]` at the start of a test title). The gate refuses a release if any rule has no check, or if a check file differs from `checks/lock.json`. Written by `npm run lock-checks`.', ''];
let bad = 0;
for (const t of TEMPLATES) {
  const g = guardChecks(ROOT, t.gate, rulesOf(ROOT, t.rules), lock);
  if (!g.ok) bad++;
  md.push(`## ${t.id}`, '', `Checks: ${t.gate.map((f) => `\`${f}\``).join(', ')}.`, '', '| Rule | Checks | Test titles |', '|---|---|---|');
  for (const [id, titles] of Object.entries(g.coverage)) md.push(`| ${id} | ${titles.length} | ${titles.join('; ') || '**none**'} |`);
  md.push('');
}
writeFileSync(join(ROOT, 'checks', 'COVERAGE.md'), md.join('\n'));
console.log(`locked ${files.length} check files; coverage ${bad ? 'INCOMPLETE' : 'complete'}`);
process.exitCode = bad ? 1 : 0;
