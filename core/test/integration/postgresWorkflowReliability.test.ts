import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createEngine } from '../../src/engine/createEngine.js';
import { dockerAvailable, ensureDockerImage, getSharedPgPort, ensurePgDatabase, waitFor } from './helpers/dockerPostgres.js';

/**
 * Integration tests for issue #10:
 * - the outbox event is part of the data transaction
 * - a retry runs only the workflows that are not done, with the workflow retry setting
 * - the worker runs the scheduler, the replayer and the outbox retention job
 */

const admin = { isAuthenticated: true, subjects: {}, roles: ['admin'], claims: {} };

function writeJson(file: string, value: unknown) {
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

async function setup(t: any, dbName: string, configure?: (engine: any) => void, workflowsConfig: Record<string, unknown> = {}) {
  if (!dockerAvailable()) {
    t.skip('Docker not available');
    return null;
  }
  const image = process.env.ENGINEJS_TEST_PG_IMAGE || 'postgres:16-alpine';
  if (!ensureDockerImage(image)) {
    t.skip(`Docker image not available: ${image} (pre-pull it, or set ENGINEJS_DOCKER_PULL=1)`);
    return null;
  }

  const password = 'enginejs';
  const port = getSharedPgPort(image, password);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), `${dbName}-`));
  const modelsDir = path.join(root, 'dsl', 'models');
  const metaDir = path.join(root, 'dsl', 'meta');
  fs.mkdirSync(modelsDir, { recursive: true });
  fs.mkdirSync(metaDir, { recursive: true });

  const access = { read: ['admin'], create: ['admin'], update: ['admin'], delete: ['admin'] };
  writeJson(path.join(modelsDir, 'order.json'), {
    order: {
      fields: {
        id: { type: 'int', primary: true, autoIncrement: true },
        title: { type: 'string' },
      },
      access,
    },
  });
  writeJson(path.join(metaDir, 'workflow_events_outbox.json'), {
    workflow_events_outbox: {
      fields: {
        id: { type: 'int', primary: true, autoIncrement: true },
        model: { type: 'string' },
        action: { type: 'string' },
        before: { type: 'jsonb' },
        after: { type: 'jsonb' },
        changed_fields: { type: 'jsonb' },
        origin: { type: 'string' },
        origin_chain: { type: 'jsonb' },
        parent_event_id: { type: 'string' },
        actor: { type: 'jsonb' },
        trace_id: { type: 'string' },
        status: { type: 'string', default: 'pending' },
        attempts: { type: 'int', default: 0 },
        next_run_at: { type: 'datetime' },
        workflow_state: { type: 'jsonb' },
      },
      access: {},
    },
  });
  writeJson(path.join(metaDir, 'workflow_scheduler_kv.json'), {
    workflow_scheduler_kv: {
      fields: {
        key: { type: 'string', primary: true, length: 255 },
        value: { type: 'string' },
      },
      access: {},
    },
  });
  writeJson(path.join(metaDir, 'dsl.json'), {
    dsl: {
      fields: {
        id: { type: 'int', primary: true, autoIncrement: true },
        hash: { type: 'string', length: 255 },
        dsl: { type: 'jsonb' },
      },
      access: { read: [], create: [], update: [], delete: [] },
    },
  });

  const engine = createEngine({
    app: { name: dbName, env: 'test' },
    db: { url: `postgres://postgres:${password}@127.0.0.1:${port}/${dbName}`, dialect: 'postgres' },
    dsl: { fragments: { modelsDir, metaDir } },
    auth: { jwt: { accessSecret: 'x'.repeat(32), accessTtl: '1h' } },
    acl: {},
    rls: { subjects: {}, policies: {} },
    workflows: { enabled: true, ...workflowsConfig } as any,
  });
  configure?.(engine);

  ensurePgDatabase(dbName);
  await engine.init();
  const sequelize = engine.services.resolve<any>('db', { scope: 'singleton' });
  await waitFor(() => sequelize.authenticate(), 30_000);
  await sequelize.sync({ force: true });

  const models = (engine.orm as any).models;
  return {
    engine,
    sequelize,
    Order: models.order,
    outbox: models.workflow_events_outbox,
    crud: engine.services.resolve<any>('crudService', { scope: 'singleton' }),
  };
}

test('docker postgres: a failed outbox write rolls back the CRUD change', async (t) => {
  const ctx = await setup(t, 'enginejs_wf_atomic');
  if (!ctx) return;
  const { sequelize, Order, outbox, crud } = ctx;

  // A committed row for the update and delete checks.
  const existing = await crud.create({ actor: admin, modelKey: 'order', values: { title: 'kept' } });
  assert.equal((await outbox.count()) as number, 1, 'create writes one event');

  const realCreate = outbox.create;
  outbox.create = async () => {
    throw new Error('outbox down');
  };
  try {
    await assert.rejects(crud.create({ actor: admin, modelKey: 'order', values: { title: 'lost' } }), /outbox down/);
    await assert.rejects(crud.update({ actor: admin, modelKey: 'order', id: existing.id, values: { title: 'changed' } }), /outbox down/);
    await assert.rejects(crud.delete({ actor: admin, modelKey: 'order', id: existing.id }), /outbox down/);
  } finally {
    outbox.create = realCreate;
  }

  const rows = await Order.findAll({ raw: true });
  assert.equal(rows.length, 1, 'the create rolled back');
  assert.equal(rows[0].title, 'kept', 'the update rolled back');
  assert.equal(rows[0].deleted, false, 'the delete rolled back');

  await crud.delete({ actor: admin, modelKey: 'order', id: existing.id });
  const events = await outbox.findAll({ raw: true, order: [['id', 'ASC']] });
  assert.deepEqual(events.map((e: any) => e.action), ['create', 'delete']);
  assert.ok(events[0].created_at, 'the event has created_at for the retention job');

  await sequelize.close();
});

