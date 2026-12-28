import type { Actor } from '../actors/types.js';
import type { DslModelSpec } from '../dsl/types.js';
import type { AclAction, AclCheckArgs, AclDecision, DslAccessSpec, DslFieldAccessSpec } from './types.js';

function normalizeAccessSpec(v: unknown): DslAccessSpec | null {
  if (!v || typeof v !== 'object') return null;
  const out: DslAccessSpec = {};
  for (const k of ['read', 'create', 'update', 'delete'] as const) {
    const arr = (v as any)[k];
    if (arr === undefined) continue;
    if (!Array.isArray(arr)) return null;
    out[k] = arr.map((x) => String(x));
  }
  return out;
}

function rolesAllow(allowed: readonly string[], actorRoles: readonly string[]): boolean {
  if (allowed.includes('*')) return true;
  const roles = new Set(actorRoles || []);
  for (const r of allowed) if (roles.has(r)) return true;
  return false;
}

export class AclEngine {
  can({ actor, modelKey, modelSpec, action }: AclCheckArgs): AclDecision {
    const access = normalizeAccessSpec((modelSpec as any).access);
    if (!access) return { allow: false, reason: `ACL denied (${modelKey}.${action})` };
    const allowed = access[action] ?? [];
    if (!allowed.length) return { allow: false, reason: `ACL denied (${modelKey}.${action})` };
    if (!rolesAllow(allowed, actor.roles || [])) return { allow: false, reason: `ACL denied (${modelKey}.${action})` };
    return { allow: true };
  }

  /** The fields of the model that the actor cannot read, create or update. */
  deniedFields(actor: Actor, modelSpec: Pick<DslModelSpec, 'fields'>, action: keyof DslFieldAccessSpec): Set<string> {
    const out = new Set<string>();
    for (const [field, f] of Object.entries(modelSpec.fields || {})) {
      const allowed = f?.access?.[action];
      if (allowed && !rolesAllow(allowed, actor.roles || [])) out.add(field);
    }
    return out;
  }

  /** Removes each field that the actor cannot read, with its label and its joined record. */
  pruneRead({ actor, modelSpec, row }: { actor: Actor; modelSpec: Pick<DslModelSpec, 'fields'>; row: Record<string, any> }) {
    const denied = this.deniedFields(actor, modelSpec, 'read');
    if (!denied.size) return row;
    const out = { ...row };
    for (const field of denied) {
      delete out[field];
      delete out[`${field}_auto_name`];
      const f = modelSpec.fields[field]!;
      if (f.source && !f.multi) delete out[f.as || f.source];
    }
    return out;
  }
}
