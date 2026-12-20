import { db, type DbOrTx } from '../../../db/index.js';
import type { ListingReview } from '../../../db/schema/listings.js';
import { invalidateListingsSearchCache } from '../../../shared/cache/redis.js';
import { getContext } from '../../../shared/context/request-context.js';
import {
  ConflictError,
  ERROR_CODES,
  NotFoundError,
  UnauthorizedError,
  ValidationError,
} from '../../../shared/errors/index.js';
import type { Page } from '../../../shared/utils/pagination.js';
import { auditService } from '../../identity/index.js';
import { InvalidTransitionError, transition } from '../domain/listing.state-machine.js';
import type { ListingResponse, ListingStatus } from '../dtos/listing.dto.js';
import {
  ListingReviewRepository,
  type PendingListingQueueItem,
} from '../repositories/listing-review.repository.js';
import { toListingResponse } from './listing.service.js';

export type TransactionRunner = <T>(fn: (tx: DbOrTx) => Promise<T>) => Promise<T>;

export interface ModerationQueueItemDto extends ListingResponse {
  tenant: {
    id: string;
    name: string;
    verified: boolean;
  };
}

export interface ListingReviewDecisionResponse {
  listing: ListingResponse;
  review: {
    id: string;
    listingId: string;
    reviewerId: string;
    decision: 'approved' | 'rejected';
    reason: string | null;
    createdAt: string;
  };
}

function mapQueueItem(item: PendingListingQueueItem): ModerationQueueItemDto {
  const base = toListingResponse(item.listing);
  return {
    ...base,
    tenant: {
      id: item.listing.tenantId,
      name: item.tenantName,
      verified: item.tenantVerifiedAt !== null,
    },
  };
}

function mapReview(review: ListingReview): ListingReviewDecisionResponse['review'] {
  return {
    id: review.id,
    listingId: review.listingId,
    reviewerId: review.reviewerId,
    decision: review.decision,
    reason: review.reason,
    createdAt: review.createdAt.toISOString(),
  };
}

export class ListingReviewService {
  constructor(
    private readonly reviewRepo: ListingReviewRepository = new ListingReviewRepository(),
    private readonly runInTransaction: TransactionRunner = <T>(fn: (tx: DbOrTx) => Promise<T>) =>
      db.transaction(fn),
  ) {}

  private requireReviewerId(): string {
    const ctx = getContext();
    if (!ctx?.userId) {
      throw new UnauthorizedError('Authentication required', ERROR_CODES.UNAUTHENTICATED);
    }
    return ctx.userId;
  }

  /**
   * Lists listings filtered by status (default `pending_review`) and optional tenantId
   * for platform admin moderation.
   */
  public async queue(
    query: {
      status?: string;
      tenantId?: string;
      cursor?: string;
      limit?: number;
    } = {},
  ): Promise<Page<ModerationQueueItemDto>> {
    const limit = query.limit ?? 20;
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
      throw new ValidationError('limit must be an integer between 1 and 50');
    }

    const filters = {
      status: query.status as ListingStatus | undefined,
      tenantId: query.tenantId,
    };

    const page = await this.reviewRepo.listQueue(filters, query.cursor, limit);
    return {
      items: page.items.map(mapQueueItem),
      nextCursor: page.nextCursor,
    };
  }

  /**
   * Approves a `pending_review` listing (`pending_review -> published`),
   * records `listing_reviews`, and writes an `audit_log` entry in one transaction.
   */
  public async approve(
    listingId: string,
    optionalNote?: string,
  ): Promise<ListingReviewDecisionResponse> {
    const reviewerId = this.requireReviewerId();

    const trimmedNote =
      optionalNote !== undefined && optionalNote.trim().length > 0 ? optionalNote.trim() : null;

    if (trimmedNote !== null && trimmedNote.length > 300) {
      throw new ValidationError('Approval note must be 300 characters or fewer');
    }

    return this.runInTransaction(async (tx) => {
      const existing = await this.reviewRepo.findListingById(listingId, tx);
      if (!existing) {
        throw new NotFoundError(`Listing ${listingId} not found`, ERROR_CODES.NOT_FOUND, {
          listingId,
        });
      }

      let nextStatus: 'published';
      try {
        const transitioned = transition(existing.status, 'APPROVE');
        if (transitioned !== 'published') {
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
            event: 'APPROVE',
          });
        }
        throw err;
      }

      const publishedAt = existing.publishedAt ?? new Date();
      const updatedListing = await this.reviewRepo.updateStatus(
        listingId,
        nextStatus,
        publishedAt,
        tx,
      );
      if (!updatedListing) {
        throw new NotFoundError(`Listing ${listingId} not found`, ERROR_CODES.NOT_FOUND, {
          listingId,
        });
      }

      const review = await this.reviewRepo.insertReview(
        {
          listingId,
          reviewerId,
          decision: 'approved',
          reason: trimmedNote,
        },
        tx,
      );

      await auditService.record(
        {
          action: 'listing.approved',
          entityType: 'listing',
          entityId: listingId,
          actorId: reviewerId,
          tenantId: existing.tenantId,
          metadata: {
            reviewId: review.id,
            previousStatus: existing.status,
            nextStatus,
            ...(trimmedNote !== null ? { note: trimmedNote } : {}),
          },
        },
        tx,
      );

      const response = {
        listing: toListingResponse(updatedListing),
        review: mapReview(review),
      };

      // Invalidate search cache after approving (pending_review -> published)
      await invalidateListingsSearchCache();

      return response;
    });
  }

  /**
   * Rejects a `pending_review` listing (`pending_review -> rejected`),
   * requiring a reason of 10-500 characters, and writes `listing_reviews` + `audit_log` in one transaction.
   */
  public async reject(listingId: string, reason: string): Promise<ListingReviewDecisionResponse> {
    const reviewerId = this.requireReviewerId();

    const trimmedReason = typeof reason === 'string' ? reason.trim() : '';
    if (trimmedReason.length < 10 || trimmedReason.length > 500) {
      throw new ValidationError('Rejection reason must be between 10 and 500 characters');
    }

    return this.runInTransaction(async (tx) => {
      const existing = await this.reviewRepo.findListingById(listingId, tx);
      if (!existing) {
        throw new NotFoundError(`Listing ${listingId} not found`, ERROR_CODES.NOT_FOUND, {
          listingId,
        });
      }

      let nextStatus: 'rejected';
      try {
        const transitioned = transition(existing.status, 'REJECT');
        if (transitioned !== 'rejected') {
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
            event: 'REJECT',
          });
        }
        throw err;
      }

      const updatedListing = await this.reviewRepo.updateStatus(listingId, nextStatus, null, tx);
      if (!updatedListing) {
        throw new NotFoundError(`Listing ${listingId} not found`, ERROR_CODES.NOT_FOUND, {
          listingId,
        });
      }

      const review = await this.reviewRepo.insertReview(
        {
          listingId,
          reviewerId,
          decision: 'rejected',
          reason: trimmedReason,
        },
        tx,
      );

      await auditService.record(
        {
          action: 'listing.rejected',
          entityType: 'listing',
          entityId: listingId,
          actorId: reviewerId,
          tenantId: existing.tenantId,
          metadata: {
            reviewId: review.id,
            previousStatus: existing.status,
            nextStatus,
            reason: trimmedReason,
          },
        },
        tx,
      );

      return {
        listing: toListingResponse(updatedListing),
        review: mapReview(review),
      };
    });
  }
}

export const listingReviewService = new ListingReviewService();
