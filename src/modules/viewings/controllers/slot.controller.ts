import { Body, Controller, Get, Path, Post, Route, SuccessResponse, Tags } from 'tsoa';
import type { CreateSlotRequest, SlotResponse } from '../dtos/booking.dto.js';
import { bookingService } from '../services/booking.service.js';

@Route('listings')
@Tags('Viewings')
export class SlotController extends Controller {
  @Post('/{id}/slots')
  @SuccessResponse('201', 'Created')
  public async createSlot(
    @Path() id: string,
    @Body() body: CreateSlotRequest,
  ): Promise<SlotResponse> {
    const slot = await bookingService.createSlot(id, body);
    this.setStatus(201);
    return slot;
  }

  @Get('/{id}/slots')
  public async listSlots(@Path() id: string): Promise<SlotResponse[]> {
    return bookingService.listSlots(id);
  }
}
