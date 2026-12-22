import { randomUUID } from 'node:crypto';
import { eq, inArray, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../src/db/index.js';
import { tenants } from '../../src/db/schema/agencies.js';
import { users } from '../../src/db/schema/identity.js';
import { listings } from '../../src/db/schema/listings.js';
import {
  DuplicateCheckService,
  normalizeAddress,
} from '../../src/modules/listings/services/duplicate-check.service.js';

describe('DuplicateCheckService (LST-09 — 5 duplicate pairs & 5 distinct pairs)', () => {
  const service = new DuplicateCheckService();
  const suffix = randomUUID().slice(0, 8);

  let tenantAId = '';
  let tenantBId = '';
  let userId = '';
  const createdListingIds: string[] = [];

  beforeAll(async () => {
    await db.execute(sql`CREATE EXTENSION IF NOT EXISTS pg_trgm`);

    const [tA, tB] = await db
      .insert(tenants)
      .values([
        {
          type: 'agency',
          name: `Dup Agency A ${suffix}`,
          slug: `dup-agency-a-${suffix}`,
          defaultDepositRwf: 10_000,
        },
        {
          type: 'agency',
          name: `Dup Agency B ${suffix}`,
          slug: `dup-agency-b-${suffix}`,
          defaultDepositRwf: 10_000,
        },
      ])
      .returning({ id: tenants.id });
    if (!tA || !tB) throw new Error('Failed to seed tenants');
    tenantAId = tA.id;
    tenantBId = tB.id;

    const [user] = await db
      .insert(users)
      .values({
        email: `dup-agent-${suffix}@inzuhub.rw`,
        passwordHash: 'hash',
        fullName: 'Dup Tester',
      })
      .returning({ id: users.id });
    if (!user) throw new Error('Failed to seed user');
    userId = user.id;
  });

  afterAll(async () => {
    if (createdListingIds.length > 0) {
      await db.delete(listings).where(inArray(listings.id, createdListingIds));
    }
    if (tenantAId) await db.delete(tenants).where(eq(tenants.id, tenantAId));
    if (tenantBId) await db.delete(tenants).where(eq(tenants.id, tenantBId));
    if (userId) await db.delete(users).where(eq(users.id, userId));
  });

  async function seedListing(params: {
    tenantId?: string;
    title: string;
    listingType?: 'rent' | 'sale';
    priceRwf: number;
    addressText: string;
    lat: number;
    lng: number;
    status?: 'draft' | 'pending_review' | 'published';
  }) {
    const [row] = await db
      .insert(listings)
      .values({
        tenantId: params.tenantId ?? tenantAId,
        createdBy: userId,
        title: params.title,
        description: 'Test property description with at least twenty characters.',
        listingType: params.listingType ?? 'rent',
        propertyType: 'apartment',
        priceRwf: params.priceRwf,
        district: 'Gasabo',
        sector: 'Kimihurura',
        addressText: params.addressText,
        location: { lat: params.lat, lng: params.lng },
        amenities: ['water', 'electricity'],
        status: params.status ?? 'published',
        fingerprint: `fp-${randomUUID()}`,
      })
      .returning();
    if (!row) throw new Error('Failed to seed listing');
    createdListingIds.push(row.id);
    return row;
  }

  it('normalizes addresses by lowercasing, stripping punctuation, collapsing spaces, and removing kigali/rwanda', () => {
    expect(normalizeAddress('  KG 622 St., Kimihurura, Kigali - Rwanda! ')).toBe(
      'kg 622 st kimihurura',
    );
  });

  it('detects all 5 duplicate listing pairs accurately', async () => {
    // Pair 1: Exact same location, price, and address with punctuation/Kigali/Rwanda noise
    const base1 = await seedListing({
      title: `Luxury 3BR Apartment ${suffix}`,
      priceRwf: 800_000,
      addressText: `KG 622 St, Kimihurura, Kigali, Rwanda (${suffix})`,
      lat: -1.9546,
      lng: 30.0897,
    });
    const dup1 = await seedListing({
      status: 'draft',
      title: `Completely Different Title ${suffix}`,
      priceRwf: 800_000,
      addressText: `kg 622 st. kimihurura (${suffix})`,
      lat: -1.9546,
      lng: 30.0897,
    });
    expect(await service.findPossibleDuplicate(dup1)).toEqual({ id: base1.id });

    // Pair 2: Cross-tenant duplicate within 30m and +8% price difference
    const base2 = await seedListing({
      tenantId: tenantAId,
      title: `Lakeview Villa Gisenyi ${suffix}`,
      priceRwf: 1_000_000,
      addressText: `Avenue de la Cooperation ${suffix}`,
      lat: -1.7068,
      lng: 29.2562,
    });
    const dup2 = await seedListing({
      tenantId: tenantBId,
      status: 'draft',
      title: `Spacious Residence Near Beach ${suffix}`,
      priceRwf: 1_080_000, // +8% (within 10%)
      addressText: `avenue de la cooperation, rwanda ${suffix}`,
      lat: -1.70695, // ~17m away (within 50m)
      lng: 29.2562,
    });
    expect(await service.findPossibleDuplicate(dup2)).toEqual({ id: base2.id });

    // Pair 3: Different street wording, but pg_trgm title similarity > 0.6 within 50m & -9% price
    const base3 = await seedListing({
      title: `Modern Executive 4BR House in Nyarutarama ${suffix}`,
      priceRwf: 1_500_000,
      addressText: `KG 9 Ave Plot 12 ${suffix}`,
      lat: -1.944,
      lng: 30.104,
    });
    const dup3 = await seedListing({
      status: 'draft',
      title: `Modern Executive 4BR House Nyarutarama ${suffix}`,
      priceRwf: 1_365_000, // -9% (within 10%)
      addressText: `Near Golf Course Road ${suffix}`,
      lat: -1.9441, // ~11m away
      lng: 30.1041,
    });
    expect(await service.findPossibleDuplicate(dup3)).toEqual({ id: base3.id });

    // Pair 4: Existing listing is in `pending_review` (also flagged as duplicate)
    const base4 = await seedListing({
      status: 'pending_review',
      title: `Cozy Studio Kacyiru ${suffix}`,
      priceRwf: 300_000,
      addressText: `KG 548 St Kacyiru ${suffix}`,
      lat: -1.941,
      lng: 30.072,
    });
    const dup4 = await seedListing({
      status: 'draft',
      title: `Studio Unit ${suffix}`,
      priceRwf: 330_000, // +10% boundary
      addressText: `KG 548 St, Kacyiru, Kigali ${suffix}`,
      lat: -1.941,
      lng: 30.072,
    });
    expect(await service.findPossibleDuplicate(dup4)).toEqual({ id: base4.id });

    // Pair 5: Sale listing duplicate check
    const base5 = await seedListing({
      listingType: 'sale',
      title: `5BR Family Compound Kibagabaga ${suffix}`,
      priceRwf: 180_000_000,
      addressText: `KG 312 St Kibagabaga ${suffix}`,
      lat: -1.931,
      lng: 30.115,
    });
    const dup5 = await seedListing({
      listingType: 'sale',
      status: 'draft',
      title: `5BR Family Compound in Kibagabaga ${suffix}`,
      priceRwf: 175_000_000,
      addressText: `Plot 44 Kibagabaga ${suffix}`,
      lat: -1.9311,
      lng: 30.1151,
    });
    expect(await service.findPossibleDuplicate(dup5)).toEqual({ id: base5.id });
  });

  it('returns null for all 5 distinct listing pairs', async () => {
    const anchor = await seedListing({
      listingType: 'rent',
      title: `Anchor 3BR Apartment Remera ${suffix}`,
      priceRwf: 700_000,
      addressText: `KG 11 Ave Remera ${suffix}`,
      lat: -1.958,
      lng: 30.118,
    });

    // Distinct 1: Distance > 50m (~250m away) even with identical title, address, and price
    const farApart = await seedListing({
      status: 'draft',
      listingType: 'rent',
      title: anchor.title,
      priceRwf: 700_000,
      addressText: anchor.addressText,
      lat: -1.9603, // ~255m south
      lng: 30.118,
    });
    expect(await service.findPossibleDuplicate(farApart)).toBeNull();

    // Distinct 2: Price outside +-10% (+25% higher) even at exact same coordinates & address
    const priceDiff = await seedListing({
      status: 'draft',
      listingType: 'rent',
      title: anchor.title,
      priceRwf: 875_000, // +25%
      addressText: anchor.addressText,
      lat: anchor.location.lat,
      lng: anchor.location.lng,
    });
    expect(await service.findPossibleDuplicate(priceDiff)).toBeNull();

    // Distinct 3: Different listingType ('sale' vs 'rent') at exact same coordinates & price
    const typeDiff = await seedListing({
      status: 'draft',
      listingType: 'sale',
      title: anchor.title,
      priceRwf: 700_000,
      addressText: anchor.addressText,
      lat: anchor.location.lat,
      lng: anchor.location.lng,
    });
    expect(await service.findPossibleDuplicate(typeDiff)).toBeNull();

    // Distinct 4: Same building (within 50m & +-10% price), but different unit address AND different title
    const differentUnit = await seedListing({
      status: 'draft',
      listingType: 'rent',
      title: `Penthouse Top Floor Suite ${suffix}`,
      priceRwf: 720_000,
      addressText: `Unit 4B Block C Remera ${suffix}`,
      lat: anchor.location.lat,
      lng: anchor.location.lng,
    });
    expect(await service.findPossibleDuplicate(differentUnit)).toBeNull();

    // Distinct 5: Existing listing at exact same spot is still a 'draft' (not yet submitted/published)
    const draftOnlyBase = await seedListing({
      status: 'draft',
      listingType: 'rent',
      title: `Unpublished Draft Neighbor ${suffix}`,
      priceRwf: 450_000,
      addressText: `KK 200 St Kicukiro ${suffix}`,
      lat: -1.985,
      lng: 30.105,
    });
    const candidateNearDraft = await seedListing({
      status: 'draft',
      listingType: 'rent',
      title: draftOnlyBase.title,
      priceRwf: 450_000,
      addressText: draftOnlyBase.addressText,
      lat: draftOnlyBase.location.lat,
      lng: draftOnlyBase.location.lng,
    });
    expect(await service.findPossibleDuplicate(candidateNearDraft)).toBeNull();
  });
});
