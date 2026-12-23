import { createHash } from 'node:crypto';
import { and, eq, lt } from 'drizzle-orm';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { db } from '../../db/index.js';
import { idempotencyKeys } from '../../db/schema/operations.js';
import { getContext } from '../context/request-context.js';
import { ConflictError, ERROR_CODES, UnauthorizedError, ValidationError } from '../errors/index.js';
import type { AuthenticatedRequest } from './tenantScope.js';

const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;
const KEY_REGEX = /^[A-Za-z0-9._:-]{8,64}$/;

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (value !== null && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const k of Object.keys(obj).sort()) {
      const v = obj[k];
      if (v !== undefined) {
        sorted[k] = canonicalize(v);
      }
    }
    return sorted;
  }
  return value;
}

export function hashRequestPayload(body: unknown): string {
  const normalized = canonicalize(body ?? {});
  return createHash('sha256').update(JSON.stringify(normalized), 'utf8').digest('hex');
}

function resolveUserId(req: Request): string {
  const ctxUserId = getContext()?.userId;
  if (ctxUserId) {
    return ctxUserId;
  }
  const reqUserId = (req as AuthenticatedRequest).user?.userId;
  if (reqUserId) {
    return reqUserId;
  }
  throw new UnauthorizedError('Authentication required', ERROR_CODES.UNAUTHENTICATED);
}

/**
 * Deletes idempotency_keys rows older than 24 hours (called by maintenance worker).
 */
export async function cleanupExpiredIdempotencyKeys(now: Date = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - TWENTY_FOUR_HOURS_MS);
  const deleted = await db
    .delete(idempotencyKeys)
    .where(lt(idempotencyKeys.createdAt, cutoff))
    .returning({ key: idempotencyKeys.key });

  return deleted.length;
}

export interface IdempotencyOptions {
  /**
   * When `true` (default), rejects requests missing the `Idempotency-Key` header with `400 VALIDATION_ERROR`.
   * When `false`, requests without `Idempotency-Key` pass through normally.
   */
  required?: boolean;
}

/**
 * OPS-03: Enforces `Idempotency-Key` replay safety on mutating endpoints.
 * - Validates `Idempotency-Key` header length (8-64 chars).
 * - Inserts `(userId, key, endpoint, requestHash)` before handler runs.
 * - Same key + same endpoint + same body -> replays stored `(responseStatus, responseBody)`.
 * - Same key + different body or endpoint -> throws `409 IDEMPOTENCY_KEY_REUSED`.
 */
export function idempotencyMiddleware(options: IdempotencyOptions = {}): RequestHandler {
  const required = options.required ?? true;

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const rawHeader = req.headers['idempotency-key'];
      const key =
        typeof rawHeader === 'string'
          ? rawHeader.trim()
          : Array.isArray(rawHeader) && rawHeader[0]
            ? rawHeader[0].trim()
            : '';

      if (!key) {
        if (!required) {
          next();
          return;
        }
        throw new ValidationError('Missing required Idempotency-Key header');
      }

      if (!KEY_REGEX.test(key)) {
        throw new ValidationError(
          "Idempotency-Key must be 8-64 characters (alphanumeric, '.', '_', ':', '-')",
        );
      }

      const userId = resolveUserId(req);
      const endpoint = `${req.method.toUpperCase()} ${req.baseUrl}${req.path}`;
      const requestHash = hashRequestPayload(req.body);
      const now = new Date();
      const expiryCutoff = new Date(now.getTime() - TWENTY_FOUR_HOURS_MS);

      // Remove stale record if this specific key is older than 24h
      await db
        .delete(idempotencyKeys)
        .where(
          and(
            eq(idempotencyKeys.userId, userId),
            eq(idempotencyKeys.key, key),
            lt(idempotencyKeys.createdAt, expiryCutoff),
          ),
        );

      // Attempt atomic claim before running handler
      const [claimed] = await db
        .insert(idempotencyKeys)
        .values({
          key,
          userId,
          endpoint,
          requestHash,
        })
        .onConflictDoNothing({
          target: [idempotencyKeys.userId, idempotencyKeys.key],
        })
        .returning();

      if (!claimed) {
        const [existing] = await db
          .select()
          .from(idempotencyKeys)
          .where(and(eq(idempotencyKeys.userId, userId), eq(idempotencyKeys.key, key)))
          .limit(1);

        if (!existing) {
          throw new ConflictError(
            'Idempotency key conflict; please retry',
            ERROR_CODES.IDEMPOTENCY_KEY_REUSED,
          );
        }

        // Same key with different body or endpoint -> 409 IDEMPOTENCY_KEY_REUSED
        if (existing.requestHash !== requestHash || existing.endpoint !== endpoint) {
          throw new ConflictError(
            'Idempotency-Key has already been used with a different request payload',
            ERROR_CODES.IDEMPOTENCY_KEY_REUSED,
          );
        }

        // Still in-flight from a concurrent request -> 409
        if (existing.responseStatus === null) {
          throw new ConflictError(
            'A request with this Idempotency-Key is currently in progress',
            ERROR_CODES.IDEMPOTENCY_KEY_REUSED,
          );
        }

        // Same key + same body -> replay stored response immediately
        res.setHeader('X-Idempotent-Replay', 'true');
        res.status(existing.responseStatus).json(existing.responseBody);
        return;
      }

      // Wrap res.json to capture and persist the outgoing status + JSON payload
      let persisted = false;
      const originalJson = res.json.bind(res);

      res.json = ((body?: unknown): Response => {
        if (!persisted) {
          persisted = true;
          const statusCode = res.statusCode || 200;

          if (statusCode >= 500) {
            // Release lock on 5xx so client can safely retry
            void db
              .delete(idempotencyKeys)
              .where(and(eq(idempotencyKeys.userId, userId), eq(idempotencyKeys.key, key)));
          } else {
            // Await the update before sending so a replay arriving immediately
            // after never sees responseStatus = null (in-flight 409).
            void db
              .update(idempotencyKeys)
              .set({
                responseStatus: statusCode,
                responseBody: body ?? null,
              })
              .where(and(eq(idempotencyKeys.userId, userId), eq(idempotencyKeys.key, key)))
              .then(() => originalJson(body));
            return res;
          }
        }
        return originalJson(body);
      }) as Response['json'];

      // If an unhandled error bubbles to Express errorHandler without calling res.json, release key on 5xx
      res.on('finish', () => {
        if (!persisted && res.statusCode >= 500) {
          persisted = true;
          void db
            .delete(idempotencyKeys)
            .where(and(eq(idempotencyKeys.userId, userId), eq(idempotencyKeys.key, key)));
        }
      });

      next();
    } catch (err: unknown) {
      next(err);
    }
  };
}
