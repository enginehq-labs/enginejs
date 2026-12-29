import type { Model, ModelStatic } from 'sequelize';

import type { Actor } from '../actors/types.js';
import type { EngineConfig } from '../config/types.js';
import { AclEngine } from '../acl/engine.js';
import type { RlsEngine } from '../rls/engine.js';
import { createRlsEngine } from '../rls/fromServices.js';
import { whereNeedsRowCheck } from '../rls/where.js';
import { rlsWhereToSequelize } from '../rls/toSequelizeWhere.js';
import type { RlsWhere } from '../rls/where.js';
import type { OrmInitResult } from '../orm/types.js';
import type { DslModelSpec, DslRoot } from '../dsl/types.js';
import { isDslModelSpec } from '../dsl/types.js';
import { PipelineEngine } from '../pipelines/engine.js';
import type { WorkflowEngine } from '../workflows/engine.js';
import type { PipelineRegistry, ServiceRegistry, WorkflowRegistry } from '../services/types.js';
import { validateWorkflowSpec } from '../workflows/validate.js';
import { parseListQuery } from '../query/parser.js';
import { QueryParseError } from '../query/errors.js';
import type { FilterExpr, ListQueryAst, SortSpec } from '../query/types.js';
import { PipelineValidationError } from '../pipelines/errors.js';

import { CrudBadRequestError, CrudForbiddenError, CrudNotFoundError } from './errors.js';
import type { CrudAction, CrudCallOptions, CrudCtx, CrudListQuery, CrudListResult } from './types.js';
import {
  stripVirtualFields,
  pruneUnknownPayload,
  normalizePayloadMultiFields,
  computeChangedFields,
  isVirtualField,
  isStringArrayField,
  isJunctionIntFkField,
} from './utils.js';

function getSequelizeLib(orm: OrmInitResult) {
  const Seq = (orm.sequelize as any).Sequelize ?? (orm.sequelize as any).constructor;
  const { Op, where, fn, col, literal } = Seq as any;
  return { Op, where, fn, col, literal };
}

function getPrimaryKeyField(model: ModelStatic<Model>): string {
  const pk = (model as any).primaryKeyAttributes?.[0];
  return String(pk || 'id');
}



function coerceEmptyToNull(spec: DslModelSpec, payload: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...payload };
  for (const [field, f] of Object.entries(spec.fields || {})) {
    if (!f || typeof f !== 'object') continue;
    const type = String((f as any).type || '').toLowerCase();
    const isNumeric = ['int', 'integer', 'bigint', 'float', 'decimal', 'number'].includes(type);
    const isDatetime = type === 'date' || type === 'datetime';
    const isBool = type === 'boolean';
    if (!isNumeric && !isDatetime && !isBool) continue;
    const val = out[field];
    if (val === '' || (typeof val === 'string' && val.trim() === '')) out[field] = null;
  }
  return out;
}

function computeAutoName(dsl: DslRoot, modelKey: string, row: Record<string, unknown>): string | null {
  const spec = dsl[modelKey];
  if (!isDslModelSpec(spec)) return null;
  const fields = Array.isArray((spec as any).auto_name) ? ((spec as any).auto_name as string[]) : [];
  const parts: string[] = [];
  for (const f of fields) {
    const v = row?.[f];
    if (v == null) continue;
    const s = String(v).trim();
    if (!s) continue;
    parts.push(s);
  }
  if (!parts.length) return null;
  return parts.join('_');
}

async function applyJoinUpdates({
  orm,
  modelKey,
  spec,
  instance,
  joinPayloads,
  transaction,
}: {
  orm: OrmInitResult;
  modelKey: string;
  spec: DslModelSpec;
  instance: any;
  joinPayloads: Record<string, number[]>;
  transaction?: any;
}) {
  const { Op } = getSequelizeLib(orm);
  const pk = getPrimaryKeyField(instance.constructor as any);
  const ownerId = instance?.get ? instance.get(pk) : instance?.[pk];
  const now = new Date();
  for (const [field, ids] of Object.entries(joinPayloads)) {
    const f = spec.fields?.[field] as any;
    const isMultiIntFk =
      f &&
      f.multi === true &&
      (f.type === 'int' || f.type === 'integer' || f.type === 'bigint') &&
      f.source &&
      f.sourceid;
    if (!isMultiIntFk) continue;
    const joinName = `${modelKey}__${field}__to__${String(f.source)}__${String(f.sourceid)}`;
    const Join = (orm.models as any)[joinName];
    if (!Join) continue;
    const ownerIdCol = `${modelKey}Id`;
    const sourceIdCol = `${String(f.source)}Id`;
    const desired = new Set(ids || []);

    const rows = (await Join.findAll({
      where: { [ownerIdCol]: ownerId },
      transaction,
    })) as Array<Record<string, any>>;

    const bySource = new Map<any, Array<any>>();
    for (const r of rows) {
      const sid = r?.get ? r.get(sourceIdCol) : r?.[sourceIdCol];
      if (!bySource.has(sid)) bySource.set(sid, []);
      bySource.get(sid)!.push(r);
    }

    for (const sid of desired) {
      const existing = bySource.get(sid) || [];
      const active = existing.find((r) => !r.deleted && !r.archived);
      if (active) continue;
      const archivedRow = existing.find((r) => r.deleted || r.archived);
      if (archivedRow && f.unique) {
        await archivedRow.update(
          { deleted: false, archived: false, deleted_at: null, archived_at: null, updated_at: now },
          { transaction },
        );
      } else {
        await Join.create(
          { [ownerIdCol]: ownerId, [sourceIdCol]: sid, created_at: now, updated_at: now, deleted: false, archived: false },
          { transaction },
        );
      }
    }

    for (const r of rows) {
      const sid = r?.get ? r.get(sourceIdCol) : r?.[sourceIdCol];
      if (!r.deleted && !r.archived && !desired.has(sid)) {
        await r.update({ archived: true, archived_at: now, updated_at: now }, { transaction });
      }
    }
  }
}

async function attachJunctionIds({
  orm,
  modelKey,
  spec,
  pk,
  rows,
}: {
  orm: OrmInitResult;
  modelKey: string;
  spec: DslModelSpec;
  pk: string;
  rows: Array<Record<string, any>>;
}) {
  const { Op } = getSequelizeLib(orm);
  const junctionFields = Object.entries(spec.fields || {}).filter(([, f]) => (f as any)?.multi === true && (f as any)?.source && (f as any)?.sourceid && ['int', 'integer', 'bigint'].includes(String((f as any)?.type || '').toLowerCase()));
  if (!junctionFields.length || !rows.length) return;

  const ownerIdCol = `${modelKey}Id`;
  const ownerIds = [...new Set(rows.map((r) => r[pk]).filter((x) => x != null))] as Array<string | number>;
  if (!ownerIds.length) return;

  for (const [field, f] of junctionFields) {
    const joinName = `${modelKey}__${field}__to__${String((f as any).source)}__${String((f as any).sourceid)}`;
    const joinModel = (orm.models as any)[joinName];
    if (!joinModel) continue;
    const sourceIdCol = `${String((f as any).source)}Id`;

    const joinRows = (await joinModel.findAll({
      where: { [ownerIdCol]: { [Op.in]: ownerIds }, deleted: false, archived: false },
      attributes: [ownerIdCol, sourceIdCol],
      raw: true,
    })) as Array<Record<string, any>>;

    const map = new Map<string | number, Array<string | number>>();
    for (const jr of joinRows) {
      const ownerId = jr[ownerIdCol] as any;
      const sourceId = jr[sourceIdCol] as any;
      if (ownerId == null || sourceId == null) continue;
      const arr = map.get(ownerId) ?? [];
      arr.push(sourceId);
      map.set(ownerId, arr);
    }
    for (const r of rows) {
      const id = r[pk];
      const arr = map.get(id) ?? [];
      arr.sort((a: any, b: any) => (a > b ? 1 : a < b ? -1 : 0));
      r[field] = arr;
    }
  }
}

/** The caller that related records must be visible to. A bypass call has none. */
type RelatedAccess = { actor: Actor; dsl: DslRoot; rls: RlsEngine };

/**
 * The filter that limits a related model to the records that the actor can read from it.
 * It returns null when there is no limit, and a filter with no rows when access is denied.
 */
function relatedWhere(
  orm: OrmInitResult,
  { actor, dsl, rls }: RelatedAccess,
  modelKey: string,
  action: 'list' | 'read',
): any {
  const { Op } = getSequelizeLib(orm);
  const none = { [Op.or]: [] };
  const spec = dsl[modelKey];
  if (!isDslModelSpec(spec)) return none;
  if (!new AclEngine().can({ actor, modelKey, modelSpec: spec, action: 'read' }).allow) return none;
  const scope = rls.scope({ actor, modelKey, action });
  if (!scope.allow) return none;
  return rlsWhereToSequelize(orm, modelKey, scope.where);
}

