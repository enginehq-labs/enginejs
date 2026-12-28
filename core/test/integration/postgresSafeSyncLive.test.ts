import test from 'node:test';
import assert from 'node:assert/strict';

import { Sequelize } from 'sequelize';

import { safeSync, SafeSyncNarrowingBlockedError } from '../../src/index.js';
import { initSequelizeModelsFromDsl } from '../../src/orm/sequelizeAdapter.js';
import { dockerAvailable, ensureDockerImage, getSharedPgPort, ensurePgDatabase, waitFor } from './helpers/dockerPostgres.js';

const image = process.env.ENGINEJS_TEST_PG_IMAGE || 'postgres:16-alpine';
const password = 'enginejs';

const snapshotModel = {
  fields: {
    id: { type: 'int', primary: true, autoIncrement: true },
    hash: { type: 'string', length: 255 },
    dsl: { type: 'jsonb' },
  },
  access: { read: [], create: [], update: [], delete: [] },
};

function captureLogger() {
  const warnings: string[] = [];
  return {
    warnings,
    logger: {
      info: () => {},
      warn: (...args: any[]) => warnings.push(args.map(String).join(' ')),
      error: () => {},
    },
  };
}

async function open(t: any, dbName: string): Promise<Sequelize | null> {
  if (!dockerAvailable()) {
    t.skip('Docker not available');
    return null;
  }
  if (!ensureDockerImage(image)) {
    t.skip(`Docker image not available: ${image} (pre-pull it, or set ENGINEJS_DOCKER_PULL=1)`);
    return null;
  }
  const port = getSharedPgPort(image, password);
  ensurePgDatabase(dbName);
  const sequelize = new Sequelize(`postgres://postgres:${password}@127.0.0.1:${port}/${dbName}`, {
    dialect: 'postgres',
    logging: false,
  });
  await waitFor(() => sequelize.authenticate(), 30_000);
  t.after(() => sequelize.close());
  return sequelize;
}

async function run(sequelize: Sequelize, dsl: any, extra: Record<string, unknown> = {}) {
  const orm = initSequelizeModelsFromDsl(sequelize, dsl);
  return safeSync({ sequelize, orm, dsl, snapshotModelKey: 'dsl', ...(extra as any) });
}

test('docker postgres: safeSync with no snapshot blocks a narrowing change against the live table', async (t) => {
  const sequelize = await open(t, 'enginejs_sync_live_narrow');
  if (!sequelize) return;

  await sequelize.query('CREATE TABLE post (id SERIAL PRIMARY KEY, title TEXT)');
  await sequelize.query("INSERT INTO post (title) VALUES ('a long title that does not fit in ten characters')");

  const dsl = {
    dsl: snapshotModel,
    post: {
      fields: {
        id: { type: 'int', primary: true, autoIncrement: true },
        title: { type: 'string', length: 10 },
      },
    },
  };

  await assert.rejects(() => run(sequelize, dsl), (err: any) => {
    assert.ok(err instanceof SafeSyncNarrowingBlockedError);
    assert.equal(err.code, 409);
    assert.match(err.message, /post\.title/);
    assert.match(err.message, /text -> varchar\(10\)/);
    return true;
  });

  // The check runs before any write: no table and no snapshot were made.
  const [rows] = await sequelize.query("SELECT to_regclass('public.dsl') AS t");
  assert.equal((rows as any[])[0].t, null);
  const desc = await sequelize.getQueryInterface().describeTable('post');
  assert.match(String(desc.title?.type).toLowerCase(), /text/);

  // A dry run reports the same block.
  await assert.rejects(() => run(sequelize, dsl, { dryRun: true }), SafeSyncNarrowingBlockedError);
});

test('docker postgres: safeSync with a snapshot blocks a narrowing change against the live table', async (t) => {
  const sequelize = await open(t, 'enginejs_sync_live_narrow_snapshot');
  if (!sequelize) return;

  const dsl = {
    dsl: snapshotModel,
    post: {
      fields: {
        id: { type: 'int', primary: true, autoIncrement: true },
        title: { type: 'string', length: 10 },
      },
    },
  };
  await run(sequelize, dsl);

  // A manual migration widens the column. The DSL still says varchar(10).
  await sequelize.query('ALTER TABLE post ALTER COLUMN title TYPE VARCHAR(50)');

  await assert.rejects(() => run(sequelize, dsl), /post\.title \(varchar\(50\) -> varchar\(10\)\)/);
});

