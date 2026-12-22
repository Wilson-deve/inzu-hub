import { and, asc, desc, eq, isNull, or, sql } from 'drizzle-orm';
import { db, type DbOrTx } from '../../../db/index.js';
import { listings, savedListings } from '../../../db/schema/listings.js';
import { listingMedia } from '../../../db/schema/media.js';
import { ValidationError } from '../../../shared/errors/index.js';
import { buildPage, decodeCursor, type Page } from '../../../shared/utils/pagination.js';
import type { ListingRowWithThumb } from '../services/search.service.js';

export type SavedListingRow = ListingRowWithThumb & {
  savedAt: Date;
};

export class SavedRepository {
  /**
   * Idempotently saves a listing for a user (`INSERT ... ON CONFLICT DO NOTHING`).
   */
  public async save(userId: string, listingId: string, executor: DbOrTx = db): Promise<void> {
    await executor
      .insert(savedListings)
      .values({ userId, listingId })
      .onConflictDoNothing({ target: [savedListings.userId, savedListings.listingId] });
  }

  /**
   * Idempotently removes a saved listing (`DELETE ... WHERE user_id = $1 AND listing_id = $2`).
   */
  public async unsave(userId: string, listingId: string, executor: DbOrTx = db): Promise<void> {
    await executor
      .delete(savedListings)
      .where(and(eq(savedListings.userId, userId), eq(savedListings.listingId, listingId)));
  }

  /**
   * Lists a user's saved published listings ordered newest-saved first (`saved_listings.created_at DESC`)
   * with keyset cursor pagination.
   */
  public async listByUser(
    userId: string,
    cursor?: string,
    limit = 20,
    executor: DbOrTx = db,
  ): Promise<Page<SavedListingRow>> {
    const conditions = [
      eq(savedListings.userId, userId),
      eq(listings.status, 'published'),
      isNull(listings.deletedAt),
    ];

    if (cursor !== undefined) {
      const decoded = decodeCursor(cursor);
      if (typeof decoded.sortValue !== 'string') {
        throw new ValidationError('Invalid cursor sortValue for saved listings');
      }
      const cursorDate = new Date(decoded.sortValue);
      if (Number.isNaN(cursorDate.getTime())) {
        throw new ValidationError('Invalid timestamp in pagination cursor');
      }

      const keysetClause = or(
        sql`${savedListings.createdAt} < ${cursorDate.toISOString()}::timestamptz`,
        and(
          sql`${savedListings.createdAt} = ${cursorDate.toISOString()}::timestamptz`,
          sql`${savedListings.listingId} > ${decoded.id}::uuid`,
        ),
      );
      if (keysetClause) {
        conditions.push(keysetClause);
      }
    }

    const rows = await executor
      .select({
        listing: listings,
        savedAt: savedListings.createdAt,
        thumbKey: listingMedia.thumbKey,
      })
      .from(savedListings)
      .innerJoin(listings, eq(savedListings.listingId, listings.id))
      .leftJoin(
        listingMedia,
        and(
          eq(listingMedia.listingId, listings.id),
          eq(listingMedia.position, 0),
          eq(listingMedia.status, 'ready'),
        ),
      )
      .where(and(...conditions))
      .orderBy(desc(savedListings.createdAt), asc(savedListings.listingId))
      .limit(limit + 1);

    const mapped: SavedListingRow[] = rows.map((row) => ({
      ...row.listing,
      savedAt: row.savedAt,
      thumbKey: row.thumbKey,
    }));

    return buildPage(mapped, limit, (item) => ({
      sortValue: item.savedAt.toISOString(),
      id: item.id,
    }));
  }
}

export const savedRepository = new SavedRepository();
