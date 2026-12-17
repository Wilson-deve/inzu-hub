import { sql } from 'drizzle-orm';
import {
  bigint,
  check,
  index,
  pgEnum,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { users } from './identity.js';

export const tenantTypeEnum = pgEnum('tenant_type', ['agency', 'individual']);

export const tenantStatusEnum = pgEnum('tenant_status', ['active', 'suspended']);

export const tenantMemberRoleEnum = pgEnum('tenant_member_role', ['admin', 'agent']);

export const tenantMemberStatusEnum = pgEnum('tenant_member_status', ['active', 'deactivated']);

export const tenants = pgTable(
  'tenants',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    type: tenantTypeEnum('type').notNull(),
    name: text('name').notNull(),
    slug: text('slug').notNull().unique(),
    phone: text('phone'),
    email: text('email'),
    logoKey: text('logo_key'),
    status: tenantStatusEnum('status').notNull().default('active'),
    defaultDepositRwf: bigint('default_deposit_rwf', { mode: 'number' }).notNull().default(0),
    verifiedAt: timestamp('verified_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('tenants_status_idx').on(table.status),
    check('tenants_default_deposit_non_negative', sql`${table.defaultDepositRwf} >= 0`),
  ],
);

export const tenantMembers = pgTable(
  'tenant_members',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: tenantMemberRoleEnum('role').notNull(),
    status: tenantMemberStatusEnum('status').notNull().default('active'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    // Prevents duplicate membership rows for the same user in the same tenant
    unique('tenant_members_tenant_user_unique').on(table.tenantId, table.userId),
    // MVP rule: one active workspace per user across the entire platform
    uniqueIndex('tenant_members_one_active_workspace_per_user_idx')
      .on(table.userId)
      .where(sql`${table.status} = 'active'`),
    index('tenant_members_tenant_status_idx').on(table.tenantId, table.status),
  ],
);

export const tenantInvites = pgTable(
  'tenant_invites',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    email: text('email').notNull(),
    role: tenantMemberRoleEnum('role').notNull(),
    tokenHash: text('token_hash').notNull().unique(),
    invitedBy: uuid('invited_by')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    acceptedAt: timestamp('accepted_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('tenant_invites_tenant_email_idx').on(table.tenantId, table.email)],
);

export type Tenant = typeof tenants.$inferSelect;
export type NewTenant = typeof tenants.$inferInsert;
export type TenantMember = typeof tenantMembers.$inferSelect;
export type NewTenantMember = typeof tenantMembers.$inferInsert;
export type TenantInvite = typeof tenantInvites.$inferSelect;
export type NewTenantInvite = typeof tenantInvites.$inferInsert;
