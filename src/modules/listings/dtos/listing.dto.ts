export type ListingType = 'rent' | 'sale';
export type PropertyType = 'house' | 'apartment' | 'room' | 'land' | 'commercial';
export type ListingStatus =
  'draft' | 'pending_review' | 'published' | 'rejected' | 'closed' | 'archived';
export type ListingSort = 'newest' | 'price_asc' | 'price_desc';

export interface CreateListingRequest {
  /**
   * @minLength 5
   * @maxLength 140
   */
  title: string;
  /**
   * @minLength 20
   * @maxLength 4000
   */
  description: string;
  propertyType: PropertyType;
  /**
   * Monthly rent in RWF (integer minor units)
   * @isInt
   * @minimum 1000
   * @maximum 1000000000
   */
  monthlyRentRwf: number;
  /**
   * @isInt
   * @minimum 0
   * @maximum 50
   */
  bedrooms: number;
  /**
   * @isInt
   * @minimum 0
   * @maximum 50
   */
  bathrooms: number;
  /**
   * @minLength 2
   * @maxLength 80
   */
  district: string;
  /**
   * @minLength 2
   * @maxLength 80
   */
  sector: string;
  /**
   * @minimum -90
   * @maximum 90
   */
  latitude: number;
  /**
   * @minimum -180
   * @maximum 180
   */
  longitude: number;
}

export interface UpdateListingRequest {
  /**
   * @minLength 5
   * @maxLength 140
   */
  title?: string;
  /**
   * @minLength 20
   * @maxLength 4000
   */
  description?: string;
  propertyType?: PropertyType;
  /**
   * @isInt
   * @minimum 1000
   * @maximum 1000000000
   */
  monthlyRentRwf?: number;
  /**
   * @isInt
   * @minimum 0
   * @maximum 50
   */
  bedrooms?: number;
  /**
   * @isInt
   * @minimum 0
   * @maximum 50
   */
  bathrooms?: number;
  /**
   * @minLength 2
   * @maxLength 80
   */
  district?: string;
  /**
   * @minLength 2
   * @maxLength 80
   */
  sector?: string;
  /**
   * @minimum -90
   * @maximum 90
   */
  latitude?: number;
  /**
   * @minimum -180
   * @maximum 180
   */
  longitude?: number;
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
  description: string;
  latitude: number;
  longitude: number;
  updatedAt: string;
}
