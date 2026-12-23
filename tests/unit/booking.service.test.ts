import { describe, expect, it, vi } from 'vitest';
import type { ViewingBooking } from '../../src/db/schema/viewings.js';
import {
  BookingService,
  type BookingHoldDeps,
} from '../../src/modules/viewings/services/booking.service.js';
import { BookingRepository } from '../../src/modules/viewings/repositories/booking.repository.js';
import type { ReservationService } from '../../src/modules/viewings/services/reservation.service.js';
import { ERROR_CODES } from '../../src/shared/errors/index.js';

const FIXED_NOW = new Date('2026-12-20T12:00:00.000Z');
const SLOT_ID = '44444444-4444-4444-8444-444444444401';
const USER_ID = '22222222-2222-4222-8222-222222222201';
const TENANT_ID = '11111111-1111-4111-8111-111111111101';

function setup(overrides: Partial<BookingHoldDeps> = {}) {
  const reservationSvc = {
    hold: vi.fn(),
    release: vi.fn(),
  } as unknown as ReservationService;

  const deps: BookingHoldDeps = {
    getSlotWithListing: vi.fn().mockResolvedValue({
      slotId: SLOT_ID,
      slotStatus: 'open',
      startsAt: new Date('2026-12-20T15:00:00.000Z'), // +3 hours (> 2h)
      endsAt: new Date('2026-12-20T15:30:00.000Z'),
      depositRwf: 10_000,
      listingId: '33333333-3333-4333-8333-333333333301',
      listingStatus: 'published',
      tenantId: TENANT_ID,
    }),
    isMemberOfTenant: vi.fn().mockResolvedValue(false),
    countActiveHolds: vi.fn().mockResolvedValue(0),
    ...overrides,
  };

  const service = new BookingService(
    reservationSvc,
    deps,
    new BookingRepository(),
    () => FIXED_NOW,
  );
  return { service, reservationSvc, deps };
}

describe('BookingService.holdSlot (VWG-03 unit)', () => {
  it('rejects unpublished listings with LISTING_NOT_PUBLISHED (409)', async () => {
    const { service } = setup({
      getSlotWithListing: vi.fn().mockResolvedValue({
        slotId: SLOT_ID,
        slotStatus: 'open',
        startsAt: new Date('2026-12-20T15:00:00.000Z'),
        endsAt: new Date('2026-12-20T15:30:00.000Z'),
        depositRwf: 10_000,
        listingId: 'listing-1',
        listingStatus: 'pending_review',
        tenantId: TENANT_ID,
      }),
    });

    await expect(service.holdSlot(USER_ID, SLOT_ID)).rejects.toMatchObject({
      code: ERROR_CODES.LISTING_NOT_PUBLISHED,
      httpStatus: 409,
    });
  });

  it('rejects slots starting within 2 hours with SLOT_TOO_SOON (422)', async () => {
    const { service } = setup({
      getSlotWithListing: vi.fn().mockResolvedValue({
        slotId: SLOT_ID,
        slotStatus: 'open',
        startsAt: new Date('2026-12-20T14:00:00.000Z'), // exactly +2h (must be > 2h)
        endsAt: new Date('2026-12-20T14:30:00.000Z'),
        depositRwf: 10_000,
        listingId: 'listing-1',
        listingStatus: 'published',
        tenantId: TENANT_ID,
      }),
    });

    await expect(service.holdSlot(USER_ID, SLOT_ID)).rejects.toMatchObject({
      code: ERROR_CODES.SLOT_TOO_SOON,
      httpStatus: 422,
    });
  });

  it("rejects members of the listing's tenant with OWN_LISTING (403)", async () => {
    const { service } = setup({
      isMemberOfTenant: vi.fn().mockResolvedValue(true),
    });

    await expect(service.holdSlot(USER_ID, SLOT_ID)).rejects.toMatchObject({
      code: ERROR_CODES.OWN_LISTING,
      httpStatus: 403,
    });
  });

  it('rejects renters with 2 or more active holds with TOO_MANY_HOLDS (409)', async () => {
    const { service } = setup({
      countActiveHolds: vi.fn().mockResolvedValue(2),
    });

    await expect(service.holdSlot(USER_ID, SLOT_ID)).rejects.toMatchObject({
      code: ERROR_CODES.TOO_MANY_HOLDS,
      httpStatus: 409,
    });
  });

  it('delegates to reservationSvc.hold and returns the specified shape when all checks pass', async () => {
    const { service, reservationSvc } = setup({
      countActiveHolds: vi.fn().mockResolvedValue(1),
    });

    const mockBooking = {
      id: 'booking-1',
      status: 'held',
      holdExpiresAt: new Date('2026-12-20T12:10:00.000Z'),
    } as ViewingBooking;
    const holdSpy = vi.spyOn(reservationSvc, 'hold').mockResolvedValue(mockBooking);

    const res = await service.holdSlot(USER_ID, SLOT_ID);

    expect(holdSpy).toHaveBeenCalledWith(SLOT_ID, USER_ID);
    expect(res).toEqual({
      bookingId: 'booking-1',
      status: 'held',
      holdExpiresAt: '2026-12-20T12:10:00.000Z',
      depositRwf: 10_000,
    });
  });
});
