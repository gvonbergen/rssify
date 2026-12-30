import { JSDOM, VirtualConsole } from 'jsdom';
import { load } from 'cheerio';
import { Readability } from '@mozilla/readability';
import { normalizeUrl, resolveHref } from './util.ts';
import { logger } from './logger.ts';
import { looksLikeJunkBody } from './quality.ts';

/**
 * Minimal logger shape the jsdom warning router needs. pino loggers satisfy
 * it structurally; kept narrow so tests can pass a capturing fake.
 */
export interface JsdomWarningSink {
  warn(fields: Record<string, unknown>, msg: string): void;
}

/** Cap the offending-CSS snippet attached to a warning (sheetText can be huge). */
const MAX_CSS_SNIPPET = 200;

/**
 * Construct a JSDOM whose virtual console routes jsdomErrors (recoverable
 * `<style>`/stylesheet parse failures such as "Could not parse CSS
 * stylesheet") through the RSSify logger WITH the page URL attached, instead
 * of jsdom's default virtual console, which forwards the bare message to
 * `console.error` with no site/item context. Warnings stay non-fatal: jsdom
 * keeps the valid parts of a broken stylesheet and parsing continues.
 */
export function openAttributedDom(
  html: string,
  url: string,
  sink: JsdomWarningSink = logger,
): JSDOM {
  const vc = new VirtualConsole();
  vc.on('jsdomError', (e: Error & { type?: string; sheetText?: string }) => {
    const sheet = typeof e.sheetText === 'string' ? e.sheetText : undefined;
    sink.warn(
      {
        url,
        jsdomErrorType: e.type,
        css: sheet ? sheet.slice(0, MAX_CSS_SNIPPET) : undefined,
      },
      `jsdom: ${e.message}`,
    );
  });
  return new JSDOM(html, { url, virtualConsole: vc });
}

export interface ParsedMetadata {
  title?: string;
  author?: string;
  publishedAt?: string; // ISO 8601
  explicitPublishedAtCandidates?: string[];
  image?: string;
  canonical?: string;
  ogUrl?: string;
}

/**
 * Remove pictures from cleaned article HTML for text-only feeds — drops
 * <picture> wrappers (img + source), any stray <img>, the <figcaption>
 * that belongs to a picture (a caption without its image is noise), and
 * now-empty <figure> wrappers. Regex-based because this runs per request on
 * already-cleaned, well-formed snippets.
 */
export function stripImages(html: string): string {
  let out = html.replace(/<picture\b[^>]*>[\s\S]*?<\/picture>/gi, '');
  out = out.replace(/<img\b[^>]*>/gi, '');
  // Captions belong to pictures — drop them too in text-only mode.
  out = out.replace(/<figcaption\b[^>]*>[\s\S]*?<\/figcaption>/gi, '');
  // Drop figure wrappers left empty by the removals above (figures that
  // still contain other content, e.g. a table, are kept).
  out = out.replace(/<figure\b[^>]*>\s*<\/figure>/gi, '');
  // Collapse whitespace-only block wrappers left behind (e.g. <div></div>
  // around a removed figure). Bounded loop handles nesting.
  for (let i = 0; i < 5; i++) {
    const next = out.replace(/<(div|section|article|span)\b[^>]*>\s*<\/\1>/gi, '');
    if (next === out) break;
    out = next;
  }
  return out;
}

/**
 * Restore the source-declared hero image (og:image / JSON-LD image) when the
 * cleaned article has no in-body image — the audits found ~49% of cleaned
 * views render text-only while the source declares an og:image. The URL is
 * absolutized against the article URL and restricted to http(s) (the same
 * image-safety rule the sanitizer applies to stored images); anything else is
 * ignored. Insertion is byte-exact string splicing — right after the
 * `<body>` tag for full-document serializations (the stored clean pipeline's
 * format), prepended for fragments — so the rest of the stored markup is
 * untouched. Text-only feeds strip the figure again at serve time
 * (stripImages).
 */
export function withHeroImage(
  content: string,
  imageUrl: string | undefined | null,
  baseUrl: string,
): string {
  const src = (imageUrl ?? '').trim();
  if (!src) return content;
  if (/<img\b/i.test(content)) return content;
  let abs: string;
  try {
    const u = new URL(src, baseUrl);
    if (!/^https?:$/.test(u.protocol)) return content;
    abs = u.href;
  } catch {
    return content;
  }
  const figure = `<figure><img src="${abs.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"></figure>`;
  const bodyOpen = /<body[^>]*>/i.exec(content);
  if (bodyOpen) {
    const idx = bodyOpen.index + bodyOpen[0].length;
    return content.slice(0, idx) + figure + content.slice(idx);
  }
  return figure + content;
}

export interface CleanResult {
  content: string; // cleaned article HTML (for <content:encoded> / <hash>.html)
  text: string; // plain text (for <description>)
}

/**
 * Remove print-header boilerplate some publishers embed at the top of article
 * pages (e.g. Industry Dive: `<!-- logo for print -->` + a
 * "<span>An article from</span> <img logo>" paragraph) plus page chrome that
 * readability sometimes keeps on event/landing pages (breadcrumb nav and
 * footer are blocks of site boilerplate — tagline, contact, address — that
 * add nothing to a feed reader). It adds nothing to a feed reader. Run on
 * readability output; targeted patterns, so legitimate body text is never
 * touched.
 */
export function stripPrintBoilerplate(html: string): string {
  // Comment + the paragraph it precedes.
  let out = html.replace(/<!--\s*logo for print\s*-->[\s\S]*?<\/p>/i, '');
  // Standalone "An article from" paragraph (e.g. when the logo img was
  // already stripped elsewhere).
  out = out.replace(/<p>\s*<span>\s*An article from\s*<\/span>[\s\S]*?<\/p>/i, '');
  // Breadcrumb navigation + footer blocks (e.g. The Paypers event pages keep
  // a `nav[aria-label="Breadcrumb"]` and a `footer` with tagline + contact
  // info inside the readability-selected node).
  // Breadcrumb navigation + footer blocks (e.g. The Paypers event pages keep a
  // `div[data-function-block="Footer"]` with logo, tagline, contact and
  // address that readability folds into the selected node; remove the
  // whole block not just the <footer> element).
  const $ = load(out);
  $('[data-function-block*="footer" i], [data-function-block*="breadcrumb" i], [data-function-block*="menu" i], [data-function-block*="nav" i], [role="contentinfo"], .footer, #footer, footer, nav, [role="navigation"]').remove();
  return $.html() ?? out;
}

/**
 * Marker matcher shared by the block strippers: a marker containing spaces is
 * a phrase (plain substring match); a single-token marker (e.g. the literal
 * "Advt" ad label on ETBFSI pages) matches on word boundaries only, so a
 * marker like "advt" can never bite into "adventure". Text is normalized
 * (whitespace-collapsed, lowercased) before matching.
 */
export function blockMarkerHit(text: string, marker: string): boolean {
  const norm = text.replace(/\s+/g, ' ').trim().toLowerCase();
  const m = marker.trim().toLowerCase();
  if (!m) return false;
  if (/\s/.test(m)) return norm.includes(m);
  return new RegExp(`(^|[^a-z0-9])${m.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9]|$)`).test(norm);
}

/**
 * Remove recurring consent / preferred-source / advertising / app-promotion /
 * footer / related-content boilerplate blocks from cleaned article HTML.
 * Driven by the `defaults.boilerplate_markers` list (per-site override:
 * config_json `extract.boilerplate_markers`) — the audit-identified recurring
 * artifacts (BigGo/PYMNTS "Preferred Sources" widget, Finextra cookie banner,
 * ETBFSI "Advt" labels, app promos, © footer plates, "You may also like"
 * tails) are shipped as the default marker list.
 *
 * Same guardrails as `stripAdBlocks`: only elements whose OWN contained text
 * matches a marker AND is short (< 600 chars — a real article body runs into
 * thousands) are removed, so an article legitimately quoting a marker phrase
 * in a long paragraph is never nuked. Runs on readability output, so
 * legitimate body text is never touched.
 */
export function stripBoilerplateBlocks(html: string, markers: string[]): string {
  if (!markers.length) return html;
  const $ = load(html);
  const gone = new Set<unknown>();
  // Container guard: a block that carries HALF or more of the whole document
  // text is the article container (readability's wrapper div), not a
  // boilerplate block — removing it would nuke the article (observed on
  // short photo-card captions where the wrapper's text matched a footer
  // marker).
  const totalChars = $('body').text().replace(/\s+/g, ' ').trim().length;
  $(
    'div, section, article, aside, figure, blockquote, ul, ol, table, p, h1, h2, h3, h4, h5, h6, li, td, th, span, a, form, footer, nav, small',
  ).each((_: number, el: any) => {
    if ($(el).parents().toArray().some((p) => gone.has(p))) return;
    const t = $(el).text().replace(/\s+/g, ' ').trim();
    // Length guard: only strip short boilerplate-like blocks; a real article
    // body runs into thousands of chars (see stripAdBlocks).
    if (!t || t.length > 600) return;
    if (totalChars > 0 && t.length * 2 > totalChars) return;
    if (markers.some((k) => blockMarkerHit(t, k))) {
      gone.add(el);
      $(el).remove();
    }
  });
  return $.html() ?? html;
}

/**
 * Below this cleaned-text length a body counts as near-empty for the
 * second-chance recovery triggers (mirrors scraper.ts MIN_QUALITY_BODY —
 * kept local to avoid a scraper→clean import cycle).
 */
const NEAR_EMPTY_BODY_CHARS = 200;
/** A raw <article> element must hold at least this much text to seed a
 *  second-chance Readability run (shorter elements are chrome fragments). */
const MIN_ARTICLE_ELEMENT_CHARS = 200;
/** A JSON-LD `articleBody` must hold at least this many characters to
 *  qualify as a substantial body fallback. */
const MIN_ARTICLE_BODY_CHARS = 200;
/** Upper bound for the JSON-LD control-character repair pass (a pathological
 *  multi-MB block is skipped rather than re-scanned). */
const MAX_JSON_LD_REPAIR_CHARS = 2 * 1024 * 1024;

export interface ExpectedStory {
  title?: string;
  siblings?: string[];
  unresolved?: string[];
}

