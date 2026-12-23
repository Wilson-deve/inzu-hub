import { sql } from 'drizzle-orm';
import { bigint, check, index, pgEnum, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { tenants } from './agencies.js';
import { deposits } from './payments.js';

export const ledgerAccountKindEnum = pgEnum('ledger_account_kind', [
  'asset',
  'liability',
  'revenue',
]);

export const ledgerTransactionTypeEnum = pgEnum('ledger_transaction_type', [
  'deposit_received',
  'refund',
  'forfeit',
  'fee',
]);

export const ledgerEntryDirectionEnum = pgEnum('ledger_entry_direction', ['debit', 'credit']);

export const ledgerAccounts = pgTable(
  'ledger_accounts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    code: text('code').notNull().unique(),
    kind: ledgerAccountKindEnum('kind').notNull(),
    tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'restrict' }),
    currency: text('currency').notNull().default('RWF'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('ledger_accounts_tenant_id_idx').on(table.tenantId)],
);

export const ledgerTransactions = pgTable(
  'ledger_transactions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    depositId: uuid('deposit_id').references(() => deposits.id, { onDelete: 'restrict' }),
    type: ledgerTransactionTypeEnum('type').notNull(),
    idempotencyKey: text('idempotency_key').notNull().unique(),
    description: text('description').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('ledger_transactions_deposit_id_idx').on(table.depositId)],
);

export const ledgerEntries = pgTable(
  'ledger_entries',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    transactionId: uuid('transaction_id')
      .notNull()
      .references(() => ledgerTransactions.id, { onDelete: 'restrict' }),
    accountId: uuid('account_id')
      .notNull()
      .references(() => ledgerAccounts.id, { onDelete: 'restrict' }),
    direction: ledgerEntryDirectionEnum('direction').notNull(),
    amountRwf: bigint('amount_rwf', { mode: 'number' }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('ledger_entries_transaction_id_idx').on(table.transactionId),
    index('ledger_entries_account_id_idx').on(table.accountId),
    check('ledger_entries_amount_positive', sql`${table.amountRwf} > 0`),
  ],
);

export type LedgerAccount = typeof ledgerAccounts.$inferSelect;
export type NewLedgerAccount = typeof ledgerAccounts.$inferInsert;
export type LedgerTransaction = typeof ledgerTransactions.$inferSelect;
export type NewLedgerTransaction = typeof ledgerTransactions.$inferInsert;
export type LedgerEntry = typeof ledgerEntries.$inferSelect;
export type NewLedgerEntry = typeof ledgerEntries.$inferInsert;
export type LedgerTransactionType = (typeof ledgerTransactionTypeEnum.enumValues)[number];
export type LedgerEntryDirection = (typeof ledgerEntryDirectionEnum.enumValues)[number];
