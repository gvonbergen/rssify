import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import pino from 'pino';
import { cleanHtml, extractMetadata, inspectStory, type ExpectedStory } from '../src/clean.ts';
import { recentItems } from '../src/db.ts';
import { persistArticle } from '../src/scraper.ts';
import type { Article, Backends, FetchCascade } from '../src/contract.ts';
import { makeTempDir, openTempDb, removeTempDir, seedSite } from './helpers.ts';

const fixture = readFileSync(new URL('./fixtures/primary-story.html', import.meta.url), 'utf8');
const lead = 'Council approves bridge repairs', sibling = 'Orchard begins pear harvest';
const base = 'https://www.example.test', bridge = base+'/news/bridge';
const orchard = fixture.match(/<article class="article-content">\s*<h2>[\s\S]*?<\/article>/)![0];
const head = fixture.match(/<head>[\s\S]*?<\/head>/)![0];
const page = (html: string, metadata = head) => `<!doctype html><html>${metadata}<body>${html}</body></html>`;
const body = 'Engineers assessed the eastern supports during the winter inspection. The city will close one lane at a time to keep traffic moving throughout the repair work. '.repeat(4);
const main = (html: string) => `<main>${html}</main>`;
const complete = fixture.replace('Details to follow.',body);
const kept = new Set(['valid AMP canonical-only alias', 'wrapped complete lead', 'informational section',
  'nested external sibling headline, complete lead', 'conflicting untitled OG group']);
const sample = (name: string, html: string, url = bridge, expectedStory: ExpectedStory = {title: lead}) => {
  test(name, () => {
    const result = cleanHtml(html, url, {expectedStory});
    if (!kept.has(name)) return assert.equal(result, null);
    assert.match(result?.text ?? '', /Engineers assessed/);
    assert.doesNotMatch(result?.text ?? '', /Orchard crews/);
    if (name === 'conflicting untitled OG group') {
      const meta = extractMetadata(html, url, {expectedStory});
      assert.equal(meta.title, lead);
      assert.equal(meta.canonical, bridge);
      assert.equal(meta.ogUrl, undefined);
      assert.equal(meta.publishedAt, undefined);
      assert.equal(meta.explicitPublishedAtCandidates, undefined);
      assert.equal(meta.author, undefined);
      assert.equal(meta.image, undefined);
    }
  });
};
for (const [name,stub] of [['byline','<p>By noon, repairs had stopped.</p>'],['update class','<p class="story-update">Repairs had stopped.</p>'],['wrapped stub',`<div><p>Details to follow.</p>${orchard}</div>`]]) sample(name,page(main(`<h1>${lead}</h1>${stub}${stub.includes(orchard)?'':orchard}`)));
const evidence=inspectStory(fixture.replace(`<h2>${sibling}</h2>`,`<h1>${sibling}</h1><h2>Background</h2>`),bridge);
test('retry retains the competing headline even before a Background subheading', () => {
  assert.equal(evidence?.title, lead);
  assert.ok(evidence?.siblings.includes(sibling.toLowerCase()));
});
sample('retry Orchard H1',page(orchard.replaceAll('h2','h1')),bridge,evidence??{});
sample('retry Orchard H1 with related Bridge H2',page(orchard.replaceAll('h2','h1').replace('</article>',`<aside><h2>${lead}</h2></aside></article>`)),bridge,{title:lead,siblings:[sibling]});
sample('valid AMP canonical-only alias',page(`<article><h1>${lead}</h1><p>${body}</p></article>`),base+'/amp/bridge',{title:'Bridge vote'});
const q=`<head><title>${sibling}</title><link rel="canonical" href="/article?id=pear"><script type="application/ld+json">{"@type":"NewsArticle","headline":"${sibling}","url":"/article?id=pear"}</script></head>`;
sample('query slash distinction',page(orchard.replaceAll('h2','h1'),q),base+'/article?id=pear/');
sample('document-title reversal',fixture.replace(head,`<head><title>${sibling}</title></head>`));
sample('wrapped complete lead',page(main(`<h1>${lead}</h1><div><article><p>${body}</p></article></div>`)+orchard));
sample('informational section',page(main(`<header><h1>${lead}</h1></header><article><h2>Work starts this spring</h2><p>${body}</p></article><section><h2>About this site</h2><p>Our editorial policy.</p></section>`)));
const nestedExternal = (stub: string) => page(`<article><h1>${lead}</h1><p>${stub}</p><div><h2>${sibling}</h2>${orchard.replace(`<h2>${sibling}</h2>`,'')}</div></article>`);
sample('nested external sibling headline, incomplete lead',nestedExternal('Details to follow.'));
sample('nested external sibling headline, complete lead',nestedExternal(body));
const ambiguous = fixture.replace('</head>',`<script type="application/ld+json">{"@type":"NewsArticle","headline":"${sibling}","url":"/news/bridge"}</script></head>`);
const ambiguousEvidence = inspectStory(ambiguous,bridge,{title:lead});
test('ambiguous retry still records the competing headline', () => {
  assert.ok(ambiguousEvidence?.siblings.includes(sibling.toLowerCase()));
});
sample('ambiguous retry Orchard only',page(orchard.replaceAll('h2','h1')),bridge,{title:lead,siblings:ambiguousEvidence?.siblings});
const conflictingOg = complete.replace(/<meta property="og:title"[^>]*>/, '<meta property="og:url" content="/news/orchard"><meta property="article:published_time" content="2024-05-03T00:00:00Z"><meta property="article:author" content="Orchard Author"><meta property="og:image" content="/orchard.jpg">');
sample('conflicting untitled OG group',conflictingOg);
const listing = page('<main><article><h1>Metro News</h1><p>First card</p></article><article><h2>Second card</h2><p>Second card body</p></article></main>','<head><title>Metro News</title><meta property="og:title" content="Metro News — Regional Edition"></head>');
test('registration listing preserves metadata', () => {
  assert.equal(extractMetadata(listing, base + '/').title, 'Metro News');
});