export interface CleanOpts {
  /** Per-site opt-in: whole-block ad markers (see `stripAdBlocks`). */
  adMarkers?: string[];
  /** Recurring boilerplate block markers (see `stripBoilerplateBlocks`);
   *  callers default to `defaults.boilerplate_markers`. */
  boilerplateMarkers?: string[];
  /** Requested/stored story identity; a page positively identifying a
   *  different story is rejected instead of extracted. */
  expectedStory?: ExpectedStory;
  /** Warning sink for jsdom CSS parse warnings (defaults to the root logger). */
  log?: JsdomWarningSink;
}

/**
 * Remove whole-block ad / promo inserts from cleaned article HTML (e.g. the
 * GlobalData "Access deeper industry intelligence… Find out more" box that
 * Verdict sites embed inside article bodies). Per-site opt-in: the site's
 * `config_json` `extract.ad_markers` lists case-insensitive marker phrases;
 * any element whose own contained text matches one of the marker phrases
 * marker is removed along with already-removed ancestors. Runs on readability
 * output, so legitimate body text is never touched.
 */
export function stripAdBlocks(html: string, markers: string[]): string {
  if (!markers.length) return html;
  const $ = load(html);
  const norm = (s: string): string => s.replace(/\s+/g, ' ').trim().toLowerCase();
  const keys = markers.map(norm).filter(Boolean);
  const gone = new Set<unknown>();
  $(
    'div, section, article, aside, figure, blockquote, ul, ol, table, p, h1, h2, h3, h4, h5, h6, li, td, th, span, a',
  ).each((_: number, el: any) => {
    if ($(el).parents().toArray().some((p) => gone.has(p))) return;
    const t = norm($(el).text());
    // Length guard: only strip short ad-like blocks (the GlobalData box is
    // itself only ~100–300 chars, while a real article body runs into
    // thousands). Without this, an article that legitimately quotes a
    // marker phrase in its body (e.g. "access deeper industry
    // intelligence… find out more") gets nuked wholesale.
    if (!t || t.length > 600) return;
    if (t && keys.some((k) => t.includes(k))) {
      gone.add(el);
      $(el).remove();
    }
  });
  return $.html() ?? html;
}

/**
 * Shared tail of every extraction path: boilerplate strippers (print header,
 * configured boilerplate/ad markers) + absolutization. Returns null when a
 * stripper throws — the same failure contract the original cleanHtml had.
 */
function finalizeClean(
  articleContent: string,
  textContent: string | null | undefined,
  baseUrl: string,
  opts: CleanOpts,
): CleanResult | null {
  let content: string;
  let text: string;
  try {
    content = stripPrintBoilerplate(articleContent);
    if (opts.boilerplateMarkers?.length) {
      content = stripBoilerplateBlocks(content, opts.boilerplateMarkers);
    }
    if (opts.adMarkers?.length) {
      content = stripAdBlocks(content, opts.adMarkers);
    }
    text = textContent?.trim() ?? '';
  } catch {
    return null;
  }
  return { content: absolutize(content, baseUrl), text };
}


export const storyTitleKey = (value: unknown): string => typeof value === 'string'
  ? value.normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase()
  : '';

const STORY_CONTAINER_SELECTOR = 'article, [role="article"]';

function isStandaloneStorySection($: ReturnType<typeof load>, section: any): boolean {
  if (!section || String((section as any).tagName ?? '').toLowerCase() !== 'section') return false;
  if ($(section).closest(STORY_CONTAINER_SELECTOR).length) return false;
  if ($(section).find(STORY_CONTAINER_SELECTOR).length) return false;
  return $(section).find('h1, h2, h3, h4, h5, h6').toArray().some(heading =>
    $(heading).closest('section')[0] === section
    && storyTitleKey($(heading).text()));
}

function isStoryContainerNode($: ReturnType<typeof load>, node: any): boolean {
  return $(node).is(STORY_CONTAINER_SELECTOR) || isStandaloneStorySection($, node);
}

function closestStoryContainer($: ReturnType<typeof load>, el: any): any {
  const base = $(el).closest(STORY_CONTAINER_SELECTOR)[0];
  if (base) return base;
  let section = $(el).closest('section')[0];
  while (section) {
    if (isStandaloneStorySection($, section)) return section;
    section = $(section).parent().closest('section')[0];
  }
  return undefined;
}

function storyContainers($: ReturnType<typeof load>): any[] {
  const out = $(STORY_CONTAINER_SELECTOR).toArray();
  $('section').each((_i, el) => {
    if (isStandaloneStorySection($, el) && !out.includes(el)) out.push(el);
  });
  return out;
}

function nextStoryContainerAfter($: ReturnType<typeof load>, node: any): any {
  const candidates: any[] = [];
  $(node).nextAll().each((_i, el) => {
    candidates.push(el);
    candidates.push(...$(el).find('article, [role="article"], section').toArray());
  });
  return candidates.find(candidate => isStoryContainerNode($, candidate)
    && !$(candidate).closest('aside, nav, footer').length);
}

function sameOriginStoryUrl(value: unknown, baseUrl: string): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  try {
    const resolved = new URL(normalizeUrl(resolveHref(value, baseUrl)));
    if (resolved.origin !== new URL(baseUrl).origin) return undefined;
    // A trailing slash is optional on the path, not inside query data.
    return resolved.origin + resolved.pathname.replace(/\/+$/, '') + resolved.search;
  } catch {
    return undefined;
  }
}

function storyNodeUrls(node: Record<string, unknown>): string[] {
  const page = node['mainEntityOfPage'];
  return [node['url'], typeof page === 'object' && page ? (page as Record<string, unknown>)['@id'] : page]
    .filter((value): value is string => typeof value === 'string' && !!value.trim());
}

function storyNodeHeadline(node: Record<string, unknown>): string {
  return storyTitleKey(first(node['headline'], node['name'], node['title']));
}

function effectiveOgTitle($: ReturnType<typeof load>): string | undefined {
  return $('head meta[property="og:title"]').first().attr('content')
    ?? $('head meta[name="og:title"]').first().attr('content');
}

function ownArticleHeadline($: ReturnType<typeof load>, article: any): { key: string; text: string } | null {
  let best: { level: number; key: string; text: string } | null = null;
  $(article).find('h1, h2, h3, h4, h5, h6').each((_i, el) => {
    if (closestStoryContainer($, el) !== article) return;
    const text = $(el).text().replace(/\s+/g, ' ').trim();
    const key = storyTitleKey(text);
    if (!key) return;
    const level = Number(String((el as any).tagName ?? '').slice(1)) || 6;
    if (!best || level < best.level) best = { level, key, text };
  });
  return best;
}

function isBylineLike($: ReturnType<typeof load>, node: any): boolean {
  const el = $(node);
  const tag = String((node as any)?.tagName ?? '').toLowerCase();
  if (tag === 'time') return true;
  let current = el;
  while (current.length && !current.is('body')) {
    if (current.is('[rel="author"], [itemprop="author"], [itemprop="datePublished"]')) return true;
    const hint = [current.attr('class'), current.attr('id'), current.attr('rel'), current.attr('itemprop'), current.attr('aria-label')]
      .filter(Boolean).join(' ').toLowerCase();
    if (/(^|[^a-z])(byline|author|dateline|timestamp|date|datepublished)([^a-z]|$)/.test(hint)) return true;
    current = current.parent();
  }
  return false;
}

function domNodesInOrder(root: any): any[] {
  const out: any[] = [];
  const walk = (node: any) => {
    const children = node?.children;
    if (!Array.isArray(children)) return;
    for (const child of children) {
      out.push(child);
      walk(child);
    }
  };
  walk(root);
  return out;
}

function hasAncestor(node: any, ancestor: any): boolean {
  for (let current = node; current; current = current.parent) {
    if (current === ancestor) return true;
  }
  return false;
}

function isInformationalSection($: ReturnType<typeof load>, section: any): boolean {
  const heading = $(section).find('h1, h2, h3, h4, h5, h6').first();
  const title = storyTitleKey(heading.text());
  return /^(about\b|editorial\b|privacy\b|terms\b|contact\b|accessibility\b|cookies?\b|help\b)/.test(title);
}

function isIgnoredGapNode($: ReturnType<typeof load>, node: any): boolean {
  return $(node).closest('aside, nav, footer, script, style').length > 0;
}

function headingLevelOf(node: any): number {
  const tag = String((node as any)?.tagName ?? '').toLowerCase();
  return /^h[1-6]$/.test(tag) ? Number(tag.slice(1)) : 0;
}

function proseTextNode($: ReturnType<typeof load>, node: any): boolean {
  const text = String(node?.data ?? node?.nodeValue ?? '').trim();
  if (!text) return false;
  const parent = node.parent;
  if (!parent) return false;
  if (isIgnoredGapNode($, parent)) return false;
  if ($(parent).closest('h1, h2, h3, h4, h5, h6').length) return false;
  if (isBylineLike($, parent)) return false;
  return true;
}

// Preserve the main heading and any pre-body headings (which may include
// a headline beneath a kicker). A later subheading must never replace them.
function competingHeadlines($: ReturnType<typeof load>, container: any, primary: string): string[] {
  const titles = new Set([primary]);
  $(container).find('h1, h2, h3, h4, h5, h6, p, blockquote, li').each((_i, el) => {
    if (headingArticleOwner($, el) !== container) return;
    if ($(el).is('p, blockquote, li') && !isBylineLike($, el) && $(el).text().trim()) return false;
    const key = storyTitleKey($(el).text());
    if ($(el).is('h1, h2, h3, h4, h5, h6') && key) titles.add(key);
  });
  return [...titles];
}

/** Check document-order content between a heading and a following container. */
function interveningBefore($: ReturnType<typeof load>, start: any, container: any): boolean {
  const startEl = $(start)[0];
  const containerEl = $(container)[0];
  if (!startEl || !containerEl) return false;
  const nodes = domNodesInOrder($.root()[0]);
  const startIndex = nodes.indexOf(startEl);
  const endIndex = nodes.indexOf(containerEl);
  if (startIndex < 0 || endIndex <= startIndex) return false;
  const headingKey = storyTitleKey($(startEl).text());
  const startLevel = headingLevelOf(startEl);
  const startParent = startEl.parent;
  for (let i = startIndex + 1; i < endIndex; i++) {
    const node = nodes[i]!;
    if (node === containerEl) break;
    if (node !== startEl && hasAncestor(node, startEl)) continue;
    if (node.type === 'text') {
      if (proseTextNode($, node)) return true;
      continue;
    }
    if (!node.tagName) continue;
    if (isIgnoredGapNode($, node)) continue;
    const level = headingLevelOf(node);
    if (!level) continue;
    const key = storyTitleKey($(node).text());
    if (!key || key === headingKey) continue;
    const isDeck = !!startParent && node.parent === startParent && level > startLevel;
    if (!isDeck) return true;
  }
  return false;
}

