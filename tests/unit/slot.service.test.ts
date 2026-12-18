import { describe, expect, it, vi } from 'vitest';
import type { ViewingSlot } from '../../src/db/schema/viewings.js';
import type { SlotRepository } from '../../src/modules/viewings/repositories/slot.repository.js';
import {
  SlotService,
  type SlotServiceDeps,
} from '../../src/modules/viewings/services/slot.service.js';
import { runWithContext } from '../../src/shared/context/request-context.js';
import {
  ConflictError,
  NotFoundError,
  UnprocessableError,
  ValidationError,
} from '../../src/shared/errors/index.js';

const TENANT_A = '11111111-1111-4111-8111-111111111101';
const TENANT_B = '11111111-1111-4111-8111-111111111102';
const AGENT_1 = '22222222-2222-4222-8222-222222222201';
const LISTING_1 = '33333333-3333-4333-8333-333333333301';
const FIXED_NOW = new Date('2026-12-20T08:00:00.000Z');

function setup(overrides: Partial<SlotServiceDeps> = {}) {
  const repo = {
    insert: vi.fn(),
    listOpenByListing: vi.fn().mockResolvedValue([]),
    cancelIfNoActiveBooking: vi.fn(),
    cancelOpenByAgent: vi.fn(),
    cancelOpenByListing: vi.fn(),
  } as unknown as SlotRepository;

  const deps: SlotServiceDeps = {
    findListingById: vi.fn().mockResolvedValue({
      id: LISTING_1,
      tenantId: TENANT_A,
      createdBy: AGENT_1, // Make AGENT_1 the listing owner
      status: 'published',
    }),
    findSlotById: vi.fn().mockResolvedValue(null),
    findTenantDefaultDeposit: vi.fn().mockResolvedValue(12_500),
    isActiveTenantMember: vi.fn().mockResolvedValue(true),
    ...overrides,
  };

  const service = new SlotService(repo, deps, () => FIXED_NOW);
  return { service, repo, deps };
}

describe('SlotService (VWG-01 unit)', () => {
  it('rejects callers who belong to a different tenant with NotFoundError', async () => {
    const { service } = setup();

    await expect(
      runWithContext(
        { requestId: 'req-1', userId: AGENT_1, tenantId: TENANT_B, tenantRole: 'agent' },
        () =>
          service.create(LISTING_1, {
            startsAt: '2026-12-20T11:00:00.000Z',
            endsAt: '2026-12-20T11:30:00.000Z',
          }),
      ),
    ).rejects.toThrow(NotFoundError);
  });

  it('rejects unpublished listings with ConflictError', async () => {
    const { service } = setup({
      findListingById: vi.fn().mockResolvedValue({
        id: LISTING_1,
        tenantId: TENANT_A,
        createdBy: AGENT_1,
        status: 'draft',
      }),
    });

    await expect(
      runWithContext(
        { requestId: 'req-2', userId: AGENT_1, tenantId: TENANT_A, tenantRole: 'agent' },
        () =>
          service.create(LISTING_1, {
            startsAt: '2026-12-20T11:00:00.000Z',
            endsAt: '2026-12-20T11:30:00.000Z',
          }),
      ),
    ).rejects.toThrow(ConflictError);
  });

  it('rejects startsAt less than 2 hours ahead and duration outside 15-120 minutes', async () => {
    const { service } = setup();

    // Only 1 hour 59 minutes ahead -> UnprocessableError
    await expect(
      runWithContext(
        { requestId: 'req-3', userId: AGENT_1, tenantId: TENANT_A, tenantRole: 'agent' },
        () =>
          service.create(LISTING_1, {
            startsAt: '2026-12-20T09:59:00.000Z',
            endsAt: '2026-12-20T10:30:00.000Z',
          }),
      ),
    ).rejects.toThrow(UnprocessableError);

    // Duration 10 minutes (< 15m) -> ValidationError
    await expect(
      runWithContext(
        { requestId: 'req-4', userId: AGENT_1, tenantId: TENANT_A, tenantRole: 'agent' },
        () =>
          service.create(LISTING_1, {
            startsAt: '2026-12-20T11:00:00.000Z',
            endsAt: '2026-12-20T11:10:00.000Z',
          }),
      ),
    ).rejects.toThrow(ValidationError);

    // Duration 125 minutes (> 120m) -> ValidationError
    await expect(
      runWithContext(
        { requestId: 'req-5', userId: AGENT_1, tenantId: TENANT_A, tenantRole: 'agent' },
        () =>
          service.create(LISTING_1, {
            startsAt: '2026-12-20T11:00:00.000Z',
            endsAt: '2026-12-20T13:05:00.000Z',
          }),
      ),
    ).rejects.toThrow(ValidationError);
  });

  it("defaults depositRwf to the tenant's defaultDepositRwf when omitted", async () => {
    const { service, repo } = setup();
    const createdSlot: ViewingSlot = {
      id: '44444444-4444-4444-8444-444444444401',
      listingId: LISTING_1,
      tenantId: TENANT_A,
      agentId: AGENT_1,
      startsAt: new Date('2026-12-20T10:00:00.000Z'),
      endsAt: new Date('2026-12-20T10:45:00.000Z'),
      depositRwf: 12_500,
      status: 'open',
      createdAt: FIXED_NOW,
    };
    const insertSpy = vi.spyOn(repo, 'insert').mockResolvedValue(createdSlot);

    const res = await runWithContext(
      { requestId: 'req-6', userId: AGENT_1, tenantId: TENANT_A, tenantRole: 'agent' },
      () =>
        service.create(LISTING_1, {
          startsAt: '2026-12-20T10:00:00.000Z',
          endsAt: '2026-12-20T10:45:00.000Z',
        }),
    );

    expect(insertSpy).toHaveBeenCalledWith(expect.objectContaining({ depositRwf: 12_500 }));
    expect(res.depositRwf).toBe(12_500);
  });
});
