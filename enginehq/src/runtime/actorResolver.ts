import type { Request } from 'express';

import type { Actor, ServiceRegistry } from '@enginehq/core';
import { assertJwtSecret, getBearerToken, verifyActorAccessTokenHS256, type AuthSessionStore } from '@enginehq/auth';
import { resolveSessionStore } from '@enginehq/express';

import type { EngineJsAppConfig } from './config.js';

const ANON_ACTOR: Actor = { isAuthenticated: false, subjects: {}, roles: [], claims: {} };

/**
 * Returns the resolver that turns a request into an actor.
 *
 * A resolveActor in the app config wins. Otherwise, when auth.jwt.accessSecret is set,
 * the resolver verifies the Bearer token, and a missing or invalid token gives the
 * anonymous actor. With neither, it returns undefined and the adapter default applies.
 *
 * With `services`, the resolver also denies a token of a revoked or expired session.
 */
export function createActorResolver(
  cfg: EngineJsAppConfig,
  services?: ServiceRegistry,
): ((req: Request) => Promise<Actor>) | undefined {
  const custom = cfg.resolveActor;
  if (custom) return async (req) => (await custom(req)) ?? ANON_ACTOR;

  const accessSecret = cfg.engine.auth?.jwt?.accessSecret;
  if (!accessSecret) return undefined;
  assertJwtSecret(accessSecret);

  const sessionStore = (): AuthSessionStore | undefined => {
    if (!services) return undefined;
    // An app with its own auth routes can register the store that they use.
    if (!cfg.engine.auth.local && !services.has('authSessionStore')) return undefined;
    return resolveSessionStore({ config: cfg.engine, services }).store;
  };

  return async (req) => {
    const token = getBearerToken(req.headers.authorization);
    if (!token) return ANON_ACTOR;
    try {
      const store = sessionStore();
      return await verifyActorAccessTokenHS256({
        token,
        secret: accessSecret,
        ...(store ? { sessionStore: store } : {}),
      });
    } catch {
      return ANON_ACTOR;
    }
  };
}