function nextNestedStoryContainer($: ReturnType<typeof load>, el: any, root: any): any {
  let node = $(el);
  while (node.length && node[0] !== root && !node.is('body')) {
    const next = nextStoryContainerAfter($, node[0]);
    if (next) {
      if (next === root || $(root).find('*').toArray().includes(next)) return next;
      return undefined;
    }
    node = node.parent();
  }
  return undefined;
}

function proseAfterWithin($: ReturnType<typeof load>, container: any, root: any): boolean {
  const containerEl = $(container)[0];
  const rootEl = $(root)[0];
  if (!containerEl || !rootEl) return false;
  const nodes = domNodesInOrder(rootEl);
  const startIndex = nodes.indexOf(containerEl);
  if (startIndex < 0) return false;
  for (let i = startIndex + 1; i < nodes.length; i++) {
    const node = nodes[i]!;
    if (node !== containerEl && hasAncestor(node, containerEl)) continue;
    if (node.type === 'text') {
      const parent = node.parent;
      if (!parent) continue;
      const owner = closestStoryContainer($, parent);
      if (owner && owner !== rootEl) continue;
      if (proseTextNode($, node)) return true;
    }
  }
  return false;
}

function hasProseBeforeHeading($: ReturnType<typeof load>, owner: any, headingEl: any): boolean {
  const ownerEl = $(owner)[0];
  if (!ownerEl) return false;
  if (!hasAncestor(headingEl, ownerEl) || headingEl === ownerEl) return false;
  const nodes = domNodesInOrder(ownerEl);
  const index = nodes.indexOf(headingEl);
  if (index < 0) return false;
  for (let i = 0; i < index; i++) {
    const node = nodes[i]!;
    if (hasAncestor(node, headingEl)) continue;
    if (node.type !== 'text') continue;
    const parent = node.parent;
    if (!parent) continue;
    const ownerOfNode = closestStoryContainer($, parent);
    if (ownerOfNode && ownerOfNode !== ownerEl) continue;
    if (proseTextNode($, node)) return true;
  }
  return false;
}

function headingArticleOwner($: ReturnType<typeof load>, el: any): any {
  if ($(el).closest('aside, nav, footer').length) return undefined;
  const inside = closestStoryContainer($, el);
  if (inside) {
    // A heading introducing an unheaded nested article belongs to that
    // article, but only when no other prose or competing heading separates
    // them and the outer story has no body after the nested container.
    const nested = nextNestedStoryContainer($, el, inside);
    if (nested && !ownArticleHeadline($, nested)
      && !interveningBefore($, el, nested)
      && !proseAfterWithin($, nested, inside)) return nested;
    return inside;
  }
  const headingKey = storyTitleKey($(el).text());
  const header = $(el).closest('header')[0];
  const mainRegion = $(el).closest('main, [role="main"]')[0];
  const regionRoot = mainRegion
    ?? (header ? $(el).closest('body')[0] : $(el).parent()[0]);
  let node = $(el);
  while (node.length && !node.is('body')) {
    if (regionRoot && node[0] === regionRoot) break;
    const next = nextStoryContainerAfter($, node[0]);
    if (next) {
      const own = ownArticleHeadline($, next);
      if (own && own.key !== headingKey) {
        if (header) {
          const headerRegion = mainRegion
            ?? $(header).nextAll('main, [role="main"]').first()[0]
            ?? $(header).parent()[0];
          const regionContainers = headerRegion
            ? domNodesInOrder($(headerRegion)[0]).filter(candidate => {
              if (!isStoryContainerNode($, candidate)) return false;
              if ($(candidate).closest('aside, nav, footer').length) return false;
              if ($(candidate).is('section') && !$(candidate).is(STORY_CONTAINER_SELECTOR)
                && isInformationalSection($, candidate)) {
                return false;
              }
              return true;
            })
            : [];
          if ($(next).is(STORY_CONTAINER_SELECTOR)
            && regionContainers.length === 1 && regionContainers[0] === next
            && !interveningBefore($, el, next)) return next;
        }
        return undefined;
      }
      if (interveningBefore($, el, next)) return undefined;
      return next;
    }
    node = node.parent();
  }
  return undefined;
}

interface ArticleHeadlines {
  key: string;
  text: string;
  all: Array<{ level: number; key: string; text: string; preBody: boolean }>;
}

function collectArticleHeadlines($: ReturnType<typeof load>): Map<any, ArticleHeadlines> {
  const grouped = new Map<any, Array<{ level: number; key: string; text: string; preBody: boolean }>>();
  $('h1, h2, h3, h4, h5, h6').each((_i, el) => {
    const owner = headingArticleOwner($, el);
    if (!owner) return;
    const text = $(el).text().replace(/\s+/g, ' ').trim();
    const key = storyTitleKey(text);
    if (!key) return;
    const level = Number(String((el as any).tagName ?? '').slice(1)) || 6;
    const list = grouped.get(owner) ?? [];
    list.push({ level, key, text, preBody: !hasProseBeforeHeading($, owner, el) });
    grouped.set(owner, list);
  });
  const out = new Map<any, ArticleHeadlines>();
  for (const [owner, headings] of grouped) {
    let best = headings[0]!;
    for (const heading of headings) if (heading.level < best.level) best = heading;
    out.set(owner, { key: best.key, text: best.text, all: headings });
  }
  return out;
}

interface PageStoryIdentity {
  documentTitleKey: string;
  ogTitleKey: string;
  expectedTitleKey: string;
  effectiveUrl: string | undefined;
  ogBelongsToSibling: boolean;
  twitterBelongsToSibling: boolean;
  siblingUrl: string | undefined;
  boundNodes: Record<string, unknown>[];
  requestedUrlKey: string | undefined;
  requestedBoundNodes: Record<string, unknown>[];
  independentTitles: Set<string>;
  exactTitles: Set<string>;
}

function resolvePageStoryIdentity(
  $: ReturnType<typeof load>,
  baseUrl: string,
  expected: ExpectedStory | undefined,
  articleHeadlines: Map<any, ArticleHeadlines>,
): PageStoryIdentity {
  const documentTitleKey = storyTitleKey($('head title').first().text());
  const rawExpectedTitle = storyTitleKey(expected?.title);
  const expectedTitleKey = rawExpectedTitle && rawExpectedTitle !== 'untitled' ? rawExpectedTitle : '';
  const articleHeadlineKeys = new Set([...articleHeadlines.values()]
    .flatMap(headline => headline.all.map(entry => entry.key)));
  const ogTitleKey = storyTitleKey(effectiveOgTitle($));
  const twitterTitleKey = storyTitleKey($('head meta[name="twitter:title"]').first().attr('content'));
  const requestedUrlKey = sameOriginStoryUrl(baseUrl, baseUrl);
  const nodes = collectJsonLdNodes($).filter(isArticleNode);
  const requestedBoundNodes = nodes.filter(node => nodeBoundToStory(node, requestedUrlKey, baseUrl));
  const trustedTitles = new Set([
    documentTitleKey,
    ...requestedBoundNodes.map(storyNodeHeadline),
  ].filter(Boolean));
  const trustedMatchesArticle = [...trustedTitles].some(title => articleHeadlineKeys.has(title));
  const knownSiblingTitles = new Set((expected?.siblings ?? []).map(storyTitleKey).filter(Boolean));
  const titleBelongsToSibling = (title: string): boolean => !!title && (
    knownSiblingTitles.has(title)
    || (articleHeadlineKeys.has(title) && trustedMatchesArticle && !trustedTitles.has(title))
  );
  const ogBelongsToSibling = titleBelongsToSibling(ogTitleKey);
  const twitterBelongsToSibling = titleBelongsToSibling(twitterTitleKey);
  const canonicalUrl = sameOriginStoryUrl($('head link[rel="canonical"]').first().attr('href'), baseUrl);
  const ogUrl = sameOriginStoryUrl($('head meta[property="og:url"]').first().attr('content'), baseUrl);
  const siblingUrl = ogBelongsToSibling ? ogUrl : undefined;
  const usableCanonical = canonicalUrl && canonicalUrl !== siblingUrl ? canonicalUrl : undefined;
  const usableOgUrl = !ogBelongsToSibling && !!ogTitleKey && ogUrl && ogUrl !== siblingUrl
    ? ogUrl
    : undefined;
  const hasRequestedBinding = requestedBoundNodes.length > 0;
  const effectiveUrl = hasRequestedBinding
    ? requestedUrlKey
    : (usableCanonical ?? usableOgUrl ?? requestedUrlKey);
  const boundNodes = hasRequestedBinding
    ? requestedBoundNodes
    : nodes.filter(node => nodeBoundToStory(node, effectiveUrl, baseUrl));
  const independentTitles = new Set<string>();
  const addIndependent = (value: unknown) => {
    const title = storyTitleKey(value);
    if (title && title !== 'untitled') independentTitles.add(title);
  };
  addIndependent(documentTitleKey);
  boundNodes.forEach(node => addIndependent(storyNodeHeadline(node)));
  if (!ogBelongsToSibling) addIndependent(ogTitleKey);
  const exactTitles = new Set<string>();
  const addTitle = (value: unknown) => {
    const title = storyTitleKey(value);
    if (title && title !== 'untitled') exactTitles.add(title);
  };
  const expectedIsSiblingClaim = !!expectedTitleKey && (
    (ogBelongsToSibling && !!ogUrl && ogUrl !== requestedUrlKey && expectedTitleKey === ogTitleKey)
    || (twitterBelongsToSibling && expectedTitleKey === twitterTitleKey)
  );
  const expectedUncorroborated = !!expectedTitleKey && trustedMatchesArticle
    && !trustedTitles.has(expectedTitleKey) && ogTitleKey !== expectedTitleKey;
  const expectedOwnsHeadline = !!expectedTitleKey && !expectedIsSiblingClaim
    && [...articleHeadlines.values()].some(headline => headline.key === expectedTitleKey);
  if (!expectedOwnsHeadline || documentTitleKey === expectedTitleKey
    || requestedBoundNodes.some(node => storyNodeHeadline(node) === documentTitleKey)
    || ogTitleKey === documentTitleKey) addTitle(documentTitleKey);
  if (!expectedIsSiblingClaim && (!expectedUncorroborated || !exactTitles.size)) addTitle(expectedTitleKey);
  boundNodes.forEach(node => addTitle(storyNodeHeadline(node)));
  if (!ogBelongsToSibling) addTitle(ogTitleKey);
  return {
    documentTitleKey,
    ogTitleKey,
    expectedTitleKey,
    effectiveUrl,
    ogBelongsToSibling,
    twitterBelongsToSibling,
    siblingUrl,
    boundNodes,
    requestedUrlKey,
    requestedBoundNodes,
    independentTitles,
    exactTitles,
  };
}

