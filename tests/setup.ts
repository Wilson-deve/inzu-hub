import { resolve } from 'node:path';
import { config as loadDotenv } from 'dotenv';
import type { Express } from 'express';
import type { HealthCheckDeps } from '../src/shared/health/health.routes.js';

// Load deterministic test environment variables before any test imports app/env modules.
loadDotenv({
  path: resolve(process.cwd(), '.env.test'),
  quiet: true,
});

process.env.NODE_ENV ??= 'test';

/**
 * Creates a fresh Express application wired with full production middleware
 * (request context, logger, helmet, CORS, health probes, TSOA routes, error handler)
 * for Supertest integration tests.
 *
 * Uses a dynamic import so unit tests and tests mocking `config/env.js` are not
 * affected when Vitest runs this setup file before test files.
 */
export async function createTestApp(healthDeps: HealthCheckDeps = {}): Promise<Express> {
  const { createApp } = await import('../src/app.js');
  return createApp(healthDeps);
}
