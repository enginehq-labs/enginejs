# Changelog

This file records the changes in each release of the EngineJS packages:
`@enginehq/core`, `@enginehq/auth`, `@enginehq/express` and `enginehq`.

All four packages use one version. EngineJS follows Semantic Versioning. During the
Technical Preview, a minor release can contain breaking changes. Each breaking change
is in the "Breaking changes" list of its release.

## Unreleased

### Security

- An error response no longer holds row data or an internal message. Before, a duplicate
  value returned the whole row, with protected fields. (#40)
- An error with a string `code` no longer stops the server process. (#41)
- The `init --auth` scaffold protects `password_hash` with a field rule. Before, a filter
  could read the hash. An app that exists must add the rule to its user model:
  `"access": { "read": [], "create": ["system"], "update": [] }`. (#47)

### Fixed

- A `validate` write guard accepts the numeric subject ID. Before, the string ID of a token
  did not match a number. (#48)

### Breaking changes

- A duplicate value returns status 409. Before, it returned 500, or 400 on register. (#40)
- A 5xx response has the message `Internal server error`. (#41)
- An error without a numeric `code` returns 500 on register, also an error from
  `onRegister`. Before, it returned 400 with its message. (#41)
- A create under a `validate` field rule selects the written row with the rule. A create
  that leaves the row out of the scope, for example with no owner, is denied. (#48)

## 0.5.0 - 2026-12-29

### Added

- Field rules. `access` on a field limits which roles read, create and update it. (#31)
- A `request` service has one instance for each HTTP request, and a `job` service has
  one instance for each workflow execution. The factory reads the request or the event
  from `context`. (#29)
- Custom RLS rules. `{ "custom": "name" }` reads the predicate service
  `rls.custom.name`, which gives the row filter for reads and writes. (#30)

### Breaking changes

- `engine.init` throws for an unknown key or a wrong type in an `access` rule. Before,
  the engine ignored it. (#31)
- `AclEngine.pruneRead` takes `{ actor, modelSpec, row }`. Before, it returned the row
  unchanged. (#31)
- A read with `includeDepth` applies the ACL, RLS and response pipeline of each related
  model. A denied record is `null`, or is not in its array. (#34)
- `<field>_auto_name` is `null` when the actor cannot read the related record. (#34)
- A joined record no longer holds the inverse side of a junction, such as the owners of
  a tag. (#34)
- A factory of a `request` or `job` service no longer runs on each resolve in its scope. (#29)
- The `ServiceRegistry` interface has a new method, `runInScope`. A custom
  implementation must add it. (#29)
- `engine.init` throws for an RLS policy on an unknown model or action, and for a rule
  that does not have exactly one form. Before, the engine ignored the policy or a part
  of the rule. (#30)
- `RlsWhere` has two new node types, `in` and `custom`, and `eq` accepts a boolean. (#30)
- Each migration runs in one transaction with its record. A statement that PostgreSQL
  refuses in a transaction, such as `CREATE INDEX CONCURRENTLY`, now needs
  `transaction: false` on the migration. A `transaction: false` migration needs a pool
  of two connections or more. A failed statement stops the transaction, also when the
  migration catches the error. (#27)

### Fixed

- **Security:** a workflow `db.update` step could move a row out of a `via` rule scope.
  0.4.0 and earlier have this defect. (#36)
- **Security:** `includeDepth` and `<field>_auto_name` returned records that a direct read
  denies, and hashes that a response pipeline removes. 0.4.0 and earlier have this
  defect. (#34)
- `includeDepth` no longer returns a removed junction link. (#34)
- Two instances no longer apply the same migration. The migration runner holds a
  PostgreSQL advisory lock while it applies a migration. (#27)
- A failed migration no longer leaves partial changes, unless it has
  `transaction: false`. (#27)

### Upgrade

- If `engine.init` throws for an `access` rule or an RLS policy, correct the rule that
  the error names. Then make sure that the rule gives the access that you want.
- If a migration has a statement that PostgreSQL refuses in a transaction, set
  `transaction: false` on the migration. Give the pool two connections or more.
- If your code reads related records with `includeDepth`, accept `null` and shorter
  arrays.
- If your code calls `AclEngine.pruneRead`, pass `{ actor, modelSpec, row }`.
- If you have a custom `ServiceRegistry`, add the `runInScope` method.
- If your code reads `RlsWhere` nodes, handle the `in` and `custom` types and a
  boolean `eq` value.

## 0.4.0 - 2026-12-28

### Breaking changes

- `safeSync` compares each column of an existing table with the DSL, also on the first
  sync with no snapshot. A DSL type that is narrower than the live column throws
  `SafeSyncNarrowingBlockedError`. Before, safeSync skipped this column with no error.
  If a migration widened a column, change the DSL to match the column. (#11)
- `safeSync` blocks the removal of a `unique` or `many` index from the DSL. A change of
  the index columns or of the column order is a removal. Before, safeSync did not
  detect the removal. (#11)

### Fixed

- In a request context, each SQL statement has the `/* traceId=<id> */` comment. Before,
  the comment did not reach the SQL. A `traceId` with characters other than
  `A-Z`, `a-z`, `0-9`, `_`, `.` and `-`, or with more than 128 characters, gives no
  comment. (#11)
- `safeSync` logs a warning for a live column type that it cannot compare with the DSL.
  Before, it skipped the column with no message. (#11)

### Upgrade

- If `safeSync` throws `SafeSyncNarrowingBlockedError` for a column that a migration
  widened, change the DSL type to match the live column.
- Keep each `unique` and `many` index in the DSL, with the same columns in the same
  order. `safeSync` blocks a removal.

## 0.3.0 - 2026-12-25

### Breaking changes

- The CRUD service writes the workflow event in the data transaction. The
  `afterPersist` and `response` pipelines now run inside the transaction. An error in
  these pipelines, or in the outbox write, rolls back the create, update or delete.
  (#10)

### Added

- `WorkflowWorker` and the `workflowWorker` service. The worker runs the scheduler,
  the replayer, the outbox retention job and the runner. Set it in
  `workflows.worker` and `workflows.outbox.retention`. (#10)
- The `workflow_state` field on the outbox model. The runner keeps the state of each
  workflow for each event in it. (#10)
- `enginehq init` scaffolds `dsl/meta/workflow_scheduler_kv.json`, and the outbox
  model has the `workflow_state` field. The examples have both. (#10)
- `workflowEngine.emitEvent` and `emitModelEvent` take `{ transaction }` as a second
  argument. (#10)

### Fixed

- `enginehq workflows worker` runs the scheduler, the replayer and the retention job.
  `interval` and `datetime` triggers fire, stale `processing` events go back to
  `pending`, and the retention policy runs. (#10)
- The runner reads the workflow `retry` field. A retry runs only the workflows that
  are not done. A workflow that succeeded does not run again. (#10)
- A delete writes the soft delete and the workflow event in one transaction. (#10)
- The outbox store sets `created_at` and `updated_at` on each event. The retention job
  and the replayer need these fields. (#10)
- `enginehq workflows worker` sends `SIGINT` and `SIGTERM` to the worker process, so a
  process manager can stop the worker cleanly. (#10)

### Upgrade

- Add `"workflow_state": { "type": "jsonb" }` to
  `dsl/meta/workflow_events_outbox.json`, then run `enginehq sync`. Without this
  field, the runner writes a warning, and a retry runs every matched workflow again.
- Add `dsl/meta/workflow_scheduler_kv.json` with a `key` field (string, primary,
  length 255) and a `value` field (string). Without this model, the scheduler keeps its
  state in memory, and a worker restart can emit an event again.
- The workflow `retry.maxAttempts` field is the total number of attempts. A value of 0
  or 1 gives one attempt and no retry.
- The `workflows.worker` and `workflows.outbox.retention` settings are optional. The
  default retention mode is `none`, so the worker does not delete or archive events
  until you set a retention policy.

## 0.2.0 - 2026-12-24

### Breaking changes

- `createEngineExpressApp` is async. It returns `Promise<Express>`. Use `await` at each
  call site.
- The generic CRUD router mounts at `http.crudPath`. The default is `/api/crud`. In
  0.1.2 the router mounted at `/api`.
- Per-model pipeline specs are in the DSL, in `model.pipelines`. The `pipeline/`
  folder holds only pipeline function code: ops, validators and transforms.
- Safe sync is mandatory. An app must have the `dsl` snapshot meta model.
  `enginehq init` scaffolds `dsl/meta/dsl.json`.
- The JWT secret must have 32 or more characters. The scaffolds and the examples have
  no `dev` fallback secret. (#14)

### Added

- `enginehq sync` command for safe schema sync.
- DB-backed workflow registry: `engine.workflows.registry = "db"`, the `workflow` meta
  model and the `enginehq workflows sync` command. The `workflow` model has `slug`,
  `name` and `description` fields.
- Workflow management through the generic CRUD router, with ACL and RLS from
  `workflow.access`. A CRUD write updates the in-memory workflow registry. A restart
  is not necessary.
- Field-level validators and transforms in `pipeline/`. `enginehq` loads them, and the
  DSL calls them by name.
- File-based routing with a route autoloader. The `http.basePath`, `http.crudPath`,
  `http.adminPath` and `http.routesPath` settings set the route paths.
- Structured logging with `LogManager` and a request context.
- End-to-end tracing. The Express middleware, the workflow runner and the Sequelize
  queries carry a `traceId`.
- Pretty log output for development in the CLI.
- Built-in auth routes (`auth.local`): `POST /register`, `/login`, `/refresh`,
  `/logout` and `GET /me` under `<basePath>/auth`.
- The runtime sets a JWT `actorResolver` when `auth.jwt.accessSecret` has a value.
- An app can set `resolveActor` in `enginejs.config.ts`. It replaces the JWT actor
  resolver. (#7)
- `hashPassword` and `verifyPasswordHash` (PBKDF2-SHA256) in `@enginehq/auth`.
- `hashPassword` pipeline op, so CRUD writes hash passwords. (#7)
- `enginehq init --auth` scaffolds a user model, the `auth.local` config and
  `dsl/meta/auth_session.json`.
- Configurable auth session store. `auth.sessions.store` accepts `auto` (the default),
  `memory` or `model`. `auth.sessions.modelKey` sets the model (default
  `auth_session`). A store in the service registry as `authSessionStore` has
  priority. The runtime logs the store that it uses.
- `SequelizeAuthSessionStore` is also exported from the root of `@enginehq/auth`.
- Each `bypassAclRls` call writes the info log line `[crud] audited bypass`. (#14)
- Link shortener example with analytics, ACL, RLS and workflows.

### Changed

- The default DSL schema is versioned and ships with EngineJS. An app does not need
  its own `dsl/schema.json`.
- `CrudService` in `@enginehq/core` does all CRUD operations. It supports complex
  filters, deep includes and atomic junction updates. The Express CRUD router calls
  `CrudService`.
- The payload processing utilities moved from `@enginehq/express` to `@enginehq/core`.
- `enginehq init` scaffolds `enginehq start` and `enginehq dev` scripts.
- The project targets Node.js 22 or later.

### Fixed

- `enginehq start` and `enginehq dev` start the app. Before, the commands exited 0
  with no output. The runtime also uses `http.host`.
- File-based routes with a dynamic segment, such as `routes/r/[slug].ts`, mount at the
  correct path. A route module can read a parameter in the middle of the path.
- The CLI scaffold served the hello route at `/api/hello/api/hello`.
- `@enginehq/express` declares its dependency on `@enginehq/auth`.
- `POST /auth/logout` revokes the session. Before, the refresh token stayed valid.
- Login finds the user with an exact email match. Before, login checked the password
  against the newest user. (#7)
- With `workflows.registry: 'db'`, a CRUD write to a workflow updates the runtime
  registry again.
- `CrudService.read` with `bypassAclRls` runs the response pipeline. (#5)
- The bypass paths and the delete path run all pipeline phases. A bypass update runs
  `hashPassword`. (#15)
- CRUD query defects (#16):
  - `find` searches `auto_name` and the `canfind` fields.
  - A filter on a `save: false` field does not reach SQL.
  - Filters on integer and bigint junction fields work.
  - A `*` in a filter value matches any text.
  - `includeDeleted` and `includeArchived` accept only `1`, `true` and `yes`.
  - `read` limits `includeDepth` to 10, as `list` does.

### Security

- An RLS `via` chain that cannot convert denies all rows. `engine.init` rejects an
  invalid `via` chain. (#14)
- `CrudService` applies the RLS write guard again after the pipelines. (#14)
- A `via` create or update policy checks the written row inside the write
  transaction. (#14)
- Register ignores the roles that the client sends. (#7)
- The `enginehq init --auth` user model hides `password_hash` and denies anonymous
  create, read and update. (#7)

### Repository

- A GitHub Actions workflow runs build, typecheck, unit tests and integration tests.
  It fails if an integration test skips.
- The integration tests run only on PostgreSQL. SQLite is removed.
- Conductor and the `specs/` directory are removed. `AGENTS.md`, `CLAUDE.md` and
  `docs/framework/` hold the project rules and documentation. (#13)
- `RELEASING.md` gives a release procedure for the current repository. (#17)

## 0.1.2 - 2026-01-06

See the [v0.1.2 GitHub release](https://github.com/enginehq-labs/enginejs/releases/tag/v0.1.2).

## 0.1.1 - 2026-01-06

See the [v0.1.1 GitHub release](https://github.com/enginehq-labs/enginejs/releases/tag/v0.1.1).

## 0.1.0 - 2026-01-06

See the [v0.1.0 GitHub release](https://github.com/enginehq-labs/enginejs/releases/tag/v0.1.0).
