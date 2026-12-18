import type { Request as ExpressRequest } from 'express';
import { Controller, Get, Path, QueryParams, Request, Route, Security, Tags } from 'tsoa';
import { loadTenantMembership } from '../../../shared/middlewares/tenantScope.js';
import type { Page } from '../../../shared/utils/pagination.js';
import type {
  BookingListItemResponse,
  ListBookingsQuery,
  ViewingBookingDetailResponse,
} from '../dtos/viewing.dto.js';
import { bookingReadService } from '../services/booking-read.service.js';

@Route('bookings')
@Tags('Viewings')
export class BookingController extends Controller {
  @Get('/')
  @Security('jwt')
  public async listBookings(
    @Request() req: ExpressRequest,
    @QueryParams() query: ListBookingsQuery,
  ): Promise<Page<BookingListItemResponse>> {
    try {
      await loadTenantMembership(req);
    } catch {
      // Caller is a plain renter without a workspace membership; scoped by renterId in service
    }
    return bookingReadService.list(query);
  }

  @Get('/{id}')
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
