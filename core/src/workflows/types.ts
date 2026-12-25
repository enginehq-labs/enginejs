import type { Actor } from '../actors/types.js';

export type WorkflowEventAction = 'create' | 'update' | 'delete' | 'interval' | 'datetime';

export type WorkflowOutboxStatus = 'pending' | 'processing' | 'done' | 'failed' | 'archived';

/**
 * The state of one workflow for one event.
 * The runner keeps it in the `workflow_state` column of the outbox row.
 */
export type WorkflowRunState = {
  status: 'pending' | 'done' | 'failed';
  attempts: number;
  nextRunAt?: string;
  error?: string;
};

export type WorkflowOutboxEvent = {
  id?: string | number;
  model: string;
  action: WorkflowEventAction;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  changedFields: string[];

  origin?: string;
  originChain?: string[];
  parentEventId?: string | number;
  traceId?: string;
  actor?: Pick<Actor, 'isAuthenticated' | 'subjects' | 'roles' | 'claims' | 'sessionId'>;

  status: WorkflowOutboxStatus;
  attempts: number;
  nextRunAt?: string;
  createdAt?: string;
  workflowState?: Record<string, WorkflowRunState>;
};
