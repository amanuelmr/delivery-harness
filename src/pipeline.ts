// The build-and-release pipeline behind submit_order.
//
//   new_product: discover (view the world) -> pick a product template -> gate (tests) ->
//                start v1 as its own process -> wait healthy -> make live -> mark_build_complete
//   change:      pick the next policy -> gate -> start vN beside the live version -> wait healthy ->
//                switch traffic (blue-green) -> report_change_live -> drain and stop the old version
//
// Products are hand-written templates for now (products/<name>/); the agent-built pipeline
// for the finals replaces pickTemplate() and the policy choice. Every step is safe to run
// again, so an order interrupted by a restart is simply run again on boot.

import { spawn, execFile, execFileSync, type ChildProcess } from 'node:child_process';
import { cpSync, rmSync, symlinkSync, readdirSync as readDir } from 'node:fs';
import { createServer } from 'node:net';
import { existsSync, mkdirSync, openSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { db, nowIso } from './db.ts';
import { config } from './config.ts';
import { log } from './log.ts';
import { getOrder, updateOrder, setPipeline, type OrderRow, type World as OrderWorld } from './orders.ts';
import { registerVersion, waitHealthy, switchLive, getProduct, getVersion, checkHealth, waitDrained, markStopped, listVersions } from './versions.ts';
import { McpWorld, withRetry } from '../engine/world.ts';
import { guardChecks, readLock, rulesOf } from './checks.ts';
import { githubApp, githubAppConfig, type GithubApp } from './github-app.ts';

const ROOT = resolve(import.meta.dirname, '..');

try {
  db.exec(`ALTER TABLE products ADD COLUMN no_world INTEGER NOT NULL DEFAULT 0`);
} catch {
  /* already there */
}

db.exec(`
CREATE TABLE IF NOT EXISTS deploys (
  product_id  TEXT NOT NULL,
  version     TEXT NOT NULL,
  template    TEXT NOT NULL,
  policy      TEXT NOT NULL,
  spec_json   TEXT NOT NULL,          -- how to start this version again after a restart
  created_at  TEXT NOT NULL,
  PRIMARY KEY (product_id, version)
);
`);

// ---------- product templates ----------

interface Template {
  id: string;
  entry: string; // relative to ROOT
  gate: string[]; // test files that must pass before a version goes live
  rules: { mold?: string; ids?: string[] }; // the client's rules; each must be named by a gate check
  policies: string[]; // available policy versions, ascending
  matches: (order: OrderRow) => boolean;
}

function policiesOf(dir: string): string[] {
  return readdirSync(join(ROOT, dir))
    .map((f) => /^policy\.v(\d+)\.json$/.exec(f)?.[1])
    .filter((v): v is string => Boolean(v))
    .sort((a, b) => Number(a) - Number(b));
}

const TEMPLATES: Template[] = [
  {
    id: 'halden-trail',
    entry: 'products/halden-trail/main.ts',
    gate: ['test/halden-rules.test.ts'],
    rules: { ids: ['R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7', 'R8', 'R9', 'R10', 'R11', 'R12'] }, // policy.v1.json: "rules R1-R12"
    policies: policiesOf('products/halden-trail'),
    // Only Halden Trail: another shop that mentions refunds (e.g. Friday's client) must not get Halden's rules.
    matches: (o) => /halden/i.test(`${o.client_name ?? ''} ${o.request_text}`),
  },
  {
    id: 'larkspur-pantry',
    entry: 'products/larkspur-pantry/main.ts',
    gate: ['test/larkspur-rules.test.ts', 'test/larkspur-engine.test.ts'],
    rules: { mold: 'products/larkspur-pantry/MOLD.md' },
    policies: policiesOf('products/larkspur-pantry'),
    matches: (o) => /larkspur/i.test(`${o.client_name ?? ''} ${o.request_text}`),
  },
  {
    // Last: any client without its own template gets a safe app that hands tickets to a person.
    id: 'generic-desk',
    entry: 'products/generic-desk/main.ts',
    gate: ['test/generic-desk.test.ts'],
    rules: { ids: ['G1'] }, // G1: every ticket goes to a person, no money moves
    policies: ['1'],
    matches: () => true,
  },
];

function pickTemplate(order: OrderRow): Template {
  const t = TEMPLATES.find((x) => x.matches(order));
  if (!t) throw new Error('no product template fits this request yet');
  return t;
}

// ---------- processes ----------

interface Spec {
  entry: string;
  port: number;
  env: Record<string, string>;
}

const children = new Map<string, ChildProcess>(); // `${product}@${version}`

function freePort(): Promise<number> {
  return new Promise((ok, fail) => {
    const s = createServer();
    s.unref();
    s.on('error', fail);
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => ok(port));
    });
  });
}

