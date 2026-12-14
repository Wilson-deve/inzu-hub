import { Body, Controller, Path, Post, Route, SuccessResponse, Tags } from 'tsoa';
import type { CreateHoldRequest, HoldResponse } from '../dtos/booking.dto.js';
import { bookingService } from '../services/booking.service.js';

@Route('slots')
@Tags('Viewings')
export class BookingController extends Controller {
  @Post('/{id}/holds')
  @SuccessResponse('201', 'Created')
  public async createHold(
    @Path() id: string,
    @Body() body: CreateHoldRequest,
  ): Promise<HoldResponse> {
    const hold = await bookingService.createHold(id, body);
    this.setStatus(201);
    return hold;
  }
}
