import test from 'node:test';
import assert from 'node:assert/strict';

import { AclEngine } from '../../src/acl/engine.js';
import { validateAccessRules } from '../../src/acl/validate.js';

const actor = (...roles: string[]) => ({ isAuthenticated: true, subjects: {}, roles, claims: {} });
const modelSpec = {
  fields: {
    id: { type: 'int', primary: true },
    salary: { type: 'int', access: { read: ['hr'] } },
    boss_id: { type: 'int', source: 'user', sourceid: 'id', as: 'boss', access: { read: [] } },
  },
};
const row = { id: 1, salary: 5, boss_id: 2, boss_id_auto_name: 'B', boss: { id: 2 } };

test('AclEngine.pruneRead: removes each field that the actor cannot read, and its relation', () => {
  const acl = new AclEngine();
  assert.deepEqual(acl.pruneRead({ actor: actor('member'), modelSpec, row }), { id: 1 });
  assert.deepEqual(acl.pruneRead({ actor: actor('hr'), modelSpec, row }), { id: 1, salary: 5 });
});

test('AclEngine.deniedFields: an absent action follows the model, "*" allows each actor', () => {
  const acl = new AclEngine();
  const spec = { fields: { a: { access: { create: ['admin'] } }, b: { access: { update: ['*'] } }, c: {} } };
  assert.deepEqual([...acl.deniedFields(actor(), spec, 'create')], ['a']);
  assert.deepEqual([...acl.deniedFields(actor(), spec, 'update')], []);
  assert.deepEqual([...acl.deniedFields(actor('admin'), spec, 'create')], []);
});

test('validateAccessRules: rejects a rule that the engine would ignore or that would leak', () => {
  const model = (extra: object, fields: object = {}) => ({
    user: { fields: { id: { type: 'int', primary: true }, name: { type: 'string' }, ...fields }, ...extra },
  });
  const check = (dsl: object) => () => validateAccessRules(dsl as any);

  assert.throws(check(model({ access: { fields: {} } })), /user\.access: unknown key fields/);
  assert.throws(check(model({ access: { read: 'admin' } })), /user\.access\.read/);
  assert.throws(check(model({}, { x: { access: { delete: [] } } })), /user\.x\.access: unknown key delete/);
  assert.throws(check(model({}, { x: { access: { read: 'admin' } } })), /user\.x\.access\.read/);
  assert.throws(check(model({}, { id: { type: 'int', primary: true, access: { read: [] } } })), /primary key/);
  assert.throws(check(model({}, { auto_name: { access: { read: [] } } })), /auto_name/);
  assert.throws(check(model({ auto_name: ['name'] }, { name: { access: { read: ['admin'] } } })), /auto_name/);
  check(model({ access: { read: ['*'] }, auto_name: ['name'] }, { x: { access: { read: [], create: ['a'], update: [] } } }))();
});
