import express from 'express';
import pino from 'pino';
import request from 'supertest';
import { ValidateError } from 'tsoa';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { runWithContext } from '../../src/shared/context/request-context.js';
import {
  ConflictError,
  ERROR_CODES,
  NotFoundError,
  ValidationError,
} from '../../src/shared/errors/index.js';
import { errorHandler } from '../../src/shared/middlewares/errorHandler.js';

// --------------------------------------------------
// 1. Mock environment configuration
// --------------------------------------------------

// vi.hoisted makes mockEnv available to the vi.mock factory,
// because vi.mock calls are hoisted to the top of the file.
const { mockEnv } = vi.hoisted(() => ({
  mockEnv: {
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
  },
}));

vi.mock('../../src/config/env.js', () => ({
  env: mockEnv,
}));

// --------------------------------------------------
// 2. Create a silent Pino logger and spy on .error()
// --------------------------------------------------

const testLogger = pino({ enabled: false });
const logError = vi.spyOn(testLogger, 'error').mockImplementation(() => undefined);

// --------------------------------------------------
// 3. Helper to safely narrow Supertest's untyped body
// --------------------------------------------------

interface ErrorPayload {
  code: string;
  message: string;
  details?: unknown;
  requestId: string;
}

function getErrorPayload(response: request.Response): ErrorPayload {
  const body: unknown = response.body;

  if (
    typeof body !== 'object' ||
    body === null ||
    !('error' in body) ||
    typeof body.error !== 'object' ||
    body.error === null
  ) {
    throw new Error(`Expected { error: { ... } } response body, got: ${response.text}`);
  }

  return body.error as ErrorPayload;
}

// --------------------------------------------------
// 4. Create a small Express application for testing
// --------------------------------------------------

function createTestApp() {
  const app = express();

  // Attach the Pino logger instance (matches what pino-http does in production).
  app.use((req, _res, next) => {
    req.log = testLogger;
    next();
  });

  // Route that produces a 400 ValidationError without details.
  app.get('/validation-error', (_req, _res, next) => {
    next(new ValidationError('Invalid email'));
  });

  // Route that produces a 400 ValidationError with details.
  app.get('/validation-error-details', (_req, _res, next) => {
    next(new ValidationError('Invalid email', { field: 'email' }));
  });

  // Route that produces a 404 NotFoundError.
  app.get('/not-found', (_req, _res, next) => {
    next(new NotFoundError('Product not found'));
  });

  // Route that produces a 409 ConflictError.
  app.get('/conflict', (_req, _res, next) => {
    next(new ConflictError('Email already exists'));
  });

  // Route that produces a TSOA ValidateError.
  app.get('/tsoa-validation', (_req, _res, next) => {
    next(
      new ValidateError(
        {
          'body.email': {
            message: 'Invalid email address',
            value: 'invalid-email',
          },
        },
        'Validation failed',
      ),
    );
  });

  // Route that produces an unexpected error.
  app.get('/unknown-error', (_req, _res, next) => {
    next(new Error('Unexpected database failure'));
  });

  // Route wrapped in AsyncLocalStorage request context.
  app.get('/context-error', (_req, res, next) => {
    runWithContext({ requestId: 'ctx-request-456' }, () => {
      res.setHeader('X-Request-Id', 'ctx-request-456');
      next(new NotFoundError('Item not found'));
    });
  });

  // Always register the error handler after all routes.
  app.use(errorHandler);

  return app;
}

const app = createTestApp();

// --------------------------------------------------
// 5. Reset mock calls and env before every test
// --------------------------------------------------

beforeEach(() => {
  vi.clearAllMocks();
  mockEnv.NODE_ENV = 'test';
});

// --------------------------------------------------
// 6. Integration tests
// --------------------------------------------------

