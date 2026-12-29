import { Op, type Model, type ModelStatic, type Sequelize } from 'sequelize';
import { RequestContext } from '../observability/context.js';

import type { Actor } from '../actors/types.js';
import type { EngineConfig } from '../config/types.js';
import { AclEngine } from '../acl/engine.js';
import { createRlsEngine } from '../rls/fromServices.js';
import type { ServiceRegistry } from '../services/types.js';
import type { WorkflowRegistry } from '../services/types.js';
import type { WorkflowOutboxEvent, WorkflowOutboxStatus, WorkflowRunState } from './types.js';
import type { WorkflowSpec, WorkflowStep, WorkflowValue } from './spec.js';
import { isSubjectId, whereNeedsRowCheck, type RlsWhere } from '../rls/where.js';
import { rlsWhereToSequelize } from '../rls/toSequelizeWhere.js';
import { CrudService } from '../crud/service.js';
import type { Logger } from '../observability/types.js';

class WorkflowNonRetryableError extends Error {
  readonly nonRetryable = true;
  constructor(message: string) {
    super(message);
    this.name = 'WorkflowNonRetryableError';
  }
}

function getPath(obj: unknown, path: string): unknown {
  const parts = path.split('.').filter(Boolean);
  let cur: any = obj;
  for (const p of parts) {
    if (cur == null) return undefined;
    cur = cur[p];
  }
  return cur;
}

function resolveValue(v: WorkflowValue, ctx: { event: WorkflowOutboxEvent }): unknown {
  if (v && typeof v === 'object' && !Array.isArray(v) && 'from' in v) {
    return getPath(ctx.event, String((v as any).from));
  }
  return v;
}

function safeFields(model: ModelStatic<Model>, updates: Record<string, unknown>): Record<string, unknown> {
  const attrs = (model as any).rawAttributes || {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(updates)) {
    if (k in attrs) out[k] = v;
  }
  return out;
}

function safeWhere(model: ModelStatic<Model>, where: Record<string, unknown>): Record<string, unknown> {
  const attrs = (model as any).rawAttributes || {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(where)) {
    if (k in attrs) out[k] = v;
  }
  return out;
}

