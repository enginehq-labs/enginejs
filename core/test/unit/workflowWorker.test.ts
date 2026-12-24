import test from 'node:test';
import assert from 'node:assert/strict';

import { WorkflowWorker } from '../../src/workflows/worker.js';

const silentLogger = { info() {}, warn() {}, error() {} };

function buildWorker(opts: ConstructorParameters<typeof WorkflowWorker>[1] = {}) {
  const calls: string[] = [];
  const args: Record<string, any> = {};
  const deps = {
    runner: {
      runOnce: async () => {
        calls.push('runner');
        return { claimed: 0, processed: 0 };
      },
    },
    scheduler: {
      runOnce: async (o: any) => {
        calls.push('scheduler');
        args.scheduler = o;
        return { intervalEmitted: 1, datetimeEmitted: 2 };
      },
    },
    replayer: {
      requeueStaleProcessing: async (o: any) => {
        calls.push('replayer');
        args.replayer = o;
        return { requeued: 3 };
      },
    },
    maintenance: {
      runOnce: async (o: any) => {
        calls.push('maintenance');
        args.maintenance = o;
        return { archived: 4, deleted: 0 };
      },
    },
    logger: silentLogger,
  };
  return { worker: new WorkflowWorker(deps, opts), calls, args, deps };
}

test('WorkflowWorker: the first tick runs the scheduler, the replayer and the runner', async () => {
  const { worker, calls, args } = buildWorker({ staleMs: 1234 });
  const now = new Date('2026-01-01T00:00:00Z');

  const r = await worker.tick(now);

  assert.deepEqual(calls, ['scheduler', 'replayer', 'runner']);
  assert.equal(r.intervalEmitted, 1);
  assert.equal(r.datetimeEmitted, 2);
  assert.equal(r.requeued, 3);
  assert.equal(args.scheduler.now, now);
  assert.equal(args.replayer.staleMs, 1234);
});

test('WorkflowWorker: a job runs again only after its interval', async () => {
  const { worker, calls } = buildWorker({ schedulerIntervalMs: 60_000, replayIntervalMs: 120_000 });
  const t0 = new Date('2026-01-01T00:00:00Z').getTime();

  await worker.tick(new Date(t0));
  await worker.tick(new Date(t0 + 30_000));
  await worker.tick(new Date(t0 + 60_000));
  await worker.tick(new Date(t0 + 120_000));

  assert.equal(calls.filter((c) => c === 'scheduler').length, 3);
  assert.equal(calls.filter((c) => c === 'replayer').length, 2);
  assert.equal(calls.filter((c) => c === 'runner').length, 4, 'the runner runs on each tick');
});

test('WorkflowWorker: the retention job runs only when a retention mode is set', async () => {
  const none = buildWorker();
  await none.worker.tick(new Date());
  assert.equal(none.calls.includes('maintenance'), false);

  const archive = buildWorker({ retention: { mode: 'archive', days: 30, batchLimit: 50 } });
  const r = await archive.worker.tick(new Date());
  assert.equal(archive.calls.includes('maintenance'), true);
  assert.equal(archive.args.maintenance.mode, 'archive');
  assert.equal(archive.args.maintenance.retentionDays, 30);
  assert.equal(archive.args.maintenance.batchLimit, 50);
  assert.equal(r.archived, 4);
});

test('WorkflowWorker: an interval of 0 stops that job', async () => {
  const { worker, calls } = buildWorker({ schedulerIntervalMs: 0, replayIntervalMs: 0 });
  await worker.tick(new Date());
  assert.deepEqual(calls, ['runner']);
});

test('WorkflowWorker: an error in one job does not stop the other jobs', async () => {
  const errors: string[] = [];
  const { worker, calls, deps } = buildWorker();
  deps.scheduler.runOnce = async () => {
    calls.push('scheduler');
    throw new Error('scheduler down');
  };
  (worker as any).deps.logger = { ...silentLogger, error: (msg: string) => errors.push(msg) };

  await worker.tick(new Date());

  assert.deepEqual(calls, ['scheduler', 'replayer', 'runner']);
  assert.deepEqual(errors, ['[workflow] scheduler failed']);
});

test('WorkflowWorker: run stops when the signal aborts', async () => {
  const { worker, calls } = buildWorker({ pollIntervalMs: 10_000 });
  const controller = new AbortController();
  const done = worker.run(controller.signal);
  await new Promise((r) => setTimeout(r, 20));
  controller.abort();
  await done;
  assert.ok(calls.includes('runner'));
});
