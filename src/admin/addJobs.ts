/**
 * Admin "Add feed" job registry — the background-launch state for the
 * registration form (POST /admin/add).
 *
 * The registration itself is NOT reimplemented here: every job runs the
 * shared `add()` service from src/add.ts — the exact code path `rssify add`
 * takes (robots.txt gate with its explicit force override, auto-discovery,
 * dry run, commit). This module only tracks launch state so the browser
 * never holds a long request and any submission while an add is active is
 * answered honestly ("already-running", naming the active job) instead of
 * starting a second add.
 *
 * State is in-memory (single-process server, like the admin session map):
 * at most one add runs at a time; finished jobs are kept per submitted URL
 * until the same URL is added again or the process restarts. Finished jobs
 * are bounded (MAX_JOBS) so the registry cannot grow without limit.
 */
import { randomUUID } from 'node:crypto';
import { logger, type Logger } from '../logger.ts';
import type { AppConfig } from '../config.ts';
import type { Db } from '../db.ts';
import { add, type AddEvent, type AddResult } from '../add.ts';

export type AddJobState = 'running' | 'done' | 'failed';

export interface AddJob {
  /** The submitted URL — also the registry key and the status-poll key. */
  url: string;
  state: AddJobState;
  /** Progress lines as produced by the shared add() service (capped). */
  log: string[];
  /** The AddResult identity fields, set when the add committed. */
  result: { site: string; section: string; newDomain: boolean } | null;
  /** The failure message, set when the add threw (nothing registered). */
  error: string | null;
  startedAt: number;
  finishedAt: number | null;
}

/** Progress lines retained per job (the add log is bounded in practice). */
const JOB_LOG_MAX = 500;
/** Finished jobs retained before the oldest is pruned. */
const MAX_JOBS = 50;

const jobs = new Map<string, AddJob>();

function failureFields(err: unknown): { stage?: string; provider?: string; status?: number } {
  if (!err || typeof err !== 'object') return {};
  const e = err as Record<string, unknown>;
  const out: { stage?: string; provider?: string; status?: number } = {};
  if (typeof e['stage'] === 'string') out.stage = e['stage'];
  if (typeof e['provider'] === 'string') out.provider = e['provider'];
  if (typeof e['status'] === 'number' && Number.isFinite(e['status'])) out.status = e['status'];
  return out;
}

function createBestEffortLogger(jobId: string): {
  info: (fields: Record<string, unknown>, msg: string) => void;
  error: (fields: Record<string, unknown>, msg: string) => void;
} {
  let log: Logger | undefined;
  try {
    log = logger.child({ operation: 'admin-add', jobId });
  } catch {
    log = undefined;
  }
  const write = (
    level: 'info' | 'error',
    fields: Record<string, unknown>,
    msg: string,
  ): void => {
    if (!log) return;
    try {
      log[level](fields, msg);
    } catch {
      // Telemetry must never change the add job outcome.
    }
  };
  return {
    info: (fields, msg) => write('info', fields, msg),
    error: (fields, msg) => write('error', fields, msg),
  };
}

/** The job for this exact URL, or undefined when it was never submitted. */
export function getAddJob(url: string): AddJob | undefined {
  return jobs.get(url);
}

function runningJob(): AddJob | undefined {
  for (const job of jobs.values()) {
    if (job.state === 'running') return job;
  }
  return undefined;
}

function pruneFinished(): void {
  if (jobs.size <= MAX_JOBS) return;
  // Insertion order: the oldest entries go first; running jobs are never
  // pruned (their outcome is still being reported).
  for (const [key, job] of jobs) {
    if (jobs.size <= MAX_JOBS) break;
    if (job.state !== 'running') jobs.delete(key);
  }
}

/**
 * Launch the shared add() service in the background for this URL and record
 * its progress. Returns started, or already-running with the active job's
 * URL when any add is in flight (nothing second is started). The add's
 * outcome — success identity or failure message — lands on the job for the
 * status poll; a rejection here is the job's honest failure report, never a
 * crash.
 */
export function startAdd(
  db: Db,
  config: AppConfig,
  url: string,
  name: string | undefined,
  force: boolean,
): { status: 'started' } | { status: 'already-running'; url: string } {
  const active = runningJob();
  if (active) return { status: 'already-running', url: active.url };

  const job: AddJob = {
    url,
    state: 'running',
    log: [],
    result: null,
    error: null,
    startedAt: Date.now(),
    finishedAt: null,
  };
  jobs.set(url, job);
  pruneFinished();

  const log = createBestEffortLogger(randomUUID());
  log.info({ event: 'started' }, 'Admin add started');

  void add(db, config, url, name, {
    force,
    onLog: (line) => {
      job.log.push(line);
      if (job.log.length > JOB_LOG_MAX) {
        job.log.splice(0, job.log.length - JOB_LOG_MAX);
      }
    },
    onEvent: (event: AddEvent) => {
      log.info({ event: 'progress', ...event }, 'Admin add progress');
    },
  }).then(
    (result: AddResult) => {
      job.state = 'done';
      job.result = { site: result.site, section: result.section, newDomain: result.newDomain };
      job.finishedAt = Date.now();
      log.info({ event: 'succeeded' }, 'Admin add succeeded');
    },
    (e: unknown) => {
      job.state = 'failed';
      job.error = e instanceof Error ? e.message : String(e);
      job.finishedAt = Date.now();
      log.error(
        { event: 'failed', ...failureFields(e) },
        'Admin add failed; see dashboard for details',
      );
    },
  );
  return { status: 'started' };
}
