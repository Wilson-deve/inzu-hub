import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { db } from '../../../db/index.js';
import { users } from '../../../db/schema/identity.js';
import type { Deposit } from '../../../db/schema/payments.js';
import { viewingBookings, viewingSlots } from '../../../db/schema/viewings.js';
import {
  BadGatewayError,
  ConflictError,
  ERROR_CODES,
  ForbiddenError,
  GoneError,
  NotFoundError,
  ServiceUnavailableError,
  UnprocessableError,
  ValidationError,
} from '../../../shared/errors/index.js';
import {
  MomoClient,
  momoClient,
  type RequestToPayInput,
} from '../../../shared/integrations/momo.client.js';
import { DepositRepository } from '../repositories/deposit.repository.js';

const RWANDA_PHONE_REGEX = /^\+2507\d{8}$/;

export interface DepositBookingInfo {
  id: string;
  renterId: string;
  tenantId: string;
  status: string;
  holdExpiresAt: Date | null;
  depositRwf: number;
}

export interface DepositResponse {
  id: string;
  bookingId: string;
  payerId: string;
  amountRwf: number;
  status: Deposit['status'];
  provider: Deposit['provider'];
  providerReference: string;
  phone: string;
  failureReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DepositBookingLookup {
  findBookingForDeposit(bookingId: string): Promise<DepositBookingInfo | null>;
}

const defaultBookingLookup: DepositBookingLookup = {
  async findBookingForDeposit(bookingId: string): Promise<DepositBookingInfo | null> {
    const [row] = await db
      .select({
        id: viewingBookings.id,
        renterId: viewingBookings.renterId,
        tenantId: viewingBookings.tenantId,
        status: viewingBookings.status,
        holdExpiresAt: viewingBookings.holdExpiresAt,
        depositRwf: viewingSlots.depositRwf,
      })
      .from(viewingBookings)
      .innerJoin(viewingSlots, eq(viewingBookings.slotId, viewingSlots.id))
      .where(eq(viewingBookings.id, bookingId))
      .limit(1);

    return row ?? null;
  },
};

export function toDepositResponse(row: Deposit): DepositResponse {
  return {
    id: row.id,
    bookingId: row.bookingId,
    payerId: row.payerId,
    amountRwf: row.amountRwf,
    status: row.status,
    provider: row.provider,
    providerReference: row.providerReference,
    phone: row.phone,
    failureReason: row.failureReason,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export class DepositService {
  constructor(
    private readonly repo: DepositRepository = new DepositRepository(),
    private readonly momo: Pick<MomoClient, 'requestToPay'> = momoClient,
    private readonly bookingLookup: DepositBookingLookup = defaultBookingLookup,
    private readonly nowFn: () => Date = () => new Date(),
  ) {}

  /**
   * PAY-01: Initiates an MTN MoMo Request-to-Pay for a held viewing booking.
   */
  public async initiate(
    bookingId: string,
    userId: string,
    phone: string | undefined,
    idempotencyKey: string,
  ): Promise<DepositResponse> {
    let trimmedPhone = phone?.trim() ?? '';
    if (!RWANDA_PHONE_REGEX.test(trimmedPhone)) {
      // Fall back to user's profile phone
      const [userRow] = await db
        .select({ phone: users.phone })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);
      trimmedPhone = userRow?.phone?.trim() ?? '';
      if (!RWANDA_PHONE_REGEX.test(trimmedPhone)) {
        throw new UnprocessableError(
          'Phone number must match +2507XXXXXXXX',
          ERROR_CODES.INVALID_PHONE,
        );
      }
    }

    const trimmedKey = idempotencyKey.trim();
    if (trimmedKey.length < 8 || trimmedKey.length > 64) {
      throw new ValidationError('Idempotency-Key must be between 8 and 64 characters');
    }

    // Service-level replay check per (payerId, idempotencyKey)
    const existingByKey = await this.repo.findByPayerAndIdempotencyKey(userId, trimmedKey);
    if (existingByKey) {
      if (existingByKey.bookingId !== bookingId || existingByKey.phone !== trimmedPhone) {
        throw new ConflictError(
          'Idempotency-Key has already been used for a different deposit request',
          ERROR_CODES.IDEMPOTENCY_KEY_REUSED,
        );
      }
      return toDepositResponse(existingByKey);
    }

    const booking = await this.bookingLookup.findBookingForDeposit(bookingId);
    if (!booking || booking.renterId !== userId) {
      throw new NotFoundError(`Booking ${bookingId} not found`, ERROR_CODES.NOT_FOUND, {
        bookingId,
      });
    }

    const alreadyPaid = await this.repo.hasSucceededForBooking(bookingId);
    if (alreadyPaid || booking.status === 'confirmed') {
      throw new ConflictError(
        'A deposit has already succeeded for this booking',
        ERROR_CODES.DEPOSIT_ALREADY_PAID,
        { bookingId },
      );
    }

    const now = this.nowFn();
    if (
      booking.status === 'expired' ||
      (booking.holdExpiresAt !== null && booking.holdExpiresAt.getTime() <= now.getTime())
    ) {
      throw new GoneError(
        'Viewing hold has expired; please reserve a new slot',
        ERROR_CODES.HOLD_EXPIRED,
        { bookingId },
      );
    }

    if (booking.status !== 'held') {
      throw new ConflictError(
        `Cannot pay deposit for booking in '${booking.status}' status`,
        ERROR_CODES.INVALID_TRANSITION,
        { bookingId, status: booking.status },
      );
    }

    // 1. Insert deposit row in `initiated` status with generated `providerReference`
    const providerReference = randomUUID();
    const initiated = await this.repo.insert({
      bookingId,
      payerId: userId,
      amountRwf: booking.depositRwf,
      status: 'initiated',
      provider: 'momo',
      providerReference,
      idempotencyKey: trimmedKey,
      phone: trimmedPhone,
    });

    // 2. Call MTN MoMo Request-to-Pay
    const payload: RequestToPayInput = {
      amountRwf: booking.depositRwf,
      phone: trimmedPhone,
      externalId: bookingId,
      referenceId: providerReference,
    };

    try {
      await this.momo.requestToPay(payload);
    } catch (err: unknown) {
      const reason = err instanceof Error ? err.message : 'MoMo requestToPay failed';
      await this.repo.updateStatus(initiated.id, 'failed', reason);
      if (err instanceof ServiceUnavailableError) {
        throw new BadGatewayError(
          'Payment provider is currently unavailable',
          ERROR_CODES.PROVIDER_UNAVAILABLE,
        );
      }
      throw err;
    }

    // 3. Transition deposit to `pending` awaiting provider callback
    const pending = await this.repo.updateStatus(initiated.id, 'pending');
    return toDepositResponse(pending ?? { ...initiated, status: 'pending' });
  }

  /**
   * Fetches a single deposit record by ID (accessible only to the payer or a member of the booking's tenant).
   */
  public async get(
    depositId: string,
    caller: { userId: string; tenantId?: string; systemRole?: string },
  ): Promise<DepositResponse> {
    const deposit = await this.repo.findById(depositId);
    if (!deposit) {
      throw new NotFoundError(`Deposit ${depositId} not found`, ERROR_CODES.NOT_FOUND, {
        depositId,
      });
    }

    const isPayer = deposit.payerId === caller.userId;
    const isPlatformAdmin = caller.systemRole === 'platform_admin';

    if (!isPayer && !isPlatformAdmin) {
      const booking = await this.bookingLookup.findBookingForDeposit(deposit.bookingId);
      const isTenantMember = caller.tenantId !== undefined && booking?.tenantId === caller.tenantId;
      if (!isTenantMember) {
        throw new ForbiddenError(
          `Access to deposit ${depositId} is forbidden`,
          ERROR_CODES.FORBIDDEN,
        );
      }
    }

    return toDepositResponse(deposit);
  }
}

export const depositService = new DepositService();
