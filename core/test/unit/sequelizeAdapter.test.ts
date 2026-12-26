import test from 'node:test';
import assert from 'node:assert/strict';

import { Sequelize } from 'sequelize';

import { initSequelizeModelsFromDsl } from '../../src/orm/sequelizeAdapter.js';
import { RequestContext } from '../../src/observability/context.js';

test('initSequelizeModelsFromDsl: defines models and scalar belongsTo association', () => {
  const sequelize = new Sequelize('postgres://user:pass@localhost:5432/db', { logging: false });
  const { models } = initSequelizeModelsFromDsl(sequelize, {
    role: {
      fields: {
        id: { type: 'int', primary: true, autoIncrement: true },
        role_name: { type: 'string' },
      },
    },
    customer: {
      fields: {
        email: { type: 'string' },
        role_id: { type: 'int', source: 'role', sourceid: 'id', columnName: 'role_id' },
      },
    },
  });

  assert.ok(models.role);
  assert.ok(models.customer);

  // Association aliases
  assert.ok((models.customer as any).associations?.role, 'customer.belongsTo(role) missing');

  // Column mapping preserved
  const attr = (models.customer as any).rawAttributes.role_id;
  assert.equal(attr.field, 'role_id');
});

test('initSequelizeModelsFromDsl: creates junction for multi-int fk and adds belongsToMany', () => {
  const sequelize = new Sequelize('postgres://user:pass@localhost:5432/db', { logging: false });
  const { models, junctionModels } = initSequelizeModelsFromDsl(sequelize, {
    tag: { fields: { id: { type: 'int', primary: true, autoIncrement: true } } },
    post: {
      fields: {
        title: { type: 'string' },
        tags: { type: 'int', multi: true, source: 'tag', sourceid: 'id' },
      },
    },
  });

  const joinName = 'post__tags__to__tag__id';
  assert.ok(junctionModels[joinName], 'junction model missing');
  assert.ok(models[joinName], 'junction model not registered in models');

  assert.ok((models.post as any).associations?.tags, 'post.belongsToMany(tag, as: tags) missing');
  assert.ok((models.tag as any).associations?.post, 'tag.belongsToMany(post, as: post) missing');
});

test('initSequelizeModelsFromDsl: adds the traceId comment to the SQL in a request context', async () => {
  const sequelize = new Sequelize('postgres://user:pass@localhost:5432/db', { logging: false });
  const seen: unknown[] = [];
  (sequelize as any).query = async (sql: unknown) => {
    seen.push(sql);
    return [[], 0];
  };
  initSequelizeModelsFromDsl(sequelize, { post: { fields: { title: { type: 'string' } } } });
  // A second init on the same instance does not add a second comment.
  initSequelizeModelsFromDsl(sequelize, { post: { fields: { title: { type: 'string' } } } });

  await sequelize.query('SELECT 1');
  await RequestContext.run('trace-abc_1.2', () => sequelize.query('SELECT 1;'));
  await RequestContext.run('trace-abc', () => sequelize.query({ query: 'SELECT $1', values: [1] } as any));
  await RequestContext.run('trace-abc', () => (sequelize as any).models.post.findAll());

  assert.equal(seen[0], 'SELECT 1');
  assert.equal(seen[1], 'SELECT 1 /* traceId=trace-abc_1.2 */;');
  assert.deepEqual(seen[2], { query: 'SELECT $1 /* traceId=trace-abc */', values: [1] });
  assert.match(String(seen[3]), /^SELECT .* \/\* traceId=trace-abc \*\/;$/);
});

test('initSequelizeModelsFromDsl: leaves out a traceId that is not safe in an SQL comment', async () => {
  const sequelize = new Sequelize('postgres://user:pass@localhost:5432/db', { logging: false });
  const seen: unknown[] = [];
  (sequelize as any).query = async (sql: unknown) => {
    seen.push(sql);
    return [[], 0];
  };
  initSequelizeModelsFromDsl(sequelize, { post: { fields: { title: { type: 'string' } } } });

  for (const traceId of ['x*/ DROP TABLE post; /*', 'a:b', '$1', 'with space', 'x'.repeat(129)]) {
    await RequestContext.run(traceId, () => sequelize.query('SELECT 1'));
  }
  assert.deepEqual(seen, ['SELECT 1', 'SELECT 1', 'SELECT 1', 'SELECT 1', 'SELECT 1']);
});
