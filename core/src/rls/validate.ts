import type { DslRoot } from '../dsl/types.js';
import { isDslModelSpec } from '../dsl/types.js';
import type { RlsConfig, RlsRuleSet } from './types.js';

type ViaStep = { fromModel: string; fromField: string; toModel: string; toField: string };

const ACTIONS = ['list', 'read', 'create', 'update', 'delete'];

/** True when the node has exactly one of the rule forms that the engine reads. */
function isOneRule(r: any): boolean {
  const forms = ['anyOf', 'allOf', 'custom', 'subject'].filter((k) => r[k] !== undefined);
  if (forms.length !== 1) return false;
  if (forms[0] === 'subject') return !!r.subject && (r.field !== undefined) !== (r.via !== undefined);
  if (r.field !== undefined || r.via !== undefined) return false;
  if (forms[0] === 'custom') return typeof r.custom === 'string' && r.custom.length > 0;
  return Array.isArray(r[forms[0]!]);
}

/**
 * Checks the RLS policies against the DSL.
 *
 * The engine ignores a policy for an unknown model or action, and ignores part of a rule
 * that mixes two forms. A `via` chain that cannot convert to SQL denies every row at
 * request time. engine.init reports each of these first, with the model and the action.
 */
export function validateRlsPolicies(rls: RlsConfig | undefined, dsl: DslRoot): void {
  const hasModel = (key: string) => isDslModelSpec((dsl as any)[key]);

  for (const [modelKey, policy] of Object.entries(rls?.policies ?? {})) {
    for (const [action, ruleSet] of Object.entries(policy ?? {})) {
      const fail = (reason: string): never => {
        throw new Error(`Invalid RLS policy ${modelKey}.${action}: ${reason}`);
      };
      if (!hasModel(modelKey)) fail(`unknown model ${modelKey}`);
      if (!ACTIONS.includes(action)) fail(`unknown action ${action}`);

      const check = (rs: RlsRuleSet | undefined): void => {
        const r = rs as any;
        if (!r || typeof r !== 'object' || !isOneRule(r)) {
          fail('a rule needs exactly one of subject+field, subject+via, custom, anyOf or allOf');
        }
        if (r.anyOf) return r.anyOf.forEach(check);
        if (r.allOf) return r.allOf.forEach(check);
        if (r.via === undefined) return;

        const chain = (Array.isArray(r.via) ? r.via : []) as ViaStep[];
        if (!chain.length) fail('via chain is empty');
        let prev = modelKey;
        chain.forEach((step, i) => {
          if (String(step.fromModel) !== prev) {
            fail(i === 0 ? `via chain must start at model ${modelKey}` : `via step ${i + 1} must start at model ${prev}`);
          }
          if (!hasModel(String(step.toModel))) fail(`via step ${i + 1} uses unknown model ${step.toModel}`);
          prev = String(step.toModel);
        });
      };

      check(ruleSet as RlsRuleSet);
    }
  }
}