const logger = pino({ enabled: false });
const unexpectedFetch = async () => { throw new Error('unexpected backend request'); };
const backends = {
  plain: { fetch: unexpectedFetch },
  camofox: { fetch: unexpectedFetch },
  firecrawl: { scrape: unexpectedFetch },
} as unknown as Backends;
const dated = complete.replace(`<h1>${lead}</h1>`, `<h1>${lead}</h1><time datetime="2024-05-02">May 2, 2024</time>`)
  .replace(`content="${lead}"`, `content="${sibling}"><meta property="article:published_time" content="2024-05-03T00:00:00Z"`);

for (const scenario of ['stale title', 'winning date', 'ambiguous retry'] as const) {
  test(`persistArticle replay: ${scenario}`, async () => {
    const dir = await makeTempDir();
    const { db, config } = openTempDb(dir);
    try {
      seedSite(db);
      const stale = scenario === 'stale title';
      const input: Article = {
        url: bridge,
        title: stale ? sibling : '',
        html: stale ? complete.replace(`<h2>${sibling}</h2>`, `<h2>${sibling}</h2><h3>Harvest schedule</h3>`)
          : scenario === 'ambiguous retry' ? ambiguous : fixture,
      };
      const cascade: FetchCascade | undefined = stale ? undefined : {
        engines: ['plain', 'camofox'],
        startIndex: 0,
        refetch: async () => ({
          url: bridge,
          title: '',
          html: scenario === 'ambiguous retry' ? page(orchard.replaceAll('h2', 'h1')) : dated,
          publishedAt: '2024-05-03T00:00:00Z',
          publishedAtDerived: true,
        }),
      };
      const result = persistArticle(db, config, 'example', 'news', {
        url: bridge,
        hintTitle: stale ? sibling : scenario === 'ambiguous retry' ? lead : undefined,
      }, input, backends, logger, cascade, 0);
      if (scenario === 'ambiguous retry') {
        await assert.rejects(result, /could not extract article content/);
        assert.equal(recentItems(db, 'example', null, 10).length, 0);
      } else {
        assert.equal((await result).inserted, 1);
        const [row] = recentItems(db, 'example', null, 10);
        assert.equal(row?.title, lead);
        if (scenario === 'winning date') assert.equal(row?.published_at, Date.parse('2024-05-02'));
      }
    } finally {
      db.close();
      await removeTempDir(dir);
    }
  });
}

