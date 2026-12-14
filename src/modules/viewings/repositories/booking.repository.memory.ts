import { randomUUID } from 'node:crypto';
import type { CreateHoldRequest, HoldResponse } from '../dtos/booking.dto.js';

export interface BookingRepository {
  createHold(
    slotId: string,
    listingId: string,
    input: CreateHoldRequest,
    expiresAt: string,
  ): Promise<HoldResponse>;
  findHoldById(id: string): Promise<HoldResponse | null>;
}

export class InMemoryBookingRepository implements BookingRepository {
  private readonly holds = new Map<string, HoldResponse>();

  public async createHold(
    slotId: string,
    listingId: string,
    input: CreateHoldRequest,
    expiresAt: string,
  ): Promise<HoldResponse> {
    const hold: HoldResponse = {
      id: randomUUID(),
      slotId,
      listingId,
      renterName: input.renterName,
      renterPhone: input.renterPhone,
      status: 'ACTIVE',
      expiresAt,
      createdAt: new Date().toISOString(),
    };

    this.holds.set(hold.id, hold);
    return hold;
  }

  public async findHoldById(id: string): Promise<HoldResponse | null> {
    return this.holds.get(id) ?? null;
  }
}