/**
 * The filter for the soft deleted rows of a model. A caller sees them only with the delete
 * right: the delete ACL, and the delete RLS rule, which also limits the deleted rows.
 * It returns `allowed: false` with a filter for live rows when the caller has no right.
 */
function deletedRows(
  orm: OrmInitResult,
  { actor, dsl, rls }: RelatedAccess,
  modelKey: string,
  includeDeleted: boolean,
): { allowed: boolean; where: any } {
  const live = { deleted: false };
  if (!includeDeleted) return { allowed: true, where: live };
  const spec = dsl[modelKey];
  if (!isDslModelSpec(spec)) return { allowed: false, where: live };
  if (!new AclEngine().can({ actor, modelKey, modelSpec: spec, action: 'delete' }).allow) return { allowed: false, where: live };
  const scope = rls.scope({ actor, modelKey, action: 'delete' });
  if (!scope.allow) return { allowed: false, where: live };
  const mine = rlsWhereToSequelize(orm, modelKey, scope.where);
  return { allowed: true, where: mine ? { [getSequelizeLib(orm).Op.or]: [live, mine] } : null };
}

/** deletedRows for the model of the request, where a missing right is an error. */
function requestedRows(orm: OrmInitResult, access: RelatedAccess, modelKey: string, includeDeleted: boolean): any {
  const { allowed, where } = deletedRows(orm, access, modelKey, includeDeleted);
  if (!allowed) throw new CrudForbiddenError('includeDeleted needs the delete right');
  return where;
}

async function addFkAutoNames({
  orm,
  dsl,
  modelKey,
  rows,
  transaction,
  access,
}: {
  orm: OrmInitResult;
  dsl: DslRoot;
  modelKey: string;
  rows: Array<Record<string, any>>;
  transaction?: any;
  access?: RelatedAccess;
}) {
  const spec = dsl[modelKey];
  if (!isDslModelSpec(spec)) return;
  const targets: Array<{ field: string; source: string; sourceid: string }> = [];
  for (const [field, f] of Object.entries(spec.fields || {})) {
    if (!f || typeof f !== 'object') continue;
    if ((f as any).multi === true) continue;
    const source = (f as any).source;
    const sourceid = (f as any).sourceid;
    if (source && sourceid) targets.push({ field, source: String(source), sourceid: String(sourceid) });
  }
  if (!targets.length || !rows.length) return;

  for (const target of targets) {
    const targetSpec = dsl[target.source];
    const targetModel = (orm.models as any)[target.source];
    if (!isDslModelSpec(targetSpec) || !targetModel) continue;

    const ids = [...new Set(rows.map((r) => r[target.field]).filter((v) => v != null))];
    if (!ids.length) continue;

    const where: any = { [target.sourceid]: { [getSequelizeLib(orm).Op.in]: ids } };
    if ((targetModel as any).rawAttributes?.deleted) where.deleted = false;
    if ((targetModel as any).rawAttributes?.archived) where.archived = false;

    const visible = access ? relatedWhere(orm, access, target.source, 'read') : null;
    const found = (await targetModel.findAll({
      where: visible ? { [getSequelizeLib(orm).Op.and]: [where, visible] } : where,
      attributes: [target.sourceid, 'auto_name'],
      raw: true,
      ...(transaction ? { transaction } : {}),
    })) as Array<Record<string, any>>;
    const map = new Map<any, string | null>();
    for (const r of found) map.set(r[target.sourceid], r.auto_name ?? null);
    for (const row of rows) {
      const v = row[target.field];
      row[`${target.field}_auto_name`] = map.has(v) ? map.get(v) ?? null : null;
    }
  }
}

function pruneRowToDsl(spec: DslModelSpec, row: Record<string, any>): Record<string, any> {
  const allowed = new Set(Object.keys(spec.fields || {}));
  
  // also allow includes whose alias matches the field's 'as' or 'source'
  for (const f of Object.values(spec.fields || {})) {
    if (!f || typeof f !== 'object') continue;
    if ((f as any).multi) continue;
    const source = (f as any).source;
    if (source) {
      const alias = (f as any).as || String(source);
      allowed.add(alias);
    }
  }

  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(row || {})) {
    if (allowed.has(k) || k.endsWith('_auto_name')) out[k] = v;
  }
  return out;
}

/** Rejects a client value for a field that the actor cannot write. */
function assertFieldsAllowed(
  actor: Actor,
  spec: DslModelSpec,
  action: 'create' | 'update',
  values: Record<string, unknown>,
): void {
  const denied = [...new AclEngine().deniedFields(actor, spec, action)].filter((f) => f in values);
  if (denied.length) throw fieldsDenied(denied);
}

function fieldsDenied(fields: string[]): CrudForbiddenError {
  const e = new CrudForbiddenError('Field access denied');
  (e as any).errors = Object.fromEntries(fields.map((f) => [f, 'Forbidden']));
  return e;
}

/**
 * The names that a query of this actor cannot use: each unreadable field, and its column.
 * A filter or sort on such a field would tell its value.
 */
function unreadableNames(actor: Actor, spec: DslModelSpec): Set<string> {
  const names = new AclEngine().deniedFields(actor, spec, 'read');
  for (const field of [...names]) {
    const column = spec.fields[field]?.columnName;
    if (column) names.add(column);
  }
  return names;
}

function applyWriteGuard(args: { guard: any; payload: Record<string, unknown> }): Record<string, unknown> {
  const { guard } = args;
  const payload = { ...args.payload };
  if (!guard || guard.kind !== 'scoped') return payload;

  const errors: Record<string, string> = {};
  for (const [k, v] of Object.entries(guard.enforced || {})) {
    if (guard.mode === 'enforce') payload[k] = v;
    else if (k in payload && payload[k] !== v) errors[k] = 'Forbidden';
  }
  if (Object.keys(errors).length) {
    const e = new CrudForbiddenError('RLS write guard');
    (e as any).errors = errors;
    throw e;
  }
  return payload;
}

/**
 * A via or custom rule guards no field, so the written row is selected with the rule
 * filter. The count runs in the write transaction, and the throw rolls the write back.
 */
async function assertWriteInScope(args: {
  orm: OrmInitResult;
  model: ModelStatic<Model>;
  modelKey: string;
  id: unknown;
  where: RlsWhere | null;
  transaction: any;
}): Promise<void> {
  if (!whereNeedsRowCheck(args.where)) return;
  const pk = getPrimaryKeyField(args.model);
  const { Op } = getSequelizeLib(args.orm);
  const count = await (args.model as any).count({
    where: { [Op.and]: [{ [pk]: args.id }, rlsWhereToSequelize(args.orm, args.modelKey, args.where)] },
    transaction: args.transaction,
  });
  if (!count) throw new CrudForbiddenError('RLS write guard');
}

function modelSpec(dsl: DslRoot, modelKey: string): DslModelSpec {
  const spec = dsl[modelKey];
  if (!isDslModelSpec(spec)) throw new CrudNotFoundError(`Unknown model: ${modelKey}`);
  return spec;
}

function getModel(orm: OrmInitResult, modelKey: string): ModelStatic<Model> {
  const m = (orm.models as any)[modelKey] as ModelStatic<Model> | undefined;
  if (!m) throw new CrudNotFoundError(`Unknown model: ${modelKey}`);
  return m;
}



