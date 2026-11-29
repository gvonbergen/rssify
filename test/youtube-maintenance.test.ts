import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import YAML from 'yaml';
import { ROOT } from '../src/logger.ts';
import { getSite, insertItem, insertSection, insertSite } from '../src/db.ts';
import { itemRow, makeTempDir, openTempDb, removeTempDir, sectionRow, siteRow } from './helpers.ts';

const CHANNEL = 'UCX6OcaQzarpRNIcoPKGivGg';

function runCli(
  args: string[],
  env: Record<string, string> = {},
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: process.cwd(),
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    child.on('error', reject);
    child.on('close', (code) => resolve({ status: code, stdout, stderr }));
  });
}

async function writeTempConfig(dir: string): Promise<Record<string, string>> {
  const configPath = join(dir, 'config.yaml');
  const envPath = join(dir, '.env');
  await writeFile(
    configPath,
    YAML.stringify({
      storage: { data_dir: join(dir, 'data'), db_path: join(dir, 'state.sqlite') },
    }),
    'utf8',
  );
  await writeFile(envPath, '', 'utf8');
  return { RSSIFY_CONFIG_PATH: configPath, RSSIFY_ENV_PATH: envPath };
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
    const cliEnv = await writeTempConfig(dir);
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

    const reprocess = await runCli(['src/cli.ts', 'reprocess', 'yt'], cliEnv);
    assert.equal(reprocess.status, 0, `${reprocess.stderr} ${reprocess.stdout}`);
    assert.match(reprocess.stdout + reprocess.stderr, /skip/i);
    assert.match(reprocess.stdout + reprocess.stderr, /youtube-channel/);
    assert.equal(await readFile(summaryPath, 'utf8'), '<p>Stored LLM summary.</p>');

    const reprofile = await runCli(['src/cli.ts', 'reprofile', 'yt'], cliEnv);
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
  } finally {
    await removeTempDir(dir);
  }
});

test('reprocess still re-cleans an ordinary generic site (the youtube-channel skip is narrow)', async () => {
  const dir = await makeTempDir();
  try {
    const cliEnv = await writeTempConfig(dir);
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

    const reprocess = await runCli(['src/cli.ts', 'reprocess', 'example'], cliEnv);
    assert.equal(reprocess.status, 0, `${reprocess.stderr} ${reprocess.stdout}`);
    assert.doesNotMatch(reprocess.stdout + reprocess.stderr, /skip/i);
    const content = await readFile(contentPath, 'utf8');
    assert.match(content, /Freshly cleaned article body text/);
  } finally {
    await removeTempDir(dir);
  }
});

test('remove never deletes a module the site does not own', async () => {
  const dir = await makeTempDir();
  const modulePath = join(ROOT, 'sites', 'fm-shared-remove.ts');
  try {
    const cliEnv = await writeTempConfig(dir);
    await writeFile(modulePath, 'export default {};\n', 'utf8');
    const { db } = openTempDb(dir);
    insertSite(db, {
      ...siteRow('fm-shared-remove'),
      module_path: 'sites/youtube-channel.ts',
      config_json: JSON.stringify(YOUTUBE_CONFIG),
    });
    db.close();

    const remove = await runCli(['src/cli.ts', 'remove', 'fm-shared-remove'], cliEnv);
    assert.equal(remove.status, 0, `${remove.stderr} ${remove.stdout}`);
    assert.ok(existsSync(modulePath), 'a foreign module file must not be deleted');
    assert.ok(existsSync(join(ROOT, 'sites', 'youtube-channel.ts')), 'the shared source module must survive');
  } finally {
    await rm(modulePath, { force: true });
    await removeTempDir(dir);
  }
});
