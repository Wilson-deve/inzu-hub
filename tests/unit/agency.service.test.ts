import { describe, expect, it, vi } from 'vitest';
import type { DbOrTx } from '../../src/db/index.js';
import type { Tenant } from '../../src/db/schema/agencies.js';
import type { AgencyRepository } from '../../src/modules/agencies/repositories/agency.repository.js';
import type { MemberRepository } from '../../src/modules/agencies/repositories/member.repository.js';
import {
  AgencyService,
  slugifyWorkspaceName,
  type TransactionRunner,
} from '../../src/modules/agencies/services/agency.service.js';
import { ERROR_CODES, ForbiddenError } from '../../src/shared/errors/index.js';

const baseTenant: Tenant = {
  id: '11111111-1111-4111-8111-111111111101',
  type: 'agency',
  name: 'Kigali Prime Estates',
  slug: 'kigali-prime-estates',
  phone: '+250788100001',
  email: 'info@kigaliprime.rw',
  logoKey: null,
  status: 'active',
  defaultDepositRwf: 10_000,
  verifiedAt: null,
  createdAt: new Date('2026-12-16T10:00:00.000Z'),
  updatedAt: new Date('2026-12-16T10:00:00.000Z'),
};

function setupService() {
  const agencyRepo = {
    insert: vi.fn(),
    findById: vi.fn(),
    findBySlug: vi.fn(),
    update: vi.fn(),
    setVerified: vi.fn(),
    insertMember: vi.fn(),
  } as unknown as AgencyRepository;

  const memberRepo = {
    insert: vi.fn(),
    findByUser: vi.fn(),
    listByTenant: vi.fn(),
    update: vi.fn(),
  } as unknown as MemberRepository;

  const fakeTx = {} as DbOrTx;

  // Create a properly typed transaction runner mock
  const txRunner = vi.fn().mockImplementation(<T>(fn: (tx: DbOrTx) => Promise<T>): Promise<T> => {
    return fn(fakeTx);
  }) as TransactionRunner;

  const service = new AgencyService(agencyRepo, memberRepo, txRunner);
  return { service, agencyRepo, memberRepo, txRunner, fakeTx };
}

describe('AgencyService (unit)', () => {
  it('slugifies names by lowercasing and replacing non-alphanumerics with single dashes', () => {
    expect(slugifyWorkspaceName('  Kigali Prime & Co. (Rwanda)!  ')).toBe('kigali-prime-co-rwanda');
  });

  it('rejects create with ALREADY_IN_WORKSPACE when user already has an active membership', async () => {
    const { service, memberRepo } = setupService();
    memberRepo.findByUser = vi.fn().mockResolvedValue({
      tenantId: baseTenant.id,
      role: 'agent',
      status: 'active',
    });

    await expect(
      service.create('user-1', { type: 'agency', name: 'New Agency' }),
    ).rejects.toMatchObject({
      code: ERROR_CODES.ALREADY_IN_WORKSPACE,
      httpStatus: 409,
    });
  });

  it('appends -2, -3 suffixes on slug collision and creates tenant + admin member in one transaction', async () => {
    const { service, agencyRepo, memberRepo, fakeTx } = setupService();
    memberRepo.findByUser = vi.fn().mockResolvedValue(null);

    // Base slug and -2 both exist; -3 is free
    agencyRepo.findBySlug = vi
      .fn()
      .mockResolvedValueOnce(baseTenant)
      .mockResolvedValueOnce({ ...baseTenant, slug: 'kigali-prime-estates-2' })
      .mockResolvedValueOnce(null);

    agencyRepo.insert = vi.fn().mockResolvedValue({
      ...baseTenant,
      slug: 'kigali-prime-estates-3',
    });
    memberRepo.insert = vi.fn().mockResolvedValue({
      id: 'mem-1',
      tenantId: baseTenant.id,
      userId: 'user-1',
      role: 'admin',
      status: 'active',
      createdAt: new Date(),
    });

    const created = await service.create('user-1', {
      type: 'agency',
      name: 'Kigali Prime Estates',
      defaultDepositRwf: 10_000,
    });

    expect(created.slug).toBe('kigali-prime-estates-3');
    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(agencyRepo.insert).toHaveBeenCalledWith(
      expect.objectContaining({ slug: 'kigali-prime-estates-3' }),
      fakeTx,
    );
    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(memberRepo.insert).toHaveBeenCalledWith(
      {
        tenantId: baseTenant.id,
        userId: 'user-1',
        role: 'admin',
        status: 'active',
      },
      fakeTx,
    );
  });

  it('rejects update with ForbiddenError when actor is an agent (not admin)', async () => {
    const { service, memberRepo } = setupService();
    memberRepo.findByUser = vi.fn().mockResolvedValue({
      tenantId: baseTenant.id,
      role: 'agent',
      status: 'active',
    });

    await expect(
      service.update(baseTenant.id, 'agent-user', { name: 'Hijacked Name' }),
    ).rejects.toThrow(ForbiddenError);
  });

  it('allows active admin to update workspace profile and defaultDepositRwf', async () => {
    const { service, agencyRepo, memberRepo } = setupService();
    memberRepo.findByUser = vi.fn().mockResolvedValue({
      tenantId: baseTenant.id,
      role: 'admin',
      status: 'active',
    });
    agencyRepo.update = vi.fn().mockResolvedValue({
      ...baseTenant,
      defaultDepositRwf: 20_000,
    });

    const updated = await service.update(baseTenant.id, 'admin-user', {
      defaultDepositRwf: 20_000,
    });
    expect(updated.defaultDepositRwf).toBe(20_000);
  });
});
