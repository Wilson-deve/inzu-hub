import type { Request, Response } from 'express';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import { RedisStore, type SendCommandFn } from 'rate-limit-redis';
import { redis } from '../cache/redis.js';
import { getContext } from '../context/request-context.js';
import { ERROR_CODES } from '../errors/index.js';
import type { AuthenticatedRequest } from './tenantScope.js';

const sendRedisCommand: SendCommandFn = async (...args: string[]) => {
  if (redis.status === 'wait') {
    await redis.connect();
  }
  const [command, ...rest] = args;
  if (!command) {
    throw new Error('Empty Redis command');
  }
  return (await redis.call(command, ...rest)) as ReturnType<SendCommandFn>;
};

function createRedisRateStore(bucket: string): RedisStore {
  return new RedisStore({
    sendCommand: sendRedisCommand,
    prefix: `rl:${bucket}:`,
  });
}

function sendRateLimitResponse(
  req: Request,
  res: Response,
  fallbackWindowSeconds: number,
  message: string,
): void {
  const rateInfo = (req as Request & { rateLimit?: { resetTime?: Date } }).rateLimit;
  const retryAfterSeconds =
    rateInfo?.resetTime instanceof Date
      ? Math.max(1, Math.ceil((rateInfo.resetTime.getTime() - Date.now()) / 1000))
      : fallbackWindowSeconds;

  res.setHeader('Retry-After', String(retryAfterSeconds));

  const requestId =
    getContext()?.requestId ??
    (typeof req.id === 'string' && req.id.length > 0 ? req.id : 'unknown');

  res.status(429).json({
    error: {
      code: ERROR_CODES.RATE_LIMITED,
      message,
      requestId,
    },
  });
}

function normalizeClientIp(req: Request): string {
  return ipKeyGenerator(req.ip ?? '127.0.0.1');
}

function extractNormalizedEmail(req: Request): string {
  const body = req.body as Record<string, unknown> | undefined;
  const rawEmail = body?.email;
  if (typeof rawEmail === 'string' && rawEmail.trim().length > 0) {
    return rawEmail.trim().toLowerCase();
  }
  return 'anonymous';
}

function extractUserKey(req: Request): string {
  const ctxUserId = getContext()?.userId;
  if (ctxUserId) {
    return `user:${ctxUserId}`;
  }
  const reqUserId = (req as AuthenticatedRequest).user?.userId;
  if (reqUserId) {
    return `user:${reqUserId}`;
  }
  return `ip:${normalizeClientIp(req)}`;
}

/**
 * Rate limiters - created lazily after Redis connects.
 * Do not export these directly; use the getter functions below.
 */
let _loginRateLimiter: ReturnType<typeof rateLimit> | undefined;
let _searchRateLimiter: ReturnType<typeof rateLimit> | undefined;
let _holdsRateLimiter: ReturnType<typeof rateLimit> | undefined;
let _registerRateLimiter: ReturnType<typeof rateLimit> | undefined;
let _initialized = false;

/**
 * Initialize all rate limiters. Must be called after Redis connects.
 * Safe to call multiple times - subsequent calls are ignored.
 */
export function initializeRateLimiters(): void {
  if (_initialized) {
    return;
  }

  /**
   * 1. Login limiter: 5 attempts / minute per IP + email.
   */
  _loginRateLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: 5,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    passOnStoreError: true,
    store: createRedisRateStore('login'),
    keyGenerator: (req: Request): string =>
      `${normalizeClientIp(req)}:${extractNormalizedEmail(req)}`,
    handler: (req: Request, res: Response): void => {
      sendRateLimitResponse(req, res, 60, 'Too many login attempts; please try again in 1 minute');
    },
  });

  /**
   * 2. Search limiter: 120 requests / minute per IP.
   */
  _searchRateLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: 120,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    passOnStoreError: true,
    store: createRedisRateStore('search'),
    keyGenerator: (req: Request): string => normalizeClientIp(req),
    handler: (req: Request, res: Response): void => {
      sendRateLimitResponse(req, res, 60, 'Too many search requests; please slow down');
    },
  });

  /**
   * 3. Viewing holds limiter: 10 requests / minute per user.
   */
  _holdsRateLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: 10,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    passOnStoreError: true,
    store: createRedisRateStore('holds'),
    keyGenerator: (req: Request): string => extractUserKey(req),
    handler: (req: Request, res: Response): void => {
      sendRateLimitResponse(
        req,
        res,
        60,
        'Too many viewing hold requests; please try again in 1 minute',
      );
    },
  });

  /**
   * 4. Registration limiter: 10 requests / hour per IP.
   */
  _registerRateLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 10,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    passOnStoreError: true,
    store: createRedisRateStore('register'),
    keyGenerator: (req: Request): string => normalizeClientIp(req),
    handler: (req: Request, res: Response): void => {
      sendRateLimitResponse(
        req,
        res,
        3600,
        'Too many registration attempts; please try again later',
      );
    },
  });

  _initialized = true;
}

/**
 * Getter functions that return the initialized rate limiters.
 * These throw if called before initializeRateLimiters().
 */
export function getLoginRateLimiter(): ReturnType<typeof rateLimit> {
  if (!_loginRateLimiter) {
    throw new Error('Rate limiters not initialized. Call initializeRateLimiters() first.');
  }
  return _loginRateLimiter;
}

export function getSearchRateLimiter(): ReturnType<typeof rateLimit> {
  if (!_searchRateLimiter) {
    throw new Error('Rate limiters not initialized. Call initializeRateLimiters() first.');
  }
  return _searchRateLimiter;
}

export function getHoldsRateLimiter(): ReturnType<typeof rateLimit> {
  // Return a middleware that lazily gets the actual limiter
  return ((req, res, next) => {
    if (!_holdsRateLimiter) {
      throw new Error('Rate limiters not initialized. Call initializeRateLimiters() first.');
    }
    return _holdsRateLimiter(req, res, next);
  }) as ReturnType<typeof rateLimit>;
}

export function getRegisterRateLimiter(): ReturnType<typeof rateLimit> {
  if (!_registerRateLimiter) {
    throw new Error('Rate limiters not initialized. Call initializeRateLimiters() first.');
  }
  return _registerRateLimiter;
}
