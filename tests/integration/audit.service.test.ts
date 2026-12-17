import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../src/db/index.js';
import { tenants } from '../../src/db/schema/agencies.js';
import { auditLog } from '../../src/db/schema/audit.js';
import { users } from '../../src/db/schema/identity.js';
import { auditService } from '../../src/modules/identity/index.js';
import { runWithContext } from '../../src/shared/context/request-context.js';

describe('AuditService (IDN-06 integration)', () => {
  const suffix = randomUUID().slice(0, 8);
  let actorId = '';
  let tenantId = '';
  const createdAuditIds: string[] = [];

  beforeAll(async () => {
    const [user] = await db
      .insert(users)
      .values({
        email: `audit-actor-${suffix}@inzuhub.rw`,
        passwordHash: 'hashed_secret',
        fullName: 'Audit Actor',
      })
      .returning({ id: users.id });
    if (!user) throw new Error('Failed to seed actor user');
    actorId = user.id;

    const [tenant] = await db
      .insert(tenants)
      .values({
        type: 'agency',
        name: `Audit Agency ${suffix}`,
        slug: `audit-agency-${suffix}`,
        defaultDepositRwf: 10_000,
      })
      .returning({ id: tenants.id });
    if (!tenant) throw new Error('Failed to seed tenant');
    tenantId = tenant.id;
  });

  afterAll(async () => {
    for (const id of createdAuditIds) {
      await db.delete(auditLog).where(eq(auditLog.id, id));
    }
    if (tenantId) await db.delete(tenants).where(eq(tenants.id, tenantId));
    if (actorId) await db.delete(users).where(eq(users.id, actorId));
  });

  it('captures actorId, tenantId, requestId, and ip automatically from AsyncLocalStorage context', async () => {
    const listingId = randomUUID();
    const requestId = `req-audit-${suffix}`;

    const entry = await runWithContext(
      {
        requestId,
        userId: actorId,
        tenantId,
        tenantRole: 'admin',
        ip: '197.243.18.42',
      },
      () =>
        auditService.record({
          action: 'listing.approved',
          entityType: 'listing',
          entityId: listingId,
          metadata: { previousStatus: 'pending_review', nextStatus: 'published' },
        }),
    );

    createdAuditIds.push(entry.id);

    expect(entry.actorId).toBe(actorId);
    expect(entry.tenantId).toBe(tenantId);
    expect(entry.requestId).toBe(requestId);
    expect(entry.ip).toBe('197.243.18.42');
    expect(entry.action).toBe('listing.approved');
    expect(entry.entityType).toBe('listing');
    expect(entry.entityId).toBe(listingId);
    expect(entry.metadata).toEqual({
      previousStatus: 'pending_review',
      nextStatus: 'published',
    });
  });

  it('records system-level events with null actorId/tenantId when called outside a user context', async () => {
    const bookingId = randomUUID();

    const entry = await auditService.record({
      action: 'booking.cancelled',
      entityType: 'viewing_booking',
      entityId: bookingId,
      metadata: { reason: 'hold_expired' },
    });

    createdAuditIds.push(entry.id);

    expect(entry.actorId).toBeNull();
    expect(entry.tenantId).toBeNull();
    expect(entry.requestId).toBe('system');
    expect(entry.ip).toBeNull();
  });
});
