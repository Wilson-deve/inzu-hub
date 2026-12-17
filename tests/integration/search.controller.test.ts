import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../src/db/index.js';
import { tenants } from '../../src/db/schema/agencies.js';
import { users } from '../../src/db/schema/identity.js';
import { listings } from '../../src/db/schema/listings.js';
import { createTestApp } from '../setup.js';

interface SearchResponseBody {
  items: Array<{
    id: string;
    title: string;
    listingType: string;
    propertyType: string;
    priceRwf: number;
    bedrooms: number | null;
    bathrooms: number | null;
    areaSqm: string | null;
    district: string;
    sector: string | null;
    amenities: string[];
    distanceMeters?: number;
  }>;
  nextCursor: string | null;
}

describe('SearchController (/v1/listings & /v1/listings/nearby) — Supertest per filter', () => {
  const suffix = randomUUID().slice(0, 8);
  let tenantId = '';
  let creatorId = '';
  const seededIds: string[] = [];

  // Reference point: Kigali Convention Centre (-1.9546, 30.0897)
  const origin = { lat: -1.9546, lng: 30.0897 };

  beforeAll(async () => {
    // First create a tenant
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
      throw new Error('Failed to seed test tenant');
    }
    tenantId = tenant.id;

    const [user] = await db
      .insert(users)
      .values({
        email: `ctrl-search-${suffix}@inzuhub.rw`,
        passwordHash: 'hashed_secret',
        fullName: 'Controller Filter Tester',
      })
      .returning();

    if (!user) {
      throw new Error('Failed to seed test user');
    }
    creatorId = user.id;

    const inserted = await db
      .insert(listings)
      .values([
        {
          tenantId,
          createdBy: creatorId,
          title: `Kimihurura Executive Apartment ${suffix}`,
          description: 'Modern apartment steps from Kigali Convention Centre.',
          listingType: 'rent',
          propertyType: 'apartment',
          priceRwf: 750_000,
          bedrooms: 2,
          bathrooms: 2,
          areaSqm: '110.00',
          district: 'Gasabo',
          sector: 'Kimihurura',
          addressText: 'KG 622 St, Kimihurura',
          location: { lng: 30.0902, lat: -1.9542 }, // ~70m from origin
          amenities: ['water', 'electricity', 'internet', 'security'],
          status: 'published',
          fingerprint: `ctrl-fp-1-${suffix}`,
          publishedAt: new Date('2026-12-10T10:00:00.000Z'),
        },
        {
          tenantId,
          createdBy: creatorId,
          title: `Kiyovu Ambassador Villa ${suffix}`,
          description: 'Five-bedroom villa with private garden and generator.',
          listingType: 'sale',
          propertyType: 'house',
          priceRwf: 250_000_000,
          bedrooms: 5,
          bathrooms: 4,
          areaSqm: '420.00',
          district: 'Nyarugenge',
          sector: 'Kiyovu',
          addressText: 'KN 14 Ave, Kiyovu',
          location: { lng: 30.0606, lat: -1.9536 }, // ~3.2km from origin
          amenities: ['water', 'electricity', 'parking', 'garden', 'generator'],
          status: 'published',
          fingerprint: `ctrl-fp-2-${suffix}`,
          publishedAt: new Date('2026-12-12T10:00:00.000Z'),
        },
        {
          tenantId,
          createdBy: creatorId,
          title: `Gisenyi Beachfront Commercial Space ${suffix}`,
          description: 'Retail and hospitality space overlooking Lake Kivu in Rubavu.',
          listingType: 'rent',
          propertyType: 'commercial',
          priceRwf: 1_500_000,
          bedrooms: null,
          bathrooms: 2,
          areaSqm: '200.00',
          district: 'Rubavu',
          sector: 'Gisenyi',
          addressText: 'Avenue de la Cooperation, Gisenyi',
          location: { lng: 29.2562, lat: -1.7068 }, // ~97km from Kigali origin
          amenities: ['water', 'electricity', 'parking'],
          status: 'published',
          fingerprint: `ctrl-fp-3-${suffix}`,
          publishedAt: new Date('2026-12-14T10:00:00.000Z'),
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
  });

  it('filters by q (text search across title and addressText)', async () => {
    const app = await createTestApp();
    const res = await request(app)
      .get('/v1/listings')
      .query({ q: `Ambassador Villa ${suffix}` });

    expect(res.status).toBe(200);
    const body = res.body as SearchResponseBody;
    expect(body.items).toHaveLength(1);
    expect(body.items[0]?.sector).toBe('Kiyovu');
  });

  it('filters by listingType (rent | sale)', async () => {
    const app = await createTestApp();
    const res = await request(app).get('/v1/listings').query({ q: suffix, listingType: 'sale' });

    expect(res.status).toBe(200);
    const body = res.body as SearchResponseBody;
    expect(body.items).toHaveLength(1);
    expect(body.items[0]?.listingType).toBe('sale');
  });

  it('filters by propertyType (single value and comma-separated list)', async () => {
    const app = await createTestApp();
    const res = await request(app)
      .get('/v1/listings')
      .query({ q: suffix, propertyType: 'apartment,commercial' });

    expect(res.status).toBe(200);
    const body = res.body as SearchResponseBody;
    expect(body.items).toHaveLength(2);
    expect(
      body.items.every((item) => ['apartment', 'commercial'].includes(item.propertyType)),
    ).toBe(true);
  });

  it('filters by minPrice and maxPrice', async () => {
    const app = await createTestApp();
    const res = await request(app)
      .get('/v1/listings')
      .query({ q: suffix, minPrice: 1_000_000, maxPrice: 2_000_000 });

    expect(res.status).toBe(200);
    const body = res.body as SearchResponseBody;
    expect(body.items).toHaveLength(1);
    expect(body.items[0]?.priceRwf).toBe(1_500_000);
  });

  it('filters by minBedrooms', async () => {
    const app = await createTestApp();
    const res = await request(app).get('/v1/listings').query({ q: suffix, minBedrooms: 4 });

    expect(res.status).toBe(200);
    const body = res.body as SearchResponseBody;
    expect(body.items).toHaveLength(1);
    expect(body.items[0]?.bedrooms).toBe(5);
  });

  it('filters by minBathrooms', async () => {
    const app = await createTestApp();
    const res = await request(app).get('/v1/listings').query({ q: suffix, minBathrooms: 3 });

    expect(res.status).toBe(200);
    const body = res.body as SearchResponseBody;
    expect(body.items).toHaveLength(1);
    expect(body.items[0]?.bathrooms).toBe(4);
  });

  it('filters by minArea and maxArea', async () => {
    const app = await createTestApp();
    const res = await request(app)
      .get('/v1/listings')
      .query({ q: suffix, minArea: 150, maxArea: 250 });

    expect(res.status).toBe(200);
    const body = res.body as SearchResponseBody;
    expect(body.items).toHaveLength(1);
    expect(body.items[0]?.district).toBe('Rubavu');
  });

  it('filters by district', async () => {
    const app = await createTestApp();
    const res = await request(app).get('/v1/listings').query({ q: suffix, district: 'Rubavu' });

    expect(res.status).toBe(200);
    const body = res.body as SearchResponseBody;
    expect(body.items).toHaveLength(1);
    expect(body.items[0]?.district).toBe('Rubavu');
  });

  it('filters by sector', async () => {
    const app = await createTestApp();
    const res = await request(app).get('/v1/listings').query({ q: suffix, sector: 'Kimihurura' });

    expect(res.status).toBe(200);
    const body = res.body as SearchResponseBody;
    expect(body.items).toHaveLength(1);
    expect(body.items[0]?.sector).toBe('Kimihurura');
  });

  it('filters by amenities (comma-separated, listing must contain ALL requested amenities)', async () => {
    const app = await createTestApp();
    const res = await request(app)
      .get('/v1/listings')
      .query({ q: suffix, amenities: 'water,internet,security' });

    expect(res.status).toBe(200);
    const body = res.body as SearchResponseBody;
    expect(body.items).toHaveLength(1);
    expect(body.items[0]?.sector).toBe('Kimihurura');
  });

  it('sorts by price_asc and paginates with limit and cursor', async () => {
    const app = await createTestApp();

    const page1Res = await request(app)
      .get('/v1/listings')
      .query({ q: suffix, sort: 'price_asc', limit: 2 });

    expect(page1Res.status).toBe(200);
    const page1 = page1Res.body as SearchResponseBody;
    expect(page1.items).toHaveLength(2);
    expect(page1.items[0]?.priceRwf).toBe(750_000);
    expect(page1.items[1]?.priceRwf).toBe(1_500_000);
    expect(page1.nextCursor).not.toBeNull();

    const page2Res = await request(app)
      .get('/v1/listings')
      .query({ q: suffix, sort: 'price_asc', limit: 2, cursor: page1.nextCursor });

    expect(page2Res.status).toBe(200);
    const page2 = page2Res.body as SearchResponseBody;
    expect(page2.items).toHaveLength(1);
    expect(page2.items[0]?.priceRwf).toBe(250_000_000);
    expect(page2.nextCursor).toBeNull();
  });

  it('returns 400 VALIDATION_ERROR on invalid query bounds (minPrice > maxPrice, unknown district, q < 3 chars)', async () => {
    const app = await createTestApp();

    const badPrice = await request(app)
      .get('/v1/listings')
      .query({ minPrice: 2_000_000, maxPrice: 500_000 });
    expect(badPrice.status).toBe(400);
    expect(badPrice.body).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });

    const badDistrict = await request(app)
      .get('/v1/listings')
      .query({ district: 'InvalidDistrict' });
    expect(badDistrict.status).toBe(400);
    expect(badDistrict.body).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });

    const shortQuery = await request(app).get('/v1/listings').query({ q: 'ab' });
    expect(shortQuery.status).toBe(400);
    expect(shortQuery.body).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
  });

  it('GET /v1/listings/nearby filters by radiusKm + optional filters and sorts nearest first', async () => {
    const app = await createTestApp();

    const res = await request(app).get('/v1/listings/nearby').query({
      lat: origin.lat,
      lng: origin.lng,
      radiusKm: 5,
      listingType: 'rent',
      propertyType: 'apartment',
      minPrice: 500_000,
      maxPrice: 1_000_000,
      minBedrooms: 2,
    });

    expect(res.status).toBe(200);
    const body = res.body as SearchResponseBody;
    const matching = body.items.filter((item) => item.title.includes(suffix));
    expect(matching).toHaveLength(1);
    expect(matching[0]?.sector).toBe('Kimihurura');
    expect(typeof matching[0]?.distanceMeters).toBe('number');
    expect(matching[0]?.distanceMeters).toBeLessThan(300);
  });
});