test('related subheading cannot nominate the wrong owner over a competing story', () => {
  const orchardStory = `<article class="article-content"><h1>${sibling}</h1><h2>${lead}</h2><p>Orchard crews began the harvest.</p></article>`;
  const third = `<article><h1>Market opens at noon</h1><p>Stalls open beside the square.</p></article>`;
  const orchardHead = `<head><title>${sibling}</title></head>`;
  assert.equal(cleanHtml(page(`${orchardStory}${third}`, orchardHead), bridge, { expectedStory: { title: lead } }), null);
  assert.equal(cleanHtml(page(orchardStory, orchardHead), bridge, { expectedStory: { title: lead } }), null);
  const meta = extractMetadata(page(`${orchardStory}${third}`, orchardHead), bridge, { expectedStory: { title: lead } });
  assert.equal(meta.title, undefined);
  const retainedMetaHead = head.replace(`<title>${lead}</title>`, `<title>${sibling}</title>`);
  assert.equal(cleanHtml(page(`${orchardStory}${third}`, retainedMetaHead), bridge, { expectedStory: { title: lead } }), null);
});

test('external heading binding stops at lead-stub prose and competing headings', () => {
  const orchardBody = `<p>${'Orchard crews picked pears across the western slope. '.repeat(4)}</p>`;
  const wrapped = page(main(`<h1>${lead}</h1><p>Details to follow.</p><div><h2>${sibling}</h2><article>${orchardBody}</article></div>`));
  assert.equal(cleanHtml(wrapped, bridge, { expectedStory: { title: lead } }), null);
  const headerStub = page(main(`<header><h1>${lead}</h1><p>Details to follow.</p></header><div><h2>${sibling}</h2><article>${orchardBody}</article></div><section><h2>About this site</h2><p>Our editorial policy.</p></section>`));
  assert.equal(cleanHtml(headerStub, bridge, { expectedStory: { title: lead } }), null);
});

test('nested heading ownership survives wrapper headers and keeps outer lead prose', () => {
  const orchardBody = `<p>${'Orchard crews picked pears across the western slope. '.repeat(4)}</p>`;
  const wrapped = (stub: string) => page(`<article><h1>${lead}</h1><p>${stub}</p><div><header><h2>${sibling}</h2></header><article>${orchardBody}</article></div></article>`);
  assert.equal(cleanHtml(wrapped('Details to follow.'), bridge, { expectedStory: { title: lead } }), null);
  const kept = cleanHtml(wrapped(body), bridge, { expectedStory: { title: lead } });
  assert.match(kept?.text ?? '', /Engineers assessed/);
  assert.doesNotMatch(kept?.text ?? '', /Orchard crews/);
  const inverse = page(`<article><h1>${lead}</h1><article><p>Short embed caption.</p></article><p>${body}</p></article><article><h2>${sibling}</h2>${orchardBody}</article>`);
  const keptOuter = cleanHtml(inverse, bridge, { expectedStory: { title: lead } });
  assert.match(keptOuter?.text ?? '', /Engineers assessed/);
  assert.doesNotMatch(keptOuter?.text ?? '', /Orchard crews/);
});

test('hintless ambiguous conflict exports retry evidence that rejects an Orchard-only retry', async () => {
  const evidence = inspectStory(ambiguous, bridge);
  assert.ok(evidence?.siblings.includes(sibling.toLowerCase()));
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir);
  try {
    seedSite(db);
    const cascade: FetchCascade = {
      engines: ['plain', 'camofox'],
      startIndex: 0,
      refetch: async () => ({ url: bridge, title: '', html: page(orchard.replaceAll('h2', 'h1')) }),
    };
    await assert.rejects(
      persistArticle(db, config, 'example', 'news', { url: bridge }, { url: bridge, title: '', html: ambiguous }, backends, logger, cascade, 0),
      /could not extract article content/,
    );
    assert.equal(recentItems(db, 'example', null, 10).length, 0);
  } finally {
    db.close();
    await removeTempDir(dir);
  }
});

test('explicit byline class keeps header lead while narrative prose rejects it', () => {
  const meta = `<head><title>${lead}</title><link rel="canonical" href="/news/bridge"><meta property="og:title" content="${lead}"></head>`;
  const html = (byline: string) => page(`<main><header><h1>${lead}</h1></header>${byline}<article><h2>Work starts this spring</h2><p>${body}</p></article></main>${orchard}`, meta);
  const kept = cleanHtml(html('<p class="article-byline">By Alex Reporter</p>'), bridge, { expectedStory: { title: lead } });
  assert.match(kept?.text ?? '', /Engineers assessed/);
  assert.doesNotMatch(kept?.text ?? '', /Orchard crews/);
  assert.equal(cleanHtml(html('<p>By noon, repairs had stopped.</p>'), bridge, { expectedStory: { title: lead } }), null);
});

