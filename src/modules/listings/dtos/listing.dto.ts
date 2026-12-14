export type ListingStatus = 'DRAFT' | 'PUBLISHED' | 'ARCHIVED';
export type PropertyType = 'APARTMENT' | 'HOUSE' | 'VILLA' | 'COMMERCIAL' | 'LAND';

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

export interface ListingSummary {
  id: string;
  title: string;
  propertyType: PropertyType;
  monthlyRentRwf: number;
  bedrooms: number;
  bathrooms: number;
  district: string;
  sector: string;
  status: ListingStatus;
  createdAt: string;
}

export interface ListingResponse extends ListingSummary {
  description: string;
  latitude: number;
  longitude: number;
  updatedAt: string;
}
