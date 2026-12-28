import { setTimeout as sleep } from 'node:timers/promises';

import type { Sequelize, Transaction } from 'sequelize';

import { runInTransactionScope } from './transactionScope.js';
import type { Migration, MigrationCtx } from './types.js';

type Logger = {
  info: (...args: any[]) => void;
  warn: (...args: any[]) => void;
  error: (...args: any[]) => void;
};

function defaultLogger(): Logger {
  return {
    info: (...args: any[]) => console.log(...args),
    warn: (...args: any[]) => console.warn(...args),
    error: (...args: any[]) => console.error(...args),
  };
}

async function tableExists(sequelize: Sequelize, tableName: string): Promise<boolean> {
  const qi = sequelize.getQueryInterface();
  try {
    await qi.describeTable(tableName);
    return true;
  } catch {
    return false;
  }
}

/** The time between two attempts to get the migration lock. */
const LOCK_RETRY_MS = 200;

export type MigrationStatus = {
  executed: string[];
  pending: string[];
};

export class MigrationRunner {
  constructor(
    private readonly deps: {
      sequelize: Sequelize;
      migrations: Migration[];
      logger?: Logger;
      tableName?: string;
    },
  ) {}

  private get tableName(): string {
    return this.deps.tableName ?? 'engine_migrations';
  }

  private get logger(): Logger {
    return this.deps.logger ?? defaultLogger();
  }

  private sortedMigrations(): Migration[] {
    const ms = [...(this.deps.migrations || [])];
    ms.sort((a, b) => String(a.id).localeCompare(String(b.id)));
    return ms;
  }

  /**
   * Runs `fn` in a transaction that holds the migration lock. PostgreSQL releases the
   * lock when the transaction ends.
   *
   * The runner asks for the lock again and again, and does not block in the database.
   * A blocked statement holds a snapshot, and `CREATE INDEX CONCURRENTLY` in the lock
   * holder waits for that snapshot. The result is a deadlock.
   */
  private async withLock<T>(fn: (transaction: Transaction) => Promise<T>): Promise<T> {
    const sequelize = this.deps.sequelize;
    let waits = false;
    for (;;) {
      const result = await sequelize.transaction(
        { isolationLevel: 'READ COMMITTED' as Transaction.ISOLATION_LEVELS },
        async (transaction) => {
          const [rows] = await sequelize.query(
            "SELECT pg_try_advisory_xact_lock(hashtext('enginejs.migrations'), hashtext(:table)) AS locked",
            { replacements: { table: this.tableName }, transaction },
          );
          if (!(rows as Array<{ locked: boolean }>)[0]?.locked) return { locked: false as const };
          return { locked: true as const, value: await fn(transaction) };
        },
      );
      if (result.locked) return result.value;
      if (!waits) this.logger.info('[migrations] waiting for the lock', { table: this.tableName });
      waits = true;
      await sleep(LOCK_RETRY_MS);
    }
  }

  private async ensureTable(): Promise<void> {
    if (await tableExists(this.deps.sequelize, this.tableName)) return;
    const qi = this.deps.sequelize.getQueryInterface();
    // createTable uses IF NOT EXISTS, so it is safe when another instance was first.
    await this.withLock(async (transaction) => {
      await qi.createTable(
        this.tableName,
        {
          id: { type: 'VARCHAR(255)', primaryKey: true, allowNull: false },
          executed_at: { type: 'TIMESTAMP WITH TIME ZONE', allowNull: false },
        } as any,
        { transaction } as any,
      );
    });
  }

  private async selectExecutedIds(transaction?: Transaction): Promise<Set<string>> {
    const qi = this.deps.sequelize.getQueryInterface();
    const rows = (await (qi as any).select(null, this.tableName, {
      attributes: ['id'],
      order: [['id', 'ASC']],
      ...(transaction ? { transaction } : {}),
    })) as Array<{ id: string }>;
    const out = new Set<string>();
    for (const r of rows || []) out.add(String(r.id));
    return out;
  }

  private async loadExecutedIds(): Promise<Set<string>> {
    await this.ensureTable();
    return this.selectExecutedIds();
  }

  async status(): Promise<MigrationStatus> {
    const executed = await this.loadExecutedIds();
    const migrations = this.sortedMigrations();
    const all = migrations.map((m) => String(m.id));
    return {
      executed: all.filter((id) => executed.has(id)),
      pending: all.filter((id) => !executed.has(id)),
    };
  }

  /** Applies one migration under the lock. Gives false when another run applied it first. */
  private async apply(migration: Migration, ctx: MigrationCtx): Promise<boolean> {
    const { sequelize } = this.deps;
    const qi = sequelize.getQueryInterface();
    const id = String(migration.id);
    const transactional = migration.transaction !== false;

    return this.withLock(async (lock) => {
      // Read again under the lock, because another instance can have applied it.
      if ((await this.selectExecutedIds(lock)).has(id)) return false;
      this.logger.info('[migrations] up', { id });
      const record = (transaction: Transaction | null) =>
        (qi as any).insert(null, this.tableName, { id, executed_at: new Date() }, { transaction });

      if (transactional) {
        // The migration and its record commit together, in the transaction of the lock.
        await runInTransactionScope(sequelize, lock, () => migration.up(ctx));
        await record(lock);
      } else {
        // The lock transaction stays idle while the migration runs on other connections.
        await sequelize.query('SET LOCAL idle_in_transaction_session_timeout = 0', { transaction: lock });
        await runInTransactionScope(sequelize, null, () => migration.up(ctx));
        await record(null);
      }
      return true;
    });
  }

  async up(): Promise<{ applied: string[] }> {
    const executed = await this.loadExecutedIds();
    const migrations = this.sortedMigrations();
    const applied: string[] = [];

    const ctx: MigrationCtx = {
      sequelize: this.deps.sequelize,
      queryInterface: this.deps.sequelize.getQueryInterface(),
      logger: this.logger,
    };

    for (const m of migrations) {
      const id = String(m.id);
      if (executed.has(id)) continue;
      if (!id) throw new Error('Migration id is required');
      if (await this.apply(m, ctx)) applied.push(id);
      executed.add(id);
    }

    return { applied };
  }
}