function buildFilterExpr({
  orm,
  modelKey,
  model,
  spec,
  field,
  expr,
}: {
  orm: OrmInitResult;
  modelKey: string;
  model: any;
  spec: DslModelSpec;
  field: string;
  expr: any;
}): any {
  const { Op, where, fn, col, literal } = getSequelizeLib(orm);
  const f = spec.fields?.[field] as any;
  if (!f || isVirtualField(f)) return null;

  if (isJunctionIntFkField(f)) {
    const joinName = `${modelKey}__${field}__to__${String(f.source)}__${String(f.sourceid)}`;
    const joinModel = (orm.models as any)[joinName];
    if (!joinModel) throw new CrudBadRequestError(`Missing junction model for field: ${modelKey}.${field}`);
    const pk = getPrimaryKeyField(model);
    const ownerIdCol = `${modelKey}Id`;
    const sourceIdCol = `${String(f.source)}Id`;

    const v = expr.value;
    const escaped = (orm.sequelize as any).escape(v);
    const sub = `SELECT "${ownerIdCol}" FROM "${joinName}" WHERE "${sourceIdCol}" = ${escaped} AND "deleted" = false AND "archived" = false`;

    if (expr.op === 'ne') return { [pk]: { [Op.notIn]: literal(sub) } };
    if (expr.op !== 'eq') throw new CrudBadRequestError(`Unsupported filter op for junction field: ${expr.op}`);
    return { [pk]: { [Op.in]: literal(sub) } };
  }

  if (isStringArrayField(f)) {
    if (expr.op === 'eq') return { [field]: { [Op.contains]: [expr.value] } };
    if (expr.op === 'ne') return { [Op.not]: { [field]: { [Op.contains]: [expr.value] } } };
    if (expr.op === 'like') {
      const v = String(expr.value || '').replace(/\*/g, '%');
      return where(
        fn('array_to_string', col(field), ' '),
        { [Op.iLike]: v.includes('%') ? v : `%${v}%` }
      );
    }
    throw new CrudBadRequestError(`Unsupported filter op for string[] field: ${expr.op}`);
  }

  const vLike = String(expr.value || '').replace(/\*/g, '%');
  const pattern = vLike.includes('%') ? vLike : `%${vLike}%`;

  if (expr.op === 'eq') return { [field]: expr.value };
  if (expr.op === 'ne') return { [field]: { [Op.ne]: expr.value } };
  if (expr.op === 'gt') return { [field]: { [Op.gt]: expr.value } };
  if (expr.op === 'gte') return { [field]: { [Op.gte]: expr.value } };
  if (expr.op === 'lt') return { [field]: { [Op.lt]: expr.value } };
  if (expr.op === 'lte') return { [field]: { [Op.lte]: expr.value } };
  if (expr.op === 'like') return { [field]: { [Op.iLike]: pattern } };
  if (expr.op === 'range') {
    const parts: any[] = [];
    if (expr.min !== undefined) parts.push({ [field]: { [Op.gte]: expr.min } });
    if (expr.max !== undefined) parts.push({ [field]: { [Op.lte]: expr.max } });
    if (!parts.length) throw new CrudBadRequestError('Invalid range filter');
    if (parts.length === 1) return parts[0]!;
    return { [Op.and]: parts };
  }

  throw new CrudBadRequestError(`Unsupported filter op: ${expr.op}`);
}

function filtersToWhere(
  ast: ListQueryAst,
  orm: OrmInitResult,
  model: ModelStatic<Model>,
  spec: DslModelSpec,
  modelKey: string
): any {
  const { Op } = getSequelizeLib(orm);
  const parts: any[] = [];

  for (const group of ast.filters || []) {
    const field = String(group.field);
    const ors: any[] = [];
    for (const expr of group.or || []) {
      const condition = buildFilterExpr({ orm, modelKey, model, spec, field, expr });
      if (condition) ors.push(condition);
    }

    if (ors.length === 1) parts.push(ors[0]);
    else if (ors.length > 1) parts.push({ [Op.or]: ors });
  }

  if (!parts.length) return null;
  return parts.length === 1 ? parts[0] : { [Op.and]: parts };
}

function toLikePattern(raw: string): string {
  const s = raw.trim();
  if (s.includes('*')) return s.replace(/\*/g, '%');
  return `%${s}%`;
}

/**
 * Builds the `find` search part of a list query. It searches auto_name and each canfind
 * field. A canfind foreign key field matches through the auto_name of the target model.
 * With enforce on, that lookup applies the target ACL and RLS, as a list of the target
 * does. The lookup uses at most 500 target IDs.
 */
async function findToWhere(args: {
  orm: OrmInitResult;
  dsl: DslRoot;
  actor: Actor;
  spec: DslModelSpec;
  ast: ListQueryAst;
  enforce: boolean;
  rls?: RlsEngine;
}): Promise<any | null> {
  const { orm, dsl, actor, spec, ast } = args;
  const { Op, where, fn, col } = getSequelizeLib(orm);
  const term = ast.find?.trim();
  if (!term) return null;
  const pattern = toLikePattern(term);

  const orParts: any[] = [{ auto_name: { [Op.iLike]: pattern } }];

  const unreadable = args.enforce ? new AclEngine().deniedFields(actor, spec, 'read') : new Set<string>();
  for (const [field, f] of Object.entries(spec.fields || {})) {
    if (!f || typeof f !== 'object') continue;
    if ((f as any).canfind !== true || unreadable.has(field)) continue;
    if (isVirtualField(f as any)) continue;

    if (isStringArrayField(f as any)) {
      orParts.push(where(fn('array_to_string', col(field), ' '), { [Op.iLike]: pattern }));
      continue;
    }

    const source = (f as any).source;
    const sourceid = (f as any).sourceid;
    if (source && sourceid) {
      const targetKey = String(source);
      const targetSpec = dsl[targetKey];
      const targetModel = (orm.models as any)[targetKey];
      if (!isDslModelSpec(targetSpec) || !targetModel) continue;

      const targetWhereParts: any[] = [];
      if (args.enforce) {
        const aclRes = new AclEngine().can({ actor, modelKey: targetKey, modelSpec: targetSpec, action: 'read' });
        if (!aclRes.allow) continue;
        const scope = args.rls!.scope({ actor, modelKey: targetKey, action: 'list' });
        if (!scope.allow) continue;
        const scopeWhere = rlsWhereToSequelize(orm, targetKey, (scope as any).where);
        if (scopeWhere) targetWhereParts.push(scopeWhere);
      }
      const deleted = args.enforce
        ? deletedRows(orm, { actor, dsl, rls: args.rls! }, targetKey, ast.includeDeleted).where
        : ast.includeDeleted ? null : { deleted: false };
      if (deleted) targetWhereParts.push(deleted);
      if (!ast.includeArchived) targetWhereParts.push({ archived: false });
      targetWhereParts.push({ auto_name: { [Op.iLike]: pattern } });

      const ids = (await targetModel.findAll({
        attributes: [String(sourceid)],
        where: { [Op.and]: targetWhereParts },
        raw: true,
        limit: 500,
      })) as Array<Record<string, unknown>>;
      const values = ids.map((r) => r[String(sourceid)]).filter((x) => x != null);
      if (values.length) orParts.push({ [field]: { [Op.in]: values } });
      continue;
    }

    const type = String((f as any).type || '').toLowerCase();
    if (type === 'string' || type === 'text') orParts.push({ [field]: { [Op.iLike]: pattern } });
  }

  return { [Op.or]: orParts };
}

function sortToOrder(sort: SortSpec[], pkField: string, spec?: DslModelSpec): any[] {
  const out: any[] = [];
  const addToken = (field: string, dir: string) => {
    if (!field) return;
    out.push([field, dir]);
  };

  if (Array.isArray(sort) && sort.length) {
    for (const s of sort || []) {
      const field = String(s.field);
      const dir = String(s.dir) === 'desc' ? 'DESC' : 'ASC';
      addToken(field, dir);
    }
  } else if (Array.isArray((spec as any)?.ui?.sort)) {
    for (const tok of ((spec as any)?.ui?.sort as any[]) || []) {
      const t = String(tok || '').trim();
      if (!t) continue;
      const dir = t.startsWith('-') ? 'DESC' : 'ASC';
      const field = t.replace(/^[+-]/, '').trim();
      addToken(field, dir);
    }
  }

  // deterministic tiebreaker
  if (!out.length) out.push([pkField, 'DESC']);
  if (!out.some((x) => String(x?.[0]) === pkField)) out.push([pkField, 'DESC']);
  return out;
}

type IncludedRelation = { as: string; modelKey: string; toMany: boolean; children: IncludedRelation[] };

/**
 * Builds the joins of `includeDepth`, and the list of the joined relations. With `access`, each join gets the ACL and RLS
 * of its model: a to-one relation as a read, and a to-many relation as a list.
 */
function buildIncludeGraph({
  orm,
  dsl,
  model,
  depth,
  includeDeleted,
  includeArchived,
  access,
}: {
  orm: OrmInitResult;
  dsl: DslRoot;
  model: any;
  depth: number;
  includeDeleted: boolean;
  includeArchived: boolean;
  access?: RelatedAccess | undefined;
}): { include: any[]; relations: IncludedRelation[] } {
  const include: any[] = [];
  const relations: IncludedRelation[] = [];
  if (!depth || depth < 1) return { include, relations };
  const { Op } = getSequelizeLib(orm);
  const spec = dsl[String(model.name)];
  const assocs = (model as any).associations || {};
  for (const as of Object.keys(assocs).sort((a, b) => a.localeCompare(b))) {
    if (as.startsWith('$')) continue;
    const assoc = assocs[as];
    const kind = String(assoc?.associationType || '');
    // The inverse side of a junction is not a field of this model, so the response drops it.
    if (kind === 'BelongsToMany' && !(isDslModelSpec(spec) && spec.fields[as])) continue;
    // A relation of an unreadable field is not joined. A to-one alias differs from its field.
    if (access && isDslModelSpec(spec)) {
      const denied = new AclEngine().deniedFields(access.actor, spec, 'read');
      const hidden = [...denied].some((name) => {
        const f = spec.fields[name]!;
        return as === (f.multi ? name : f.as || f.source);
      });
      if (hidden) continue;
    }
    const child = assoc?.target;
    const modelKey = String(child?.name);
    const toMany = kind !== 'BelongsTo';
    const parts: any[] = [];
    const deleted = access ? deletedRows(orm, access, modelKey, includeDeleted).where : includeDeleted ? null : { deleted: false };
    if (deleted) parts.push(deleted);
    if (!includeArchived) parts.push({ archived: false });
    const visible = access ? relatedWhere(orm, access, modelKey, toMany ? 'list' : 'read') : null;
    if (visible) parts.push(visible);
    const nested = buildIncludeGraph({ orm, dsl, model: child, depth: depth - 1, includeDeleted, includeArchived, access });
    include.push({
      association: as,
      required: false,
      ...(parts.length ? { where: { [Op.and]: parts } } : {}),
      // A removed junction link stays in the table as archived.
      ...(assoc?.through ? { through: { attributes: [], where: { deleted: false, archived: false } } } : {}),
      include: nested.include,
    });
    relations.push({ as, modelKey, toMany, children: nested.relations });
  }
  return { include, relations };
}

