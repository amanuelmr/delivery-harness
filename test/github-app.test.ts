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

test('config needs an App id and an organization; the key path defaults into data/', () => {
  assert.equal(githubAppConfig({}), null);
  assert.equal(githubAppConfig({ GITHUB_APP_ID: '1' }), null);
  assert.equal(githubAppConfig({ GITHUB_APP_ID: '1', GITHUB_PRODUCTS_ORG: 'not an org' }), null);
  const c = githubAppConfig({ GITHUB_APP_ID: '1', GITHUB_PRODUCTS_ORG: 'https://github.com/my-products/' })!;
  assert.equal(c.org, 'my-products');
  assert.match(c.keyPath, /data\/github-app\.pem$/);
});

function fakeGithub() {
  const calls: { path: string; auth: string; method: string; body?: any }[] = [];
  const repos = new Set<string>(['existing']);
  const issues: any[] = [];
  const f = (async (url: string, init: any) => {
    const path = url.replace('https://api.github.com', '');
    const method = init.method ?? 'GET';
    const body = init.body && JSON.parse(init.body);
    calls.push({ path, auth: init.headers.authorization, method, body });
    const ok = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status });
    const nf = () => new Response('{"message":"Not Found"}', { status: 404 });
    if (path === '/app/installations') return ok([{ id: 7, account: { login: 'someone' } }, { id: 99, account: { login: 'Prod-Org' } }]);
    if (path === '/app/installations/99/access_tokens') return ok({ token: 'ghs_secret', expires_at: new Date(Date.now() + 3600_000).toISOString() });
    if (path === '/app') return ok({ slug: 'delivery-harness' });
    if (path === '/users/delivery-harness%5Bbot%5D') return ok({ id: 4242 });
    if (path === '/orgs/prod-org/repos' && method === 'POST') return repos.add(body.name), ok({ name: body.name }, 201);
    let m = /^\/repos\/prod-org\/([\w.-]+)$/.exec(path);
    if (m) return repos.has(m[1]) ? ok({ name: m[1] }) : nf();
    m = /^\/repos\/prod-org\/([\w.-]+)\/issues/.exec(path);
    if (m) {
      if (method === 'POST') {
        const i = { number: issues.length + 1, title: body.title, html_url: `https://github.com/prod-org/${m[1]}/issues/${issues.length + 1}`, repo: m[1] };
        issues.push(i);
        return ok(i, 201);
      }
      return ok(issues.filter((i) => i.repo === m![1]));
    }
    return nf();
  }) as unknown as typeof fetch;
  return { f, calls, repos, issues };
}

test('installation found from the organization, token cached and used in the push URL to the product repo', async () => {
  const { f, calls } = fakeGithub();
  const app = githubApp({ appId: '1', keyPath: 'k.pem', org: 'prod-org' }, f, () => pem);
  assert.equal(await app.pushUrl('shop-1'), 'https://x-access-token:ghs_secret@github.com/prod-org/shop-1.git');
  await app.pushUrl('shop-1');
  assert.equal(calls.filter((c) => c.path.endsWith('/access_tokens')).length, 1, 'token is reused');
  assert.match(calls.find((c) => c.path.endsWith('/access_tokens'))!.auth, /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
  assert.equal(app.repoUrl('shop-1'), 'https://github.com/prod-org/shop-1');
});

test('the harness creates a product repository once, in the organization, as the App', async () => {
  const { f, calls, repos } = fakeGithub();
  const app = githubApp({ appId: '1', keyPath: 'k.pem', org: 'prod-org' }, f, () => pem);
  assert.deepEqual(await app.ensureRepo('shop-1', 'Shop: built by the harness'), { created: true, url: 'https://github.com/prod-org/shop-1' });
  assert.deepEqual(await app.ensureRepo('shop-1', 'again'), { created: false, url: 'https://github.com/prod-org/shop-1' });
  assert.ok(repos.has('shop-1'));
  const create = calls.filter((c) => c.method === 'POST' && c.path === '/orgs/prod-org/repos');
  assert.equal(create.length, 1);
  assert.equal(create[0].body.private, false);
  assert.match(create[0].auth, /^token ghs_secret$/);
});

test('an issue per order: opened once, found again by its title', async () => {
  const { f, issues } = fakeGithub();
  const app = githubApp({ appId: '1', keyPath: 'k.pem', org: 'prod-org' }, f, () => pem);
  const a = await app.ensureIssue('existing', 'New product order-1 (run r1)', 'body');
  assert.deepEqual(a, { number: 1, url: 'https://github.com/prod-org/existing/issues/1', created: true });
  const fresh = githubApp({ appId: '1', keyPath: 'k.pem', org: 'prod-org' }, f, () => pem); // after a restart
  assert.equal((await fresh.ensureIssue('existing', 'New product order-1 (run r1)', 'body')).created, false);
  assert.equal((await fresh.ensureIssue('existing', 'Change order change-1 (run r1)', 'body')).number, 2);
  assert.equal(issues.length, 2);
});

test('identity is the App bot user with its noreply address', async () => {
  const { f } = fakeGithub();
  const app = githubApp({ appId: '1', keyPath: 'k.pem', installationId: '99', org: 'prod-org' }, f, () => pem);
  assert.deepEqual(await app.identity(), { name: 'delivery-harness[bot]', email: '4242+delivery-harness[bot]@users.noreply.github.com' });
});

test('clear errors: unreadable key, App not installed on the organization', async () => {
  const { f } = fakeGithub();
  const noKey = githubApp({ appId: '1', keyPath: '/nope.pem', org: 'prod-org' }, f, () => { throw new Error('ENOENT'); });
  await assert.rejects(noKey.pushUrl('x'), /private key not readable at \/nope\.pem/);
  const other = githubApp({ appId: '1', keyPath: 'k.pem', org: 'stranger' }, f, () => pem);
  await assert.rejects(other.pushUrl('x'), /not installed on stranger/);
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
