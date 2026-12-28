import test from 'node:test';
import assert from 'node:assert/strict';
import { Sequelize, DataTypes } from 'sequelize';

import { MigrationRunner } from '../../src/migrations/runner.js';
import type { Migration } from '../../src/migrations/types.js';
import { dockerAvailable, ensureDockerImage, getSharedPgPort, ensurePgDatabase, waitFor } from './helpers/dockerPostgres.js';

/** Integration tests for issue #27: the migration lock and the migration transaction. */

const quiet = { info() {}, warn() {}, error() {} };

/** Gives a factory. Each Sequelize instance it makes stands for one application instance. */
async function setup(t: any, dbName: string) {
  if (!dockerAvailable()) {
    t.skip('Docker not available');
    return null;
  }
  const image = process.env.ENGINEJS_TEST_PG_IMAGE || 'postgres:16-alpine';
  if (!ensureDockerImage(image)) {
    t.skip(`Docker image not available: ${image} (pre-pull it, or set ENGINEJS_DOCKER_PULL=1)`);
    return null;
  }
  const password = 'enginejs';
  const port = getSharedPgPort(image, password);
  ensurePgDatabase(dbName);

  const open: Sequelize[] = [];
  t.after(async () => {
    for (const s of open) await s.close();
  });
  const connect = async (max = 5) => {
    const s = new Sequelize(`postgres://postgres:${password}@127.0.0.1:${port}/${dbName}`, {
      logging: false,
      pool: { max, acquire: 5_000 },
    });
    open.push(s);
    await waitFor(() => s.authenticate(), 30_000);
    return s;
  };
  return connect;
}

function runner(sequelize: Sequelize, migrations: Migration[]) {
  return new MigrationRunner({ sequelize, migrations, logger: quiet });
}

async function rows(sequelize: Sequelize, sql: string): Promise<any[]> {
  const [out] = await sequelize.query(sql, { transaction: null });
  return out as any[];
}

async function tableNames(sequelize: Sequelize): Promise<string[]> {
  const out = await rows(sequelize, "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename");
  return out.map((r) => r.tablename);
}

test('docker postgres: two instances apply each migration one time', async (t) => {
  const connect = await setup(t, 'enginejs_mig_concurrent');
  if (!connect) return;
  const a = await connect();
  const b = await connect();
  await a.query('CREATE TABLE runs (id VARCHAR(10))');

  const migrations: Migration[] = ['001', '002'].map((id) => ({
    id,
    async up({ sequelize }) {
      await sequelize.query(`INSERT INTO runs VALUES ('${id}')`);
      await sequelize.query('SELECT pg_sleep(0.5)');
    },
  }));

  // The first pass has no tracking table. The second pass has an empty tracking table.
  for (const pass of ['no tracking table', 'empty tracking table']) {
    const results = await Promise.all([runner(a, migrations).up(), runner(b, migrations).up()]);
    assert.deepEqual(results.flatMap((r) => r.applied).sort(), ['001', '002'], pass);
    assert.deepEqual((await rows(a, 'SELECT id FROM runs ORDER BY id')).map((r) => r.id), ['001', '002'], pass);
    await a.query('DELETE FROM runs; DELETE FROM engine_migrations');
  }
});

test('docker postgres: a failed migration rolls back and can run again', async (t) => {
  const connect = await setup(t, 'enginejs_mig_rollback');
  if (!connect) return;
  const db = await connect();

  let fail = true;
  const migration: Migration = {
    id: '001',
    async up({ sequelize, queryInterface }) {
      await queryInterface.createTable('a', { x: DataTypes.INTEGER });
      await sequelize.query('INSERT INTO a VALUES (1)');
      const model = sequelize.define('b', { x: DataTypes.INTEGER });
      await model.sync();
      await model.create({ x: 2 });
      // A transaction of the migration is a savepoint of the migration transaction.
      await sequelize.transaction(async (transaction) => {
        await sequelize.query('CREATE TABLE c (x INT)', { transaction });
      });
      // A savepoint lets the migration continue after a failed statement.
      await assert.rejects(() => sequelize.transaction(async () => sequelize.query('SELECT * FROM missing')));
      if (fail) throw new Error('step failed');
    },
  };

  await assert.rejects(() => runner(db, [migration]).up(), /step failed/);
  assert.deepEqual(await tableNames(db), ['engine_migrations']);
  assert.deepEqual((await runner(db, [migration]).status()).pending, ['001']);

  fail = false;
  assert.deepEqual((await runner(db, [migration]).up()).applied, ['001']);
  assert.deepEqual(await tableNames(db), ['a', 'bs', 'c', 'engine_migrations']);
});

test('docker postgres: a migration rolls back when its record fails', async (t) => {
  const connect = await setup(t, 'enginejs_mig_record');
  if (!connect) return;
  const db = await connect();
  await db.query(
    "CREATE TABLE engine_migrations (id VARCHAR(255) PRIMARY KEY, executed_at TIMESTAMPTZ NOT NULL, CHECK (id <> '001'))",
  );

  const migration: Migration = {
    id: '001',
    async up({ sequelize }) {
      await sequelize.query('CREATE TABLE a (x INT)');
    },
  };

  await assert.rejects(() => runner(db, [migration]).up());
  assert.deepEqual(await tableNames(db), ['engine_migrations']);
});

test('docker postgres: queries outside the migration do not join its transaction', async (t) => {
  const connect = await setup(t, 'enginejs_mig_scope');
  if (!connect) return;
  const db = await connect();
  await db.query('CREATE TABLE app (x INT)');

  let started!: () => void;
  let release!: () => void;
  const isStarted = new Promise<void>((r) => (started = r));
  const gate = new Promise<void>((r) => (release = r));
  const migration: Migration = {
    id: '001',
    async up() {
      started();
      await gate;
      throw new Error('step failed');
    },
  };

  const run = assert.rejects(() => runner(db, [migration]).up(), /step failed/);
  await isStarted;
  await db.query('INSERT INTO app VALUES (1)');
  release();
  await run;
  assert.equal((await rows(db, 'SELECT * FROM app')).length, 1);
});

test('docker postgres: a transactional migration needs one pool connection', async (t) => {
  const connect = await setup(t, 'enginejs_mig_pool');
  if (!connect) return;
  const db = await connect(1);
  const migration: Migration = {
    id: '001',
    async up({ sequelize }) {
      await sequelize.query('CREATE TABLE a (x INT)');
    },
  };

  const results = await Promise.all([runner(db, [migration]).up(), runner(db, [migration]).up()]);
  assert.deepEqual(results.flatMap((r) => r.applied), ['001']);
});

test('docker postgres: transaction: false runs CREATE INDEX CONCURRENTLY while a second instance waits', async (t) => {
  const connect = await setup(t, 'enginejs_mig_notx');
  if (!connect) return;
  const a = await connect();
  const b = await connect();
  await a.query('CREATE TABLE a (x INT)');

  const migration: Migration = {
    id: '001',
    transaction: false,
    async up({ sequelize }) {
      // The pause lets the second instance start to wait for the lock.
      await sequelize.query('SELECT pg_sleep(0.5)');
      await sequelize.query('CREATE INDEX CONCURRENTLY a_x ON a (x)');
    },
  };

  const results = await Promise.all([runner(a, [migration]).up(), runner(b, [migration]).up()]);
  assert.deepEqual(results.flatMap((r) => r.applied), ['001']);
});
