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
