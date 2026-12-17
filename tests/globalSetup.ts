import { resolve } from 'node:path';
import { config as loadDotenv } from 'dotenv';

loadDotenv({
  path: resolve(process.cwd(), '.env.test'),
  quiet: true,
});

export default async function globalSetup() {
  // Only run migrations if DATABASE_URL is set (integration tests)
  if (!process.env.DATABASE_URL) {
    return;
  }

  const { sql } = await import('drizzle-orm');
  const { migrate } = await import('drizzle-orm/node-postgres/migrator');
  const { drizzle } = await import('drizzle-orm/node-postgres');
  const { Pool } = await import('pg');

  const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
  });

  const db = drizzle({ client: pool });

  try {
    // Drop all schemas to ensure absolutely clean state
    await db.execute(sql`DROP SCHEMA IF EXISTS public CASCADE`);
    await db.execute(sql`DROP SCHEMA IF EXISTS drizzle CASCADE`);

    // Recreate public schema
    await db.execute(sql`CREATE SCHEMA public`);
    await db.execute(sql`GRANT ALL ON SCHEMA public TO PUBLIC`);

    // Close the initial connection and create a fresh one to avoid any cached schema state
    await pool.end();

    const freshPool = new Pool({
      connectionString: process.env.DATABASE_URL,
    });
    const freshDb = drizzle({ client: freshPool });

    // Run all migrations with fresh connection
    await migrate(freshDb, { migrationsFolder: resolve(process.cwd(), 'drizzle') });

    console.log('✓ Test database migrations completed successfully');

    await freshPool.end();
  } catch (error) {
    console.error('✗ Test database setup failed:', error);
    await pool.end();
    throw error;
  }
}