function parseWorkflowState(raw: unknown): Record<string, WorkflowRunState> | undefined {
  let v: unknown = raw;
  if (typeof v === 'string') {
    try {
      v = JSON.parse(v);
    } catch {
      return undefined;
    }
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  return v as Record<string, WorkflowRunState>;
}

function nowIso() {
  return new Date().toISOString();
}

function backoffMs(attempt: number, baseDelayMs: number, maxDelayMs: number): number {
  const raw = baseDelayMs * Math.pow(2, Math.max(0, attempt - 1));
  return Math.min(maxDelayMs, Math.max(baseDelayMs, Math.floor(raw)));
}

/**
 * Returns the retry policy for one workflow.
 * The workflow `retry` field comes first, then the runner options, then the defaults:
 * 5 attempts and a backoff from 1000 ms to 60000 ms.
 * `maxAttempts` is the total number of attempts. A value of 0 or 1 gives one attempt and no retry.
 */
export function retryPolicy(
  spec: Pick<WorkflowSpec, 'retry'> | undefined,
  opts: WorkflowRunnerOptions,
): { maxAttempts: number; baseDelayMs: number; maxDelayMs: number } {
  const r = spec?.retry ?? {};
  const pick = (a: unknown, b: unknown, d: number) => {
    for (const v of [a, b]) {
      const n = Number(v);
      if (v != null && Number.isFinite(n) && n >= 0) return n;
    }
    return d;
  };
  const maxAttempts = Math.max(1, Math.floor(pick(r.maxAttempts, opts.maxAttempts, 5)));
  const baseDelayMs = pick(r.baseDelayMs, opts.baseDelayMs, 1000);
  const maxDelayMs = Math.max(baseDelayMs, pick(r.maxDelayMs, opts.maxDelayMs, 60_000));
  return { maxAttempts, baseDelayMs, maxDelayMs };
}

function normalizeWorkflowSpec(name: string, spec: unknown): WorkflowSpec | null {
  if (!spec || typeof spec !== 'object') return null;
  const triggers = (spec as any).triggers;
  const steps = (spec as any).steps;
  if (!Array.isArray(triggers) || !Array.isArray(steps)) return null;
  return { name, ...(spec as any) } as WorkflowSpec;
}

function matchesModelTrigger(spec: WorkflowSpec, evt: WorkflowOutboxEvent): boolean {
  for (const t of spec.triggers || []) {
    if (!t || typeof t !== 'object') continue;
    if ((t as any).type !== 'model') continue;
    if (String((t as any).model) !== evt.model) continue;
    const actions = Array.isArray((t as any).actions) ? (t as any).actions.map(String) : [];
    if (actions.includes(evt.action)) return true;
  }
  return false;
}

function matchesIntervalTrigger(spec: WorkflowSpec, evt: WorkflowOutboxEvent): boolean {
  if (evt.action !== 'interval') return false;
  const payload = evt.after as any;
  const unit = payload && typeof payload === 'object' ? String(payload.unit ?? '') : '';
  const value = payload && typeof payload === 'object' ? Number(payload.value ?? NaN) : NaN;
  if (!unit || !Number.isFinite(value)) return false;

  for (const t of spec.triggers || []) {
    if (!t || typeof t !== 'object') continue;
    if ((t as any).type !== 'interval') continue;
    if (String((t as any).unit) !== unit) continue;
    if (Number((t as any).value) !== value) continue;
    return true;
  }
  return false;
}

function matchesDatetimeTrigger(spec: WorkflowSpec, evt: WorkflowOutboxEvent): boolean {
  if (evt.action !== 'datetime') return false;
  const meta = evt.before as any;
  if (!meta || typeof meta !== 'object') return false;
  const field = String(meta.field ?? '');
  const direction = String(meta.direction ?? '');
  const unit = meta.unit != null ? String(meta.unit) : undefined;
  const value = meta.value != null ? Number(meta.value) : undefined;
  if (!field || !direction) return false;

  for (const t of spec.triggers || []) {
    if (!t || typeof t !== 'object') continue;
    if ((t as any).type !== 'datetime') continue;
    if (String((t as any).field) !== field) continue;
    if (String((t as any).direction) !== direction) continue;
    if (unit != null && String((t as any).unit) !== unit) continue;
    if (value != null && Number((t as any).value) !== value) continue;
    return true;
  }
  return false;
}

function inheritActor(evt: WorkflowOutboxEvent): Actor {
  return (
    (evt.actor as any) ??
    ({
      isAuthenticated: false,
      subjects: {},
      roles: [],
      claims: {},
    } satisfies Actor)
  );
}

function actorFor(spec: WorkflowSpec, evt: WorkflowOutboxEvent): { actor: Actor; mode: NonNullable<WorkflowSpec['actorMode']> } {
  const mode = spec.actorMode ?? 'inherit';
  if (mode === 'inherit') return { actor: inheritActor(evt), mode };
  if (mode === 'system') {
    return {
      actor: {
        isAuthenticated: true,
        subjects: {},
        roles: ['system'],
        claims: { system: true },
      },
      mode,
    };
  }

  const base = inheritActor(evt);
  const imp = spec.impersonate;
  if (!imp) throw new Error('Workflow actorMode=impersonate requires spec.impersonate');
  const id = getPath(evt, String(imp.idFrom));
  if (id == null || id === '') throw new Error(`Impersonation idFrom did not resolve: ${imp.idFrom}`);

  const subject = String(imp.subject);
  const type = String(imp.type ?? subject);
  const model = String(imp.model ?? subject);

  return {
    actor: {
      isAuthenticated: true,
      subjects: {
        ...(base.subjects || {}),
        [subject]: { type, model, id: id as any },
      },
      roles: base.roles || [],
      claims: { ...(base.claims || {}), impersonating: subject },
      ...(base.sessionId ? { sessionId: base.sessionId } : {}),
    },
    mode,
  };
}

export type WorkflowRunnerOptions = {
  claimLimit?: number;
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
};

export class WorkflowRunner {
  private warnedNoStateColumn = false;

  constructor(
    private readonly deps: {
      sequelize: Sequelize;
      outboxModel: ModelStatic<Model>;
      models: Record<string, ModelStatic<Model>>;
      workflows: WorkflowRegistry;
      services: ServiceRegistry;
      logger: Logger;
    },
  ) {}

  private async setOutboxStatus(id: string | number, updates: Record<string, unknown>) {
    const out = safeFields(this.deps.outboxModel, updates);
    if (!Object.keys(out).length) return;
    await (this.deps.outboxModel as any).update(out, { where: { id } });
  }

  private async claimOne(id: string | number): Promise<boolean> {
    const updates: Record<string, unknown> = {
      status: 'processing',
      updated_at: nowIso(),
    };
    const safe = safeFields(this.deps.outboxModel, updates);
    const [count] = await (this.deps.outboxModel as any).update(safe, { where: { id, status: 'pending' } });
    return count === 1;
  }

  private async loadEventRow(id: string | number): Promise<WorkflowOutboxEvent | null> {
    const row = await (this.deps.outboxModel as any).findOne({ where: { id }, raw: true });
    if (!row) return null;
    const evt: WorkflowOutboxEvent = {
      id: row.id,
      model: String(row.model),
      action: String(row.action) as any,
      before: row.before ?? null,
      after: row.after ?? null,
      changedFields: (row.changed_fields ?? row.changedFields ?? []) as any,
      origin: row.origin ?? undefined,
      originChain: row.origin_chain ?? row.originChain ?? undefined,
      parentEventId: row.parent_event_id ?? row.parentEventId ?? undefined,
      traceId: row.trace_id ?? row.traceId ?? undefined,
      actor: row.actor ?? undefined,
      status: String(row.status || 'pending') as WorkflowOutboxStatus,
      attempts: Number(row.attempts || 0),
      nextRunAt: row.next_run_at ?? row.nextRunAt ?? undefined,
    };
    const workflowState = parseWorkflowState(row.workflow_state);
    if (workflowState) evt.workflowState = workflowState;
    return evt;
  }

  private listWorkflowNames(): string[] {
    return this.deps.workflows.list();
  }

  private getWorkflowSpec(name: string): WorkflowSpec | null {
    const raw = this.deps.workflows.get(name);
    return normalizeWorkflowSpec(name, raw);
  }

  private async runStep(step: WorkflowStep, ctx: { event: WorkflowOutboxEvent; actor: Actor }): Promise<void> {
    if (step.op === 'log') {
      this.deps.logger.info(`[workflow] ${step.message}`);
      return;
    }

    if (step.op === 'crud.create') {
      const crud = this.deps.services.resolve('crudService', { scope: 'singleton' }) as CrudService;
      const isSystem = ctx.actor?.claims?.system === true;
      const values: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(step.values || {})) values[k] = resolveValue(v, { event: ctx.event });
      try {
        await crud.create({
          actor: ctx.actor,
          modelKey: step.model,
          values,
          options: {
            runPipelines: step.options?.runPipelines !== false,
            runResponsePipeline: false,
            ...(isSystem ? { bypassAclRls: true } : {}),
          },
        });
      } catch (e) {
        const ce = CrudService.toCrudError(e);
        if (ce && ce.code >= 400 && ce.code < 500) throw new WorkflowNonRetryableError(`crud.create failed: ${ce.message}`);
        throw e;
      }
      return;
    }

    if (step.op === 'crud.list') {
      const crud = this.deps.services.resolve('crudService', { scope: 'singleton' }) as CrudService;
      const isSystem = ctx.actor?.claims?.system === true;
      try {
        await crud.list({
          actor: ctx.actor,
          modelKey: step.model,
          query: step.query as any,
          options: {
            runPipelines: step.options?.runPipelines !== false,
            runResponsePipeline: false,
            ...(isSystem ? { bypassAclRls: true } : {}),
          },
        });
      } catch (e) {
        const ce = CrudService.toCrudError(e);
        if (ce && ce.code >= 400 && ce.code < 500) throw new WorkflowNonRetryableError(`crud.list failed: ${ce.message}`);
        throw e;
      }
      return;
    }

    if (step.op === 'db.update') {
      const m = this.deps.models[step.model];
      if (!m) throw new Error(`Unknown model for db.update: ${step.model}`);
      const whereVal = resolveValue(step.where.value, { event: ctx.event });
      const set: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(step.set || {})) set[k] = resolveValue(v, { event: ctx.event });

      const isSystem = ctx.actor?.claims?.system === true;
      if (!isSystem) {
        const dsl = this.deps.services.resolve<any>('dsl', { scope: 'singleton' });
        const config = this.deps.services.resolve<EngineConfig>('config', { scope: 'singleton' });
        const modelSpec = dsl?.[step.model];
        if (!modelSpec) throw new WorkflowNonRetryableError(`Unknown model in DSL: ${step.model}`);

        const acl = new AclEngine();
        const aclRes = acl.can({ actor: ctx.actor, modelKey: step.model, modelSpec, action: 'update' });
        if (!aclRes.allow) throw new WorkflowNonRetryableError(`ACL denied for db.update: ${aclRes.reason}`);

        const denied = [...acl.deniedFields(ctx.actor, modelSpec, 'update')].filter((f) => f in set);
        if (denied.length) throw new WorkflowNonRetryableError(`Field access denied for db.update: ${denied.join(', ')}`);

        const rls = createRlsEngine(config.rls, this.deps.services);
        const scope = rls.scope({ actor: ctx.actor, modelKey: step.model, action: 'update' });
        if (!scope.allow) throw new WorkflowNonRetryableError(`RLS denied for db.update: ${(scope as any).reason || 'denied'}`);

        const guard = rls.writeGuard({ actor: ctx.actor, modelKey: step.model, action: 'update' });
        if (!guard.allow) throw new WorkflowNonRetryableError(`RLS write denied for db.update: ${(guard as any).reason || 'denied'}`);

        if (guard.kind === 'scoped') {
          for (const [k, v] of Object.entries(guard.enforced)) {
            if (k in set && !isSubjectId(set[k], v)) {
              throw new WorkflowNonRetryableError(`RLS write guard mismatch for ${step.model}.${k}`);
            }
            if (guard.mode === 'enforce' && !(k in set)) set[k] = v;
          }
        }

        const parts: any[] = [];
        parts.push(safeWhere(m, { [step.where.field]: whereVal as any }));
        if ((m as any).rawAttributes?.deleted) parts.push({ deleted: false });
        if ((m as any).rawAttributes?.archived) parts.push({ archived: false });
        if ((scope as any).where) parts.push(rlsWhereToSequelize({ sequelize: this.deps.sequelize, models: this.deps.models } as any, step.model, (scope as any).where as RlsWhere));
        if (guard.kind === 'scoped' && Object.keys(guard.enforced).length) parts.push(safeWhere(m, guard.enforced));
        const where = parts.length === 1 ? parts[0]! : { [Op.and]: parts.filter(Boolean) };

        const safeSet = safeFields(m, set);
        const notUpdated = () => new WorkflowNonRetryableError(`db.update updated 0 rows (scoped or not found)`);
        const ruleWhere = (scope as any).where as RlsWhere | null;
        if (!whereNeedsRowCheck(ruleWhere)) {
          const [count] = await (m as any).update(safeSet, { where });
          if (Number(count || 0) === 0) throw notUpdated();
          return;
        }

        // A via or custom rule also checks the new rows, so a step cannot move a row out of the scope.
        const pk = String((m as any).primaryKeyAttribute || 'id');
        const inScope = rlsWhereToSequelize({ sequelize: this.deps.sequelize, models: this.deps.models } as any, step.model, ruleWhere);
        await this.deps.sequelize.transaction(async (transaction) => {
          const rows = (await (m as any).findAll({ attributes: [pk], where, raw: true, transaction, lock: transaction.LOCK.UPDATE })) as any[];
          if (!rows.length) throw notUpdated();
          const ids = { [pk]: rows.map((row) => row[pk]) };
          await (m as any).update(safeSet, { where: ids, transaction });
          const count = await (m as any).count({ where: { [Op.and]: [ids, inScope] }, transaction });
          if (Number(count) !== rows.length) throw new WorkflowNonRetryableError(`RLS write guard mismatch for db.update: ${step.model}`);
        });
        return;
      }

      const safeSet = safeFields(m, set);
      const [count] = await (m as any).update(safeSet, { where: safeWhere(m, { [step.where.field]: whereVal as any }) });
      if (Number(count || 0) === 0) throw new WorkflowNonRetryableError(`db.update updated 0 rows`);
      return;
    }

    if (step.op === 'custom') {
      const serviceName = `workflows.step.${step.name}`;
      if (!this.deps.services.has(serviceName)) throw new Error(`Missing workflow step service: ${serviceName}`);
      const fn = this.deps.services.resolve<any>(serviceName, { scope: 'job' });
      await fn({ event: ctx.event, actor: ctx.actor, args: step.args });
      return;
    }

    throw new Error(`Unknown workflow step op: ${(step as any).op}`);
  }

  /**
   * Returns the workflows that match the event, with their registry keys.
   * The runner keys the workflow state by the registry key, not by `spec.name`,
   * because `spec.name` is a display name.
   */
  private matchWorkflows(evt: WorkflowOutboxEvent): Array<{ key: string; spec: WorkflowSpec }> {
    const matched: Array<{ key: string; spec: WorkflowSpec }> = [];
    for (const name of this.listWorkflowNames()) {
      const spec = this.getWorkflowSpec(name);
      if (!spec) continue;
      if (evt.originChain && evt.originChain.includes(name)) continue;
      if ((evt.action === 'create' || evt.action === 'update' || evt.action === 'delete') && evt.origin === name) continue;
      if (matchesModelTrigger(spec, evt) || matchesIntervalTrigger(spec, evt) || matchesDatetimeTrigger(spec, evt)) {
        matched.push({ key: name, spec });
      }
    }
    return matched;
  }

  private async runWorkflow(key: string, wf: WorkflowSpec, evt: WorkflowOutboxEvent): Promise<void> {
    const { actor, mode } = actorFor(wf, evt);
    if (mode === 'system') {
      this.deps.logger.info('[workflow] audited system actor', { workflow: wf.name, eventId: evt.id });
    } else if (mode === 'impersonate') {
      this.deps.logger.info('[workflow] audited impersonation', {
        workflow: wf.name,
        eventId: evt.id,
        subject: wf.impersonate?.subject,
      });
    }
    await this.deps.services.runInScope('job', { event: evt, actor, workflow: key }, async () => {
      for (const step of wf.steps || []) {
        await this.runStep(step, { event: evt, actor });
      }
    });
  }

  private hasStateColumn(): boolean {
    return !!(this.deps.outboxModel as any).rawAttributes?.workflow_state;
  }

  private warnNoStateColumnOnce() {
    if (this.warnedNoStateColumn) return;
    this.warnedNoStateColumn = true;
    this.deps.logger.warn(
      '[workflow] workflow_events_outbox has no workflow_state field; a retry runs every matched workflow again. Add "workflow_state": { "type": "jsonb" } to the outbox model.',
    );
  }

  /**
   * Runs the matched workflows of one claimed event.
   * The runner keeps the state of each workflow, so a retry runs only the workflows
   * that are not done. Each workflow uses its own `retry` setting (#10).
   * Returns the final event status.
   */
  private async executeEvent(evt: WorkflowOutboxEvent, opts: WorkflowRunnerOptions, now: Date): Promise<WorkflowOutboxStatus> {
    const id = evt.id!;
    const matched = this.matchWorkflows(evt);
    const persistState = this.hasStateColumn();
    if (matched.length && !persistState) this.warnNoStateColumnOnce();

    const state: Record<string, WorkflowRunState> = persistState ? { ...(evt.workflowState ?? {}) } : {};

    for (const { key: name, spec: wf } of matched) {
      // Without the workflow_state field, every workflow shares the event attempt count.
      const cur: WorkflowRunState = state[name] ?? { status: 'pending', attempts: persistState ? 0 : evt.attempts ?? 0 };
      if (cur.status === 'done' || cur.status === 'failed') continue;
      if (cur.nextRunAt && new Date(cur.nextRunAt).getTime() > now.getTime()) continue;

      const policy = retryPolicy(wf, opts);
      try {
        await this.runWorkflow(name, wf, evt);
        state[name] = { status: 'done', attempts: cur.attempts + 1 };
      } catch (e) {
        const attempts = cur.attempts + 1;
        const error = String((e as any)?.message || e);
        this.deps.logger.error('[workflow] workflow failed', { id, workflow: name, attempt: attempts, error });
        if ((e as any)?.nonRetryable || attempts >= policy.maxAttempts) {
          state[name] = { status: 'failed', attempts, error };
        } else {
          const delay = backoffMs(attempts, policy.baseDelayMs, policy.maxDelayMs);
          state[name] = { status: 'pending', attempts, error, nextRunAt: new Date(now.getTime() + delay).toISOString() };
        }
      }
      // Save after each workflow, so a crash does not run a finished workflow again.
      if (persistState) await this.setOutboxStatus(id, { workflow_state: state, updated_at: nowIso() });
    }

    const states = matched.map((m) => state[m.key]).filter((v): v is WorkflowRunState => !!v);
    const pending = states.filter((st) => st.status === 'pending');
    const failedNow = states.some((st) => st.status !== 'done');
    const attempts = failedNow ? (evt.attempts ?? 0) + 1 : evt.attempts ?? 0;

    if (pending.length) {
      // Without the workflow_state field, the next attempt runs every matched workflow again.
      const times = pending.map((st) => st.nextRunAt).filter((v): v is string => !!v).sort();
      await this.setOutboxStatus(id, { status: 'pending', attempts, next_run_at: times[0] ?? null });
      return 'pending';
    }
    if (states.some((st) => st.status === 'failed')) {
      await this.setOutboxStatus(id, { status: 'failed', attempts });
      return 'failed';
    }
    await this.setOutboxStatus(id, { status: 'done', attempts });
    return 'done';
  }

  async runOnce(opts: WorkflowRunnerOptions = {}): Promise<{ processed: number; claimed: number }> {
    const limit = opts.claimLimit ?? 10;
    const now = new Date();
    const dueWhere: any = { status: 'pending' };

    // Only filter by next_run_at when the column exists.
    if ((this.deps.outboxModel as any).rawAttributes?.next_run_at) {
      dueWhere[Op.or] = [{ next_run_at: null }, { next_run_at: { [Op.lte]: now } }];
    }

    const candidates = (await (this.deps.outboxModel as any).findAll({
      where: dueWhere,
      order: [['id', 'ASC']],
      limit,
      raw: true,
    })) as Array<Record<string, any>>;

    let claimed = 0;
    let processed = 0;

    for (const row of candidates) {
      const id = row.id as any;
      const ok = await this.claimOne(id);
      if (!ok) continue;
      claimed++;

      const evt = await this.loadEventRow(id);
      if (!evt) continue;

      try {
        const traceId = evt.traceId || `wf-${evt.id}`;
        const status = await RequestContext.run(traceId, () => this.executeEvent(evt, opts, now));
        if (status === 'done') processed++;
      } catch (e) {
        // An error outside a workflow, such as a database error. Retry the event with the runner defaults.
        const attempts = (evt.attempts ?? 0) + 1;
        this.deps.logger.error('[workflow] event failed', { id, error: String((e as any)?.message || e) });
        const policy = retryPolicy(undefined, opts);
        if ((e as any)?.nonRetryable || attempts >= policy.maxAttempts) {
          await this.setOutboxStatus(id, { status: 'failed', attempts });
        } else {
          const delay = backoffMs(attempts, policy.baseDelayMs, policy.maxDelayMs);
          await this.setOutboxStatus(id, { status: 'pending', attempts, next_run_at: new Date(now.getTime() + delay).toISOString() });
        }
      }
    }

    return { processed, claimed };
  }
}
