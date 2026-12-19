// The harness's own GitHub identity: a GitHub App installed on an organization. The harness creates one
// repository per product there, opens an issue per order, and pushes each release as the App's bot user,
// never as a person. (An App can create repositories only in an organization, not in a personal account.)
//
// Environment:
//   GITHUB_APP_ID                 the App's numeric id (App settings page)
//   GITHUB_APP_PRIVATE_KEY_PATH   the App's private key file (.pem); default ./data/github-app.pem; never logged
//   GITHUB_APP_INSTALLATION_ID    optional: found from the organization when left out
//   GITHUB_PRODUCTS_ORG           the organization the product repositories are created in
// App permissions: Administration (write, to create repositories), Contents (write), Issues (write), Metadata (read).

import { createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const API = process.env.GITHUB_API_URL ?? 'https://api.github.com';

export interface GithubAppConfig {
  appId: string;
  keyPath: string;
  installationId?: string;
  org: string;
}

export function githubAppConfig(env: NodeJS.ProcessEnv = process.env): GithubAppConfig | null {
  const appId = env.GITHUB_APP_ID?.trim();
  const org = env.GITHUB_PRODUCTS_ORG?.trim().replace(/^https:\/\/github\.com\//, '').replace(/\/+$/, '');
  if (!appId || !org || !/^[\w.-]+$/.test(org)) return null;
  return {
    appId,
    keyPath: resolve(env.GITHUB_APP_PRIVATE_KEY_PATH ?? './data/github-app.pem'),
    installationId: env.GITHUB_APP_INSTALLATION_ID?.trim() || undefined,
    org,
  };
}

const b64url = (s: string | Buffer) => Buffer.from(s).toString('base64url');

/** A JWT that proves we are the App (RS256, valid 9 minutes, backdated 60 s for clock drift). */
export function appJwt(appId: string, privateKeyPem: string, nowSec = Math.floor(Date.now() / 1000)): string {
  const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify({ iat: nowSec - 60, exp: nowSec + 540, iss: appId }));
  const sig = createSign('RSA-SHA256').update(`${head}.${body}`).sign(privateKeyPem);
  return `${head}.${body}.${b64url(sig)}`;
}

type Fetch = typeof fetch;

async function gh(f: Fetch, path: string, auth: string, init: RequestInit = {}): Promise<any> {
  const res = await f(`${API}${path}`, {
    ...init,
    headers: {
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'trp2-delivery-harness',
      authorization: auth,
      ...(init.body ? { 'content-type': 'application/json' } : {}),
    },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`GitHub ${init.method ?? 'GET'} ${path}: ${res.status} ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}

export interface GithubApp {
  org: string;
  /** Public address of a product's repository (no credentials). */
  repoUrl(product: string): string;
  /** Create the product's repository in the organization if it does not exist yet. Safe to repeat. */
  ensureRepo(product: string, description: string): Promise<{ created: boolean; url: string }>;
  /** Open an issue, or return the open one with the same title. Safe to repeat. */
  ensureIssue(product: string, title: string, body: string): Promise<{ number: number; url: string; created: boolean }>;
  /** A push URL with a fresh installation token in it. Never log it: pass it through redactUrl. */
  pushUrl(product: string): Promise<string>;
  /** The commit identity of the App's bot user, e.g. my-app[bot] <123+my-app[bot]@users.noreply.github.com>. */
  identity(): Promise<{ name: string; email: string }>;
}

export function githubApp(cfg: GithubAppConfig, f: Fetch = fetch, readKey = (p: string) => readFileSync(p, 'utf8')): GithubApp {
  let cached: { token: string; until: number } | null = null;
  let installationId = cfg.installationId;
  let who: { name: string; email: string } | null = null;

  const jwt = () => {
    let pem: string;
    try {
      pem = readKey(cfg.keyPath);
    } catch {
      throw new Error(`GitHub App private key not readable at ${cfg.keyPath}`);
    }
    return `Bearer ${appJwt(cfg.appId, pem)}`;
  };

  async function token(): Promise<string> {
    if (cached && Date.now() < cached.until) return cached.token;
    if (!installationId) {
      const all = (await gh(f, '/app/installations', jwt())) as any[];
      const mine = all.find((i) => String(i.account?.login).toLowerCase() === cfg.org.toLowerCase());
      if (!mine) throw new Error(`the GitHub App is not installed on ${cfg.org}`);
      installationId = String(mine.id);
    }
    const r = await gh(f, `/app/installations/${installationId}/access_tokens`, jwt(), { method: 'POST', body: '{}' });
    // Tokens last an hour; renew five minutes early.
    cached = { token: r.token, until: Date.parse(r.expires_at) - 5 * 60_000 };
    return r.token;
  }
  const auth = async () => `token ${await token()}`;
  const repoUrl = (product: string) => `https://github.com/${cfg.org}/${product}`;
  const issueCache = new Map<string, { number: number; url: string; created: boolean }>();

  return {
    org: cfg.org,
    repoUrl,
    async ensureRepo(product, description) {
      try {
        await gh(f, `/repos/${cfg.org}/${product}`, await auth());
        return { created: false, url: repoUrl(product) };
      } catch (e) {
        if (!/: 404 /.test((e as Error).message)) throw e;
      }
      await gh(f, `/orgs/${cfg.org}/repos`, await auth(), {
        method: 'POST',
        body: JSON.stringify({ name: product, description: description.slice(0, 300), private: false, has_issues: true, auto_init: false }),
      });
      return { created: true, url: repoUrl(product) };
    },
    async ensureIssue(product, title, body) {
      const key = `${product}\n${title}`;
      const hit = issueCache.get(key);
      if (hit) return { ...hit, created: false };
      const open = (await gh(f, `/repos/${cfg.org}/${product}/issues?state=all&per_page=100`, await auth())) as any[];
      const same = open.find((i) => i.title === title && !i.pull_request);
      const issue = same ?? (await gh(f, `/repos/${cfg.org}/${product}/issues`, await auth(), { method: 'POST', body: JSON.stringify({ title, body }) }));
      const r = { number: issue.number as number, url: issue.html_url as string, created: !same };
      issueCache.set(key, r);
      return r;
    },
    async pushUrl(product) {
      return `https://x-access-token:${await token()}@github.com/${cfg.org}/${product}.git`;
    },
    async identity() {
      if (who) return who;
      const app = await gh(f, '/app', jwt());
      const bot = `${app.slug}[bot]`;
      const user = await gh(f, `/users/${encodeURIComponent(bot)}`, await auth());
      who = { name: bot, email: `${user.id}+${bot}@users.noreply.github.com` };
      return who;
    },
  };
}
