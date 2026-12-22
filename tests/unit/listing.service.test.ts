import { describe, expect, it, vi } from 'vitest';
import type { Listing } from '../../src/db/schema/listings.js';
import type { ListingRepository } from '../../src/modules/listings/repositories/listing.repository.js';
import type { DuplicateCheckService } from '../../src/modules/listings/services/duplicate-check.service.js';
import {
  ListingService,
  type ListingLifecycleDeps,
} from '../../src/modules/listings/services/listing.service.js';
import { runWithContext } from '../../src/shared/context/request-context.js';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- Used in test expectations (toMatchObject)
  UnprocessableError,
} from '../../src/shared/errors/index.js';

const TENANT_A = '11111111-1111-4111-8111-111111111101';
const TENANT_B = '11111111-1111-4111-8111-111111111102';
const AGENT_1 = '22222222-2222-4222-8222-222222222201';
const AGENT_2 = '22222222-2222-4222-8222-222222222202';
const ADMIN_1 = '22222222-2222-4222-8222-222222222203';

function makeListing(overrides: Partial<Listing> = {}): Listing {
  return {
    id: '33333333-3333-4333-8333-333333333301',
    tenantId: TENANT_A,
    createdBy: AGENT_1,
    title: 'Modern 3BR Apartment in Kimihurura',
    description: 'Spacious apartment with backup generator and balcony.',
    listingType: 'rent',
    propertyType: 'apartment',
    priceRwf: 800_000,
    bedrooms: 3,
    bathrooms: 2,
    areaSqm: '120.00',
    district: 'Gasabo',
    sector: 'Kimihurura',
    addressText: 'KG 622 St, Kimihurura',
    location: { lat: -1.9546, lng: 30.0897 },
    amenities: ['water', 'electricity'],
    status: 'draft',
    fingerprint: 'fp-hash',
    publishedAt: null,
    createdAt: new Date('2026-12-17T08:00:00.000Z'),
    updatedAt: new Date('2026-12-17T08:00:00.000Z'),
    deletedAt: null,
    ...overrides,
  };
}

function createMockRepo() {
  return {
    insert: vi.fn(),
    findByIdForTenant: vi.fn(),
    findPublishedById: vi.fn(),
    update: vi.fn(),
    softDelete: vi.fn(),
    search: vi.fn(),
    nearby: vi.fn(),
    findDuplicateByFingerprint: vi.fn(),
  } as unknown as ListingRepository;
}

function createMockLifecycleDeps(
  overrides: Partial<ListingLifecycleDeps> = {},
): ListingLifecycleDeps {
  return {
    isTenantVerified: vi.fn().mockResolvedValue(false),
    cancelOpenSlotsForListing: vi.fn().mockResolvedValue(undefined),
    cancelConfirmedBookingsForListing: vi.fn().mockResolvedValue(undefined),
    countReadyPhotos: undefined,
    ...overrides,
  };
}

function createMockTransaction() {
  return vi.fn(<T>(fn: (tx: null) => Promise<T> | T) => fn(null)) as unknown as <T>(
    fn: (tx: null) => Promise<T>,
  ) => Promise<T>;
}

function createMockDuplicateChecker(matchId: string | null = null) {
  return {
    findPossibleDuplicate: vi.fn().mockResolvedValue(matchId ? { id: matchId } : null),
  } as unknown as DuplicateCheckService;
}

