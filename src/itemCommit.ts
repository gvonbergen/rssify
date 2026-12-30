import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  fchmodSync,
  fchownSync,
  fstatSync,
  linkSync,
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
}

export interface RawSnapshot {
  path: string;
  version: string | null;
}

export interface ExistingRawSnapshot {
  path: string;
  version: string;
}

export type ItemCommitResult = 'updated' | 'stale';

export function rawFileVersion(path: string): string | null {
  let content: string;
  try {
    content = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  return sha1(content);
}

interface StagedWrite {
  path: string;
  kind: 'existing' | 'new';
  temp: string;
  backup: string | null;
  content: string;
  expected: { dev: number; ino: number; uid: number; gid: number; mode: number } | null;
  label: string | null;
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
    } else if (item.installed && item.kind === 'new') {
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

function securityLabel(path: string): string | null {
  let label: string;
  try {
    label = execFileSync('stat', ['-c', '%C', path], {
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'C' },
    }).trim();
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { stderr?: unknown; status?: number };
    const stderr = typeof failure.stderr === 'string' ? failure.stderr : '';
    if (failure.code !== 'ENOENT' && /No data available|Operation not supported/i.test(stderr)) {
      return null;
    }
    throw new Error(`could not verify security label for capture ${path}: ${errorMessage(error)}`);
  }
  if (!label || label === '?') {
    throw new Error(`could not verify security label for capture ${path}`);
  }
  return label;
}

function assertSameSecurityLabel(path: string, expected: string | null): void {
  if (securityLabel(path) !== expected) {
    throw new Error(`refusing to replace capture with a different security label: ${path}`);
  }
}

const SUPPORTED_LOCAL_FILESYSTEMS = new Set([
  'ext2/ext3',
  'ext4',
  'xfs',
  'btrfs',
  'tmpfs',
  'overlayfs',
  'overlay',
]);

function assertSupportedLocalFilesystem(path: string): void {
  let fsType: string;
  try {
    fsType = execFileSync('stat', ['-f', '-c', '%T', path], {
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'C' },
    }).trim();
  } catch (error) {
    throw new Error(`could not verify capture filesystem for ${path}: ${errorMessage(error)}`);
  }
  if (!SUPPORTED_LOCAL_FILESYSTEMS.has(fsType)) {
    throw new Error(`refusing capture replacement on unsupported filesystem '${fsType}': ${path}`);
  }
}

function assertBasicAccessOnly(path: string): void {
  assertSupportedLocalFilesystem(path);
  let listing: string;
  try {
    listing = execFileSync('getfacl', ['-cp', path], {
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'C' },
    });
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { stderr?: unknown };
    if (failure.code === 'ENOENT') {
      throw new Error(
        `refusing capture replacement: cannot verify ACL support (getfacl unavailable; install the Debian acl package)`,
      );
    }
    throw new Error(`could not verify effective access for capture ${path}: ${errorMessage(error)}`);
  }
  const seen = new Set<string>();
  for (const rawLine of listing.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^(user|group|other)::[rwxXsStT-]{3}$/.exec(line);
    if (!match) {
      throw new Error(`refusing to replace capture with extended ACL: ${path}`);
    }
    seen.add(match[1] as string);
  }
  if (!seen.has('user') || !seen.has('group') || !seen.has('other')) {
    throw new Error(`refusing to replace capture with unverifiable effective access: ${path}`);
  }
}

