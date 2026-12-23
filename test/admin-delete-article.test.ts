/**
 * Per-article deletion route — POST /admin/sites/:site/articles/:hash/delete.
 *
 * Pins the destructive-action contract of the Activity tab's delete control,
 * all against synthetic data (temp-dir DB + artifact files):
 *  - authorization: the same requireAdmin gate as every other mutation
 *    (401 JSON for POST, 302 for an unauthenticated GET)
 *  - POST-only: a GET is never the action
 *  - the route reuses the CLI deletion service (deleteStoredArticle): the
 *    item must belong to the CHOSEN feed — a hash stored under another feed
 *    answers 404 through this feed's route and deletes nothing anywhere
 *  - explicit confirmation bound to the article: the JSON body must carry
 *    {"confirm": "<hash>"}; a missing, misbound or non-JSON body is a cancel
 *    (400) and deletes nothing — a stray or replayed POST cannot delete
 *  - a confirmed delete removes exactly the one item row + its own artifacts
 *    (cleaned/raw/meta/llm), keeps the sibling article, site and sections,
 *    and drops the article from the public listings
 *  - markup: the Activity tab renders the per-row delete control and the
 *    page's single confirmation dialog; the old "CLI-only" note is gone
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import YAML from 'yaml';
import { createApp } from '../src/server.ts';
import { DEFAULT_CONFIG, type AppConfig } from '../src/config.ts';
import {
  addItemSection,
  countItems,
  getItem,
  getSection,
  getSite,
  insertItem,
  insertSection,
  insertSite,
  openDb,
  recentItems,
  type Db,
} from '../src/db.ts';
import { itemRow, makeTempDir, removeTempDir, sectionRow, siteRow } from './helpers.ts';

const BASE = 'http://internal.test';

// 40 lowercase hex characters each — the shape deleteStoredArticle demands.
const HASH_A = 'a'.repeat(40);
const HASH_B = 'b'.repeat(40);

interface Fixture {
  dir: string;
  paths: { configPath: string; envPath: string };
  config: AppConfig;
  db: Db;
  app: ReturnType<typeof createApp>;
}

async function deleteFixture(): Promise<Fixture> {
  const dir = await makeTempDir();
  const config: AppConfig = structuredClone(DEFAULT_CONFIG);
  config.storage.db_path = join(dir, 'state.sqlite');
  // Absolute, inside the temp dir: deleteStoredArticle resolves artifact
  // paths against the stored data_dir and validates the item's paths.
  config.storage.data_dir = join(dir, 'data');
  const paths = { configPath: join(dir, 'config.yaml'), envPath: join(dir, '.env') };
  await writeFile(paths.configPath, YAML.stringify(config), 'utf8');
  await writeFile(paths.envPath, 'ADMIN_PASSWORD=adminpw\n', 'utf8');
  const db = openDb(config);
  insertSite(db, siteRow('heise'));
  insertSection(db, sectionRow('heise', 'news'));
  insertSite(db, siteRow('other'));
  insertSection(db, sectionRow('other', 'news'));
  const app = createApp(db, config, { admin: { paths } });
  return { dir, paths, config, db, app };
}

interface ArtifactPaths {
  content: string;
  raw: string;
  meta: string;
  llm: string;
}

/** Insert one stored article with its artifact files at the expected paths. */
async function seedArticle(
  fx: Fixture,
  site: string,
  hash: string,
  title: string,
  withArtifacts = false,
): Promise<ArtifactPaths> {
  const siteDir = join(fx.config.storage.data_dir, site);
  await mkdir(siteDir, { recursive: true });
  const paths: ArtifactPaths = {
    content: join(siteDir, `${hash}.html`),
    raw: join(siteDir, `${hash}.raw.html`),
    meta: join(siteDir, `${hash}.meta.json`),
    llm: join(siteDir, `${hash}.llm.json`),
  };
  await writeFile(paths.content, `<article>stored body ${hash}</article>`, 'utf8');
  if (withArtifacts) {
    await writeFile(paths.raw, `<html>raw ${hash}</html>`, 'utf8');
    await writeFile(paths.meta, '{"author":"Seeder"}', 'utf8');
    await writeFile(paths.llm, JSON.stringify({ title, html: '<p>llm</p>' }), 'utf8');
  }
  insertItem(fx.db, {
    ...itemRow(site, hash, paths.content),
    title,
    raw_path: withArtifacts ? paths.raw : null,
  });
  addItemSection(fx.db, site, 'news', hash);
  return paths;
}

const deleteUrl = (site: string, hash: string): string =>
  `${BASE}/admin/sites/${site}/articles/${hash}/delete`;

