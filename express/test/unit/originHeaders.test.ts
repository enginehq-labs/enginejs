import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

import { DefaultServiceRegistry } from '@enginehq/core';

import { responseEnvelope } from '../../src/middleware/responseEnvelope.js';
import { servicesMiddleware } from '../../src/middleware/services.js';
import { createCrudRouter } from '../../src/routers/crud.js';

test('a client cannot set the origin of a workflow event (#44)', async () => {
  const events: any[] = [];
  const services = new DefaultServiceRegistry({});
  const dsl: any = { item: { fields: { id: { type: 'int', primary: true } }, access: { create: ['*'] } } };
  const config: any = { rls: { subjects: {}, policies: {} }, workflows: { enabled: true } };
  const orm: any = {
    sequelize: { Sequelize: { Op: {} }, transaction: async (run: any) => run({}) },
    models: { item: { primaryKeyAttributes: ['id'], rawAttributes: {}, create: async () => ({ id: 1 }) } },
  };
  services.register('config', 'singleton', () => config);
  services.register('dsl', 'singleton', () => dsl);
  services.register('orm', 'singleton', () => orm);
  services.register('workflowEngine', 'singleton', () => ({ emitModelEvent: async (e: any) => events.push(e) }));

  const app = express();
  app.use(express.json());
  app.use(responseEnvelope);
  app.use(servicesMiddleware(services));
  app.use('/crud', createCrudRouter({ getDsl: () => dsl, getOrm: () => orm, getConfig: () => config, services }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  try {
    const res = await fetch(`http://127.0.0.1:${(server.address() as any).port}/crud/item`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-engine-origin': 'audit',
        'x-engine-origin-chain': 'audit,notify',
        'x-engine-parent-event-id': '7',
      },
      body: '{}',
    });
    assert.equal(res.status, 201);
    assert.equal(events.length, 1);
    assert.equal(events[0].origin, 'http');
    assert.equal(events[0].originChain, undefined);
    assert.equal(events[0].parentEventId, undefined);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
