// Runtime configuration, read once from the environment.
// Locally a .env file is loaded by `node --env-file-if-exists=.env`.
// In the Sim Hours sandbox the SIMHOURS_* variables are set by the platform.

import { resolve } from 'node:path';

function int(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? n : fallback;
}

export const config = {
  port: int('PORT', 8080),
  adminPort: int('ADMIN_PORT', 8081),

  // HTTPS transport: the shown-once whsec_… secret for Standard Webhooks signatures.
  signingSecret: process.env.SIMHOURS_SIGNING_SECRET ?? process.env.SIMHOURS_SECRET ?? '',
  // Relay transport: the shown-once swrelay.v1.… key. When set, the harness connects out to Sim Hours.
  relayKey: process.env.SIMHOURS_RELAY_KEY ?? '',
  relayUrl: process.env.SIMHOURS_RELAY_URL ?? 'https://simhours.10academy.org/api/mcp/relay',
  // HTTPS only: the public address, for release.webhook_url and endpoints (omitted over relay).
  publicUrl: (process.env.PUBLIC_URL ?? '').replace(/\/+$/, ''),
  // Where product repos are pushed, if anywhere (e.g. SIMHOURS_GIT_REMOTE in the sandbox).
  productRepoBaseUrl: (process.env.PRODUCT_REPO_BASE_URL ?? '').replace(/\/+$/, ''),
  // Where each product release is pushed (the sandbox gives SIMHOURS_GIT_REMOTE). One remote: each product on its own
  // branch. A remote containing {product}: one repository per product. Credentials in the URL are never logged.
  gitRemote: process.env.SIMHOURS_GIT_REMOTE ?? process.env.PRODUCT_GIT_REMOTE ?? '',
  // Local testing only: accept calls with no signature when no signing secret is configured.
  allowUnsigned: process.env.ALLOW_UNSIGNED === '1',
  signatureToleranceSec: int('SIGNATURE_TOLERANCE_SEC', 300),

  dataDir: resolve(process.env.SIMHOURS_WORKDIR ?? process.env.DATA_DIR ?? './data'),

  name: process.env.HARNESS_NAME ?? 'trp2-w2-harness',
  version: process.env.HARNESS_VERSION ?? '0.1.0',
  repoUrl: process.env.HARNESS_REPO_URL ?? '',
  harnesses: (process.env.HARNESS_CODING_HARNESSES ?? 'pi').split(',').map((s) => s.trim()).filter(Boolean),
  models: (process.env.HARNESS_MODELS ?? '').split(',').map((s) => s.trim()).filter(Boolean),

  // How long the traffic channel waits for an app version before giving up on one attempt.
  // Must stay below the scenario deadline (60 s default, 120 s for Halden Trail).
  appTimeoutMs: int('APP_TIMEOUT_MS', 50_000),
  healthTimeoutMs: int('HEALTH_TIMEOUT_MS', 2_000),
};

export type Config = typeof config;
