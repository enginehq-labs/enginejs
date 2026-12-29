import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createEngine } from '../../src/engine/createEngine.js';
import { dockerAvailable, ensureDockerImage, getSharedPgPort, ensurePgDatabase, waitFor } from './helpers/dockerPostgres.js';

test('docker postgres: a related record follows its ACL, RLS and response pipeline', async (t) => {
  if (!dockerAvailable()) return t.skip('Docker not available');

  const image = process.env.ENGINEJS_TEST_PG_IMAGE || 'postgres:16-alpine';
  if (!ensureDockerImage(image)) {
    return t.skip(`Docker image not available: ${image} (pre-pull it, or set ENGINEJS_DOCKER_PULL=1)`);
  }

  const password = 'enginejs';
  const dbName = 'enginejs_crud_include';
  const port = getSharedPgPort(image, password);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'enginejs-crud-include-'));
  const modelsDir = path.join(root, 'models');
  const metaDir = path.join(root, 'meta');
  fs.mkdirSync(modelsDir, { recursive: true });
  fs.mkdirSync(metaDir, { recursive: true });
  const id = { type: 'int', primary: true, autoIncrement: true };
  const string = { type: 'string' };
  const access = (roles: string[]) => ({ read: roles, create: roles, update: roles, delete: roles });
  const ref = (source: string, extra = {}) => ({ type: 'int', source, sourceid: 'id', ...extra });
  const write = (dir: string, name: string, spec: unknown) =>
    fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify({ [name]: spec }));
  const removeHash = [{ op: 'remove', fields: ['password_hash'] }];

  write(metaDir, 'dsl', { fields: { id, hash: string, dsl: { type: 'jsonb' } }, access: {} });
  write(modelsDir, 'user', {
    fields: { id, email: string, password_hash: string },
    access: access(['member']),
    pipelines: { read: { response: removeHash }, list: { response: removeHash } },
  });
  write(modelsDir, 'secret', { auto_name: ['text'], fields: { id, text: string }, access: access(['admin']) });
  write(modelsDir, 'team', { auto_name: ['name'], fields: { id, name: string, owner: { type: 'int' } }, access: access(['member']) });
  write(modelsDir, 'post', {
    fields: {
      id,
      title: string,
      author_id: ref('user', { as: 'author' }),
      secret_id: ref('secret', { as: 'secret' }),
      team_id: ref('team', { as: 'team' }),
      team_ids: ref('team', { multi: true }),
    },
    access: access(['member']),
  });
  write(modelsDir, 'comment', { fields: { id, post_id: ref('post', { as: 'post' }) }, access: access(['member']) });

  const own = { subject: 'user', field: 'owner' };
  const engine = createEngine({
    app: { name: 't', env: 'test' },
    db: { url: `postgres://postgres:${password}@127.0.0.1:${port}/${dbName}` },
    dsl: { fragments: { modelsDir, metaDir } },
    auth: { jwt: { accessSecret: 'x'.repeat(32), accessTtl: '1h' }, sessions: { enabled: false, refreshTtlDays: 30, refreshRotate: true } },
    acl: {},
    rls: { subjects: {}, policies: { team: { list: own, read: own } } },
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
  const system = { isAuthenticated: true, roles: [], claims: {}, subjects: {} };
  const seed = (modelKey: string, values: unknown) =>
    crud.create({ actor: system, modelKey, values, options: { bypassAclRls: true } });

  await seed('user', { email: 'b@x', password_hash: 'HASH' });
  await seed('secret', { text: 'TOP SECRET' });
  await seed('team', { name: 'mine', owner: 1 });
  await seed('team', { name: 'theirs', owner: 2 });
  await seed('team', { name: 'gone', owner: 1 });
  await seed('post', { title: 'p', author_id: 1, secret_id: 1, team_id: 2, team_ids: [1, 2, 3] });
  await seed('post', { title: 'q', author_id: 1, secret_id: 1, team_id: 1, team_ids: [1] });
  await seed('comment', { post_id: 1 });
  // Removes the link to team 3.
  await crud.update({ actor: system, modelKey: 'post', id: 1, values: { team_ids: [1, 2] }, options: { bypassAclRls: true } });

  const actor = { isAuthenticated: true, roles: ['member'], claims: {}, subjects: { user: { type: 'user', model: 'user', id: 1 } } };
  const check = (post: any) => {
    assert.equal(post.author.email, 'b@x');
    assert.equal('password_hash' in post.author, false);
    assert.equal(post.secret, null);
    assert.equal(post.team, null);
    assert.deepEqual(post.team_ids.map((x: any) => x.name), ['mine']);
  };
  const post = { actor, modelKey: 'post' };
  check(await crud.read({ ...post, id: 1, query: { includeDepth: 1 } }));
  const listed = (await crud.list({ ...post, query: { includeDepth: 1, sort: 'id' } })).rows;
  check(listed[0]);
  assert.equal(listed[1].team.name, 'mine');
  check((await crud.read({ actor, modelKey: 'comment', id: 1, query: { includeDepth: 2 } })).post);

  const flat = await crud.read({ ...post, id: 1 });
  assert.equal(flat.secret_id_auto_name, null);
  assert.equal(flat.team_id_auto_name, null);
  assert.equal((await crud.read({ ...post, id: 2 })).team_id_auto_name, 'mine');
  const updated = await crud.update({ ...post, id: 1, values: { title: 'p2' } });
  assert.equal(updated.secret_id_auto_name, null);

  // A bypass skips ACL and RLS. The response pipeline and the removed link still apply.
  const all = await crud.read({ ...post, id: 1, query: { includeDepth: 1 }, options: { bypassAclRls: true } });
  assert.equal(all.secret.text, 'TOP SECRET');
  assert.equal(all.team.name, 'theirs');
  assert.deepEqual(all.team_ids.map((x: any) => x.name).sort(), ['mine', 'theirs']);
  assert.equal('password_hash' in all.author, false);
});
