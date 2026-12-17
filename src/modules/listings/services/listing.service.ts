import { createHash } from 'node:crypto';
import type { Listing } from '../../../db/schema/listings.js';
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
  ValidationError,
} from '../../../shared/errors/index.js';
import type {
  CreateListingRequest,
  ListingResponse,
  UpdateListingRequest,
} from '../dtos/listing.dto.js';
import {
  ListingRepository,
  type UpdateListingDbPatch,
} from '../repositories/listing.repository.js';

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
  constructor(private readonly repo: ListingRepository = new ListingRepository()) {}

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
}

export const listingService = new ListingService();