test('shared kicker retry is accepted when requested-JSON-LD identifies the lead without a title tag', async () => {
  const firstPage = fixture.replace(`<h2>${sibling}</h2>`, `<h1>Local news</h1><h2>${sibling}</h2>`);
  const retryPage = `<!doctype html><html><head><title>Example News</title>
    <link rel="canonical" href="/news/bridge">
    <script type="application/ld+json">{"@type":"NewsArticle","headline":"${lead}","url":"/news/bridge"}</script>
  </head><body><article><h1>Local news</h1><h2>${lead}</h2><p>${body}</p></article></body></html>`;
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir);
  try {
    seedSite(db);
    const cascade: FetchCascade = {
      engines: ['plain', 'camofox'],
      startIndex: 0,
      refetch: async () => ({ url: bridge, title: '', html: retryPage }),
    };
    const res = await persistArticle(db, config, 'example', 'news', { url: bridge }, { url: bridge, title: '', html: firstPage }, backends, logger, cascade, 0);
    assert.equal(res.inserted, 1);
    const [row] = recentItems(db, 'example', null, 10);
    assert.equal(row?.title, lead);
    assert.match(readFileSync(row!.content_path, 'utf8'), /Engineers assessed/);
  } finally {
    db.close();
    await removeTempDir(dir);
  }
});

test('basename alias does not bind a sibling story from another section', () => {
  const html = page(orchard.replaceAll('h2', 'h1'), `<head><title>${sibling}</title><link rel="canonical" href="/south/council-update"><script type="application/ld+json">{"@type":"NewsArticle","headline":"${sibling}","url":"/south/council-update"}</script></head>`);
  assert.equal(cleanHtml(html, base + '/north/council-update', { expectedStory: { title: 'North council update' } }), null);
});

test('tracking query on canonical and structured article preserves requested-story binding', () => {
  const tracked = complete
    .replace('<link rel="canonical" href="/news/bridge">', '<link rel="canonical" href="/news/bridge?utm_source=share">')
    .replace('"url":"/news/bridge"', '"url":"/news/bridge?utm_source=share"');
  const cleaned = cleanHtml(tracked, bridge, { expectedStory: { title: 'Bridge vote' } });
  assert.match(cleaned?.text ?? '', /Engineers assessed/);
  const meta = extractMetadata(tracked, bridge, { expectedStory: { title: 'Bridge vote' } });
  assert.equal(meta.canonical, bridge);
});

test('untitled OG group cannot establish the resolved lead identity or qualify its fields', () => {
  const html = complete
    .replace(/<link rel="canonical"[^>]*>/, '')
    .replace(/<script type="application\/ld\+json">[\s\S]*?<\/script>/, '')
    .replace(/<meta property="og:title"[^>]*>/, '<meta property="og:url" content="/news/orchard"><meta property="article:published_time" content="2024-05-03T00:00:00Z"><meta property="article:author" content="Orchard Author"><meta property="og:image" content="/orchard.jpg">');
  const meta = extractMetadata(html, bridge, { expectedStory: { title: lead } });
  assert.equal(meta.title, lead);
  assert.equal(meta.canonical, undefined);
  assert.equal(meta.ogUrl, undefined);
  assert.equal(meta.publishedAt, undefined);
  assert.equal(meta.explicitPublishedAtCandidates, undefined);
  assert.equal(meta.author, undefined);
  assert.equal(meta.image, undefined);
});

test('unmatched discovery paraphrase does not blacklist a complete retry lead', async () => {
  const evidence = inspectStory(ambiguous, bridge, { title: 'Council repair vote' });
  assert.ok(evidence?.siblings.includes(sibling.toLowerCase()));
  assert.ok(!evidence?.siblings.includes(lead.toLowerCase()));
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir);
  try {
    seedSite(db);
    const cascade: FetchCascade = {
      engines: ['plain', 'camofox'],
      startIndex: 0,
      refetch: async () => ({ url: bridge, title: '', html: complete }),
    };
    const res = await persistArticle(
      db, config, 'example', 'news', { url: bridge, hintTitle: 'Council repair vote' },
      { url: bridge, title: '', html: ambiguous }, backends, logger, cascade, 0,
    );
    assert.equal(res.inserted, 1);
    const [row] = recentItems(db, 'example', null, 10);
    assert.equal(row?.title, lead);
    assert.match(readFileSync(row!.content_path, 'utf8'), /Engineers assessed/);
  } finally {
    db.close();
    await removeTempDir(dir);
  }
});

