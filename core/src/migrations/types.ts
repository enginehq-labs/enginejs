import type { Sequelize } from 'sequelize';

type Logger = {
  info: (...args: any[]) => void;
  warn: (...args: any[]) => void;
  error: (...args: any[]) => void;
};

export type MigrationCtx = {
  sequelize: Sequelize;
  queryInterface: ReturnType<Sequelize['getQueryInterface']>;
  logger: Logger;
};

export type Migration = {
  id: string;
  /**
   * Set false for a statement that PostgreSQL refuses in a transaction, such as
   * `CREATE INDEX CONCURRENTLY`. A failure can then leave partial changes.
   * The default is true.
   */
  transaction?: boolean;
  up: (ctx: MigrationCtx) => Promise<void>;
};

