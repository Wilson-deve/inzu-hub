import {
  index,
  integer,
  pgEnum,
  pgTable,
  smallint,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { listings } from './listings.js';

export const mediaStatusEnum = pgEnum('media_status', [
  'uploaded',
  'processing',
  'ready',
  'failed',
]);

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
  (table) => [
    index('listing_media_listing_position_idx').on(table.listingId, table.position),
    index('listing_media_listing_content_hash_idx').on(table.listingId, table.contentHash),
  ],
);

export type ListingMedia = typeof listingMedia.$inferSelect;
export type NewListingMedia = typeof listingMedia.$inferInsert;