test('unresolved competing claims are kept distinct and reject an unowned retry', async () => {
  const twoClaimsHead = `<head><script type="application/ld+json">{"@type":"NewsArticle","headline":"${lead}","url":"/news/bridge"}</script><script type="application/ld+json">{"@type":"NewsArticle","headline":"${sibling}","url":"/news/bridge"}</script></head>`;
  const twoClaims = page(`<article><h1>${lead}</h1><p>${body}</p></article><article><h1>${sibling}</h1><p>${'Orchard crews picked pears across the western slope. '.repeat(4)}</p></article>`, twoClaimsHead);
  const evidence = inspectStory(twoClaims, bridge);
  assert.equal(evidence?.title, undefined);
  assert.deepEqual(evidence?.siblings, []);
  assert.deepEqual(evidence?.unresolved?.sort(), [lead.toLowerCase(), sibling.toLowerCase()].sort());
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir);
  try {
    seedSite(db);
    const cascade: FetchCascade = {
      engines: ['plain', 'camofox'],
      startIndex: 0,
      refetch: async () => ({ url: bridge, title: '', html: page(`<article><h1>${lead}</h1><p>${body}</p></article>`, '<head></head>') }),
    };
    await assert.rejects(
      persistArticle(db, config, 'example', 'news', { url: bridge }, { url: bridge, title: '', html: twoClaims }, backends, logger, cascade, 0),
      /could not extract article content/,
    );
    assert.equal(recentItems(db, 'example', null, 10).length, 0);
  } finally {
    db.close();
    await removeTempDir(dir);
  }
});

test('interior amp segment and resolved Orchard branch do not bypass canonical contradiction', () => {
  const orchardStory = `<article class="article-content"><h1>${sibling}</h1><p>${'Orchard crews picked pears across the western slope. '.repeat(4)}</p></article>`;
  const third = `<article><h1>Market opens at noon</h1><p>Stalls open beside the square.</p></article>`;
  const southHead = `<head><title>${sibling}</title><link rel="canonical" href="/south/council-update"><script type="application/ld+json">{"@type":"NewsArticle","headline":"${sibling}","url":"/south/council-update"}</script></head>`;
  assert.equal(cleanHtml(page(`${orchardStory}${third}`, southHead), base + '/north/amp/council-update', { expectedStory: { title: lead } }), null);
  const orchardHead = `<head><title>${sibling}</title><link rel="canonical" href="/news/orchard"><script type="application/ld+json">{"@type":"NewsArticle","headline":"${sibling}","url":"/news/orchard"}</script></head>`;
  assert.equal(cleanHtml(page(`${orchardStory}${third}`, orchardHead), bridge, { expectedStory: { title: lead } }), null);
});

test('after-body sibling subheading cannot nominate the saved headline', () => {
  const longOrchard = `<article><h1>${sibling}</h1><p>${'Orchard crews picked pears across the western slope. '.repeat(4)}</p><h2>${lead}</h2></article>`;
  const expected = { title: lead, siblings: [sibling.toLowerCase()] };
  assert.equal(cleanHtml(page(longOrchard), bridge, { expectedStory: expected }), null);
  const third = `<article><h1>Market opens at noon</h1><p>Stalls open beside the square.</p></article>`;
  assert.equal(cleanHtml(page(longOrchard + third), bridge, { expectedStory: expected }), null);
});

test('multiple nested headed stories are all scoped out of the lead', () => {
  const stub = `<article><h1>${lead}</h1><p>Details to follow.</p><h2>${sibling}</h2><article><p>${'Orchard crews picked pears across the western slope. '.repeat(4)}</p></article><h2>Market opens at noon</h2><article><p>${'Market stalls line the square throughout the morning. '.repeat(4)}</p></article></article>`;
  assert.equal(cleanHtml(page(stub), bridge, { expectedStory: { title: lead } }), null);
  const completeOuter = stub.replace('<p>Details to follow.</p>', `<p>${body}</p>`);
  const kept = cleanHtml(page(completeOuter), bridge, { expectedStory: { title: lead } });
  assert.match(kept?.text ?? '', /Engineers assessed/);
  assert.doesNotMatch(kept?.text ?? '', /Orchard crews|Market stalls/);
});

