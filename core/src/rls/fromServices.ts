import type { ServiceRegistry } from '../services/types.js';
import { RlsEngine } from './engine.js';
import type { RlsConfig, RlsCustomRule } from './types.js';

/** An RLS engine that reads each custom rule from the service `rls.custom.<name>`. */
export function createRlsEngine(config: RlsConfig, services: ServiceRegistry): RlsEngine {
  return new RlsEngine(config, (name) => {
    const serviceName = `rls.custom.${name}`;
    if (!services.has(serviceName)) return undefined;
    return services.resolve<RlsCustomRule>(serviceName, { scope: 'singleton' });
  });
}
