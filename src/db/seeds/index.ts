import { seedKigaliListings } from './seed-kigali-listings.js';
import { closeDb } from '../index.js';

async function main(): Promise<void> {
  try {
    const summary = await seedKigaliListings();
    console.log(
      `Seeded Kigali dataset: ${String(summary.tenants)} tenants, ${String(summary.users)} users, ${String(summary.listings)} published listings.`,
    );
  } finally {
    await closeDb();
  }
}

main().catch((err: unknown) => {
  console.error('Failed to seed database:', err);
  process.exitCode = 1;
});
