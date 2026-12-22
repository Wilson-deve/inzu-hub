import { and, asc, eq, sql } from 'drizzle-orm';
import { db, type DbOrTx } from '../../../db/index.js';
import { listingMedia, type ListingMedia, type NewListingMedia } from '../../../db/schema/media.js';

export class MediaRepository {
  public async insert(data: NewListingMedia, executor: DbOrTx = db): Promise<ListingMedia> {
    const [created] = await executor.insert(listingMedia).values(data).returning();
    if (!created) {
      throw new Error('Failed to insert listing media record');
    }
    return { ...created };
  }

  public async findByIdAndListing(
    mediaId: string,
    listingId: string,
    executor: DbOrTx = db,
  ): Promise<ListingMedia | null> {
    const [found] = await executor
      .select()
      .from(listingMedia)
      .where(and(eq(listingMedia.id, mediaId), eq(listingMedia.listingId, listingId)))
      .limit(1);

    return found ? { ...found } : null;
  }

  public async listByListing(listingId: string, executor: DbOrTx = db): Promise<ListingMedia[]> {
    const rows = await executor
      .select()
      .from(listingMedia)
      .where(eq(listingMedia.listingId, listingId))
      .orderBy(asc(listingMedia.position), asc(listingMedia.createdAt));

    return rows.map((r) => ({ ...r }));
  }

  public async countByListing(listingId: string, executor: DbOrTx = db): Promise<number> {
    const [row] = await executor
      .select({ count: sql<number>`count(*)::int` })
      .from(listingMedia)
      .where(eq(listingMedia.listingId, listingId));

    return row?.count ?? 0;
  }

  public async countReadyByListing(listingId: string, executor: DbOrTx = db): Promise<number> {
    const [row] = await executor
      .select({ count: sql<number>`count(*)::int` })
      .from(listingMedia)
      .where(and(eq(listingMedia.listingId, listingId), eq(listingMedia.status, 'ready')));

    return row?.count ?? 0;
  }

  public async update(
    mediaId: string,
    patch: Partial<
      Pick<ListingMedia, 'status' | 'thumbKey' | 'position' | 'contentHash' | 'width' | 'height'>
    >,
    executor: DbOrTx = db,
  ): Promise<ListingMedia | null> {
    const [updated] = await executor
      .update(listingMedia)
      .set(patch)
      .where(eq(listingMedia.id, mediaId))
      .returning();

    return updated ? { ...updated } : null;
  }

  public async deleteById(mediaId: string, executor: DbOrTx = db): Promise<boolean> {
    const [deleted] = await executor
      .delete(listingMedia)
      .where(eq(listingMedia.id, mediaId))
      .returning({ id: listingMedia.id });

    return deleted !== undefined;
  }
}

export const mediaRepository = new MediaRepository();