export class CrudService {
  private readonly pipelines = new PipelineEngine({
    getModelSpec: (dsl: unknown, modelKey: string) => {
      if (!dsl || typeof dsl !== 'object') return null;
      const s = (dsl as any)[modelKey];
      if (!isDslModelSpec(s)) return null;
      return s as any;
    },
  });

  constructor(
    private readonly deps: {
      services: ServiceRegistry;
    },
  ) {}

  private getConfig(): EngineConfig {
    return this.deps.services.resolve('config', { scope: 'singleton' }) as EngineConfig;
  }

  private getDsl(): DslRoot {
    return this.deps.services.resolve('dsl', { scope: 'singleton' }) as DslRoot;
  }

  private getOrm(): OrmInitResult {
    return this.deps.services.resolve('orm', { scope: 'singleton' }) as OrmInitResult;
  }

  private getPipelineRegistry(): PipelineRegistry | null {
    if (!this.deps.services.has('pipelines')) return null;
    return this.deps.services.resolve('pipelines', { scope: 'singleton' }) as PipelineRegistry;
  }

  /** Writes one audit line for each bypassAclRls call. Claims can hold personal data, so they are left out. */
  private logBypass(action: CrudAction, args: CrudCtx & { modelKey: string }): void {
    if (!this.deps.services.has('logger')) return;
    const logger = this.deps.services.resolve<any>('logger', { scope: 'singleton' });
    logger.info('[crud] audited bypass', {
      model: args.modelKey,
      action,
      origin: args.origin,
      subjects: Object.values(args.actor?.subjects || {}).map((s) => `${s.type}:${s.id}`),
      roles: args.actor?.roles || [],
    });
  }

  /** Runs delete.afterPersist, then delete.response, on the soft-deleted row. */
  private runDeletePhases(
    args: CrudCtx & { modelKey: string; options?: CrudCallOptions },
    row: Record<string, unknown>,
  ): Record<string, unknown> {
    if (args.options?.runPipelines === false) return row;
    const dsl = this.getDsl();
    const registry = this.getPipelineRegistry();
    const services = args.options?.services ?? this.pipelineServices();
    const run = (phase: 'afterPersist' | 'response', input: Record<string, unknown>) =>
      this.pipelines.runPhase({
        dsl,
        registrySpec: registry?.get?.(args.modelKey),
        action: 'delete',
        phase,
        modelKey: args.modelKey,
        actor: args.actor,
        input,
        services,
      }).output;

    let out = run('afterPersist', row);
    if (args.options?.runResponsePipeline !== false) out = run('response', out);
    return out;
  }

  /** Runs the response pipeline of each joined record, the deepest records first. */
  private runRelatedResponses(
    args: CrudCtx & { options?: CrudCallOptions },
    rows: Array<Record<string, any>>,
    relations: IncludedRelation[],
  ): void {
    const runPipelines = args.options?.runPipelines !== false && args.options?.runResponsePipeline !== false;
    const enforce = args.options?.bypassAclRls !== true;
    const dsl = this.getDsl();
    const registry = this.getPipelineRegistry();
    const services = args.options?.services ?? this.pipelineServices();
    for (const { as, modelKey, toMany, children } of relations) {
      const respond = (row: Record<string, any>) => {
        this.runRelatedResponses(args, [row], children);
        const spec = dsl[modelKey];
        const prune = (out: any) =>
          enforce && isDslModelSpec(spec) ? new AclEngine().pruneRead({ actor: args.actor, modelSpec: spec, row: out }) : out;
        if (!runPipelines) return prune(row);
        return prune(this.pipelines.runPhase({
          dsl,
          registrySpec: registry?.get?.(modelKey),
          action: toMany ? 'list' : 'read',
          phase: 'response',
          modelKey,
          actor: args.actor,
          input: row,
          services,
        }).output);
      };
      for (const row of rows) {
        const value = row[as];
        if (value) row[as] = Array.isArray(value) ? value.map(respond) : respond(value);
      }
    }
  }

  private pipelineServices() {
    const svcs = this.deps.services;
    return {
      has: (name: string) => svcs.has(name),
      get: <T>(name: string) => svcs.resolve<T>(name, { scope: 'singleton' }),
    };
  }

  /**
   * Keeps the runtime workflow registry in step with the DB-backed workflow model.
   *
   * With `workflows.registry: 'db'` the registry is otherwise only populated once,
   * by loadFromDb() during engine.init(). Rows written afterwards — created,
   * edited, enabled or disabled through CRUD — must be reflected immediately, or
   * the runner will not see them.
   *
   * Lives here rather than in the Express router so it applies to every entry
   * point (HTTP, workflow steps, the built-in auth router, direct service calls).
   */
  private syncWorkflowRegistryFromRow(args: { modelKey: string; before: any; after: any }): void {
    const config = this.getConfig();
    const wf = config.workflows as any;
    if (!wf?.enabled) return;
    if (String(wf.registry || '') !== 'db') return;
    if (args.modelKey !== String(wf.db?.modelKey || 'workflow')) return;
    if (!this.deps.services.has('workflows')) return;

    const registry = this.deps.services.resolve<WorkflowRegistry>('workflows', { scope: 'singleton' });
    if (!registry?.register) return;

    const beforeSlug = args.before ? String(args.before.slug || args.before.name || '').trim() : '';
    const slug = args.after ? String(args.after.slug || args.after.name || '').trim() : '';

    // A renamed workflow must drop its previous slug.
    if (beforeSlug && beforeSlug !== slug) registry.register(beforeSlug, null);

    if (!slug) return;

    // Deleted, disabled, or invalid specs unregister rather than register.
    const enabled = args.after ? args.after.enabled !== false : false;
    if (!enabled) return registry.register(slug, null);

    const spec = args.after ? (args.after.spec ?? null) : null;
    if (!validateWorkflowSpec(spec).ok) return registry.register(slug, null);

    registry.register(slug, spec);
  }

  /**
   * Writes the workflow event for a data change to the outbox.
   * Call it inside the transaction of the data change and give that transaction.
   * The event and the data change then commit together or roll back together (#10).
   * Call `syncWorkflowRegistryFromRow` after the commit.
   */
  private async emitWorkflow(args: { modelKey: string; action: 'create' | 'update' | 'delete'; before: any; after: any; actor?: any; origin?: string | undefined; originChain?: string[] | undefined; parentEventId?: string | number | undefined; transaction: any }) {
    if (!this.deps.services.has('workflowEngine')) return;
    const config = this.getConfig();
    if (!config.workflows?.enabled) return;

    const engine = this.deps.services.resolve<WorkflowEngine>('workflowEngine', { scope: 'singleton' });
    const changedFields = args.action !== 'delete' ? computeChangedFields(args.before, args.after) : [];
    await engine.emitModelEvent(
      {
        model: args.modelKey,
        action: args.action,
        before: args.before,
        after: args.after,
        actor: args.actor,
        origin: args.origin || 'http',
        ...(args.originChain ? { originChain: args.originChain } : {}),
        ...(args.parentEventId != null ? { parentEventId: args.parentEventId } : {}),
        changedFields,
      },
      { transaction: args.transaction },
    );
  }

