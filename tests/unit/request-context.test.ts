import express from 'express';
import request from 'supertest';
import { describe, it, expect } from 'vitest';

import {
  requestContextMiddleware,
  getContext,
  resolveRequestId,
  runWithContext,
  setContextUser,
} from '../../src/shared/context/request-context.js';

// Helper function to wait for a specified duration.
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Narrow Supertest's untyped (`any`) response.body safely for strict ESLint rules.
function getBodyRequestId(response: request.Response): string {
  const body: unknown = response.body;

  if (
    typeof body !== 'object' ||
    body === null ||
    !('requestId' in body) ||
    typeof body.requestId !== 'string'
  ) {
    throw new Error(`Expected { requestId: string } body, got: ${response.text}`);
  }

  return body.requestId;
}

describe('request context', () => {
  // -----------------------------------------------
  // 1. resolveRequestId
  // -----------------------------------------------

  describe('resolveRequestId', () => {
    it('uses a valid incoming request ID', () => {
      const requestId = resolveRequestId('my-request-123');

      expect(requestId).toBe('my-request-123');
    });

    it('uses the first value when the header is an array', () => {
      const requestId = resolveRequestId(['first-request', 'second-request']);

      expect(requestId).toBe('first-request');
    });

    it('generates a UUID when the header is missing', () => {
      const requestId = resolveRequestId(undefined);

      expect(requestId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
      );
    });

    it('generates a UUID when the header is invalid', () => {
      const requestId = resolveRequestId('invalid request id!');

      expect(requestId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
      );
    });

    it('generates a UUID when the header is an empty string', () => {
      const requestId = resolveRequestId('');

      expect(requestId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
      );
    });
  });

  // -----------------------------------------------
  // 2. runWithContext and getContext
  // -----------------------------------------------

  describe('runWithContext and getContext', () => {
    it('returns undefined outside an active context', () => {
      expect(getContext()).toBeUndefined();
    });

    it('returns the context inside runWithContext', () => {
      runWithContext({ requestId: 'request-123' }, () => {
        expect(getContext()).toEqual({
          requestId: 'request-123',
        });
      });
    });

    it('preserves context across asynchronous operations', async () => {
      await runWithContext({ requestId: 'async-request-123' }, async () => {
        await delay(10);

        expect(getContext()?.requestId).toBe('async-request-123');
      });
    });
  });

  // -----------------------------------------------
  // 3. setContextUser
  // -----------------------------------------------

  describe('setContextUser', () => {
    it('adds user and tenant IDs to the active context', () => {
      runWithContext({ requestId: 'request-123' }, () => {
        setContextUser({
          userId: 'user-123',
          tenantId: 'tenant-123',
        });

        expect(getContext()).toEqual({
          requestId: 'request-123',
          userId: 'user-123',
          tenantId: 'tenant-123',
        });
      });
    });

    it('does nothing when there is no active context', () => {
      expect(() => {
        setContextUser({
          userId: 'user-123',
          tenantId: 'tenant-123',
        });
      }).not.toThrow();

      expect(getContext()).toBeUndefined();
    });

    it('does not remove an existing tenant ID when none is provided', () => {
      runWithContext(
        {
          requestId: 'request-123',
          tenantId: 'tenant-123',
        },
        () => {
          setContextUser({
            userId: 'user-123',
          });

          expect(getContext()).toEqual({
            requestId: 'request-123',
            userId: 'user-123',
            tenantId: 'tenant-123',
          });
        },
      );
    });
  });

  // -----------------------------------------------
  // 4. requestContextMiddleware
  // -----------------------------------------------

  describe('requestContextMiddleware', () => {
    it('creates a context and returns the request ID in the response header', async () => {
      const app = express();

      app.use(requestContextMiddleware);

      app.get('/context', (_req, res) => {
        res.json({
          requestId: getContext()?.requestId,
        });
      });

      const response = await request(app).get('/context').set('x-request-id', 'test-request-123');

      expect(response.status).toBe(200);

      expect(response.body).toEqual({
        requestId: 'test-request-123',
      });

      expect(response.headers['x-request-id']).toBe('test-request-123');
    });

    it('generates and returns a request ID when no header is provided', async () => {
      const app = express();

      app.use(requestContextMiddleware);

      app.get('/context', (_req, res) => {
        res.json({
          requestId: getContext()?.requestId,
        });
      });

      const response = await request(app).get('/context');

      expect(response.status).toBe(200);

      const generatedRequestId = getBodyRequestId(response);

      expect(generatedRequestId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
      );

      expect(response.headers['x-request-id']).toBe(generatedRequestId);
    });
  });

  // -----------------------------------------------
  // 5. AsyncLocalStorage isolation
  // -----------------------------------------------

  describe('request isolation', () => {
    it('does not leak context values between parallel requests', async () => {
      const app = express();

      // Every request gets its own AsyncLocalStorage context.
      app.use(requestContextMiddleware);

      app.get('/context/:delay', async (req, res) => {
        // Read the context before waiting.
        const initialRequestId = getContext()?.requestId;

        // Make requests finish at different times.
        await delay(Number(req.params.delay));

        // Read the context again after waiting.
        const finalRequestId = getContext()?.requestId;

        res.json({
          initialRequestId,
          finalRequestId,
        });
      });

      // Start both requests without waiting for either to finish.
      const [responseA, responseB] = await Promise.all([
        request(app).get('/context/50').set('x-request-id', 'request-A'),

        request(app).get('/context/10').set('x-request-id', 'request-B'),
      ]);

      // Both requests should succeed.
      expect(responseA.status).toBe(200);
      expect(responseB.status).toBe(200);

      // Request A must always see its own context.
      expect(responseA.body).toEqual({
        initialRequestId: 'request-A',
        finalRequestId: 'request-A',
      });

      // Request B must always see its own context.
      expect(responseB.body).toEqual({
        initialRequestId: 'request-B',
        finalRequestId: 'request-B',
      });

      // The response headers must also contain their own IDs.
      expect(responseA.headers['x-request-id']).toBe('request-A');
      expect(responseB.headers['x-request-id']).toBe('request-B');
    });
  });
});