describe('ListingService (LST-01 & TEN-05)', () => {
  it("creates a draft listing scoped to the caller's tenantId and userId", async () => {
    const repo = createMockRepo();
    const createdRow = makeListing();
    vi.spyOn(repo, 'insert').mockResolvedValue(createdRow);

    const service = new ListingService(repo);

    const result = await runWithContext(
      { requestId: 'req-1', tenantId: TENANT_A, userId: AGENT_1, tenantRole: 'agent' },
      () =>
        service.create({
          title: createdRow.title,
          description: createdRow.description,
          listingType: 'rent',
          propertyType: 'apartment',
          priceRwf: 800_000,
          district: 'Gasabo',
          sector: 'Kimihurura',
          addressText: 'KG 622 St, Kimihurura',
          lat: -1.9546,
          lng: 30.0897,
        }),
    );

    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(repo.insert).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: TENANT_A,
        createdBy: AGENT_1,
        status: 'draft',
      }),
    );
    expect(result.status).toBe('draft');
  });

  it("blocks an agent from editing another agent's listing in the same tenant", async () => {
    const repo = createMockRepo();
    vi.spyOn(repo, 'findByIdForTenant').mockResolvedValue(makeListing({ createdBy: AGENT_1 }));

    const service = new ListingService(repo);

    await expect(
      runWithContext(
        { requestId: 'req-2', tenantId: TENANT_A, userId: AGENT_2, tenantRole: 'agent' },
        () => service.update('33333333-3333-4333-8333-333333333301', { title: 'Updated Title' }),
      ),
    ).rejects.toThrow(ForbiddenError);
  });

  it("allows a tenant admin to edit any agent's listing in the same tenant", async () => {
    const repo = createMockRepo();
    const existing = makeListing({ createdBy: AGENT_1 });
    vi.spyOn(repo, 'findByIdForTenant').mockResolvedValue(existing);
    vi.spyOn(repo, 'update').mockResolvedValue({ ...existing, title: 'Admin Updated Title' });

    const service = new ListingService(repo);

    const updated = await runWithContext(
      { requestId: 'req-3', tenantId: TENANT_A, userId: ADMIN_1, tenantRole: 'admin' },
      () =>
        service.update(existing.id, {
          title: 'Admin Updated Title',
        }),
    );

    expect(updated.title).toBe('Admin Updated Title');
  });

  it('sets status to pending_review when location, listingType, or propertyType changes on a published listing', async () => {
    const repo = createMockRepo();
    const published = makeListing({ status: 'published' });
    vi.spyOn(repo, 'findByIdForTenant').mockResolvedValue(published);
    vi.spyOn(repo, 'update').mockImplementation(async (_id, _tenantId, patch) => ({
      ...published,
      ...patch,
    }));

    const service = new ListingService(repo);

    // 1. Price-only edit keeps 'published'
    const priceEdit = await runWithContext(
      { requestId: 'req-4', tenantId: TENANT_A, userId: AGENT_1, tenantRole: 'agent' },
      () => service.update(published.id, { priceRwf: 850_000 }),
    );
    expect(priceEdit.status).toBe('published');

    // 2. Location edit resets status to 'pending_review'
    const locationEdit = await runWithContext(
      { requestId: 'req-5', tenantId: TENANT_A, userId: AGENT_1, tenantRole: 'agent' },
      () => service.update(published.id, { lat: -1.96, lng: 30.09 }),
    );
    expect(locationEdit.status).toBe('pending_review');

    // 3. listingType edit resets status to 'pending_review'
    const typeEdit = await runWithContext(
      { requestId: 'req-6', tenantId: TENANT_A, userId: AGENT_1, tenantRole: 'agent' },
      () => service.update(published.id, { listingType: 'sale' }),
    );
    expect(typeEdit.status).toBe('pending_review');

    // 4. propertyType edit resets status to 'pending_review'
    const propTypeEdit = await runWithContext(
      { requestId: 'req-7', tenantId: TENANT_A, userId: AGENT_1, tenantRole: 'agent' },
      () => service.update(published.id, { propertyType: 'house' }),
    );
    expect(propTypeEdit.status).toBe('pending_review');
  });

  it('hides draft listings of Tenant A from callers in Tenant B with NotFoundError', async () => {
    const repo = createMockRepo();
    vi.spyOn(repo, 'findByIdForTenant').mockResolvedValue(null);
    vi.spyOn(repo, 'findPublishedById').mockResolvedValue(null);

    const service = new ListingService(repo);

    await expect(
      runWithContext(
        { requestId: 'req-8', tenantId: TENANT_B, userId: ADMIN_1, tenantRole: 'admin' },
        () => service.getById('33333333-3333-4333-8333-333333333301'),
      ),
    ).rejects.toThrow(NotFoundError);
  });

  it('throws ConflictError when attempting to update a closed listing', async () => {
    const repo = createMockRepo();
    const closed = makeListing({ status: 'closed' });
    vi.spyOn(repo, 'findByIdForTenant').mockResolvedValue(closed);

    const service = new ListingService(repo);

    await expect(
      runWithContext(
        { requestId: 'req-9', tenantId: TENANT_A, userId: AGENT_1, tenantRole: 'agent' },
        () => service.update(closed.id, { title: 'Attempting to edit closed' }),
      ),
    ).rejects.toThrow(ConflictError);

    await expect(
      runWithContext(
        { requestId: 'req-9', tenantId: TENANT_A, userId: AGENT_1, tenantRole: 'agent' },
        () => service.update(closed.id, { title: 'Attempting to edit closed' }),
      ),
    ).rejects.toThrow('Cannot edit a closed or archived listing');
  });

  it('throws ConflictError when attempting to update an archived listing', async () => {
    const repo = createMockRepo();
    const archived = makeListing({ status: 'archived' });
    vi.spyOn(repo, 'findByIdForTenant').mockResolvedValue(archived);

    const service = new ListingService(repo);

    await expect(
      runWithContext(
        { requestId: 'req-10', tenantId: TENANT_A, userId: ADMIN_1, tenantRole: 'admin' },
        () => service.update(archived.id, { priceRwf: 900_000 }),
      ),
    ).rejects.toThrow(ConflictError);
  });

  it('throws ConflictError when attempting to delete a published listing', async () => {
    const repo = createMockRepo();
    const published = makeListing({ status: 'published' });
    vi.spyOn(repo, 'findByIdForTenant').mockResolvedValue(published);

    const service = new ListingService(repo);

    await expect(
      runWithContext(
        { requestId: 'req-11', tenantId: TENANT_A, userId: AGENT_1, tenantRole: 'agent' },
        () => service.remove(published.id),
      ),
    ).rejects.toThrow(ConflictError);

    await expect(
      runWithContext(
        { requestId: 'req-11', tenantId: TENANT_A, userId: AGENT_1, tenantRole: 'agent' },
        () => service.remove(published.id),
      ),
    ).rejects.toThrow('Only draft or rejected listings can be deleted');
  });

  it('throws ConflictError when attempting to delete a closed listing', async () => {
    const repo = createMockRepo();
    const closed = makeListing({ status: 'closed' });
    vi.spyOn(repo, 'findByIdForTenant').mockResolvedValue(closed);

    const service = new ListingService(repo);

    await expect(
      runWithContext(
        { requestId: 'req-12', tenantId: TENANT_A, userId: ADMIN_1, tenantRole: 'admin' },
        () => service.remove(closed.id),
      ),
    ).rejects.toThrow(ConflictError);
  });

  it('allows deletion of draft listings', async () => {
    const repo = createMockRepo();
    const draft = makeListing({ status: 'draft' });
    vi.spyOn(repo, 'findByIdForTenant').mockResolvedValue(draft);
    vi.spyOn(repo, 'softDelete').mockResolvedValue(true);

    const service = new ListingService(repo);

    await expect(
      runWithContext(
        { requestId: 'req-13', tenantId: TENANT_A, userId: AGENT_1, tenantRole: 'agent' },
        () => service.remove(draft.id),
      ),
    ).resolves.toBeUndefined();

    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(repo.softDelete).toHaveBeenCalledWith(draft.id, TENANT_A);
  });

  it('allows deletion of rejected listings', async () => {
    const repo = createMockRepo();
    const rejected = makeListing({ status: 'rejected' });
    vi.spyOn(repo, 'findByIdForTenant').mockResolvedValue(rejected);
    vi.spyOn(repo, 'softDelete').mockResolvedValue(true);

    const service = new ListingService(repo);

    await expect(
      runWithContext(
        { requestId: 'req-14', tenantId: TENANT_A, userId: AGENT_1, tenantRole: 'agent' },
        () => service.remove(rejected.id),
      ),
    ).resolves.toBeUndefined();

    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(repo.softDelete).toHaveBeenCalledWith(rejected.id, TENANT_A);
  });

  // submit() tests (LST-03)
  it('submit() transitions draft -> pending_review for an unverified tenant', async () => {
    const repo = createMockRepo();
    const draft = makeListing({ status: 'draft' });
    vi.spyOn(repo, 'findByIdForTenant').mockResolvedValue(draft);
    vi.spyOn(repo, 'update').mockResolvedValue({ ...draft, status: 'pending_review' });

    const lifecycleDeps = createMockLifecycleDeps({
      isTenantVerified: vi.fn().mockResolvedValue(false),
    });
    const runInTransaction = createMockTransaction();
    const duplicateChecker = createMockDuplicateChecker();
    const service = new ListingService(repo, lifecycleDeps, runInTransaction, duplicateChecker);

    const result = await runWithContext(
      { requestId: 'req-15', tenantId: TENANT_A, userId: AGENT_1, tenantRole: 'agent' },
      () => service.submit(draft.id),
    );

    expect(result.status).toBe('pending_review');
    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(repo.update).toHaveBeenCalledWith(
      draft.id,
      TENANT_A,
      expect.objectContaining({ status: 'pending_review' }),
      null,
    );
  });

  it('submit() auto-publishes (draft -> published, setting publishedAt) when isTenantVerified returns true', async () => {
    const repo = createMockRepo();
    const draft = makeListing({ status: 'draft' });
    const now = new Date();
    vi.spyOn(repo, 'findByIdForTenant').mockResolvedValue(draft);
    vi.spyOn(repo, 'update').mockResolvedValue({ ...draft, status: 'published', publishedAt: now });

    const lifecycleDeps = createMockLifecycleDeps({
      isTenantVerified: vi.fn().mockResolvedValue(true),
    });
    const runInTransaction = createMockTransaction();
    const duplicateChecker = createMockDuplicateChecker();
    const service = new ListingService(repo, lifecycleDeps, runInTransaction, duplicateChecker);

    const result = await runWithContext(
      { requestId: 'req-16', tenantId: TENANT_A, userId: AGENT_1, tenantRole: 'agent' },
      () => service.submit(draft.id),
    );

    expect(result.status).toBe('published');
    expect(result.publishedAt).not.toBeNull();
    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(repo.update).toHaveBeenCalledWith(
      draft.id,
      TENANT_A,

      expect.objectContaining({
        status: 'published',
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- expect.any returns any
        publishedAt: expect.any(Date),
      }),
      null,
    );
  });

  it('submit() throws UnprocessableError(INCOMPLETE_LISTING) with { missing } when description < 20 chars', async () => {
    const repo = createMockRepo();
    const draft = makeListing({ status: 'draft', description: 'Too short' });
    vi.spyOn(repo, 'findByIdForTenant').mockResolvedValue(draft);

    const lifecycleDeps = createMockLifecycleDeps();
    const runInTransaction = createMockTransaction();
    const service = new ListingService(repo, lifecycleDeps, runInTransaction);

    await expect(
      runWithContext(
        { requestId: 'req-17', tenantId: TENANT_A, userId: AGENT_1, tenantRole: 'agent' },
        () => service.submit(draft.id),
      ),
    ).rejects.toMatchObject({
      name: 'UnprocessableError',
      code: 'INCOMPLETE_LISTING',
      details: { missing: ['description'] },
    });
  });

  it('submit() throws UnprocessableError(INCOMPLETE_LISTING) with { missing } when price <= 0', async () => {
    const repo = createMockRepo();
    const draft = makeListing({ status: 'draft', priceRwf: 0 });
    vi.spyOn(repo, 'findByIdForTenant').mockResolvedValue(draft);

    const lifecycleDeps = createMockLifecycleDeps();
    const runInTransaction = createMockTransaction();
    const service = new ListingService(repo, lifecycleDeps, runInTransaction);

    await expect(
      runWithContext(
        { requestId: 'req-18', tenantId: TENANT_A, userId: AGENT_1, tenantRole: 'agent' },
        () => service.submit(draft.id),
      ),
    ).rejects.toMatchObject({
      name: 'UnprocessableError',
      code: 'INCOMPLETE_LISTING',
      details: { missing: ['priceRwf'] },
    });
  });

  it('submit() throws UnprocessableError(INCOMPLETE_LISTING) with { missing } when location is invalid', async () => {
    const repo = createMockRepo();
    const draft = makeListing({ status: 'draft', location: { lat: 50.0, lng: 30.0 } }); // Outside Rwanda
    vi.spyOn(repo, 'findByIdForTenant').mockResolvedValue(draft);

    const lifecycleDeps = createMockLifecycleDeps();
    const runInTransaction = createMockTransaction();
    const service = new ListingService(repo, lifecycleDeps, runInTransaction);

    await expect(
      runWithContext(
        { requestId: 'req-19', tenantId: TENANT_A, userId: AGENT_1, tenantRole: 'agent' },
        () => service.submit(draft.id),
      ),
    ).rejects.toMatchObject({
      name: 'UnprocessableError',
      code: 'INCOMPLETE_LISTING',
      details: { missing: ['location'] },
    });
  });

  it('submit() throws ConflictError(POSSIBLE_DUPLICATE) with { matchId } when possible duplicate exists and confirmDuplicate is omitted', async () => {
    const repo = createMockRepo();
    const draft = makeListing({ status: 'draft' });
    vi.spyOn(repo, 'findByIdForTenant').mockResolvedValue(draft);

    const lifecycleDeps = createMockLifecycleDeps();
    const runInTransaction = createMockTransaction();
    const duplicateChecker = createMockDuplicateChecker('duplicate-listing-id');
    const service = new ListingService(repo, lifecycleDeps, runInTransaction, duplicateChecker);

    await expect(
      runWithContext(
        { requestId: 'req-20', tenantId: TENANT_A, userId: AGENT_1, tenantRole: 'agent' },
        () => service.submit(draft.id),
      ),
    ).rejects.toMatchObject({
      name: 'ConflictError',
      code: 'POSSIBLE_DUPLICATE',
      details: { matchId: 'duplicate-listing-id' },
    });
  });

  it('submit() succeeds when possible duplicate exists but confirmDuplicate: true', async () => {
    const repo = createMockRepo();
    const draft = makeListing({ status: 'draft' });
    vi.spyOn(repo, 'findByIdForTenant').mockResolvedValue(draft);
    vi.spyOn(repo, 'update').mockResolvedValue({ ...draft, status: 'pending_review' });

    const lifecycleDeps = createMockLifecycleDeps({
      isTenantVerified: vi.fn().mockResolvedValue(false),
    });
    const runInTransaction = createMockTransaction();
    const duplicateChecker = createMockDuplicateChecker('duplicate-listing-id');
    const service = new ListingService(repo, lifecycleDeps, runInTransaction, duplicateChecker);

    const result = await runWithContext(
      { requestId: 'req-21', tenantId: TENANT_A, userId: AGENT_1, tenantRole: 'agent' },
      () => service.submit(draft.id, { confirmDuplicate: true }),
    );

    expect(result.status).toBe('pending_review');
    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(duplicateChecker.findPossibleDuplicate).not.toHaveBeenCalled();
  });

  it('submit() throws ConflictError(INVALID_TRANSITION) when called on a published listing', async () => {
    const repo = createMockRepo();
    const published = makeListing({ status: 'published' });
    vi.spyOn(repo, 'findByIdForTenant').mockResolvedValue(published);

    const lifecycleDeps = createMockLifecycleDeps();
    const runInTransaction = createMockTransaction();
    const service = new ListingService(repo, lifecycleDeps, runInTransaction);

    await expect(
      runWithContext(
        { requestId: 'req-22', tenantId: TENANT_A, userId: AGENT_1, tenantRole: 'agent' },
        () => service.submit(published.id),
      ),
    ).rejects.toMatchObject({
      name: 'ConflictError',
      code: 'INVALID_TRANSITION',
      details: { currentStatus: 'published', event: 'SUBMIT' },
    });
  });

  it('submit() throws ConflictError(INVALID_TRANSITION) when called on a closed listing', async () => {
    const repo = createMockRepo();
    const closed = makeListing({ status: 'closed' });
    vi.spyOn(repo, 'findByIdForTenant').mockResolvedValue(closed);

    const lifecycleDeps = createMockLifecycleDeps();
    const runInTransaction = createMockTransaction();
    const service = new ListingService(repo, lifecycleDeps, runInTransaction);

    await expect(
      runWithContext(
        { requestId: 'req-23', tenantId: TENANT_A, userId: AGENT_1, tenantRole: 'agent' },
        () => service.submit(closed.id),
      ),
    ).rejects.toMatchObject({
      name: 'ConflictError',
      code: 'INVALID_TRANSITION',
      details: { currentStatus: 'closed', event: 'SUBMIT' },
    });
  });

  // close() tests (LST-08)
  it('close() transitions published -> closed and calls cancelOpenSlotsForListing + cancelConfirmedBookingsForListing', async () => {
    const repo = createMockRepo();
    const published = makeListing({ status: 'published' });
    vi.spyOn(repo, 'findByIdForTenant').mockResolvedValue(published);
    vi.spyOn(repo, 'update').mockResolvedValue({ ...published, status: 'closed' });

    const cancelSlotsSpy = vi.fn().mockResolvedValue(undefined);
    const cancelBookingsSpy = vi.fn().mockResolvedValue(undefined);
    const lifecycleDeps = createMockLifecycleDeps({
      cancelOpenSlotsForListing: cancelSlotsSpy,
      cancelConfirmedBookingsForListing: cancelBookingsSpy,
    });
    const runInTransaction = createMockTransaction();
    const service = new ListingService(repo, lifecycleDeps, runInTransaction);

    const result = await runWithContext(
      { requestId: 'req-24', tenantId: TENANT_A, userId: AGENT_1, tenantRole: 'agent' },
      () => service.close(published.id, { reason: 'rented' }),
    );

    expect(result.status).toBe('closed');
    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(repo.update).toHaveBeenCalledWith(published.id, TENANT_A, { status: 'closed' }, null);
    expect(cancelSlotsSpy).toHaveBeenCalledWith(TENANT_A, published.id, null);
    expect(cancelBookingsSpy).toHaveBeenCalledWith(TENANT_A, published.id, AGENT_1, 'rented', null);
  });

  it('close() throws ConflictError(INVALID_TRANSITION) when called on a draft listing', async () => {
    const repo = createMockRepo();
    const draft = makeListing({ status: 'draft' });
    vi.spyOn(repo, 'findByIdForTenant').mockResolvedValue(draft);

    const lifecycleDeps = createMockLifecycleDeps();
    const runInTransaction = createMockTransaction();
    const service = new ListingService(repo, lifecycleDeps, runInTransaction);

    await expect(
      runWithContext(
        { requestId: 'req-25', tenantId: TENANT_A, userId: AGENT_1, tenantRole: 'agent' },
        () => service.close(draft.id, { reason: 'rented' }),
      ),
    ).rejects.toMatchObject({
      name: 'ConflictError',
      code: 'INVALID_TRANSITION',
      details: { currentStatus: 'draft', event: 'CLOSE' },
    });
  });
});
