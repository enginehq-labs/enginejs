import test from 'node:test';
import assert from 'node:assert/strict';

import { WorkflowRunner, retryPolicy } from '../../src/workflows/runner.js';
import { DefaultServiceRegistry } from '../../src/services/DefaultServiceRegistry.js';

/**
 * An in-memory stand-in for the outbox model. It supports the calls that the runner
 * makes: findAll for due pending rows, findOne by id, and update by id (and status).
 */
function fakeOutbox(opts: { stateColumn?: boolean } = {}) {
  const rows: Array<Record<string, any>> = [];
  const rawAttributes: Record<string, unknown> = {
    id: {},
    model: {},
    action: {},
    before: {},
    after: {},
    status: {},
    attempts: {},
    next_run_at: {},
    updated_at: {},
  };
  if (opts.stateColumn !== false) rawAttributes.workflow_state = {};
  const model = {
    rawAttributes,
    findAll: async () => {
      const now = Date.now();
      return rows
        .filter((r) => r.status === 'pending' && (r.next_run_at == null || new Date(r.next_run_at).getTime() <= now))
        .map((r) => ({ ...r }));
    },
    findOne: async ({ where }: any) => {
      const r = rows.find((x) => x.id === where.id);
      return r ? JSON.parse(JSON.stringify(r)) : null;
    },
    update: async (values: any, { where }: any) => {
      let count = 0;
      for (const r of rows) {
        if (r.id !== where.id) continue;
        if (where.status && r.status !== where.status) continue;
        Object.assign(r, JSON.parse(JSON.stringify(values)));
        count++;
      }
      return [count];
    },
  };
  function add(row: Record<string, any>): Record<string, any> {
    const r: Record<string, any> = { id: rows.length + 1, before: null, status: 'pending', attempts: 0, next_run_at: null, ...row };
    rows.push(r);
    return r;
  }
  return { model, rows, add };
}

function fakeRegistry(specs: Record<string, any>) {
  return {
    list: () => Object.keys(specs),
    get: (name: string) => specs[name] ?? null,
    register: (name: string, spec: any) => {
      specs[name] = spec;
    },
  } as any;
}

const silentLogger = { info() {}, warn() {}, error() {}, debug() {} } as any;

function buildRunner(args: { specs: Record<string, any>; steps: Record<string, (ctx: any) => any>; stateColumn?: boolean; logger?: any }) {
  const outbox = fakeOutbox({ stateColumn: args.stateColumn ?? true });
  const services = new DefaultServiceRegistry();
  for (const [name, fn] of Object.entries(args.steps)) {
    services.register(`workflows.step.${name}`, 'job', () => fn);
  }
  const runner = new WorkflowRunner({
    sequelize: {} as any,
    outboxModel: outbox.model as any,
    models: {},
    workflows: fakeRegistry(args.specs),
    services,
    logger: args.logger ?? silentLogger,
  });
  return { runner, outbox, services };
}

const onCreate = [{ type: 'model', model: 'order', actions: ['create'] }];

test('WorkflowRunner: a retry runs only the workflow that failed', async () => {
  let aRuns = 0;
  let bRuns = 0;
  const { runner, outbox } = buildRunner({
    specs: {
      a: { triggers: onCreate, steps: [{ op: 'custom', name: 'a' }] },
      b: { triggers: onCreate, steps: [{ op: 'custom', name: 'b' }], retry: { maxAttempts: 3, baseDelayMs: 0 } },
    },
    steps: {
      a: () => {
        aRuns++;
      },
      b: () => {
        bRuns++;
        if (bRuns === 1) throw new Error('temporary');
      },
    },
  });
  const evt = outbox.add({ model: 'order', action: 'create', after: { id: 1 } });

  const r1 = await runner.runOnce();
  assert.deepEqual(r1, { claimed: 1, processed: 0 });
  assert.equal(evt.status, 'pending');
  assert.equal(evt.workflow_state.a.status, 'done');
  assert.equal(evt.workflow_state.b.status, 'pending');
  assert.equal(evt.workflow_state.b.attempts, 1);

  const r2 = await runner.runOnce();
  assert.deepEqual(r2, { claimed: 1, processed: 1 });
  assert.equal(aRuns, 1, 'the workflow that succeeded must not run again');
  assert.equal(bRuns, 2);
  assert.equal(evt.status, 'done');
  assert.equal(evt.workflow_state.b.status, 'done');
});

