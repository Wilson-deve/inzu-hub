import { createHash } from 'node:crypto';
import { env } from '../../../config/env.js';
import type { Listing } from '../../../db/schema/listings.js';
import {
  AMENITIES,
  DISTRICTS,
  isWithinRwandaBounds,
  type Amenity,
  type District,
} from '../../../shared/constants/rwanda.js';
import { ValidationError } from '../../../shared/errors/index.js';
import type { Page } from '../../../shared/utils/pagination.js';
import type {
  ListingSearchFilters,
  ListingSummary,
  NearbyListingsQuery,
  PropertyType,
  SearchListingsQuery,
} from '../dtos/listing.dto.js';
import { ListingRepository, type NearbyListing } from '../repositories/listing.repository.js';
import { cacheGet, cacheSet, getListingsCacheVersion } from '../../../shared/cache/redis.js';

export type ListingRowWithThumb = (Listing | NearbyListing) & {
  thumbKey?: string | null;
};

const VALID_PROPERTY_TYPES: readonly PropertyType[] = [
  'house',
  'apartment',
  'room',
  'land',
  'commercial',
];

const SEARCH_CACHE_TTL_SECONDS = 60;

function sha1NormalizedPayload(payload: Record<string, unknown>): string {
  const sortedKeys = Object.keys(payload).sort();
  const canonical: Record<string, unknown> = {};
  for (const key of sortedKeys) {
    const val = payload[key];
    if (val !== undefined) {
      canonical[key] = Array.isArray(val) ? [...(val as unknown[])].sort() : val;
    }
  }
  return createHash('sha1').update(JSON.stringify(canonical), 'utf8').digest('hex');
}

function roundToDecimals(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function parseCsv(raw?: string): string[] | undefined {
  if (!raw || raw.trim().length === 0) {
    return undefined;
  }
  const items = raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);

  return items.length > 0 ? items : undefined;
}

function parsePropertyTypes(raw?: string): PropertyType[] | undefined {
  const items = parseCsv(raw);
  if (!items) {
    return undefined;
  }

  const invalid = items.filter((item) => !VALID_PROPERTY_TYPES.includes(item as PropertyType));
  if (invalid.length > 0) {
    throw new ValidationError(`Invalid propertyType: ${invalid.join(', ')}`);
  }

  return items as PropertyType[];
}

function parseAmenities(raw?: string): string[] | undefined {
  const items = parseCsv(raw);
  if (!items) {
    return undefined;
  }

  const invalid = items.filter((item) => !AMENITIES.includes(item as Amenity));
  if (invalid.length > 0) {
    throw new ValidationError(`Invalid amenities: ${invalid.join(', ')}`);
  }

  return items;
}

function buildThumbnailUrl(thumbKey?: string | null): string | null {
  if (!thumbKey) {
    return null;
  }
  const base = env.S3_ENDPOINT.replace(/\/+$/, '');
  return `${base}/${env.S3_BUCKET}/${thumbKey.replace(/^\/+/, '')}`;
}

export function toListingSummary(row: ListingRowWithThumb): ListingSummary {
  return {
    id: row.id,
    title: row.title,
    listingType: row.listingType,
    propertyType: row.propertyType,
    priceRwf: row.priceRwf,
    bedrooms: row.bedrooms,
    bathrooms: row.bathrooms,
    areaSqm: row.areaSqm,
    district: row.district,
    sector: row.sector,
    amenities: row.amenities,
    status: row.status,
    thumbnailUrl: buildThumbnailUrl(row.thumbKey),
    publishedAt: row.publishedAt ? row.publishedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    ...('distanceMeters' in row && typeof row.distanceMeters === 'number'
      ? { distanceMeters: Math.round(row.distanceMeters) }
      : {}),
  };
}

export class SearchService {
  constructor(private readonly repo: ListingRepository = new ListingRepository()) {}

  private validateCommonFilters(filters: ListingSearchFilters, limit: number): void {
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
      throw new ValidationError('limit must be an integer between 1 and 50');
    }

    if (
      filters.minPriceRwf !== undefined &&
      filters.maxPriceRwf !== undefined &&
      filters.minPriceRwf > filters.maxPriceRwf
    ) {
      throw new ValidationError('minPrice must be less than or equal to maxPrice');
    }

    if (
      filters.minAreaSqm !== undefined &&
      filters.maxAreaSqm !== undefined &&
      filters.minAreaSqm > filters.maxAreaSqm
    ) {
      throw new ValidationError('minArea must be less than or equal to maxArea');
    }

    if (filters.district !== undefined && !DISTRICTS.includes(filters.district as District)) {
      throw new ValidationError(`Invalid district: ${filters.district}`);
    }

    if (filters.sector !== undefined && filters.sector.trim().length > 60) {
      throw new ValidationError('sector must be 60 characters or fewer');
    }

