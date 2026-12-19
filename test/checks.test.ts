// The gate's guards: a changed check or a rule with no check stops the release.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { guardChecks, rulesOf, rulesNamedIn, sha256, type Lock } from '../src/checks.ts';

const setup = () => {
  const root = mkdtempSync(join(tmpdir(), 'checks-'));
  mkdirSync(join(root, 'test'));
  mkdirSync(join(root, 'mold'));
  writeFileSync(join(root, 'mold', 'MOLD.md'), '| Rule | What |\n|---|---|\n| L1 | refund missing items |\n| L2 | spoiled needs a photo |\n');
  const check = "test('[L1] refund', () => {});\ntest('[L2 L1] photo', () => {});\n";
  writeFileSync(join(root, 'test', 'a.test.ts'), check);
  const lock: Lock = { locked_at: 'now', files: { 'test/a.test.ts': sha256(check) } };
  return { root, lock };
};

test('rules come from the mold table; tests name them in their titles', () => {
  const { root } = setup();
  assert.deepEqual(rulesOf(root, { mold: 'mold/MOLD.md' }), ['L1', 'L2']);
  assert.deepEqual([...rulesNamedIn("test('[L2 L1] photo', () => {});").keys()], ['L2', 'L1']);
});

test('locked checks covering every rule pass', () => {
  const { root, lock } = setup();
  const g = guardChecks(root, ['test/a.test.ts'], ['L1', 'L2'], lock);
  assert.equal(g.ok, true, g.problems.join('; '));
  assert.equal(g.coverage.L1.length, 2);
});

test('a check changed after locking fails the gate', () => {
  const { root, lock } = setup();
  writeFileSync(join(root, 'test', 'a.test.ts'), "test('[L1] refund', () => {});\ntest('[L2] photo', () => {});\n");
  const g = guardChecks(root, ['test/a.test.ts'], ['L1', 'L2'], lock);
  assert.equal(g.ok, false);
  assert.match(g.problems.join(), /changed after the checks were locked/);
});

test('a rule with no check fails the gate', () => {
  const { root, lock } = setup();
  const g = guardChecks(root, ['test/a.test.ts'], ['L1', 'L2', 'L3'], lock);
  assert.equal(g.ok, false);
  assert.deepEqual(g.problems, ['rule L3 has no check']);
});

test('no lock file fails the gate', () => {
  const { root } = setup();
  assert.equal(guardChecks(root, ['test/a.test.ts'], ['L1', 'L2'], null).ok, false);
});
