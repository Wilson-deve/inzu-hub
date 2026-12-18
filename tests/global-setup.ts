import { resolve } from 'node:path';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { config as loadDotenv } from 'dotenv';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';

loadDotenv({
  path: resolve(process.cwd(), '.env.test'),
  quiet: true,
});

let container: StartedPostgreSqlContainer | undefined;

export async function setup(): Promise<void> {
  // Skip global setup for unit tests
  if (process.env.SKIP_GLOBAL_SETUP === 'true') {
    return;
  }

  // Only start Testcontainers when running integration/concurrency tests without an external CI DATABASE_URL
  const isCiServiceDb = process.env.CI === 'true' && Boolean(process.env.DATABASE_URL);

  if (!isCiServiceDb && process.env.USE_TESTCONTAINERS !== 'false') {
    console.log('Starting PostGIS testcontainer...');
    container = await new PostgreSqlContainer('postgis/postgis:16-3.4')
      .withDatabase('inzuhub_test')
      .withUsername('inzuhub')
      .withPassword('inzuhub_test_password')
      .start();

    process.env.DATABASE_URL = container.getConnectionUri();
    console.log('✓ PostGIS testcontainer started');
  }

  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    return;
  }

  // Run all Drizzle migrations once before any integration test file executes
  const pool = new Pool({ connectionString: databaseUrl });
  try {
    const db = drizzle(pool);
    await migrate(db, { migrationsFolder: resolve(process.cwd(), 'drizzle') });
    console.log('✓ Test database migrations completed successfully');
  } finally {
    await pool.end();
  }
}

export async function teardown(): Promise<void> {
  if (container) {
    console.log('Stopping PostGIS testcontainer...');
    await container.stop();
    console.log('✓ PostGIS testcontainer stopped');
  }
}
