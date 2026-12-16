import { describe, expect, it, vi } from 'vitest';
import type { Listing } from '../../src/db/schema/listings.js';
import { ListingRepository } from '../../src/modules/listings/repositories/listing.repository.js';
import { SearchService } from '../../src/modules/listings/services/search.service.js';
import { ValidationError } from '../../src/shared/errors/index.js';

const sampleListingRow: Listing & { thumbKey?: string | null } = {
  id: '550e8400-e29b-41d4-a716-446655440000',
  tenantId: '550e8400-e29b-41d4-a716-446655440001',
  createdBy: '550e8400-e29b-41d4-a716-446655440002',
  title: '2BR Apartment in Kimihurura',
  description: 'Modern apartment with balcony and parking.',
  listingType: 'rent',
  propertyType: 'apartment',
  priceRwf: 650_000,
  bedrooms: 2,
  bathrooms: 2,
  areaSqm: '95.00',
  district: 'Gasabo',
  sector: 'Kimihurura',
  addressText: 'KG 622 St',
  location: { lng: 30.0897, lat: -1.9546 },
  amenities: ['water', 'electricity', 'parking'],
  status: 'published',
  fingerprint: 'fp-sample',
  publishedAt: new Date('2026-12-10T10:00:00.000Z'),
  createdAt: new Date('2026-12-09T10:00:00.000Z'),
  updatedAt: new Date('2026-12-10T10:00:00.000Z'),
  deletedAt: null,
  thumbKey: 'listings/550e8400/thumb.webp',
};

function createMockRepo(): ListingRepository {
  const repo = new ListingRepository();

  vi.spyOn(repo, 'search').mockResolvedValue({
    items: [sampleListingRow],
    nextCursor: 'cursor-next',
  });
  vi.spyOn(repo, 'nearby').mockResolvedValue({
    items: [{ ...sampleListingRow, distanceMeters: 420.4 }],
    nextCursor: null,
  });

  return repo;
}

describe('SearchService validation & mapping', () => {
  it('throws ValidationError when minPrice > maxPrice', async () => {
    const service = new SearchService(createMockRepo());
    await expect(service.search({ minPrice: 900_000, maxPrice: 500_000 })).rejects.toThrow(
      ValidationError,
    );
  });

  it('throws ValidationError when minArea > maxArea', async () => {
    const service = new SearchService(createMockRepo());
    await expect(service.search({ minArea: 250, maxArea: 100 })).rejects.toThrow(ValidationError);
  });

  it('throws ValidationError when district is not in DISTRICTS', async () => {
    const service = new SearchService(createMockRepo());
    await expect(service.search({ district: 'Nairobi' })).rejects.toThrow(ValidationError);
  });

  it('throws ValidationError when propertyType CSV contains an unknown property type', async () => {
    const service = new SearchService(createMockRepo());
    await expect(service.search({ propertyType: 'apartment,castle' })).rejects.toThrow(
      ValidationError,
    );
  });

  it('throws ValidationError when amenities CSV contains an unknown amenity', async () => {
    const service = new SearchService(createMockRepo());
    await expect(service.search({ amenities: 'water,helipad' })).rejects.toThrow(ValidationError);
  });

  it('throws ValidationError when sector exceeds 60 characters or q is shorter than 3 characters', async () => {
    const service = new SearchService(createMockRepo());
    await expect(service.search({ sector: 'a'.repeat(61) })).rejects.toThrow(ValidationError);
    await expect(service.search({ q: 'ab' })).rejects.toThrow(ValidationError);
  });

  it('throws ValidationError when limit is outside 1..50', async () => {
    const service = new SearchService(createMockRepo());
    await expect(service.search({ limit: 0 })).rejects.toThrow(ValidationError);
    await expect(service.search({ limit: 51 })).rejects.toThrow(ValidationError);
    await expect(service.search({ limit: 10.5 })).rejects.toThrow(ValidationError);
  });

  it('throws ValidationError when radiusKm is outside 0.1..20 or coordinates are outside Rwanda', async () => {
    const service = new SearchService(createMockRepo());

    await expect(service.nearby({ lat: -1.9546, lng: 30.0897, radiusKm: 0.05 })).rejects.toThrow(
      ValidationError,
    );

    await expect(service.nearby({ lat: -1.9546, lng: 30.0897, radiusKm: 25 })).rejects.toThrow(
      ValidationError,
    );

    // Swapped coordinates outside Rwanda bounds
    await expect(service.nearby({ lat: 30.0897, lng: -1.9546, radiusKm: 5 })).rejects.toThrow(
      ValidationError,
    );
  });

  it('parses CSV query filters, delegates to repo.search, and maps rows to ListingSummary with thumbnailUrl', async () => {
    const repo = createMockRepo();
    const searchSpy = vi.spyOn(repo, 'search');
    const service = new SearchService(repo);

    const page = await service.search({
      district: 'Gasabo',
      sector: 'Kimihurura',
      listingType: 'rent',
      propertyType: 'apartment,house',
      minPrice: 500_000,
      maxPrice: 800_000,
      minBedrooms: 2,
      minBathrooms: 1,
      minArea: 60,
      maxArea: 150,
      amenities: 'water,parking',
      q: 'Kimihurura',
      limit: 10,
    });

    expect(searchSpy).toHaveBeenCalledWith(
      {
        district: 'Gasabo',
        sector: 'Kimihurura',
        listingType: 'rent',
        propertyTypes: ['apartment', 'house'],
        minPriceRwf: 500_000,
        maxPriceRwf: 800_000,
        minBedrooms: 2,
        minBathrooms: 1,
        minAreaSqm: 60,
        maxAreaSqm: 150,
        amenities: ['water', 'parking'],
        q: 'Kimihurura',
      },
      'newest',
      undefined,
      10,
    );

    expect(page.nextCursor).toBe('cursor-next');
    expect(page.items[0]).toMatchObject({
      id: sampleListingRow.id,
      title: sampleListingRow.title,
      district: 'Gasabo',
      thumbnailUrl: expect.stringContaining('listings/550e8400/thumb.webp') as string,
    });
  });

  it('defaults radiusKm to 3 (3000m) and maps distanceMeters in nearby()', async () => {
    const repo = createMockRepo();
    const nearbySpy = vi.spyOn(repo, 'nearby');
    const service = new SearchService(repo);

    const page = await service.nearby({
      lat: -1.9546,
      lng: 30.0897,
      propertyType: 'apartment',
      minPrice: 400_000,
      limit: 15,
    });

    expect(nearbySpy).toHaveBeenCalledWith(
      -1.9546,
      30.0897,
      3000,
      {
        propertyTypes: ['apartment'],
        minPriceRwf: 400_000,
      },
      undefined,
      15,
    );
    expect(page.items[0]?.distanceMeters).toBe(420);
  });
});
