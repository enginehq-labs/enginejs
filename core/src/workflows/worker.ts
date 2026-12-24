import type { WorkflowRunnerOptions } from './runner.js';
import type { WorkflowSchedulerOptions } from './scheduler.js';
import type { OutboxRetentionMode } from './maintenance.js';

type Logger = {
  info: (...args: any[]) => void;
  warn: (...args: any[]) => void;
  error: (...args: any[]) => void;
};

type RunnerLike = { runOnce: (opts?: WorkflowRunnerOptions) => Promise<{ processed: number; claimed: number }> };
type SchedulerLike = { runOnce: (opts?: WorkflowSchedulerOptions) => Promise<{ intervalEmitted: number; datetimeEmitted: number }> };
type ReplayerLike = { requeueStaleProcessing: (opts?: { staleMs?: number; now?: Date }) => Promise<{ requeued: number }> };
type MaintenanceLike = {
  runOnce: (opts?: { mode?: OutboxRetentionMode; retentionDays?: number; batchLimit?: number; now?: Date }) => Promise<{ archived: number; deleted: number }>;
};

export type WorkflowWorkerOptions = {
  /** The wait in ms after a tick that claimed no event. Default 5000. */
  pollIntervalMs?: number;
  /** The time in ms between two scheduler runs. Default 60000. Set 0 to stop the scheduler. */
  schedulerIntervalMs?: number;
  /** The time in ms between two replayer runs. Default 60000. Set 0 to stop the replayer. */
  replayIntervalMs?: number;
  /** The replayer returns a `processing` event to `pending` after this time in ms. Default 300000. */
  staleMs?: number;
  /** The time in ms between two retention runs. Default 3600000. Set 0 to stop the retention job. */
  maintenanceIntervalMs?: number;
  /** The outbox retention policy. The default mode is `none`. */
  retention?: { mode?: OutboxRetentionMode; days?: number; batchLimit?: number };
  /** Options for each runner call. */
  runner?: WorkflowRunnerOptions;
  /** Options for each scheduler call. */
  scheduler?: Omit<WorkflowSchedulerOptions, 'now'>;
};

export type WorkflowWorkerTickResult = {
  claimed: number;
  processed: number;
  intervalEmitted: number;
  datetimeEmitted: number;
  requeued: number;
  archived: number;
  deleted: number;
};

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });
}

/**
 * Runs the background work of the workflow system (#10):
 *
 * - the scheduler, which emits the `interval` and `datetime` events
 * - the replayer, which returns stale `processing` events to `pending`
 * - the retention job, which archives or deletes old outbox events
 * - the runner, which runs the pending events
 *
 * Each job runs when its interval is over. An error in one job does not stop the other jobs.
 */
export class WorkflowWorker {
  private readonly last = new Map<string, number>();

  constructor(
    private readonly deps: {
      runner: RunnerLike;
      scheduler?: SchedulerLike;
      replayer?: ReplayerLike;
      maintenance?: MaintenanceLike;
      logger: Logger;
    },
    private readonly opts: WorkflowWorkerOptions = {},
  ) {}

  private due(job: string, intervalMs: number, now: Date): boolean {
    if (!(intervalMs > 0)) return false;
    const last = this.last.get(job);
    if (last != null && now.getTime() - last < intervalMs) return false;
    this.last.set(job, now.getTime());
    return true;
  }

  private async guard<T>(job: string, fn: () => Promise<T>): Promise<T | null> {
    try {
      return await fn();
    } catch (e) {
      this.deps.logger.error(`[workflow] ${job} failed`, { error: String((e as any)?.message || e) });
      return null;
    }
  }

  /** Runs one cycle: the jobs that are due, then one runner call. */
  async tick(now: Date = new Date()): Promise<WorkflowWorkerTickResult> {
    const o = this.opts;
    const out: WorkflowWorkerTickResult = { claimed: 0, processed: 0, intervalEmitted: 0, datetimeEmitted: 0, requeued: 0, archived: 0, deleted: 0 };

    const { scheduler, replayer, maintenance } = this.deps;
    if (scheduler && this.due('scheduler', o.schedulerIntervalMs ?? 60_000, now)) {
      const r = await this.guard('scheduler', () => scheduler.runOnce({ ...(o.scheduler ?? {}), now }));
      if (r) {
        out.intervalEmitted = r.intervalEmitted;
        out.datetimeEmitted = r.datetimeEmitted;
      }
    }

    if (replayer && this.due('replayer', o.replayIntervalMs ?? 60_000, now)) {
      const r = await this.guard('replayer', () => replayer.requeueStaleProcessing({ staleMs: o.staleMs ?? 5 * 60_000, now }));
      if (r) out.requeued = r.requeued;
    }

    const mode = o.retention?.mode ?? 'none';
    if (maintenance && mode !== 'none' && this.due('maintenance', o.maintenanceIntervalMs ?? 3_600_000, now)) {
      const r = await this.guard('outbox retention', () =>
        maintenance.runOnce({
          mode,
          ...(o.retention?.days != null ? { retentionDays: o.retention.days } : {}),
          ...(o.retention?.batchLimit != null ? { batchLimit: o.retention.batchLimit } : {}),
          now,
        }),
      );
      if (r) {
        out.archived = r.archived;
        out.deleted = r.deleted;
      }
    }

    const r = await this.guard('runner', () => this.deps.runner.runOnce(o.runner ?? {}));
    if (r) {
      out.claimed = r.claimed;
      out.processed = r.processed;
    }
    return out;
  }

  /** Runs `tick` in a loop until the signal aborts. */
  async run(signal?: AbortSignal): Promise<void> {
    const pollIntervalMs = this.opts.pollIntervalMs ?? 5000;
    while (!signal?.aborted) {
      const r = await this.tick(new Date());
      if (r.claimed === 0) await sleep(pollIntervalMs, signal);
    }
  }
}
