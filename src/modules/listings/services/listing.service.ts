import { createHash } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import { db, type DbOrTx } from '../../../db/index.js';
import { tenants } from '../../../db/schema/agencies.js';
import type { Listing } from '../../../db/schema/listings.js';
import { viewingBookings, viewingSlots } from '../../../db/schema/viewings.js';
import { invalidateListingsSearchCache } from '../../../shared/cache/redis.js';
import {
  AMENITIES,
  DISTRICTS,
  isWithinRwandaBounds,
  type Amenity,
  type District,
} from '../../../shared/constants/rwanda.js';
import { getContext } from '../../../shared/context/request-context.js';
import {
  ConflictError,
  ERROR_CODES,
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
  UnprocessableError,
  ValidationError,
} from '../../../shared/errors/index.js';
import { InvalidTransitionError, transition } from '../domain/listing.state-machine.js';
import type {
  CloseListingRequest,
  CreateListingRequest,
  ListingResponse,
  SubmitListingRequest,
  UpdateListingRequest,
} from '../dtos/listing.dto.js';
import {
  ListingRepository,
  type UpdateListingDbPatch,
} from '../repositories/listing.repository.js';
import { mediaRepository } from '../../media/repositories/media.repository.js';
import { duplicateCheckService, type DuplicateCheckService } from './duplicate-check.service.js';

export type TransactionRunner = <T>(fn: (tx: DbOrTx) => Promise<T>) => Promise<T>;

export interface ListingLifecycleDeps {
  isTenantVerified(tenantId: string, tx: DbOrTx): Promise<boolean>;
  cancelOpenSlotsForListing(tenantId: string, listingId: string, tx: DbOrTx): Promise<void>;
  cancelConfirmedBookingsForListing(
    tenantId: string,
    listingId: string,
    actorId: string,
    reason: string,
    tx: DbOrTx,
  ): Promise<void>;
  /**
   * Checks `listing_media` where `status = 'ready'`.
   */
  countReadyPhotos?(listingId: string, tx: DbOrTx): Promise<number | null>;
}

const defaultLifecycleDeps: ListingLifecycleDeps = {
  async isTenantVerified(tenantId: string, tx: DbOrTx): Promise<boolean> {
    const [row] = await tx
      .select({ verifiedAt: tenants.verifiedAt })
      .from(tenants)
      .where(eq(tenants.id, tenantId))
      .limit(1);
    return row?.verifiedAt !== null && row?.verifiedAt !== undefined;
  },

  async cancelOpenSlotsForListing(tenantId: string, listingId: string, tx: DbOrTx): Promise<void> {
    await tx
      .update(viewingSlots)
      .set({ status: 'cancelled' })
      .where(
        and(
          eq(viewingSlots.tenantId, tenantId),
          eq(viewingSlots.listingId, listingId),
          eq(viewingSlots.status, 'open'),
        ),
      );
  },

  async cancelConfirmedBookingsForListing(
    tenantId: string,
    listingId: string,
    actorId: string,
    reason: string,
    tx: DbOrTx,
  ): Promise<void> {
    const now = new Date();
    // Cancel active held/confirmed bookings; full refund + notice hooks attach here in Week 7/9
    await tx
      .update(viewingBookings)
      .set({
        status: 'cancelled',
        cancelledBy: actorId,
        cancelReason: `Listing closed (${reason})`,
        updatedAt: now,
      })
      .where(
        and(
          eq(viewingBookings.tenantId, tenantId),
          eq(viewingBookings.listingId, listingId),
          inArray(viewingBookings.status, ['held', 'confirmed']),
        ),
      );
  },

  async countReadyPhotos(listingId: string, tx: DbOrTx): Promise<number | null> {
    return mediaRepository.countReadyByListing(listingId, tx);
  },
};

