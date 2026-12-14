import { ERROR_CODES, NotFoundError } from '../../../shared/errors/index.js';
import type { CreateListingRequest, ListingResponse, ListingSummary } from '../dtos/listing.dto.js';
import {
  InMemoryListingRepository,
  type ListingRepository,
} from '../repositories/listing.repository.memory.js';

export class ListingService {
  constructor(private readonly repo: ListingRepository = new InMemoryListingRepository()) {}

  public async create(input: CreateListingRequest): Promise<ListingResponse> {
    // Week 3 will attach tenantId from getContext() here
    return this.repo.create(input);
  }

  public async getById(id: string): Promise<ListingResponse> {
    const listing = await this.repo.findById(id);
    if (!listing) {
      throw new NotFoundError(`Listing ${id} not found`, ERROR_CODES.NOT_FOUND, { id });
    }
    return listing;
  }

  public async list(): Promise<ListingSummary[]> {
    return this.repo.findAll();
  }
}

export const listingService = new ListingService();
