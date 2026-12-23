import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { users } from './identity.js';
import { viewingBookings } from './viewings.js';

export const depositStatusEnum = pgEnum('deposit_status', [
  'initiated',
  'pending',
  'succeeded',
  'failed',
  'refunded',
  'forfeited',
]);

export const paymentProviderEnum = pgEnum('payment_provider', ['momo']);

export const webhookStatusEnum = pgEnum('webhook_status', [
  'received',
  'processed',
  'failed',
  'dead',
]);

export const deposits = pgTable(
  'deposits',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    bookingId: uuid('booking_id')
      .notNull()
      .references(() => viewingBookings.id, { onDelete: 'restrict' }),
    payerId: uuid('payer_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    amountRwf: bigint('amount_rwf', { mode: 'number' }).notNull(),
    status: depositStatusEnum('status').notNull().default('initiated'),
    provider: paymentProviderEnum('provider').notNull().default('momo'),
    providerReference: uuid('provider_reference').notNull().unique(),
    idempotencyKey: text('idempotency_key').notNull(),
    phone: text('phone').notNull(),
    failureReason: text('failure_reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('deposits_payer_idempotency_key_idx').on(table.payerId, table.idempotencyKey),
    index('deposits_booking_id_idx').on(table.bookingId),
  ],
);

export const webhookEvents = pgTable(
  'webhook_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    provider: text('provider').notNull(),
    eventKey: text('event_key').notNull(),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
    signatureValid: boolean('signature_valid'),
    status: webhookStatusEnum('status').notNull().default('received'),
    attempts: integer('attempts').notNull().default(0),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
    processedAt: timestamp('processed_at', { withTimezone: true }),
  },
  (table) => [
    uniqueIndex('webhook_events_provider_event_key_idx').on(table.provider, table.eventKey),
    index('webhook_events_status_received_at_idx').on(table.status, table.receivedAt),
  ],
);

export type Deposit = typeof deposits.$inferSelect;
export type NewDeposit = typeof deposits.$inferInsert;
export type WebhookEvent = typeof webhookEvents.$inferSelect;
export type NewWebhookEvent = typeof webhookEvents.$inferInsert;
export type DepositStatus = (typeof depositStatusEnum.enumValues)[number];
export type PaymentProvider = (typeof paymentProviderEnum.enumValues)[number];
