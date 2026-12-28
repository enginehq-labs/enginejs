import { AsyncLocalStorage } from 'node:async_hooks';

import type { ServiceFactoryCtx, ServiceRegistry, ServiceScope, ResolveCtx } from './types.js';

type Factory = (ctx: ServiceFactoryCtx) => unknown;

type Registration = {
  scope: ServiceScope;
  factory: Factory;
  singleton?: unknown;
};

type Frame = {
  context: unknown;
  instances: Map<Registration, unknown>;
};

type Frames = Partial<Record<Exclude<ServiceScope, 'singleton'>, Frame>>;

export class DefaultServiceRegistry implements ServiceRegistry {
  private readonly registrations = new Map<string, Registration>();
  private readonly defaultFactoryCtx: ServiceFactoryCtx;
  private readonly frames = new AsyncLocalStorage<Frames>();

  constructor(config: unknown = {}) {
    this.defaultFactoryCtx = { config };
  }

  register<T>(name: string, scope: ServiceScope, factory: (ctx: ServiceFactoryCtx) => T): void {
    if (!name) throw new Error('Service name is required');
    if (this.registrations.has(name)) throw new Error(`Service already registered: ${name}`);
    this.registrations.set(name, { scope, factory });
  }

  unregister(name: string): void {
    this.registrations.delete(name);
  }

  resolve<T>(name: string, ctx: ResolveCtx): T {
    const reg = this.registrations.get(name);
    if (!reg) throw new Error(`Unknown service: ${name}`);

    if (reg.scope === 'singleton') {
      if (reg.singleton === undefined) reg.singleton = reg.factory(this.defaultFactoryCtx);
      return reg.singleton as T;
    }

    // The registration sets the lifetime, so `ctx` has no effect.
    void ctx;
    const frame = this.frames.getStore()?.[reg.scope];
    // Outside its scope, the service has no lifetime to share an instance in.
    if (!frame) return reg.factory(this.defaultFactoryCtx) as T;
    if (!frame.instances.has(reg)) {
      frame.instances.set(reg, reg.factory({ ...this.defaultFactoryCtx, context: frame.context }));
    }
    return frame.instances.get(reg) as T;
  }

  runInScope<T>(scope: Exclude<ServiceScope, 'singleton'>, context: unknown, fn: () => T): T {
    return this.frames.run({ ...this.frames.getStore(), [scope]: { context, instances: new Map() } }, fn);
  }

  has(name: string): boolean {
    return this.registrations.has(name);
  }
}