test('capitalized narrative prose is not a byline and linked bylines are ignored', () => {
  const meta = `<head><title>${lead}</title><link rel="canonical" href="/news/bridge"><meta property="og:title" content="${lead}"></head>`;
  const html = (byline: string) => page(`<main><header><h1>${lead}</h1></header>${byline}<article><h2>Work starts this spring</h2><p>${body}</p></article></main>${orchard}`, meta);
  const linked = cleanHtml(html('<p class="article-byline">By <a href="/staff/alex">Alex Reporter</a></p>'), bridge, { expectedStory: { title: lead } });
  assert.match(linked?.text ?? '', /Engineers assessed/);
  assert.doesNotMatch(linked?.text ?? '', /Orchard crews/);
  assert.equal(cleanHtml(html('<p>By Monday, repairs had stopped.</p>'), bridge, { expectedStory: { title: lead } }), null);
  const singleHeader = page(`<main><header><h1>${lead}</h1><p>By Monday, repairs had stopped.</p></header><article><h2>${sibling}</h2><p>${'Orchard crews picked pears across the western slope. '.repeat(4)}</p></article></main>`, meta);
  assert.equal(cleanHtml(singleHeader, bridge, { expectedStory: { title: lead } }), null);
});

test('untitled OG group matching the independently established URL keeps its fields', () => {
  const html = complete.replace(/<meta property="og:title"[^>]*>/, '<meta property="og:url" content="/news/bridge"><meta property="article:published_time" content="2024-05-03T00:00:00Z"><meta property="article:author" content="Bridge Author"><meta property="og:image" content="/bridge.jpg">');
  const meta = extractMetadata(html, bridge, { expectedStory: { title: lead } });
  assert.equal(meta.title, lead);
  assert.equal(meta.ogUrl, bridge);
  assert.equal(meta.publishedAt, '2024-05-03T00:00:00Z');
  assert.equal(meta.author, 'Bridge Author');
  assert.equal(meta.image, '/bridge.jpg');
});

test('lead stub in a closed main wrapper still blocks external heading binding', () => {
  const html = page(`<main><h1>${lead}</h1><p>Details to follow.</p></main><article><h2>${sibling}</h2><p>${'Orchard crews picked pears across the western slope. '.repeat(4)}</p></article>`);
  assert.equal(cleanHtml(html, bridge, { expectedStory: { title: lead } }), null);
});

test('lead deck heading does not block complete lead ownership', () => {
  const html = page(main(`<h1>${lead}</h1><h2>Work starts this spring</h2><article><p>${body}</p></article>`) + orchard);
  const cleaned = cleanHtml(html, bridge, { expectedStory: { title: lead } });
  assert.match(cleaned?.text ?? '', /Engineers assessed/);
  assert.doesNotMatch(cleaned?.text ?? '', /Orchard crews/);
});

test('stale discovery hint matching one competing claim stays unresolved and accepts complete retry', async () => {
  const evidence = inspectStory(ambiguous, bridge, { title: sibling });
  assert.equal(evidence?.title, undefined);
  assert.deepEqual(evidence?.siblings, []);
  assert.deepEqual(evidence?.unresolved?.sort(), [lead.toLowerCase(), sibling.toLowerCase()].sort());
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir);
  try {
    seedSite(db);
    const cascade: FetchCascade = {
      engines: ['plain', 'camofox'],
      startIndex: 0,
      refetch: async () => ({ url: bridge, title: '', html: complete }),
    };
    const res = await persistArticle(
      db, config, 'example', 'news', { url: bridge, hintTitle: sibling },
      { url: bridge, title: '', html: ambiguous }, backends, logger, cascade, 0,
    );
    assert.equal(res.inserted, 1);
    const [row] = recentItems(db, 'example', null, 10);
    assert.equal(row?.title, lead);
    assert.match(readFileSync(row!.content_path, 'utf8'), /Engineers assessed/);
  } finally {
    db.close();
    await removeTempDir(dir);
  }
});