function computeFingerprint(addressText: string, district: string, priceRwf: number): string {
  const normalizedAddress = `${district.trim().toLowerCase()}|${addressText.trim().toLowerCase()}`;
  // Group prices into 50,000 RWF bands for duplicate detection
  const priceBand = Math.floor(priceRwf / 50_000);
  return createHash('sha256')
    .update(`${normalizedAddress}:${String(priceBand)}`)
    .digest('hex');
}

export function toListingResponse(row: Listing): ListingResponse {
  return {
    id: row.id,
    tenantId: row.tenantId,
    createdBy: row.createdBy,
    title: row.title,
    description: row.description,
    listingType: row.listingType,
    propertyType: row.propertyType,
    priceRwf: row.priceRwf,
    bedrooms: row.bedrooms,
    bathrooms: row.bathrooms,
    areaSqm: row.areaSqm,
    district: row.district,
    sector: row.sector,
    addressText: row.addressText,
    lat: row.location.lat,
    lng: row.location.lng,
    amenities: row.amenities,
    status: row.status,
    thumbnailUrl: null,
    publishedAt: row.publishedAt ? row.publishedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export class ListingService {
  constructor(
    private readonly repo: ListingRepository = new ListingRepository(),
    private readonly lifecycleDeps: ListingLifecycleDeps = defaultLifecycleDeps,
    private readonly runInTransaction: TransactionRunner = <T>(fn: (tx: DbOrTx) => Promise<T>) =>
      db.transaction(fn),
    private readonly duplicateChecker: DuplicateCheckService = duplicateCheckService,
  ) {}

  private requireTenantActor(): {
    tenantId: string;
    userId: string;
    tenantRole: 'admin' | 'agent';
  } {
    const ctx = getContext();
    if (!ctx?.userId) {
      throw new UnauthorizedError('Authentication required', ERROR_CODES.UNAUTHENTICATED);
    }
    if (!ctx.tenantId || !ctx.tenantRole) {
      throw new ForbiddenError('Active workspace membership required', ERROR_CODES.FORBIDDEN);
    }
    return {
      tenantId: ctx.tenantId,
      userId: ctx.userId,
      tenantRole: ctx.tenantRole,
    };
  }

  private validateDistrictAndAmenities(district?: string, amenities?: string[]): void {
    if (district !== undefined && !DISTRICTS.includes(district as District)) {
      throw new ValidationError(`Invalid district: ${district}`);
    }
    if (amenities !== undefined) {
      const invalid = amenities.filter((a) => !AMENITIES.includes(a as Amenity));
      if (invalid.length > 0) {
        throw new ValidationError(`Invalid amenities: ${invalid.join(', ')}`);
      }
    }
  }

  public async create(input: CreateListingRequest): Promise<ListingResponse> {
    const actor = this.requireTenantActor();

    this.validateDistrictAndAmenities(input.district, input.amenities);

    if (!isWithinRwandaBounds(input.lat, input.lng)) {
      throw new ValidationError('Coordinates must fall within Rwanda bounds');
    }

    if (input.priceRwf <= 0) {
      throw new ValidationError('priceRwf must be greater than 0');
    }

    const created = await this.repo.insert({
      tenantId: actor.tenantId,
      createdBy: actor.userId,
      title: input.title.trim(),
      description: input.description.trim(),
      listingType: input.listingType,
      propertyType: input.propertyType,
      priceRwf: input.priceRwf,
      bedrooms: input.bedrooms ?? null,
      bathrooms: input.bathrooms ?? null,
      areaSqm:
        input.areaSqm !== undefined && input.areaSqm !== null ? input.areaSqm.toFixed(2) : null,
      district: input.district,
      sector: input.sector ?? null,
      addressText: input.addressText.trim(),
      location: { lng: input.lng, lat: input.lat },
      amenities: input.amenities ?? [],
      status: 'draft',
      fingerprint: computeFingerprint(input.addressText, input.district, input.priceRwf),
    });

    return toListingResponse(created);
  }

  public async getById(id: string): Promise<ListingResponse> {
    const ctx = getContext();

    // If caller is scoped to a tenant, check their own workspace first (allows viewing drafts/pending_review)
    if (ctx?.tenantId) {
      const ownListing = await this.repo.findByIdForTenant(id, ctx.tenantId);
      if (ownListing) {
        return toListingResponse(ownListing);
      }
    }

    // Otherwise, only published listings are visible publicly
    const publicListing = await this.repo.findPublishedById(id);
    if (!publicListing) {
      throw new NotFoundError(`Listing ${id} not found`, ERROR_CODES.NOT_FOUND, { id });
    }

    return toListingResponse(publicListing);
  }

  public async update(id: string, input: UpdateListingRequest): Promise<ListingResponse> {
    const actor = this.requireTenantActor();

    const existing = await this.repo.findByIdForTenant(id, actor.tenantId);
    if (!existing) {
      throw new NotFoundError(`Listing ${id} not found`, ERROR_CODES.NOT_FOUND, { id });
    }

    // Rule: Cannot edit closed or archived listings
    if (existing.status === 'closed' || existing.status === 'archived') {
      throw new ConflictError(
        'Cannot edit a closed or archived listing',
        ERROR_CODES.INVALID_TRANSITION,
      );
    }

    // Rule: Agents may edit only listings where created_by = their id; admins may edit all tenant listings
    if (actor.tenantRole === 'agent' && existing.createdBy !== actor.userId) {
      throw new ForbiddenError('Agents can only edit listings they created', ERROR_CODES.FORBIDDEN);
    }

    this.validateDistrictAndAmenities(input.district, input.amenities);

    const nextLat = input.lat ?? existing.location.lat;
    const nextLng = input.lng ?? existing.location.lng;
    if (
      (input.lat !== undefined || input.lng !== undefined) &&
      !isWithinRwandaBounds(nextLat, nextLng)
    ) {
      throw new ValidationError('Coordinates must fall within Rwanda bounds');
    }

    if (input.priceRwf !== undefined && input.priceRwf <= 0) {
      throw new ValidationError('priceRwf must be greater than 0');
    }

    const patch: UpdateListingDbPatch = {};
    if (input.title !== undefined) patch.title = input.title.trim();
    if (input.description !== undefined) patch.description = input.description.trim();
    if (input.listingType !== undefined) patch.listingType = input.listingType;
    if (input.propertyType !== undefined) patch.propertyType = input.propertyType;
    if (input.priceRwf !== undefined) patch.priceRwf = input.priceRwf;
    if (input.bedrooms !== undefined) patch.bedrooms = input.bedrooms;
    if (input.bathrooms !== undefined) patch.bathrooms = input.bathrooms;
    if (input.areaSqm !== undefined) {
      patch.areaSqm = input.areaSqm !== null ? input.areaSqm.toFixed(2) : null;
    }
    if (input.district !== undefined) patch.district = input.district;
    if (input.sector !== undefined) patch.sector = input.sector;
    if (input.addressText !== undefined) patch.addressText = input.addressText.trim();
    if (input.lat !== undefined || input.lng !== undefined) {
      patch.location = { lat: nextLat, lng: nextLng };
    }
    if (input.amenities !== undefined) patch.amenities = input.amenities;

    const nextDistrict = input.district ?? existing.district;
    const nextAddress = input.addressText ?? existing.addressText;
    const nextPrice = input.priceRwf ?? existing.priceRwf;
    if (
      input.district !== undefined ||
      input.addressText !== undefined ||
      input.priceRwf !== undefined
    ) {
      patch.fingerprint = computeFingerprint(nextAddress, nextDistrict, nextPrice);
    }

    // Rule: Editing location, listingType, or propertyType of a published listing sets status to pending_review
    const locationChanged =
      (input.lat !== undefined && input.lat !== existing.location.lat) ||
      (input.lng !== undefined && input.lng !== existing.location.lng);
    const listingTypeChanged =
      input.listingType !== undefined && input.listingType !== existing.listingType;
    const propertyTypeChanged =
      input.propertyType !== undefined && input.propertyType !== existing.propertyType;

    if (
      existing.status === 'published' &&
      (locationChanged || listingTypeChanged || propertyTypeChanged)
    ) {
      patch.status = 'pending_review';
    }

    const updated = await this.repo.update(id, actor.tenantId, patch);
    if (!updated) {
      throw new NotFoundError(`Listing ${id} not found`, ERROR_CODES.NOT_FOUND, { id });
    }

    // Invalidate search cache when editing a published listing
    if (existing.status === 'published') {
      await invalidateListingsSearchCache();
    }

    return toListingResponse(updated);
  }

  public async remove(id: string): Promise<void> {
    const actor = this.requireTenantActor();

    const existing = await this.repo.findByIdForTenant(id, actor.tenantId);
    if (!existing) {
      throw new NotFoundError(`Listing ${id} not found`, ERROR_CODES.NOT_FOUND, { id });
    }

    if (actor.tenantRole === 'agent' && existing.createdBy !== actor.userId) {
      throw new ForbiddenError(
        'Agents can only delete listings they created',
        ERROR_CODES.FORBIDDEN,
      );
    }

    // Rule: Only draft or rejected listings can be deleted
    if (existing.status !== 'draft' && existing.status !== 'rejected') {
      throw new ConflictError(
        'Only draft or rejected listings can be deleted',
        ERROR_CODES.INVALID_TRANSITION,
      );
    }

    const deleted = await this.repo.softDelete(id, actor.tenantId);
    if (!deleted) {
      throw new NotFoundError(`Listing ${id} not found`, ERROR_CODES.NOT_FOUND, { id });
    }
  }

  /**
   * LST-03: Submits a draft or rejected listing for review.
   * - Validates completeness (price > 0, valid location, description >= 20 chars, >= 3 ready photos from Week 7).
   * - Checks for duplicate fingerprint unless `confirmDuplicate: true`.
   * - Transitions via state machine (`draft|rejected -> pending_review`), and auto-publishes
   *   (`pending_review -> published`) when `tenant.verifiedAt` is set.
   */
  public async submit(id: string, input: SubmitListingRequest = {}): Promise<ListingResponse> {
    const actor = this.requireTenantActor();

    return this.runInTransaction(async (tx) => {
      const existing = await this.repo.findByIdForTenant(id, actor.tenantId, tx);
      if (!existing) {
        throw new NotFoundError(`Listing ${id} not found`, ERROR_CODES.NOT_FOUND, { id });
      }

      if (actor.tenantRole === 'agent' && existing.createdBy !== actor.userId) {
        throw new ForbiddenError(
          'Agents can only submit listings they created',
          ERROR_CODES.FORBIDDEN,
        );
      }

      // 1. Validate state machine transition first (`draft` or `rejected` -> `pending_review`)
      let nextStatus: 'pending_review' | 'published';
      try {
        const transitioned = transition(existing.status, 'SUBMIT');
        if (transitioned !== 'pending_review') {
          throw new ConflictError(
            `Unexpected target status '${transitioned}'`,
            ERROR_CODES.INVALID_TRANSITION,
          );
        }
        nextStatus = transitioned;
      } catch (err: unknown) {
        if (err instanceof InvalidTransitionError) {
          throw new ConflictError(err.message, ERROR_CODES.INVALID_TRANSITION, {
            currentStatus: existing.status,
            event: 'SUBMIT',
          });
        }
        throw err;
      }

      // 2. Check completeness -> 422 INCOMPLETE_LISTING { missing: [...] }
      const missing: string[] = [];
      if (!Number.isFinite(existing.priceRwf) || existing.priceRwf <= 0) {
        missing.push('priceRwf');
      }
      if (!isWithinRwandaBounds(existing.location.lat, existing.location.lng)) {
        missing.push('location');
      }
      if (existing.description.trim().length < 20) {
        missing.push('description');
      }
      if (this.lifecycleDeps.countReadyPhotos) {
        const readyPhotos = await this.lifecycleDeps.countReadyPhotos(existing.id, tx);
        if (readyPhotos !== null && readyPhotos < 3) {
          missing.push('photos');
        }
      }

      if (missing.length > 0) {
        throw new UnprocessableError(
          'Listing is missing required fields before submission',
          ERROR_CODES.INCOMPLETE_LISTING,
          { missing },
        );
      }

      // 3. Duplicate check via PostGIS ST_DWithin(50m), +-10% price, normalized address / pg_trgm title
      if (!input.confirmDuplicate) {
        const duplicate = await this.duplicateChecker.findPossibleDuplicate(existing, tx);
        if (duplicate) {
          throw new ConflictError(
            'A similar listing already exists nearby',
            ERROR_CODES.POSSIBLE_DUPLICATE,
            { matchId: duplicate.id },
          );
        }
      }

      // 4. Verified tenants auto-publish immediately (`pending_review -> published`)
      const isVerified = await this.lifecycleDeps.isTenantVerified(actor.tenantId, tx);
      let publishedAt = existing.publishedAt;
      if (isVerified) {
        nextStatus = transition(nextStatus, 'APPROVE') as 'published';
        publishedAt = publishedAt ?? new Date();
      }

      const updated = await this.repo.update(
        id,
        actor.tenantId,
        {
          status: nextStatus,
          ...(publishedAt !== null ? { publishedAt } : {}),
        },
        tx,
      );

      if (!updated) {
        throw new NotFoundError(`Listing ${id} not found`, ERROR_CODES.NOT_FOUND, { id });
      }

      const response = toListingResponse(updated);

      // Invalidate search cache when auto-publishing for verified tenants
      if (updated.status === 'published') {
        await invalidateListingsSearchCache();
      }

      return response;
    });
  }

  /**
   * LST-08: Closes a published listing (`published -> closed`), cancels all open viewing slots,
   * and cancels active confirmed/held bookings inside the same transaction.
   */
  public async close(id: string, input: CloseListingRequest): Promise<ListingResponse> {
    const actor = this.requireTenantActor();

    return this.runInTransaction(async (tx) => {
      const existing = await this.repo.findByIdForTenant(id, actor.tenantId, tx);
      if (!existing) {
        throw new NotFoundError(`Listing ${id} not found`, ERROR_CODES.NOT_FOUND, { id });
      }

      if (actor.tenantRole === 'agent' && existing.createdBy !== actor.userId) {
        throw new ForbiddenError(
          'Agents can only close listings they created',
          ERROR_CODES.FORBIDDEN,
        );
      }

      let nextStatus: 'closed';
      try {
        const transitioned = transition(existing.status, 'CLOSE');
        if (transitioned !== 'closed') {
          throw new ConflictError(
            `Unexpected target status '${transitioned}'`,
            ERROR_CODES.INVALID_TRANSITION,
          );
        }
        nextStatus = transitioned;
      } catch (err: unknown) {
        if (err instanceof InvalidTransitionError) {
          throw new ConflictError(err.message, ERROR_CODES.INVALID_TRANSITION, {
            currentStatus: existing.status,
            event: 'CLOSE',
          });
        }
        throw err;
      }

      const updated = await this.repo.update(id, actor.tenantId, { status: nextStatus }, tx);
      if (!updated) {
        throw new NotFoundError(`Listing ${id} not found`, ERROR_CODES.NOT_FOUND, { id });
      }

      await this.lifecycleDeps.cancelOpenSlotsForListing(actor.tenantId, id, tx);
      await this.lifecycleDeps.cancelConfirmedBookingsForListing(
        actor.tenantId,
        id,
        actor.userId,
        input.reason,
        tx,
      );

      const response = toListingResponse(updated);

      // Invalidate search cache when closing a published listing
      await invalidateListingsSearchCache();

      return response;
    });
  }
}

export const listingService = new ListingService();
