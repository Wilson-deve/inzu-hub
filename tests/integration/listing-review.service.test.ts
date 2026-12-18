import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../src/db/index.js';
import { tenants } from '../../src/db/schema/agencies.js';
import { auditLog } from '../../src/db/schema/audit.js';
import { users } from '../../src/db/schema/identity.js';
import { listingReviews, listings } from '../../src/db/schema/listings.js';
import { ListingReviewService } from '../../src/modules/listings/services/listing-review.service.js';
import { runWithContext } from '../../src/shared/context/request-context.js';
import { ERROR_CODES, ValidationError } from '../../src/shared/errors/index.js';

describe('ListingReviewService (ADM-01 integration)', () => {
  const service = new ListingReviewService();
  const suffix = randomUUID().slice(0, 8);

  let tenantId = '';
  let agentId = '';
  let reviewerId = '';
  let pendingApproveListingId = '';
  let pendingRejectListingId = '';
  let draftListingId = '';

  beforeAll(async () => {
    const [tenant] = await db
      .insert(tenants)
      .values({
        type: 'agency',
        name: `Moderation Agency ${suffix}`,
        slug: `moderation-agency-${suffix}`,
        defaultDepositRwf: 10_000,
      })
      .returning({ id: tenants.id });
    if (!tenant) throw new Error('Failed to seed tenant');
    tenantId = tenant.id;

    const [agent, reviewer] = await db
      .insert(users)
      .values([
        {
          email: `mod-agent-${suffix}@inzuhub.rw`,
          passwordHash: 'hash',
          fullName: 'Moderation Agent',
        },
        {
          email: `mod-admin-${suffix}@inzuhub.rw`,
          passwordHash: 'hash',
          fullName: 'Platform Reviewer',
          systemRole: 'platform_admin',
        },
      ])
      .returning({ id: users.id });
    if (!agent || !reviewer) throw new Error('Failed to seed users');
    agentId = agent.id;
    reviewerId = reviewer.id;

    const inserted = await db
      .insert(listings)
      .values([
        {
          tenantId,
          createdBy: agentId,
          title: `Pending Approve Listing ${suffix}`,
          description: 'Spacious apartment in Kimihurura ready for review.',
          listingType: 'rent',
          propertyType: 'apartment',
          priceRwf: 650_000,
          district: 'Gasabo',
          sector: 'Kimihurura',
          addressText: 'KG 622 St, Kimihurura',
          location: { lat: -1.9546, lng: 30.0897 },
          amenities: ['water', 'electricity'],
          status: 'pending_review',
          fingerprint: `mod-fp-1-${suffix}`,
        },
        {
          tenantId,
          createdBy: agentId,
          title: `Pending Reject Listing ${suffix}`,
          description: 'Incomplete listing awaiting moderation decision.',
          listingType: 'sale',
          propertyType: 'house',
          priceRwf: 120_000_000,
          district: 'Rubavu',
          sector: 'Gisenyi',
          addressText: 'Avenue de la Cooperation, Gisenyi',
          location: { lat: -1.7068, lng: 29.2562 },
          amenities: ['water'],
          status: 'pending_review',
          fingerprint: `mod-fp-2-${suffix}`,
        },
        {
          tenantId,
          createdBy: agentId,
          title: `Draft Listing Not Submitted ${suffix}`,
          description: 'Draft listing that cannot be approved directly.',
          listingType: 'rent',
          propertyType: 'room',
          priceRwf: 150_000,
          district: 'Kicukiro',
          sector: 'Niboye',
          addressText: 'KK 15 Rd, Niboye',
          location: { lat: -1.9765, lng: 30.106 },
          amenities: ['water'],
          status: 'draft',
          fingerprint: `mod-fp-3-${suffix}`,
        },
      ])
      .returning({ id: listings.id });

    const [l1, l2, l3] = inserted;
    if (!l1 || !l2 || !l3) throw new Error('Failed to seed listings');
    pendingApproveListingId = l1.id;
    pendingRejectListingId = l2.id;
    draftListingId = l3.id;
  });

  afterAll(async () => {
    for (const id of [pendingApproveListingId, pendingRejectListingId, draftListingId]) {
      if (id) {
        await db.delete(auditLog).where(eq(auditLog.entityId, id));
        await db.delete(listingReviews).where(eq(listingReviews.listingId, id));
        await db.delete(listings).where(eq(listings.id, id));
      }
    }
    if (tenantId) await db.delete(tenants).where(eq(tenants.id, tenantId));
    if (agentId) await db.delete(users).where(eq(users.id, agentId));
    if (reviewerId) await db.delete(users).where(eq(users.id, reviewerId));
  });

  it('lists pending_review listings in queue() and approves a listing with review + audit records', async () => {
    const queuePage = await service.queue({ limit: 50 });
    const queuedIds = queuePage.items.map((item) => item.id);
    expect(queuedIds).toContain(pendingApproveListingId);
    expect(queuedIds).toContain(pendingRejectListingId);
    expect(queuedIds).not.toContain(draftListingId);

    const requestId = `req-approve-${suffix}`;
    const result = await runWithContext({ requestId, userId: reviewerId, ip: '197.243.10.1' }, () =>
      service.approve(pendingApproveListingId, 'Verified title and coordinates'),
    );

    expect(result.listing.status).toBe('published');
    expect(result.listing.publishedAt).not.toBeNull();
    expect(result.review.decision).toBe('approved');
    expect(result.review.reviewerId).toBe(reviewerId);

    // Verify audit_log row written in the same transaction
    const [auditRow] = await db
      .select()
      .from(auditLog)
      .where(eq(auditLog.entityId, pendingApproveListingId));
    expect(auditRow?.action).toBe('listing.approved');
    expect(auditRow?.actorId).toBe(reviewerId);
    expect(auditRow?.tenantId).toBe(tenantId);
    expect(auditRow?.requestId).toBe(requestId);

    // Approving an already-published listing throws 409 INVALID_TRANSITION
    await expect(
      runWithContext({ requestId: `req-dup-${suffix}`, userId: reviewerId }, () =>
        service.approve(pendingApproveListingId),
      ),
    ).rejects.toMatchObject({
      code: ERROR_CODES.INVALID_TRANSITION,
      httpStatus: 409,
    });
  });

  it('requires a 10-500 character reason on reject() and writes listing_reviews + audit_log', async () => {
    // Reason shorter than 10 chars -> ValidationError (400)
    await expect(
      runWithContext({ requestId: `req-short-${suffix}`, userId: reviewerId }, () =>
        service.reject(pendingRejectListingId, 'Too short'),
      ),
    ).rejects.toThrow(ValidationError);

    // Valid rejection reason -> updates listing status to 'rejected' + writes review & audit log
    const requestId = `req-reject-${suffix}`;
    const result = await runWithContext({ requestId, userId: reviewerId }, () =>
      service.reject(
        pendingRejectListingId,
        'Uploaded photos are blurry and map pin does not match Gisenyi sector.',
      ),
    );

    expect(result.listing.status).toBe('rejected');
    expect(result.review.decision).toBe('rejected');
    expect(result.review.reason).toContain('Uploaded photos are blurry');

    const [auditRow] = await db
      .select()
      .from(auditLog)
      .where(eq(auditLog.entityId, pendingRejectListingId));
    expect(auditRow?.action).toBe('listing.rejected');
    expect(auditRow?.requestId).toBe(requestId);
  });
});
