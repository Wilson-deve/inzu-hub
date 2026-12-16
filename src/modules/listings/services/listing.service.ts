import { randomUUID } from 'node:crypto';
import { ERROR_CODES, NotFoundError } from '../../../shared/errors/index.js';
import type { CreateListingRequest, ListingResponse } from '../dtos/listing.dto.js';

export class ListingService {
  private readonly store = new Map<string, ListingResponse>();

  public async create(input: CreateListingRequest): Promise<ListingResponse> {
    const now = new Date().toISOString();
    const record: ListingResponse = {
      id: randomUUID(),
      title: input.title,
      description: input.description,
      listingType: 'rent',
      propertyType: input.propertyType,
      priceRwf: input.monthlyRentRwf,
      bedrooms: input.bedrooms,
      bathrooms: input.bathrooms,
      areaSqm: null,
      district: input.district,
      sector: input.sector,
      amenities: [],
      status: 'draft',
      thumbnailUrl: null,
      publishedAt: null,
      latitude: input.latitude,
      longitude: input.longitude,
      createdAt: now,
      updatedAt: now,
    };

    this.store.set(record.id, record);
    return record;
  }

  public async getById(id: string): Promise<ListingResponse> {
    const listing = this.store.get(id);
    if (!listing) {
      throw new NotFoundError(`Listing ${id} not found`, ERROR_CODES.NOT_FOUND, { id });
    }
    return listing;
  }
}

export const listingService = new ListingService();
