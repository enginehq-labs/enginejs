import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createEngine } from '../../src/engine/createEngine.js';
import { dockerAvailable, ensureDockerImage, getSharedPgPort, ensurePgDatabase, waitFor } from './helpers/dockerPostgres.js';

test('docker postgres: custom and via RLS rules limit reads and writes', async (t) => {
  if (!dockerAvailable()) return t.skip('Docker not available');

  const image = process.env.ENGINEJS_TEST_PG_IMAGE || 'postgres:16-alpine';
  if (!ensureDockerImage(image)) {
    return t.skip(`Docker image not available: ${image} (pre-pull it, or set ENGINEJS_DOCKER_PULL=1)`);
  }

  const password = 'enginejs';
  const dbName = 'enginejs_rls_custom';
  const port = getSharedPgPort(image, password);
  const url = `postgres://postgres:${password}@127.0.0.1:${port}/${dbName}`;

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'enginejs-rls-custom-'));
  const modelsDir = path.join(root, 'models');
  const metaDir = path.join(root, 'meta');
  fs.mkdirSync(modelsDir, { recursive: true });
  fs.mkdirSync(metaDir, { recursive: true });
  const id = { type: 'int', primary: true, autoIncrement: true };
  const all = ['member'];
  const write = (dir: string, name: string, spec: unknown) =>
    fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify({ [name]: spec }));
  write(metaDir, 'dsl', { fields: { id, hash: { type: 'string' }, dsl: { type: 'jsonb' } }, access: {} });
  write(metaDir, 'workflow_events_outbox', {
    fields: { id, model: { type: 'string' }, action: { type: 'string' }, status: { type: 'string' } },
    access: {},
  });
  write(modelsDir, 'project', { fields: { id, owner: { type: 'int' } }, access: { read: all, create: all, update: all, delete: all } });
  write(modelsDir, 'task', { fields: { id, project_id: { type: 'int' } }, access: { read: all, create: all, update: all, delete: all } });
  const viaProject = {
    subject: 'user',
    via: [{ fromModel: 'task', fromField: 'project_id', toModel: 'project', toField: 'id' }],
  };
  write(modelsDir, 'note', {
    fields: { id, title: { type: 'string' }, team: { type: 'string' } },
    access: { read: all, create: all, update: all, delete: all },
  });

  write(modelsDir, 'memo', {
    fields: { id, owner: { type: 'int' }, org: { type: 'int' }, body: { type: 'string' } },
    access: { read: all, create: all, update: all, delete: all },
  });
  const owner = { subject: 'user', field: 'owner' };
  const ownerOrOrg = { anyOf: [owner, { subject: 'org', field: 'org' }] };

  const myTeams = { custom: 'myTeams' };
  const engine = createEngine({
    app: { name: 't', env: 'test' },
    db: { url },
    dsl: { fragments: { modelsDir, metaDir } },
    auth: { jwt: { accessSecret: 'x'.repeat(32), accessTtl: '1h' }, sessions: { enabled: false, refreshTtlDays: 30, refreshRotate: true } },
    acl: {},
    rls: { subjects: {}, policies: { note: { list: myTeams, read: myTeams, create: myTeams, update: myTeams, delete: myTeams }, task: { update: viaProject }, memo: { create: ownerOrOrg, update: ownerOrOrg } } },
  });
  engine.services.register('rls.custom.myTeams', 'singleton', () => ({ actor }: any) => ({
    in: { field: 'team', values: actor.claims.teams },
  }));

  ensurePgDatabase(dbName);
  await waitFor(() => engine.init(), 30_000);
  const services = engine.services;
  const db = services.resolve<any>('db', { scope: 'singleton' });
  t.after(() => db.close());
  // A new container restarts Postgres once. Wait until it accepts TCP connections.
  await waitFor(() => db.authenticate(), 30_000);
  await db.sync({ force: true });
  const notes = services.resolve<any>('orm', { scope: 'singleton' }).models.note;
  await notes.bulkCreate([{ title: 'a', team: 'red' }, { title: 'b', team: 'blue' }]);

  const crud = services.resolve<any>('crudService', { scope: 'singleton' });
  const actor = { isAuthenticated: true, roles: ['member'], claims: { teams: ['red'] }, subjects: {} };
  const titles = async () => (await notes.findAll({ order: [['id', 'ASC']], raw: true })).map((n: any) => `${n.title}:${n.team}`);
  const args = { actor, modelKey: 'note' };

  assert.deepEqual((await crud.list(args)).rows.map((r: any) => r.title), ['a']);
  await assert.rejects(crud.read({ ...args, id: 2 }), /Not found/);
  await assert.rejects(crud.update({ ...args, id: 2, values: { title: 'z' } }), /Not found/);
  await assert.rejects(crud.delete({ ...args, id: 2 }), /Not found/);
  await assert.rejects(crud.create({ ...args, values: { title: 'c', team: 'blue' } }), /RLS write guard/);
  await assert.rejects(crud.update({ ...args, id: 1, values: { team: 'blue' } }), /RLS write guard/);
  assert.deepEqual(await titles(), ['a:red', 'b:blue']);

  // A workflow db.update step obeys the rule for the old row and for the new row.
  const runner = services.resolve<any>('workflowRunner', { scope: 'singleton' });
  const step = (set: Record<string, unknown>, idValue: number) =>
    (runner as any).runStep(
      { op: 'db.update', model: 'note', where: { field: 'id', value: idValue }, set },
      { event: {}, actor },
    );
  await assert.rejects(step({ title: 'z' }, 2), /updated 0 rows/);
  await assert.rejects(step({ team: 'blue' }, 1), /RLS write guard/);
  assert.deepEqual(await titles(), ['a:red', 'b:blue']);
  await step({ title: 'a2' }, 1);
  assert.deepEqual(await titles(), ['a2:red', 'b:blue']);

  // A db.update step cannot move a row out of a via rule scope.
  const { project, task } = services.resolve<any>('orm', { scope: 'singleton' }).models;
  await project.bulkCreate([{}, {}]);
  await task.create({ project_id: 1 });
  const user = { type: 'user', model: 'user', id: 1 };
  await assert.rejects(
    (runner as any).runStep(
      { op: 'db.update', model: 'task', where: { field: 'id', value: 1 }, set: { project_id: 2 } },
      { event: {}, actor: { ...actor, subjects: { user } } },
    ),
    /RLS write guard/,
  );
  assert.equal((await task.findByPk(1, { raw: true })).project_id, 1);

  // A built-in auth token has a string subject id. The column is a number. (#48)
  const memo = { actor: { ...actor, subjects: { user: { ...user, id: '5' }, org: { type: 'org', model: 'org', id: '9' } } }, modelKey: 'memo' };
  const memos = services.resolve<any>('orm', { scope: 'singleton' }).models.memo;
  await crud.create({ ...memo, values: { owner: 5, body: 'a' } });
  await crud.create({ ...memo, values: { org: 9, body: 'b' } });
  await crud.update({ ...memo, id: 1, values: { owner: 5, body: 'a2' } });
  for (const values of [{ owner: 6 }, { owner: null }, { owner: [5] }, { owner: '05' }]) {
    await assert.rejects(crud.create({ ...memo, values }), /RLS write guard/, JSON.stringify(values));
    await assert.rejects(crud.update({ ...memo, id: 1, values }), /RLS write guard/, JSON.stringify(values));
  }
  // A row without an owner is out of the scope of the rule.
  await assert.rejects(crud.create({ ...memo, values: { body: 'none' } }), /RLS write guard/);
  assert.equal(await memos.count(), 2);
  // A db.update step needs a row that matches each subject field of the rule.
  await crud.update({ ...memo, id: 1, values: { org: 9 } });
  await (runner as any).runStep(
    { op: 'db.update', model: 'memo', where: { field: 'id', value: 1 }, set: { owner: 5 } },
    { event: {}, actor: memo.actor },
  );
});
