import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../src/db/index.js';
import { tenants } from '../../src/db/schema/agencies.js';
import { users } from '../../src/db/schema/identity.js';
import { listings } from '../../src/db/schema/listings.js';
import { ListingRepository } from '../../src/modules/listings/repositories/listing.repository.js';

describe('ListingRepository search & nearby', () => {
  const repo = new ListingRepository();
  let tenantId = '';
  const suffix = randomUUID().slice(0, 8);
  let creatorId = '';
  const seededIds: string[] = [];

  // Reference origin: Kigali Convention Centre (-1.9546, 30.0897)
  const origin = { lat: -1.9546, lng: 30.0897 };

  beforeAll(async () => {
    const [tenant] = await db
      .insert(tenants)
      .values({
        type: 'agency',
        name: `Search Test Agency ${suffix}`,
        slug: `search-test-agency-${suffix}`,
        status: 'active',
      })
      .returning();

    if (!tenant) {
      throw new Error('Failed to seed tenant');
    }
    tenantId = tenant.id;

    const [user] = await db
      .insert(users)
      .values({
        email: `search-test-${suffix}@inzuhub.rw`,
        passwordHash: 'hashed_secret',
        fullName: 'Search Fixture User',
      })
      .returning();

    if (!user) {
      throw new Error('Failed to seed user');
    }
    creatorId = user.id;

    const inserted = await db
      .insert(listings)
      .values([
        {
          tenantId,
          createdBy: creatorId,
          title: `Sunny Kimihurura Apartment ${suffix}`,
          description: '100% solar backup power and fast fiber internet',
          listingType: 'rent',
          propertyType: 'apartment',
          priceRwf: 600_000,
          bedrooms: 2,
          bathrooms: 2,
          district: 'Gasabo',
          sector: 'Kimihurura',
          addressText: 'KG 622 St, Kimihurura',
          location: { lng: 30.0905, lat: -1.954 }, // ~110m from origin
          amenities: ['water', 'electricity', 'internet', 'security'],
          status: 'published',
          fingerprint: `fp-1-${suffix}`,
          publishedAt: new Date('2026-12-10T10:00:00.000Z'),
        },
        {
          tenantId,
          createdBy: creatorId,
          title: `Kiyovu Family Villa ${suffix}`,
          description: 'Spacious garden compound with gated parking',
          listingType: 'sale',
          propertyType: 'house',
          priceRwf: 180_000_000,
          bedrooms: 4,
          bathrooms: 3,
          district: 'Nyarugenge',
          sector: 'Kiyovu',
          addressText: 'KN 14 Ave, Kiyovu',
          location: { lng: 30.0606, lat: -1.9536 }, // ~3.2km from origin
          amenities: ['water', 'electricity', 'parking', 'garden', 'gated_compound'],
          status: 'published',
          fingerprint: `fp-2-${suffix}`,
          publishedAt: new Date('2026-12-12T10:00:00.000Z'),
        },
        {
          tenantId,
          createdBy: creatorId,
          title: `Rubavu Lakefront Commercial ${suffix}`,
          description: 'Prime retail space near Lake Kivu beach',
          listingType: 'rent',
          propertyType: 'commercial',
          priceRwf: 1_200_000,
          bedrooms: null,
          bathrooms: 1,
          district: 'Rubavu',
          sector: 'Gisenyi',
          addressText: 'Avenue de la Cooperation, Gisenyi',
          location: { lng: 29.2562, lat: -1.7068 }, // ~97km from Kigali origin
          amenities: ['water', 'electricity', 'parking'],
          status: 'published',
          fingerprint: `fp-3-${suffix}`,
          publishedAt: new Date('2026-12-14T10:00:00.000Z'),
        },
        {
          tenantId,
          createdBy: creatorId,
          title: `Unpublished Draft Listing ${suffix}`,
          description: 'Should never appear in public search',
          listingType: 'rent',
          propertyType: 'apartment',
          priceRwf: 400_000,
          bedrooms: 1,
          bathrooms: 1,
          district: 'Gasabo',
          sector: 'Kimihurura',
          addressText: 'KG 624 St',
          location: { lng: 30.09, lat: -1.9545 },
          amenities: ['water'],
          status: 'draft',
          fingerprint: `fp-4-${suffix}`,
          publishedAt: null,
        },
        {
          tenantId,
          createdBy: creatorId,
          title: `Soft Deleted Listing ${suffix}`,
          description: 'Should never appear in public search',
          listingType: 'rent',
          propertyType: 'apartment',
          priceRwf: 450_000,
          bedrooms: 2,
          bathrooms: 1,
          district: 'Gasabo',
          sector: 'Kimihurura',
          addressText: 'KG 625 St',
          location: { lng: 30.0901, lat: -1.9544 },
          amenities: ['water'],
          status: 'published',
          fingerprint: `fp-5-${suffix}`,
          publishedAt: new Date('2026-12-15T10:00:00.000Z'),
          deletedAt: new Date('2026-12-15T11:00:00.000Z'),
        },
      ])
      .returning({ id: listings.id });

    seededIds.push(...inserted.map((r) => r.id));
  });

  afterAll(async () => {
    for (const id of seededIds) {
      await db.delete(listings).where(eq(listings.id, id));
    }
    if (creatorId) {
      await db.delete(users).where(eq(users.id, creatorId));
    }
    if (tenantId) {
      await db.delete(tenants).where(eq(tenants.id, tenantId));
    }
  });

  it('excludes draft and soft-deleted listings by default', async () => {
    const page = await repo.search({ q: suffix });
    expect(page.items).toHaveLength(3);
    expect(page.items.every((item) => item.status === 'published' && item.deletedAt === null)).toBe(
      true,
    );
  });

  it('filters by each filter alone (district, sector, listingType, propertyType, price range, minBedrooms, amenities)', async () => {
    const byDistrict = await repo.search({ q: suffix, district: 'Rubavu' });
    expect(byDistrict.items).toHaveLength(1);
    expect(byDistrict.items[0]?.district).toBe('Rubavu');

    const bySector = await repo.search({ q: suffix, sector: 'Kiyovu' });
    expect(bySector.items).toHaveLength(1);
    expect(bySector.items[0]?.sector).toBe('Kiyovu');

    const byListingType = await repo.search({ q: suffix, listingType: 'sale' });
    expect(byListingType.items).toHaveLength(1);
    expect(byListingType.items[0]?.listingType).toBe('sale');

    const byPropertyType = await repo.search({ q: suffix, propertyType: 'commercial' });
    expect(byPropertyType.items).toHaveLength(1);
    expect(byPropertyType.items[0]?.propertyType).toBe('commercial');

    const byMinPrice = await repo.search({ q: suffix, minPriceRwf: 1_000_000 });
    expect(byMinPrice.items).toHaveLength(2);

    const byMaxPrice = await repo.search({ q: suffix, maxPriceRwf: 700_000 });
    expect(byMaxPrice.items).toHaveLength(1);
    expect(byMaxPrice.items[0]?.priceRwf).toBe(600_000);

    const byBedrooms = await repo.search({ q: suffix, minBedrooms: 3 });
    expect(byBedrooms.items).toHaveLength(1);
    expect(byBedrooms.items[0]?.bedrooms).toBe(4);

    const byAmenities = await repo.search({
      q: suffix,
      amenities: ['internet', 'security'],
    });
    expect(byAmenities.items).toHaveLength(1);
    expect(byAmenities.items[0]?.sector).toBe('Kimihurura');
  });

  it('filters accurately when all filters are combined', async () => {
    const combined = await repo.search({
      q: suffix,
      district: 'Gasabo',
      sector: 'Kimihurura',
      listingType: 'rent',
      propertyType: 'apartment',
      minPriceRwf: 500_000,
      maxPriceRwf: 800_000,
      minBedrooms: 2,
      amenities: ['water', 'internet'],
    });

    expect(combined.items).toHaveLength(1);
    expect(combined.items[0]?.title).toContain('Kimihurura');
  });

  it('escapes % and _ wildcards in q so literal searches do not match unrelated rows', async () => {
    const literalPercent = await repo.search({ q: '100%' });
    expect(literalPercent.items.some((item) => item.title.includes(suffix))).toBe(true);

    // A raw '%' without suffix would match everything if unescaped; with escaping it matches only titles/descriptions containing a literal '%'
    const onlyPercent = await repo.search({ q: '%' });
    const matchingOurSeed = onlyPercent.items.filter((item) => item.title.includes(suffix));
    expect(matchingOurSeed).toHaveLength(1);
    expect(matchingOurSeed[0]?.description).toContain('100%');
  });

  it('supports deterministic sorting and keyset cursor pagination', async () => {
    const page1 = await repo.search({ q: suffix }, 'price_asc', undefined, 2);
    expect(page1.items).toHaveLength(2);
    expect(page1.items[0]?.priceRwf).toBe(600_000);
    expect(page1.items[1]?.priceRwf).toBe(1_200_000);
    expect(page1.nextCursor).not.toBeNull();

    const page2 = await repo.search({ q: suffix }, 'price_asc', page1.nextCursor ?? undefined, 2);
    expect(page2.items).toHaveLength(1);
    expect(page2.items[0]?.priceRwf).toBe(180_000_000);
    expect(page2.nextCursor).toBeNull();
  });

  it('nearby finds listings within radiusMeters ordered by distanceMeters ascending', async () => {
    // 5km radius around Kigali Convention Centre: includes Kimihurura (~110m) & Kiyovu (~3.2km), excludes Rubavu (~97km)
    const res = await repo.nearby(origin.lat, origin.lng, 5_000, { q: suffix });

    expect(res.items).toHaveLength(2);
    expect(res.items[0]?.sector).toBe('Kimihurura');
    expect(res.items[1]?.sector).toBe('Kiyovu');
    expect(res.items[0]?.distanceMeters).toBeLessThan(300);
    expect(res.items[1]?.distanceMeters).toBeGreaterThan(2_500);
    expect(res.items[1]?.distanceMeters).toBeLessThan(4_000);
  });
  it('EXPLAIN shows PostgreSQL uses the listings_location_gist_idx GiST index for nearby queries', async () => {
    const planLines = await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL enable_seqscan = off`);
      const result = await tx.execute<{ 'QUERY PLAN': string }>(sql`
        EXPLAIN
        SELECT id, ST_Distance(location, ST_SetSRID(ST_MakePoint(${origin.lng}, ${origin.lat}), 4326)::geography) AS distance_meters
        FROM listings
        WHERE ST_DWithin(location, ST_SetSRID(ST_MakePoint(${origin.lng}, ${origin.lat}), 4326)::geography, 5000)
        ORDER BY location <-> ST_SetSRID(ST_MakePoint(${origin.lng}, ${origin.lat}), 4326)::geography
        LIMIT 20
      `);
      return result.rows.map((r) => r['QUERY PLAN']);
    });

    const fullPlan = planLines.join('\n');
    expect(fullPlan).toContain('listings_location_gist_idx');
  });
});
