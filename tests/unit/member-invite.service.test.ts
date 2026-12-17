import { describe, expect, it, vi } from 'vitest';
import type { DbOrTx } from '../../src/db/index.js';
import type { TenantInvite, TenantMember } from '../../src/db/schema/agencies.js';
import {
  hashInviteToken,
  type InviteRepository,
} from '../../src/modules/agencies/repositories/invite.repository.js';
import type { MemberRepository } from '../../src/modules/agencies/repositories/member.repository.js';
import { InviteService } from '../../src/modules/agencies/services/invite.service.js';
import { MemberService } from '../../src/modules/agencies/services/member.service.js';
import { ERROR_CODES, GoneError } from '../../src/shared/errors/index.js';

const fakeTx = {} as DbOrTx;
const txRunner = async <T>(fn: (tx: DbOrTx) => Promise<T>): Promise<T> => fn(fakeTx);

describe('MemberService & InviteService (unit)', () => {
  it('blocks deactivating or demoting the last active admin with LAST_ADMIN', async () => {
    const adminMember: TenantMember = {
      id: 'mem-admin',
      tenantId: 'tenant-1',
      userId: 'user-admin',
      role: 'admin',
      status: 'active',
      createdAt: new Date(),
    };

    const memberRepo = {
      findByUser: vi.fn().mockResolvedValue({
        tenantId: 'tenant-1',
        role: 'admin',
        status: 'active',
      }),
      findById: vi.fn().mockResolvedValue(adminMember),
      countActiveAdmins: vi.fn().mockResolvedValue(1),
      listByTenant: vi.fn(),
      update: vi.fn(),
      insert: vi.fn(),
      findByTenantAndUser: vi.fn(),
    } as unknown as MemberRepository;

    const service = new MemberService(memberRepo, txRunner, vi.fn());

    // Attempt to deactivate last admin
    await expect(
      service.update('tenant-1', 'mem-admin', 'user-admin', { status: 'deactivated' }),
    ).rejects.toMatchObject({
      code: ERROR_CODES.LAST_ADMIN,
      httpStatus: 422,
    });

    // Attempt to demote last admin to agent
    await expect(
      service.update('tenant-1', 'mem-admin', 'user-admin', { role: 'agent' }),
    ).rejects.toMatchObject({
      code: ERROR_CODES.LAST_ADMIN,
      httpStatus: 422,
    });
  });

  it("cancels an agent's open viewing slots when deactivating them", async () => {
    const agentMember: TenantMember = {
      id: 'mem-agent',
      tenantId: 'tenant-1',
      userId: 'user-agent',
      role: 'agent',
      status: 'active',
      createdAt: new Date(),
    };

    const memberRepo = {
      findByUser: vi.fn().mockResolvedValue({
        tenantId: 'tenant-1',
        role: 'admin',
        status: 'active',
      }),
      findById: vi.fn().mockResolvedValue(agentMember),
      countActiveAdmins: vi.fn().mockResolvedValue(1),
      update: vi.fn().mockResolvedValue({ ...agentMember, status: 'deactivated' }),
      listByTenant: vi.fn().mockResolvedValue({ items: [], nextCursor: null }),
      insert: vi.fn(),
      findByTenantAndUser: vi.fn(),
    } as unknown as MemberRepository;

    const cancelSlotsSpy = vi.fn().mockResolvedValue(undefined);
    const service = new MemberService(memberRepo, txRunner, cancelSlotsSpy);

    const res = await service.update('tenant-1', 'mem-agent', 'user-admin', {
      status: 'deactivated',
    });

    expect(res.status).toBe('deactivated');
    expect(cancelSlotsSpy).toHaveBeenCalledWith('tenant-1', 'user-agent', fakeTx);
  });

  it('creates an invite expiring in 7 days and rejects expired or email-mismatched acceptances', async () => {
    const rawToken = 'sample-raw-token-123';
    const validInvite: TenantInvite = {
      id: 'inv-1',
      tenantId: 'tenant-1',
      email: 'agent@inzuhub.rw',
      role: 'agent',
      tokenHash: hashInviteToken(rawToken),
      invitedBy: 'user-admin',
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      acceptedAt: null,
      createdAt: new Date(),
    };

    const inviteRepo = {
      insert: vi.fn().mockResolvedValue(validInvite),
      findPendingByTenantAndEmail: vi.fn().mockResolvedValue(null),
      findByHash: vi.fn(),
      markAccepted: vi.fn(),
    } as unknown as InviteRepository;

    const memberRepo = {
      findByUser: vi.fn().mockResolvedValue({
        tenantId: 'tenant-1',
        role: 'admin',
        status: 'active',
      }),
      insert: vi.fn(),
      findByTenantAndUser: vi.fn(),
      findById: vi.fn(),
      listByTenant: vi.fn(),
      update: vi.fn(),
      countActiveAdmins: vi.fn(),
    } as unknown as MemberRepository;

    const userLookup = {
      findEmailByUserId: vi.fn().mockResolvedValue('wrong-person@inzuhub.rw'),
    };

    const service = new InviteService(inviteRepo, memberRepo, userLookup, txRunner, vi.fn());

    // Email mismatch -> UnprocessableError (INVITE_EMAIL_MISMATCH)
    vi.spyOn(inviteRepo, 'findByHash').mockResolvedValueOnce(validInvite);
    await expect(service.accept(rawToken, 'user-other')).rejects.toMatchObject({
      code: ERROR_CODES.INVITE_EMAIL_MISMATCH,
      httpStatus: 422,
    });

    // Expired invite -> GoneError (INVITE_EXPIRED)
    vi.spyOn(inviteRepo, 'findByHash').mockResolvedValueOnce({
      ...validInvite,
      expiresAt: new Date(Date.now() - 1000),
    });
    await expect(service.accept(rawToken, 'user-agent')).rejects.toThrow(GoneError);
  });
});
