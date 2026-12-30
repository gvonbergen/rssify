import type { Backends } from './contract.ts';

export async function fetchRawArticle(
  backends: Backends,
  engine: string,
  url: string,
  opts?: { waitMs?: number },
): Promise<string> {
  if (engine === 'firecrawl') {
    const r = await backends.firecrawl.scrape(url, { rawHtml: true });
    return r.html;
  }
  if (engine === 'camofox') {
    const waitMs = opts?.waitMs ?? 0;
    if (typeof backends.camofox.fetchWithStatus === 'function') {
      const r = await backends.camofox.fetchWithStatus(url, { waitMs });
      if (r.status !== null && (r.status < 200 || r.status >= 400)) {
        const error = new Error(`camofox fetch ${url} -> ${r.status}`) as Error & { status?: number };
        error.status = r.status;
        throw error;
      }
      return r.html;
    }
    return backends.camofox.fetch(url, { waitMs });
  }
  return backends.plain.fetch(url, {});
}
