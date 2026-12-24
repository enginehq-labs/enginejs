import type { Model, ModelStatic } from 'sequelize';

import type { WorkflowOutboxEvent } from './types.js';

export type OutboxEnqueueResult = { id: string | number };

/**
 * Options for one enqueue call.
 * `transaction` is the database transaction of the data change. When you give it, the
 * store writes the event in that transaction, so the data change and the event commit
 * together or roll back together.
 */
export type OutboxEnqueueOptions = { transaction?: unknown };

export interface WorkflowOutboxStore {
  enqueue: (evt: WorkflowOutboxEvent, opts?: OutboxEnqueueOptions) => Promise<OutboxEnqueueResult>;
}

export class InMemoryWorkflowOutboxStore implements WorkflowOutboxStore {
  readonly events: WorkflowOutboxEvent[] = [];
  private seq = 1;

  async enqueue(evt: WorkflowOutboxEvent, _opts?: OutboxEnqueueOptions): Promise<OutboxEnqueueResult> {
    const id = evt.id ?? this.seq++;
    const stored = { ...evt, id };
    this.events.push(stored);
    return { id };
  }
}

export class SequelizeWorkflowOutboxStore implements WorkflowOutboxStore {
  constructor(private readonly model: ModelStatic<Model>) {}

  async enqueue(evt: WorkflowOutboxEvent, opts: OutboxEnqueueOptions = {}): Promise<OutboxEnqueueResult> {
    const attrs = (this.model as any).rawAttributes || {};
    const now = new Date();
    const values: Record<string, unknown> = {
      model: evt.model,
      action: evt.action,
      before: evt.before,
      after: evt.after,
      changed_fields: evt.changedFields,
      origin: evt.origin,
      origin_chain: evt.originChain,
      parent_event_id: evt.parentEventId,
      trace_id: evt.traceId,
      actor: evt.actor,
      status: evt.status,
      attempts: evt.attempts,
      next_run_at: evt.nextRunAt ?? null,
    };
    // The retention job reads created_at and the replayer reads updated_at.
    if (attrs.created_at) values.created_at = now;
    if (attrs.updated_at) values.updated_at = now;

    const row = await (this.model as any).create(values, opts.transaction ? { transaction: opts.transaction } : undefined);
    const id = (row as any)?.get?.('id') ?? (row as any)?.id;
    return { id: id ?? 'unknown' };
  }
}
