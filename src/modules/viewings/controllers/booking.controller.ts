import type { Request as ExpressRequest } from 'express';
import {
  Controller,
  Get,
  Middlewares,
  Path,
  Post,
  QueryParams,
  Request,
  Route,
  Security,
  SuccessResponse,
  Tags,
} from '@tsoa/runtime';
import { getHoldsRateLimiter } from '../../../shared/middlewares/rateLimiter.js';
import {
  getAuthenticatedUser,
  loadTenantMembership,
} from '../../../shared/middlewares/tenantScope.js';
import type { Page } from '../../../shared/utils/pagination.js';
import type {
  BookingListItemResponse,
  HoldSlotResponse,
  ListBookingsQuery,
  ViewingBookingDetailResponse,
} from '../dtos/viewing.dto.ts';
import { bookingReadService } from '../services/booking-read.service.js';
import { bookingService } from '../services/booking.service.js';

@Route()
@Tags('Viewings')
export class BookingController extends Controller {
  /**
   * VWG-03: Reserve a 10-minute viewing hold on an open slot (`POST /v1/slots/{id}/holds`).
   */
  @Post('slots/{id}/holds')
  @Security('jwt')
  @Middlewares(getHoldsRateLimiter())
  @SuccessResponse('201', 'Created')
  public async holdSlot(
    @Request() req: ExpressRequest,
    @Path() id: string,
  ): Promise<HoldSlotResponse> {
    const user = getAuthenticatedUser(req);
    const result = await bookingService.holdSlot(user.userId, id);
    this.setStatus(201);
    return result;
  }

  /**
   * List viewing bookings (`scope=mine` default, or `scope=tenant` for workspace members).
   */
  @Get('bookings')
  @Security('jwt')
  public async listBookings(
    @Request() req: ExpressRequest,
    @QueryParams() query: ListBookingsQuery,
  ): Promise<Page<BookingListItemResponse>> {
    try {
      await loadTenantMembership(req);
    } catch {
      // Plain renter without workspace membership; service enforces renter scope
    }
    return bookingReadService.list(query);
  }

  /**
   * Get a single viewing booking with its full chronological status history.
   */
  @Get('bookings/{id}')
  @Security('jwt')
  public async getBooking(
    @Request() req: ExpressRequest,
    @Path() id: string,
  ): Promise<ViewingBookingDetailResponse> {
    try {
      await loadTenantMembership(req);
    } catch {
      // Plain renter without workspace membership
    }
    return bookingReadService.getById(id);
  }
}
