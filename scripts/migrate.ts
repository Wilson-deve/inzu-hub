import { resolve } from 'node:path';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { closeDb, db } from '../src/db/index.js';

async function runMigrations(): Promise<void> {
  const migrationsFolder = resolve(process.cwd(), 'drizzle');
  console.log(`Running Drizzle migrations from ${migrationsFolder}...`);
  await migrate(db, { migrationsFolder });
  console.log('Database migrations completed successfully.');
}

runMigrations()
  .then(async () => {
    await closeDb();
    process.exit(0);
  })
  .catch(async (err: unknown) => {
    console.error('Database migration failed:', err);
    await closeDb();
    process.exit(1);
  });
