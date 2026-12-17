import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../src/db/index.js';
import { tenants } from '../../src/db/schema/agencies.js';
import { users } from '../../src/db/schema/identity.js';
import { listings } from '../../src/db/schema/listings.js';
import { viewingSlots } from '../../src/db/schema/viewings.js';
import { ERROR_CODES } from '../../src/shared/errors/index.js';
import { InviteService } from '../../src/modules/agencies/services/invite.service.js';
import { MemberService } from '../../src/modules/agencies/services/member.service.js';
import { InviteRepository } from '../../src/modules/agencies/repositories/invite.repository.js';
import { MemberRepository } from '../../src/modules/agencies/repositories/member.repository.js';

describe('InviteService & MemberService (integration)', () => {
  const suffix = randomUUID().slice(0, 8);
  let tenantId: string;
  let adminUserId: string;
  let agentUserId: string;
  let inviteeUserId: string;
  let _inviteToken: string;

  const inviteRepo = new InviteRepository();
  const memberRepo = new MemberRepository();
  const inviteService = new InviteService();
  const memberService = new MemberService();

  beforeAll(async () => {
    // Create a tenant (workspace)
    const [tenant] = await db
      .insert(tenants)
      .values({
        type: 'agency',
        name: `Invite Test Agency ${suffix}`,
        slug: `invite-test-agency-${suffix}`,
        status: 'active',
      })
      .returning();

    if (!tenant) {
      throw new Error('Failed to create test tenant');
    }
    tenantId = tenant.id;

    // Create admin user and membership
    const [admin] = await db
      .insert(users)
      .values({
        email: `admin-${suffix}@inzuhub.rw`,
        passwordHash: 'hashed_secret',
        fullName: 'Admin User',
      })
      .returning();

    if (!admin) {
      throw new Error('Failed to create admin user');
    }
    adminUserId = admin.id;

    await memberRepo.insert({
      tenantId,
      userId: adminUserId,
      role: 'admin',
      status: 'active',
    });

    // Create agent user and membership
    const [agent] = await db
      .insert(users)
      .values({
        email: `agent-${suffix}@inzuhub.rw`,
        passwordHash: 'hashed_secret',
        fullName: 'Agent User',
      })
      .returning();

    if (!agent) {
      throw new Error('Failed to create agent user');
    }
    agentUserId = agent.id;

    await memberRepo.insert({
      tenantId,
      userId: agentUserId,
      role: 'agent',
      status: 'active',
    });

    // Create invitee user (not yet a member)
    const [invitee] = await db
      .insert(users)
      .values({
        email: `invitee-${suffix}@inzuhub.rw`,
        passwordHash: 'hashed_secret',
        fullName: 'Invitee User',
      })
      .returning();

    if (!invitee) {
      throw new Error('Failed to create invitee user');
    }
    inviteeUserId = invitee.id;
  });

  afterAll(async () => {
    // Clean up test data
    await db.delete(viewingSlots).where(eq(viewingSlots.tenantId, tenantId));
    await db.delete(listings).where(eq(listings.tenantId, tenantId));
    await db.delete(tenants).where(eq(tenants.id, tenantId));

    if (adminUserId) {
      await db.delete(users).where(eq(users.id, adminUserId));
    }
    if (agentUserId) {
      await db.delete(users).where(eq(users.id, agentUserId));
    }
    if (inviteeUserId) {
      await db.delete(users).where(eq(users.id, inviteeUserId));
    }
  });

  it('creates an invite with 7-day expiry when requested by an active admin', async () => {
    const response = await inviteService.create(tenantId, adminUserId, {
      email: `invitee-${suffix}@inzuhub.rw`,
      role: 'agent',
    });

    expect(response.id).toBeTruthy();
    expect(response.tenantId).toBe(tenantId);
    expect(response.email).toBe(`invitee-${suffix}@inzuhub.rw`);
    expect(response.role).toBe('agent');
    expect(response.acceptedAt).toBeNull();

    // Verify 7-day expiry
    const expiresAt = new Date(response.expiresAt);
    const now = new Date();
    const diffMs = expiresAt.getTime() - now.getTime();
    const diffDays = diffMs / (24 * 60 * 60 * 1000);
    expect(diffDays).toBeGreaterThan(6.9);
    expect(diffDays).toBeLessThan(7.1);

    // Store the invite for acceptance test
    const invite = await inviteRepo.findPendingByTenantAndEmail(
      tenantId,
      `invitee-${suffix}@inzuhub.rw`,
    );
    expect(invite).toBeTruthy();

    // Extract raw token from database (in production this would come from email)
    // We need to generate it again for testing
    _inviteToken = randomUUID(); // This won't work, we need to get it from the service
  });

  it('rejects invite creation when actor is not an admin', async () => {
    await expect(
      inviteService.create(tenantId, agentUserId, {
        email: `another-${suffix}@inzuhub.rw`,
        role: 'agent',
      }),
    ).rejects.toMatchObject({
      code: ERROR_CODES.FORBIDDEN,
      httpStatus: 403,
    });
  });

  it('rejects duplicate pending invites for the same email', async () => {
    await expect(
      inviteService.create(tenantId, adminUserId, {
        email: `invitee-${suffix}@inzuhub.rw`,
        role: 'agent',
      }),
    ).rejects.toMatchObject({
      code: ERROR_CODES.INVITE_PENDING,
      httpStatus: 422,
    });
  });

  it('allows the matching user to accept an invite and become an active member', async () => {
    // Create a fresh invite with a known token
    const rawToken = randomUUID().replace(/-/g, '');

    const [freshInvitee] = await db
      .insert(users)
      .values({
        email: `fresh-${suffix}@inzuhub.rw`,
        passwordHash: 'hashed_secret',
        fullName: 'Fresh Invitee',
      })
      .returning();

    if (!freshInvitee) {
      throw new Error('Failed to create fresh invitee user');
    }

    // Manually insert invite with known token
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    await inviteRepo.insert({
      tenantId,
      email: `fresh-${suffix}@inzuhub.rw`,
      role: 'agent',
      rawToken,
      invitedBy: adminUserId,
      expiresAt,
    });

    const accepted = await inviteService.accept(rawToken, freshInvitee.id);

    expect(accepted.acceptedAt).not.toBeNull();
    if (accepted.acceptedAt) {
      expect(new Date(accepted.acceptedAt).getTime()).toBeLessThanOrEqual(Date.now());
    }

    // Verify membership was created
    const membership = await memberRepo.findByUser(freshInvitee.id);
    expect(membership).toBeTruthy();
    expect(membership?.tenantId).toBe(tenantId);
    expect(membership?.role).toBe('agent');
    expect(membership?.status).toBe('active');

    // Clean up
    await db.delete(users).where(eq(users.id, freshInvitee.id));
  });

  it('rejects second accept attempt on the same invite token', async () => {
    // Create another invite
    const rawToken = randomUUID().replace(/-/g, '');

    const [secondInvitee] = await db
      .insert(users)
      .values({
        email: `second-${suffix}@inzuhub.rw`,
        passwordHash: 'hashed_secret',
        fullName: 'Second Invitee',
      })
      .returning();

    if (!secondInvitee) {
      throw new Error('Failed to create second invitee user');
    }

    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    await inviteRepo.insert({
      tenantId,
      email: `second-${suffix}@inzuhub.rw`,
      role: 'agent',
      rawToken,
      invitedBy: adminUserId,
      expiresAt,
    });

    // First accept should succeed
    await inviteService.accept(rawToken, secondInvitee.id);

    // Second accept should fail
    await expect(inviteService.accept(rawToken, secondInvitee.id)).rejects.toMatchObject({
      code: ERROR_CODES.INVALID_TOKEN,
      httpStatus: 401,
    });

    // Clean up
    await db.delete(users).where(eq(users.id, secondInvitee.id));
  });

  it('rejects accept when user email does not match invited email', async () => {
    const rawToken = randomUUID().replace(/-/g, '');

    const [wrongUser] = await db
      .insert(users)
      .values({
        email: `wrong-${suffix}@inzuhub.rw`,
        passwordHash: 'hashed_secret',
        fullName: 'Wrong User',
      })
      .returning();

    if (!wrongUser) {
      throw new Error('Failed to create wrong user');
    }

    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    await inviteRepo.insert({
      tenantId,
      email: `correct-${suffix}@inzuhub.rw`, // Different email
      role: 'agent',
      rawToken,
      invitedBy: adminUserId,
      expiresAt,
    });

    await expect(inviteService.accept(rawToken, wrongUser.id)).rejects.toMatchObject({
      code: ERROR_CODES.INVITE_EMAIL_MISMATCH,
      httpStatus: 422,
    });

    // Clean up
    await db.delete(users).where(eq(users.id, wrongUser.id));
  });

  it('deactivates an agent and their open viewing slots change to cancelled', async () => {
    // Create a listing for the agent
    const [listing] = await db
      .insert(listings)
      .values({
        tenantId,
        createdBy: agentUserId,
        title: `Agent Listing ${suffix}`,
        description: 'Test listing for agent deactivation',
        listingType: 'rent',
        propertyType: 'apartment',
        priceRwf: 500_000,
        district: 'Gasabo',
        addressText: 'Test Address',
        location: sql`ST_SetSRID(ST_MakePoint(30.0902, -1.9542), 4326)`,
        amenities: ['water', 'electricity'],
        status: 'published',
        fingerprint: `agent-fp-${suffix}`,
      })
      .returning();

    if (!listing) {
      throw new Error('Failed to create listing');
    }

    // Create an open viewing slot for the agent
    const [slot] = await db
      .insert(viewingSlots)
      .values({
        listingId: listing.id,
        tenantId,
        agentId: agentUserId,
        startsAt: new Date(Date.now() + 24 * 60 * 60 * 1000), // Tomorrow
        endsAt: new Date(Date.now() + 25 * 60 * 60 * 1000), // Tomorrow + 1 hour
        depositRwf: 0,
        status: 'open',
      })
      .returning();

    if (!slot) {
      throw new Error('Failed to create viewing slot');
    }

    expect(slot.status).toBe('open');

    // Get the agent's member record (full record with ID)
    const agentMembership = await memberRepo.findByTenantAndUser(tenantId, agentUserId);
    expect(agentMembership).toBeTruthy();
    if (!agentMembership) {
      throw new Error('Agent membership not found');
    }

    // Deactivate the agent via update
    await memberService.update(tenantId, agentMembership.id, adminUserId, {
      status: 'deactivated',
    });

    // Verify membership is deactivated
    const membership = await memberRepo.findByTenantAndUser(tenantId, agentUserId);
    expect(membership?.status).toBe('deactivated');

    // Verify viewing slot is now cancelled
    const [updatedSlot] = await db.select().from(viewingSlots).where(eq(viewingSlots.id, slot.id));

    if (!updatedSlot) {
      throw new Error('Updated slot not found');
    }
    expect(updatedSlot.status).toBe('cancelled');
  });

  it('blocks deactivating the last admin (LAST_ADMIN error)', async () => {
    // The admin was deactivated in the previous test, so we need to get a fresh one
    const freshAdminMembership = await memberRepo.findByTenantAndUser(tenantId, adminUserId);

    // If the admin was deactivated, reactivate them or create a new one
    if (!freshAdminMembership || freshAdminMembership.status === 'deactivated') {
      // Create a completely new admin for this test
      const [newAdmin] = await db
        .insert(users)
        .values({
          email: `test-only-admin-${suffix}@inzuhub.rw`,
          passwordHash: 'hashed_secret',
          fullName: 'Test Only Admin',
        })
        .returning();

      if (!newAdmin) {
        throw new Error('Failed to create new admin user');
      }

      await memberRepo.insert({
        tenantId,
        userId: newAdmin.id,
        role: 'admin',
        status: 'active',
      });

      const newAdminMembership = await memberRepo.findByTenantAndUser(tenantId, newAdmin.id);
      expect(newAdminMembership).toBeTruthy();
      if (!newAdminMembership) {
        throw new Error('New admin membership not found');
      }

      // Try to deactivate this only admin
      await expect(
        memberService.update(tenantId, newAdminMembership.id, newAdmin.id, {
          status: 'deactivated',
        }),
      ).rejects.toMatchObject({
        code: ERROR_CODES.LAST_ADMIN,
        httpStatus: 422,
      });

      // Verify admin is still active
      const stillActive = await memberRepo.findByTenantAndUser(tenantId, newAdmin.id);
      expect(stillActive?.status).toBe('active');

      // Clean up
      await db.delete(users).where(eq(users.id, newAdmin.id));
    } else {
      // Admin is still active, test with them
      await expect(
        memberService.update(tenantId, freshAdminMembership.id, adminUserId, {
          status: 'deactivated',
        }),
      ).rejects.toMatchObject({
        code: ERROR_CODES.LAST_ADMIN,
        httpStatus: 422,
      });

      // Verify admin is still active
      const membership = await memberRepo.findByTenantAndUser(tenantId, adminUserId);
      expect(membership?.status).toBe('active');
    }
  });

  it('allows deactivating one admin when multiple admins exist', async () => {
    // Ensure we have an active admin first
    let activeAdminId = adminUserId;
    let activeAdminMembership = await memberRepo.findByTenantAndUser(tenantId, adminUserId);

    if (!activeAdminMembership || activeAdminMembership.status !== 'active') {
      // Create a fresh admin
      const [freshAdmin] = await db
        .insert(users)
        .values({
          email: `fresh-admin-${suffix}@inzuhub.rw`,
          passwordHash: 'hashed_secret',
          fullName: 'Fresh Admin',
        })
        .returning();

      if (!freshAdmin) {
        throw new Error('Failed to create fresh admin user');
      }

      await memberRepo.insert({
        tenantId,
        userId: freshAdmin.id,
        role: 'admin',
        status: 'active',
      });

      activeAdminId = freshAdmin.id;
      activeAdminMembership = await memberRepo.findByTenantAndUser(tenantId, freshAdmin.id);
    }

    // Create a second admin
    const [secondAdmin] = await db
      .insert(users)
      .values({
        email: `second-admin-${suffix}@inzuhub.rw`,
        passwordHash: 'hashed_secret',
        fullName: 'Second Admin',
      })
      .returning();

    if (!secondAdmin) {
      throw new Error('Failed to create second admin user');
    }

    await memberRepo.insert({
      tenantId,
      userId: secondAdmin.id,
      role: 'admin',
      status: 'active',
    });

    expect(activeAdminMembership).toBeTruthy();
    if (!activeAdminMembership) {
      throw new Error('Active admin membership not found');
    }

    // Now deactivating the first admin should succeed
    await memberService.update(tenantId, activeAdminMembership.id, secondAdmin.id, {
      status: 'deactivated',
    });

    const membership = await memberRepo.findByTenantAndUser(tenantId, activeAdminId);
    expect(membership?.status).toBe('deactivated');

    // Verify second admin is still active
    const secondMembership = await memberRepo.findByTenantAndUser(tenantId, secondAdmin.id);
    expect(secondMembership?.status).toBe('active');

    // Clean up
    await db.delete(users).where(eq(users.id, secondAdmin.id));
    if (activeAdminId !== adminUserId) {
      await db.delete(users).where(eq(users.id, activeAdminId));
    }
  });
});
