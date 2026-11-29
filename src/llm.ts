import type { AppConfig } from './config.ts';

/**
 * LLM endpoints (OpenAI-compatible `/chat/completions`) — one named entry per
 * provider in config.yaml `backends.llm`: a local vLLM instance and/or
 * OpenRouter (key from .env, never in config.yaml).
 *
 * The ORDER in which a site's requests are sent to these endpoints is a
 * configuration value, exactly like the fetch-engine priority: the global
 * `defaults.llm.priority` lists `backends.llm` names (default: local vLLM
 * first, OpenRouter as failover), and a per-feed override in the site's
 * config_json `llm.priority` replaces it. A request that fails (network
 * error, non-2xx, non-JSON, empty content) advances to the next endpoint.
 *
 * Only the youtube-channel source type consumes this — everything else in
 * rssify runs with `backends.llm: []` and never sees an LLM call.
 */

/** A configured LLM endpoint (config.yaml `backends.llm[]`). */
export interface LlmEndpointConfig {
  /** Name referenced by the priority lists (e.g. 'vllm', 'openrouter'). */
  name: string;
  /** OpenAI-compatible API base (e.g. 'http://127.0.0.1:8000/v1', 'https://openrouter.ai/api/v1'). */
  base_url: string;
  /** Model name passed in the chat/completions request. */
  model: string;
  /** Optional bearer key (env-interpolated in config.yaml, e.g. ${OPENROUTER_API_KEY}). */
  api_key?: string;
  /** Optional per-endpoint timeout in ms (falls back to defaults.llm.request_timeout_ms). */
  request_timeout_ms?: number;
}

/**
 * Minimal response surface for the chat/completions POST — real `fetch`
 * responses and test stubs both satisfy it.
 */
export interface LlmResponse {
  status: number;
  ok: boolean;
  text(): Promise<string>;
}

/** Injectable transport for the chat/completions POST (tests pass a stub). */
export type LlmFetch = (
  url: string,
  init: { method: 'POST'; headers: Record<string, string>; body: string; timeoutMs?: number },
) => Promise<LlmResponse>;

/**
 * Default transport: global fetch with an AbortController timeout. Used when
 * no injectable fetch is available (production path in the site module).
 */
export const defaultLlmFetch: LlmFetch = async (url, init) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), init.timeoutMs ?? 120_000);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: init.headers,
      body: init.body,
      signal: controller.signal,
    });
    return { status: res.status, ok: res.ok, text: () => res.text() };
  } finally {
    clearTimeout(timer);
  }
};

/**
 * Resolve the ordered, usable LLM endpoints for one site. Precedence mirrors
 * the fetch-engine cascade (src/engines.ts): per-feed config_json
 * `llm.priority` (an array of `backends.llm` names) replaces the global
 * `defaults.llm.priority`; duplicates are removed. Configured endpoints are
 * never silently disabled: the global default list falls back to config order
 * when it names endpoints the user did not configure, and a per-feed list that
 * resolves to nothing does the same. An empty priority list means "all
 * configured entries in config order" (a single-entry backends.llm works with
 * no priority at all).
 *
 * The result may be an empty list — that is the normal, supported state for
 * installs with no LLM endpoints configured: the caller falls back to
 * non-LLM behavior (youtube channels then use the video's own description).
 */
export function resolveLlmEndpoints(
  config: AppConfig,
  siteConfig?: Record<string, unknown>,
): { endpoints: LlmEndpointConfig[]; language: string } {
  const all = config.backends.llm ?? [];
  const entries = (Array.isArray(all) ? all : [])
    .filter(
      (e): e is LlmEndpointConfig =>
        !!e &&
        typeof e.name === 'string' &&
        e.name.trim() !== '' &&
        typeof e.base_url === 'string' &&
        e.base_url.trim() !== '' &&
        typeof e.model === 'string' &&
        e.model.trim() !== '',
    )
    .map((e) => ({
      ...e,
      request_timeout_ms:
        e.request_timeout_ms ??
        (typeof config.defaults.llm?.request_timeout_ms === 'number'
          ? config.defaults.llm.request_timeout_ms
          : undefined),
    }));

  const perSite = siteConfig?.['llm'] as Record<string, unknown> | undefined;
  let priority = config.defaults.llm?.priority;
  let priorityFromSite = false;
  const globalLanguage = config.defaults.llm?.language;
  let language =
    typeof globalLanguage === 'string' && globalLanguage.trim() !== ''
      ? globalLanguage.trim()
      : 'auto';
  if (perSite && typeof perSite === 'object') {
    if (Array.isArray(perSite['priority'])) {
      priority = perSite['priority'];
      priorityFromSite = true;
    }
    if (typeof perSite['language'] === 'string' && (perSite['language'] as string).trim() !== '') {
      language = (perSite['language'] as string).trim();
    }
  }

  let endpoints: LlmEndpointConfig[] = entries;
  if (Array.isArray(priority) && priority.length > 0) {
    const matched: LlmEndpointConfig[] = [];
    const seen = new Set<string>();
    let unmatched = 0;
    for (const raw of priority) {
      if (typeof raw !== 'string' || raw.trim() === '' || seen.has(raw)) continue;
      const hit = entries.find((e) => e.name === raw);
      if (hit) {
        matched.push(hit);
        seen.add(raw);
      } else {
        unmatched++;
      }
    }
    const staleDefaultPriority = !priorityFromSite && unmatched > 0;
    endpoints = staleDefaultPriority || matched.length === 0 ? entries : matched;
  }
  return { endpoints, language };
}

/**
 * One OpenAI-compatible chat/completions call against one endpoint.
 *
 * Throws (so the caller's failover loop can advance to the next endpoint) on
 * transport failure, a non-2xx status, a non-JSON body, or empty content.
 * Returns the trimmed assistant message content on success.
 */
export async function llmChat(
  endpoint: LlmEndpointConfig,
  opts: { system: string; user: string; fetch?: LlmFetch },
): Promise<string> {
  const fetchImpl = opts.fetch ?? defaultLlmFetch;
  const base = endpoint.base_url.replace(/\/+$/, '');
  const url = /\/chat\/completions$/.test(base) ? base : `${base}/chat/completions`;
  const body = JSON.stringify({
    model: endpoint.model,
    messages: [
      { role: 'system', content: opts.system },
      { role: 'user', content: opts.user },
    ],
    temperature: 0.3,
  });
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json',
  };
  if (endpoint.api_key) headers['authorization'] = `Bearer ${endpoint.api_key}`;

  const res = await fetchImpl(url, {
    method: 'POST',
    headers,
    body,
    ...(endpoint.request_timeout_ms ? { timeoutMs: endpoint.request_timeout_ms } : {}),
  });
  if (!res.ok) {
    let detail = '';
    try {
      detail = (await res.text()).slice(0, 200);
    } catch {
      /* body unreadable — status code is enough */
    }
    throw new Error(`llm ${endpoint.name} responded ${res.status}${detail ? ` ${detail}` : ''}`.trim());
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(await res.text());
  } catch {
    throw new Error(`llm ${endpoint.name} returned a non-JSON response`);
  }
  const choices = (parsed as { choices?: unknown } | null)?.choices;
  const content =
    Array.isArray(choices) &&
    typeof choices[0] === 'object' &&
    choices[0] !== null
      ? (choices[0] as { message?: { content?: unknown } }).message?.content
      : undefined;
  const text = typeof content === 'string' ? content.trim() : '';
  if (!text) throw new Error(`llm ${endpoint.name} returned empty content`);
  return text;
}
