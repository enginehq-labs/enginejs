import test from 'node:test';
import assert from 'node:assert/strict';

import { RlsEngine } from '../../src/rls/engine.js';
import { RlsNotImplementedError } from '../../src/rls/errors.js';
import { validateRlsPolicies } from '../../src/rls/validate.js';
import type { RlsConfig, RlsCustomRule } from '../../src/rls/types.js';

const actor = { isAuthenticated: true, roles: [], claims: {}, subjects: { user: { type: 'user', model: 'user', id: 7 } } };

const rules: Record<string, RlsCustomRule> = {
  published: () => ({ eq: { field: 'published', value: true } }),
  nobody: () => null,
};

function engine(policies: RlsConfig['policies']) {
  return new RlsEngine({ subjects: {}, policies }, (name) => rules[name]);
}

const published = { custom: { name: 'published', where: { eq: { field: 'published', value: true } } } };

test('RLS custom: the predicate gives the filter', () => {
  const res = engine({ post: { list: { custom: 'published' } } }).scope({ actor, modelKey: 'post', action: 'list' });
  assert.deepEqual(res.where, published);
});

test('RLS custom: null denies, and anyOf ignores that branch', () => {
  const rls = engine({ post: { list: { custom: 'nobody' }, read: { anyOf: [{ custom: 'nobody' }, { custom: 'published' }] } } });
  assert.equal(rls.scope({ actor, modelKey: 'post', action: 'list' }).allow, false);
  assert.deepEqual(rls.scope({ actor, modelKey: 'post', action: 'read' }).where, published);
});

test('RLS custom: a missing predicate or an async predicate throws', () => {
  const rls = new RlsEngine({ subjects: {}, policies: { post: { list: { custom: 'gone' } } } });
  assert.throws(() => rls.scope({ actor, modelKey: 'post', action: 'list' }), RlsNotImplementedError);
  const later = new RlsEngine({ subjects: {}, policies: { post: { list: { custom: 'x' } } } }, () => (async () => null) as any);
  assert.throws(() => later.scope({ actor, modelKey: 'post', action: 'list' }), /synchronous/);
});

const dsl = { post: { fields: {} } } as any;
const check = (policies: any) => () => validateRlsPolicies({ subjects: {}, policies }, dsl);

test('validateRlsPolicies: rejects a rule that the engine would ignore', () => {
  for (const rule of [
    { custom: 'x', subject: 'user', field: 'owner' },
    { custom: '' },
    { subject: 'user' },
    { field: 'owner' },
    { anyOf: [{ custom: 'x' }, { nonsense: 1 }] },
    { anyOf: [], custom: 'x' },
  ]) {
    assert.throws(check({ post: { read: rule } }), /Invalid RLS policy post\.read/, JSON.stringify(rule));
  }
  assert.throws(check({ post: { lists: { custom: 'x' } } }), /unknown action/);
  assert.throws(check({ psot: { list: { custom: 'x' } } }), /unknown model/);
  check({ post: { list: { custom: 'x' }, update: { subject: 'user', field: 'owner', writeMode: 'enforce' } } })();
});
