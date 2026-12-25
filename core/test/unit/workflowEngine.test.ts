import test from 'node:test';
import assert from 'node:assert/strict';

import { WorkflowEngine } from '../../src/workflows/engine.js';
import { InMemoryWorkflowOutboxStore, SequelizeWorkflowOutboxStore } from '../../src/workflows/outbox.js';

test('WorkflowEngine: emits event into outbox with defaults', async () => {
  const outbox = new InMemoryWorkflowOutboxStore();
  const wf = new WorkflowEngine(outbox);

  const res = await wf.emitModelEvent({
    model: 'customer',
    action: 'create',
    before: null,
    after: { id: 1, email: 'a@b.com' },
    actor: { isAuthenticated: true, subjects: {}, roles: ['admin'], claims: {}, sessionId: 's1' },
    origin: 'http',
  });

  assert.equal(res.id, 1);
  assert.equal(outbox.events.length, 1);
  const evt = outbox.events[0] as any;
  assert.equal(evt.model, 'customer');
  assert.equal(evt.action, 'create');
  assert.equal(evt.status, 'pending');
  assert.equal(evt.attempts, 0);
  assert.deepEqual(evt.actor.roles, ['admin']);
});


test('SequelizeWorkflowOutboxStore: writes in the given transaction and sets the timestamps', async () => {
  const created: Array<{ values: any; opts: any }> = [];
  const model = {
    rawAttributes: { created_at: {}, updated_at: {} },
    create: async (values: any, opts: any) => {
      created.push({ values, opts });
      return { id: 7 };
    },
  };
  const store = new SequelizeWorkflowOutboxStore(model as any);
  const tx = { id: 'tx-1' };

  const res = await store.enqueue({ model: 'm', action: 'create', before: null, after: {}, changedFields: [], status: 'pending', attempts: 0 }, { transaction: tx });

  assert.equal(res.id, 7);
  assert.equal(created[0]!.opts.transaction, tx);
  assert.ok(created[0]!.values.created_at instanceof Date, 'created_at is set for the retention job');
  assert.ok(created[0]!.values.updated_at instanceof Date, 'updated_at is set for the replayer');
});

test('WorkflowEngine: passes the transaction to the outbox store', async () => {
  const seen: unknown[] = [];
  const wf = new WorkflowEngine({
    enqueue: async (_evt, opts) => {
      seen.push(opts?.transaction);
      return { id: 1 };
    },
  });
  const tx = { id: 'tx-2' };
  await wf.emitModelEvent({ model: 'm', action: 'update', before: {}, after: {} }, { transaction: tx });
  assert.deepEqual(seen, [tx]);
});
