import { and, eq } from 'drizzle-orm';
import { db } from '../../../db/index.js';
import { tenantMembers, tenants } from '../../../db/schema/agencies.js';
import { listings } from '../../../db/schema/listings.js';
import { viewingSlots, type ViewingSlot } from '../../../db/schema/viewings.js';
import { getContext } from '../../../shared/context/request-context.js';
import {
  ConflictError,
  ERROR_CODES,
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
  UnprocessableError,
  ValidationError,
} from '../../../shared/errors/index.js';
import type {
  CreateSlotRequest,
  ListSlotsQuery,
  PublicViewingSlotItem,
  ViewingSlotResponse,
} from '../dtos/viewing.dto.js';
import { SlotRepository } from '../repositories/slot.repository.js';

const TWO_HOURS_MS = 2 * 60 * 60 * 1000;
const FIFTEEN_MINUTES_MS = 15 * 60 * 1000;
const TWO_HOURS_DURATION_MS = 120 * 60 * 1000;
const FOURTEEN_DAYS_MS = 14 * 24 * 60 * 60 * 1000;
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_DEPOSIT_RWF = 100_000;

export interface SlotListingInfo {
  id: string;
  tenantId: string;
  createdBy: string;
  status: string;
}

export interface SlotOwnerInfo {
  id: string;
  tenantId: string;
  agentId: string;
  status: string;
}

export interface SlotServiceDeps {
  findListingById(listingId: string): Promise<SlotListingInfo | null>;
  findSlotById(slotId: string): Promise<SlotOwnerInfo | null>;
  findTenantDefaultDeposit(tenantId: string): Promise<number | null>;
  isActiveTenantMember(tenantId: string, userId: string): Promise<boolean>;
}

const defaultDeps: SlotServiceDeps = {
  async findListingById(listingId: string): Promise<SlotListingInfo | null> {
    const [row] = await db
      .select({
        id: listings.id,
        tenantId: listings.tenantId,
        createdBy: listings.createdBy,
        status: listings.status,
      })
      .from(listings)
      .where(eq(listings.id, listingId))
      .limit(1);
    return row ?? null;
  },

  async findSlotById(slotId: string): Promise<SlotOwnerInfo | null> {
    const [row] = await db
      .select({
        id: viewingSlots.id,
        tenantId: viewingSlots.tenantId,
        agentId: viewingSlots.agentId,
        status: viewingSlots.status,
      })
      .from(viewingSlots)
      .where(eq(viewingSlots.id, slotId))
      .limit(1);
    return row ?? null;
  },

  async findTenantDefaultDeposit(tenantId: string): Promise<number | null> {
    const [row] = await db
      .select({ defaultDepositRwf: tenants.defaultDepositRwf })
      .from(tenants)
      .where(eq(tenants.id, tenantId))
      .limit(1);
    return row?.defaultDepositRwf ?? null;
  },

  async isActiveTenantMember(tenantId: string, userId: string): Promise<boolean> {
    const [row] = await db
      .select({ id: tenantMembers.id })
      .from(tenantMembers)
      .where(
        and(
          eq(tenantMembers.tenantId, tenantId),
          eq(tenantMembers.userId, userId),
          eq(tenantMembers.status, 'active'),
        ),
      )
      .limit(1);
    return row !== undefined;
  },
};

export function toViewingSlotResponse(slot: ViewingSlot): ViewingSlotResponse {
  return {
    id: slot.id,
    listingId: slot.listingId,
    tenantId: slot.tenantId,
    agentId: slot.agentId,
    startsAt: slot.startsAt.toISOString(),
    endsAt: slot.endsAt.toISOString(),
    depositRwf: slot.depositRwf,
    status: slot.status,
    createdAt: slot.createdAt.toISOString(),
  };
}

export class SlotService {
  constructor(
    private readonly slotRepo: SlotRepository = new SlotRepository(),
    private readonly deps: SlotServiceDeps = defaultDeps,
    private readonly nowFn: () => Date = () => new Date(),
  ) {}