  async list(args: CrudCtx & { modelKey: string; query?: CrudListQuery; options?: CrudCallOptions }): Promise<CrudListResult> {
    const orm = this.getOrm();
    const dsl = this.getDsl();
    const config = this.getConfig();
    const spec = modelSpec(dsl, args.modelKey);
    const model = getModel(orm, args.modelKey);
    const { Op } = getSequelizeLib(orm);

    const bypass = args.options?.bypassAclRls === true;
    if (bypass) this.logBypass('list', args);
    if (!bypass) {
      const acl = new AclEngine();
      const aclRes = acl.can({ actor: args.actor, modelKey: args.modelKey, modelSpec: spec, action: 'read' });
      if (!aclRes.allow) throw new CrudForbiddenError(aclRes.reason || 'ACL denied');

      const rls = createRlsEngine(config.rls, this.deps.services);
      const scope = rls.scope({ actor: args.actor, modelKey: args.modelKey, action: 'list' });
      if (!scope.allow) throw new CrudForbiddenError((scope as any).reason || 'RLS denied');

      const q = args.query || {};
      const ast = parseListQuery({
        ...(q.includeDeleted != null ? { includeDeleted: q.includeDeleted } : {}),
        ...(q.includeArchived != null ? { includeArchived: q.includeArchived } : {}),
        ...(q.includeDepth != null ? { includeDepth: String(q.includeDepth) } : {}),
        ...(q.page != null ? { page: String(q.page) } : {}),
        ...(q.limit != null ? { limit: String(q.limit) } : {}),
        ...(q.sort != null ? { sort: String(q.sort) } : {}),
        ...(q.filters != null ? { filters: String(q.filters) } : {}),
        ...(q.find != null ? { find: String(q.find) } : {}),
      });

      const unreadable = unreadableNames(args.actor, spec);
      const used = [...ast.filters, ...ast.sort].map((x) => x.field).filter((f) => unreadable.has(f));
      if (used.length) throw fieldsDenied(used);

      const whereParts: any[] = [];
      if ((model as any).rawAttributes?.deleted) {
        const deleted = requestedRows(orm, { actor: args.actor, dsl, rls }, args.modelKey, ast.includeDeleted);
        if (deleted) whereParts.push(deleted);
      }
      if (!ast.includeArchived && (model as any).rawAttributes?.archived) whereParts.push({ archived: false });
      const scopeWhere = rlsWhereToSequelize(orm, args.modelKey, (scope as any).where);
      if (scopeWhere) whereParts.push(scopeWhere);
      const filterWhere = filtersToWhere(ast, orm, model, spec, args.modelKey);
      if (filterWhere) whereParts.push(filterWhere);
      const findWhere = await findToWhere({ orm, dsl, actor: args.actor, spec, ast, enforce: true, rls });
      if (findWhere) whereParts.push(findWhere);
      const where = whereParts.length <= 1 ? (whereParts[0] ?? {}) : { [Op.and]: whereParts };

      const pk = getPrimaryKeyField(model);
      const limit = ast.limit;
      const offset = limit > 0 ? (ast.page - 1) * limit : undefined;
      // The default sort of the model skips the unreadable fields too.
      const uiSort = (spec.ui?.sort || []).filter((tok) => !unreadable.has(String(tok).trim().replace(/^[+-]/, '')));
      const order = sortToOrder(ast.sort, pk, { ...spec, ui: { ...spec.ui, sort: uiSort } });

      const { include, relations } = buildIncludeGraph({
        orm,
        dsl,
        model,
        depth: ast.includeDepth,
        includeDeleted: ast.includeDeleted,
        includeArchived: ast.includeArchived,
        access: { actor: args.actor, dsl, rls },
      });

      const results = (await (model as any).findAll({
        where,
        ...(limit > 0 ? { limit, offset } : {}),
        order,
        include,
        raw: ast.includeDepth === 0,
      })) as Array<Record<string, unknown>>;
      const rows = ast.includeDepth === 0 ? results : (results as any[]).map((r) => ((r as any)?.toJSON ? (r as any).toJSON() : r));
      this.runRelatedResponses(args, rows as any, relations);

      if (ast.includeDepth === 0) {
        await attachJunctionIds({ orm, modelKey: args.modelKey, spec, pk, rows: rows as any });
        await addFkAutoNames({ orm, dsl, modelKey: args.modelKey, rows: rows as any, access: { actor: args.actor, dsl, rls } });
      }
      const totalCount = (await (model as any).count({ where })) as number;
      const pagination =
        limit === 0
          ? null
          : {
              limit,
              totalCount,
              totalPages: Math.max(1, Math.ceil(totalCount / limit)),
              currentPage: ast.page,
              nextPage: ast.page < Math.max(1, Math.ceil(totalCount / limit)) ? ast.page + 1 : null,
              previousPage: ast.page > 1 ? ast.page - 1 : null,
            };

      let outRows = rows;
      const runPipelines = args.options?.runPipelines !== false;
      const runResponsePipeline = args.options?.runResponsePipeline !== false;
      if (runPipelines && runResponsePipeline) {
        const registry = this.getPipelineRegistry();
        const services = args.options?.services ?? this.pipelineServices();
        const acl = new AclEngine();
        outRows = rows.map((r) => {
          const piped = this.pipelines.runPhase({
            dsl,
            registrySpec: registry?.get?.(args.modelKey),
            action: 'list',
            phase: 'response',
            modelKey: args.modelKey,
            actor: args.actor,
            input: r as any,
            services,
          }).output;
          return pruneRowToDsl(spec, acl.pruneRead({ actor: args.actor, modelSpec: spec, row: piped as any }));
        });
      } else {
        const acl = new AclEngine();
        outRows = rows.map((r) => pruneRowToDsl(spec, acl.pruneRead({ actor: args.actor, modelSpec: spec, row: r as any })));
      }

      return {
        rows: outRows,
        pagination,
      };
    }

    // bypass mode: no ACL/RLS, still apply default filters unless overridden
    let ast: ListQueryAst;
    try {
      const q = args.query || {};
      ast = parseListQuery({
        ...(q.includeDeleted != null ? { includeDeleted: q.includeDeleted } : {}),
        ...(q.includeArchived != null ? { includeArchived: q.includeArchived } : {}),
        ...(q.includeDepth != null ? { includeDepth: String(q.includeDepth) } : {}),
        ...(q.page != null ? { page: String(q.page) } : {}),
        ...(q.limit != null ? { limit: String(q.limit) } : {}),
        ...(q.sort != null ? { sort: String(q.sort) } : {}),
        ...(q.filters != null ? { filters: String(q.filters) } : {}),
        ...(q.find != null ? { find: String(q.find) } : {}),
      });
    } catch (e) {
      if (e instanceof QueryParseError) throw new CrudBadRequestError(e.message);
      throw e;
    }

    const whereParts: any[] = [];
    if (!ast.includeDeleted && (model as any).rawAttributes?.deleted) whereParts.push({ deleted: false });
    if (!ast.includeArchived && (model as any).rawAttributes?.archived) whereParts.push({ archived: false });
    const filterWhere = filtersToWhere(ast, orm, model, spec, args.modelKey);
    if (filterWhere) whereParts.push(filterWhere);
    // bypassAclRls skips ACL and RLS, so the foreign key lookup skips them too.
    const findWhere = await findToWhere({ orm, dsl, actor: args.actor, spec, ast, enforce: false });
    if (findWhere) whereParts.push(findWhere);
    const where = whereParts.length <= 1 ? (whereParts[0] ?? {}) : { [Op.and]: whereParts };

    const pk = getPrimaryKeyField(model);
    const limit = ast.limit;
    const offset = limit > 0 ? (ast.page - 1) * limit : undefined;
    const order = sortToOrder(ast.sort, pk, spec);
    const { include, relations } = buildIncludeGraph({
      orm,
      dsl,
      model,
      depth: ast.includeDepth,
      includeDeleted: ast.includeDeleted,
      includeArchived: ast.includeArchived,
    });

    const results = (await (model as any).findAll({
      where,
      ...(limit > 0 ? { limit, offset } : {}),
      order,
      include,
      raw: ast.includeDepth === 0,
    })) as Array<Record<string, unknown>>;
    const rows = ast.includeDepth === 0 ? results : (results as any[]).map((r) => ((r as any)?.toJSON ? (r as any).toJSON() : r));
    this.runRelatedResponses(args, rows as any, relations);
    if (ast.includeDepth === 0) {
      await attachJunctionIds({ orm, modelKey: args.modelKey, spec, pk, rows: rows as any });
      await addFkAutoNames({ orm, dsl, modelKey: args.modelKey, rows: rows as any });
    }
    const totalCount = (await (model as any).count({ where })) as number;
    const pagination =
      limit === 0
        ? null
        : {
            limit,
            totalCount,
            totalPages: Math.max(1, Math.ceil(totalCount / limit)),
            currentPage: ast.page,
            nextPage: ast.page < Math.max(1, Math.ceil(totalCount / limit)) ? ast.page + 1 : null,
            previousPage: ast.page > 1 ? ast.page - 1 : null,
          };
    // bypassAclRls skips ACL and RLS only, as in read(). No ACL pruning here.
    const runPipelines = args.options?.runPipelines !== false;
    const runResponsePipeline = args.options?.runResponsePipeline !== false;
    const registry = this.getPipelineRegistry();
    const services = args.options?.services ?? this.pipelineServices();
    const prunedRows = rows.map((r) => {
      const piped =
        runPipelines && runResponsePipeline
          ? this.pipelines.runPhase({
              dsl,
              registrySpec: registry?.get?.(args.modelKey),
              action: 'list',
              phase: 'response',
              modelKey: args.modelKey,
              actor: args.actor,
              input: r as any,
              services,
            }).output
          : r;
      return pruneRowToDsl(spec, piped as any);
    });
    return {
      rows: prunedRows,
      pagination,
    };
  }

