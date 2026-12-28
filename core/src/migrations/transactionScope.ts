import { AsyncLocalStorage } from 'node:async_hooks';

import type { Sequelize, Transaction } from 'sequelize';

/** The transaction of the migration that runs now, or null for a migration without a transaction. */
const scope = new AsyncLocalStorage<{ transaction: Transaction | null }>();
const bound = new WeakSet<Sequelize>();

/** Gives the options of a call, with the migration transaction when the caller named no transaction. */
function withScope(options: any): any {
  const store = scope.getStore();
  if (!store || options?.transaction !== undefined) return options;
  // A task that the migration started can outlive the transaction.
  if ((store.transaction as any)?.finished) return options;
  return { ...options, transaction: store.transaction };
}

/**
 * Makes `query` and `transaction` of this Sequelize instance read the migration scope.
 * The QueryInterface and the models call `query`, so they join the transaction too.
 * Outside a migration, the two methods behave as before.
 */
function bind(sequelize: Sequelize): void {
  if (bound.has(sequelize)) return;
  bound.add(sequelize);
  const target = sequelize as any;
  const query = target.query;
  const transaction = target.transaction;
  target.query = function (this: unknown, sql: unknown, options?: unknown) {
    return query.call(this, sql, withScope(options));
  };
  target.transaction = function (this: unknown, options?: unknown, autoCallback?: unknown) {
    if (typeof options === 'function') return transaction.call(this, withScope(undefined), options);
    return transaction.call(this, withScope(options), autoCallback);
  };
}

export function runInTransactionScope<T>(sequelize: Sequelize, transaction: Transaction | null, fn: () => Promise<T>): Promise<T> {
  bind(sequelize);
  return scope.run({ transaction }, fn);
}
