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
import {
  add,
  addFailureDetails,
  type AddEvent,
  type AddPhase,
  type AddResult,
  type AddTerminalPhase,
} from '../add.ts';
import type { AddFailureFields } from '../backends/diagnostics.ts';

const PHASES: Record<AddPhase, [action: string, label: string]> = {
  'registration-check': ['Checking feed registration requirements', 'registration checks'],
  'robots-check': ['Checking publisher robots.txt', 'robots.txt check'],
  'index-fetch': ['Fetching the publisher listing page', 'listing page fetch'],
  'feed-profile': ['Preparing automatic feed extraction', 'feed extraction setup'],
  'dry-run-discover': ['Discovering sample articles for the dry run', 'dry-run discovery'],
  'dry-run-parse': ['Fetching and parsing sample articles', 'dry-run article parsing'],
  'sitemap-check': ['Checking available sitemap sources', 'sitemap checks'],
  'channel-resolve': ['Resolving the YouTube channel ID', 'YouTube channel resolution'],
  'channel-feed-check': ['Checking the YouTube channel feed', 'YouTube channel feed check'],
  'registration': ['Saving the feed registration', 'saving registration'],
};

const DRY_RUN_VALIDATION_LABEL = 'dry-run validation';

function phaseLabel(phase: AddTerminalPhase): string {
  return phase === 'dry-run-validation' ? DRY_RUN_VALIDATION_LABEL : PHASES[phase][1];
}

function isPhase(stage: AddEvent['stage']): stage is AddPhase {
  return Object.hasOwn(PHASES, stage);
}

function httpReason({ apiStatus, status, provider }: Pick<AddFailureFields, 'apiStatus' | 'status' | 'provider'>): string | undefined {
  const code = apiStatus ?? status;
  if (code === undefined) return;
  const source = apiStatus !== undefined ? `${provider ?? 'Fetch provider'} API` : 'Publisher';
  const category = code === 429 ? 'rate limited'
    : (code === 401 || code === 403) && apiStatus === undefined ? 'access denied'
    : code === 404 || code === 410 ? 'resource not found'
    : code >= 500 ? 'service unavailable or failing'
    : undefined;
  return `${source} returned HTTP ${code}${category ? ` (${category})` : ''}`;
}

function outcomeReason(fields: AddFailureFields): string | undefined {
  const http = httpReason(fields);
  if (fields.reason) return http ? `${fields.reason} (${http})` : fields.reason;
  return http;
}

function progressMessage(event: AddEvent): string {
  if (isPhase(event.stage)) return PHASES[event.stage][0];
  switch (event.stage) {
    case 'robots':
      switch (event.robotsStatus) {
        case 'allowed': return 'Publisher robots.txt allows crawling the requested page';
        case 'denied': return 'Publisher robots.txt disallows crawling; proceeding with the explicit override';
        case 'no-file': return 'Publisher has no robots.txt; proceeding with feed setup';
        case 'unavailable': return 'Could not check publisher robots.txt; proceeding with feed setup';
      }
    case 'sitemap-candidates': return 'Found candidate articles in the publisher sitemap';
    case 'sitemap-throttled': return 'Publisher sitemap requests were rate limited';
    case 'sitemap-cooldown': return 'Publisher sitemap cooldown from an earlier run is still active; skipping discovery';
    case 'candidate-parse-failed': {
      const reason = outcomeReason(event);
      return `Dry run could not parse a sample article${reason ? `: ${reason}` : ''}`;
    }
    case 'dry-run-failed': return 'Automatic feed extraction did not pass the dry run';
    case 'sitemap-inventory':
      if (event.sitemapInventory === 'throttled') return 'Publisher sitemap requests were rate limited during inventory; continuing registration with partial results';
      if (event.sitemapInventory === 'partial') return 'Sitemap inventory stopped early; continuing registration with partial results';
      return 'Finished reviewing sitemap sources';
    case 'provider-retry':
      if ('apiStatus' in event) {
        return `firecrawl API rate limited the request (HTTP 429); retrying in ${event.waitSeconds}s`;
      }
      return `Publisher rate limited the request (HTTP 429); cooldown planned for ${event.waitSeconds}s`;
    case 'provider-retry-failed': {
      const reason = outcomeReason(event);
      return `firecrawl request failed after retry${reason ? `: ${reason}` : ''}`;
    }
    case 'registered': return 'Feed registration saved';
  }
}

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
  let phase: AddPhase = 'registration-check';

  void add(db, config, url, name, {
    force,
    onLog: (line) => {
      job.log.push(line);
      if (job.log.length > JOB_LOG_MAX) {
        job.log.splice(0, job.log.length - JOB_LOG_MAX);
      }
    },
    onEvent: (event: AddEvent) => {
      // Retry and other observations do not replace the active operation.
      if (isPhase(event.stage)) phase = event.stage;
      log.info({ event: 'progress', ...event }, progressMessage(event));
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
      const { reason, lastSample, phase: failurePhase, ...fields } = addFailureDetails(e);
      const failedPhase = failurePhase ?? phase;
      let safeReason: string;
      if (reason) {
        if (lastSample) {
          const outcome = outcomeReason(lastSample);
          safeReason = outcome ? `${reason} (last sample: ${outcome})` : reason;
        } else {
          const outcome = outcomeReason(fields);
          safeReason = outcome && outcome !== reason ? `${reason} (${outcome})` : reason;
        }
      } else {
        safeReason = outcomeReason(fields) ?? 'unexpected error';
      }
      log.error({ event: 'failed', stage: failedPhase, ...fields, ...(lastSample ? { lastSample } : {}), reason: safeReason },
        `Admin add failed during ${phaseLabel(failedPhase)}: ${safeReason}`);
    },
  );
  return { status: 'started' };
}
