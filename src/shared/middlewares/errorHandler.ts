import type { ErrorRequestHandler, Request } from 'express';
import { ValidateError } from '@tsoa/runtime';
import { env } from '../../config/env.js';
import { getContext } from '../context/request-context.js';
import { AppError, ERROR_CODES, type ErrorCode } from '../errors/index.js';

interface ErrorResponseBody {
  error: {
    code: ErrorCode;
    message: string;
    details?: unknown;
    requestId: string;
  };
}

function getRequestId(req: Request): string {
  const ctxId = getContext()?.requestId;
  if (ctxId) {
    return ctxId;
  }
  if (typeof req.id === 'string' && req.id.length > 0) {
    return req.id;
  }
  const headerId = req.headers['x-request-id'];
  if (typeof headerId === 'string' && headerId.length > 0) {
    return headerId;
  }
  return 'unknown';
}

export const errorHandler: ErrorRequestHandler = (err: unknown, req, res, _next) => {
  const requestId = getRequestId(req);

  // 1. TSOA request body / query / param validation errors -> 400 VALIDATION_ERROR
  if (err instanceof ValidateError) {
    const fields = Object.entries(err.fields).map(([field, detail]) => ({
      field,
      message: detail.message,
      ...(detail.value !== undefined ? { value: detail.value as unknown } : {}),
    }));

    const body: ErrorResponseBody = {
      error: {
        code: ERROR_CODES.VALIDATION_ERROR,
        message: 'Validation failed',
        details: fields,
        requestId,
      },
    };

    res.status(400).json(body);
    return;
  }

  // 2. Known domain & application errors -> mapped status & code
  if (err instanceof AppError) {
    const body: ErrorResponseBody = {
      error: {
        code: err.code,
        message: err.message,
        ...(err.details !== undefined ? { details: err.details } : {}),
        requestId,
      },
    };

    res.status(err.httpStatus).json(body);
    return;
  }

  // 3. Unknown / unexpected errors -> 500 INTERNAL_ERROR (no stack in production)
  req.log.error({ err, requestId }, 'Unhandled server error');

  const isProduction = env.NODE_ENV === 'production';
  const unknownMessage =
    !isProduction && err instanceof Error ? err.message : 'An unexpected error occurred';

  const body: ErrorResponseBody = {
    error: {
      code: ERROR_CODES.INTERNAL_ERROR,
      message: unknownMessage,
      ...(!isProduction && err instanceof Error && err.stack
        ? { details: { stack: err.stack } }
        : {}),
      requestId,
    },
  };

  res.status(500).json(body);
};
