import { and, asc, eq, isNull, or, sql } from 'drizzle-orm';
import { db, type DbOrTx } from '../../../db/index.js';
import { tenants } from '../../../db/schema/agencies.js';
import {
  listingReviews,
  listings,
  type Listing,
  type ListingReview,
  type NewListingReview,
} from '../../../db/schema/listings.js';
import { ValidationError } from '../../../shared/errors/index.js';
import { buildPage, decodeCursor, type Page } from '../../../shared/utils/pagination.js';
import type { ListingStatus } from '../index.js';

export interface AdminListingQueueFilters {
  status?: ListingStatus;
  tenantId?: string;
}

export interface PendingListingQueueItem {
  listing: Listing;
  tenantName: string;
  tenantVerifiedAt: Date | null;
}

export class ListingReviewRepository {
  /**
   * Lists non-deleted listings filtered by status (default `pending_review`) and optional tenantId,
   * ordered oldest-first (FIFO moderation queue) with keyset cursor pagination.
   */
  public async listQueue(
    filters: AdminListingQueueFilters = {},
    cursor?: string,
    limit = 20,
    executor: DbOrTx = db,
  ): Promise<Page<PendingListingQueueItem>> {
    const statusFilter = filters.status ?? 'pending_review';
    const conditions = [
      eq(listings.status, statusFilter),
      isNull(listings.deletedAt),
      ...(filters.tenantId !== undefined ? [eq(listings.tenantId, filters.tenantId)] : []),
    ];

    if (cursor !== undefined) {
      const decoded = decodeCursor(cursor);
      if (typeof decoded.sortValue !== 'string') {
        throw new ValidationError('Invalid cursor sortValue for moderation queue');
      }
      const cursorDate = new Date(decoded.sortValue);
      if (Number.isNaN(cursorDate.getTime())) {
        throw new ValidationError('Invalid timestamp in pagination cursor');
      }

      const keysetClause = or(
        sql`${listings.updatedAt} > ${cursorDate.toISOString()}::timestamptz`,
        and(
          sql`${listings.updatedAt} = ${cursorDate.toISOString()}::timestamptz`,
          sql`${listings.id} > ${decoded.id}::uuid`,
        ),
      );
      if (keysetClause) {
        conditions.push(keysetClause);
      }
    }

    const rows = await executor
      .select({
        listing: listings,
        tenantName: tenants.name,
        tenantVerifiedAt: tenants.verifiedAt,
      })
      .from(listings)
      .innerJoin(tenants, eq(listings.tenantId, tenants.id))
      .where(and(...conditions))
      .orderBy(asc(listings.updatedAt), asc(listings.id))
      .limit(limit + 1);

    const mapped: PendingListingQueueItem[] = rows.map((row) => ({
      listing: { ...row.listing },
      tenantName: row.tenantName,
      tenantVerifiedAt: row.tenantVerifiedAt,
    }));

    return buildPage(mapped, limit, (item) => ({
      sortValue: item.listing.updatedAt.toISOString(),
      id: item.listing.id,
    }));
  }

  /**
   * Fetches a non-deleted listing by ID for moderation review.
   */
  public async findListingById(id: string, executor: DbOrTx = db): Promise<Listing | null> {
    const [found] = await executor
      .select()
      .from(listings)
      .where(and(eq(listings.id, id), isNull(listings.deletedAt)))
      .limit(1);

    return found ? { ...found } : null;
  }

  /**
   * Updates a listing's status (and sets `publishedAt` when approved) inside a transaction.
   */
  public async updateStatus(
    id: string,
    status: 'published' | 'rejected',
    publishedAt: Date | null,
    executor: DbOrTx = db,
  ): Promise<Listing | null> {
    const now = new Date();
    const [updated] = await executor
      .update(listings)
      .set({
        status,
        ...(publishedAt !== null ? { publishedAt } : {}),
        updatedAt: now,
      })
      .where(and(eq(listings.id, id), isNull(listings.deletedAt)))
      .returning();

    return updated ? { ...updated } : null;
  }

  /**
   * Inserts a moderation decision row into `listing_reviews`.
   */
  public async insertReview(data: NewListingReview, executor: DbOrTx = db): Promise<ListingReview> {
    const [created] = await executor.insert(listingReviews).values(data).returning();
    if (!created) {
      throw new Error('Failed to insert listing review record');
    }
    return { ...created };
  }
}

export const listingReviewRepository = new ListingReviewRepository();
