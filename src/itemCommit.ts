import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  ftruncateSync,
  lstatSync,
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
  kind: 'existing' | 'new';
  temp: string | null;
  original: Buffer | null;
  content: string;
  expected: { dev: number; ino: number; uid: number; gid: number; mode: number } | null;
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

function noFollowFlag(): number {
  return constants.O_NOFOLLOW ?? 0;
}

function restoreStagedFiles(staged: StagedWrite[]): void {
  let firstError: unknown = null;
  for (const item of [...staged].reverse()) {
    if (item.kind === 'new') {
      try {
        if (item.installed) unlinkSync(item.path);
        else if (item.temp) unlinkSync(item.temp);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') firstError ??= error;
      }
      continue;
    }
    if (!item.installed) continue;
    try {
      const fd = openSync(item.path, constants.O_WRONLY | noFollowFlag());
      try {
        ftruncateSync(fd, 0);
        writeFileSync(fd, item.original ?? Buffer.alloc(0));
      } finally {
        closeSync(fd);
      }
    } catch (error) {
      firstError ??= error;
    }
  }
  if (firstError) throw firstError;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function stageFile(file: ItemFileWrite, staged: StagedWrite[]): void {
  if (file.ensureDir) mkdirSync(dirname(file.path), { recursive: true });
  let info: ReturnType<typeof lstatSync> | null = null;
  try {
    info = lstatSync(file.path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (info === null) {
    const temp = join(dirname(file.path), `.${basename(file.path)}.${randomUUID()}.tmp`);
    const fd = openSync(temp, 'wx', 0o666);
    staged.push({
      path: file.path,
      kind: 'new',
      temp,
      original: null,
      content: file.content,
      expected: null,
      installed: false,
    });
    try {
      writeFileSync(fd, file.content, 'utf8');
    } finally {
      closeSync(fd);
    }
    return;
  }
  if (!info.isFile()) throw new Error(`refusing to replace non-regular capture: ${file.path}`);
  if (info.nlink !== 1) throw new Error(`refusing to replace multiply-linked capture: ${file.path}`);
  if ((info.mode & 0o6000) !== 0) throw new Error(`refusing to replace capture with special mode bits: ${file.path}`);
  const fd = openSync(file.path, constants.O_RDWR | noFollowFlag());
  try {
    const current = fstatSync(fd);
    if (
      !current.isFile() ||
      current.dev !== info.dev ||
      current.ino !== info.ino ||
      current.uid !== info.uid ||
      current.gid !== info.gid ||
      current.mode !== info.mode
    ) {
      throw new Error(`capture access changed before replacement: ${file.path}`);
    }
    const original = readFileSync(fd);
    staged.push({
      path: file.path,
      kind: 'existing',
      temp: null,
      original,
      content: file.content,
      expected: {
        dev: current.dev,
        ino: current.ino,
        uid: current.uid,
        gid: current.gid,
        mode: current.mode,
      },
      installed: false,
    });
  } finally {
    closeSync(fd);
  }
}

export function commitItemFilesAndMetadata(
  db: Db,
  expected: ItemRow,
  updates: Record<string, unknown>,
  files: ItemFileWrite[],
  expectedRaw?: RawSnapshot,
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
        if (item.kind === 'new') {
          renameSync(item.temp as string, item.path);
          item.installed = true;
          continue;
        }
        const fd = openSync(item.path, constants.O_WRONLY | noFollowFlag());
        try {
          const currentFile = fstatSync(fd);
          const exp = item.expected as NonNullable<StagedWrite['expected']>;
          if (
            !currentFile.isFile() ||
            currentFile.dev !== exp.dev ||
            currentFile.ino !== exp.ino ||
            currentFile.uid !== exp.uid ||
            currentFile.gid !== exp.gid ||
            currentFile.mode !== exp.mode
          ) {
            throw new Error(`capture access changed before replacement: ${item.path}`);
          }
          ftruncateSync(fd, 0);
          item.installed = true;
          writeFileSync(fd, item.content, 'utf8');
        } finally {
          closeSync(fd);
        }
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
  return result;
}
