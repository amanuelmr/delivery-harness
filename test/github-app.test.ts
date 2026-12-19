import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, createVerify } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appJwt, githubApp, githubAppConfig } from '../src/github-app.ts';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

test('app JWT is RS256, issued by the App id, valid under ten minutes, and verifies with the public key', () => {
  const jwt = appJwt('12345', pem, 1_000_000);
  const [h, b, sig] = jwt.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(h, 'base64url').toString()), { alg: 'RS256', typ: 'JWT' });
  const body = JSON.parse(Buffer.from(b, 'base64url').toString());
  assert.equal(body.iss, '12345');
  assert.ok(body.exp - body.iat <= 600);
  assert.ok(createVerify('RSA-SHA256').update(`${h}.${b}`).verify(publicKey, Buffer.from(sig, 'base64url')));
});

test('config needs an App id and an owner/name repo; the key path defaults into data/', () => {
  assert.equal(githubAppConfig({}), null);
  assert.equal(githubAppConfig({ GITHUB_APP_ID: '1' }), null);
  assert.equal(githubAppConfig({ GITHUB_APP_ID: '1', GITHUB_PRODUCTS_REPO: 'not a repo' }), null);
  const c = githubAppConfig({ GITHUB_APP_ID: '1', GITHUB_PRODUCTS_REPO: 'https://github.com/me/products.git' })!;
  assert.equal(c.repo, 'me/products');
  assert.match(c.keyPath, /data\/github-app\.pem$/);
});

function fakeGithub() {
  const calls: { path: string; auth: string; method: string; body?: any }[] = [];
  const f = (async (url: string, init: any) => {
    const path = url.replace('https://api.github.com', '');
    calls.push({ path, auth: init.headers.authorization, method: init.method ?? 'GET', body: init.body && JSON.parse(init.body) });
    const ok = (o: unknown) => new Response(JSON.stringify(o), { status: 200 });
    if (path === '/app/installations') return ok([{ id: 7, account: { login: 'someone' } }, { id: 99, account: { login: 'Me' } }]);
    if (path === '/app/installations/99/access_tokens') return ok({ token: 'ghs_secret', expires_at: new Date(Date.now() + 3600_000).toISOString() });
    if (path === '/app') return ok({ slug: 'delivery-harness' });
    if (path === '/users/delivery-harness%5Bbot%5D') return ok({ id: 4242 });
    return new Response('{"message":"Not Found"}', { status: 404 });
  }) as unknown as typeof fetch;
  return { f, calls };
}

test('installation token: installation found from the repo owner, token scoped to the repo, cached, used in the push URL', async () => {
  const { f, calls } = fakeGithub();
  const app = githubApp({ appId: '1', keyPath: 'k.pem', repo: 'me/products' }, f, () => pem);
  assert.equal(await app.pushUrl(), 'https://x-access-token:ghs_secret@github.com/me/products.git');
  await app.pushUrl();
  assert.equal(calls.filter((c) => c.path.endsWith('/access_tokens')).length, 1, 'token is reused');
  const tok = calls.find((c) => c.path.endsWith('/access_tokens'))!;
  assert.match(tok.auth, /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
  assert.deepEqual(tok.body, { repositories: ['products'], permissions: { contents: 'write' } });
  assert.equal(app.repoUrl, 'https://github.com/me/products');
});

test('identity is the App bot user with its noreply address', async () => {
  const { f } = fakeGithub();
  const app = githubApp({ appId: '1', keyPath: 'k.pem', installationId: '99', repo: 'me/products' }, f, () => pem);
  assert.deepEqual(await app.identity(), { name: 'delivery-harness[bot]', email: '4242+delivery-harness[bot]@users.noreply.github.com' });
});

test('clear errors: unreadable key, App not installed on the owner', async () => {
  const { f } = fakeGithub();
  const noKey = githubApp({ appId: '1', keyPath: '/nope.pem', repo: 'me/products' }, f, () => { throw new Error('ENOENT'); });
  await assert.rejects(noKey.pushUrl(), /private key not readable at \/nope\.pem/);
  const other = githubApp({ appId: '1', keyPath: 'k.pem', repo: 'stranger/products' }, f, () => pem);
  await assert.rejects(other.pushUrl(), /not installed on stranger/);
});

test('product history push: a branch per product and a tag on every release commit (local bare remote)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'push-'));
  const bare = join(dir, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', bare]);
  const repo = join(dir, 'data', 'repos', 'shop-abc');
  mkdirSync(repo, { recursive: true });
  const g = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { cwd: repo }).toString().trim();
  g('init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'a'), '1'); g('add', '-A'); g('commit', '-q', '-m', 'Release 1.0.0 with policy v1 for order o-1');
  writeFileSync(join(repo, 'a'), '2'); g('add', '-A'); g('commit', '-q', '-m', 'Release 1.1.0 with policy v2 for order c-1');
  process.env.DATA_DIR = join(dir, 'data');
  process.env.PRODUCT_GIT_REMOTE = bare;
  const { pushProductHistory } = await import('../src/pipeline.ts');
  const r = await pushProductHistory('shop-abc');
  assert.equal(r.pushed, true, r.error);
  assert.deepEqual(r.tags.sort(), ['shop-abc/v1.0.0', 'shop-abc/v1.1.0']);
  const remoteTags = execFileSync('git', ['tag'], { cwd: bare }).toString().trim().split('\n').sort();
  assert.deepEqual(remoteTags, ['shop-abc/v1.0.0', 'shop-abc/v1.1.0']);
  assert.equal(execFileSync('git', ['rev-parse', 'shop-abc'], { cwd: bare }).toString().trim(), g('rev-parse', 'HEAD'));
  assert.equal(execFileSync('git', ['rev-parse', 'shop-abc/v1.0.0^{commit}'], { cwd: bare }).toString().trim(), g('rev-parse', 'HEAD~1'));
  // again: nothing breaks
  assert.equal((await pushProductHistory('shop-abc')).pushed, true);
});
