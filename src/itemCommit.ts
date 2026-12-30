import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { getItem, type Db, type ItemRow } from './db.ts';
import { sha1 } from './util.ts';

export interface ItemFileWrite {
  path: string;
  content: string;
  ensureDir?: boolean;
}

export interface RawSnapshot {
  path: string;
  version: string | null;
}

export type ItemCommitResult = 'updated' | 'stale';

export function rawFileVersion(path: string): string | null {
  if (!existsSync(path)) return null;
  return sha1(readFileSync(path, 'utf8'));
}

interface StagedWrite {
  path: string;
  temp: string;
  backup: string | null;
  installed: boolean;
}

function sameItemState(a: ItemRow, b: ItemRow): boolean {
  return (
    a.site === b.site &&
    a.hash === b.hash &&
    a.url === b.url &&
    a.title === b.title &&
    a.published_at === b.published_at &&
    a.first_seen === b.first_seen &&
    a.content_path === b.content_path &&
    a.content_hash === b.content_hash &&
    a.raw_path === b.raw_path
  );
}

function restoreStagedFiles(staged: StagedWrite[]): void {
  let firstError: unknown = null;
  for (const item of [...staged].reverse()) {
    try {
      unlinkSync(item.temp);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') firstError ??= error;
    }
    if (item.backup) {
      try {
        if (item.installed) renameSync(item.backup, item.path);
        else unlinkSync(item.backup);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') firstError ??= error;
      }
    } else if (item.installed) {
      try {
        unlinkSync(item.path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') firstError ??= error;
      }
    }
  }
  if (firstError) throw firstError;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function stageFile(file: ItemFileWrite, staged: StagedWrite[]): void {
  if (file.ensureDir) mkdirSync(dirname(file.path), { recursive: true });
  const temp = join(dirname(file.path), `.${basename(file.path)}.${randomUUID()}.tmp`);
  let existing = false;
  try {
    statSync(file.path);
    existing = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (existing) {
    staged.push({ path: file.path, temp, backup: null, installed: false });
    execFileSync('cp', ['--attributes-only', '--preserve=all', '--', file.path, temp], {
      stdio: 'ignore',
    });
    writeFileSync(temp, file.content, 'utf8');
    return;
  }
  const fd = openSync(temp, 'wx', 0o666);
  staged.push({ path: file.path, temp, backup: null, installed: false });
  try {
    writeFileSync(fd, file.content, 'utf8');
  } finally {
    closeSync(fd);
  }
}

function cleanupBackups(staged: StagedWrite[]): Array<string> {
  const warnings: Array<string> = [];
  for (const item of staged) {
    if (!item.backup) continue;
    try {
      unlinkSync(item.backup);
    } catch (error) {
      warnings.push(`artifact backup cleanup failed (${item.backup}): ${errorMessage(error)}`);
    }
  }
  return warnings;
}

export function commitItemFilesAndMetadata(
  db: Db,
  expected: ItemRow,
  updates: Record<string, unknown>,
  files: ItemFileWrite[],
  expectedRaw?: RawSnapshot,
  warn: (message: string) => void = (message) => console.warn(message),
): ItemCommitResult {
  const staged: StagedWrite[] = [];
  let result: ItemCommitResult = 'stale';
  db.exec('BEGIN IMMEDIATE');
  try {
    const current = getItem(db, expected.site, expected.hash);
    const currentRawVersion = expectedRaw ? rawFileVersion(expectedRaw.path) : null;
    if (
      current &&
      sameItemState(current, expected) &&
      (!expectedRaw || currentRawVersion === expectedRaw.version)
    ) {
      if (expectedRaw) {
        let parentExists = false;
        try {
          parentExists = statSync(dirname(expectedRaw.path)).isDirectory();
        } catch {
          parentExists = false;
        }
        if (!parentExists) throw new Error(`raw capture directory is missing: ${dirname(expectedRaw.path)}`);
      }
      for (const file of files) stageFile(file, staged);
      for (const item of staged) {
        if (existsSync(item.path)) {
          const backup = join(dirname(item.path), `.${basename(item.path)}.${randomUUID()}.bak`);
          linkSync(item.path, backup);
          item.backup = backup;
        }
        renameSync(item.temp, item.path);
        item.installed = true;
      }
      const keys = Object.keys(updates);
      if (keys.length > 0) {
        const setSql = keys.map((k) => `${k}=@${k}`).join(', ');
        const updateResult = db
          .prepare(`UPDATE items SET ${setSql} WHERE site=@site AND hash=@hash`)
          .run({ site: expected.site, hash: expected.hash, ...updates });
        if (updateResult.changes !== 1) throw new Error('item changed during commit');
      }
      result = 'updated';
    }
    db.exec('COMMIT');
  } catch (error) {
    let failure: unknown = error;
    try {
      restoreStagedFiles(staged);
    } catch (restoreError) {
      failure = new Error(`${errorMessage(error)}; artifact rollback failed: ${errorMessage(restoreError)}`);
    }
    try {
      db.exec('ROLLBACK');
    } catch (rollbackError) {
      failure = new Error(`${errorMessage(failure)}; database rollback failed: ${errorMessage(rollbackError)}`);
    }
    throw failure;
  }
  if (result === 'stale') return result;
  for (const warning of cleanupBackups(staged)) warn(warning);
  return result;
}
