import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { RequestHandler } from 'express';

export type ContextTenantRole = 'admin' | 'agent';

export interface RequestContextStore {
  requestId: string;
  userId?: string;
  systemRole?: 'user' | 'platform_admin';
  tenantId?: string;
  tenantRole?: ContextTenantRole;
  ip?: string;
}

const REQUEST_ID_REGEX = /^[a-zA-Z0-9._-]{1,128}$/;

const storage = new AsyncLocalStorage<RequestContextStore>();

/**
 * Validates an incoming X-Request-Id header or generates a fresh UUIDv4.
 */
export function resolveRequestId(rawHeader: string | string[] | undefined): string {
  const candidate = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  if (candidate && REQUEST_ID_REGEX.test(candidate)) {
    return candidate;
  }
  return randomUUID();
}

/**
 * Starts a new isolated async context for the lifetime of an HTTP request (or background job).
 */
export function runWithContext<T>(store: RequestContextStore, fn: () => T): T {
  return storage.run(store, fn);
}

/**
 * Returns the active request context if called inside an HTTP request or job,
 * or undefined if called during startup/scripts outside a context.
 */
export function getContext(): RequestContextStore | undefined {
  return storage.getStore();
}

/**
 * Enriches the active context after JWT authentication or tenant resolution succeeds.
 */
export function setContextUser(user: {
  userId: string;
  systemRole?: 'user' | 'platform_admin';
  tenantId?: string;
  tenantRole?: ContextTenantRole;
}): void {
  const store = storage.getStore();
  if (!store) {
    return;
  }
  store.userId = user.userId;
  if (user.systemRole !== undefined) {
    store.systemRole = user.systemRole;
  }
  if (user.tenantId !== undefined) {
    store.tenantId = user.tenantId;
  }
  if (user.tenantRole !== undefined) {
    store.tenantRole = user.tenantRole;
  }
}

/**
 * Express middleware (Step 1): resolves X-Request-Id, echoes it on the response,
 * and initializes the AsyncLocalStorage store for all downstream middlewares and controllers.
 */
export const requestContextMiddleware: RequestHandler = (req, res, next) => {
  const requestId = resolveRequestId(req.headers['x-request-id']);
  req.headers['x-request-id'] = requestId;
  res.setHeader('X-Request-Id', requestId);

  const clientIp = typeof req.ip === 'string' && req.ip.length > 0 ? req.ip : undefined;

  runWithContext(
    {
      requestId,
      ...(clientIp !== undefined ? { ip: clientIp } : {}),
    },
    () => {
      next();
    },
  );
};