function nodeBoundToStory(
  node: Record<string, unknown>,
  effectiveUrl: string | undefined,
  baseUrl: string,
): boolean {
  const urls = storyNodeUrls(node);
  if (!urls.length || !effectiveUrl) return false;
  return urls.every(value => sameOriginStoryUrl(value, baseUrl) === effectiveUrl);
}

interface LeadArticleInfo {
  lead: any;
  headline: string;
  headlineText: string;
  siblings: string[];
  siblingContainers: any[];
  structuredBody: string | null;
  effectiveUrl: string | undefined;
  ogBelongsToSibling: boolean;
  twitterBelongsToSibling: boolean;
  siblingUrl: string | undefined;
  structuredOnly?: boolean;
}

type LeadDecision =
  | { kind: 'resolved'; info: LeadArticleInfo }
  | { kind: 'conflict'; evidence?: { title?: string; siblings: string[]; unresolved?: string[] } }
  | { kind: 'none' };

function resolveStoryDecision(
  $: ReturnType<typeof load>,
  baseUrl: string,
  expected?: ExpectedStory,
): LeadDecision {
  const articleHeadlines = collectArticleHeadlines($);
  const identity = resolvePageStoryIdentity($, baseUrl, expected, articleHeadlines);
  const expectedTitleKey = identity.expectedTitleKey;
  const requestedUrl = sameOriginStoryUrl(baseUrl, baseUrl);
  const canonicalUrl = sameOriginStoryUrl(
    $('head link[rel="canonical"]').first().attr('href'),
    baseUrl,
  );
  const canonicalConflict = (() => {
    if (!expectedTitleKey) return false;
    const docTitleKey = identity.documentTitleKey;
    const visibleTopHeadlines = [...articleHeadlines.values()].flatMap(headline => {
      const minLevel = Math.min(...headline.all.map(entry => entry.level));
      return headline.all.filter(entry => entry.level === minLevel).map(entry => entry.key);
    });
    const pageAgrees = !!docTitleKey && visibleTopHeadlines.includes(docTitleKey)
      && docTitleKey !== expectedTitleKey;
    if (!pageAgrees || !canonicalUrl || !requestedUrl || canonicalUrl === requestedUrl) return false;
    if (identity.siblingUrl && canonicalUrl === identity.siblingUrl) return false;
    try {
      const canonical = new URL(canonicalUrl);
      const requested = new URL(requestedUrl);
      const basename = (pathname: string) => pathname.split('/').at(-1);
      const isAmpPath = (pathname: string) => /(^|\/)amp(\/|$)/i.test(pathname);
      const ampTail = requested.pathname.replace(/^\/amp\//i, '');
      const ampCanonicalAlias = canonical.origin === requested.origin
        && canonical.search === requested.search
        && /^\/amp\//i.test(requested.pathname)
        && !isAmpPath(canonical.pathname)
        && ampTail.length > 0
        && canonical.pathname === `/news/${ampTail}`;
      if (ampCanonicalAlias) return false;
    } catch {
      return false;
    }
    const nodes = collectJsonLdNodes($).filter(isArticleNode);
    return !nodes.some(node => nodeBoundToStory(node, requestedUrl, baseUrl))
      && nodes.some(node => nodeBoundToStory(node, canonicalUrl, baseUrl)
        && storyNodeHeadline(node) === docTitleKey);
  })();
  const verifiedAmpUrl = (() => {
    if (!requestedUrl) return undefined;
    try {
      const requested = new URL(requestedUrl);
      if (!/^\/amp\//i.test(requested.pathname)) return undefined;
      const tail = requested.pathname.replace(/^\/amp\//i, '');
      return tail ? sameOriginStoryUrl(`${requested.origin}/news/${tail}${requested.search}`, baseUrl) : undefined;
    } catch {
      return undefined;
    }
  })();
  const corroboratedNodes = (() => {
    const nodes = [...identity.requestedBoundNodes];
    if (verifiedAmpUrl) {
      const seen = new Set(nodes);
      for (const node of collectJsonLdNodes($).filter(isArticleNode)) {
        if (!seen.has(node) && nodeBoundToStory(node, verifiedAmpUrl, baseUrl)) {
          nodes.push(node);
          seen.add(node);
        }
      }
    }
    return nodes;
  })();
  const corroboratedLeadTitles = new Set<string>();
  corroboratedNodes.forEach(node => {
    const title = storyNodeHeadline(node);
    if (title) corroboratedLeadTitles.add(title);
  });
  if (canonicalUrl && requestedUrl && identity.documentTitleKey
    && (canonicalUrl === requestedUrl || (!!verifiedAmpUrl && canonicalUrl === verifiedAmpUrl))) {
    corroboratedLeadTitles.add(identity.documentTitleKey);
  }
  const matched = new Map<any, { key: string; text: string }>();
  for (const [owner, headline] of articleHeadlines) {
    const exact = headline.all
      .filter(entry => identity.exactTitles.has(entry.key))
      .filter(entry => entry.key === headline.key
        || (entry.preBody && identity.independentTitles.has(entry.key)))
      .sort((a, b) => a.level - b.level)[0];
    if (exact) matched.set(owner, { key: exact.key, text: exact.text });
  }
  const matchedKeys = new Set([...matched.values()].map(entry => entry.key));
  const containers = storyContainers($);
  const hasInterveningBodyBeforeContainer = (el: any): boolean => {
    let foundBody = false;
    for (let node = $(el); node.length && !node.is('body'); node = node.parent()) {
      const next = nextStoryContainerAfter($, node[0]);
      foundBody ||= interveningBefore($, el, next);
      if (next) return foundBody;
    }
    return false;
  };
  const unownedClaims: Array<{ key: string; text: string }> = [];
  $('h1, h2, h3, h4, h5, h6').each((_i, el) => {
    const key = storyTitleKey($(el).text());
    if (!key || !identity.exactTitles.has(key) || matchedKeys.has(key)) return;
    if (!$(el).closest('main, [role="main"], header').length) return;
    if (headingArticleOwner($, el)) return;
    unownedClaims.push({ key, text: $(el).text().replace(/\s+/g, ' ').trim() });
  });
  const unownedConflict = unownedClaims.length > 0 && (
    containers.length > 1
    || (containers.length === 1 && $('h1, h2, h3, h4, h5, h6').toArray().some(el =>
      storyTitleKey($(el).text()) === unownedClaims[0]!.key && hasInterveningBodyBeforeContainer(el)))
  );
  const headlineTextFor = (key: string): string | undefined => {
    for (const headline of articleHeadlines.values()) {
      const entry = headline.all.find(candidate => candidate.key === key);
      if (entry) return entry.text;
    }
    const claim = unownedClaims.find(candidate => candidate.key === key);
    if (claim) return claim.text;
    if (key === identity.documentTitleKey) {
      return $('head title').first().text().replace(/\s+/g, ' ').trim();
    }
    return undefined;
  };
  const conflictEvidenceFor = (primaryKey?: string) => {
    const siblings = new Set<string>();
    for (const [owner, headline] of articleHeadlines) {
      if (primaryKey && (matched.get(owner)?.key === primaryKey || headline.key === primaryKey)) continue;
      for (const title of competingHeadlines($, owner, headline.key)) {
        if (title !== primaryKey) siblings.add(title);
      }
    }
    for (const claim of unownedClaims) {
      if (claim.key !== primaryKey) siblings.add(claim.key);
    }
    return { title: primaryKey ? headlineTextFor(primaryKey) : undefined, siblings: [...siblings] } as {
      title?: string;
      siblings: string[];
      unresolved?: string[];
    };
  };
  const independentConflict = [...articleHeadlines.values()].some(headline =>
    identity.independentTitles.has(headline.key)
    && headline.all.some(entry => entry.key !== headline.key && identity.independentTitles.has(entry.key)));
  const bodySubheadingClaims = [...articleHeadlines.values()].some(headline =>
    headline.all.some(entry => entry.key !== headline.key
      && !entry.preBody
      && identity.independentTitles.has(entry.key)
      && !matchedKeys.has(entry.key)));
  let decision: LeadDecision;
  if (canonicalConflict) {
    decision = { kind: 'conflict', evidence: conflictEvidenceFor(expectedTitleKey) };
  } else if (matched.size > 1 || unownedConflict || independentConflict || bodySubheadingClaims) {
    const claimedByPage = (key: string) => matchedKeys.has(key)
      || unownedClaims.some(claim => claim.key === key)
      || [...articleHeadlines.values()].some(headline =>
        headline.key === key || headline.all.some(entry => entry.key === key));
    const agreedPageTitle = identity.documentTitleKey && identity.ogTitleKey
      && identity.documentTitleKey === identity.ogTitleKey
      && claimedByPage(identity.documentTitleKey)
      ? identity.documentTitleKey
      : undefined;
    const pagePrimary = agreedPageTitle && corroboratedLeadTitles.has(agreedPageTitle)
      ? agreedPageTitle
      : undefined;
    const otherIndependentOwner = [...matched].some(([_owner, entry]) =>
      entry.key !== identity.expectedTitleKey && identity.independentTitles.has(entry.key));
    let primaryKey: string | undefined;
    if (pagePrimary) {
      primaryKey = identity.expectedTitleKey && claimedByPage(identity.expectedTitleKey)
        && identity.expectedTitleKey !== pagePrimary
        ? undefined
        : pagePrimary;
    } else if (identity.expectedTitleKey && claimedByPage(identity.expectedTitleKey)
      && identity.independentTitles.has(identity.expectedTitleKey) && !otherIndependentOwner) {
      primaryKey = identity.expectedTitleKey;
    }
    if (primaryKey) {
      decision = { kind: 'conflict', evidence: conflictEvidenceFor(primaryKey) };
    } else {
      const unresolved = [...new Set([
        ...matchedKeys,
        ...unownedClaims.map(claim => claim.key),
        ...[...articleHeadlines.values()].flatMap(headline =>
          headline.all.filter(entry => identity.exactTitles.has(entry.key)).map(entry => entry.key)),
      ])];
      decision = { kind: 'conflict', evidence: { siblings: [], unresolved } };
    }
  } else if (matched.size === 1 && containers.length >= 2) {
    const [leadOwner, leadHeading] = [...matched.entries()][0];
    const lead = $(leadOwner);
    const leadAncestors: any[] = lead.parents().toArray();
    const siblingContainers: any[] = [];
    const siblingTitles = new Set<string>();
    for (const candidate of containers) {
      if (candidate === leadOwner) continue;
      const headline = articleHeadlines.get(candidate);
      if (!headline || headline.key === leadHeading.key) continue;
      if (!leadAncestors.includes(candidate)) siblingContainers.push(candidate);
      for (const title of competingHeadlines($, candidate, headline.key)) {
        if (title !== leadHeading.key) siblingTitles.add(title);
      }
    }
    if (!siblingContainers.length && !siblingTitles.size) {
      decision = { kind: 'none' };
    } else {
      const matchingNodes = identity.boundNodes
        .filter(node => storyNodeHeadline(node) === leadHeading.key);
      const bodies = new Set(matchingNodes
        .map(node => typeof node['articleBody'] === 'string' ? node['articleBody'].trim() : '')
        .filter(body => body.length >= MIN_ARTICLE_BODY_CHARS));
      const body = bodies.size === 1 ? [...bodies][0] : undefined;
      decision = {
        kind: 'resolved',
        info: {
          lead,
          headline: leadHeading.key,
          headlineText: leadHeading.text,
          siblings: [...siblingTitles],
          siblingContainers,
          structuredBody: body ?? null,
          effectiveUrl: identity.effectiveUrl,
          ogBelongsToSibling: identity.ogBelongsToSibling,
          twitterBelongsToSibling: identity.twitterBelongsToSibling,
          siblingUrl: identity.siblingUrl,
        },
      };
    }
  } else {
    decision = { kind: 'none' };
  }

  const expectedLowerOwner = expectedTitleKey && !identity.independentTitles.has(expectedTitleKey)
    && ![...articleHeadlines.values()].some(headline => headline.key === expectedTitleKey)
    ? [...articleHeadlines].find(([_owner, headline]) =>
      headline.all.some(entry => entry.key === expectedTitleKey))?.[0]
    : undefined;
  const expectedLowerOnly = !!expectedLowerOwner
    && (decision.kind !== 'resolved'
      || ((decision.info.lead as any)?.[0] ?? decision.info.lead) === expectedLowerOwner);
  if (expectedLowerOnly && decision.kind !== 'conflict') {
    decision = { kind: 'conflict', evidence: conflictEvidenceFor(expectedTitleKey) };
  }
  const expectedUnresolved = new Set((expected?.unresolved ?? []).map(storyTitleKey).filter(Boolean));
  if (expectedUnresolved.size && decision.kind !== 'conflict') {
    const independentResolved = [...expectedUnresolved].filter(key => corroboratedLeadTitles.has(key));
    if (decision.kind === 'resolved') {
      if (!(expectedUnresolved.has(decision.info.headline)
        && corroboratedLeadTitles.has(decision.info.headline))) {
        decision = { kind: 'conflict', evidence: { siblings: [], unresolved: [...expectedUnresolved] } };
      }
    } else {
      const topKeys = new Set([...articleHeadlines.values()].map(headline => headline.key));
      const conflictingOwner = [...expectedUnresolved].some(key =>
        topKeys.has(key) && !independentResolved.includes(key));
      const resolvedKey = independentResolved.length === 1 ? independentResolved[0] : undefined;
      const resolvedOwner = resolvedKey
        ? [...articleHeadlines].find(([owner, headline]) =>
          matched.get(owner)?.key === resolvedKey || headline.key === resolvedKey)
        : undefined;
      if (resolvedKey && !conflictingOwner && resolvedOwner) {
        const [owner, headline] = resolvedOwner;
        const entry = headline.all.find(candidate => candidate.key === resolvedKey) ?? headline;
        const matchingNodes = corroboratedNodes
          .filter(node => storyNodeHeadline(node) === resolvedKey);
        const bodies = new Set(matchingNodes
          .map(node => typeof node['articleBody'] === 'string' ? node['articleBody'].trim() : '')
          .filter(body => body.length >= MIN_ARTICLE_BODY_CHARS));
        const body = bodies.size === 1 ? [...bodies][0] : undefined;
        decision = {
          kind: 'resolved',
          info: {
            lead: $(owner),
            headline: resolvedKey,
            headlineText: entry.text,
            siblings: [],
            siblingContainers: [],
            structuredBody: body ?? null,
            effectiveUrl: identity.effectiveUrl,
            ogBelongsToSibling: identity.ogBelongsToSibling,
            twitterBelongsToSibling: identity.twitterBelongsToSibling,
            siblingUrl: identity.siblingUrl,
          },
        };
      } else {
        decision = { kind: 'conflict', evidence: { siblings: [], unresolved: [...expectedUnresolved] } };
      }
    }
  }

  const expectedSiblings = new Set((expected?.siblings ?? []).map(storyTitleKey).filter(Boolean));
  if (expectedSiblings.size) {
    if (decision.kind === 'resolved') {
      return expectedSiblings.has(decision.info.headline) ? { kind: 'conflict' } : decision;
    }
    if (decision.kind === 'conflict') return decision;
    const positivelyIdentified = matched.size > 0;
    const matchesExpectedSibling = (entry: { key: string }) => expectedSiblings.has(entry.key);
    let siblingOnPage = positivelyIdentified
      ? [...matched.values()].some(matchesExpectedSibling)
      : [...articleHeadlines.values()].some(headline => headline.all.some(matchesExpectedSibling));
    if (!siblingOnPage && !positivelyIdentified) {
      const declaredTitles = [
        $('head title').first().text(),
        effectiveOgTitle($),
        $('head meta[name="twitter:title"]').first().attr('content'),
      ].map(storyTitleKey).filter(Boolean);
      if (declaredTitles.some(title => expectedSiblings.has(title))) siblingOnPage = true;
      if (!siblingOnPage) {
        $('h1, h2, h3, h4, h5, h6').each((_i, el) => {
          if (expectedSiblings.has(storyTitleKey($(el).text()))) siblingOnPage = true;
        });
      }
    }
    if (siblingOnPage) {
      decision = { kind: 'conflict' };
    } else if (decision.kind === 'none') {
      const visibleLead = positivelyIdentified
        && [...matched.values()].some(entry => !expectedSiblings.has(entry.key));
      const structuredLead = corroboratedNodes.find(node => {
        const body = typeof node['articleBody'] === 'string' ? node['articleBody'].trim() : '';
        const key = storyNodeHeadline(node);
        return body.length >= MIN_ARTICLE_BODY_CHARS
          && !!key
          && !expectedSiblings.has(key)
          && (!expectedTitleKey || key === expectedTitleKey
            || key === identity.documentTitleKey || key === identity.ogTitleKey);
      });
      if (!visibleLead && !structuredLead) {
        decision = { kind: 'conflict' };
      } else if (!visibleLead && structuredLead) {
        const body = (structuredLead['articleBody'] as string).trim();
        const key = storyNodeHeadline(structuredLead);
        const rawTitle = first(structuredLead['headline'], structuredLead['name'], structuredLead['title']);
        decision = {
          kind: 'resolved',
          info: {
            lead: null,
            headline: key,
            headlineText: typeof rawTitle === 'string' ? rawTitle : key,
            siblings: [],
            siblingContainers: [],
            structuredBody: body,
            effectiveUrl: identity.effectiveUrl,
            ogBelongsToSibling: identity.ogBelongsToSibling,
            twitterBelongsToSibling: identity.twitterBelongsToSibling,
            siblingUrl: identity.siblingUrl,
            structuredOnly: true,
          },
        };
      }
    }
  }
  return decision;
}

function removeSiblingStories($: ReturnType<typeof load>, lead: LeadArticleInfo): void {
  const headings = $('h1, h2, h3, h4, h5, h6').toArray().filter(el =>
    lead.siblingContainers.includes(headingArticleOwner($, el)));
  for (const heading of headings) $(heading).remove();
  for (const container of lead.siblingContainers) $(container).remove();
}

function selectMetadataJsonLdNode(
  $: ReturnType<typeof load>,
  url: string,
  lead: LeadArticleInfo | null,
  siblingTitles?: Set<string>,
  effectiveUrl?: string,
): Record<string, unknown> | null {
  const candidates = collectJsonLdNodes($);
  const articles = candidates.filter(isArticleNode);
  if (lead) {
    const matchingLead = articles.find(node =>
      nodeBoundToStory(node, lead.effectiveUrl, url)
      && storyNodeHeadline(node) === lead.headline);
    return matchingLead ?? null;
  }
  if (siblingTitles?.size) {
    const safe = (node: Record<string, unknown>) => {
      const urls = storyNodeUrls(node);
      if (urls.length > 0 && !nodeBoundToStory(node, effectiveUrl, url)) return false;
      return !siblingTitles.has(storyNodeHeadline(node));
    };
    const safeArticles = articles.filter(safe);
    if (safeArticles.length) return safeArticles[0]!;
    const safeCandidates = candidates.filter(safe);
    return safeCandidates[0] ?? null;
  }
  return articles[0] ?? candidates[0] ?? null;
}

export function inspectStory(
  rawHtml: string,
  baseUrl: string,
  expected?: ExpectedStory,
): { title?: string; siblings: string[]; unresolved?: string[] } | null {
  let $: ReturnType<typeof load>;
  try {
    $ = load(rawHtml);
  } catch {
    return null;
  }
  const decision = resolveStoryDecision($, baseUrl, expected);
  if (decision.kind === 'conflict') return decision.evidence ?? null;
  if (decision.kind !== 'resolved') return null;
  return { title: decision.info.headlineText, siblings: decision.info.siblings };
}

/**
 * Clean a raw page HTML with @mozilla/readability. Returns cleaned article HTML +
 * extracted plain text, or null if no acceptable article could be extracted.
 * On clearly labeled multi-story pages, scope to the identified lead before
 * running Readability; unrelated stories are not eligible for recovery.
 * Relative src/href in the result are absolutized against `baseUrl`.
 *
 * Robustness: jsdom's CSS cascade parses every `<style>` block with css-tree and
 * can THROW on malformed CSS (observed: cryptonomist.ch article pages — the whole
 * article was lost). Readability 0.6 never reads computed styles, so on failure we
 * retry once with stylesheets stripped — safe, and rescues those pages.
 *
 * Second-chance recovery (2026-09 audits): when the primary Readability result
 * is junk (src/quality.ts), near-empty, or missing entirely, two GENERIC recovery
 * passes run before giving up —
 *  1. `<article>`-element retry: re-run Readability scoped to the raw page's
 *     largest `<article>` element (e.g. PANews SSR pages, where the footer
 *     disclaimer out-scores the short brief Readability should have picked).
 *  2. JSON-LD `articleBody` fallback: when a parsed article-typed JSON-LD node
 *     carries a substantial `articleBody` (e.g. Moneycontrol, whose article
 *     region is a JS-injected stub and whose body text exists only in JSON-LD),
 *     sanitize it into plain paragraphs and use it as the body.
 * A recovered body is accepted only when it does NOT itself classify as junk,
 * so boilerplate is never promoted into article content; picture-item-shaped
 * primaries (near-empty body carrying images) are never replaced by either
 * pass. Living inside cleanHtml keeps the scrape path and `rssify reprocess`
 * in sync automatically.
 */
export function cleanHtml(
  rawHtml: string,
  baseUrl: string,
  opts: CleanOpts = {},
): CleanResult | null {
  const html = revealInlineHiddenContent(rawHtml);
  const $ = load(html);
  const decision = resolveStoryDecision($, baseUrl, opts.expectedStory);
  if (decision.kind === 'conflict') return null;
  if (decision.kind === 'resolved') {
    const info = decision.info;
    if (info.structuredOnly) return finalizeJsonLdBody(info.structuredBody, baseUrl, opts);
    removeSiblingStories($, info);
    $(info.lead).find('h1').filter((_i, el) => storyTitleKey($(el).text()) === info.headline).remove();
    const rootHtml = $.html(info.lead) ?? '';
    const baseHref = $('head base[href]').first().attr('href');
    let baseTag = '';
    if (baseHref) {
      try {
        const resolvedBase = resolveHref(baseHref, baseUrl);
        baseTag = `<base href="${resolvedBase.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}">`;
      } catch {
        baseTag = '';
      }
    }
    const html = `<!doctype html><html><head>${baseTag}</head><body>${rootHtml}</body></html>`;
    const parsed = extractArticle(html, baseUrl, opts.log)
      ?? extractArticle(stripStylesheets(html), baseUrl, opts.log);
    const staged = parsed ? finalizeClean(parsed.content, parsed.textContent, baseUrl, opts) : null;
    const primary = staged && { ...staged, text: textFromHtml(staged.content).trim() };
    const verdict = primary && looksLikeJunkBody(primary.text, primary.content);
    const captionOnly = !!primary && !!verdict?.junk && verdict.reason?.startsWith('structure-thin')
      && !looksLikeJunkBody(primary.text, primary.content, { ignoreStructureThin: true }).junk;
    if (primary && verdict && /<img\b/i.test(primary.content)
      && (!verdict.junk || captionOnly)) return primary;
    const usable = primary && verdict && !verdict.junk ? primary : null;
    if (usable && usable.text.length >= NEAR_EMPTY_BODY_CHARS) return usable;
    return finalizeJsonLdBody(info.structuredBody, baseUrl, opts) ?? usable;
  }
  let parsed = extractArticle(html, baseUrl, opts.log);
  if (!parsed) parsed = extractArticle(stripStylesheets(html), baseUrl, opts.log);
  const primary = parsed ? finalizeClean(parsed.content, parsed.textContent, baseUrl, opts) : null;
  const primaryText = primary?.text.trim() ?? '';
  const primaryJunk = primary ? looksLikeJunkBody(primaryText, primary.content).junk : true;
  const primaryNearEmpty = primaryText.length < NEAR_EMPTY_BODY_CHARS;
  if (primary && !primaryJunk && !primaryNearEmpty) return primary;

  const fromArticle = extractFromArticleElement(html, baseUrl, opts, primary, primaryJunk);
  if (fromArticle) return fromArticle;
  const fromJsonLd = extractFromJsonLdArticleBody(rawHtml, baseUrl, opts, primary, primaryJunk);
  if (fromJsonLd.rejected) return null;
  if (fromJsonLd.result) return fromJsonLd.result;
  return primary;
}

/**
 * Second chance 1: re-run Readability scoped to the raw page's largest
 * `<article>` element. Accepted only when the recovered body classifies as
 * real article text; when the primary was merely near-empty (not junk — e.g. a
 * legitimate short flash brief), the recovery must also be meaningfully fuller
 * than the primary so a good short extraction is never downgraded.
 */
function extractFromArticleElement(
  html: string,
  baseUrl: string,
  opts: CleanOpts,
  primary: CleanResult | null,
  primaryJunk: boolean,
): CleanResult | null {
  if (primary && !primaryJunk && /<img\b/i.test(primary.content)) return null;
  let bestHtml: string | null = null;
  let bestLen = 0;
  try {
    const $ = load(html);
    $('article').each((_i, el) => {
      const t = $(el).text().replace(/\s+/g, ' ').trim();
      if (t.length > bestLen) {
        bestLen = t.length;
        bestHtml = $.html(el);
      }
    });
  } catch {
    return null;
  }
  if (!bestHtml || bestLen < MIN_ARTICLE_ELEMENT_CHARS) return null;
  const scoped = `<!doctype html><html><head></head><body>${bestHtml}</body></html>`;
  let parsed = extractArticle(scoped, baseUrl, opts.log);
  let cand = parsed ? finalizeClean(parsed.content, parsed.textContent, baseUrl, opts) : null;
  if (!cand) {
    // Readability can refuse very short scoped documents; the element itself
    // is already the article content, so clean it without re-scoring.
    const frag = load(bestHtml);
    frag('script,style').remove();
    cand = finalizeClean(frag.html() ?? bestHtml, '', baseUrl, opts);
  }
  if (!cand) return null;
  cand = { ...cand, text: textFromHtml(cand.content).trim() };
  if (looksLikeJunkBody(cand.text, cand.content).junk) return null;
  if (primary && !primaryJunk && cand.text.trim().length <= primary.text.trim().length) return null;
  return cand;
}

/**
 * Second chance 2: a substantial `articleBody` on an article-typed JSON-LD
 * node (Moneycontrol pattern: DOM article region is a JS-injected stub, the
 * full body lives only in JSON-LD). The raw string is sanitized into plain
 * paragraphs (see `articleBodyToHtml`); the result must not classify junk.
 * Never fires when the primary is merely near-empty AND carries images — that
 * shape is a legitimate picture item, and replacing it would drop the image.
 */
function extractFromJsonLdArticleBody(
  rawHtml: string,
  baseUrl: string,
  opts: CleanOpts,
  primary: CleanResult | null,
  primaryJunk: boolean,
): { result: CleanResult | null; rejected: boolean } {
  if (primary && !primaryJunk && /<img\b/i.test(primary.content)) {
    return { result: null, rejected: false };
  }
  let $: ReturnType<typeof load>;
  try {
    $ = load(rawHtml);
  } catch {
    return { result: null, rejected: false };
  }
  const node = collectJsonLdNodes($).find(isArticleNode);
  if (!node) return { result: null, rejected: false };
  const body = node['articleBody'];
  if (typeof body !== 'string') return { result: null, rejected: false };
  const trimmed = body.trim();
  if (trimmed.length < MIN_ARTICLE_BODY_CHARS) return { result: null, rejected: false };
  const siblingTitles = new Set((opts.expectedStory?.siblings ?? []).map(storyTitleKey).filter(Boolean));
  if (siblingTitles.size) {
    const identity = resolvePageStoryIdentity($, baseUrl, opts.expectedStory, collectArticleHeadlines($));
    const urls = storyNodeUrls(node);
    const bound = urls.length === 0 || nodeBoundToStory(node, identity.effectiveUrl, baseUrl);
    if (!bound || siblingTitles.has(storyNodeHeadline(node))) {
      return { result: null, rejected: true };
    }
  }
  return { result: finalizeJsonLdBody(trimmed, baseUrl, opts), rejected: false };
}

function finalizeJsonLdBody(body: string | null, baseUrl: string, opts: CleanOpts): CleanResult | null {
  if (!body) return null;
  const built = articleBodyToHtml(body);
  const staged = finalizeClean(built.content, '', baseUrl, opts);
  if (!staged) return null;
  // Text must be derived from the FINAL content (after the boilerplate/ad
  // strippers may have removed blocks), so text and content never diverge.
  const cand: CleanResult = { ...staged, text: textFromHtml(staged.content).trim() };
  if (looksLikeJunkBody(cand.text, cand.content).junk) return null;
  return cand;
}

/**
 * Parse a JSON-LD block, tolerating RAW CONTROL CHARACTERS inside string
 * literals (Moneycontrol embeds literal newlines inside `articleBody`, which
 * makes strict JSON.parse throw "Bad control character … in a string"). On
 * strict-parse failure, retry ONCE after escaping control characters inside
 * string literals (string-boundary aware, single bounded pass). Any other
 * malformation keeps the legacy outcome: the block is discarded.
 */
export function parseJsonLdLenient(txt: string): unknown | undefined {
  try {
    return JSON.parse(txt);
  } catch {
    /* fall through to the bounded repair pass */
  }
  if (!txt || txt.length > MAX_JSON_LD_REPAIR_CHARS) return undefined;
  try {
    return JSON.parse(repairJsonLdControlChars(txt));
  } catch {
    return undefined;
  }
}

/**
 * Escape raw control characters inside JSON string literals (string-boundary
 * aware: `"` / `\\` toggling and escapes are honored, so escaped quotes and
 * already-escaped sequences are never corrupted). `\n`/`\r`/`\t`/`\b`/`\f`
 * use their short escapes; other C0 controls get `\uXXXX`.
 */
function repairJsonLdControlChars(s: string): string {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inString) {
      if (escaped) {
        out += c;
        escaped = false;
        continue;
      }
      if (c === '\\') {
        out += c;
        escaped = true;
        continue;
      }
      if (c === '"') {
        inString = false;
        out += c;
        continue;
      }
      const code = c.charCodeAt(0);
      if (code < 0x20) {
        out += code === 0x0a ? '\\n' : code === 0x0d ? '\\r' : code === 0x09 ? '\\t' : code === 0x08 ? '\\b' : code === 0x0c ? '\\f' : `\\u${code.toString(16).padStart(4, '0')}`;
        continue;
      }
      out += c;
      continue;
    }
    if (c === '"') inString = true;
    out += c;
  }
  return out;
}

const ARTICLE_TYPES = new Set(['NewsArticle', 'Article', 'BlogPosting']);

function isArticleNode(n: Record<string, unknown>): boolean {
  const t = n['@type'];
  const types = Array.isArray(t) ? (t as unknown[]) : [t];
  return types.some((x) => ARTICLE_TYPES.has(String(x)));
}

function normalizedWithoutTrailingSlash(u: string): string {
  const parsed = new URL(u);
  parsed.pathname = parsed.pathname.replace(/\/+$/, '') || '/';
  return parsed.toString();
}

function jsonLdDeclaresOtherStory(
  node: Record<string, unknown>,
  pageUrls: string[],
  includeMainEntityOfPage = false,
): boolean {
  const rawUrls: string[] = [];
  const rawUrl = node['url'];
  if (typeof rawUrl === 'string' && rawUrl.trim() !== '') rawUrls.push(rawUrl.trim());
  if (includeMainEntityOfPage) {
    const mainEntity = node['mainEntityOfPage'];
    if (typeof mainEntity === 'string' && mainEntity.trim() !== '') {
      rawUrls.push(mainEntity.trim());
    } else if (mainEntity && typeof mainEntity === 'object') {
      const id = (mainEntity as Record<string, unknown>)['@id'];
      if (typeof id === 'string' && id.trim() !== '') rawUrls.push(id.trim());
    }
  }
  if (rawUrls.length === 0) return false;
  try {
    return rawUrls.some((raw) => {
      const declared = normalizeUrl(resolveHref(raw, pageUrls[0]));
      for (const pageUrl of pageUrls) {
        if (declared === pageUrl) return false;
        if (normalizedWithoutTrailingSlash(declared) === normalizedWithoutTrailingSlash(pageUrl)) {
          return false;
        }
      }
      return true;
    });
  } catch {
    return false;
  }
}

/**
 * True when the first article-typed JSON-LD node declares a different story
 * via `url` or `mainEntityOfPage`; unused and site-level nodes are ignored.
 */
export function hasConflictingJsonLdStory(rawHtml: string, identityUrls: string[]): boolean {
  let $: ReturnType<typeof load>;
  try {
    $ = load(rawHtml);
  } catch {
    return false;
  }
  const pageUrls = identityUrls.map((u) => normalizeUrl(u));
  if (pageUrls.length === 0) return false;
  const selected = collectJsonLdNodes($).find(isArticleNode);
  return selected ? jsonLdDeclaresOtherStory(selected, pageUrls, true) : false;
}

/**
 * Parse every `<script type="application/ld+json">` block (leniently — see
 * `parseJsonLdLenient`) and return the unwrapped typed nodes in document
 * order. Shared by metadata extraction and the `articleBody` body fallback.
 */
function collectJsonLdNodes($: ReturnType<typeof load>): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  $('script[type="application/ld+json"]').each((_i, el) => {
    const txt = $(el).text().trim();
    if (!txt) return;
    const parsed = parseJsonLdLenient(txt);
    if (!parsed || typeof parsed !== 'object') return;
    let node = unwrapJsonLd(parsed);
    while (Array.isArray(node) && node.length) node = unwrapJsonLd(node);
    if (node && typeof node === 'object') out.push(node as Record<string, unknown>);
  });
  return out;
}