  public async create(listingId: string, input: CreateSlotRequest): Promise<ViewingSlotResponse> {
    const ctx = getContext();
    if (!ctx?.userId) {
      throw new UnauthorizedError('Authentication required', ERROR_CODES.UNAUTHENTICATED);
    }
    if (!ctx.tenantId || !ctx.tenantRole) {
      throw new ForbiddenError('Active workspace membership required', ERROR_CODES.FORBIDDEN);
    }

    const listing = await this.deps.findListingById(listingId);
    if (!listing || listing.tenantId !== ctx.tenantId) {
      throw new NotFoundError(`Listing ${listingId} not found`, ERROR_CODES.NOT_FOUND, {
        listingId,
      });
    }

    // Who can call: Listing owner agent or Tenant admin
    const isAdmin = ctx.tenantRole === 'admin';
    const isListingOwner = listing.createdBy === ctx.userId;
    if (!isAdmin && !isListingOwner) {
      throw new ForbiddenError(
        'Only the listing owner agent or a tenant admin can define viewing slots',
        ERROR_CODES.FORBIDDEN,
      );
    }

    // Listing must be published -> 409 LISTING_NOT_PUBLISHED
    if (listing.status !== 'published') {
      throw new ConflictError(
        'Viewing slots can only be created for published listings',
        ERROR_CODES.LISTING_NOT_PUBLISHED,
        { status: listing.status },
      );
    }

    const startsAt = new Date(input.startsAt);
    const endsAt = new Date(input.endsAt);

    if (Number.isNaN(startsAt.getTime()) || Number.isNaN(endsAt.getTime())) {
      throw new ValidationError('startsAt and endsAt must be valid ISO 8601 timestamps');
    }

    // startsAt must be at least 2 hours in the future -> 422 SLOT_IN_PAST
    const now = this.nowFn();
    if (startsAt.getTime() < now.getTime() + TWO_HOURS_MS) {
      throw new UnprocessableError(
        'Viewing slot startsAt must be at least 2 hours in the future',
        ERROR_CODES.SLOT_IN_PAST,
      );
    }

    const durationMs = endsAt.getTime() - startsAt.getTime();
    if (durationMs < FIFTEEN_MINUTES_MS || durationMs > TWO_HOURS_DURATION_MS) {
      throw new ValidationError('Viewing slot duration must be between 15 and 120 minutes');
    }

    const assignedAgentId = input.agentId ?? ctx.userId;
    if (assignedAgentId !== ctx.userId) {
      if (!isAdmin) {
        throw new ForbiddenError(
          'Only tenant admins can assign viewing slots to another agent',
          ERROR_CODES.FORBIDDEN,
        );
      }
      const isMember = await this.deps.isActiveTenantMember(listing.tenantId, assignedAgentId);
      if (!isMember) {
        throw new ValidationError('Assigned agent must be an active member of this workspace');
      }
    }

    let depositRwf = input.depositRwf;
    if (depositRwf === undefined) {
      const tenantDefault = await this.deps.findTenantDefaultDeposit(listing.tenantId);
      if (tenantDefault === null) {
        throw new NotFoundError(`Workspace ${listing.tenantId} not found`, ERROR_CODES.NOT_FOUND);
      }
      depositRwf = tenantDefault;
    }

    if (!Number.isInteger(depositRwf) || depositRwf < 0 || depositRwf > MAX_DEPOSIT_RWF) {
      throw new ValidationError(
        `depositRwf must be an integer between 0 and ${String(MAX_DEPOSIT_RWF)}`,
      );
    }

    const created = await this.slotRepo.insert({
      listingId: listing.id,
      tenantId: listing.tenantId,
      agentId: assignedAgentId,
      startsAt,
      endsAt,
      depositRwf,
      status: 'open',
    });

    return toViewingSlotResponse(created);
  }

  /**
   * Public: returns open future slots only `[{ id, startsAt, endsAt, depositRwf }]`.
   * `from` defaults to now; `to` defaults to +14 days (max 30 days after `from`).
   */
  public async listOpen(
    listingId: string,
    query: ListSlotsQuery = {},
  ): Promise<PublicViewingSlotItem[]> {
    const listing = await this.deps.findListingById(listingId);
    if (!listing || listing.status !== 'published') {
      throw new NotFoundError(`Listing ${listingId} not found`, ERROR_CODES.NOT_FOUND, {
        listingId,
      });
    }

    const now = this.nowFn();
    const parsedFrom = query.from !== undefined ? new Date(query.from) : now;
    if (Number.isNaN(parsedFrom.getTime())) {
      throw new ValidationError("Invalid 'from' timestamp");
    }

    const parsedTo =
      query.to !== undefined
        ? new Date(query.to)
        : new Date(parsedFrom.getTime() + FOURTEEN_DAYS_MS);
    if (Number.isNaN(parsedTo.getTime())) {
      throw new ValidationError("Invalid 'to' timestamp");
    }

    if (parsedTo.getTime() < parsedFrom.getTime()) {
      throw new ValidationError("'to' must be after 'from'");
    }

    if (parsedTo.getTime() - parsedFrom.getTime() > THIRTY_DAYS_MS) {
      throw new ValidationError("'to' cannot be more than 30 days after 'from'");
    }

    // Enforce open future slots only
    const effectiveFrom = parsedFrom.getTime() < now.getTime() ? now : parsedFrom;
    if (parsedTo.getTime() < effectiveFrom.getTime()) {
      return [];
    }

    const slots = await this.slotRepo.listOpenByListing(listingId, effectiveFrom, parsedTo);
    return slots.map((slot) => ({
      id: slot.id,
      startsAt: slot.startsAt.toISOString(),
      endsAt: slot.endsAt.toISOString(),
      depositRwf: slot.depositRwf,
    }));
  }

  /**
   * DELETE /v1/slots/{id}: Slot owner agent or Tenant admin.
   * Throws 409 SLOT_HAS_BOOKING if an active booking exists on the slot.
   */
  public async cancel(slotId: string): Promise<void> {
    const ctx = getContext();
    if (!ctx?.userId) {
      throw new UnauthorizedError('Authentication required', ERROR_CODES.UNAUTHENTICATED);
    }
    if (!ctx.tenantId || !ctx.tenantRole) {
      throw new ForbiddenError('Active workspace membership required', ERROR_CODES.FORBIDDEN);
    }

    const slot = await this.deps.findSlotById(slotId);
    if (!slot || slot.tenantId !== ctx.tenantId) {
      throw new NotFoundError(`Slot ${slotId} not found`, ERROR_CODES.NOT_FOUND, { slotId });
    }

    const isAdmin = ctx.tenantRole === 'admin';
    const isSlotOwner = slot.agentId === ctx.userId;
    if (!isAdmin && !isSlotOwner) {
      throw new ForbiddenError(
        'Only the slot owner agent or a tenant admin can cancel this viewing slot',
        ERROR_CODES.FORBIDDEN,
      );
    }

    const cancelled = await this.slotRepo.cancelIfNoActiveBooking(slotId, ctx.tenantId);
    if (!cancelled) {
      throw new ConflictError(
        'Cannot cancel viewing slot because it has an active booking or is already closed',
        ERROR_CODES.SLOT_HAS_BOOKING,
        { slotId },
      );
    }
  }
}
export const slotService = new SlotService();
