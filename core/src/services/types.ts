export type ServiceScope = 'singleton' | 'request' | 'job';

export type ServiceFactoryCtx = {
  config: unknown;
  /**
   * The value of the active scope, for a `request` or `job` service. The Express adapter
   * gives `{ req, res }`. The workflow runner gives `{ event, actor, workflow }`.
   */
  context?: unknown;
};

export type ResolveCtx = {
  scope: ServiceScope;
};

export interface ServiceRegistry {
  register<T>(name: string, scope: ServiceScope, factory: (ctx: ServiceFactoryCtx) => T): void;
  unregister(name: string): void;
  resolve<T>(name: string, ctx: ResolveCtx): T;
  /**
   * Runs `fn` in a new scope. Each service that is registered with this scope has one
   * instance in `fn` and in the asynchronous calls that `fn` starts.
   */
  runInScope<T>(scope: Exclude<ServiceScope, 'singleton'>, context: unknown, fn: () => T): T;
  has(name: string): boolean;
}

export type PipelineRegistry = {
  register: (modelKey: string, spec: unknown) => void;
  get: (modelKey: string) => unknown | undefined;
};

export type WorkflowRegistry = {
  register: (name: string, spec: unknown) => void;
  get: (name: string) => unknown | undefined;
  list: () => string[];
};