  async create(args: CrudCtx & { modelKey: string; values: Record<string, unknown>; options?: CrudCallOptions }): Promise<Record<string, unknown>> {
    const orm = this.getOrm();
    const dsl = this.getDsl();
    const config = this.getConfig();
    const spec = modelSpec(dsl, args.modelKey);
    const model = getModel(orm, args.modelKey);

    const bypass = args.options?.bypassAclRls === true;
    if (bypass) this.logBypass('create', args);
    if (!bypass) {
      const acl = new AclEngine();
      const aclRes = acl.can({ actor: args.actor, modelKey: args.modelKey, modelSpec: spec, action: 'create' });
      if (!aclRes.allow) throw new CrudForbiddenError(aclRes.reason || 'ACL denied');

      const rls = createRlsEngine(config.rls, this.deps.services);
      const guard = rls.writeGuard({ actor: args.actor, modelKey: args.modelKey, action: 'create' });
      if (!guard.allow) throw new CrudForbiddenError((guard as any).reason || 'RLS denied');
      const writeScope = rls.scope({ actor: args.actor, modelKey: args.modelKey, action: 'create' });

      const runPipelines = args.options?.runPipelines !== false;
      const registry = this.getPipelineRegistry();
      const services = args.options?.services ?? this.pipelineServices();

      assertFieldsAllowed(args.actor, spec, 'create', args.values);
      let payload = pruneUnknownPayload(spec, { ...args.values });
      const { body: normalizedBody, joinPayloads } = normalizePayloadMultiFields(spec, payload);
      payload = applyWriteGuard({ guard, payload: normalizedBody });
      payload = coerceEmptyToNull(spec, payload);
      const autoName = computeAutoName(dsl, args.modelKey, payload);
      if (autoName !== null) payload.auto_name = autoName;
      if (runPipelines) {
        payload = this.pipelines.runPhase({
          dsl,
          registrySpec: registry?.get?.(args.modelKey),
          action: 'create',
          phase: 'beforeValidate',
          modelKey: args.modelKey,
          actor: args.actor,
          input: payload,
          services,
        }).output;
        this.pipelines.runPhase({
          dsl,
          registrySpec: registry?.get?.(args.modelKey),
          action: 'create',
          phase: 'validate',
          modelKey: args.modelKey,
          actor: args.actor,
          input: payload,
          services,
        });
        payload = this.pipelines.runPhase({
          dsl,
          registrySpec: registry?.get?.(args.modelKey),
          action: 'create',
          phase: 'beforePersist',
          modelKey: args.modelKey,
          actor: args.actor,
          input: payload,
          services,
        }).output;
      }

      // Guard again: a pipeline op may have changed a field that RLS protects.
      payload = applyWriteGuard({ guard, payload });
      payload = stripVirtualFields(spec, payload);
      let created: any;
      let row: any;
      await (orm.sequelize as any).transaction(async (t: any) => {
        created = await (model as any).create(payload, { transaction: t });
        row = created?.get ? created.get({ plain: true }) : created;

        await applyJoinUpdates({
          orm,
          modelKey: args.modelKey,
          spec,
          instance: created,
          joinPayloads,
          transaction: t,
        });

        await assertWriteInScope({
          orm,
          model,
          modelKey: args.modelKey,
          id: row?.[getPrimaryKeyField(model)],
          where: writeScope.where,
          transaction: t,
        });

        if (runPipelines) {
          row = this.pipelines.runPhase({
            dsl,
            registrySpec: registry?.get?.(args.modelKey),
            action: 'create',
            phase: 'afterPersist',
            modelKey: args.modelKey,
            actor: args.actor,
            input: row,
            services,
          }).output;

          const runResponsePipeline = args.options?.runResponsePipeline !== false;
          if (runResponsePipeline) {
            row = this.pipelines.runPhase({
              dsl,
              registrySpec: registry?.get?.(args.modelKey),
              action: 'create',
              phase: 'response',
              modelKey: args.modelKey,
              actor: args.actor,
              input: row,
              services,
            }).output;
          }
        }

        await addFkAutoNames({ orm, dsl, access: { actor: args.actor, dsl, rls }, modelKey: args.modelKey, rows: [row as any], transaction: t });
        row = pruneRowToDsl(spec, row as any);

        // The event is part of the data transaction (#10).
        await this.emitWorkflow({ modelKey: args.modelKey, action: 'create', before: null, after: row, actor: args.actor, origin: args.origin, originChain: args.originChain, parentEventId: args.parentEventId, transaction: t });
      });
      this.syncWorkflowRegistryFromRow({ modelKey: args.modelKey, before: null, after: row });

      return acl.pruneRead({ actor: args.actor, modelSpec: spec, row });
    }

    // bypass mode: no ACL/RLS; pipelines still optional
    const runPipelines = args.options?.runPipelines !== false;
    const registry = this.getPipelineRegistry();
    const services = args.options?.services ?? this.pipelineServices();
    let payload = pruneUnknownPayload(spec, { ...args.values });
    const { body: normalizedBody, joinPayloads } = normalizePayloadMultiFields(spec, payload);
    payload = coerceEmptyToNull(spec, normalizedBody);
    const autoName = computeAutoName(dsl, args.modelKey, payload);
    if (autoName !== null) payload.auto_name = autoName;

    if (runPipelines) {
      payload = this.pipelines.runPhase({
        dsl,
        registrySpec: registry?.get?.(args.modelKey),
        action: 'create',
        phase: 'beforeValidate',
        modelKey: args.modelKey,
        actor: args.actor,
        input: payload,
        services,
      }).output;
      this.pipelines.runPhase({
        dsl,
        registrySpec: registry?.get?.(args.modelKey),
        action: 'create',
        phase: 'validate',
        modelKey: args.modelKey,
        actor: args.actor,
        input: payload,
        services,
      });
      payload = this.pipelines.runPhase({
        dsl,
        registrySpec: registry?.get?.(args.modelKey),
        action: 'create',
        phase: 'beforePersist',
        modelKey: args.modelKey,
        actor: args.actor,
        input: payload,
        services,
      }).output;
    }

    payload = stripVirtualFields(spec, payload);
    let created: any;
    let row: any;
    await (orm.sequelize as any).transaction(async (t: any) => {
      created = await (model as any).create(payload, { transaction: t });
      row = created?.get ? created.get({ plain: true }) : created;
      await applyJoinUpdates({
        orm,
        modelKey: args.modelKey,
        spec,
        instance: created,
        joinPayloads,
        transaction: t,
      });
      if (runPipelines) {
        row = this.pipelines.runPhase({
          dsl,
          registrySpec: registry?.get?.(args.modelKey),
          action: 'create',
          phase: 'afterPersist',
          modelKey: args.modelKey,
          actor: args.actor,
          input: row,
          services,
        }).output;

        if (args.options?.runResponsePipeline !== false) {
          row = this.pipelines.runPhase({
            dsl,
            registrySpec: registry?.get?.(args.modelKey),
            action: 'create',
            phase: 'response',
            modelKey: args.modelKey,
            actor: args.actor,
            input: row,
            services,
          }).output;
        }
      }
      await addFkAutoNames({ orm, dsl, modelKey: args.modelKey, rows: [row as any], transaction: t });
      // The event is part of the data transaction (#10).
      await this.emitWorkflow({ modelKey: args.modelKey, action: 'create', before: null, after: row, actor: args.actor, origin: args.origin, originChain: args.originChain, parentEventId: args.parentEventId, transaction: t });
    });
    this.syncWorkflowRegistryFromRow({ modelKey: args.modelKey, before: null, after: row });
    return pruneRowToDsl(spec, row as any);
  }

