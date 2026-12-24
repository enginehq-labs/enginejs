import test from 'node:test';
import assert from 'node:assert/strict';

import { DefaultServiceRegistry } from '../../../src/services/DefaultServiceRegistry.js';
import { CrudService } from '../../../src/crud/service.js';
import { WorkflowEngine } from '../../../src/workflows/engine.js';
import type { DslRoot } from '../../../src/dsl/types.js';
import type { OrmInitResult } from '../../../src/orm/types.js';
import type { EngineConfig } from '../../../src/config/types.js';

/**
 * Checks that CrudService writes the workflow event in the transaction of the data
 * change (#10). The fake transaction records the order of the calls. A throw in the
 * transaction callback stands for a rollback, as in Sequelize.
 */
function buildOutboxHarness(opts: { failEnqueue?: boolean } = {}) {
  const dsl: DslRoot = {
    order: {
      fields: {
        id: { type: 'int', primary: true },
        title: { type: 'string' },
      },
      access: { read: ['admin'], create: ['admin'], update: ['admin'], delete: ['admin'] },
    } as any,
  };

  const log: string[] = [];
  let open: { id: string } | null = null;
  let seq = 0;
  const committed: string[] = [];

  const stored: Record<string, unknown> = { id: 1, title: 'a' };
  const instance = {
    get: () => ({ ...stored }),
    update: async (payload: any, o: any) => {
      log.push(`row.update tx=${o?.transaction?.id ?? 'none'}`);
      Object.assign(stored, payload);
    },
  };

  const orm: OrmInitResult = {
    sequelize: {
      transaction: async (cb: any) => {
        const t = { id: `t${++seq}` };
        open = t;
        log.push(`begin ${t.id}`);
        try {
          const r = await cb(t);
          log.push(`commit ${t.id}`);
          committed.push(t.id);
          return r;
        } catch (e) {
          log.push(`rollback ${t.id}`);
          throw e;
        } finally {
          open = null;
        }
      },
      Sequelize: { Op: { and: Symbol('and'), or: Symbol('or'), in: Symbol('in') }, literal: () => '' },
    } as any,
    models: {
      order: {
        primaryKeyAttributes: ['id'],
        rawAttributes: { id: {}, title: {}, deleted: {}, deleted_at: {} },
        associations: {},
        findOne: async () => instance,
        create: async (payload: any, o: any) => {
          log.push(`row.create tx=${o?.transaction?.id ?? 'none'}`);
          return { get: () => ({ id: 1, ...payload }) };
        },
      },
    } as any,
    junctionModels: {},
    dsl,
  };

  const events: Array<{ action: string; tx: unknown }> = [];
  const engine = new WorkflowEngine({
    enqueue: async (evt, o) => {
      const tx = (o?.transaction as any)?.id ?? 'none';
      log.push(`outbox.enqueue tx=${tx} open=${(open as any)?.id ?? 'none'}`);
      if (opts.failEnqueue) throw new Error('outbox write failed');
      events.push({ action: evt.action, tx });
      return { id: events.length };
    },
  });

  const services = new DefaultServiceRegistry();
  services.register('dsl', 'singleton', () => dsl);
  services.register('orm', 'singleton', () => orm);
  services.register('config', 'singleton', () => ({ rls: { subjects: {}, policies: {} }, workflows: { enabled: true } }) as unknown as EngineConfig);
  services.register('workflowEngine', 'singleton', () => engine);

  const actor = { isAuthenticated: true, subjects: {}, roles: ['admin'], claims: {} };
  return { service: new CrudService({ services }), log, events, committed, actor };
}

for (const bypass of [false, true]) {
  const label = bypass ? ' with bypassAclRls' : '';

  test(`CrudService: create${label} writes the event in the data transaction`, async () => {
    const { service, log, events, actor } = buildOutboxHarness();
    await service.create({ actor, modelKey: 'order', values: { title: 'x' }, options: { bypassAclRls: bypass } });
    assert.deepEqual(events, [{ action: 'create', tx: 't1' }]);
    assert.deepEqual(log, ['begin t1', 'row.create tx=t1', 'outbox.enqueue tx=t1 open=t1', 'commit t1']);
  });

  test(`CrudService: update${label} writes the event in the data transaction`, async () => {
    const { service, log, events, actor } = buildOutboxHarness();
    await service.update({ actor, modelKey: 'order', id: 1, values: { title: 'y' }, options: { bypassAclRls: bypass } });
    assert.deepEqual(events, [{ action: 'update', tx: 't1' }]);
    assert.deepEqual(log, ['begin t1', 'row.update tx=t1', 'outbox.enqueue tx=t1 open=t1', 'commit t1']);
  });

  test(`CrudService: delete${label} writes the soft delete and the event in one transaction`, async () => {
    const { service, log, events, actor } = buildOutboxHarness();
    await service.delete({ actor, modelKey: 'order', id: 1, options: { bypassAclRls: bypass } });
    assert.deepEqual(events, [{ action: 'delete', tx: 't1' }]);
    assert.deepEqual(log, ['begin t1', 'row.update tx=t1', 'outbox.enqueue tx=t1 open=t1', 'commit t1']);
  });

  test(`CrudService: a failed outbox write${label} rolls back the data change`, async () => {
    for (const op of ['create', 'update', 'delete'] as const) {
      const { service, log, committed, actor } = buildOutboxHarness({ failEnqueue: true });
      const call =
        op === 'create'
          ? service.create({ actor, modelKey: 'order', values: { title: 'x' }, options: { bypassAclRls: bypass } })
          : op === 'update'
            ? service.update({ actor, modelKey: 'order', id: 1, values: { title: 'y' }, options: { bypassAclRls: bypass } })
            : service.delete({ actor, modelKey: 'order', id: 1, options: { bypassAclRls: bypass } });
      await assert.rejects(call, /outbox write failed/, `${op} must report the outbox error`);
      assert.deepEqual(committed, [], `${op} must not commit`);
      assert.equal(log.at(-1), 'rollback t1', `${op} must roll back`);
    }
  });
}