async function login(app: Fixture['app']): Promise<string> {
  const res = await app.request(`${BASE}/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'adminpw' }),
  });
  assert.equal(res.status, 302);
  return (res.headers.get('set-cookie') ?? '').split(';')[0];
}

async function postDelete(
  fx: Fixture,
  opts: {
    site?: string;
    hash?: string;
    cookie?: string;
    body?: unknown;
    contentType?: string;
    rawBody?: string;
  } = {},
): Promise<Response> {
  const site = opts.site ?? 'heise';
  const hash = opts.hash ?? HASH_A;
  const headers: Record<string, string> = {
    'Content-Type': opts.contentType ?? 'application/json',
  };
  if (opts.cookie) headers['cookie'] = opts.cookie;
  return fx.app.request(deleteUrl(site, hash), {
    method: 'POST',
    headers,
    body: opts.rawBody ?? JSON.stringify(opts.body ?? {}),
  });
}

test('unauthenticated delete request: 401 JSON for POST, 302 for GET; nothing deleted', async () => {
  const fx = await deleteFixture();
  try {
    const paths = await seedArticle(fx, 'heise', HASH_A, 'Secret story');

    const post = await postDelete(fx, { body: { confirm: HASH_A } });
    assert.equal(post.status, 401);
    assert.deepEqual(await post.json(), { error: 'authentication required' });

    const get = await fx.app.request(deleteUrl('heise', HASH_A));
    assert.equal(get.status, 302);
    assert.equal(get.headers.get('location'), '/admin/login');

    assert.ok(getItem(fx.db, 'heise', HASH_A));
    assert.ok(existsSync(paths.content));
  } finally {
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

test('delete route is POST-only (an authenticated GET is not an action)', async () => {
  const fx = await deleteFixture();
  try {
    const paths = await seedArticle(fx, 'heise', HASH_A, 'Story');
    const cookie = await login(fx.app);

    const get = await fx.app.request(deleteUrl('heise', HASH_A), { headers: { cookie } });
    assert.notEqual(get.status, 200);

    assert.ok(getItem(fx.db, 'heise', HASH_A));
    assert.ok(existsSync(paths.content));
  } finally {
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

test('unknown site: 404 JSON, nothing deleted', async () => {
  const fx = await deleteFixture();
  try {
    const cookie = await login(fx.app);
    const res = await postDelete(fx, { site: 'ghost', cookie, body: { confirm: HASH_A } });
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), { error: 'no such site: ghost' });
  } finally {
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

test('missing article: 404 JSON, nothing deleted', async () => {
  const fx = await deleteFixture();
  try {
    await seedArticle(fx, 'heise', HASH_B, 'Only article');
    const cookie = await login(fx.app);
    // A well-formed hash that this feed does not store.
    const res = await postDelete(fx, { cookie, body: { confirm: HASH_A } });
    assert.equal(res.status, 404);
    assert.match((await res.json() as { error: string }).error, /not found/);
    assert.ok(getItem(fx.db, 'heise', HASH_B));
  } finally {
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

test('wrong feed: an article stored under another feed is not deleted through this feed route', async () => {
  const fx = await deleteFixture();
  try {
    const heisePaths = await seedArticle(fx, 'heise', HASH_B, 'Heise story');
    const otherPaths = await seedArticle(fx, 'other', HASH_A, 'Other feed story');
    const cookie = await login(fx.app);

    // The hash exists — but under 'other', so through heise's route the item
    // is not found and NOTHING is deleted anywhere.
    const res = await postDelete(fx, { cookie, body: { confirm: HASH_A } });
    assert.equal(res.status, 404);
    assert.match((await res.json() as { error: string }).error, /not found/);

    assert.ok(getItem(fx.db, 'other', HASH_A), 'the other feed keeps its article');
    assert.ok(getItem(fx.db, 'heise', HASH_B), 'this feed keeps its article');
    assert.ok(existsSync(otherPaths.content));
    assert.ok(existsSync(heisePaths.content));
  } finally {
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

test('cancel: an unconfirmed, misbound or non-JSON request deletes nothing', async () => {
  const fx = await deleteFixture();
  try {
    const paths = await seedArticle(fx, 'heise', HASH_A, 'Story');
    const cookie = await login(fx.app);

    const attempts: Array<{ label: string; req: Promise<Response>; pattern: RegExp }> = [
      // No confirm field at all.
      { label: 'empty body', req: postDelete(fx, { cookie, body: {} }), pattern: /not confirmed/ },
      // A truthy but unbound confirmation.
      { label: 'confirm: true', req: postDelete(fx, { cookie, body: { confirm: true } }), pattern: /not confirmed/ },
      // Bound to a DIFFERENT article — the confirmation must name the target.
      { label: 'confirm: other hash', req: postDelete(fx, { cookie, body: { confirm: HASH_B } }), pattern: /not confirmed/ },
      // Not even a JSON object.
      {
        label: 'form body',
        req: postDelete(fx, { cookie, contentType: 'application/x-www-form-urlencoded', rawBody: 'confirm=' + HASH_A }),
        pattern: /expected JSON object/,
      },
    ];
    for (const attempt of attempts) {
      const res = await attempt.req;
      assert.equal(res.status, 400, attempt.label);
      assert.match((await res.json() as { error: string }).error, attempt.pattern, attempt.label);
      // Every cancel leaves the article exactly as it was.
      assert.ok(getItem(fx.db, 'heise', HASH_A), attempt.label);
      assert.ok(existsSync(paths.content), attempt.label);
    }
  } finally {
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

test('invalid article hash shape: 400 JSON', async () => {
  const fx = await deleteFixture();
  try {
    const cookie = await login(fx.app);
    // confirm matches the (malformed) param, so the service's own hash
    // validation is what answers.
    const res = await postDelete(fx, { hash: 'not-a-hash', cookie, body: { confirm: 'not-a-hash' } });
    assert.equal(res.status, 400);
    assert.match((await res.json() as { error: string }).error, /invalid article hash/);
  } finally {
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

test('confirmed delete: removes the one row and its artifacts, keeps the rest of the feed', async () => {
  const fx = await deleteFixture();
  try {
    const target = await seedArticle(fx, 'heise', HASH_A, 'Delete me', true);
    const sibling = await seedArticle(fx, 'heise', HASH_B, 'Keep me');
    const cookie = await login(fx.app);

    const res = await postDelete(fx, { cookie, body: { confirm: HASH_A } });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      ok: true,
      deleted: {
        site: 'heise',
        hash: HASH_A,
        title: 'Delete me',
        url: `https://heise.test/news/${HASH_A}`,
      },
    });

    // The row and ALL of its artifacts are gone…
    assert.equal(getItem(fx.db, 'heise', HASH_A), undefined);
    assert.equal(countItems(fx.db, 'heise'), 1);
    for (const p of [target.content, target.raw, target.meta, target.llm]) {
      assert.equal(existsSync(p), false, `artifact ${p} removed`);
    }
    // …the sibling article, its artifacts, the site and its sections stay.
    assert.ok(getItem(fx.db, 'heise', HASH_B));
    assert.ok(existsSync(sibling.content));
    assert.ok(getSite(fx.db, 'heise'));
    assert.ok(getSection(fx.db, 'heise', 'news'));
    assert.deepEqual(recentItems(fx.db, 'heise', null, 10).map((it) => it.hash), [HASH_B]);

    // The public article listing no longer carries the deleted article.
    const listing = await fx.app.request(`${BASE}/feed/heise/articles`);
    assert.equal(listing.status, 200);
    const html = await listing.text();
    assert.ok(!html.includes(HASH_A));
    assert.ok(html.includes(HASH_B));
  } finally {
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});