  async read(args: CrudCtx & { modelKey: string; id: any; query?: CrudListQuery; options?: CrudCallOptions }): Promise<Record<string, unknown>> {
    const orm = this.getOrm();
    const dsl = this.getDsl();
    const config = this.getConfig();
    const spec = modelSpec(dsl, args.modelKey);
    const model = getModel(orm, args.modelKey);
    // Parse the flags and the depth as list() does: '0' is false, and the depth is capped.
    const { includeDeleted, includeArchived, includeDepth } = parseListQuery({
      includeDeleted: args.query?.includeDeleted,
      includeArchived: args.query?.includeArchived,
      includeDepth: args.query?.includeDepth,
    });
    const pk = getPrimaryKeyField(model);

    const bypass = args.options?.bypassAclRls === true;
    if (bypass) this.logBypass('read', args);
    if (!bypass) {
      const acl = new AclEngine();
      const aclRes = acl.can({ actor: args.actor, modelKey: args.modelKey, modelSpec: spec, action: 'read' });
      if (!aclRes.allow) throw new CrudForbiddenError(aclRes.reason || 'ACL denied');

      const rls = createRlsEngine(config.rls, this.deps.services);
      const scope = rls.scope({ actor: args.actor, modelKey: args.modelKey, action: 'read' });
      if (!scope.allow) throw new CrudForbiddenError((scope as any).reason || 'RLS denied');

      const whereParts: any[] = [{ [pk]: args.id }];
      if ((model as any).rawAttributes?.deleted) {
        const deleted = requestedRows(orm, { actor: args.actor, dsl, rls }, args.modelKey, includeDeleted);
        if (deleted) whereParts.push(deleted);
      }
      if (!includeArchived && (model as any).rawAttributes?.archived) whereParts.push({ archived: false });
      const scopeWhere = rlsWhereToSequelize(orm, args.modelKey, (scope as any).where);
      if (scopeWhere) whereParts.push(scopeWhere);
      const where = whereParts.length === 1 ? whereParts[0]! : { [getSequelizeLib(orm).Op.and]: whereParts };

      const { include, relations } = buildIncludeGraph({
        orm,
        dsl,
        model,
        depth: includeDepth,
        includeDeleted,
        includeArchived,
        access: { actor: args.actor, dsl, rls },
      });

      const rawRow = (await (model as any).findOne({ where, include, raw: includeDepth === 0 })) as Record<string, any> | null;
      if (!rawRow) throw new CrudNotFoundError('Not found');
      const row = (rawRow as any)?.toJSON ? (rawRow as any).toJSON() : rawRow;
      this.runRelatedResponses(args, [row], relations);

      if (includeDepth === 0) {
        await attachJunctionIds({ orm, modelKey: args.modelKey, spec, pk, rows: [row] });
        await addFkAutoNames({ orm, dsl, access: { actor: args.actor, dsl, rls }, modelKey: args.modelKey, rows: [row] });
      }

      const runPipelines = args.options?.runPipelines !== false;
      const runResponsePipeline = args.options?.runResponsePipeline !== false;
      const registry = this.getPipelineRegistry();
      const services = args.options?.services ?? this.pipelineServices();
      let outRow = row;
      if (runPipelines && runResponsePipeline) {
        outRow = this.pipelines.runPhase({
          dsl,
          registrySpec: registry?.get?.(args.modelKey),
          action: 'read',
          phase: 'response',
          modelKey: args.modelKey,
          actor: args.actor,
          input: row as any,
          services,
        }).output;
      }
      const aclPruned = new AclEngine().pruneRead({ actor: args.actor, modelSpec: spec, row: outRow as any });
      return pruneRowToDsl(spec, aclPruned);
    }

    // bypass
    const whereParts: any[] = [{ [pk]: args.id }];
    if (!includeDeleted && (model as any).rawAttributes?.deleted) whereParts.push({ deleted: false });
    if (!includeArchived && (model as any).rawAttributes?.archived) whereParts.push({ archived: false });
    const where = whereParts.length === 1 ? whereParts[0]! : { [getSequelizeLib(orm).Op.and]: whereParts };
    const { include, relations } = buildIncludeGraph({
      orm,
      dsl,
      model,
      depth: includeDepth,
      includeDeleted,
      includeArchived,
    });

    const rawRow = (await (model as any).findOne({ where, include, raw: includeDepth === 0 })) as Record<string, any> | null;
    if (!rawRow) throw new CrudNotFoundError('Not found');
    const row = (rawRow as any)?.toJSON ? (rawRow as any).toJSON() : rawRow;
    this.runRelatedResponses(args, [row], relations);

    if (includeDepth === 0) {
      await attachJunctionIds({ orm, modelKey: args.modelKey, spec, pk, rows: [row] });
      await addFkAutoNames({ orm, dsl, modelKey: args.modelKey, rows: [row] });
    }

    // bypassAclRls skips ACL and RLS only. Pipelines still run, which matches the
    // bypass branch of create(). Callers opt out with runPipelines or
    // runResponsePipeline, as the workflow runner does.
    // No ACL pruning here: that is what the bypass asks for.
    const runPipelines = args.options?.runPipelines !== false;
    const runResponsePipeline = args.options?.runResponsePipeline !== false;
    let outRow = row;
    if (runPipelines && runResponsePipeline) {
      const registry = this.getPipelineRegistry();
      const services = args.options?.services ?? this.pipelineServices();
      outRow = this.pipelines.runPhase({
        dsl,
        registrySpec: registry?.get?.(args.modelKey),
        action: 'read',
        phase: 'response',
        modelKey: args.modelKey,
        actor: args.actor,
        input: row as any,
        services,
      }).output;
    }
    return pruneRowToDsl(spec, outRow);
  }

