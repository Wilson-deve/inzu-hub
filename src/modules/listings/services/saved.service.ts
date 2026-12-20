import {
  ERROR_CODES,
  NotFoundError,
  UnauthorizedError,
  ValidationError,
} from '../../../shared/errors/index.js';
import type { Page } from '../../../shared/utils/pagination.js';
import type { ListingSummary } from '../dtos/listing.dto.js';
import { ListingRepository } from '../repositories/listing.repository.js';
import { SavedRepository } from '../repositories/saved.repository.js';
import { toListingSummary } from './search.service.js';

export class SavedService {
  constructor(
    private readonly savedRepo: SavedRepository = new SavedRepository(),
    private readonly listingRepo: ListingRepository = new ListingRepository(),
  ) {}

  public async save(userId: string, listingId: string): Promise<{ saved: true }> {
    if (!userId) {
      throw new UnauthorizedError('Authentication required', ERROR_CODES.UNAUTHENTICATED);
    }

    const listing = await this.listingRepo.findPublishedById(listingId);
    if (!listing) {
      throw new NotFoundError(`Listing ${listingId} not found`, ERROR_CODES.NOT_FOUND, {
        listingId,
      });
    }

    await this.savedRepo.save(userId, listingId);
    return { saved: true };
  }

  public async unsave(userId: string, listingId: string): Promise<void> {
    if (!userId) {
      throw new UnauthorizedError('Authentication required', ERROR_CODES.UNAUTHENTICATED);
    }

    await this.savedRepo.unsave(userId, listingId);
  }

  public async listSaved(
    userId: string,
    cursor?: string,
    limit = 20,
  ): Promise<Page<ListingSummary>> {
    if (!userId) {
      throw new UnauthorizedError('Authentication required', ERROR_CODES.UNAUTHENTICATED);
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
      throw new ValidationError('limit must be an integer between 1 and 50');
    }

    const page = await this.savedRepo.listByUser(userId, cursor, limit);
    return {
      items: page.items.map((row) => toListingSummary(row)),
      nextCursor: page.nextCursor,
    };
  }
}

export const savedService = new SavedService();
