export type SlotStatus = 'OPEN' | 'HELD' | 'BOOKED' | 'CANCELLED';
export type HoldStatus = 'ACTIVE' | 'CONFIRMED' | 'EXPIRED' | 'RELEASED';

export interface CreateSlotRequest {
  /**
   * ISO-8601 start timestamp
   * @minLength 20
   * @maxLength 40
   */
  startsAt: string;
  /**
   * ISO-8601 end timestamp
   * @minLength 20
   * @maxLength 40
   */
  endsAt: string;
}

export interface SlotResponse {
  id: string;
  listingId: string;
  startsAt: string;
  endsAt: string;
  status: SlotStatus;
  createdAt: string;
}

export interface CreateHoldRequest {
  /**
   * Renter full name (temporary until JWT auth in Week 4)
   * @minLength 2
   * @maxLength 100
   */
  renterName: string;
  /**
   * Rwandan phone number in E.164 format (e.g. +250788123456)
   * @minLength 10
   * @maxLength 16
   */
  renterPhone: string;
}

export interface HoldResponse {
  id: string;
  slotId: string;
  listingId: string;
  renterName: string;
  renterPhone: string;
  status: HoldStatus;
  expiresAt: string;
  createdAt: string;
}