  async update(args: CrudCtx & { modelKey: string; id: any; values: Record<string, unknown>; options?: CrudCallOptions }): Promise<Record<string, unknown>> {
    const orm = this.getOrm();
    const dsl = this.getDsl();
    const config = this.getConfig();
    const spec = modelSpec(dsl, args.modelKey);
    const model = getModel(orm, args.modelKey);
    const pk = getPrimaryKeyField(model);

    const bypass = args.options?.bypassAclRls === true;
    if (bypass) this.logBypass('update', args);
    if (!bypass) {
      const acl = new AclEngine();
      const aclRes = acl.can({ actor: args.actor, modelKey: args.modelKey, modelSpec: spec, action: 'update' });
      if (!aclRes.allow) throw new CrudForbiddenError(aclRes.reason || 'ACL denied');

      const rls = createRlsEngine(config.rls, this.deps.services);
      const scope = rls.scope({ actor: args.actor, modelKey: args.modelKey, action: 'update' });
      if (!scope.allow) throw new CrudForbiddenError((scope as any).reason || 'RLS denied');

      const guard = rls.writeGuard({ actor: args.actor, modelKey: args.modelKey, action: 'update' });
      if (!guard.allow) throw new CrudForbiddenError((guard as any).reason || 'RLS denied');

      const whereParts: any[] = [{ [pk]: args.id }];
      if ((model as any).rawAttributes?.deleted) whereParts.push({ deleted: false });
      if ((model as any).rawAttributes?.archived) whereParts.push({ archived: false });
      const scopeWhere = rlsWhereToSequelize(orm, args.modelKey, (scope as any).where);
      if (scopeWhere) whereParts.push(scopeWhere);
      const where = whereParts.length === 1 ? whereParts[0]! : { [getSequelizeLib(orm).Op.and]: whereParts };

      const existing = await (model as any).findOne({ where });
      if (!existing) throw new CrudNotFoundError('Not found');
      const before = (existing as any)?.get ? (existing as any).get({ plain: true }) : (existing as any);

      const runPipelines = args.options?.runPipelines !== false;
      const registry = this.getPipelineRegistry();
      const services = args.options?.services ?? this.pipelineServices();

      assertFieldsAllowed(args.actor, spec, 'update', args.values);
      let payload = pruneUnknownPayload(spec, { ...args.values });
      const { body: normalizedBody, joinPayloads } = normalizePayloadMultiFields(spec, payload);
      payload = applyWriteGuard({ guard, payload: normalizedBody });
      payload = coerceEmptyToNull(spec, payload);
      const autoName = computeAutoName(dsl, args.modelKey, { ...before, ...payload });
      if (autoName !== null) payload.auto_name = autoName;
      if (runPipelines) {
        payload = this.pipelines.runPhase({
          dsl,
          registrySpec: registry?.get?.(args.modelKey),
          action: 'update',
          phase: 'beforeValidate',
          modelKey: args.modelKey,
          actor: args.actor,
          input: payload,
          services,
        }).output;
        this.pipelines.runPhase({
          dsl,
          registrySpec: registry?.get?.(args.modelKey),
          action: 'update',
          phase: 'validate',
          modelKey: args.modelKey,
          actor: args.actor,
          input: payload,
          services,
        });
        payload = this.pipelines.runPhase({
          dsl,
          registrySpec: registry?.get?.(args.modelKey),
          action: 'update',
          phase: 'beforePersist',
          modelKey: args.modelKey,
          actor: args.actor,
          input: payload,
          services,
        }).output;
      }

      // Guard again: a pipeline op may have changed a field that RLS protects.
      payload = applyWriteGuard({ guard, payload });
      payload = stripVirtualFields(spec, payload);
      let row: any;
      await (orm.sequelize as any).transaction(async (t: any) => {
        await (existing as any).update(payload, { transaction: t });
        row = (existing as any)?.get ? (existing as any).get({ plain: true }) : existing;

        await applyJoinUpdates({
          orm,
          modelKey: args.modelKey,
          spec,
          instance: existing,
          joinPayloads,
          transaction: t,
        });

        await assertWriteInScope({ orm, model, modelKey: args.modelKey, id: args.id, where: scope.where, transaction: t });

        if (runPipelines) {
          row = this.pipelines.runPhase({
            dsl,
            registrySpec: registry?.get?.(args.modelKey),
            action: 'update',
            phase: 'afterPersist',
            modelKey: args.modelKey,
            actor: args.actor,
            input: row,
            services,
          }).output;

          const runResponsePipeline = args.options?.runResponsePipeline !== false;
          if (runResponsePipeline) {
            row = this.pipelines.runPhase({
              dsl,
              registrySpec: registry?.get?.(args.modelKey),
              action: 'update',
              phase: 'response',
              modelKey: args.modelKey,
              actor: args.actor,
              input: row,
              services,
            }).output;
          }
        }

        await addFkAutoNames({ orm, dsl, access: { actor: args.actor, dsl, rls }, modelKey: args.modelKey, rows: [row as any], transaction: t });
        // The event is part of the data transaction (#10).
        await this.emitWorkflow({ modelKey: args.modelKey, action: 'update', before, after: row, actor: args.actor, origin: args.origin, originChain: args.originChain, parentEventId: args.parentEventId, transaction: t });
      });
      this.syncWorkflowRegistryFromRow({ modelKey: args.modelKey, before, after: row });
      return pruneRowToDsl(spec, new AclEngine().pruneRead({ actor: args.actor, modelSpec: spec, row: row as any }));
    }

    // bypass
    const whereParts: any[] = [{ [pk]: args.id }];
    if ((model as any).rawAttributes?.deleted) whereParts.push({ deleted: false });
    if ((model as any).rawAttributes?.archived) whereParts.push({ archived: false });
    const where = whereParts.length === 1 ? whereParts[0]! : { [getSequelizeLib(orm).Op.and]: whereParts };
    const existing = await (model as any).findOne({ where });
    if (!existing) throw new CrudNotFoundError('Not found');
    const before = (existing as any)?.get ? (existing as any).get({ plain: true }) : (existing as any);

    let payload = pruneUnknownPayload(spec, { ...args.values });
    const { body: normalizedBody, joinPayloads } = normalizePayloadMultiFields(spec, payload);
    payload = coerceEmptyToNull(spec, normalizedBody);
    const autoName = computeAutoName(dsl, args.modelKey, { ...before, ...payload });
    if (autoName !== null) payload.auto_name = autoName;

    // bypassAclRls skips ACL and RLS only, so the pipelines run as in the normal branch.
    const runPipelines = args.options?.runPipelines !== false;
    const registry = this.getPipelineRegistry();
    const services = args.options?.services ?? this.pipelineServices();
    if (runPipelines) {
      payload = this.pipelines.runPhase({
        dsl,
        registrySpec: registry?.get?.(args.modelKey),
        action: 'update',
        phase: 'beforeValidate',
        modelKey: args.modelKey,
        actor: args.actor,
        input: payload,
        services,
      }).output;
      this.pipelines.runPhase({
        dsl,
        registrySpec: registry?.get?.(args.modelKey),
        action: 'update',
        phase: 'validate',
        modelKey: args.modelKey,
        actor: args.actor,
        input: payload,
        services,
      });
      payload = this.pipelines.runPhase({
        dsl,
        registrySpec: registry?.get?.(args.modelKey),
        action: 'update',
        phase: 'beforePersist',
        modelKey: args.modelKey,
        actor: args.actor,
        input: payload,
        services,
      }).output;
    }

    payload = stripVirtualFields(spec, payload);
    let row: any;
    await (orm.sequelize as any).transaction(async (t: any) => {
      await (existing as any).update(payload, { transaction: t });
      await applyJoinUpdates({
        orm,
        modelKey: args.modelKey,
        spec,
        instance: existing,
        joinPayloads,
        transaction: t,
      });
      row = (existing as any)?.get ? (existing as any).get({ plain: true }) : (existing as any);
      if (runPipelines) {
        row = this.pipelines.runPhase({
          dsl,
          registrySpec: registry?.get?.(args.modelKey),
          action: 'update',
          phase: 'afterPersist',
          modelKey: args.modelKey,
          actor: args.actor,
          input: row,
          services,
        }).output;

        if (args.options?.runResponsePipeline !== false) {
          row = this.pipelines.runPhase({
            dsl,
            registrySpec: registry?.get?.(args.modelKey),
            action: 'update',
            phase: 'response',
            modelKey: args.modelKey,
            actor: args.actor,
            input: row,
            services,
          }).output;
        }
      }
      await addFkAutoNames({ orm, dsl, modelKey: args.modelKey, rows: [row as any], transaction: t });
      // The event is part of the data transaction (#10).
      await this.emitWorkflow({ modelKey: args.modelKey, action: 'update', before, after: row, actor: args.actor, origin: args.origin, originChain: args.originChain, parentEventId: args.parentEventId, transaction: t });
    });
    this.syncWorkflowRegistryFromRow({ modelKey: args.modelKey, before, after: row });
    return pruneRowToDsl(spec, row as any);
  }

  async delete(args: CrudCtx & { modelKey: string; id: any; options?: CrudCallOptions }): Promise<Record<string, unknown>> {
    const orm = this.getOrm();
    const dsl = this.getDsl();
    const config = this.getConfig();
    const spec = modelSpec(dsl, args.modelKey);
    const model = getModel(orm, args.modelKey);
    const pk = getPrimaryKeyField(model);

    const bypass = args.options?.bypassAclRls === true;
    if (bypass) this.logBypass('delete', args);
    if (!bypass) {
      const acl = new AclEngine();
      const aclRes = acl.can({ actor: args.actor, modelKey: args.modelKey, modelSpec: spec, action: 'delete' });
      if (!aclRes.allow) throw new CrudForbiddenError(aclRes.reason || 'ACL denied');

      const rls = createRlsEngine(config.rls, this.deps.services);
      const scope = rls.scope({ actor: args.actor, modelKey: args.modelKey, action: 'delete' });
      if (!scope.allow) throw new CrudForbiddenError((scope as any).reason || 'RLS denied');

      const whereParts: any[] = [{ [pk]: args.id }];
      if ((model as any).rawAttributes?.deleted) whereParts.push({ deleted: false });
      if ((model as any).rawAttributes?.archived) whereParts.push({ archived: false });
      const scopeWhere = rlsWhereToSequelize(orm, args.modelKey, (scope as any).where);
      if (scopeWhere) whereParts.push(scopeWhere);
      const where = whereParts.length === 1 ? whereParts[0]! : { [getSequelizeLib(orm).Op.and]: whereParts };

      const existing = await (model as any).findOne({ where });
      if (!existing) throw new CrudNotFoundError('Not found');
      const { row, out } = await this.softDeleteWithEvent(args, existing);
      this.syncWorkflowRegistryFromRow({ modelKey: args.modelKey, before: row, after: null });
      return pruneRowToDsl(spec, new AclEngine().pruneRead({ actor: args.actor, modelSpec: spec, row: out }));
    }

    const where = { [pk]: args.id } as any;
    const existing = await (model as any).findOne({ where });
    if (!existing) throw new CrudNotFoundError('Not found');
    const { row, out } = await this.softDeleteWithEvent(args, existing);
    this.syncWorkflowRegistryFromRow({ modelKey: args.modelKey, before: row, after: null });
    return pruneRowToDsl(spec, out);
  }

  /**
   * Soft-deletes the row and writes the delete event in one transaction (#10).
   * The event keeps the row as stored, not the response output.
   */
  private async softDeleteWithEvent(
    args: CrudCtx & { modelKey: string; id: any; options?: CrudCallOptions },
    existing: any,
  ): Promise<{ row: any; out: any }> {
    const orm = this.getOrm();
    let row: any;
    let out: any;
    await (orm.sequelize as any).transaction(async (t: any) => {
      await existing.update({ deleted: true, deleted_at: new Date() }, { transaction: t });
      row = existing?.get ? existing.get({ plain: true }) : existing;
      out = this.runDeletePhases(args, row);
      await this.emitWorkflow({ modelKey: args.modelKey, action: 'delete', before: row, after: null, actor: args.actor, origin: args.origin, originChain: args.originChain, parentEventId: args.parentEventId, transaction: t });
    });
    return { row, out };
  }

  static toCrudError(e: unknown): CrudBadRequestError | CrudForbiddenError | CrudNotFoundError | null {
    if (e instanceof CrudBadRequestError) return e;
    if (e instanceof CrudForbiddenError) return e;
    if (e instanceof CrudNotFoundError) return e;
    if (e instanceof QueryParseError) return new CrudBadRequestError(e.message);
    if (e instanceof PipelineValidationError) {
      const err = new CrudBadRequestError(e.message);
      (err as any).errors = (e as any).errors;
      return err;
    }
    return null;
  }
}