test('WorkflowRunner: the workflow retry.maxAttempts sets the attempt limit', async () => {
  let runs = 0;
  const { runner, outbox } = buildRunner({
    specs: {
      flaky: { triggers: onCreate, steps: [{ op: 'custom', name: 'flaky' }], retry: { maxAttempts: 2, baseDelayMs: 0 } },
    },
    steps: {
      flaky: () => {
        runs++;
        throw new Error('down');
      },
    },
  });
  const evt = outbox.add({ model: 'order', action: 'create', after: { id: 1 } });

  await runner.runOnce();
  assert.equal(evt.status, 'pending');
  await runner.runOnce();
  assert.equal(evt.status, 'failed');
  assert.equal(evt.workflow_state.flaky.status, 'failed');
  assert.equal(evt.workflow_state.flaky.attempts, 2);
  assert.equal(evt.workflow_state.flaky.error, 'down');

  await runner.runOnce();
  assert.equal(runs, 2, 'a failed event does not run again');
});

test('WorkflowRunner: retry.maxAttempts 0 gives one attempt and no retry', async () => {
  const { runner, outbox } = buildRunner({
    specs: {
      once: { triggers: onCreate, steps: [{ op: 'custom', name: 'once' }], retry: { maxAttempts: 0 } },
    },
    steps: {
      once: () => {
        throw new Error('no');
      },
    },
  });
  const evt = outbox.add({ model: 'order', action: 'create', after: { id: 1 } });

  await runner.runOnce();
  assert.equal(evt.status, 'failed');
  assert.equal(evt.attempts, 1);
});

test('WorkflowRunner: the workflow retry delays set next_run_at', async () => {
  const { runner, outbox } = buildRunner({
    specs: {
      slow: { triggers: onCreate, steps: [{ op: 'custom', name: 'slow' }], retry: { maxAttempts: 5, baseDelayMs: 30_000, maxDelayMs: 30_000 } },
    },
    steps: {
      slow: () => {
        throw new Error('later');
      },
    },
  });
  const evt = outbox.add({ model: 'order', action: 'create', after: { id: 1 } });

  const before = Date.now();
  await runner.runOnce();
  const next = new Date(evt.next_run_at).getTime();
  assert.ok(next >= before + 30_000, 'next_run_at uses retry.baseDelayMs');
  assert.ok(next <= Date.now() + 30_000, 'next_run_at is capped by retry.maxDelayMs');

  const r = await runner.runOnce();
  assert.equal(r.claimed, 0, 'the event is not due yet');
});

test('WorkflowRunner: one failed workflow and one done workflow give a failed event', async () => {
  let okRuns = 0;
  const { runner, outbox } = buildRunner({
    specs: {
      ok: { triggers: onCreate, steps: [{ op: 'custom', name: 'ok' }] },
      bad: { triggers: onCreate, steps: [{ op: 'custom', name: 'bad' }], retry: { maxAttempts: 1 } },
    },
    steps: {
      ok: () => {
        okRuns++;
      },
      bad: () => {
        throw new Error('broken');
      },
    },
  });
  const evt = outbox.add({ model: 'order', action: 'create', after: { id: 1 } });

  await runner.runOnce();
  assert.equal(evt.status, 'failed');
  assert.equal(evt.workflow_state.ok.status, 'done');
  assert.equal(evt.workflow_state.bad.status, 'failed');
  assert.equal(okRuns, 1);
});

