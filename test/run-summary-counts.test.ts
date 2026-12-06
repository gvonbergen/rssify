import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rm, writeFile } from 'node:fs/promises';
import { runsForSite } from '../src/db.ts';
import { runSiteScrape } from '../src/scraper.ts';
import { makeTempDir, openTempDb, removeTempDir, seedSite } from './helpers.ts';

const FAKE_MODULE = 'sites/fm-runstats-fake.ts';
const FAKE_SOURCE = `import type { Article, Backends, DiscoveredItem, ScraperContext, SectionRef } from '../src/contract.ts';

export const site = 'runstatstest';

export async function discover(_ctx: ScraperContext, _backends: Backends, _section: SectionRef): Promise<DiscoveredItem[]> {
  return ['a1', 'a2', 'bad3', 'a4'].map((id) => ({ url: 'https://runstats.test/news/' + id, hintTitle: id }));
}

export async function parse(_ctx: ScraperContext, _backends: Backends, item: DiscoveredItem): Promise<Article> {
  if (item.url.includes('bad')) throw new Error('fetch ' + item.url + ' -> 500');
  return {
    url: item.url,
    title: 'Title ' + item.hintTitle,
    html: '<html><head><title>T</title></head><body><article><p>' +
      ('Real article body sentence for ' + item.hintTitle + '. ').repeat(12) +
      '</p></article></body></html>',
  };
}

export default { site, discover, parse };
`;

test('runSiteScrape stores per-run attempts/succeeded: 4 candidates, 1 failing parse → 3 of 4', async () => {
  const dir = await makeTempDir();
  const { db, config } = openTempDb(dir);
  await writeFile(FAKE_MODULE, FAKE_SOURCE, 'utf8');
  try {
    seedSite(db);
    db.prepare("UPDATE sites SET module_path='sites/fm-runstats-fake.ts' WHERE site='example'").run();
    const res = await runSiteScrape(db, config, 'example');
    assert.equal(res?.status, 'partial');
    const [run] = runsForSite(db, 'example', 1);
    assert.equal(run.attempts, 4);
    assert.equal(run.succeeded, 3);
  } finally {
    await rm(FAKE_MODULE, { force: true });
    await removeTempDir(dir);
  }
});
