import { sql } from 'drizzle-orm';
import { db } from '../index.js';
import { tenants, type NewTenant } from '../schema/agencies.js';
import { users, type NewUser } from '../schema/identity.js';
import { listings, type NewListing } from '../schema/listings.js';
import type { PropertyType } from '../../modules/listings/index.js';
import { AMENITIES, type Amenity } from '../../shared/constants/rwanda.js';

const SEED_TENANTS: NewTenant[] = [
  {
    id: '11111111-1111-4111-8111-111111111101',
    type: 'agency',
    name: 'Kigali Prime Estates',
    slug: 'kigali-prime-estates',
    phone: '+250788900001',
    email: 'info@kigaliprime.rw',
    status: 'active',
  },
  {
    id: '11111111-1111-4111-8111-111111111102',
    type: 'agency',
    name: 'Nyandungu & Gasabo Properties',
    slug: 'nyandungu-gasabo-properties',
    phone: '+250788900002',
    email: 'info@gasaboproperties.rw',
    status: 'active',
  },
] as const;

const SEED_USERS: NewUser[] = [
  {
    id: '22222222-2222-4222-8222-222222222201',
    email: 'admin@inzuhub.rw',
    phone: '+250788100001',
    passwordHash: '$2b$10$seedplaceholderhash000000000000000000000000000000001',
    fullName: 'Platform Admin',
    systemRole: 'platform_admin',
    status: 'active',
  },
  {
    id: '22222222-2222-4222-8222-222222222202',
    email: 'jean.mugisha@kigaliprime.rw',
    phone: '+250788100002',
    passwordHash: '$2b$10$seedplaceholderhash000000000000000000000000000000002',
    fullName: 'Jean Mugisha',
    systemRole: 'user',
    status: 'active',
  },
  {
    id: '22222222-2222-4222-8222-222222222203',
    email: 'claire.uwimana@kigaliprime.rw',
    phone: '+250788100003',
    passwordHash: '$2b$10$seedplaceholderhash000000000000000000000000000000003',
    fullName: 'Claire Uwimana',
    systemRole: 'user',
    status: 'active',
  },
  {
    id: '22222222-2222-4222-8222-222222222204',
    email: 'eric.habimana@gasaboproperties.rw',
    phone: '+250788100004',
    passwordHash: '$2b$10$seedplaceholderhash000000000000000000000000000000004',
    fullName: 'Eric Habimana',
    systemRole: 'user',
    status: 'active',
  },
  {
    id: '22222222-2222-4222-8222-222222222205',
    email: 'aline.mutoni@renter.rw',
    phone: '+250788100005',
    passwordHash: '$2b$10$seedplaceholderhash000000000000000000000000000000005',
    fullName: 'Aline Mutoni',
    systemRole: 'user',
    status: 'active',
  },
];

interface KigaliNeighborhood {
  district: 'Gasabo' | 'Kicukiro' | 'Nyarugenge';
  sector: string;
  streetPrefix: string;
  lat: number;
  lng: number;
}

// All coordinates strictly inside Kigali bounds: lat -2.05 to -1.88, lng 30.03 to 30.15
const KIGALI_NEIGHBORHOODS: readonly KigaliNeighborhood[] = [
  {
    district: 'Gasabo',
    sector: 'Kimihurura',
    streetPrefix: 'KG 622 St',
    lat: -1.9546,
    lng: 30.0897,
  },
  { district: 'Gasabo', sector: 'Kacyiru', streetPrefix: 'KG 548 St', lat: -1.9438, lng: 30.0825 },
  { district: 'Gasabo', sector: 'Remera', streetPrefix: 'KG 17 Ave', lat: -1.9557, lng: 30.1127 },
  {
    district: 'Gasabo',
    sector: 'Nyarutarama',
    streetPrefix: 'KG 9 Ave',
    lat: -1.9385,
    lng: 30.1045,
  },
  { district: 'Gasabo', sector: 'Gisozi', streetPrefix: 'KG 14 Ave', lat: -1.9235, lng: 30.068 },
  {
    district: 'Gasabo',
    sector: 'Kimironko',
    streetPrefix: 'KG 11 Ave',
    lat: -1.9472,
    lng: 30.1285,
  },
  {
    district: 'Kicukiro',
    sector: 'Kagarama',
    streetPrefix: 'KK 31 Ave',
    lat: -1.9885,
    lng: 30.098,
  },
  { district: 'Kicukiro', sector: 'Niboye', streetPrefix: 'KK 15 Rd', lat: -1.9765, lng: 30.106 },
  { district: 'Kicukiro', sector: 'Kanombe', streetPrefix: 'KK 3 Ave', lat: -1.972, lng: 30.139 },
  {
    district: 'Nyarugenge',
    sector: 'Kiyovu',
    streetPrefix: 'KN 14 Ave',
    lat: -1.9536,
    lng: 30.0606,
  },
];

