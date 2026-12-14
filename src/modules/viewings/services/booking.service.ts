import { env } from '../../../config/env.js';
import {
  ConflictError,
  ERROR_CODES,
  NotFoundError,
  ValidationError,
} from '../../../shared/errors/index.js';
import { listingService } from '../../listings/index.js';
import type {
  CreateHoldRequest,
  CreateSlotRequest,
  HoldResponse,
  SlotResponse,
} from '../dtos/booking.dto.js';
import {
  InMemoryBookingRepository,
  type BookingRepository,
} from '../repositories/booking.repository.memory.js';
import {
  InMemorySlotRepository,
  type SlotRepository,
} from '../repositories/slot.repository.memory.js';

export class BookingService {
  constructor(
    private readonly slotRepo: SlotRepository = new InMemorySlotRepository(),
    private readonly bookingRepo: BookingRepository = new InMemoryBookingRepository(),
  ) {}

  public async createSlot(listingId: string, input: CreateSlotRequest): Promise<SlotResponse> {
    // Verify listing exists via listings module public entry point
    await listingService.getById(listingId);

    const start = new Date(input.startsAt);
    const end = new Date(input.endsAt);
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start) {
      throw new ValidationError('endsAt must be a valid timestamp after startsAt');
    }

    return this.slotRepo.create(listingId, input);
  }

  public async listSlots(listingId: string): Promise<SlotResponse[]> {
    await listingService.getById(listingId);
    return this.slotRepo.findByListingId(listingId);
  }

  public async createHold(slotId: string, input: CreateHoldRequest): Promise<HoldResponse> {
    const slot = await this.slotRepo.findById(slotId);
    if (!slot) {
      throw new NotFoundError(`Viewing slot ${slotId} not found`, ERROR_CODES.NOT_FOUND, {
        slotId,
      });
    }

    if (slot.status !== 'OPEN') {
      throw new ConflictError(
        `Viewing slot ${slotId} is not available`,
        ERROR_CODES.SLOT_UNAVAILABLE,
        { slotId, status: slot.status },
      );
    }

    const expiresAt = new Date(Date.now() + env.HOLD_TTL_SECONDS * 1000).toISOString();
    await this.slotRepo.updateStatus(slotId, 'HELD');

    return this.bookingRepo.createHold(slotId, slot.listingId, input, expiresAt);
  }
}

export const bookingService = new BookingService();
