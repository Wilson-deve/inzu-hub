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

  // Migrations are run once globally in globalSetup.ts
  // This beforeAll just ensures the database connection is ready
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
