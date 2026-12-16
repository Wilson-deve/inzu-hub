import { resolve } from 'node:path';
import { config as loadDotenv } from 'dotenv';
import type { Express } from 'express';
import { afterAll, beforeAll, expect } from 'vitest';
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

beforeAll(async () => {
  const dbUrl = await getDatabaseUrlForThisTestFile();
  if (!dbUrl) {
    return;
  }

  const { sql } = await import('drizzle-orm');
  const { migrate } = await import('drizzle-orm/node-postgres/migrator');
  const { db } = await import('../src/db/index.js');

  // Serialize migrations across parallel Vitest workers using a session advisory lock
  await db.execute(sql`SELECT pg_advisory_lock(72839104)`);
  try {
    await migrate(db, { migrationsFolder: resolve(process.cwd(), 'drizzle') });
  } finally {
    await db.execute(sql`SELECT pg_advisory_unlock(72839104)`);
  }
});

afterAll(async () => {
  const dbUrl = await getDatabaseUrlForThisTestFile();
  if (!dbUrl) {
    return;
  }

  const { closeDb } = await import('../src/db/index.js');
  await closeDb();
});

export async function createTestApp(healthDeps: HealthCheckDeps = {}): Promise<Express> {
  const { createApp } = await import('../src/app.js');
  return createApp(healthDeps);
}