function startProcess(productId: string, version: string, spec: Spec): void {
  const k = `${productId}@${version}`;
  children.get(k)?.kill();
  const dir = join(config.dataDir, 'products', productId);
  mkdirSync(dir, { recursive: true });
  const out = openSync(join(dir, `${version}.log`), 'a');
  const entry = spec.entry.startsWith('/') ? spec.entry : join(ROOT, spec.entry);
  const child = spawn(process.execPath, [entry], {
    cwd: dirOf(entry),
    env: { ...process.env, ...spec.env, PORT: String(spec.port) },
    stdio: ['ignore', out, out],
  });
  child.on('exit', (code, signal) => {
    log('app.exit', { product_id: productId, version, code, signal });
    if (children.get(k) === child) children.delete(k);
  });
  children.set(k, child);
  log('app.started', { product_id: productId, version, port: spec.port, pid: child.pid });
}

function stopProcess(productId: string, version: string): void {
  const k = `${productId}@${version}`;
  children.get(k)?.kill();
  children.delete(k);
}

export function stopAll(): void {
  for (const c of children.values()) c.kill();
  children.clear();
}

// ---------- steps ----------

// ---------- product repos ----------
// The harness creates one git repo per product (data/repos/<product_id>) and commits each
// release to it, so every version has a real commit_sha. Each version then runs from its own
// copy of that commit (data/releases/<product_id>/<version>), so a later release never changes
// the files of a version that is still serving.

