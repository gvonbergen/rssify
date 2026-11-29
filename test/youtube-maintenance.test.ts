import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import YAML from 'yaml';
import { CONFIG_PATH, ENV_PATH } from '../src/config.ts';
import { getSite, insertItem, insertSection, insertSite } from '../src/db.ts';
import { itemRow, makeTempDir, openTempDb, removeTempDir, sectionRow, siteRow } from './helpers.ts';

const CHANNEL = 'UCX6OcaQzarpRNIcoPKGivGg';

function runCli(args: string[]): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    child.on('error', reject);
    child.on('close', (code) => resolve({ status: code, stdout, stderr }));
  });
}

async function withIsolatedConfig(dir: string, fn: () => Promise<void>): Promise<void> {
  const preserved = await Promise.all(
    [CONFIG_PATH, ENV_PATH].map(async (p) => ({
      path: p,
      existed: existsSync(p),
      original: existsSync(p) ? await readFile(p, 'utf8') : null,
    })),
  );
  try {
    await writeFile(
      CONFIG_PATH,
      YAML.stringify({
        storage: { data_dir: join(dir, 'data'), db_path: join(dir, 'state.sqlite') },
      }),
      'utf8',
    );
    await fn();
  } finally {
    for (const p of preserved) {
      if (p.existed && p.original !== null) await writeFile(p.path, p.original, 'utf8');
      else if (!p.existed) await rm(p.path, { force: true });
    }
  }
}

const YOUTUBE_CONFIG = {
  template: 'youtube-channel',
  youtube: { channelId: CHANNEL, handle: '@MrBeast', name: 'MrBeast' },
  extract: { urlBlacklist: [], skipUrlPatterns: [], enginePriority: ['plain'] },
  llm: { priority: ['vllm'], language: 'de' },
};

test('reprocess and reprofile skip a youtube-channel site and preserve its stored summary and config_json', async () => {
  const dir = await makeTempDir();
  try {
    await withIsolatedConfig(dir, async () => {
      const { db } = openTempDb(dir);
      const configJson = JSON.stringify(YOUTUBE_CONFIG);
      insertSite(db, {
        ...siteRow('yt'),
        module_path: 'sites/youtube-channel.ts',
        config_json: configJson,
      });
      insertSection(db, {
        ...sectionRow('yt', 'videos'),
        index_url: `https://www.youtube.com/feeds/videos.xml?channel_id=${CHANNEL}`,
      });

      const summaryPath = join(dir, 'summary.html');
      const rawPath = join(dir, 'watch-page.raw.html');
      await writeFile(summaryPath, '<p>Stored LLM summary.</p>', 'utf8');
      await writeFile(rawPath, '<html><body><article>Watch page body.</article></body></html>', 'utf8');
      const item = itemRow('yt', 'video-hash', summaryPath);
      item.raw_path = rawPath;
      insertItem(db, item);
      db.close();

      const reprocess = await runCli(['src/cli.ts', 'reprocess', 'yt']);
      assert.equal(reprocess.status, 0, `${reprocess.stderr} ${reprocess.stdout}`);
      assert.match(reprocess.stdout + reprocess.stderr, /skip/i);
      assert.match(reprocess.stdout + reprocess.stderr, /youtube-channel/);
      assert.equal(await readFile(summaryPath, 'utf8'), '<p>Stored LLM summary.</p>');

      const reprofile = await runCli(['src/cli.ts', 'reprofile', 'yt']);
      assert.equal(reprofile.status, 0, `${reprofile.stderr} ${reprofile.stdout}`);
      assert.match(reprofile.stdout + reprofile.stderr, /skip/i);
      assert.match(reprofile.stdout + reprofile.stderr, /youtube-channel/);

      const reopened = openTempDb(dir);
      try {
        assert.equal(getSite(reopened.db, 'yt')?.config_json, configJson);
      } finally {
        reopened.db.close();
      }
      assert.equal(await readFile(summaryPath, 'utf8'), '<p>Stored LLM summary.</p>');
    });
  } finally {
    await removeTempDir(dir);
  }
});

test('reprocess still re-cleans an ordinary generic site (the youtube-channel skip is narrow)', async () => {
  const dir = await makeTempDir();
  try {
    await withIsolatedConfig(dir, async () => {
      const { db } = openTempDb(dir);
      insertSite(db, siteRow('example'));
      insertSection(db, sectionRow('example', 'news'));
      const contentPath = join(dir, 'generic.html');
      const rawPath = join(dir, 'generic.raw.html');
      await writeFile(contentPath, '<p>Old stored body.</p>', 'utf8');
      await writeFile(
        rawPath,
        '<html><body><article><h1>Generic article</h1><p>Freshly cleaned article body text.</p></article></body></html>',
        'utf8',
      );
      const item = itemRow('example', 'generic-hash', contentPath);
      item.raw_path = rawPath;
      insertItem(db, item);
      db.close();

      const reprocess = await runCli(['src/cli.ts', 'reprocess', 'example']);
      assert.equal(reprocess.status, 0, `${reprocess.stderr} ${reprocess.stdout}`);
      assert.doesNotMatch(reprocess.stdout + reprocess.stderr, /skip/i);
      const content = await readFile(contentPath, 'utf8');
      assert.match(content, /Freshly cleaned article body text/);
    });
  } finally {
    await removeTempDir(dir);
  }
});
