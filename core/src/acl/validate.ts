import type { DslRoot } from '../dsl/types.js';
import { isDslModelSpec } from '../dsl/types.js';

const MODEL_ACTIONS = ['read', 'create', 'update', 'delete'];
const FIELD_ACTIONS = ['read', 'create', 'update'];

function checkRules(path: string, rules: unknown, actions: string[]): void {
  if (!rules || typeof rules !== 'object' || Array.isArray(rules)) {
    throw new Error(`Invalid access rule ${path}: it must be an object`);
  }
  for (const [action, roles] of Object.entries(rules)) {
    if (!actions.includes(action)) throw new Error(`Invalid access rule ${path}: unknown key ${action}`);
    if (!Array.isArray(roles) || roles.some((r) => typeof r !== 'string')) {
      throw new Error(`Invalid access rule ${path}.${action}: it must be a list of role names`);
    }
  }
}

/** Checks the access rules of each model and field, so that engine.init reports a rule that the engine would ignore. */
export function validateAccessRules(dsl: DslRoot): void {
  for (const [modelKey, spec] of Object.entries(dsl)) {
    if (!isDslModelSpec(spec)) continue;
    if (spec.access !== undefined) checkRules(`${modelKey}.access`, spec.access, MODEL_ACTIONS);

    for (const [field, f] of Object.entries(spec.fields)) {
      if (f?.access === undefined) continue;
      const path = `${modelKey}.${field}.access`;
      checkRules(path, f.access, FIELD_ACTIONS);
      if (f.primary || field === 'id') throw new Error(`Invalid access rule ${path}: a primary key cannot have one`);
      // auto_name is the label that other records show, so it cannot hold a protected value.
      if (field === 'auto_name' || (f.access.read && spec.auto_name?.includes(field))) {
        throw new Error(`Invalid access rule ${path}: auto_name and its source fields cannot limit read`);
      }
    }
  }
}