describe('errorHandler integration tests', () => {
  // Test the common response structure for AppError subclasses and unknown errors.
  it.each([
    {
      route: '/validation-error',
      status: 400,
      code: ERROR_CODES.VALIDATION_ERROR,
      message: 'Invalid email',
    },
    {
      route: '/not-found',
      status: 404,
      code: ERROR_CODES.NOT_FOUND,
      message: 'Product not found',
    },
    {
      route: '/conflict',
      status: 409,
      code: ERROR_CODES.CONFLICT,
      message: 'Email already exists',
    },
    {
      route: '/unknown-error',
      status: 500,
      code: ERROR_CODES.INTERNAL_ERROR,
      message: 'Unexpected database failure',
    },
  ])('returns a consistent response for HTTP $status', async ({ route, status, code, message }) => {
    const requestId = 'test-request-123';

    const response = await request(app).get(route).set('x-request-id', requestId);
    const error = getErrorPayload(response);

    expect(response.status).toBe(status);
    expect(error).toMatchObject({
      code,
      message,
      requestId,
    });

    if (status === 500) {
      expect(error.details).toEqual({
        stack: expect.any(String) as string,
      });
    } else {
      expect(error).not.toHaveProperty('details');
    }
  });

  it('includes details on AppError when provided', async () => {
    const response = await request(app)
      .get('/validation-error-details')
      .set('x-request-id', 'req-1');
    const error = getErrorPayload(response);

    expect(response.status).toBe(400);
    expect(error).toEqual({
      code: ERROR_CODES.VALIDATION_ERROR,
      message: 'Invalid email',
      details: { field: 'email' },
      requestId: 'req-1',
    });
  });

  it('includes details on AppError when provided', async () => {
    const response = await request(app)
      .get('/validation-error-details')
      .set('x-request-id', 'req-1');
    const error = getErrorPayload(response);

    expect(response.status).toBe(400);
    expect(error).toEqual({
      code: ERROR_CODES.VALIDATION_ERROR,
      message: 'Invalid email',
      details: { field: 'email' },
      requestId: 'req-1',
    });
  });

  // ------------------------------------------------
  // 7. TSOA validation error
  // ------------------------------------------------

  it('formats TSOA validation errors correctly', async () => {
    const response = await request(app)
      .get('/tsoa-validation')
      .set('x-request-id', 'tsoa-test-123');
    const error = getErrorPayload(response);

    expect(response.status).toBe(400);
    expect(error).toEqual({
      code: ERROR_CODES.VALIDATION_ERROR,
      message: 'Validation failed',
      requestId: 'tsoa-test-123',
      details: [
        {
          field: 'body.email',
          message: 'Invalid email address',
          value: 'invalid-email',
        },
      ],
    });
  });

  // ------------------------------------------------
  // 8. Unknown errors should be logged
  // ------------------------------------------------

  it('logs unexpected errors', async () => {
    const requestId = 'logging-test-123';

    await request(app).get('/unknown-error').set('x-request-id', requestId);

    expect(logError).toHaveBeenCalledTimes(1);
    expect(logError).toHaveBeenCalledWith(
      expect.objectContaining({
        err: expect.any(Error) as Error,
        requestId,
      }),
      'Unhandled server error',
    );
  });

  // ------------------------------------------------
  // 9. Request ID resolution and fallback
  // ------------------------------------------------

  it('prefers AsyncLocalStorage context requestId over header fallback', async () => {
    const response = await request(app).get('/context-error').set('x-request-id', 'header-ignored');
    const error = getErrorPayload(response);

    expect(response.status).toBe(404);
    expect(error.requestId).toBe('ctx-request-456');
  });

  it('prefers AsyncLocalStorage context requestId over header fallback', async () => {
    const response = await request(app).get('/context-error').set('x-request-id', 'header-ignored');
    const error = getErrorPayload(response);

    expect(response.status).toBe(404);
    expect(error.requestId).toBe('ctx-request-456');
  });

  it('uses "unknown" when no request ID is available', async () => {
    const response = await request(app).get('/not-found');
    const error = getErrorPayload(response);

    expect(response.status).toBe(404);
    expect(error.requestId).toBe('unknown');
  });

  // ------------------------------------------------
  // 10. Production error information protection
  // ------------------------------------------------

  it('hides internal error information in production', async () => {
    mockEnv.NODE_ENV = 'production';

    const response = await request(app).get('/unknown-error');
    const error = getErrorPayload(response);

    expect(response.status).toBe(500);
    expect(error).toMatchObject({
      code: ERROR_CODES.INTERNAL_ERROR,
      message: 'An unexpected error occurred',
    });
    expect(error).not.toHaveProperty('details');
  });
});
