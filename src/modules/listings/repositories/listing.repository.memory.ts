import { randomUUID } from 'node:crypto';
import type { CreateListingRequest, ListingResponse, ListingSummary } from '../dtos/listing.dto.js';

export interface ListingRepository {
  create(input: CreateListingRequest): Promise<ListingResponse>;
  findById(id: string): Promise<ListingResponse | null>;
  findAll(): Promise<ListingSummary[]>;
}

export class InMemoryListingRepository implements ListingRepository {
  private readonly store = new Map<string, ListingResponse>();

  public async create(input: CreateListingRequest): Promise<ListingResponse> {
    const now = new Date().toISOString();
    const record: ListingResponse = {
      id: randomUUID(),
      title: input.title,
      description: input.description,
      propertyType: input.propertyType,
      monthlyRentRwf: input.monthlyRentRwf,
      bedrooms: input.bedrooms,
      bathrooms: input.bathrooms,
      district: input.district,
      sector: input.sector,
      latitude: input.latitude,
      longitude: input.longitude,
      status: 'DRAFT',
      createdAt: now,
      updatedAt: now,
    };

    this.store.set(record.id, record);
    return record;
  }

  public async findById(id: string): Promise<ListingResponse | null> {
    return this.store.get(id) ?? null;
  }

  public async findAll(): Promise<ListingSummary[]> {
    return Array.from(this.store.values()).map((item) => ({
      id: item.id,
      title: item.title,
      propertyType: item.propertyType,
      monthlyRentRwf: item.monthlyRentRwf,
      bedrooms: item.bedrooms,
      bathrooms: item.bathrooms,
      district: item.district,
      sector: item.sector,
      status: item.status,
      createdAt: item.createdAt,
    }));
  }
}
