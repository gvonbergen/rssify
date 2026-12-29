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
    return backends.camofox.fetch(url, { waitMs: opts?.waitMs ?? 0 });
  }
  return backends.plain.fetch(url, {});
}
