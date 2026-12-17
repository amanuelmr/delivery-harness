import { test } from 'node:test';
import assert from 'node:assert/strict';
process.env.DATA_DIR ??= `${process.env.TMPDIR ?? '/tmp'}/harness-git-remote-test`;
const { remoteFor, redactUrl } = await import('../src/pipeline.ts');

test('one shared remote: a branch and tag prefix per product', () => {
  assert.deepEqual(remoteFor('https://git.example/run-1.git', 'halden-trail-6dea75'), { url: 'https://git.example/run-1.git', branch: 'halden-trail-6dea75', tagPrefix: 'halden-trail-6dea75/' });
});

test('a {product} remote: one repository per product, on main', () => {
  assert.deepEqual(remoteFor('https://git.example/runs/{product}.git', 'pantry-1'), { url: 'https://git.example/runs/pantry-1.git', branch: 'main', tagPrefix: '' });
});

test('no remote, no push', () => {
  assert.equal(remoteFor('', 'x'), null);
});

test('credentials in a git URL never reach logs or releases', () => {
  assert.equal(redactUrl('https://x-token:s3cret@git.example/run.git'), 'https://git.example/run.git');
  assert.equal(redactUrl('fatal: unable to access https://u:p@git.example/a.git/: 403'), 'fatal: unable to access https://git.example/a.git/: 403');
  assert.equal(redactUrl('/tmp/remote.git'), '/tmp/remote.git');
});