test('resolved unresolved retry scopes body recovery and metadata to the selected owner', () => {
  const orchardBody = 'Orchard crews picked pears across the western slope. '.repeat(4);
  const retryPage = `<!doctype html><html><head><title>${lead}</title>
    <link rel="canonical" href="/news/bridge">
    <script type="application/ld+json">${JSON.stringify({
      '@type': 'NewsArticle',
      headline: sibling,
      url: '/news/orchard',
      datePublished: '2024-05-03T00:00:00Z',
      author: { name: 'Orchard Author' },
      image: '/orchard.jpg',
      articleBody: orchardBody,
    })}</script>
  </head><body><article><h1>${lead}</h1><p>Details to follow.</p></article></body></html>`;
  const expectedStory = { unresolved: [lead, sibling] };
  assert.equal(cleanHtml(retryPage, bridge, { expectedStory }), null);
  const meta = extractMetadata(retryPage, bridge, { expectedStory });
  assert.equal(meta.title, lead);
  assert.equal(meta.author, undefined);
  assert.equal(meta.image, undefined);
  assert.equal(meta.publishedAt, undefined);
  const unheaded = `<!doctype html><html><head><title>${lead}</title>
    <link rel="canonical" href="/news/bridge">
    <script type="application/ld+json">${JSON.stringify({
      '@type': 'NewsArticle',
      headline: sibling,
      url: '/news/orchard',
      datePublished: '2024-05-03T00:00:00Z',
      author: { name: 'Orchard Author' },
      image: '/orchard.jpg',
      articleBody: orchardBody,
    })}</script>
  </head><body><article><p>${orchardBody}</p></article></body></html>`;
  assert.equal(cleanHtml(unheaded, bridge, { expectedStory }), null);
});

test('amp prefix with extra section path does not bypass canonical contradiction', () => {
  const orchardStory = `<article class="article-content"><h1>${sibling}</h1><p>${'Orchard crews picked pears across the western slope. '.repeat(4)}</p></article>`;
  const third = `<article><h1>Market opens at noon</h1><p>Stalls open beside the square.</p></article>`;
  const southHead = `<head><title>${sibling}</title><link rel="canonical" href="/south/council-update"><script type="application/ld+json">{"@type":"NewsArticle","headline":"${sibling}","url":"/south/council-update"}</script></head>`;
  assert.equal(cleanHtml(page(`${orchardStory}${third}`, southHead), base + '/amp/north/council-update', { expectedStory: { title: lead } }), null);
});

test('headline-only lead header cannot inherit the first competing story', () => {
  const otherStory = `<article><h1>Market opens at noon</h1><p>${'Market stalls line the square throughout the morning. '.repeat(4)}</p></article>`;
  const html = page(`<main><header><h1>${lead}</h1></header>${orchard}${otherStory}</main>`);
  assert.equal(cleanHtml(html, bridge, { expectedStory: { title: lead } }), null);
});

test('late related-story subheading does not veto a separately owned complete lead', () => {
  const orchardRelated = orchard.replace('</article>', `<h2>${lead}</h2></article>`);
  const html = fixture.replace(orchard, orchardRelated).replace('Details to follow.', body);
  const cleaned = cleanHtml(html, bridge, { expectedStory: { title: lead } });
  assert.match(cleaned?.text ?? '', /Engineers assessed/);
  assert.doesNotMatch(cleaned?.text ?? '', /Orchard crews/);
});

test('inline heading markup is treated as heading content, not prose', () => {
  const html = page(main(`<h1>${lead}</h1><h2><span>Work starts this spring</span></h2><article><p>${body}</p></article>`) + orchard);
  const cleaned = cleanHtml(html, bridge, { expectedStory: { title: lead } });
  assert.match(cleaned?.text ?? '', /Engineers assessed/);
  assert.doesNotMatch(cleaned?.text ?? '', /Orchard crews/);
});

test('unbound head title does not settle unresolved competing retry claims', () => {
  const orchardBody = 'Orchard crews picked pears across the western slope. '.repeat(4);
  const retryPage = page(`<article><h1>${sibling}</h1><p>${orchardBody}</p></article>`, `<head><title>${sibling}</title></head>`);
  const expectedStory = { unresolved: [lead, sibling] };
  assert.equal(cleanHtml(retryPage, bridge, { expectedStory }), null);
  const meta = extractMetadata(retryPage, bridge, { expectedStory });
  assert.notEqual(meta.title, sibling);
});

