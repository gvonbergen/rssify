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

export interface FetchedRawArticle {
  html: string;
  status: number | null;
  finalUrl: string | null;
}

export async function fetchRawArticleWithObservation(
  backends: Backends,
  engine: string,
  url: string,
  opts?: { waitMs?: number },
): Promise<FetchedRawArticle> {
  if (engine === 'firecrawl') {
    const r = await backends.firecrawl.scrape(url, { rawHtml: true });
    const reportedUrl = r.metadata?.['url'];
    return {
      html: r.html,
      status: null,
      finalUrl: typeof reportedUrl === 'string' && reportedUrl.length > 0 ? reportedUrl : null,
    };
  }
  if (engine === 'camofox') {
    const waitMs = opts?.waitMs ?? 0;
    if (typeof backends.camofox.fetchDocument === 'function') {
      return backends.camofox.fetchDocument(url, { waitMs });
    }
    return { html: await backends.camofox.fetch(url, { waitMs }), status: null, finalUrl: null };
  }
  if (typeof backends.plain.fetchDocument === 'function') {
    const r = await backends.plain.fetchDocument(url, {});
    return { html: r.html, status: r.status, finalUrl: r.finalUrl };
  }
  return { html: await backends.plain.fetch(url, {}), status: null, finalUrl: null };
}