test('docker postgres: safeSync with no snapshot passes when the live table matches the DSL', async (t) => {
  const sequelize = await open(t, 'enginejs_sync_live_match');
  if (!sequelize) return;

  const dsl = {
    dsl: snapshotModel,
    tag: { fields: { id: { type: 'int', primary: true, autoIncrement: true }, name: { type: 'string' } } },
    item: {
      fields: {
        id: { type: 'int', primary: true, autoIncrement: true },
        s: { type: 'string', length: 40 },
        tx: { type: 'text' },
        i: { type: 'int' },
        bi: { type: 'bigint' },
        n: { type: 'number' },
        f: { type: 'float' },
        b: { type: 'boolean' },
        d: { type: 'datetime', default: 'now' },
        dd: { type: 'date' },
        j: { type: 'json' },
        jb: { type: 'jsonb' },
        u: { type: 'uuid' },
        other: { type: 'unknown-kind' },
        labels: { type: 'string', multi: true },
        tags: { type: 'int', multi: true, source: 'tag', sourceid: 'id' },
        renamed: { type: 'string', columnName: 'renamed_col' },
        deleted: { type: 'boolean', default: false },
        archived: { type: 'boolean', default: false },
      },
      indexes: { unique: [['s']], many: [['i', 'bi']] },
    },
  };

  const first = await run(sequelize, dsl);
  assert.ok(first.createdTables.includes('item'));

  // Remove the snapshot. The next sync compares the DSL with the live tables only.
  await sequelize.query('DELETE FROM dsl');
  const { logger, warnings } = captureLogger();
  const second = await run(sequelize, dsl, { logger });
  assert.deepEqual(second.createdTables, []);
  assert.deepEqual(second.addedColumns, []);
  assert.deepEqual(second.widenedColumns, []);
  assert.deepEqual(warnings, []);
});

test('docker postgres: safeSync with no snapshot still widens and warns on a type it cannot compare', async (t) => {
  const sequelize = await open(t, 'enginejs_sync_live_widen');
  if (!sequelize) return;

  await sequelize.query('CREATE TABLE post (id SERIAL PRIMARY KEY, title VARCHAR(20), price NUMERIC(10,2))');

  const dsl = {
    dsl: snapshotModel,
    post: {
      fields: {
        id: { type: 'int', primary: true, autoIncrement: true },
        title: { type: 'text' },
        price: { type: 'number' },
      },
    },
  };

  const { logger, warnings } = captureLogger();
  const report = await run(sequelize, dsl, { logger });
  assert.ok(report.widenedColumns.some((c) => c.table === 'post' && c.column === 'title'));
  assert.ok(!report.widenedColumns.some((c) => c.column === 'price'));
  assert.equal(warnings.length, 1);
  assert.match(String(warnings[0]), /post\.price/);
});

test('docker postgres: safeSync blocks removal of a DSL index and allows a new index', async (t) => {
  const sequelize = await open(t, 'enginejs_sync_index_removal');
  if (!sequelize) return;

  const fields = {
    id: { type: 'int', primary: true, autoIncrement: true },
    slug: { type: 'string' },
    title: { type: 'string' },
    body: { type: 'text' },
  };
  const withIndexes = (indexes: any) => ({ dsl: snapshotModel, post: { fields, indexes } });

  await run(sequelize, withIndexes({ unique: [['slug']], many: [['title']] }));

  await assert.rejects(
    () => run(sequelize, withIndexes({ unique: [['slug']], many: [] })),
    (err: any) => {
      assert.ok(err instanceof SafeSyncNarrowingBlockedError);
      assert.match(err.message, /index removed \(narrowing\): post\.many\[title\]/);
      return true;
    },
  );
  await assert.rejects(
    () => run(sequelize, withIndexes({ many: [['title']] })),
    /index removed \(narrowing\): post\.unique\[slug\]/,
  );
  // A change of column order is a removal of the old index.
  await assert.rejects(
    () => run(sequelize, withIndexes({ unique: [['slug']], many: [['title', 'body']] })),
    /post\.many\[title\]/,
  );

  const report = await run(sequelize, withIndexes({ unique: [['slug']], many: [['title'], ['body']] }));
  assert.ok(report.createdIndexes.some((i) => i.name === 'idx_post_body'));
});
