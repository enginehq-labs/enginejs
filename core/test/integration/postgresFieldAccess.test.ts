import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createEngine } from '../../src/engine/createEngine.js';
import { dockerAvailable, ensureDockerImage, getSharedPgPort, ensurePgDatabase, waitFor } from './helpers/dockerPostgres.js';

test('docker postgres: field rules limit responses, queries and writes', async (t) => {
  if (!dockerAvailable()) return t.skip('Docker not available');

  const image = process.env.ENGINEJS_TEST_PG_IMAGE || 'postgres:16-alpine';
  if (!ensureDockerImage(image)) {
    return t.skip(`Docker image not available: ${image} (pre-pull it, or set ENGINEJS_DOCKER_PULL=1)`);
  }

  const password = 'enginejs';
  const dbName = 'enginejs_field_access';
  const port = getSharedPgPort(image, password);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'enginejs-field-access-'));
  const modelsDir = path.join(root, 'models');
  const metaDir = path.join(root, 'meta');
  fs.mkdirSync(modelsDir, { recursive: true });
  fs.mkdirSync(metaDir, { recursive: true });
  const id = { type: 'int', primary: true, autoIncrement: true };
  const string = { type: 'string' };
  const access = { read: ['member', 'hr'], create: ['member', 'hr'], update: ['member', 'hr'], delete: ['member', 'hr'] };
  const hr = { read: ['hr'], create: ['hr'], update: ['hr'] };
  const write = (dir: string, name: string, spec: unknown) =>
    fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify({ [name]: spec }));

  write(metaDir, 'dsl', { fields: { id, hash: string, dsl: { type: 'jsonb' } }, access: {} });
  write(metaDir, 'workflow_events_outbox', {
    fields: { id, model: string, action: string, status: string, after: { type: 'jsonb' } },
    access: {},
  });
  write(modelsDir, 'user', {
    auto_name: ['email'],
    fields: {
      id,
      email: { type: 'string', canfind: true },
      salary: { type: 'int', access: hr },
      pin: { type: 'string', columnName: 'pin_code', canfind: true, access: { read: [] } },
    },
    ui: { sort: ['-salary'] },
    access,
  });
  write(modelsDir, 'post', {
    fields: {
      id,
      title: string,
      author_id: { type: 'int', source: 'user', sourceid: 'id', as: 'author' },
      reviewer_id: { type: 'int', source: 'user', sourceid: 'id', as: 'reviewer', access: hr },
    },
    access,
  });

  const engine = createEngine({
    app: { name: 't', env: 'test' },
    db: { url: `postgres://postgres:${password}@127.0.0.1:${port}/${dbName}` },
    dsl: { fragments: { modelsDir, metaDir } },
    auth: { jwt: { accessSecret: 'x'.repeat(32), accessTtl: '1h' }, sessions: { enabled: false, refreshTtlDays: 30, refreshRotate: true } },
    acl: {},
    rls: { subjects: {}, policies: {} },
  });

  ensurePgDatabase(dbName);
  await waitFor(() => engine.init(), 30_000);
  const services = engine.services;
  const db = services.resolve<any>('db', { scope: 'singleton' });
  t.after(() => db.close());
  // A new container restarts Postgres once. Wait until it accepts TCP connections.
  await waitFor(() => db.authenticate(), 30_000);
  await db.sync({ force: true });
  const crud = services.resolve<any>('crudService', { scope: 'singleton' });
  const actorWith = (role: string) => ({ isAuthenticated: true, roles: [role], claims: {}, subjects: {} });
  const member = actorWith('member');
  const boss = actorWith('hr');
  const users = services.resolve<any>('orm', { scope: 'singleton' }).models.user;
  await users.create({ email: 'a@x', auto_name: 'a@x', salary: 100, pin: '1111' });
  await users.create({ email: 'b@x', auto_name: 'b@x', salary: 900, pin: '2222' });
  await crud.create({ actor: boss, modelKey: 'post', values: { title: 'p', author_id: 1, reviewer_id: 2 } });

  const user = { actor: member, modelKey: 'user' };
  const post = { actor: member, modelKey: 'post' };
  const hidden = (row: any, ...keys: string[]) => keys.forEach((k) => assert.equal(k in row, false, `${k} is visible`));

  // Responses
  hidden(await crud.read({ ...user, id: 1 }), 'salary', 'pin');
  for (const row of (await crud.list(user)).rows) hidden(row, 'salary', 'pin');
  for (const row of (await crud.list({ ...user, options: { runResponsePipeline: false } })).rows) hidden(row, 'salary', 'pin');
  const boss1 = await crud.read({ ...user, actor: boss, id: 1 });
  assert.equal(boss1.salary, 100);
  hidden(boss1, 'pin');
  const flat = await crud.read({ ...post, id: 1 });
  hidden(flat, 'reviewer_id', 'reviewer_id_auto_name');
  assert.equal(flat.author_id_auto_name, 'a@x');
  for (const options of [undefined, { runPipelines: false }]) {
    const deep = await crud.read({ ...post, id: 1, query: { includeDepth: 1 }, options });
    hidden(deep, 'reviewer_id', 'reviewer');
    hidden(deep.author, 'salary', 'pin');
  }
  const bypass = await crud.read({ ...user, id: 1, options: { bypassAclRls: true } });
  assert.equal(bypass.pin, '1111');

  // Queries
  for (const query of [{ filters: 'salary:>500' }, { filters: 'pin:2222' }, { filters: 'pin_code:2222' }, { sort: 'salary' }, { sort: '-pin_code' }]) {
    await assert.rejects(crud.list({ ...user, query }), /Field access denied/, JSON.stringify(query));
  }
  assert.equal((await crud.list({ ...user, query: { find: '2222' } })).rows.length, 0);
  assert.equal((await crud.list({ ...user, actor: boss, query: { filters: 'salary:>500' } })).rows.length, 1);
  // The default sort of the model is on salary. It does not order the rows for a member.
  assert.deepEqual((await crud.list(user)).rows.map((r: any) => r.id), [2, 1]);

  // Writes
  await assert.rejects(crud.create({ ...user, values: { email: 'c@x', salary: 1 } }), /Field access denied/);
  await assert.rejects(crud.update({ ...user, id: 1, values: { salary: 1 } }), /Field access denied/);
  await assert.rejects(crud.update({ ...post, id: 1, values: { reviewer_id: 1 } }), /Field access denied/);
  hidden(await crud.create({ ...user, values: { email: 'c@x' } }), 'salary', 'pin');
  hidden(await crud.update({ ...user, id: 1, values: { email: 'a2@x' } }), 'salary', 'pin');
  const runner = services.resolve<any>('workflowRunner', { scope: 'singleton' });
  await assert.rejects(
    (runner as any).runStep(
      { op: 'db.update', model: 'user', where: { field: 'id', value: 1 }, set: { salary: 1 } },
      { event: {}, actor: member },
    ),
    /Field access denied/,
  );
  assert.equal((await users.findByPk(1, { raw: true })).salary, 100);
  // Only a delete sets the delete columns (#43).
  for (const values of [{ deleted: true }, { deleted: 'yes' }, { deleted: null }, { deleted_at: new Date() }]) {
    await assert.rejects(crud.update({ ...user, id: 1, values }), /Only a delete can set/, JSON.stringify(values));
    await assert.rejects(crud.create({ ...user, values: { email: 'd@x', ...values } }), /Only a delete can set/);
  }
  assert.equal((await users.findByPk(1, { raw: true })).deleted, false);
  // A client that sends a record back with its stored values still works.
  await crud.update({ ...user, id: 1, values: { email: 'a3@x', deleted: false, deleted_at: null } });
  hidden(await crud.delete({ ...user, id: 1 }), 'salary', 'pin');
});
