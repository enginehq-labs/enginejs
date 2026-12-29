import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createEngine } from '../../src/engine/createEngine.js';
import { dockerAvailable, ensureDockerImage, getSharedPgPort, ensurePgDatabase, waitFor } from './helpers/dockerPostgres.js';

test('docker postgres: deleted rows need the delete right, and a partial RLS policy denies', async (t) => {
  if (!dockerAvailable()) return t.skip('Docker not available');

  const image = process.env.ENGINEJS_TEST_PG_IMAGE || 'postgres:16-alpine';
  if (!ensureDockerImage(image)) {
    return t.skip(`Docker image not available: ${image} (pre-pull it, or set ENGINEJS_DOCKER_PULL=1)`);
  }

  const password = 'enginejs';
  const dbName = 'enginejs_deleted_rows';
  const port = getSharedPgPort(image, password);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'enginejs-deleted-rows-'));
  const modelsDir = path.join(root, 'models');
  const metaDir = path.join(root, 'meta');
  fs.mkdirSync(modelsDir, { recursive: true });
  fs.mkdirSync(metaDir, { recursive: true });
  const id = { type: 'int', primary: true, autoIncrement: true };
  const access = { read: ['member', 'admin'], create: ['member', 'admin'], update: ['member', 'admin'], delete: ['admin'] };
  const write = (dir: string, name: string, spec: unknown) =>
    fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify({ [name]: spec }));
  write(metaDir, 'dsl', { fields: { id, hash: { type: 'string' }, dsl: { type: 'jsonb' } }, access: {} });
  write(modelsDir, 'author', { fields: { id, name: { type: 'string' } }, access });
  write(modelsDir, 'post', { fields: { id, title: { type: 'string' }, author_id: { type: 'int', source: 'author', sourceid: 'id', as: 'author' } }, access });
  write(modelsDir, 'memo', { fields: { id, owner: { type: 'int' } }, access });

  const owner = { subject: 'user', field: 'owner' };
  const engine = createEngine({
    app: { name: 't', env: 'test' },
    db: { url: `postgres://postgres:${password}@127.0.0.1:${port}/${dbName}` },
    dsl: { fragments: { modelsDir, metaDir } },
    auth: { jwt: { accessSecret: 'x'.repeat(32), accessTtl: '1h' }, sessions: { enabled: false, refreshTtlDays: 30, refreshRotate: true } },
    acl: {},
    rls: { subjects: {}, policies: { memo: { list: owner } } },
  });

  ensurePgDatabase(dbName);
  await waitFor(() => engine.init(), 30_000);
  const services = engine.services;
  const db = services.resolve<any>('db', { scope: 'singleton' });
  t.after(() => db.close());
  await waitFor(() => db.authenticate(), 30_000);
  await db.sync({ force: true });
  const { author, post, memo } = services.resolve<any>('orm', { scope: 'singleton' }).models;
  await author.bulkCreate([{ name: 'gone', deleted: true }]);
  await post.bulkCreate([{ title: 'live', author_id: 1 }, { title: 'dead', author_id: 1, deleted: true }]);
  await memo.create({ owner: 1 });

  const crud = services.resolve<any>('crudService', { scope: 'singleton' });
  const actorWith = (role: string) => ({ isAuthenticated: true, roles: [role], claims: {}, subjects: { user: { type: 'user', model: 'user', id: 1 } } });
  const member = { actor: actorWith('member'), modelKey: 'post' };
  const admin = { actor: actorWith('admin'), modelKey: 'post' };

  // Deleted rows (#49)
  await assert.rejects(crud.list({ ...member, query: { includeDeleted: '1' } }), /delete right/);
  await assert.rejects(crud.read({ ...member, id: 2, query: { includeDeleted: '1' } }), /delete right/);
  assert.equal((await crud.list({ ...admin, query: { includeDeleted: '1' } })).rows.length, 2);
  assert.equal((await crud.read({ ...admin, id: 2, query: { includeDeleted: '1' } })).title, 'dead');
  // A joined record that is deleted follows the same rule, also with includeArchived.
  for (const query of [{ includeDepth: 1, includeArchived: '1' }, { includeDepth: 1 }]) {
    assert.equal((await crud.read({ ...member, id: 1, query })).author ?? null, null, JSON.stringify(query));
  }
  assert.equal((await crud.read({ ...admin, id: 1, query: { includeDepth: 1, includeDeleted: '1' } })).author.name, 'gone');

  // A policy with some actions denies the others (#50)
  const own = { actor: actorWith('admin'), modelKey: 'memo' };
  assert.equal((await crud.list(own)).rows.length, 1);
  await assert.rejects(crud.read({ ...own, id: 1 }), /RLS denied/);
  await assert.rejects(crud.create({ ...own, values: { owner: 1 } }), /RLS denied/);
  await assert.rejects(crud.update({ ...own, id: 1, values: { owner: 1 } }), /RLS denied/);
  await assert.rejects(crud.delete({ ...own, id: 1 }), /RLS denied/);
});
