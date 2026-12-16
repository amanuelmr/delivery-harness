// Structured extraction with a model, through any OpenAI-compatible chat endpoint
// (NVIDIA, OpenRouter, or the Sim Hours model gateway in the sandbox).
// The model only fills a fixed schema; its output is validated, and on any failure the
// caller falls back to deterministic extraction. Usage is logged per call for the ledger.
//
// Free tiers rate-limit and go down, so a config is an ordered list of routes
// (provider + model). A call tries them in order until one returns valid JSON, within
// one overall time budget.

import type { ZodType } from 'zod';
import { log } from './log.ts';

export interface LlmRoute {
  baseUrl: string;
  apiKey: string;
  model: string;
  /** Per attempt on this route. */
  timeoutMs: number;
  /** Extra request fields for this provider, e.g. {"reasoning_effort":"off"}. */
  extra?: Record<string, unknown>;
}

export interface LlmConfig {
  routes: LlmRoute[];
  /** For the whole call, across fallbacks. */
  budgetMs: number;
}

const models = (s: string | undefined) => (s ?? '').split(',').map((m) => m.trim()).filter(Boolean);

function parseExtra(json: string | undefined): Record<string, unknown> | undefined {
  if (!json) return undefined;
  try {
    return JSON.parse(json);
  } catch {
    log('llm.config', { error: 'extra settings are not valid JSON, ignored' });
    return undefined;
  }
}

function routesFor(p: { baseUrl?: string; apiKey?: string; model?: string; timeoutMs: number; extra?: string }): LlmRoute[] {
  const { baseUrl, apiKey } = p;
  if (!baseUrl || !apiKey) return [];
  const extra = parseExtra(p.extra);
  return models(p.model).map((m) => ({ baseUrl: baseUrl.replace(/\/+$/, ''), apiKey, model: m, timeoutMs: p.timeoutMs, extra }));
}

/**
 * LLM_BASE_URL / LLM_API_KEY / LLM_MODEL is the main provider (LLM_MODEL may list several
 * models, comma separated, tried in order). LLM2_* is an optional second provider tried
 * after it. Each has its own *_TIMEOUT_MS and *_EXTRA (JSON merged into the request).
 * In the sandbox the Sim Hours gateway variables stand in for LLM_BASE_URL / LLM_API_KEY.
 */
export function llmConfigFromEnv(env = process.env): LlmConfig | null {
  const routes = [
    ...routesFor({
      baseUrl: env.LLM_BASE_URL ?? env.SIMHOURS_MODEL_OPENAI_BASE_URL,
      apiKey: env.LLM_API_KEY ?? env.SIMHOURS_MODEL_API_KEY,
      model: env.LLM_MODEL,
      timeoutMs: Number(env.LLM_TIMEOUT_MS ?? 10_000),
      extra: env.LLM_EXTRA,
    }),
    ...routesFor({ baseUrl: env.LLM2_BASE_URL, apiKey: env.LLM2_API_KEY, model: env.LLM2_MODEL, timeoutMs: Number(env.LLM2_TIMEOUT_MS ?? 25_000), extra: env.LLM2_EXTRA }),
  ];
  if (!routes.length) return null;
  return { routes, budgetMs: Number(env.LLM_BUDGET_MS ?? 35_000) };
}

function firstJson(text: string): unknown {
  const visible = text.replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/^[\s\S]*<\/think>/i, '');
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(visible);
  const body = fenced ? fenced[1] : visible;
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('no JSON object in model output');
  return JSON.parse(body.slice(start, end + 1));
}

export interface Attempt<T> {
  model: string;
  baseUrl: string;
  ms: number;
  data: T | null;
  error?: string;
  promptTokens?: number;
  completionTokens?: number;
}

/** One request to one route. Never throws. */
export async function tryRoute<T>(
  route: LlmRoute,
  opts: { system: string; user: string; schema: ZodType<T>; timeoutMs?: number },
): Promise<Attempt<T>> {
  const started = Date.now();
  const base = { model: route.model, baseUrl: route.baseUrl };
  try {
    const res = await fetch(`${route.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${route.apiKey}` },
      body: JSON.stringify({
        model: route.model,
        temperature: 0,
        // room for models that think before they answer
        max_tokens: 2000,
        messages: [
          { role: 'system', content: opts.system },
          { role: 'user', content: opts.user },
        ],
        ...route.extra,
      }),
      signal: AbortSignal.timeout(opts.timeoutMs ?? route.timeoutMs),
    });
    if (!res.ok) {
      const detail = (await res.text().catch(() => '')).slice(0, 160).replace(/\s+/g, ' ');
      return { ...base, ms: Date.now() - started, data: null, error: `HTTP ${res.status} ${detail}` };
    }
    const body = (await res.json()) as any;
    const usage = { promptTokens: body?.usage?.prompt_tokens, completionTokens: body?.usage?.completion_tokens };
    const text: string = body?.choices?.[0]?.message?.content ?? '';
    const parsed = opts.schema.safeParse(firstJson(text));
    if (!parsed.success) return { ...base, ...usage, ms: Date.now() - started, data: null, error: `schema: ${parsed.error.issues[0]?.message}` };
    return { ...base, ...usage, ms: Date.now() - started, data: parsed.data };
  } catch (e) {
    return { ...base, ms: Date.now() - started, data: null, error: (e as Error).message };
  }
}

export async function extractJson<T>(
  cfg: LlmConfig,
  opts: { system: string; user: string; schema: ZodType<T>; purpose: string },
): Promise<T | null> {
  const deadline = Date.now() + cfg.budgetMs;
  for (const route of cfg.routes) {
    const left = deadline - Date.now();
    if (left < 1_000) break;
    const a = await tryRoute(route, { ...opts, timeoutMs: Math.min(route.timeoutMs, left) });
    log(a.data ? 'llm.call' : 'llm.error', {
      purpose: opts.purpose,
      model: a.model,
      ms: a.ms,
      prompt_tokens: a.promptTokens,
      completion_tokens: a.completionTokens,
      error: a.error,
    });
    if (a.data) return a.data;
  }
  return null;
}
