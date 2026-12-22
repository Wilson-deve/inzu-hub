import { sql } from 'drizzle-orm';
import { db, type DbOrTx } from '../../../db/index.js';
import type { Listing } from '../../../db/schema/listings.js';

export type DuplicateCandidateInput = Pick<
  Listing,
  'id' | 'title' | 'listingType' | 'priceRwf' | 'addressText' | 'location'
>;

/**
 * Normalizes a Rwandan property address for duplicate matching:
 * 1. Lowercases
 * 2. Strips punctuation (keeps letters, digits, and spaces)
 * 3. Removes standalone stop-words `"kigali"` and `"rwanda"`
 * 4. Collapses repeated whitespace into single spaces and trims
 */
export function normalizeAddress(address: string): string {
  return address
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\b(?:kigali|rwanda)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export class DuplicateCheckService {
  /**
   * LST-09: Searches active (`pending_review` or `published`, non-deleted) listings across any tenant
   * for a probable duplicate matching all of:
   * - Different listing ID (`id <> listing.id`)
   * - Within 50 meters (`ST_DWithin(location, point, 50)`)
   * - Same `listingType` (`rent` or `sale`)
   * - Price within ±10% (`price_rwf BETWEEN 0.9 * price AND 1.1 * price`)
   * - Either identical normalized address OR `pg_trgm` `similarity(title, ...) > 0.6`
   */
  public async findPossibleDuplicate(
    listing: DuplicateCandidateInput,
    executor: DbOrTx = db,
  ): Promise<{ id: string } | null> {
    const normalizedTargetAddress = normalizeAddress(listing.addressText);
    const minPrice = Math.floor(listing.priceRwf * 0.9);
    const maxPrice = Math.ceil(listing.priceRwf * 1.1);

    const result = await executor.execute(sql`
      SELECT
        id,
        address_text,
        similarity(lower(title), lower(${listing.title})) AS title_sim
      FROM listings
      WHERE id <> ${listing.id}::uuid
        AND deleted_at IS NULL
        AND status IN ('pending_review', 'published')
        AND listing_type = ${listing.listingType}
        AND price_rwf BETWEEN ${minPrice} AND ${maxPrice}
        AND ST_DWithin(
          location,
          ST_SetSRID(ST_MakePoint(${listing.location.lng}, ${listing.location.lat}), 4326)::geography,
          50
        )
      ORDER BY similarity(lower(title), lower(${listing.title})) DESC, created_at ASC
      LIMIT 25
    `);

    const rows = result.rows as Array<{
      id: string;
      address_text: string;
      title_sim: number | string;
    }>;

    for (const row of rows) {
      const candidateNormalizedAddr = normalizeAddress(row.address_text);
      const sameNormalizedAddress =
        normalizedTargetAddress.length > 0 && candidateNormalizedAddr === normalizedTargetAddress;

      const titleSimilarity = Number(row.title_sim);
      const similarTitle = Number.isFinite(titleSimilarity) && titleSimilarity > 0.6;

      if (sameNormalizedAddress || similarTitle) {
        return { id: row.id };
      }
    }

    return null;
  }
}

export const duplicateCheckService = new DuplicateCheckService();