const PROPERTY_TYPES: readonly PropertyType[] = [
  'apartment',
  'house',
  'room',
  'commercial',
  'land',
];

function pickDeterministicAmenities(index: number): Amenity[] {
  // Guarantees 3 to 5 distinct amenities per listing
  const count = 3 + (index % 3); // 3, 4, or 5
  const picked: Amenity[] = [];
  for (let offset = 0; offset < count; offset += 1) {
    const amenity = AMENITIES[(index * 2 + offset) % AMENITIES.length];
    if (amenity && !picked.includes(amenity)) {
      picked.push(amenity);
    }
  }
  return picked;
}

function buildKigaliListings(): NewListing[] {
  const items: NewListing[] = [];
  const baseTimestamp = Date.parse('2026-12-01T08:00:00.000Z');

  for (let i = 0; i < 50; i += 1) {
    // Exact 60% rent (30 listings: i = 0..29) and 40% sale (20 listings: i = 30..49)
    const isRent = i < 30;
    const listingType = isRent ? 'rent' : 'sale';

    const neighborhood = KIGALI_NEIGHBORHOODS[i % KIGALI_NEIGHBORHOODS.length];
    if (!neighborhood) {
      throw new Error('Missing Kigali neighborhood fixture');
    }

    const tenant = SEED_TENANTS[i % SEED_TENANTS.length];
    const agent = SEED_USERS[1 + (i % 3)]; // Agents Jean, Claire, or Eric
    if (!tenant?.id || !agent?.id) {
      throw new Error('Missing tenant or agent seed fixture');
    }

    const propertyType = PROPERTY_TYPES[i % PROPERTY_TYPES.length] ?? 'apartment';

    // Small deterministic jitter clamped inside lat [-2.05, -1.88], lng [30.03, 30.15]
    const latOffset = ((i % 7) - 3) * 0.0025;
    const lngOffset = ((i % 5) - 2) * 0.0025;
    const lat = Number(Math.min(-1.88, Math.max(-2.05, neighborhood.lat + latOffset)).toFixed(6));
    const lng = Number(Math.min(30.15, Math.max(30.03, neighborhood.lng + lngOffset)).toFixed(6));

    // Rent prices: 50,000 to 800,000 RWF (stepped across the 30 rent listings)
    // Sale prices: 25,000,000 to 215,000,000 RWF
    const priceRwf = isRent
      ? 50_000 + Math.round((i / 29) * 750_000)
      : 25_000_000 + (i - 30) * 10_000_000;

    const hasRooms = propertyType !== 'land' && propertyType !== 'commercial';
    const bedrooms = hasRooms ? 1 + (i % 5) : null;
    const bathrooms = propertyType === 'land' ? null : 1 + (i % 4);
    const areaSqm = (45 + (i % 15) * 25).toFixed(2);
    const amenities = pickDeterministicAmenities(i);
    const publishedAt = new Date(baseTimestamp + i * 3_600_000);
    const addressText = `${neighborhood.streetPrefix}, Plot ${String(10 + i)}, ${neighborhood.sector}, ${neighborhood.district}`;

    items.push({
      tenantId: tenant.id,
      createdBy: agent.id,
      title: `${neighborhood.sector} ${propertyType.charAt(0).toUpperCase()}${propertyType.slice(1)} for ${isRent ? 'Rent' : 'Sale'} #${String(i + 1)}`,
      description: `Well-maintained ${propertyType} located in ${neighborhood.sector}, ${neighborhood.district} with reliable utilities and easy road access.`,
      listingType,
      propertyType,
      priceRwf,
      bedrooms,
      bathrooms,
      areaSqm,
      district: neighborhood.district,
      sector: neighborhood.sector,
      addressText,
      location: { lng, lat },
      amenities,
      status: 'published',
      fingerprint: `kigali-seed-${neighborhood.district.toLowerCase()}-${String(i + 1).padStart(2, '0')}`,
      publishedAt,
      createdAt: publishedAt,
      updatedAt: publishedAt,
    });
  }

  return items;
}

export interface SeedSummary {
  tenants: number;
  users: number;
  listings: number;
}

export async function seedKigaliListings(): Promise<SeedSummary> {
  // Idempotent reset: truncate dependent tables cleanly before re-seeding
  await db.execute(
    sql`TRUNCATE TABLE "viewing_bookings", "viewing_slots", "listing_media", "listings", "tenant_invites", "tenant_members", "tenants", "users" RESTART IDENTITY CASCADE`,
  );

  const insertedTenants = await db
    .insert(tenants)
    .values(SEED_TENANTS)
    .returning({ id: tenants.id });
  const insertedUsers = await db.insert(users).values(SEED_USERS).returning({ id: users.id });
  const kigaliRows = buildKigaliListings();
  const insertedListings = await db
    .insert(listings)
    .values(kigaliRows)
    .returning({ id: listings.id });

  return {
    tenants: insertedTenants.length,
    users: insertedUsers.length,
    listings: insertedListings.length,
  };
}
