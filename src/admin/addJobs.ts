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
import { logger } from '../logger.ts';
import type { AppConfig } from '../config.ts';
import type { Db } from '../db.ts';
import { add, type AddResult } from '../add.ts';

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

// Dashboard lines can contain submitted URLs, article text and provider bodies.
// Recognize milestones, but only emit fixed labels, never any of that text.
function progressStage(line: string): string | undefined {
  if (line.startsWith('robots:')) return 'robots';
  if (line.startsWith('add: fetching index page')) return 'index-fetch';
  if (line.includes('sitemap: discovered candidates')) return 'sitemap-candidates';
  if (line.includes('sitemap: HTTP 429 — per-host backoff recorded')) return 'sitemap-throttled';
  if (line.startsWith('dry-run parse of ')) return 'candidate-parse-failed';
  if (line.startsWith('auto-extraction dry-run failed:')) return 'dry-run-failed';
  if (line.startsWith('sitemap sources:')) return 'sitemap-inventory';
  if (line.startsWith('add: checking the channel feed')) return 'channel-feed-check';
  if (line.startsWith('Registered ')) return 'registered';
}

function failureFields(message: string): { stage?: string; provider?: string; status?: number } {
  const parseFailure = 'parse failed for the first candidates: ';
  if (!message.includes(parseFailure)) return {};
  if (message.includes(`${parseFailure}Error: firecrawl /v2/scrape -> 429:`)) {
    return { stage: 'article-parse', provider: 'firecrawl', status: 429 };
  }
  return { stage: 'article-parse' };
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

  const log = logger.child({ operation: 'admin-add', jobId: randomUUID() });
  log.info({ event: 'started', force }, 'Admin add started');

  void add(db, config, url, name, {
    force,
    onLog: (line) => {
      job.log.push(line);
      if (job.log.length > JOB_LOG_MAX) {
        job.log.splice(0, job.log.length - JOB_LOG_MAX);
      }
      const stage = progressStage(line);
      if (stage) log.info({ event: 'progress', stage }, 'Admin add progress');
    },
  }).then(
    (result: AddResult) => {
      job.state = 'done';
      job.result = { site: result.site, section: result.section, newDomain: result.newDomain };
      job.finishedAt = Date.now();
      log.info({ event: 'succeeded', newDomain: result.newDomain }, 'Admin add succeeded');
    },
    (e: unknown) => {
      job.state = 'failed';
      job.error = e instanceof Error ? e.message : String(e);
      job.finishedAt = Date.now();
      log.error({ event: 'failed', ...failureFields(job.error) }, 'Admin add failed; see dashboard for details');
    },
  );
  return { status: 'started' };
}
