import { sql } from 'drizzle-orm';
import {
  bigint,
  check,
  customType,
  index,
  integer,
  numeric,
  pgEnum,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { tenants } from './agencies.js';
import { users } from './identity.js';

export const listingTypeEnum = pgEnum('listing_type', ['rent', 'sale']);

export const propertyTypeEnum = pgEnum('property_type', [
  'house',
  'apartment',
  'room',
  'land',
  'commercial',
]);

export const listingStatusEnum = pgEnum('listing_status', [
  'draft',
  'pending_review',
  'published',
  'rejected',
  'closed',
  'archived',
]);

export const mediaStatusEnum = pgEnum('media_status', [
  'uploaded',
  'processing',
  'ready',
  'failed',
]);

export const reviewDecisionEnum = pgEnum('review_decision', ['approved', 'rejected']);

export interface GeoPoint {
  lng: number;
  lat: number;
}

function parseEwkbPoint(hex: string): GeoPoint | null {
  if (!/^[0-9a-f]+$/i.test(hex) || hex.length < 42 || hex.length % 2 !== 0) {
    return null;
  }

  const buf = Buffer.from(hex, 'hex');
  const endian = buf.readUInt8(0);
  if (endian !== 0 && endian !== 1) {
    return null;
  }

  const le = endian === 1;
  const geomType = le ? buf.readUInt32LE(1) : buf.readUInt32BE(1);
  if ((geomType & 0x000000ff) !== 1) {
    return null;
  }

  const hasSrid = (geomType & 0x20000000) !== 0;
  const coordOffset = hasSrid ? 9 : 5;
  if (buf.length < coordOffset + 16) {
    return null;
  }

  const lng = le ? buf.readDoubleLE(coordOffset) : buf.readDoubleBE(coordOffset);
  const lat = le ? buf.readDoubleLE(coordOffset + 8) : buf.readDoubleBE(coordOffset + 8);
  if (!Number.isFinite(lng) || !Number.isFinite(lat)) {
    return null;
  }

  return { lng, lat };
}

/**
 * Custom PostGIS geography(Point, 4326) column type.
 * Stores WGS84 coordinates (longitude, latitude) for accurate meter-based ST_DWithin queries.
 */
const geographyPoint = customType<{ data: GeoPoint; driverData: string }>({
  dataType() {
    return 'geography(Point,4326)';
  },
  toDriver(value: GeoPoint): string {
    return `SRID=4326;POINT(${String(value.lng)} ${String(value.lat)})`;
  },
  fromDriver(value: string): GeoPoint {
    // PostGIS returns geography columns as EWKB hex strings; also support EWKT/WKT text.
    const ewkbPoint = parseEwkbPoint(value);
    if (ewkbPoint) {
      return ewkbPoint;
    }

    const match = /POINT\(\s*([+-]?\d+(?:\.\d+)?)\s+([+-]?\d+(?:\.\d+)?)\s*\)/i.exec(value);
    if (!match?.[1] || !match[2]) {
      throw new Error(`Invalid geography Point value from driver: ${value}`);
    }
    return {
      lng: Number(match[1]),
      lat: Number(match[2]),
    };
  },
});

export const listings = pgTable(
  'listings',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    title: text('title').notNull(),
    description: text('description').notNull(),
    listingType: listingTypeEnum('listing_type').notNull(),
    propertyType: propertyTypeEnum('property_type').notNull(),
    priceRwf: bigint('price_rwf', { mode: 'number' }).notNull(),
    bedrooms: smallint('bedrooms'),
    bathrooms: smallint('bathrooms'),
    areaSqm: numeric('area_sqm', { precision: 10, scale: 2 }),
    district: text('district').notNull(),
    sector: text('sector'),
    addressText: text('address_text').notNull(),
    location: geographyPoint('location').notNull(),
    amenities: text('amenities')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    status: listingStatusEnum('status').notNull().default('draft'),
    fingerprint: text('fingerprint').notNull(),
    publishedAt: timestamp('published_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
  },
  (table) => [
    // GiST spatial index for fast ST_DWithin nearby searches
    index('listings_location_gist_idx').using('gist', table.location),
    // Keyset pagination index for public feed: (status, published_at DESC, id)
    index('listings_status_published_id_idx').on(table.status, table.publishedAt.desc(), table.id),
    // Tenant dashboard filtering: (tenant_id, status)
    index('listings_tenant_status_idx').on(table.tenantId, table.status),
    // Browse/filter queries: (district, listing_type, price_rwf)
    index('listings_district_type_price_idx').on(table.district, table.listingType, table.priceRwf),
    // GIN index for array containment queries (@>) on amenities
    index('listings_amenities_gin_idx').using('gin', table.amenities),
    // Domain integrity constraints
    check('listings_price_rwf_positive', sql`${table.priceRwf} > 0`),
    check(
      'listings_bedrooms_range',
      sql`${table.bedrooms} IS NULL OR (${table.bedrooms} >= 0 AND ${table.bedrooms} <= 20)`,
    ),
  ],
);

export const listingMedia = pgTable(
  'listing_media',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    listingId: uuid('listing_id')
      .notNull()
      .references(() => listings.id, { onDelete: 'cascade' }),
    storageKey: text('storage_key').notNull(),
    thumbKey: text('thumb_key'),
    status: mediaStatusEnum('status').notNull().default('uploaded'),
    position: smallint('position').notNull().default(0),
    contentHash: text('content_hash').notNull(),
    width: integer('width'),
    height: integer('height'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('listing_media_listing_position_idx').on(table.listingId, table.position)],
);

export const listingReviews = pgTable(
  'listing_reviews',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    listingId: uuid('listing_id')
      .notNull()
      .references(() => listings.id, { onDelete: 'cascade' }),
    reviewerId: uuid('reviewer_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    decision: reviewDecisionEnum('decision').notNull(),
    reason: text('reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('listing_reviews_listing_created_at_idx').on(table.listingId, table.createdAt),
    check(
      'listing_reviews_reason_required_on_reject',
      sql`${table.decision} <> 'rejected' OR (${table.reason} IS NOT NULL AND length(trim(${table.reason})) > 0)`,
    ),
  ],
);

export const savedListings = pgTable(
  'saved_listings',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    listingId: uuid('listing_id')
      .notNull()
      .references(() => listings.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ name: 'saved_listings_pk', columns: [table.userId, table.listingId] }),
    index('saved_listings_user_created_at_idx').on(table.userId, table.createdAt),
  ],
);

export type SavedListing = typeof savedListings.$inferSelect;
export type NewSavedListing = typeof savedListings.$inferInsert;
export type ListingReview = typeof listingReviews.$inferSelect;
export type NewListingReview = typeof listingReviews.$inferInsert;
export type Listing = typeof listings.$inferSelect;
export type NewListing = typeof listings.$inferInsert;
export type ListingMedia = typeof listingMedia.$inferSelect;
export type NewListingMedia = typeof listingMedia.$inferInsert;