test('docker postgres: a retry runs only the failed workflow and honours its retry setting', async (t) => {
  const runs: Record<string, number> = { notify: 0, sync: 0, broken: 0 };
  const ctx = await setup(t, 'enginejs_wf_retry', (engine) => {
    engine.registerPlugin({
      name: 'wf',
      registerServices(services: any) {
        for (const name of Object.keys(runs)) {
          services.register(`workflows.step.${name}`, 'singleton', () => async () => {
            runs[name]!++;
            if (name === 'sync' && runs.sync === 1) throw new Error('temporary');
            if (name === 'broken') throw new Error('permanent');
          });
        }
      },
      registerWorkflows(registry: any) {
        const triggers = [{ type: 'model', model: 'order', actions: ['create'] }];
        registry.register('notify', { actorMode: 'system', triggers, steps: [{ op: 'custom', name: 'notify' }] });
        registry.register('sync', { actorMode: 'system', triggers, steps: [{ op: 'custom', name: 'sync' }], retry: { maxAttempts: 3, baseDelayMs: 0 } });
        registry.register('broken', { actorMode: 'system', triggers, steps: [{ op: 'custom', name: 'broken' }], retry: { maxAttempts: 2, baseDelayMs: 0 } });
      },
    } as any);
  });
  if (!ctx) return;
  const { engine, sequelize, outbox, crud } = ctx;
  const runner = engine.services.resolve<any>('workflowRunner', { scope: 'singleton' });

  await crud.create({ actor: admin, modelKey: 'order', values: { title: 'a' } });

  await runner.runOnce();
  let evt = await outbox.findOne({ raw: true });
  assert.equal(evt.status, 'pending');
  assert.equal(evt.workflow_state.notify.status, 'done');
  assert.equal(evt.workflow_state.sync.status, 'pending');
  assert.equal(evt.workflow_state.broken.status, 'pending');

  await runner.runOnce();
  evt = await outbox.findOne({ raw: true });
  assert.equal(evt.status, 'failed', 'broken used its 2 attempts');
  assert.equal(evt.workflow_state.sync.status, 'done');
  assert.equal(evt.workflow_state.broken.status, 'failed');
  assert.equal(evt.workflow_state.broken.error, 'permanent');
  assert.deepEqual(runs, { notify: 1, sync: 2, broken: 2 });

  await sequelize.close();
});

test('docker postgres: the worker fires interval triggers, requeues stale events and applies retention', async (t) => {
  let ticks = 0;
  const ctx = await setup(
    t,
    'enginejs_wf_worker',
    (engine) => {
      engine.registerPlugin({
        name: 'wf',
        registerServices(services: any) {
          services.register('workflows.step.tick', 'singleton', () => async () => {
            ticks++;
          });
        },
        registerWorkflows(registry: any) {
          registry.register('every-5m', {
            actorMode: 'system',
            triggers: [{ type: 'interval', unit: 'minutes', value: 5 }],
            steps: [{ op: 'custom', name: 'tick' }],
          });
        },
      } as any);
    },
    { worker: { staleMs: 60_000 }, outbox: { retention: { mode: 'delete', days: 1 } } },
  );
  if (!ctx) return;
  const { engine, sequelize, outbox } = ctx;

  const now = new Date();
  const stale = await outbox.create({
    model: 'order',
    action: 'create',
    after: { id: 1 },
    changed_fields: [],
    status: 'processing',
    attempts: 0,
    created_at: now,
    updated_at: new Date(now.getTime() - 10 * 60_000),
  });
  const old = await outbox.create({
    model: 'order',
    action: 'create',
    after: { id: 2 },
    changed_fields: [],
    status: 'done',
    attempts: 0,
    created_at: new Date(now.getTime() - 3 * 86_400_000),
  });

  const worker = engine.services.resolve<any>('workflowWorker', { scope: 'singleton' });
  const r = await worker.tick(now);
  assert.equal(r.intervalEmitted, 1, 'the scheduler ran');
  assert.equal(r.requeued, 1, 'the replayer ran');
  assert.equal(r.deleted, 1, 'the retention job ran');

  // The tick emitted the interval event after the runner read the due rows, or in the same pass.
  await worker.tick(new Date(now.getTime() + 1000));
  assert.equal(ticks, 1, 'the interval workflow ran one time');

  const staleRow = await outbox.findOne({ where: { id: stale.id }, raw: true });
  assert.equal(staleRow.status, 'done');
  assert.equal(await outbox.findOne({ where: { id: old.id } }), null);

  // The next scheduler run is not due yet, so the interval does not fire again.
  const r3 = await worker.tick(new Date(now.getTime() + 2 * 60_000));
  assert.equal(r3.intervalEmitted, 0);

  await sequelize.close();
});
