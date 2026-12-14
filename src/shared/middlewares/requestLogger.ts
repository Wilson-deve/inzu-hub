import { randomUUID } from 'node:crypto';
import type { RequestHandler } from 'express';
import pino from 'pino';
import { pinoHttp } from 'pino-http';
import { env } from '../../config/env.js';
import { getContext } from '../context/request-context.js';

const REQUEST_ID_REGEX = /^[a-zA-Z0-9._-]{1,128}$/;

export const logger = pino({
  level: env.LOG_LEVEL,
  redact: {
    paths: [
      'req.headers.authorization',
      'req.body.password',
      'req.body.token',
      'req.body.refreshToken',
      'res.body.token',
      'res.body.refreshToken',
      '*.password',
      '*.token',
      '*.refreshToken',
    ],
    censor: '[REDACTED]',
  },
  mixin() {
    const ctx = getContext();
    if (!ctx) {
      return {};
    }
    return {
      requestId: ctx.requestId,
      ...(ctx.userId !== undefined ? { userId: ctx.userId } : {}),
      ...(ctx.tenantId !== undefined ? { tenantId: ctx.tenantId } : {}),
    };
  },
});

function resolveRequestId(rawHeader: string | string[] | undefined): string {
  const candidate = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  if (candidate && REQUEST_ID_REGEX.test(candidate)) {
    return candidate;
  }
  return randomUUID();
}

const httpLogger = pinoHttp({
  logger,
  genReqId(req) {
    return resolveRequestId(req.headers['x-request-id']);
  },
  customProps(req, res) {
    const expressReq = req as typeof req & {
      baseUrl?: string;
      route?: { path?: string };
    };
    const routePattern = expressReq.route?.path
      ? `${expressReq.baseUrl ?? ''}${expressReq.route.path}`
      : undefined;
    const ctx = getContext();

    return {
      method: req.method,
      ...(routePattern !== undefined ? { route: routePattern } : {}),
      status: res.statusCode,
      ...(ctx?.userId !== undefined ? { userId: ctx.userId } : {}),
    };
  },
  serializers: {
    req(req: { id?: unknown; method?: string; url?: string }) {
      return {
        id: req.id,
        method: req.method,
        url: req.url,
      };
    },
    res(res: { statusCode?: number }) {
      return {
        statusCode: res.statusCode,
      };
    },
  },
});

export const requestLogger: RequestHandler = httpLogger;