test('markup: the Activity tab carries the delete control and the confirmation dialog', async () => {
  const fx = await deleteFixture();
  try {
    await seedArticle(fx, 'heise', HASH_A, 'Story one');
    const cookie = await login(fx.app);

    const res = await fx.app.request(`${BASE}/admin/sites/heise?tab=activity`, {
      headers: { cookie },
    });
    assert.equal(res.status, 200);
    const html = await res.text();

    // Per-row control: the percent-encoded POST target + the article identity.
    assert.match(html, /data-delete-article/);
    assert.ok(html.includes(`data-delete-url="/admin/sites/heise/articles/${HASH_A}/delete"`));
    assert.ok(html.includes(`data-delete-hash="${HASH_A}"`));
    assert.ok(html.includes(`data-delete-title="Story one"`));
    assert.ok(html.includes(`aria-label="Delete article: Story one"`));

    // The page's single confirmation dialog: native <dialog>, labelled,
    // Cancel autofocus (the safe action), Delete answer.
    assert.match(html, /<dialog class="admin-confirm" data-confirm-article/);
    assert.match(html, /aria-labelledby="confirm-article-title"/);
    assert.match(html, /aria-describedby="confirm-article-message"/);
    assert.match(html, /<form method="dialog">/);
    assert.match(html, /value="cancel" autofocus/);
    assert.match(html, /value="delete"/);

    // The old read-only note is gone: deletion is no longer CLI-only.
    assert.doesNotMatch(html, /Deleting articles is CLI-only/);
  } finally {
    fx.db.close();
    await removeTempDir(fx.dir);
  }
});