import type { Request, Response } from 'express';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import { getContext } from '../context/request-context.js';
import { ERROR_CODES } from '../errors/index.js';

function sendRateLimitResponse(req: Request, res: Response, message: string): void {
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

/**
 * Creates a login rate limiter: 5 attempts per minute per IP + normalized email.
 * Replaced by a shared Redis store in Week 6 (OPS-02).
 */
export function createLoginRateLimiter() {
  return rateLimit({
    windowMs: 60 * 1000,
    limit: 5,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    keyGenerator: (req: Request): string => {
      return `${normalizeClientIp(req)}:${extractNormalizedEmail(req)}`;
    },
    handler: (req: Request, res: Response): void => {
      sendRateLimitResponse(req, res, 'Too many login attempts; please try again in 1 minute');
    },
  });
}

/**
 * Creates a registration rate limiter: 10 attempts per hour per IP.
 * Replaced by a shared Redis store in Week 6 (OPS-02).
 */
export function createRegisterRateLimiter() {
  return rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 10,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    keyGenerator: (req: Request): string => normalizeClientIp(req),
    handler: (req: Request, res: Response): void => {
      sendRateLimitResponse(req, res, 'Too many registration attempts; please try again later');
    },
  });
}
