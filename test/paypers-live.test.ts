import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { load } from 'cheerio';
import { PlainBackend } from '../src/backends/plain.ts';
import { cleanHtmlAsync } from '../src/cleanRunner.ts';
import { extractMetadata, withHeroImage } from '../src/clean.ts';
import { DEFAULT_CONFIG } from '../src/config.ts';

const source = 'https://thepaypers.com/regulations/news/brazils-senate-approves-new-legal-framework-for-payment-system';
const reference = 'https://rssify.v7n.ch/thepaypers/item/7e51f59c4f96e8e0a0f90dfaea4dfc4cee7dc7fc';
const headline = "Brazil's Senate approves new legal framework for payment system";

// Frozen from the stored reference on 2026-12-29. Hash normalized editorial
// blocks in order, not wrappers, so neither full article text nor a live
// reference edit can silently redefine the expectation.
function assertEditorialBody(html: string, selector: string, label: string): void {
  const $ = load(html);
  const article = $(selector);
  assert.equal(article.length, 1, `${label}: article root`);
  assert.equal(article.find('p').length, 5, `${label}: paragraph count`);
  assert.deepEqual(article.find('h2,h3').map((_, e) => $(e).text().trim()).get(),
    ['Rules for settlement and collateral', 'From regulation to law'], `${label}: headings`);
  assert.deepEqual(article.find('a').map((_, e) => $(e).attr('href')).get(),
    ['https://www25.senado.leg.br/web/atividade/materias/-/materia/166290'], `${label}: editorial links`);
  assert.deepEqual(article.find('img').map((_, e) => $(e).attr('src')).get(),
    ['https://assets.thepaypers.com/news%20team/534%20article%20brazil%20no%20logo%20regulation.jpg'], `${label}: images`);
  assert.doesNotMatch(article.text(), /Maximum Storage Duration|Cookiebot|Related (articles|news)/i, `${label}: clutter`);
  const blocks = article.find('h2,h3,p').map((_, e) =>
    `${e.tagName}:${$(e).text().replace(/\s+/g, ' ').trim()}`).get();
  assert.equal(createHash('sha256').update(JSON.stringify(blocks)).digest('hex'),
    'cea0b3ae43b486e01d438b2b2099e90be80e3e08c7ed701fa1c1a51a400e57d3', `${label}: normalized editorial text`);
}

test('live Paypers extraction and stored RSSify article match the frozen editorial reference', {
  skip: process.env.RSSIFY_TEST_LIVE !== '1',
}, async () => {
  const plain = new PlainBackend({ ...DEFAULT_CONFIG.backends.plain, request_timeout_ms: 15000 });
  const [raw, stored] = await Promise.all([plain.fetch(source), plain.fetch(reference)]);
  const meta = extractMetadata(raw, source);
  assert.equal(meta.title, headline, 'publisher response: headline');
  assert.equal(load(stored)('h1').first().text().trim(), headline, 'stored reference: headline');
  const extracted = await cleanHtmlAsync(raw, source);
  assert.ok(extracted, 'publisher response: Readability extracted an article');
  assertEditorialBody(withHeroImage(extracted.content, meta.image, source), 'body', 'new extraction');
  assertEditorialBody(stored, 'article', 'stored reference');
});