// Product repo commits are made, and pushed, as the harness's GitHub App when one is configured
// (its bot user), otherwise under a local harness name. Never as a person.
const gitIdentity = { name: 'trp2-harness', email: 'harness@trp2.invalid' };
const GIT_ID = () => ['-c', `user.name=${gitIdentity.name}`, '-c', `user.email=${gitIdentity.email}`, '-c', 'commit.gpgsign=false'];
const git = (cwd: string, ...args: string[]) => execFileSync('git', [...GIT_ID(), ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();

const appCfg = githubAppConfig();
const app: GithubApp | null = appCfg ? githubApp(appCfg) : null;

/** At startup: take the GitHub App's bot identity for product commits. A failure is logged, not fatal. */
export async function initProductGit(): Promise<void> {
  if (!app) return void log('github_app.off', { reason: 'GITHUB_APP_ID or GITHUB_PRODUCTS_ORG not set' });
  try {
    Object.assign(gitIdentity, await app.identity());
    log('github_app.ready', { org: app.org, committer: gitIdentity.name });
  } catch (e) {
    log('github_app.failed', { error: redactUrl((e as Error).message) });
  }
}

/**
 * The product's home under the harness's own identity: create its repository (first order) and open an issue for
 * this order, so the release commit can name it. Best effort: without GitHub the build still goes ahead.
 */
export async function openOrderIssue(order: { order_id: string; run_id: string; kind: string; product_id: string; client_name?: string | null; request_text: string }): Promise<{ number: number; url: string } | null> {
  if (!app) return null;
  try {
    const client = order.client_name ?? order.product_id;
    const repo = await app.ensureRepo(order.product_id, `${client}: built and released by the delivery harness`);
    const what = order.kind === 'change' ? 'Change order' : 'New product';
    const issue = await app.ensureIssue(
      order.product_id,
      `${what} ${order.order_id.split('@')[0]} (Sim Hours run ${order.run_id})`,
      `${what} for ${client}, placed through Sim Hours run \`${order.run_id}\`, order \`${order.order_id.split('@')[0]}\`.\n\n> ${order.request_text.slice(0, 3000).replace(/\n/g, '\n> ')}\n\nThe release commit for this order names this issue.`,
    );
    log('github_app.issue', { product_id: order.product_id, repo_created: repo.created, issue: issue.number, issue_created: issue.created });
    return issue;
  } catch (e) {
    log('github_app.issue_failed', { product_id: order.product_id, error: redactUrl((e as Error).message) });
    return null;
  }
}

function buildProductRepo(productId: string, t: Template, version: string, policy: string, orderId: string, runId = '', issue: { number: number } | null = null): { sha: string; runDir: string } {
  const repo = join(config.dataDir, 'repos', productId);
  if (!existsSync(join(repo, '.git'))) {
    mkdirSync(repo, { recursive: true });
    git(repo, 'init', '-q', '-b', 'main');
  }
  const templateDir = dirOf(t.entry);
  for (const sub of ['engine', templateDir]) {
    rmSync(join(repo, sub), { recursive: true, force: true });
    cpSync(join(ROOT, sub), join(repo, sub), { recursive: true });
  }
  // The release's own gate tests go with it, so the product repo shows what was checked.
  rmSync(join(repo, 'test'), { recursive: true, force: true });
  for (const f of t.gate) cpSync(join(ROOT, f), join(repo, f), { recursive: true });
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  writeFileSync(
    join(repo, 'package.json'),
    JSON.stringify({ name: productId, private: true, type: 'module', scripts: { start: `node ${t.entry}` }, dependencies: pkg.dependencies }, null, 2) + '\n',
  );
  writeFileSync(join(repo, '.gitignore'), 'node_modules/\n*.sqlite*\n*.log\n');
  writeFileSync(join(repo, 'RELEASE.json'), JSON.stringify({ product_id: productId, version, template: t.id, policy_version: policy, order_id: orderId }, null, 2) + '\n');
  writeFileSync(
    join(repo, 'README.md'),
    `# ${productId}\n\nBuilt and released by the delivery harness from the \`${t.id}\` template.\nRelease ${version}, policy v${policy}. Run: \`npm start\` with PORT, APP_VERSION, POLICY_VERSION, STATE_DB, WORLD_MCP_URL and WORLD_APP_TOKEN set.\n`,
  );
  git(repo, 'add', '-A');
  const dirty = git(repo, 'status', '--porcelain');
  // The commit names its issue and the Sim Hours run that made it.
  const subject = `Release ${version} with policy v${policy} for order ${orderId.split('@')[0]}${issue ? ` (#${issue.number})` : ''}`;
  if (dirty) git(repo, 'commit', '-q', '-m', subject, ...(runId ? ['-m', `Run: ${runId}${issue ? `\nIssue: #${issue.number}` : ''}`] : []));
  const sha = git(repo, 'rev-parse', 'HEAD');

  const runDir = join(config.dataDir, 'releases', productId, version);
  rmSync(runDir, { recursive: true, force: true });
  mkdirSync(runDir, { recursive: true });
  for (const f of readDir(repo)) if (f !== '.git') cpSync(join(repo, f), join(runDir, f), { recursive: true });
  // dependencies are shared with the harness install
  if (!existsSync(join(runDir, 'node_modules'))) symlinkSync(join(ROOT, 'node_modules'), join(runDir, 'node_modules'), 'dir');
  log('release.committed', { product_id: productId, version, sha });
  return { sha, runDir };
}

/** Where a product's releases go: one shared remote (a branch per product) or one repo per product ({product}). */
export function remoteFor(remote: string, productId: string): { url: string; branch: string; tagPrefix: string } | null {
  if (!remote) return null;
  if (remote.includes('{product}')) return { url: remote.replaceAll('{product}', productId), branch: 'main', tagPrefix: '' };
  return { url: remote, branch: productId, tagPrefix: `${productId}/` };
}
/** A git URL without its user and password, safe for logs and release records. */
export const redactUrl = (text: string): string => text.replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^@/\s]+@/gi, '$1');

/**
 * Push a release to the git remote, so every release's commit can be found there. Asynchronous (traffic keeps
 * flowing), never prompts, and a failure is logged and reported, not fatal: the release itself still goes live.
 */
type Remote = { url: string; branch: string; tagPrefix: string; shown: string };

/** Where this product's releases go: a remote given by the platform wins; otherwise the harness's GitHub App. */
async function resolveRemote(productId: string): Promise<Remote | null> {
  const r = remoteFor(config.gitRemote, productId);
  if (r) return { ...r, shown: redactUrl(r.url) };
  if (!app) return null;
  // One repository per product, created by the harness: main plus a tag per version.
  await app.ensureRepo(productId, `${productId}: built and released by the delivery harness`);
  return { url: await app.pushUrl(productId), branch: 'main', tagPrefix: '', shown: app.repoUrl(productId) };
}

function gitPush(repo: string, remote: Remote, refs: string[]): Promise<string | null> {
  return new Promise((done) => {
    execFile('git', [...GIT_ID(), 'push', '-q', '-f', remote.url, ...refs], {
      cwd: repo, timeout: 60_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    }, (err, _out, stderr) => done(err ? redactUrl(`${err.message} ${stderr}`).slice(0, 500) : null));
  });
}

export async function pushRelease(productId: string, version: string): Promise<{ pushed: boolean; url?: string; error?: string }> {
  let remote: Remote | null;
  try {
    remote = await resolveRemote(productId);
  } catch (e) {
    const error = redactUrl((e as Error).message);
    log('release.push_failed', { product_id: productId, version, error });
    return { pushed: false, url: app?.repoUrl(productId), error };
  }
  if (!remote) return { pushed: false };
  const repo = join(config.dataDir, 'repos', productId);
  const tag = `${remote.tagPrefix}v${version}`;
  const url = remote.shown;
  try {
    git(repo, 'tag', '-f', tag);
  } catch (e) {
    return { pushed: false, url, error: redactUrl((e as Error).message) };
  }
  const error = await gitPush(repo, remote, [`HEAD:refs/heads/${remote.branch}`, `refs/tags/${tag}`]);
  const result = error ? { pushed: false, url, error } : { pushed: true, url };
  log(error ? 'release.push_failed' : 'release.pushed', { product_id: productId, version, branch: remote.branch, tag, ...result });
  return result;
}

/**
 * Push a product repo's whole history, with a tag on every release commit ("Release <version> ..."). For products
 * released before a remote was set up, and safe to repeat.
 */
export async function pushProductHistory(productId: string): Promise<{ pushed: boolean; url?: string; tags: string[]; error?: string }> {
  const repo = join(config.dataDir, 'repos', productId);
  const remote = await resolveRemote(productId);
  if (!remote) return { pushed: false, tags: [], error: 'no remote and no GitHub App configured' };
  const tags: string[] = [];
  for (const line of git(repo, 'log', '--format=%H %s').split('\n')) {
    const m = /^(\w+) Release (\d+\.\d+\.\d+)\b/.exec(line);
    if (!m) continue;
    const tag = `${remote.tagPrefix}v${m[2]}`;
    git(repo, 'tag', '-f', tag, m[1]);
    tags.push(tag);
  }
  const error = await gitPush(repo, remote, [`HEAD:refs/heads/${remote.branch}`, ...tags.map((t) => `refs/tags/${t}`)]);
  log(error ? 'release.push_failed' : 'release.pushed', { product_id: productId, history: true, tags, url: remote.shown, ...(error ? { error } : {}) });
  return error ? { pushed: false, url: remote.shown, tags, error } : { pushed: true, url: remote.shown, tags };
}

const dirOf = (entry: string) => entry.split('/').slice(0, -1).join('/');

/**
 * The gate. First its guards (src/checks.ts): the check files must match checks/lock.json, and every rule of the
 * client's mold must be named by a check. Then the checks run. A version that fails never starts, so traffic
 * stays on the live version.
 */
function runGate(t: Pick<Template, 'gate' | 'rules'>): Promise<{ ok: boolean; output: string }> {
  const files = t.gate;
  const guard = guardChecks(ROOT, files, rulesOf(ROOT, t.rules), readLock(ROOT));
  const head =
    `guards: lock ${guard.problems.some((p) => /lock|changed|missing/.test(p)) ? 'FAILED' : 'ok'}; rule coverage ` +
    Object.entries(guard.coverage).map(([id, titles]) => `${id}:${titles.length}`).join(' ') + '\n' +
    guard.problems.map((p) => `guard failed: ${p}\n`).join('');
  if (!guard.ok) return Promise.resolve({ ok: false, output: head });
  return new Promise((done) => {
    const child = spawn(process.execPath, ['--test', ...files], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (d) => (output += d));
    child.stderr.on('data', (d) => (output += d));
    const timer = setTimeout(() => child.kill(), 120_000);
    child.on('exit', (code) => {
      clearTimeout(timer);
      done({ ok: code === 0, output: head + output.slice(-2000) });
    });
  });
}

function factoryWorld(w: OrderWorld) {
  // Factory calls are not on the clock, so keep retrying transient errors for up to 2 minutes per call.
  const raw = new McpWorld(w.mcp_url, w.factory_token);
  return {
    raw,
    call: (tool: string, args: Record<string, unknown>) => withRetry(raw, () => Date.now() + 120_000).call(tool, args),
  };
}

/**
 * Only call the world at a real address. During Sim Hours' Check contract the world address is
 * synthetic; the order is still accepted and answered, but nothing is built against it.
 * http://127.0.0.1 and localhost are allowed for our own tests.
 */
export const worldCallable = (url: unknown): boolean =>
  typeof url === 'string' && (/^https:\/\//i.test(url) || /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//i.test(url));

// ---------- discovery ----------
// Ask the client's people before building (discovery is graded). Questions: each person's own
// suggested questions, then targeted ones by role. Answers are saved with the order.

// People answer from scripted facts: a question gets a fact when it names that fact's topic words, and only one
// fact per question. So every question here is about one topic, in the words people use ("late returns",
// "defects"), never a rule number or a list of topics.
const ROLE_QUESTIONS: [RegExp, string[], RegExp?][] = [
  // An office account manager is not the person who approves refunds.
  [/financ|account|approv/i, [
    'Which refunds need your approval?',
    'How are fees handled?',
    'How are repeat refunds handled?',
    'Where do refunds go?',
  ], /office|account.manager/i],
  [/\baccounts\b/i, [
    'When do we give credit instead of a refund?',
    'How do we handle store credit?',
    'How do we handle gift cards?',
    'How do we handle final sale items?',
  ], /office|account.manager/i],
  [/support|service|desk/i, [
    'How do we handle late returns?',
    'How are days counted for the return window?',
    'How should replies read?',
  ]],
  // Meal-box clients (Larkspur Pantry): customer care, kitchen and office accounts.
  [/\bcare\b/i, [
    'How do we handle missing items?',
    'How do we handle spoiled items?',
    'How do we handle duplicate tickets?',
    'How do we handle refund requests?',
    'How do we handle complaints?',
    'How do we handle photos?',
    'How do we handle cancellations?',
    'How do we handle address changes?',
    'How should replies read?',
    'How do we use saved replies?',
    'How do we handle ticket status?',
    'How do we handle skips?',
    'How do we handle pauses?',
    'How fast should we reply?',
  ]],
  [/kitchen|packing/i, [
    'What is the cutoff for changes to a delivery?',
    'How do we handle skips?',
    'How do we handle pauses?',
    'How do we handle meal swaps?',
    'How do we handle allergens?',
    'What goes in the packing report?',
    'How do we handle the packing report?',
    'How many meals go in a box?',
    'How do we handle box contents?',
    'How do we handle substitutions?',
    'How do we handle the packing list?',
  ]],
  [/office|account.manager/i, [
    'How do we handle office orders?',
    'How do office invoices work?',
    'How do we handle office cancellations?',
  ]],
  [/\bit\b|engineer|system|tech|platform/i, [
    'What errors should we expect?',
    'Are we in test mode?',
    'Does every money call need an idempotency key?',
    'How should duplicate events be handled?',
    'How do webhooks work?',
    'Which channel do approvals go to?',
  ]],
];
/** For a person whose role matches nothing above (another client's people). */
const GENERIC_QUESTIONS = ['What rules must the software follow in your area?'];
const KNOWS = 'What do you know?';

export function questionsFor(person: any): string[] {
  const role = `${person?.role ?? ''} ${person?.display_name ?? ''} ${person?.title ?? ''}`;
  const suggested: string[] = (person?.suggested_questions ?? []).filter((q: unknown) => typeof q === 'string').slice(0, 3);
  const byRole = ROLE_QUESTIONS.filter(([re, , not]) => re.test(role) && !not?.test(role)).flatMap(([, qs]) => qs);
  return [...new Set([...suggested, ...(byRole.length ? byRole : GENERIC_QUESTIONS), KNOWS])].map((q) => q.slice(0, 500));
}

const answerText = (a: unknown): string =>
  typeof a === 'string' ? a : String((a as any)?.reply ?? (a as any)?.answer ?? (a as any)?.text ?? '');
const flat = (text: string): string => text.replace(/\\[nrt]/g, ' ');
const ruleNumbers = (text: string): number[] => [...flat(text).matchAll(/\bR(\d{1,2})\b/g)].map((m) => Number(m[1]));
/** A rule someone actually explained reads "R10 Approval. ..."; "unless R3 applies" only mentions it. */
const explainedRules = (text: string): number[] => [...flat(text).matchAll(/\bR(\d{1,2})\s+[A-Z]/g)].map((m) => Number(m[1]));
/** Rule titles from a policy page: "R3 Defects. An item ..." gives 3 -> "Defects". */
export const ruleTitles = (text: string): Map<number, string> =>
  new Map([...flat(text).matchAll(/\bR(\d{1,2})\s+([A-Z][A-Za-z' -]{1,40}?)\./g)].map((m) => [Number(m[1]), m[2].trim()]));
export const ruleQuestion = (title: string): string => `How do we handle ${title.toLowerCase()}?`;

type Ask = { persona_id: string; question: string };
type Answered = { persona_id: string; question?: string; answer?: unknown };

/**
 * The next round of questions, from the answers so far. Call it again after each round.
 * - Rules not yet explained: by their title from the policy page ("How do we handle defects?"), asked first of the
 *   person who explains rules, and, if they did not explain it, of the next person who has not been asked it yet.
 *   Without a policy page, by number, up to two past the highest rule heard.
 * - Topics a person points at ("Ask me about approvals, limits, fees or repeat refunds"), one question each,
 *   skipping topics that person was already asked about.
 */
export function followUps(people: any[], answers: Answered[], policyText = ''): Ask[] {
  const out: Ask[] = [];
  const explained = new Set<number>();
  const perPerson = new Map<string, Set<number>>();
  let mentioned: number[] = [];
  for (const a of answers) {
    const text = answerText(a.answer);
    mentioned = mentioned.concat(ruleNumbers(text));
    const nums = explainedRules(text);
    for (const n of nums) explained.add(n);
    perPerson.set(a.persona_id, new Set([...(perPerson.get(a.persona_id) ?? []), ...nums]));
  }
  const askedOf = (id: string, q: string) => answers.some((a) => a.persona_id === id && a.question?.toLowerCase() === q.toLowerCase());
  const ids = people.map((p) => String(p.id ?? p.persona_id ?? '')).filter(Boolean);
  const isSupport = (id: string) => /support|service|desk|\bcare\b/i.test(JSON.stringify(people.find((p) => String(p.id ?? p.persona_id) === id) ?? {}));
  // Who to ask about rules, best first: most distinct rules explained, then the support lead, then everyone else.
  const order = [...ids].sort((x, y) => (perPerson.get(y)?.size ?? 0) - (perPerson.get(x)?.size ?? 0) || Number(isSupport(y)) - Number(isSupport(x)));

  const titles = ruleTitles(policyText);
  const heard = Math.max(0, ...explained, ...mentioned);
  if (answers.length && (titles.size || heard)) {
    const rules = titles.size ? [...titles.keys()].sort((a, b) => a - b) : Array.from({ length: Math.min(heard + 2, 30) }, (_, i) => i + 1);
    for (const n of rules) {
      if (explained.has(n)) continue;
      const q = titles.size ? ruleQuestion(titles.get(n)!) : `What exactly does rule R${n} say, with its numbers and any exceptions?`;
      const who = order.find((id) => !askedOf(id, q));
      if (who) out.push({ persona_id: who, question: q });
    }
  }
  const seen = new Set<string>();
  for (const a of answers) {
    const hint = answerText(a.answer).match(/ask me about ([^.!?]+)/i)?.[1];
    if (!hint) continue;
    for (const raw of hint.split(/,|\bor\b|\band\b/i)) {
      const topic = raw.replace(/\b(and I'll|and I will|I'll|I will)\b.*$/i, '').replace(/\b(a specific one|any return rule)\b/i, '').trim();
      if (topic.length < 3 || /^(it|them|that|this|the exact rule)$/i.test(topic) || /^anything\b/i.test(topic)) continue;
      const key = `${a.persona_id}|${topic.toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      // Already asked = a question to this person about how that topic is handled ("How are fees handled?"),
      // not any question that happens to contain the word ("Which refunds need your approval?" is not about refunds in general).
      const tl = topic.toLowerCase();
      const same = new Set([`how do we handle ${tl}?`, `how are ${tl} handled?`, `how is ${tl} handled?`, `${tl}?`]);
      const already = answers.some((x) => x.persona_id === a.persona_id && same.has((x.question ?? '').toLowerCase().trim()));
      // One topic, in the person's own words: "what goes in a box" -> "What goes in a box?", "cutoffs" -> "How do we handle cutoffs?".
      const question = /^(what|how|when|which|who|where|why)\b/i.test(topic) ? `${topic[0].toUpperCase()}${topic.slice(1)}?` : `How do we handle ${topic}?`;
      if (!already) out.push({ persona_id: a.persona_id, question: question.slice(0, 500) });
    }
  }
  return out;
}

const MAX_QUESTIONS = 55;

async function discover(order: OrderRow, factory: ReturnType<typeof factoryWorld>, dir: string): Promise<void> {
  const save = (name: string, v: unknown) => writeFileSync(join(dir, name), JSON.stringify(v, null, 2));
  let view: any = null;
  let policyText = '';
  try {
    view = await factory.call('view', {});
    save('view.json', view);
  } catch (e) {
    log('order.view_failed', { order_id: order.order_id, error: (e as Error).message });
  }
  try {
    const tools = await factory.raw.listTools();
    if (tools) save('tools.json', tools);
  } catch (e) {
    log('order.tools_failed', { order_id: order.order_id, error: (e as Error).message });
  }
  try {
    const pages = await factory.call('policy_list', {});
    save('policy_list.json', pages);
    const list: any[] = Array.isArray(pages) ? pages : (pages?.pages ?? pages?.policies ?? []);
    const read: unknown[] = [];
    for (const p of list.slice(0, 3)) {
      const id = typeof p === 'object' ? (p.page_id ?? p.id ?? p.slug ?? p.name) : p;
      read.push(await factory.call('policy_read', { page_id: id, id, slug: id, name: id }).catch((e) => ({ error: (e as Error).message })));
    }
    if (read.length) save('policy_pages.json', read);
    policyText = JSON.stringify(read);
  } catch (e) {
    log('order.policy_failed', { order_id: order.order_id, error: (e as Error).message });
  }

  const people: any[] = view?.people ?? view?.personas ?? [];
  const asks: { persona_id: string; question: string }[] = [];
  if (order.kind === 'change') {
    // A change order: confirm how it applies, with the person who owns the policy.
    const owner = people.find((p) => /head|owner|lead/i.test(`${p.role ?? ''}`)) ?? people[0];
    if (owner) asks.push({ persona_id: String(owner.id ?? owner.persona_id), question: 'Does this change apply only to tickets opened after it, while tickets already open keep the old terms? Anything else that changes?' });
  } else {
    for (const p of people) for (const q of questionsFor(p)) asks.push({ persona_id: String(p.id ?? p.persona_id), question: q });
  }
  const answers: { persona_id: string; question: string; answer?: unknown; error?: string }[] = [];
  const askAll = async (list: { persona_id: string; question: string }[]) => {
    const queue = [...list];
    await Promise.all(
      Array.from({ length: 4 }, async () => {
        for (let a = queue.shift(); a; a = queue.shift()) {
          try {
            answers.push({ ...a, answer: await factory.call('ask_person', a) });
          } catch (e) {
            answers.push({ ...a, error: (e as Error).message });
          }
        }
      }),
    );
  };
  await askAll(asks.slice(0, 45));
  if (order.kind !== 'change') {
    // People answer one topic per question and point at what else to ask; follow those leads in rounds, within
    // 55 questions (Sim Hours allows 60 per order).
    for (let round = 0; round < 3 && answers.length < MAX_QUESTIONS; round++) {
      const more = followUps(people, answers, policyText);
      if (!more.length) break;
      await askAll(more.slice(0, MAX_QUESTIONS - answers.length));
    }
  }
  save(order.kind === 'change' ? 'discovery-change.json' : 'discovery.json', answers);
  log('order.discovered', { order_id: order.order_id, people: people.length, asked: answers.length, answered: answers.filter((x) => x.answer !== undefined).length });
}

/** Semantic versions: the first release is 1.0.0, each change after it 1.1.0, 1.2.0 ... */
function nextVersion(productId: string): string {
  const n = listVersions(productId).length;
  return `1.${n}.0`;
}

function policyFor(order: OrderRow, t: Template): string {
  if (order.kind !== 'change') return t.policies[0];
  if (t.policies.length <= 1) return t.policies[0]; // no policy versions: a change redeploys the same rules
  const live = getProduct(order.product_id)?.live_version;
  const cur = live ? (db.prepare(`SELECT policy FROM deploys WHERE product_id = ? AND version = ?`).get(order.product_id, live) as { policy: string } | undefined)?.policy : undefined;
  const i = cur ? t.policies.indexOf(cur) : 0;
  const next = t.policies[i + 1];
  if (!next) throw new Error(`change order but no policy after v${cur ?? '?'} for ${t.id}`);
  return next;
}

function versionFor(order: OrderRow): string {
  // An order re-run after a restart reuses the version it already made.
  const existing = db.prepare(`SELECT version FROM deploys WHERE product_id = ? AND spec_json LIKE ?`).get(order.product_id, `%"ORDER_ID":"${order.order_id}"%`) as
    | { version: string }
    | undefined;
  return existing?.version ?? nextVersion(order.product_id);
}

async function deployVersion(order: OrderRow, t: Template, policy: string, version: string, sha: string, runDir: string): Promise<{ previous: string | null }> {
  const w = JSON.parse(order.world_json) as OrderWorld;
  const productId = order.product_id;

  const spec: Spec = {
    entry: join(runDir, t.entry),
    port: await freePort(),
    env: {
      APP_VERSION: version,
      POLICY_VERSION: policy,
      STATE_DB: join(config.dataDir, 'products', productId, 'state.sqlite'),
      WORLD_MCP_URL: w.mcp_url,
      WORLD_APP_TOKEN: w.app_token,
      ORDER_ID: order.order_id,
    },
  };
  db.prepare(
    `INSERT INTO deploys (product_id, version, template, policy, spec_json, created_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(product_id, version) DO UPDATE SET spec_json = excluded.spec_json`,
  ).run(productId, version, t.id, policy, JSON.stringify(spec), nowIso());

  updateOrder(order.order_id, { state: 'deploying', stage: `starting ${version} (policy v${policy})` });
  const url = `http://127.0.0.1:${spec.port}`;
  registerVersion(productId, version, url, sha);
  startProcess(productId, version, spec);
  if (!(await waitHealthy(productId, version, 30_000))) {
    stopProcess(productId, version);
    throw new Error(`${version} did not become healthy; see ${join('products', productId, `${version}.log`)}`);
  }

  const { previous } = await switchLive(productId, version);
  log('version.switched', { product_id: productId, version, previous, order_id: order.order_id });
  return { previous };
}

async function retire(productId: string, version: string): Promise<void> {
  // Let deliveries already on the old version finish (the Halden deadline is 120 s), then stop it.
  await Promise.race([waitDrained(productId, version), new Promise((r) => setTimeout(r, 130_000))]);
  // Background jobs (deferred work) are shared through the state DB, so the new version picks them up.
  stopProcess(productId, version);
  markStopped(productId, version);
  log('version.stopped', { product_id: productId, version });
}

// One order at a time per product, so two orders never pick the same version name.
const productLocks = new Map<string, Promise<unknown>>();

export function runOrder(order: OrderRow): Promise<void> {
  const prev = productLocks.get(order.product_id) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(() => runOrderNow(getOrder(order.order_id) ?? order));
  productLocks.set(order.product_id, next);
  return next;
}

async function runOrderNow(order: OrderRow): Promise<void> {
  const w = JSON.parse(order.world_json) as OrderWorld;
  const dir = join(config.dataDir, 'orders', order.order_id);
  mkdirSync(dir, { recursive: true });

  if (!worldCallable(w?.mcp_url)) {
    // Contract check: accept and answer, but build nothing against a synthetic world.
    db.prepare(`UPDATE products SET no_world = 1 WHERE product_id = ?`).run(order.product_id);
    const version = order.kind === 'change' ? '1.1.0' : '1.0.0';
    updateOrder(order.order_id, { state: 'live', stage: null, note: 'world address is not callable; nothing deployed', release: { product_id: order.product_id, version } });
    log('order.no_world', { order_id: order.order_id });
    return;
  }

  const t = pickTemplate(order);
  const factory = factoryWorld(w);
  updateOrder(order.order_id, { state: 'discovering', stage: 'view, tools, policy pages, questions to the people' });
  // Discovery runs beside the build; the release waits for it, because the phase closes at mark_build_complete.
  const discovery = discover(order, factory, dir).catch((e) => log('order.discovery_failed', { order_id: order.order_id, error: (e as Error).message }));
  if (order.kind === 'change') void discovery; // a change ships without waiting for answers

  updateOrder(order.order_id, { state: 'building', stage: 'template, policy, product repo commit' });
  const policy = policyFor(order, t);
  const version = versionFor(order);
  const issue = await openOrderIssue(order);
  const { sha, runDir } = buildProductRepo(order.product_id, t, version, policy, order.order_id, order.run_id, issue);

  updateOrder(order.order_id, { state: 'testing', stage: `gate: ${t.gate.join(', ')}` });
  const gate = await runGate(t);
  writeFileSync(join(dir, 'gate.log'), gate.output);
  if (!gate.ok) throw new Error(`gate failed; see orders/${order.order_id}/gate.log`);

  // Push the gated release while the app starts. A change is reported live without waiting for the push
  // (Sim Hours' window for it can be short); a new product's release waits for discovery anyway.
  const pushed = pushRelease(order.product_id, version).then((push) => {
    writeFileSync(join(dir, `push-${version}.json`), JSON.stringify(push, null, 2));
    return push;
  });
  const { previous } = await deployVersion(order, t, policy, version, sha, runDir);
  const repoUrlOf = (push: { url?: string }) =>
    push.url ?? (config.productRepoBaseUrl ? `${config.productRepoBaseUrl}/${order.product_id}` : /^https:\/\//.test(config.repoUrl) ? config.repoUrl : undefined);
  let repoUrl: string | undefined;

  if (order.kind === 'change') {
    updateOrder(order.order_id, { state: 'deploying', stage: 'report_change_live' });
    // Its own connection: the change's discovery questions may hold the shared session (an answer took
    // 20 s in run 01a28fb4), and the report must not queue behind them.
    await factoryWorld(w).call('report_change_live', { order_id: order.order_id, version, commit_sha: sha });
    repoUrl = repoUrlOf(await pushed);
  } else {
    repoUrl = repoUrlOf(await pushed);
    await discovery;
    const release: Record<string, unknown> = {
      product_id: order.product_id,
      version,
      commit_sha: sha,
      notes: `${t.id} template, policy v${policy}; gate passed (${t.gate.join(', ')})`,
    };
    if (repoUrl) release.repo_url = repoUrl;
    // Over HTTPS the world needs our webhook address; over the relay these are omitted.
    if (!config.relayKey && config.publicUrl) {
      release.webhook_url = `${config.publicUrl}/webhooks/${order.product_id}`;
      release.endpoints = { health: `${config.publicUrl}/healthz` };
    }
    updateOrder(order.order_id, { state: 'deploying', stage: 'mark_build_complete', release });
    const r = await factory.call('mark_build_complete', { order_id: order.order_id, release });
    writeFileSync(join(dir, 'mark_build_complete.json'), JSON.stringify({ release, answer: r }, null, 2));
  }

  updateOrder(order.order_id, { state: 'live', stage: null, note: `${version} live`, release: { product_id: order.product_id, version, commit_sha: sha, policy, repo_url: repoUrl } });
  if (previous) void retire(order.product_id, previous);
}

// ---------- boot ----------

/** Install the pipeline, restart live app versions after a harness restart, and resume unfinished orders. */
export async function bootPipeline(): Promise<void> {
  setPipeline(runOrder);

  const live = db.prepare(`SELECT p.product_id, p.live_version, d.spec_json FROM products p JOIN deploys d ON d.product_id = p.product_id AND d.version = p.live_version`).all() as {
    product_id: string;
    live_version: string;
    spec_json: string;
  }[];
  for (const r of live) {
    const v = getVersion(r.product_id, r.live_version);
    if (v && (await checkHealth(v.url))) continue;
    const spec = JSON.parse(r.spec_json) as Spec;
    if (!existsSync(spec.entry.startsWith('/') ? spec.entry : join(ROOT, spec.entry))) continue;
    log('app.restore', { product_id: r.product_id, version: r.live_version });
    startProcess(r.product_id, r.live_version, spec);
    await waitHealthy(r.product_id, r.live_version, 30_000);
    // waitHealthy marks it healthy; it is still the live pointer, so restore the state label
    db.prepare(`UPDATE versions SET state = 'live' WHERE product_id = ? AND version = ?`).run(r.product_id, r.live_version);
  }

  const unfinished = db.prepare(`SELECT order_id FROM orders WHERE state NOT IN ('live', 'failed') ORDER BY created_at`).all() as { order_id: string }[];
  for (const { order_id } of unfinished) {
    const o = getOrder(order_id)!;
    log('order.resume', { order_id, state: o.state });
    runOrder(o).catch((e) => updateOrder(order_id, { state: 'failed', note: (e as Error).message.slice(0, 500) }));
  }
}
