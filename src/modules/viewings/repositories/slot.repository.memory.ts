import { randomUUID } from 'node:crypto';
import type { CreateSlotRequest, SlotResponse, SlotStatus } from '../dtos/booking.dto.js';

export interface SlotRepository {
  create(listingId: string, input: CreateSlotRequest): Promise<SlotResponse>;
  findById(id: string): Promise<SlotResponse | null>;
  findByListingId(listingId: string): Promise<SlotResponse[]>;
  updateStatus(id: string, status: SlotStatus): Promise<SlotResponse | null>;
}

export class InMemorySlotRepository implements SlotRepository {
  private readonly store = new Map<string, SlotResponse>();

  public async create(listingId: string, input: CreateSlotRequest): Promise<SlotResponse> {
    const slot: SlotResponse = {
      id: randomUUID(),
      listingId,
      startsAt: input.startsAt,
      endsAt: input.endsAt,
      status: 'OPEN',
      createdAt: new Date().toISOString(),
    };

    this.store.set(slot.id, slot);
    return slot;
  }

  public async findById(id: string): Promise<SlotResponse | null> {
    return this.store.get(id) ?? null;
  }

  public async findByListingId(listingId: string): Promise<SlotResponse[]> {
    return Array.from(this.store.values()).filter((s) => s.listingId === listingId);
  }

  public async updateStatus(id: string, status: SlotStatus): Promise<SlotResponse | null> {
    const existing = this.store.get(id);
    if (!existing) {
      return null;
    }
    const updated: SlotResponse = { ...existing, status };
    this.store.set(id, updated);
    return updated;
  }
}
