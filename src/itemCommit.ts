import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { getItem, type Db, type ItemRow } from './db.ts';

export interface ItemFileWrite {
  path: string;
  content: string;
  ensureDir?: boolean;
}

export type ItemCommitResult = 'updated' | 'stale';

export function withImmediateWrite<T>(db: Db, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* transaction may already be closed */
    }
    throw error;
  }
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
    if (item.installed) {
      try {
        unlinkSync(item.path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') firstError ??= error;
      }
    }
    if (item.backup) {
      try {
        renameSync(item.backup, item.path);
      } catch (error) {
        firstError ??= error;
      }
    }
  }
  if (firstError) throw firstError;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function commitItemFilesAndMetadata(
  db: Db,
  expected: ItemRow,
  updates: Record<string, unknown>,
  files: ItemFileWrite[],
): ItemCommitResult {
  const staged: StagedWrite[] = [];
  try {
    const result = withImmediateWrite(db, (): ItemCommitResult => {
      const current = getItem(db, expected.site, expected.hash);
      if (!current || !sameItemState(current, expected)) return 'stale';
      for (const file of files) {
        if (file.ensureDir) mkdirSync(dirname(file.path), { recursive: true });
        const temp = join(dirname(file.path), `.${basename(file.path)}.${randomUUID()}.tmp`);
        writeFileSync(temp, file.content, 'utf8');
        staged.push({ path: file.path, temp, backup: null, installed: false });
      }
      for (const item of staged) {
        if (existsSync(item.path)) {
          const backup = join(dirname(item.path), `.${basename(item.path)}.${randomUUID()}.bak`);
          renameSync(item.path, backup);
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
      return 'updated';
    });
    if (result === 'updated') {
      for (const item of staged) {
        if (item.backup) {
          try {
            unlinkSync(item.backup);
          } catch {
            /* best-effort backup cleanup after commit */
          }
        }
      }
    }
    return result;
  } catch (error) {
    try {
      restoreStagedFiles(staged);
    } catch (restoreError) {
      throw new Error(`${errorMessage(error)}; artifact rollback failed: ${errorMessage(restoreError)}`);
    }
    throw error;
  }
}
