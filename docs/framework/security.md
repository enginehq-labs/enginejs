# EngineJS Framework: Security (ACL & RLS)

## Introduction
EngineJS implements a multi-layered security model that combines role-based Access Control Lists (ACL) with identity-based Row-Level Security (RLS). All security policies are defined declaratively in the system configuration and DSL.

## ACL (Access Control Lists)
ACL is the first layer of defense, governing whether an actor can perform a specific action on a model based on their roles.

### Action Mapping
ACL rules are defined per model in the DSL under the `access` key:
- `read`: View single or list of records.
- `create`: Create new records.
- `update`: Modify existing records.
- `delete`: Delete records.

### Evaluation Logic
- **Deny by Default:** If no `access` spec is provided for a model or action, access is denied.
- **Wildcard (`*`):** Allows every actor to perform the action, including the anonymous actor.
- **Role Match:** Access is granted if at least one of the actor's roles matches an entry in the allowed list for the action.

### Field rules
A field can limit which roles read, create and update it:

```json
"salary": { "type": "int", "access": { "read": ["hr"], "create": ["hr"], "update": ["hr"] } }
```

- An absent action follows the model rule. An empty list allows no actor. `*` allows every actor.
- The model rule still applies. A field rule cannot give more access than the model.
- **Read:** a response omits the field, its `<field>_auto_name` label and its joined record. A list request that filters or sorts on the field is denied. `find` and the default `ui.sort` skip it.
- **Create and update:** a request with a value for the field is denied. A workflow `db.update` step obeys the `update` rule. A value that a pipeline or `writeMode: "enforce"` sets is not checked.
- Response pipelines receive the full row. The field rules apply to their output.
- A `bypassAclRls` call skips field rules. A workflow event holds the full row.
- `engine.init` throws for an unknown key in `access`, for a field rule on a primary key, and for a `read` limit on `auto_name` or on one of its source fields.

## RLS (Row-Level Security)
RLS is the second layer of defense, ensuring that an actor can only access specific rows within a model based on their associated subjects (identities).

### Multi-Subject Identity
Actors in EngineJS can hold multiple "subjects". `actor.subjects` is a map keyed by subject type, and each value is `{ type, model, id }`. RLS rules map these subject IDs to model fields.

### Actions with no rule
A model with no policy is not scoped. A model with a rule for some actions denies each action that has no rule. A role or a claim in `bypass` still passes. To open one action to all rows, give it a custom rule that returns `{ "and": [] }`.

The built-in register route creates the user as the `system` role with no subject. A user model with any rule therefore needs a `create` rule that lets that actor pass.

### Deleted rows
`includeDeleted` needs the delete right on the model: the delete ACL and, when the model has a policy, a `delete` rule. That rule also limits which deleted rows the caller sees. A joined record that is deleted follows the right on its own model.

### RLS Scoping (Read/List)
The `RlsEngine` generates abstract "where" clauses that are transformed into Sequelize predicates.
- **Field rule `{ subject, field }`:** Matches the subject ID of the actor to a field (e.g., `customer_id = 42`).
- **`via` rule (Join Paths):** Scopes access through a chain of relationships. The engine generates a `WHERE <primary key> IN (SELECT ...)` subquery that follows the path. It checks the `deleted` and `archived` flags on each model that has those columns. `engine.init` throws when a chain is empty, does not start at the policy model, has a step that does not start where the previous step ends, or uses an unknown model. If a chain still cannot convert at request time, the filter matches no row.
- **`custom` rule `{ custom: name }`:** A predicate of the application gives the filter. See "Custom RLS rules".
- **`anyOf` / `allOf`:** Logical combinators for building complex policies. `anyOf` ignores branches where the required subject is missing from the actor.

### RLS Write Guards (Create/Update)
For create and update, RLS operates in one of two modes. The default is `validate`. A delete uses the read scope filter, not a write guard.
- **`enforce`:** The system overwrites the protected fields with the actor's subject IDs. A value from the client is replaced with no error. Only `{ subject, field }` rules add fields. The guard runs before the pipeline phases and again after `beforePersist`, so a pipeline op cannot change a protected field.
- **`validate`:** The system checks each protected field that the payload contains, with strict equality, before and after the pipeline phases. A missing field passes and is not filled in. A mismatch denies the request.
- **`via` rules:** A `via` rule protects no field. On create and update, the system selects the written row with the `via` subquery inside the write transaction. If the row is out of scope, the write rolls back and the request is denied. A workflow `db.update` step does the same check.

### Custom RLS rules
A `{ "custom": "myTeams" }` rule reads the service `rls.custom.myTeams`. The service is a predicate that gets `{ actor, modelKey, action }`. Register it in `pipeline/ops.ts` or in `registerServices` of a plugin:

```ts
engine.services.register('rls.custom.myTeams', 'singleton', () => ({ actor }) => ({
  in: { field: 'team', values: actor.claims.teams as string[] },
}));
```

The predicate returns a filter, or `null` to deny:

| Filter | Selects |
|---|---|
| `{ eq: { field, value } }` | rows where the field has the value |
| `{ in: { field, values } }` | rows where the field has one of the values |
| `{ and: [...] }` / `{ or: [...] }` | a combination of filters |
| `{ via: { subject, subjectId, chain } }` | rows that a join path reaches |

- The predicate must be synchronous. Put the data that it needs in the actor.
- The filter limits reads and deletes. On create, the written row must match the filter. On update and on a workflow `db.update` step, the old row and the new row must match it.
- A custom rule protects no field, so `writeMode: "enforce"` fills nothing.
- A missing service fails the request, not `engine.init`.
- An empty `and` list selects every row.

### Policy validation
`engine.init` throws for a policy on an unknown model or an unknown action. It also throws for a rule that does not have exactly one of these forms: `subject` with `field`, `subject` with `via`, `custom`, `anyOf` or `allOf`.

### Related records
A related record follows the ACL and RLS of its own model:

| Data | RLS action | Denied result |
|---|---|---|
| `includeDepth`, to-one relation | `read` | `null` |
| `includeDepth`, to-many relation | `list` | the record is not in the array |
| `<field>_auto_name` | `read` | `null` |

ACL uses `read` in each case. Each joined record also runs the `response` pipeline of its model: `read` for a to-one relation, `list` for a to-many relation. A `bypassAclRls` call skips ACL and RLS on related records too, and the pipelines still run.

### Bypassing RLS
RLS can be bypassed based on:
- **Roles:** Defined in the global RLS config (e.g., `super_admin`).
- **Claims:** Bypassed if the configured claim in `actor.claims` is `true`, `1`, `'1'` or `'true'`.

## Evaluation Flow
1. **ACL Check:** Verify actor roles against model access specs.
2. **RLS Bypass Check:** Check if actor has bypass roles or claims. These do not skip the ACL check.
3. **RLS Rule Evaluation:**
    - For **Read/List**: Generate and append the RLS filter to the database query.
    - For **Create**: Apply the `writeGuard` logic (enforce or validate).
    - For **Update**: Add the `update` scope filter to find the row, then apply the `writeGuard` logic.
    - For **Delete**: Apply the scope filter.
4. **Final Decision:** Access is granted only if both layers allow the operation. The only way to skip ACL is the `bypassAclRls` call option, which skips ACL and RLS together. Each such call writes the info log line `[crud] audited bypass` with the model, the action, the origin, and the actor subjects and roles. The line does not contain the actor claims.
