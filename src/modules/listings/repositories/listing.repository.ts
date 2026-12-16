import {
  and,
  arrayContains,
  asc,
  desc,
  eq,
  gte,
  ilike,
  inArray,
  isNull,
  lte,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import { db, type DbOrTx } from '../../../db/index.js';
import { listings, type Listing } from '../../../db/schema/listings.js';
import { ValidationError } from '../../../shared/errors/index.js';
import { buildPage, decodeCursor, type Page } from '../../../shared/utils/pagination.js';
import type { ListingSearchFilters, ListingSort } from '../dtos/listing.dto.js';

export interface NearbyListing extends Listing {
  distanceMeters: number;
}

export function escapeIlikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, (char) => `\\${char}`);
}

function buildFilterConditions(filters: ListingSearchFilters): SQL[] {
  const conditions: SQL[] = [eq(listings.status, 'published'), isNull(listings.deletedAt)];

  if (filters.q !== undefined && filters.q.trim().length > 0) {
    const escaped = `%${escapeIlikePattern(filters.q.trim())}%`;
    const textMatch = or(
      ilike(listings.title, escaped),
      ilike(listings.description, escaped),
      ilike(listings.addressText, escaped),
    );
    if (textMatch) {
      conditions.push(textMatch);
    }
  }

  if (filters.district !== undefined && filters.district.trim().length > 0) {
    conditions.push(eq(listings.district, filters.district.trim()));
  }

  if (filters.sector !== undefined && filters.sector.trim().length > 0) {
    conditions.push(eq(listings.sector, filters.sector.trim()));
  }

  if (filters.listingType !== undefined) {
    conditions.push(eq(listings.listingType, filters.listingType));
  }

  if (filters.propertyType !== undefined) {
    conditions.push(eq(listings.propertyType, filters.propertyType));
  }

  if (filters.minPriceRwf !== undefined) {
    conditions.push(gte(listings.priceRwf, filters.minPriceRwf));
  }

  if (filters.maxPriceRwf !== undefined) {
    conditions.push(lte(listings.priceRwf, filters.maxPriceRwf));
  }

  if (filters.minBedrooms !== undefined) {
    conditions.push(gte(listings.bedrooms, filters.minBedrooms));
  }

  if (filters.amenities !== undefined && filters.amenities.length > 0) {
    conditions.push(arrayContains(listings.amenities, filters.amenities));
  }

  if (filters.propertyTypes !== undefined && filters.propertyTypes.length > 0) {
    conditions.push(inArray(listings.propertyType, filters.propertyTypes));
  } else if (filters.propertyType !== undefined) {
    conditions.push(eq(listings.propertyType, filters.propertyType));
  }

  if (filters.minBathrooms !== undefined) {
    conditions.push(gte(listings.bathrooms, filters.minBathrooms));
  }

  if (filters.minAreaSqm !== undefined) {
    conditions.push(sql`${listings.areaSqm}::numeric >= ${filters.minAreaSqm}`);
  }

  if (filters.maxAreaSqm !== undefined) {
    conditions.push(sql`${listings.areaSqm}::numeric <= ${filters.maxAreaSqm}`);
  }

  return conditions;
}

export class ListingRepository {
  public async search(
    filters: ListingSearchFilters = {},
    sort: ListingSort = 'newest',
    cursor?: string,
    limit = 20,
    executor: DbOrTx = db,
  ): Promise<Page<Listing>> {
    const conditions = buildFilterConditions(filters);

    if (cursor !== undefined) {
      const decoded = decodeCursor(cursor);

      if (sort === 'newest') {
        if (typeof decoded.sortValue !== 'string') {
          throw new ValidationError('Invalid cursor sortValue for newest sort');
        }
        const cursorDate = new Date(decoded.sortValue);
        if (Number.isNaN(cursorDate.getTime())) {
          throw new ValidationError('Invalid timestamp in pagination cursor');
        }
        const keysetClause = or(
          sql`${listings.publishedAt} < ${cursorDate.toISOString()}::timestamptz`,
          and(
            sql`${listings.publishedAt} = ${cursorDate.toISOString()}::timestamptz`,
            sql`${listings.id} > ${decoded.id}::uuid`,
          ),
        );
        if (keysetClause) {
          conditions.push(keysetClause);
        }
      } else if (sort === 'price_asc') {
        if (typeof decoded.sortValue !== 'number') {
          throw new ValidationError('Invalid cursor sortValue for price_asc sort');
        }
        const keysetClause = or(
          sql`${listings.priceRwf} > ${decoded.sortValue}`,
          and(
            sql`${listings.priceRwf} = ${decoded.sortValue}`,
            sql`${listings.id} > ${decoded.id}::uuid`,
          ),
        );
        if (keysetClause) {
          conditions.push(keysetClause);
        }
      } else {
        if (typeof decoded.sortValue !== 'number') {
          throw new ValidationError('Invalid cursor sortValue for price_desc sort');
        }
        const keysetClause = or(
          sql`${listings.priceRwf} < ${decoded.sortValue}`,
          and(
            sql`${listings.priceRwf} = ${decoded.sortValue}`,
            sql`${listings.id} > ${decoded.id}::uuid`,
          ),
        );
        if (keysetClause) {
          conditions.push(keysetClause);
        }
      }
    }

    const orderByClauses =
      sort === 'price_asc'
        ? [asc(listings.priceRwf), asc(listings.id)]
        : sort === 'price_desc'
          ? [desc(listings.priceRwf), asc(listings.id)]
          : [desc(listings.publishedAt), asc(listings.id)];

    const rows = await executor
      .select()
      .from(listings)
      .where(and(...conditions))
      .orderBy(...orderByClauses)
      .limit(limit + 1);

    return buildPage(rows, limit, (item) => ({
      sortValue:
        sort === 'newest' ? (item.publishedAt ?? item.createdAt).toISOString() : item.priceRwf,
      id: item.id,
    }));
  }

  public async nearby(
    lat: number,
    lng: number,
    radiusMeters: number,
    filters: ListingSearchFilters = {},
    cursor?: string,
    limit = 20,
    executor: DbOrTx = db,
  ): Promise<Page<NearbyListing>> {
    const originPoint = sql`ST_SetSRID(ST_MakePoint(${lng}, ${lat}), 4326)::geography`;
    const distanceExpr = sql<number>`ST_Distance(${listings.location}, ${originPoint})::double precision`;

    const conditions = [
      ...buildFilterConditions(filters),
      sql`ST_DWithin(${listings.location}, ${originPoint}, ${radiusMeters})`,
    ];

    if (cursor !== undefined) {
      const decoded = decodeCursor(cursor);
      if (typeof decoded.sortValue !== 'number') {
        throw new ValidationError('Invalid distance cursor sortValue for nearby search');
      }
      const keysetClause = or(
        sql`ST_Distance(${listings.location}, ${originPoint}) > ${decoded.sortValue}`,
        and(
          sql`ST_Distance(${listings.location}, ${originPoint}) = ${decoded.sortValue}`,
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
        distanceMeters: distanceExpr,
      })
      .from(listings)
      .where(and(...conditions))
      .orderBy(sql`${listings.location} <-> ${originPoint}`, asc(listings.id))
      .limit(limit + 1);

    const mapped: NearbyListing[] = rows.map((row) => ({
      ...row.listing,
      distanceMeters: row.distanceMeters,
    }));

    return buildPage(mapped, limit, (item) => ({
      sortValue: item.distanceMeters,
      id: item.id,
    }));
  }
}

export const listingRepository = new ListingRepository();
