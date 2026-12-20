import { resolve } from 'node:path';
import { config as loadDotenv } from 'dotenv';
import type { Express } from 'express';
import { afterAll, expect } from 'vitest';
import type { HealthCheckDeps } from '../src/shared/health/health.routes.js';

loadDotenv({
  path: resolve(process.cwd(), '.env.test'),
  quiet: true,
});

process.env.NODE_ENV ??= 'test';

function isUnitTestFile(): boolean {
  const testPath = expect.getState().testPath ?? '';
  return testPath.includes('/tests/unit/') || testPath.includes('\\tests\\unit\\');
}

async function getDatabaseUrlForThisTestFile(): Promise<string | undefined> {
  if (!process.env.DATABASE_URL || isUnitTestFile()) {
    return undefined;
  }

  // Respect per-test-file vi.mock('.../config/env.js', ...) such as errors.test.ts.
  // If the mocked env has no DATABASE_URL, this test file is not DB-backed.
  const { env } = await import('../src/config/env.js');
  return env.DATABASE_URL;
}

/**
 * Truncates all application tables in FK-safe order between integration tests.
 */
export async function resetDatabase(): Promise<void> {
  const dbUrl = await getDatabaseUrlForThisTestFile();
  if (!dbUrl) {
    return;
  }

  const { sql } = await import('drizzle-orm');
  const { db } = await import('../src/db/index.js');

  await db.execute(sql`
    TRUNCATE TABLE
      "booking_status_history",
      "viewing_bookings",
      "viewing_slots",
      "listing_reviews",
      "listing_media",
      "listings",
      "tenant_invites",
      "tenant_members",
      "tenants",
      "audit_log",
      "refresh_tokens",
      "users"
    RESTART IDENTITY CASCADE
  `);
}

afterAll(async () => {
  const dbUrl = await getDatabaseUrlForThisTestFile();
  if (!dbUrl) {
    return;
  }

  const { closeDb } = await import('../src/db/index.js');
  const { closeRedis } = await import('../src/shared/cache/redis.js');

  await Promise.all([closeDb(), closeRedis()]);
});

export async function createTestApp(healthDeps: HealthCheckDeps = {}): Promise<Express> {
  // Connect to Redis and initialize rate limiters before creating the app
  const { redis } = await import('../src/shared/cache/redis.js');
  if (redis.status === 'wait') {
    await redis.connect();
  }

  const { initializeRateLimiters } = await import('../src/shared/middlewares/rateLimiter.js');
  initializeRateLimiters();

  const { createApp } = await import('../src/app.js');
  return createApp(healthDeps);
}