/**
 * First substantial `articleBody` on an article-typed JSON-LD node, or null.
 * "Substantial" = at least MIN_ARTICLE_BODY_CHARS — a flash-brief-length stub
 * never replaces a cleaned body.
 */
function escapeHtmlText(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Sanitize a JSON-LD `articleBody` string into plain paragraph HTML. The body
 * is treated as UNTRUSTED text: script/style subtrees are dropped, remaining
 * markup is stripped via text extraction, entities are decoded once, and the
 * result is re-escaped into `<p>` elements — no tags, attributes, or URLs from
 * the source survive, so nothing hostile can ride into the stored article.
 * Paragraph breaks come from blank lines (single newlines only when the body
 * has no blank-line structure at all).
 */
function articleBodyToHtml(body: string): CleanResult {
  const $ = load(`<div id="__rssify_ab">${body}</div>`);
  $('script,style').remove();
  const text = $('#__rssify_ab').text() ?? '';
  let paras = text
    .split(/\n\s*\n/)
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  if (paras.length <= 1) {
    paras = text
      .split(/\n/)
      .map((s) => s.replace(/\s+/g, ' ').trim())
      .filter(Boolean);
  }
  const content = paras.map((p) => `<p>${escapeHtmlText(p)}</p>`).join('');
  return { content, text: paras.join(' ') };
}

/**
 * One JSDOM + Readability attempt; null when construction or parsing fails.
 * CSS parse warnings are attributed to `baseUrl` via `openAttributedDom`, and
 * the window is closed eagerly — jsdom 29 retains per-window memory even
 * after the reference drops, and `close()` is the documented release hook.
 */
function extractArticle(
  html: string,
  baseUrl: string,
  sink?: JsdomWarningSink,
): { content: string; textContent: string | null | undefined } | null {
  let dom: JSDOM | null = null;
  try {
    dom = openAttributedDom(html, baseUrl, sink);
    const article = new Readability(dom.window.document).parse();
    if (!article || !article.content) return null;
    return { content: article.content, textContent: article.textContent };
  } catch {
    return null;
  } finally {
    dom?.window.close();
  }
}

/**
 * Neutralize inline `visibility:hidden` declarations before readability runs.
 * Some publishers (e.g. The Paypers, a Nuxt SSR site) render the article body
 * inside a container carrying inline `style="visibility:hidden;…"` and reveal
 * it client-side. Readability's `_isProbablyVisible` drops such nodes BEFORE
 * scoring, so the highest-scoring surviving candidate becomes site
 * boilerplate (e.g. the footer tagline) — which then passes every quality
 * gate because the boilerplate alone exceeds MIN_QUALITY_BODY. The hidden
 * content is genuinely present in the served HTML; hiding it is a UI reveal
 * device, not a signal that the text is boilerplate (a bot-gated page would
 * have no body at all). Only inline styles are touched: Readability checks
 * `node.style` (inline), never stylesheets, and stylesheet-hidden content is
 * more often genuinely hidden template junk. Removal is declaration-boundary
 * exact, so sibling `*-visibility` properties
 * (`content-visibility`, `backface-visibility`) are never corrupted. Runs as
 * a first-class pre-pass (not a retry) because the boilerplate
 * mis-extraction still SUCCEEDS, so a retry-on-null would never fire.
 */
export function revealInlineHiddenContent(html: string): string {
  const isDocument = /<!doctype\s+html|<\s*html[\s>]/i.test(html);
  const $ = isDocument ? load(html) : load(`<div id="__rssify_reveal">${html}</div>`);
  const visibilityHidden = /^visibility\s*:\s*hidden(?:\s*!important)?$/i;
  $('[style]').each((_i, el: any) => {
    const style = String($(el).attr('style') ?? '');
    const decls = style.split(';').map((d) => d.trim());
    const kept = decls.filter((d) => !visibilityHidden.test(d));
    if (kept.length !== decls.length) $(el).attr('style', kept.join(';'));
  });
  if (isDocument) return $.html() ?? html;
  const out = $('#__rssify_reveal').html();
  return typeof out === 'string' ? out : html;
}

/** Remove <style> blocks + stylesheet <link>s (jsdom CSS crash workaround). */
function stripStylesheets(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<link\b[^>]*rel=["']stylesheet["'][^>]*>/gi, '');
}

/** Resolve relative src/href against a base URL (absolute URLs pass through). */
export function absolutize(html: string, baseUrl: string): string {
  const $ = load(html);
  const base = new URL(baseUrl);
  const abs = (value: string): string | null => {
    if (/^(data:|#|mailto:|javascript:|tel:)/i.test(value)) return null;
    try {
      return new URL(value, base).href;
    } catch {
      return null;
    }
  };
  $('[src]').each((_i, el) => {
    const v = $(el).attr('src');
    if (v) {
      const a = abs(v);
      if (a) $(el).attr('src', a);
    }
  });
  $('[href]').each((_i, el) => {
    const v = $(el).attr('href');
    if (v) {
      const a = abs(v);
      if (a) $(el).attr('href', a);
    }
  });
  // Also handle srcset (simplify to first candidate + src fallback).
  $('[srcset]').each((_i, el) => {
    const v = $(el).attr('srcset');
    if (!v) return;
    const parts = v.split(',');
    if (parts.length) {
      const first = parts[0].trim().split(/\s+/)[0];
      const a = abs(first);
      if (a) {
        $(el).removeAttr('srcset');
        $(el).attr('src', a);
      }
    }
  });
  return $.html();
}

/** Extract plain text from HTML (for <description>). */
export function textFromHtml(html: string): string {
  const $ = load(html);
  // Some sites (ASP.NET-era pages, e.g. Finextra) wrap the ENTIRE document
  // in a single <form>; stripping forms/buttons/nav then destroys the whole
  // body. Measure first, and only keep the stripped result if it didn't nuke
  // most of the page — otherwise fall back to the raw body text.
  const before = $('body').text().replace(/\s+/g, ' ').trim();
  $('script,style,noscript,svg,form,button,nav,footer,aside,header').remove();
  const after = $('body').text().replace(/\s+/g, ' ').trim();
  if (after.length >= Math.max(1, Math.floor(before.length / 4))) return after;
  return before || $('*').first().text().replace(/\s+/g, ' ').trim();
}

export function extractDocumentIdentityUrls(
  rawHtml: string,
  url: string,
): { canonical?: string; ogUrl?: string } {
  let $: ReturnType<typeof load>;
  try {
    $ = load(rawHtml);
  } catch {
    return {};
  }
  const resolveMetaUrl = (value: string): string | undefined => {
    try {
      return normalizeUrl(resolveHref(value, url));
    } catch {
      return undefined;
    }
  };
  const out: { canonical?: string; ogUrl?: string } = {};
  const canonical = $('link[rel="canonical"]').first().attr('href');
  if (canonical) out.canonical = resolveMetaUrl(canonical);
  const ogUrl = $('meta[property="og:url"]').first().attr('content');
  if (ogUrl) out.ogUrl = resolveMetaUrl(ogUrl);
  return out;
}

/**
 * Extract structured metadata from raw HTML (camofox path): JSON-LD →
 * Open Graph/Twitter meta → <time>/microdata, plus canonical URL.
 * Fields the module set explicitly win over this (handled by the caller).
 */
export function extractMetadata(
  rawHtml: string,
  url: string,
  opts: { expectedStory?: ExpectedStory } = {},
): ParsedMetadata {
  const out: ParsedMetadata = {};
  let $: ReturnType<typeof load>;
  try {
    $ = load(rawHtml);
  } catch {
    return out;
  }
  let decision = resolveStoryDecision($, url, opts.expectedStory);
  if (decision.kind === 'conflict' && opts.expectedStory === undefined) {
    decision = { kind: 'none' };
  }
  if (decision.kind === 'conflict') return out;
  const lead = decision.kind === 'resolved' ? decision.info : null;
  if (lead) removeSiblingStories($, lead);

  // Canonical metadata is commonly relative. Resolve it against the fetched
  // page before normalization, and ignore malformed values without losing the
  // rest of the metadata extraction.
  const resolveMetaUrl = (value: string): string | undefined => {
    try {
      return normalizeUrl(resolveHref(value, url));
    } catch {
      return undefined;
    }
  };
  const og = (prop: string) => $(`meta[property="${prop}"], meta[name="${prop}"]`).first().attr('content');
  const twitter = (name: string) => $(`meta[name="${name}"]`).first().attr('content');
  const knownSiblingTitles = new Set([
    ...(opts.expectedStory?.siblings ?? []),
    ...(lead?.siblings ?? []),
  ].map(storyTitleKey).filter(Boolean));
  const ogTitleText = effectiveOgTitle($);
  const ogTitle = storyTitleKey(ogTitleText);
  const twitterTitle = storyTitleKey(twitter('twitter:title'));
  const ogGroupSibling = lead
    ? lead.ogBelongsToSibling
    : (!!ogTitle && knownSiblingTitles.has(ogTitle));
  const twitterGroupSibling = lead
    ? lead.twitterBelongsToSibling
    : (!!twitterTitle && knownSiblingTitles.has(twitterTitle));
  const ogUrlRaw = $('meta[property="og:url"]').first().attr('content');
  const ogUrlKey = sameOriginStoryUrl(ogUrlRaw, url);
  const ogAttributable = !ogGroupSibling && (!lead || (
    (ogTitle ? ogTitle === lead.headline : !!ogUrlKey && ogUrlKey === lead.effectiveUrl)
    && (!ogUrlRaw || ogUrlKey === lead.effectiveUrl)
  ));
  const twitterAttributable = !twitterGroupSibling && (!lead || !twitterTitle || twitterTitle === lead.headline);
  const siblingUrl = lead?.siblingUrl ?? (ogGroupSibling ? ogUrlKey : undefined);

  const canonical = $('link[rel="canonical"]').first().attr('href');
  if (canonical) {
    const canonicalKey = sameOriginStoryUrl(canonical, url);
    if ((!siblingUrl || canonicalKey !== siblingUrl)
      && (!lead || canonicalKey === lead.effectiveUrl)) out.canonical = resolveMetaUrl(canonical);
  }

  // og:url — the page's own canonical identity; used as fallback when the
  // <link rel=canonical> points at a different domain (cross-published content).
  if (ogUrlRaw && ogAttributable) {
    if ((!siblingUrl || ogUrlKey !== siblingUrl)
      && (!lead || ogUrlKey === lead.effectiveUrl)) out.ogUrl = resolveMetaUrl(ogUrlRaw);
  }

  // JSON-LD (Article / NewsArticle / BlogPosting). Collect every block, then
  // prefer an article-typed node over the first block: sites (e.g. The
  // Paypers) emit a BreadcrumbList block before the NewsArticle, and the
  // breadcrumb's shape would otherwise shadow the real date. Parsing is
  // lenient (see parseJsonLdLenient): raw control characters inside string
  // literals — e.g. Moneycontrol's multi-line `articleBody` — no longer
  // discard the whole block (which also cost the page its date and author).
  const expectedSiblings = new Set((opts.expectedStory?.siblings ?? []).map(storyTitleKey).filter(Boolean));
  const metadataIdentity = expectedSiblings.size
    ? resolvePageStoryIdentity($, url, opts.expectedStory, collectArticleHeadlines($))
    : null;
  const isDateLike = (value: string): boolean => {
    const trimmed = value.trim();
    if (trimmed === '' || /^[+-]?\d+(?:\.\d+)?$/.test(trimmed)) return false;
    return !Number.isNaN(Date.parse(trimmed));
  };
  const jsld = selectMetadataJsonLdNode($, url, lead, expectedSiblings, metadataIdentity?.effectiveUrl);
  let pageIdentityUrls: string[] = [];
  try {
    const page = new URL(url);
    const canonicalHost = (u: URL): string => u.host.replace(/^www\./i, '');
    const sameOrigin = (candidate: string | undefined): boolean => {
      if (!candidate) return false;
      try {
        const c = new URL(candidate);
        return c.protocol === page.protocol && c.port === page.port && canonicalHost(c) === canonicalHost(page);
      } catch {
        return false;
      }
    };
    const effectiveCanonical = sameOrigin(out.canonical)
      ? out.canonical
      : sameOrigin(out.ogUrl)
        ? out.ogUrl
        : undefined;
    pageIdentityUrls = [normalizeUrl(url)];
    if (effectiveCanonical) pageIdentityUrls.push(normalizeUrl(effectiveCanonical));
  } catch {
    pageIdentityUrls = [];
  }
  const jsldUnrelated =
    jsld && isArticleNode(jsld) ? jsonLdDeclaresOtherStory(jsld, pageIdentityUrls) : false;
  const explicitCandidates: string[] = [];
  if (jsld) {
    const title = first(jsld['headline'], jsld['name'], jsld['title']);
    if (title) out.title = String(title);
    if (
      !jsldUnrelated &&
      isArticleNode(jsld) &&
      typeof jsld['datePublished'] === 'string' &&
      isDateLike(jsld['datePublished'])
    ) {
      explicitCandidates.push(jsld['datePublished']);
    }
    const date = jsldUnrelated ? undefined : first(jsld['datePublished'], jsld['dateModified']);
    if (date) out.publishedAt = String(date);
    const author = authorFromJsonLd(jsld['author']);
    if (author) out.author = author;
    const image = imageFromJsonLd(jsld['image']);
    if (image) out.image = image;
  }

  if (!out.title && ogAttributable) out.title = ogTitleText ?? undefined;
  if (!out.title && twitterAttributable) out.title = twitter('twitter:title') ?? undefined;
  if (lead) out.title = lead.headlineText;
  if (ogAttributable) {
    for (const prop of ['article:published_time', 'og:article:published_time']) {
      for (const el of $(`head meta[property="${prop}"], head meta[name="${prop}"]`).toArray()) {
        const content = $(el).attr('content');
        if (typeof content === 'string' && isDateLike(content)) explicitCandidates.push(content);
      }
    }
    if (!out.publishedAt)
      out.publishedAt =
        og('article:published_time') ??
        // Moneycontrol (and other sites) emit the OG article namespace WITH the
        // `og:` prefix — `property="og:article:published_time"`.
        og('og:article:published_time') ??
        undefined;
    if (!out.author) out.author = og('article:author') ?? undefined;
    if (!out.image) out.image = og('og:image:secure_url') ?? og('og:image') ?? undefined;
  }
  if (twitterAttributable) {
    if (!out.author) out.author = twitter('twitter:creator') ?? undefined;
    if (!out.image) out.image = twitter('twitter:image') ?? undefined;
  }

  const scopeRoot: any = lead ? (lead.lead ? $(lead.lead) : $.root().find('__structured_only_scope__')) : $.root();

  // <time datetime> fallback for publishedAt
  if (!out.publishedAt) {
    const t = scopeRoot.find('time[datetime]').first().attr('datetime');
    if (t) out.publishedAt = t;
  }

  // Visible-text fallback: some sites (IR portals, press rooms) expose the
  // publish date only as plain text near the byline, e.g. "July 28, 2026".
  // Last resort — first full-date match in document order (bylines come
  // before footers/sidebars), US or EU ordering.
  if (!out.publishedAt) {
    const bodyText = (lead ? scopeRoot.text() : $('body').text()).replace(/\s+/g, ' ');
    const m =
      bodyText.match(
        /\b(January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2},\s+\d{4}\b/,
      ) ??
      bodyText.match(
        /\b\d{1,2}\s+(January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{4}\b/,
      );
    if (m) out.publishedAt = m[0];
  }
  if (explicitCandidates.length > 0) out.explicitPublishedAtCandidates = explicitCandidates;
  return out;
}

function first(...vals: unknown[]): unknown {
  for (const v of vals) {
    if (v !== undefined && v !== null && v !== '') return v;
  }
  return undefined;
}

/**
 * Drill into a JSON-LD document to find the typed article node:
 *  - top-level array of nodes, or
 *  - a `@graph` container (single or array) of nodes.
 * Prefers NewsArticle/Article/BlogPosting over the first node.
 */
function unwrapJsonLd(n: unknown): unknown {
  if (Array.isArray(n)) {
    const types = ['NewsArticle', 'Article', 'BlogPosting'];
    for (const t of types) {
      const found = n.find(
        (x) => x && typeof x === 'object' && (x as { '@type'?: unknown })['@type'] === t,
      );
      if (found) return found;
    }
    return n[0];
  }
  if (n && typeof n === 'object') {
    const graph = (n as { '@graph'?: unknown })['@graph'];
    if (Array.isArray(graph)) return unwrapJsonLd(graph);
  }
  return n;
}

function authorFromJsonLd(a: unknown): string | undefined {
  if (!a) return undefined;
  if (typeof a === 'string') return a;
  if (Array.isArray(a)) return authorFromJsonLd(a[0]);
  if (typeof a === 'object') {
    const o = a as Record<string, unknown>;
    const name = o['name'];
    if (typeof name === 'string') return name;
    const nested = o['author'];
    if (nested) return authorFromJsonLd(nested);
  }
  return undefined;
}

function imageFromJsonLd(img: unknown): string | undefined {
  if (!img) return undefined;
  if (typeof img === 'string') return img;
  if (Array.isArray(img)) return imageFromJsonLd(img[0]);
  if (typeof img === 'object') {
    const o = img as Record<string, unknown>;
    const u = o['url'];
    if (typeof u === 'string') return u;
  }
  return undefined;
}
