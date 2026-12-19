// The gate's own guards, run before any check file is executed:
//   1. Lock: every check file must hash to the value in checks/lock.json. The build stage writes only into the
//      product's repository (data/repos/<product>), never into test/, and a check changed after it was locked
//      fails the gate. Locking is a separate step (`npm run lock-checks`) from building.
//   2. Coverage: every rule of the client's mold must be named by at least one check, as `[L3]` at the start of
//      the test's title. A rule with no check fails the gate.
// The gate's verdict decides traffic: a version that fails never starts, so the live pointer stays on the
// version already serving.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface Lock {
  locked_at: string;
  files: Record<string, string>; // path relative to the harness root -> sha256
}

export const sha256 = (text: string | Buffer): string => createHash('sha256').update(text).digest('hex');

/** Rule ids of a template: the mold's rule table (`| L1 | ...`), or the ids the template declares. */
export function rulesOf(root: string, rulesFrom: { mold?: string; ids?: string[] }): string[] {
  if (rulesFrom.ids) return rulesFrom.ids;
  const mold = readFileSync(join(root, rulesFrom.mold!), 'utf8');
  return [...mold.matchAll(/^\| ([A-Z]\d+) \|/gm)].map((m) => m[1]);
}

/** Rule ids named by the tests in one check file: `test('[L1 L3] ...'`. */
export function rulesNamedIn(source: string): Map<string, string[]> {
  const named = new Map<string, string[]>();
  for (const m of source.matchAll(/test\('\[([A-Z0-9 ]+)\] ([^']*)'/g)) {
    for (const id of m[1].split(/\s+/).filter(Boolean)) named.set(id, [...(named.get(id) ?? []), m[2]]);
  }
  return named;
}

export interface GuardResult {
  ok: boolean;
  problems: string[];
  coverage: Record<string, string[]>; // rule id -> titles of the tests that name it
}

export function guardChecks(root: string, files: string[], rules: string[], lock: Lock | null): GuardResult {
  const problems: string[] = [];
  const coverage: Record<string, string[]> = Object.fromEntries(rules.map((r) => [r, []]));
  if (!lock) problems.push('checks/lock.json is missing: lock the checks (npm run lock-checks) before building');
  for (const f of files) {
    const p = join(root, f);
    if (!existsSync(p)) {
      problems.push(`${f} is missing`);
      continue;
    }
    const text = readFileSync(p);
    if (lock) {
      const want = lock.files[f];
      if (!want) problems.push(`${f} is not in checks/lock.json`);
      else if (want !== sha256(text)) problems.push(`${f} changed after the checks were locked (${lock.locked_at})`);
    }
    for (const [id, titles] of rulesNamedIn(text.toString('utf8'))) if (id in coverage) coverage[id].push(...titles);
  }
  for (const [id, titles] of Object.entries(coverage)) if (!titles.length) problems.push(`rule ${id} has no check`);
  return { ok: problems.length === 0, problems, coverage };
}

export function readLock(root: string): Lock | null {
  const p = join(root, 'checks', 'lock.json');
  return existsSync(p) ? (JSON.parse(readFileSync(p, 'utf8')) as Lock) : null;
}