test('known-sibling capture requires positive ownership before generic recovery', () => {
  const orchardBody = 'Orchard crews picked pears across the western slope. '.repeat(4);
  const html = page(`<article><p>${orchardBody}</p></article>`);
  assert.equal(cleanHtml(html, bridge, {
    expectedStory: { title: lead, siblings: [sibling.toLowerCase()] },
  }), null);
});

test('amp mapping requires the full mapped /news path', () => {
  const orchardStory = `<article class="article-content"><h1>${sibling}</h1><p>${'Orchard crews picked pears across the western slope. '.repeat(4)}</p></article>`;
  const southNestedHead = `<head><title>${sibling}</title><link rel="canonical" href="/south/north/council-update"><script type="application/ld+json">{"@type":"NewsArticle","headline":"${sibling}","url":"/south/north/council-update"}</script></head>`;
  assert.equal(cleanHtml(page(orchardStory, southNestedHead), base + '/amp/north/council-update', { expectedStory: { title: lead } }), null);
});

test('short competing section still blocks empty lead-header inheritance', () => {
  const shortSection = `<section><h2>Market opens at noon</h2><p>Stalls open beside the square.</p></section>`;
  const html = page(`<main><header><h1>${lead}</h1></header>${orchard}${shortSection}</main>`);
  assert.equal(cleanHtml(html, bridge, { expectedStory: { title: lead } }), null);
});

test('structured proof renders its verified body instead of unrelated DOM prose', () => {
  const orchardBody = 'Orchard crews picked pears across the western slope. '.repeat(4);
  const structuredHead = `<head><title>${lead}</title><link rel="canonical" href="/news/bridge">
    <script type="application/ld+json">${JSON.stringify({
      '@type': 'NewsArticle',
      headline: lead,
      url: '/news/bridge',
      articleBody: body,
    })}</script></head>`;
  const html = page(`<article><p>${orchardBody}</p></article>`, structuredHead);
  const cleaned = cleanHtml(html, bridge, { expectedStory: { title: lead, siblings: [sibling.toLowerCase()] } });
  assert.match(cleaned?.text ?? '', /Engineers assessed/);
  assert.doesNotMatch(cleaned?.text ?? '', /Orchard crews/);
  const meta = extractMetadata(html, bridge, { expectedStory: { title: lead, siblings: [sibling.toLowerCase()] } });
  assert.equal(meta.title, lead);
});

test('retry canonical alone cannot corroborate an unresolved sibling', () => {
  const orchardBody = 'Orchard crews picked pears across the western slope. '.repeat(4);
  const retryPage = `<!doctype html><html><head><title>${sibling}</title>
    <link rel="canonical" href="/news/orchard">
    <script type="application/ld+json">${JSON.stringify({
      '@type': 'NewsArticle',
      headline: sibling,
      url: '/news/orchard',
      articleBody: orchardBody,
    })}</script>
  </head><body><article><h1>${sibling}</h1><p>${orchardBody}</p></article></body></html>`;
  const expectedStory = { unresolved: [lead, sibling] };
  assert.equal(cleanHtml(retryPage, bridge, { expectedStory }), null);
  const meta = extractMetadata(retryPage, bridge, { expectedStory });
  assert.notEqual(meta.title, sibling);
});

test('late sibling subheading does not veto complete lead with kicker or stale hint', () => {
  const kicked = fixture
    .replace(`<h1>${lead}</h1>`, `<h1>Local news</h1><h2>${lead}</h2>`)
    .replace('Details to follow.', body)
    .replace(orchard, orchard.replace('</article>', `<h2>${lead}</h2></article>`));
  const cleaned = cleanHtml(kicked, bridge, { expectedStory: { title: lead } });
  assert.match(cleaned?.text ?? '', /Engineers assessed/);
  assert.doesNotMatch(cleaned?.text ?? '', /Orchard crews/);
  const staleHint = fixture
    .replace(`<h1>${lead}</h1>`, `<h1>Local news</h1><h2>${lead}</h2>`)
    .replace('Details to follow.', body)
    .replace(`<h2>${sibling}</h2>`, `<h2>${sibling}</h2><h3>Harvest schedule</h3>`);
  const kept = cleanHtml(staleHint, bridge, { expectedStory: { title: 'Harvest schedule' } });
  assert.match(kept?.text ?? '', /Engineers assessed/);
  assert.doesNotMatch(kept?.text ?? '', /Orchard crews/);
});
