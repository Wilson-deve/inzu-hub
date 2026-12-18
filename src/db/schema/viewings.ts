import { sql } from 'drizzle-orm';
import {
  bigint,
  check,
  index,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { tenants } from './agencies.js';
import { users } from './identity.js';
import { listings } from './listings.js';

export const viewingSlotStatusEnum = pgEnum('viewing_slot_status', [
  'open',
  'held',
  'booked',
  'closed',
  'cancelled',
]);

export const viewingBookingStatusEnum = pgEnum('viewing_booking_status', [
  'held',
  'confirmed',
  'completed',
  'cancelled',
  'expired',
  'no_show',
]);

export const viewingSlots = pgTable(
  'viewing_slots',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    listingId: uuid('listing_id')
      .notNull()
      .references(() => listings.id, { onDelete: 'cascade' }),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    agentId: uuid('agent_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    startsAt: timestamp('starts_at', { withTimezone: true }).notNull(),
    endsAt: timestamp('ends_at', { withTimezone: true }).notNull(),
    depositRwf: bigint('deposit_rwf', { mode: 'number' }).notNull().default(0),
    status: viewingSlotStatusEnum('status').notNull().default('open'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('viewing_slots_listing_starts_idx').on(table.listingId, table.startsAt),
    index('viewing_slots_agent_starts_idx').on(table.agentId, table.startsAt),
    index('viewing_slots_tenant_status_idx').on(table.tenantId, table.status),
    check('viewing_slots_ends_after_starts', sql`${table.endsAt} > ${table.startsAt}`),
    check('viewing_slots_deposit_non_negative', sql`${table.depositRwf} >= 0`),
  ],
);

export const viewingBookings = pgTable(
  'viewing_bookings',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    slotId: uuid('slot_id')
      .notNull()
      .references(() => viewingSlots.id, { onDelete: 'restrict' }),
    listingId: uuid('listing_id')
      .notNull()
      .references(() => listings.id, { onDelete: 'restrict' }),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    renterId: uuid('renter_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    status: viewingBookingStatusEnum('status').notNull().default('held'),
    holdExpiresAt: timestamp('hold_expires_at', { withTimezone: true }),
    cancelledBy: uuid('cancelled_by').references(() => users.id, { onDelete: 'set null' }),
    cancelReason: text('cancel_reason'),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    // Partial unique index: guarantees at most ONE active ('held' or 'confirmed') booking per slot
    uniqueIndex('viewing_bookings_one_active_per_slot_idx')
      .on(table.slotId)
      .where(sql`${table.status} IN ('held', 'confirmed')`),
    index('viewing_bookings_renter_status_idx').on(table.renterId, table.status),
    index('viewing_bookings_tenant_status_idx').on(table.tenantId, table.status),
    index('viewing_bookings_hold_expires_idx')
      .on(table.holdExpiresAt)
      .where(sql`${table.status} = 'held'`),
  ],
);

export const bookingStatusHistory = pgTable(
  'booking_status_history',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    bookingId: uuid('booking_id')
      .notNull()
      .references(() => viewingBookings.id, { onDelete: 'cascade' }),
    fromStatus: text('from_status'),
    toStatus: text('to_status').notNull(),
    actorId: uuid('actor_id').references(() => users.id, { onDelete: 'set null' }),
    reason: text('reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('booking_status_history_booking_created_at_idx').on(table.bookingId, table.createdAt),
  ],
);

export type BookingStatusHistoryEntry = typeof bookingStatusHistory.$inferSelect;
export type NewBookingStatusHistoryEntry = typeof bookingStatusHistory.$inferInsert;
export type ViewingSlot = typeof viewingSlots.$inferSelect;
export type NewViewingSlot = typeof viewingSlots.$inferInsert;
export type ViewingBooking = typeof viewingBookings.$inferSelect;
export type NewViewingBooking = typeof viewingBookings.$inferInsert;
