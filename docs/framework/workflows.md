# EngineJS Framework: Durable Workflows & Outbox

## Introduction
EngineJS provides a built-in mechanism for executing durable business logic using the outbox pattern. The outbox write is part of the data transaction (see "Event Emission"). The runner runs side effects (e.g., sending emails, updating external systems, or running complex aggregations) after the data change.

## Outbox
The core of the workflow system is the `workflow_events_outbox` model.

### Event Emission
When workflows are enabled, a data operation (e.g., via the CRUD service) emits an event into the outbox.
- **Atomic:** The CRUD service writes the event in the same transaction as the data change. This applies to create, update and delete. The data change and the event commit together. If one write fails, both roll back.
- **Pipelines in the transaction:** The `afterPersist` and `response` pipelines run inside the transaction, before the event write. An error in these pipelines rolls back the data change.
- **Emit in your own transaction:** `workflowEngine.emitEvent(args, { transaction })` writes the event in the transaction that you give.
- **Payload Capture:** Events capture the `before` and `after` state of the record, as well as the `actor` (identity) and `origin` of the request.
- **Status Tracking:** Events start in a `pending` status.

## Workflow Triggers
Workflows are triggered by events in the outbox that match specific criteria:

1. **`model` Triggers**: Fires when a specific model undergoes a specific action (`create`, `update`, `delete`).
2. **`interval` Triggers**: Fires at regular time intervals (e.g., every 5 minutes). The `WorkflowScheduler` emits these events. The workflow worker runs the scheduler.
3. **`datetime` Triggers**: Fires when a specific datetime field on a model record is reached (e.g., 2 hours before `appointment.appointment_at`). Write the field as `model.field`.

## Workflow Runner
The `WorkflowRunner` is responsible for processing pending events.

### Execution Cycle
1. **Claiming**: The runner reads up to `claimLimit` `pending` events (default 10), then claims each one with a conditional update to `processing`.
2. **Matching**: For each event, the runner finds all workflows whose triggers match the event criteria.
3. **Impersonation (Actor Modes)**: Workflows execute with a specific security context:
    - **`inherit`**: Uses the identity of the actor who emitted the event.
    - **`system`**: Uses a privileged system actor that bypasses ACL/RLS.
    - **`impersonate`**: Reads a subject ID from a path in the event (`idFrom`), and adds that subject to the inherited actor. The actor keeps its roles and claims, gets an `impersonating` claim, and is marked authenticated.
4. **Step Execution**: The runner executes the workflow steps sequentially. Built-in steps include `crud.create`, `crud.list`, `db.update`, `log` and `custom`.
5. **Workflow State**: The runner keeps the state of each matched workflow in the `workflow_state` field of the event. The state has `status` (`pending`, `done` or `failed`), `attempts`, `nextRunAt` and `error`. The runner saves the state after each workflow.
6. **Completion**: When all matched workflows are `done`, the event status is `done`. When no workflow is `pending` and one or more workflows are `failed`, the event status is `failed`.

### Error Handling & Retries
- **Per-Workflow Retry**: When a workflow fails, the runner sets that workflow to `pending` with a `nextRunAt` time from an exponential backoff. The event stays `pending`, and its `next_run_at` is the earliest `nextRunAt`. A retry runs only the workflows that are not `done`.
- **Retry Settings**: Each workflow uses its spec `retry` field: `maxAttempts`, `baseDelayMs` and `maxDelayMs`. A missing value comes from the runner options, then from the defaults: 5 attempts and a backoff from 1000 ms to 60000 ms. `maxAttempts` is the total number of attempts. A value of 0 or 1 gives one attempt and no retry.
- **Non-Retryable Errors**: Specific errors (e.g., validation failures or ACL denials) set the workflow to `failed` immediately.
- **Max Attempts**: A workflow is `failed` on the failed attempt that reaches its limit.
- **Missing `workflow_state` Field**: If the outbox model has no `workflow_state` field, the runner writes one warning. A retry then runs every matched workflow again, and all workflows share the event attempt count. Add `"workflow_state": { "type": "jsonb" }` to `dsl/meta/workflow_events_outbox.json`, then run `enginehq sync`.

```json
{
  "triggers": [{ "type": "model", "model": "order", "actions": ["create"] }],
  "steps": [{ "op": "custom", "name": "sendInvoice" }],
  "retry": { "maxAttempts": 3, "baseDelayMs": 5000, "maxDelayMs": 60000 }
}
```

## Support Systems
- **`WorkflowScheduler`**: On each `runOnce` call, emits the `interval` events that are due and the `datetime` events not yet emitted. Interval state is in the `workflow_scheduler_kv` model, or in memory if that model is missing. Only `datetime` triggers query model rows. Use the `workflow_scheduler_kv` model in production. With the in-memory store, a worker restart can emit an `interval` event early and emit a `datetime` event again.
- **`WorkflowReplayer`**: Identifies events stuck in `processing` for too long (stale) and returns them to `pending`. It needs an `updated_at` column on the outbox.
- **`WorkflowOutboxMaintenance`**: Applies the retention policy. It needs `retentionDays` above 0 and a `created_at` column. `none` (the default) does nothing, `archive` sets old `done` and `failed` events to `archived`, and `delete` removes old done, failed and archived events, up to 1000 for each call.

## Workflow Worker
`enginehq workflows worker` starts the `WorkflowWorker` (the `workflowWorker` service). Each cycle does these steps:

1. It runs the scheduler, the replayer and the retention job, if their intervals are over.
2. It runs the runner one time.
3. It waits `pollIntervalMs` if the runner claimed no event.

An error in one job does not stop the other jobs. The worker stops on `SIGINT` or `SIGTERM`.

Set the worker in `workflows.worker`, and the retention policy in `workflows.outbox.retention`. Each interval is in ms. Set an interval to 0 to stop that job.

```ts
workflows: {
  enabled: true,
  worker: {
    pollIntervalMs: 5000, // default 5000
    schedulerIntervalMs: 60000, // default 60000
    replayIntervalMs: 60000, // default 60000
    staleMs: 300000, // default 300000
    maintenanceIntervalMs: 3600000, // default 3600000
  },
  outbox: {
    retention: { mode: 'archive', days: 30, batchLimit: 1000 }, // default mode 'none'
  },
},
```

Run one worker process for the scheduler. Two schedulers can emit the same `interval` event two times.

## Custom Steps
Custom workflow steps can be registered via plugins as services with the name `workflows.step.<step_name>`. The step function receives `{ event, actor, args }`.
