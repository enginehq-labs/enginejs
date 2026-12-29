import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

import { DefaultServiceRegistry } from '@enginehq/core';

import { responseEnvelope } from '../../src/middleware/responseEnvelope.js';
import { servicesMiddleware } from '../../src/middleware/services.js';
import { createCrudRouter } from '../../src/routers/crud.js';

/** Runs one list request whose database query throws `error`. */
async function listWith(error: unknown) {
  const logged: unknown[] = [];
  const services = new DefaultServiceRegistry({});
  const dsl: any = { item: { fields: { id: { type: 'int', primary: true } }, access: { read: ['*'] } } };
  const config: any = { rls: { subjects: {}, policies: {} } };
  const orm: any = {
    sequelize: { Sequelize: { Op: { and: Symbol.for('and'), or: Symbol.for('or') } } },
    models: {
      item: {
        primaryKeyAttributes: ['id'],
        rawAttributes: {},
        findAll: async () => {
          throw error;
        },
        count: async () => 0,
      },
    },
  };
  services.register('config', 'singleton', () => config);
  services.register('dsl', 'singleton', () => dsl);
  services.register('orm', 'singleton', () => orm);
  services.register('logger', 'singleton', () => ({ error: (...a: unknown[]) => logged.push(a), info: () => {} }));

  const app = express();
  app.use(responseEnvelope);
  app.use(servicesMiddleware(services));
  app.use('/crud', createCrudRouter({ getDsl: () => dsl, getOrm: () => orm, getConfig: () => config, services }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  try {
    const res = await fetch(`http://127.0.0.1:${(server.address() as any).port}/crud/item`, {
      signal: AbortSignal.timeout(2000),
    });
    const body: any = await res.json();
    return { status: res.status, body, logged };
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

test('a unique constraint error gives 409 and no row data (#40)', async () => {
  const error = Object.assign(new Error('Validation error'), {
    name: 'SequelizeUniqueConstraintError',
    errors: [{ message: 'code must be unique', path: 'code', value: 'B', instance: { secret: 'TOP-SECRET' } }],
  });
  const { status, body } = await listWith(error);
  assert.equal(status, 409);
  assert.deepEqual(body.errors, { code: 'code must be unique' });
  assert.equal(JSON.stringify(body).includes('TOP-SECRET'), false);
});

test('an error with a string code gives 500 with a fixed message (#41)', async () => {
  const error = Object.assign(new Error('connect ECONNREFUSED 10.0.0.5:6379'), { code: 'ECONNREFUSED' });
  const { status, body, logged } = await listWith(error);
  assert.equal(status, 500);
  assert.equal(body.message, 'Internal server error');
  assert.deepEqual(body.errors, { root: 'Error' });
  assert.equal(logged.length, 1);
});

test('an error with a numeric 4xx code keeps its message and errors', async () => {
  const error = Object.assign(new Error('Too many'), { code: 429, errors: { root: 'Slow down' } });
  const { status, body } = await listWith(error);
  assert.equal(status, 429);
  assert.equal(body.message, 'Too many');
  assert.deepEqual(body.errors, { root: 'Slow down' });
});
