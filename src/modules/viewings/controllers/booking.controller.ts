import type { Request as ExpressRequest } from 'express';
import {
  Controller,
  Get,
  Middlewares,
  Path,
  Post,
  Body,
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
  CancelBookingRequest,
  CancelBookingResponse,
  CompleteBookingResponse,
  HoldSlotResponse,
  ListBookingsQuery,
  NoShowBookingResponse,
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

  /**
   * VWG-06: Cancel a held or confirmed booking (`POST /v1/bookings/{id}/cancel`).
   */
  @Post('bookings/{id}/cancel')
  @Security('jwt')
  public async cancelBooking(
    @Request() req: ExpressRequest,
    @Path() id: string,
    @Body() body?: CancelBookingRequest,
  ): Promise<CancelBookingResponse> {
    try {
      await loadTenantMembership(req);
    } catch {
      // Caller may be the renter or a platform admin without workspace membership
    }
    return bookingService.cancel(id, body);
  }

  /**
   * VWG-07: Mark a confirmed viewing as completed and refund deposit (`POST /v1/bookings/{id}/complete`).
   */
  @Post('bookings/{id}/complete')
  @Security('jwt')
  public async completeBooking(
    @Request() req: ExpressRequest,
    @Path() id: string,
  ): Promise<CompleteBookingResponse> {
    try {
      await loadTenantMembership(req);
    } catch {
      // Caller may be a platform admin without workspace membership
    }
    return bookingService.complete(id);
  }

  /**
   * VWG-08: Mark a confirmed viewing as no-show (>= 15 min after start) and forfeit deposit (`POST /v1/bookings/{id}/no-show`).
   */
  @Post('bookings/{id}/no-show')
  @Security('jwt')
  public async markNoShow(
    @Request() req: ExpressRequest,
    @Path() id: string,
  ): Promise<NoShowBookingResponse> {
    try {
      await loadTenantMembership(req);
    } catch {
      // Caller may be a platform admin without workspace membership
    }
    return bookingService.markNoShow(id);
  }
}