    if (filters.q !== undefined && filters.q.trim().length > 0 && filters.q.trim().length < 3) {
      throw new ValidationError('q must be at least 3 characters long');
    }
  }

  public async search(query: SearchListingsQuery = {}): Promise<Page<ListingSummary>> {
    const limit = query.limit ?? 20;
    const sort = query.sort ?? 'newest';
    const parsedPropertyTypes = parsePropertyTypes(query.propertyType);
    const parsedAmenities = parseAmenities(query.amenities);

    const filters: ListingSearchFilters = {
      ...(query.q !== undefined ? { q: query.q } : {}),
      ...(query.district !== undefined ? { district: query.district } : {}),
      ...(query.sector !== undefined ? { sector: query.sector } : {}),
      ...(query.listingType !== undefined ? { listingType: query.listingType } : {}),
      ...(parsedPropertyTypes !== undefined ? { propertyTypes: parsedPropertyTypes } : {}),
      ...(query.minPrice !== undefined ? { minPriceRwf: query.minPrice } : {}),
      ...(query.maxPrice !== undefined ? { maxPriceRwf: query.maxPrice } : {}),
      ...(query.minBedrooms !== undefined ? { minBedrooms: query.minBedrooms } : {}),
      ...(query.minBathrooms !== undefined ? { minBathrooms: query.minBathrooms } : {}),
      ...(query.minArea !== undefined ? { minAreaSqm: query.minArea } : {}),
      ...(query.maxArea !== undefined ? { maxAreaSqm: query.maxArea } : {}),
      ...(parsedAmenities !== undefined ? { amenities: parsedAmenities } : {}),
    };

    this.validateCommonFilters(filters, limit);

    const version = await getListingsCacheVersion();
    const digest = sha1NormalizedPayload({
      ...filters,
      ...(filters.q !== undefined ? { q: filters.q.trim().toLowerCase() } : {}),
      ...(filters.sector !== undefined ? { sector: filters.sector.trim().toLowerCase() } : {}),
      sort,
      cursor: query.cursor,
      limit,
    });
    const cacheKey = `listings:search:${version}:${digest}`;

    const cached = await cacheGet<Page<ListingSummary>>(cacheKey);
    if (cached !== null) {
      return cached;
    }

    const page = await this.repo.search(filters, sort, query.cursor, limit);
    const response: Page<ListingSummary> = {
      items: page.items.map((row) => toListingSummary(row)),
      nextCursor: page.nextCursor,
    };

    await cacheSet(cacheKey, response, SEARCH_CACHE_TTL_SECONDS);
    return response;
  }

  public async nearby(query: NearbyListingsQuery): Promise<Page<ListingSummary>> {
    const limit = query.limit ?? 20;
    const radiusKm = query.radiusKm ?? 3;
    const parsedPropertyTypes = parsePropertyTypes(query.propertyType);

    const filters: ListingSearchFilters = {
      ...(query.listingType !== undefined ? { listingType: query.listingType } : {}),
      ...(parsedPropertyTypes !== undefined ? { propertyTypes: parsedPropertyTypes } : {}),
      ...(query.minPrice !== undefined ? { minPriceRwf: query.minPrice } : {}),
      ...(query.maxPrice !== undefined ? { maxPriceRwf: query.maxPrice } : {}),
      ...(query.minBedrooms !== undefined ? { minBedrooms: query.minBedrooms } : {}),
    };

    this.validateCommonFilters(filters, limit);

    if (!Number.isFinite(radiusKm) || radiusKm < 0.1 || radiusKm > 20) {
      throw new ValidationError('radiusKm must be between 0.1 and 20');
    }

    if (!isWithinRwandaBounds(query.lat, query.lng)) {
      throw new ValidationError('Coordinates must fall within Rwanda bounds');
    }

    // Round coordinates to 3 decimals (~110m grid) and radiusKm to 1 decimal for cache key
    const roundedLat = roundToDecimals(query.lat, 3);
    const roundedLng = roundToDecimals(query.lng, 3);
    const roundedRadiusKm = roundToDecimals(radiusKm, 1);

    const version = await getListingsCacheVersion();
    const digest = sha1NormalizedPayload({
      lat: roundedLat,
      lng: roundedLng,
      radiusKm: roundedRadiusKm,
      ...filters,
      cursor: query.cursor,
      limit,
    });
    const cacheKey = `listings:nearby:${version}:${digest}`;

    const cached = await cacheGet<Page<ListingSummary>>(cacheKey);
    if (cached !== null) {
      return cached;
    }

    const radiusMeters = Math.round(radiusKm * 1000);
    const page = await this.repo.nearby(
      query.lat,
      query.lng,
      radiusMeters,
      filters,
      query.cursor,
      limit,
    );

    const response: Page<ListingSummary> = {
      items: page.items.map((row) => toListingSummary(row)),
      nextCursor: page.nextCursor,
    };

    await cacheSet(cacheKey, response, SEARCH_CACHE_TTL_SECONDS);
    return response;
  }
}

export const searchService = new SearchService();
