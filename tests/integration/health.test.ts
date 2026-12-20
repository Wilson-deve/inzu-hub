import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createTestApp } from '../setup.js';

describe('Health, Request ID, Swagger & Error Envelope', () => {
  it('GET /health/live returns 200 immediately', async () => {
    const app = await createTestApp();
    const res = await request(app).get('/health/live');

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'ok' });
  }, 10_000);

  it('GET /health/ready returns 200 when DB and Redis checks pass', async () => {
    const app = await createTestApp({
      checkDb: async () => {},
      checkRedis: async () => {},
    });
    const res = await request(app).get('/health/ready');

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      status: 'ready',
      checks: {
        postgres: { status: 'up' },
        redis: { status: 'up' },
      },
    });
  });

  it('GET /health/ready returns 503 when Postgres check fails', async () => {
    const app = await createTestApp({
      checkDb: async () => {
        throw new Error('Connection refused');
      },
      checkRedis: async () => {},
    });
    const res = await request(app).get('/health/ready');

    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({
      status: 'degraded',
      checks: {
        postgres: { status: 'down', error: 'Connection refused' },
        redis: { status: 'up' },
      },
    });
  });

  it('GET /health/ready returns 503 when Redis check fails', async () => {
    const app = await createTestApp({
      checkDb: async () => {},
      checkRedis: async () => {
        throw new Error('Redis timeout');
      },
    });
    const res = await request(app).get('/health/ready');

    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({
      status: 'degraded',
      checks: {
        postgres: { status: 'up' },
        redis: { status: 'down', error: 'Redis timeout' },
      },
    });
  });

  it('generates and echoes X-Request-Id when header is omitted', async () => {
    const app = await createTestApp();
    const res = await request(app).get('/health/live');

    expect(res.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/i);
  });

  it('preserves and echoes a valid incoming X-Request-Id header', async () => {
    const app = await createTestApp();
    const res = await request(app).get('/health/live').set('X-Request-Id', 'req-kigali-test-001');

    expect(res.headers['x-request-id']).toBe('req-kigali-test-001');
  });

  it('returns 404 with standard error envelope and requestId for unknown routes', async () => {
    const app = await createTestApp();
    const res = await request(app).get('/v1/does-not-exist').set('X-Request-Id', 'req-404-check');

    expect(res.status).toBe(404);
    expect(res.body).toEqual({
      error: {
        code: 'NOT_FOUND',
        message: 'Route GET /v1/does-not-exist not found',
        requestId: 'req-404-check',
      },
    });
  });

  it('serves Swagger UI HTML at GET /docs/', async () => {
    const app = await createTestApp();
    const res = await request(app).get('/docs/');

    expect(res.status).toBe(200);
    expect(res.text).toContain('Swagger UI');
  });
});