test('WorkflowRunner: an event that a replayer requeued skips the workflows that are done', async () => {
  let aRuns = 0;
  let bRuns = 0;
  const { runner, outbox } = buildRunner({
    specs: {
      a: { triggers: onCreate, steps: [{ op: 'custom', name: 'a' }] },
      b: { triggers: onCreate, steps: [{ op: 'custom', name: 'b' }] },
    },
    steps: {
      a: () => {
        aRuns++;
      },
      b: () => {
        bRuns++;
      },
    },
  });
  // A worker stopped after workflow a. The replayer then set the event back to pending.
  outbox.add({
    model: 'order',
    action: 'create',
    after: { id: 1 },
    workflow_state: { a: { status: 'done', attempts: 1 } },
  });

  await runner.runOnce();
  assert.equal(aRuns, 0);
  assert.equal(bRuns, 1);
});

test('WorkflowRunner: without the workflow_state field the runner warns and still honours retry', async () => {
  const warnings: string[] = [];
  const logger = { ...silentLogger, warn: (msg: string) => warnings.push(msg) };
  let runs = 0;
  const { runner, outbox } = buildRunner({
    stateColumn: false,
    logger,
    specs: {
      flaky: { triggers: onCreate, steps: [{ op: 'custom', name: 'flaky' }], retry: { maxAttempts: 2, baseDelayMs: 0 } },
    },
    steps: {
      flaky: () => {
        runs++;
        throw new Error('down');
      },
    },
  });
  const evt = outbox.add({ model: 'order', action: 'create', after: { id: 1 } });

  await runner.runOnce();
  await runner.runOnce();
  assert.equal(evt.status, 'failed');
  assert.equal(runs, 2);
  assert.equal(warnings.filter((w) => w.includes('workflow_state')).length, 1, 'the runner warns one time');
});

test('WorkflowRunner: the workflow state uses the registry key, not the display name', async () => {
  const { runner, outbox } = buildRunner({
    specs: {
      'send-invoice': { name: 'Send Invoice', triggers: onCreate, steps: [{ op: 'custom', name: 'a' }] },
    },
    steps: { a: () => {} },
  });
  const evt = outbox.add({ model: 'order', action: 'create', after: { id: 1 } });

  await runner.runOnce();
  assert.deepEqual(Object.keys(evt.workflow_state), ['send-invoice']);
  assert.equal(evt.status, 'done');
});

test('retryPolicy: the workflow retry comes first, then the runner options, then the defaults', () => {
  assert.deepEqual(retryPolicy(undefined, {}), { maxAttempts: 5, baseDelayMs: 1000, maxDelayMs: 60_000 });
  assert.deepEqual(retryPolicy(undefined, { maxAttempts: 3, baseDelayMs: 10, maxDelayMs: 20 }), { maxAttempts: 3, baseDelayMs: 10, maxDelayMs: 20 });
  assert.deepEqual(retryPolicy({ retry: { maxAttempts: 7 } }, { maxAttempts: 3, baseDelayMs: 10 }), { maxAttempts: 7, baseDelayMs: 10, maxDelayMs: 60_000 });
  assert.deepEqual(retryPolicy({ retry: { baseDelayMs: 500, maxDelayMs: 100 } }, {}), { maxAttempts: 5, baseDelayMs: 500, maxDelayMs: 500 });
});

test('WorkflowRunner: each workflow execution has its own job scope', async () => {
  const seen: Array<{ instance: unknown; context: any }> = [];
  const { runner, outbox, services } = buildRunner({
    specs: {
      a: { triggers: onCreate, steps: [{ op: 'custom', name: 'look' }, { op: 'custom', name: 'look' }] },
      b: { triggers: onCreate, steps: [{ op: 'custom', name: 'look' }] },
    },
    steps: {
      look: () => {
        const instance = services.resolve<any>('perJob', { scope: 'job' });
        seen.push({ instance, context: instance.context });
      },
    },
  });
  services.register('perJob', 'job', ({ context }) => ({ context }));
  outbox.add({ model: 'order', action: 'create', after: { id: 1 } });

  await runner.runOnce();

  assert.equal(seen.length, 3);
  assert.equal(seen[0]!.instance, seen[1]!.instance);
  assert.notEqual(seen[1]!.instance, seen[2]!.instance);
  assert.deepEqual(seen.map((s) => s.context.workflow), ['a', 'a', 'b']);
  assert.equal(seen[0]!.context.event.model, 'order');
});
