// The harness's own GitHub identity: a GitHub App installed on the products repository.
// Each product release is pushed there as the App (branch per product, a tag per version), never as a person.
//
// Environment:
//   GITHUB_APP_ID                 the App's numeric id (App settings page)
//   GITHUB_APP_PRIVATE_KEY_PATH   the App's private key file (.pem); default ./data/github-app.pem; never logged
//   GITHUB_APP_INSTALLATION_ID    optional: found from the repository owner when left out
//   GITHUB_PRODUCTS_REPO          owner/name of the repository the products are pushed to

import { createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const API = process.env.GITHUB_API_URL ?? 'https://api.github.com';

export interface GithubAppConfig {
  appId: string;
  keyPath: string;
  installationId?: string;
  repo: string; // owner/name
}

export function githubAppConfig(env: NodeJS.ProcessEnv = process.env): GithubAppConfig | null {
  const appId = env.GITHUB_APP_ID?.trim();
  const repo = env.GITHUB_PRODUCTS_REPO?.trim().replace(/^https:\/\/github\.com\//, '').replace(/\.git$/, '');
  if (!appId || !repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) return null;
  return {
    appId,
    keyPath: resolve(env.GITHUB_APP_PRIVATE_KEY_PATH ?? './data/github-app.pem'),
    installationId: env.GITHUB_APP_INSTALLATION_ID?.trim() || undefined,
    repo,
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
  /** A push URL with a fresh installation token in it. Never log it: pass it through redactUrl. */
  pushUrl(): Promise<string>;
  /** The public address of the products repository (no credentials). */
  repoUrl: string;
  /** The commit identity of the App's bot user, e.g. my-app[bot] <123+my-app[bot]@users.noreply.github.com>. */
  identity(): Promise<{ name: string; email: string }>;
}

export function githubApp(cfg: GithubAppConfig, f: Fetch = fetch, readKey = (p: string) => readFileSync(p, 'utf8')): GithubApp {
  let cached: { token: string; until: number } | null = null;
  let installationId = cfg.installationId;
  let who: { name: string; email: string } | null = null;
  const [owner, name] = cfg.repo.split('/');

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
      const mine = all.find((i) => String(i.account?.login).toLowerCase() === owner.toLowerCase());
      if (!mine) throw new Error(`the GitHub App is not installed on ${owner}`);
      installationId = String(mine.id);
    }
    const r = await gh(f, `/app/installations/${installationId}/access_tokens`, jwt(), {
      method: 'POST',
      body: JSON.stringify({ repositories: [name], permissions: { contents: 'write' } }),
    });
    // Tokens last an hour; renew five minutes early.
    cached = { token: r.token, until: Date.parse(r.expires_at) - 5 * 60_000 };
    return r.token;
  }

  return {
    repoUrl: `https://github.com/${cfg.repo}`,
    async pushUrl() {
      return `https://x-access-token:${await token()}@github.com/${cfg.repo}.git`;
    },
    async identity() {
      if (who) return who;
      const app = await gh(f, '/app', jwt());
      const bot = `${app.slug}[bot]`;
      const user = await gh(f, `/users/${encodeURIComponent(bot)}`, `token ${await token()}`);
      who = { name: bot, email: `${user.id}+${bot}@users.noreply.github.com` };
      return who;
    },
  };
}
