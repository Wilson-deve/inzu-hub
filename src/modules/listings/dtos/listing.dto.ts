export type ListingType = 'rent' | 'sale';
export type PropertyType = 'house' | 'apartment' | 'room' | 'land' | 'commercial';
export type ListingStatus =
  'draft' | 'pending_review' | 'published' | 'rejected' | 'closed' | 'archived';
export type ListingSort = 'newest' | 'price_asc' | 'price_desc';
export type CloseListingReason = 'rented' | 'sold' | 'withdrawn';

export interface SubmitListingRequest {
  confirmDuplicate?: boolean;
}

export interface CloseListingRequest {
  reason: CloseListingReason;
}

export interface GeoLocationDto {
  /**
   * @minimum -2.9
   * @maximum -1.0
   */
  lat: number;
  /**
   * @minimum 28.8
   * @maximum 30.9
   */
  lng: number;
}

export interface CreateListingRequest {
  /**
   * @minLength 5
   * @maxLength 120
   */
  title: string;
  /**
   * @minLength 20
   * @maxLength 5000
   */
  description: string;
  listingType: ListingType;
  propertyType: PropertyType;
  /**
   * Whole RWF (no minor unit)
   * @isInt
   * @minimum 1
   * @maximum 100000000000
   */
  priceRwf: number;
  /**
   * @isInt
   * @minimum 0
   * @maximum 20
   */
  bedrooms?: number | null;
  /**
   * @isInt
   * @minimum 0
   * @maximum 20
   */
  bathrooms?: number | null;
  /**
   * @minimum 1
   * @maximum 1000000
   */
  areaSqm?: number | null;
  district: string;
  /**
   * @maxLength 60
   */
  sector?: string | null;
  /**
   * @minLength 5
   * @maxLength 200
   */
  addressText: string;
  /**
   * @minimum -2.9
   * @maximum -1.0
   */
  lat: number;
  /**
   * @minimum 28.8
   * @maximum 30.9
   */
  lng: number;
  amenities?: string[];
}

export interface UpdateListingRequest {
  /**
   * @minLength 5
   * @maxLength 120
   */
  title?: string;
  /**
   * @minLength 20
   * @maxLength 5000
   */
  description?: string;
  listingType?: ListingType;
  propertyType?: PropertyType;
  /**
   * @isInt
   * @minimum 1
   * @maximum 100000000000
   */
  priceRwf?: number;
  /**
   * @isInt
   * @minimum 0
   * @maximum 20
   */
  bedrooms?: number | null;
  /**
   * @isInt
   * @minimum 0
   * @maximum 20
   */
  bathrooms?: number | null;
  /**
   * @minimum 1
   * @maximum 1000000
   */
  areaSqm?: number | null;
  district?: string;
  /**
   * @maxLength 60
   */
  sector?: string | null;
  /**
   * @minLength 5
   * @maxLength 200
   */
  addressText?: string;
  /**
   * @minimum -2.9
   * @maximum -1.0
   */
  lat?: number;
  /**
   * @minimum 28.8
   * @maximum 30.9
   */
  lng?: number;
  amenities?: string[];
}

export interface ListingMediaItemDto {
  id: string;
  url: string;
  thumbnailUrl: string | null;
  position: number;
}

/**
 * Normalized repository-level filters
 */
export interface ListingSearchFilters {
  q?: string;
  district?: string;
  sector?: string;
  listingType?: ListingType;
  propertyType?: PropertyType;
  propertyTypes?: PropertyType[];
  minPriceRwf?: number;
  maxPriceRwf?: number;
  minBedrooms?: number;
  minBathrooms?: number;
  minAreaSqm?: number;
  maxAreaSqm?: number;
  amenities?: string[];
}

/**
 * TSOA @Queries() interface for GET /v1/listings
 */
export interface SearchListingsQuery {
  listingType?: ListingType;
  propertyType?: string;
  /**
   * @isInt
   * @minimum 0
   */
  minPrice?: number;
  /**
   * @isInt
   * @minimum 0
   */
  maxPrice?: number;
  /**
   * @isInt
   * @minimum 0
   * @maximum 20
   */
  minBedrooms?: number;
  /**
   * @isInt
   * @minimum 0
   * @maximum 20
   */
  minBathrooms?: number;
  /**
   * @minimum 0.01
   */
  minArea?: number;
  /**
   * @minimum 0.01
   */
  maxArea?: number;
  district?: string;
  /**
   * @maxLength 60
   */
  sector?: string;
  amenities?: string;
  /**
   * @minLength 3
   */
  q?: string;
  sort?: ListingSort;
  cursor?: string;
  /**
   * @isInt
   * @minimum 1
   * @maximum 50
   */
  limit?: number;
}

/**
 * TSOA @Queries() interface for GET /v1/listings/nearby
 */
export interface NearbyListingsQuery {
  /**
   * @minimum -90
   * @maximum 90
   */
  lat: number;
  /**
   * @minimum -180
   * @maximum 180
   */
  lng: number;
  /**
   * @minimum 0.1
   * @maximum 20
   */
  radiusKm?: number;
  listingType?: ListingType;
  propertyType?: string;
  /**
   * @isInt
   * @minimum 0
   */
  minPrice?: number;
  /**
   * @isInt
   * @minimum 0
   */
  maxPrice?: number;
  /**
   * @isInt
   * @minimum 0
   * @maximum 20
   */
  minBedrooms?: number;
  /**
   * @isInt
   * @minimum 1
   * @maximum 50
   */
  limit?: number;
  cursor?: string;
}

export interface ListingSummary {
  id: string;
  title: string;
  listingType: ListingType;
  propertyType: PropertyType;
  priceRwf: number;
  bedrooms: number | null;
  bathrooms: number | null;
  areaSqm: string | null;
  district: string;
  sector: string | null;
  amenities: string[];
  status: ListingStatus;
  thumbnailUrl: string | null;
  publishedAt: string | null;
  createdAt: string;
  distanceMeters?: number;
}

export interface ListingResponse extends ListingSummary {
  tenantId: string;
  createdBy: string;
  description: string;
  addressText: string;
  lat: number;
  lng: number;
  updatedAt: string;
}

export interface AdminListListingsQuery {
  status?: ListingStatus;
  tenantId?: string;
  /**
   * @isInt
   * @minimum 1
   * @maximum 50
   */
  limit?: number;
  cursor?: string;
}

export interface ApproveListingRequest {
  /**
   * Optional moderation note (<= 300 chars)
   * @maxLength 300
   */
  note?: string;
}
