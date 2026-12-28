import test from 'node:test';
import assert from 'node:assert/strict';

import { DefaultServiceRegistry } from '../../src/services/DefaultServiceRegistry.js';

type Made = { context: unknown };

function registry() {
  const reg = new DefaultServiceRegistry();
  reg.register<Made>('req', 'request', ({ context }) => ({ context }));
  reg.register<Made>('job', 'job', ({ context }) => ({ context }));
  return reg;
}

const get = (reg: DefaultServiceRegistry, name: string) => reg.resolve<Made>(name, { scope: 'singleton' });

test('service scopes: one instance in one scope, a new instance in the next scope', async () => {
  const reg = registry();
  const run = (id: number) =>
    reg.runInScope('request', { id }, async () => {
      const first = get(reg, 'req');
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(get(reg, 'req'), first);
      return first;
    });
  const [a, b] = await Promise.all([run(1), run(2)]);
  assert.notEqual(a, b);
  assert.deepEqual(a.context, { id: 1 });
  assert.deepEqual(b.context, { id: 2 });
});

test('service scopes: a job scope inside a request scope keeps the request instance', () => {
  const reg = registry();
  reg.runInScope('request', 'r', () => {
    const outer = get(reg, 'req');
    reg.runInScope('job', 'j', () => {
      assert.equal(get(reg, 'req'), outer);
      assert.equal(get(reg, 'job'), get(reg, 'job'));
      assert.equal(get(reg, 'job').context, 'j');
    });
  });
});

test('service scopes: outside its scope each resolve gives a new instance with no context', () => {
  const reg = registry();
  assert.notEqual(get(reg, 'req'), get(reg, 'req'));
  assert.equal(get(reg, 'job').context, undefined);
  reg.runInScope('request', 'r', () => assert.notEqual(get(reg, 'job'), get(reg, 'job')));
});

test('service scopes: a singleton gets no context', () => {
  const reg = new DefaultServiceRegistry();
  reg.register<Made>('one', 'singleton', ({ context }) => ({ context }));
  reg.runInScope('request', 'r', () => assert.equal(get(reg, 'one').context, undefined));
});
