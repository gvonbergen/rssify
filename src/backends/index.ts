import type { AppConfig } from '../config.ts';
import type { Backends } from '../contract.ts';
import { CamofoxBackend } from './camofox.ts';
import { FirecrawlBackend, type FirecrawlLogger } from './firecrawl.ts';
import { PlainBackend } from './plain.ts';

/**
 * Build the `backends` object injected into scraper modules, wired from
 * config.yaml. All registered adapters are always available to modules; the
 * fetch-cascade order (`defaults.engine_priority`, per-site overridable via
 * `extract.enginePriority`) decides which engine fetches first and which are
 * fallbacks (`defaults.engine` remains the preferred engine when no priority
 * list is configured).
 */
export function buildBackends(config: AppConfig, logger?: FirecrawlLogger): Backends {
  const camofox = new CamofoxBackend(config.backends.camofox);
  const firecrawl = new FirecrawlBackend({ ...config.backends.firecrawl, logger });
  const plain = new PlainBackend(config.backends.plain);
  return {
    camofox: {
      fetch: (url, opts) => camofox.fetch(url, opts),
      fetchDocument: (url, opts) => camofox.fetchDocument(url, opts),
    },
    firecrawl: {
      scrape: (url, opts) => firecrawl.scrape(url, opts),
    },
    plain: {
      fetch: (url, opts) => plain.fetch(url, opts),
      fetchConditional: (url, opts) => plain.fetchConditional(url, opts),
      fetchDocument: (url, opts) => plain.fetchDocument(url, opts),
    },
  };
}

export type EngineName = 'camofox' | 'firecrawl' | 'plain';

export function engineName(config: AppConfig): EngineName {
  return config.defaults.engine;
}
