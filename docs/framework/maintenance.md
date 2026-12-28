# EngineJS Framework: Maintenance (Safe Sync & Migrations)

## Introduction
EngineJS provides two complementary systems for managing database schema evolution: **Safe Sync** for automated, non-destructive DSL-driven updates, and a **Migration Runner** for explicit, imperative schema changes.

## Safe Sync
Safe Sync is an automated tool that synchronizes the database schema with the compiled DSL. It is designed to be "safe" by only performing widening (additive) schema changes and blocking narrowing (destructive) operations. It finds narrowing changes in two ways: a comparison with the last DSL snapshot, and a comparison with the live tables. The live table comparison also runs on the first sync, when no snapshot exists.

### Widening Rules
Safe Sync only permits changes that do not risk data loss:
- **Create Table**: Automatically creates tables for new models in the DSL.
- **Add Column**: Automatically adds new fields to existing tables.
- **Widen Column**: Permits type changes that increase capacity (e.g., `VARCHAR(50)` -> `VARCHAR(100)`, `VARCHAR` -> `TEXT`, `INT` -> `BIGINT`).
- **Create Index**: Automatically creates missing unique and many indexes defined in the DSL. It creates the visible index only for a model with both `deleted` and `archived` columns, and then the indexes are partial.

### Destructive Change Blocking
Safe Sync uses a **DSL Snapshot** mechanism to detect and block narrowing changes:
- **Blocked**: Removing a model or field.
- **Blocked**: Reducing column length or narrowing types (e.g., `TEXT` -> `VARCHAR`).
- **Blocked**: Removing a `unique` or `many` index. A change of the index columns, or of the column order, is a removal of the old index.

Safe Sync also compares each column of an existing table with the DSL, with or without a snapshot:
- **Blocked**: A DSL type that is narrower than the live column. For example, the DSL has `string` with length 10 and the column is `TEXT`. This also applies when a migration widened the column and the DSL still has the old type. Change the DSL to match the column.
- **Warning**: A live column type that Safe Sync cannot compare, for example `NUMERIC`. Safe Sync logs a warning and does not change the column.

Safe Sync does these checks before it writes to the database. A blocked change throws `SafeSyncNarrowingBlockedError` (code 409), also in a dry run.

Safe Sync also recomputes the `auto_name` column on existing rows when the `auto_name` definition of a model changes.

To perform destructive changes, developers must use the imperative Migration Runner. No CLI command runs migrations: use the `migrationRunner` service or the admin routes.

### DSL Snapshotting
Successful Safe Sync operations write a snapshot of the current DSL to the database (usually in the `dsl` meta model). This snapshot is used as the baseline for the next sync operation to ensure safety guarantees.

## Migration Runner
The Migration Runner is used for explicit schema changes that cannot be handled automatically by Safe Sync, or for operations that are intentionally destructive.

### Migration Lifecycle
1. **Definition**: Migrations are defined as an array of objects with a unique `id` and an `up` function.
2. **Status Tracking**: Executed migrations are tracked in the `engine_migrations` table.
3. **Execution**: The runner sorts migrations by ID and executes only those that have not been applied yet.

### Lock
The runner holds a PostgreSQL advisory lock while it applies a migration. Thus only one instance applies migrations at a time. The other instances wait, and then skip the applied migrations.

### Transaction
Each migration runs in one transaction with its record. If the migration fails, the database rolls back the changes and the record. You can run it again.

The `query` method of the Sequelize instance in the context joins this transaction. The QueryInterface and the models of that instance join it too. A call to `sequelize.transaction()` in a migration makes a savepoint. These rules have limits:
- A query on a different Sequelize instance or database client does not join the transaction.
- A failed statement stops the transaction, also when the migration catches the error. To continue after an error, run the statement in `sequelize.transaction()`.
- Do not send `COMMIT` or `ROLLBACK` as SQL.

### Migrations without a transaction
Some statements cannot run in a transaction, such as `CREATE INDEX CONCURRENTLY`. Set `transaction: false` on that migration:

```ts
{
  id: '002_order_title_index',
  transaction: false,
  async up({ sequelize }) {
    await sequelize.query('CREATE INDEX CONCURRENTLY order_title ON "order" (title)');
  },
}
```

A failure can then leave partial changes, so write one statement in each such migration. The runner still holds the lock. The lock uses one pool connection, so the pool must hold two connections or more.

### Context
The `up` function receives a context containing:
- `sequelize`: The initialized Sequelize instance.
- `queryInterface`: The low-level Sequelize QueryInterface.
- `logger`: The system logger.

## Recommended Workflow
1. **Development**: Use Safe Sync for rapid iteration on the data model.
2. **Production/Breaking Changes**: Use the Migration Runner for complex migrations, data transformations, or destructive schema changes.
3. **Hybrid**: Safe Sync can be run alongside the Migration Runner to handle boilerplate additions automatically.