function stageFile(file: ItemFileWrite, staged: StagedWrite[]): void {
  let info: ReturnType<typeof lstatSync> | null = null;
  try {
    info = lstatSync(file.path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const temp = join(dirname(file.path), `.${basename(file.path)}.${randomUUID()}.tmp`);
  if (info === null) {
    const fd = openSync(temp, 'wx', 0o666);
    staged.push({
      path: file.path,
      kind: 'new',
      temp,
      backup: null,
      content: file.content,
      expected: null,
      label: null,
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
  assertBasicAccessOnly(file.path);
  const label = securityLabel(file.path);
  const fd = openSync(temp, 'wx', 0o600);
  staged.push({
    path: file.path,
    kind: 'existing',
    temp,
    backup: null,
    content: file.content,
    expected: {
      dev: info.dev,
      ino: info.ino,
      uid: info.uid,
      gid: info.gid,
      mode: info.mode,
    },
    label,
    installed: false,
  });
  try {
    fchownSync(fd, info.uid, info.gid);
    fchmodSync(fd, info.mode & 0o7777);
    const tempInfo = fstatSync(fd);
    if (
      tempInfo.uid !== info.uid ||
      tempInfo.gid !== info.gid ||
      (tempInfo.mode & 0o7777) !== (info.mode & 0o7777)
    ) {
      throw new Error(`could not preserve capture access for replacement: ${file.path}`);
    }
    assertBasicAccessOnly(temp);
    assertSameSecurityLabel(file.path, label);
    assertSameSecurityLabel(temp, label);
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
  expectedRaw: ExistingRawSnapshot,
  warn: (message: string) => void = (message) => console.warn(message),
): ItemCommitResult {
  const staged: StagedWrite[] = [];
  let result: ItemCommitResult = 'stale';
  db.exec('BEGIN IMMEDIATE');
  try {
    const current = getItem(db, expected.site, expected.hash);
    const currentRawVersion = rawFileVersion(expectedRaw.path);
    if (
      current &&
      sameItemState(current, expected) &&
      currentRawVersion === expectedRaw.version
    ) {
      let parentExists = false;
      try {
        parentExists = statSync(dirname(expectedRaw.path)).isDirectory();
      } catch {
        parentExists = false;
      }
      if (!parentExists) throw new Error(`raw capture directory is missing: ${dirname(expectedRaw.path)}`);
      for (const file of files) stageFile(file, staged);
      for (const item of staged) {
        if (item.kind === 'existing') {
          const info = lstatSync(item.path);
          const exp = item.expected as NonNullable<StagedWrite['expected']>;
          if (
            !info.isFile() ||
            info.nlink !== 1 ||
            info.dev !== exp.dev ||
            info.ino !== exp.ino ||
            info.uid !== exp.uid ||
            info.gid !== exp.gid ||
            info.mode !== exp.mode
          ) {
            throw new Error(`capture access changed before replacement: ${item.path}`);
          }
          assertBasicAccessOnly(item.path);
          assertSameSecurityLabel(item.path, item.label);
          assertSameSecurityLabel(item.temp, item.label);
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

export function commitBackfillRawCapture(
  db: Db,
  expected: ItemRow,
  rawFilePath: string,
  rawStoredPath: string,
  rawContent: string,
): ItemCommitResult {
  db.exec('BEGIN IMMEDIATE');
  try {
    const current = getItem(db, expected.site, expected.hash);
    if (
      !current ||
      !sameItemState(current, expected) ||
      current.raw_path !== null
    ) {
      db.exec('ROLLBACK');
      return 'stale';
    }
    mkdirSync(dirname(rawFilePath), { recursive: true });
    writeFileSync(rawFilePath, rawContent, 'utf8');
    const updateResult = db
      .prepare('UPDATE items SET raw_path=? WHERE site=? AND hash=?')
      .run(rawStoredPath, expected.site, expected.hash);
    if (updateResult.changes !== 1) throw new Error('item changed during commit');
    db.exec('COMMIT');
    return 'updated';
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* transaction may already be closed */
    }
    throw error;
  }
}

export function commitLocalItemUpdate(
  db: Db,
  expected: ItemRow,
  expectedRaw: RawSnapshot | null,
  updates: Record<string, unknown>,
  contentFile?: { path: string; content: string },
): ItemCommitResult {
  db.exec('BEGIN IMMEDIATE');
  try {
    const current = getItem(db, expected.site, expected.hash);
    if (
      !current ||
      !sameItemState(current, expected) ||
      (expectedRaw !== null && rawFileVersion(expectedRaw.path) !== expectedRaw.version)
    ) {
      db.exec('ROLLBACK');
      return 'stale';
    }
    if (contentFile) {
      mkdirSync(dirname(contentFile.path), { recursive: true });
      writeFileSync(contentFile.path, contentFile.content, 'utf8');
    }
    const keys = Object.keys(updates);
    if (keys.length > 0) {
      const setSql = keys.map((k) => `${k}=@${k}`).join(', ');
      const updateResult = db
        .prepare(`UPDATE items SET ${setSql} WHERE site=@site AND hash=@hash`)
        .run({ site: expected.site, hash: expected.hash, ...updates });
      if (updateResult.changes !== 1) throw new Error('item changed during commit');
    }
    db.exec('COMMIT');
    return 'updated';
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* transaction may already be closed */
    }
    throw error;
  }
}
