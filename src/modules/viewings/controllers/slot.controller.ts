import {
  Body,
  Controller,
  Delete,
  Get,
  Middlewares,
  Path,
  Post,
  QueryParams,
  Route,
  Security,
  SuccessResponse,
  Tags,
} from '@tsoa/runtime';
import { requireTenantRole } from '../../../shared/middlewares/tenantScope.js';
import type {
  CreateSlotRequest,
  ListSlotsQuery,
  PublicViewingSlotItem,
  ViewingSlotResponse,
} from '../dtos/viewing.dto.js';
import { slotService } from '../services/slot.service.js';

@Route()
@Tags('Viewings')
export class SlotController extends Controller {
  /**
   * Publicly list open viewing slots for a published listing within `[from, to]`.
   */
  @Get('listings/{id}/slots')
  public async listSlots(
    @Path() id: string,
    @QueryParams() query: ListSlotsQuery,
  ): Promise<PublicViewingSlotItem[]> {
    const slots = await slotService.listOpen(id, query);
    return slots.map((slot) => ({
      id: slot.id,
      startsAt: slot.startsAt,
      endsAt: slot.endsAt,
      depositRwf: slot.depositRwf,
    }));
  }

  /**
   * Define a new viewing slot for a published listing in the caller's workspace.
   */
  @Post('listings/{id}/slots')
  @Security('jwt')
  @Middlewares(requireTenantRole('admin', 'agent'))
  @SuccessResponse('201', 'Created')
  public async createSlot(
    @Path() id: string,
    @Body() body: CreateSlotRequest,
  ): Promise<ViewingSlotResponse> {
    const created = await slotService.create(id, body);
    this.setStatus(201);
    return created;
  }

  /**
   * Cancel an open viewing slot if no active booking exists.
   */
  @Delete('slots/{id}')
  @Security('jwt')
  @Middlewares(requireTenantRole('admin', 'agent'))
  @SuccessResponse('204', 'No Content')
  public async cancelSlot(@Path() id: string): Promise<void> {
    await slotService.cancel(id);
    this.setStatus(204);
  }
}
