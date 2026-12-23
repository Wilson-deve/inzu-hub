import type { DbTransaction } from '../../../db/index.js';
import type { LedgerTransaction, NewLedgerEntry } from '../../../db/schema/ledger.js';
import { ERROR_CODES, UnprocessableError, ValidationError } from '../../../shared/errors/index.js';
import {
  assertBalanced,
  buildDepositReceivedEntries,
  buildForfeitEntries,
  buildRefundEntries,
  type LedgerEntrySpec,
} from './ledger.domain.js';
import { LedgerRepository } from './ledger.repository.js';

export interface PostLedgerResult {
  transaction: LedgerTransaction;
  created: boolean;
}

export interface PostDepositReceivedInput {
  depositId: string;
  amountRwf: number;
  description?: string;
}

export interface PostRefundInput {
  depositId: string;
  amountRwf: number;
  description?: string;
}

export interface PostForfeitInput {
  depositId: string;
  tenantId: string;
  amountRwf: number;
  feeRwf?: number;
  description?: string;
}

export class LedgerService {
  constructor(private readonly repo: LedgerRepository = new LedgerRepository()) {}

  private async postEntries(
    tx: DbTransaction,
    params: {
      depositId: string;
      type: 'deposit_received' | 'refund' | 'forfeit';
      idempotencyKey: string;
      description: string;
      tenantId?: string;
      specs: LedgerEntrySpec[];
    },
  ): Promise<PostLedgerResult> {
    assertBalanced(params.specs);

    const { transaction, created } = await this.repo.insertTransactionIdempotent(
      {
        depositId: params.depositId,
        type: params.type,
        idempotencyKey: params.idempotencyKey,
        description: params.description,
      },
      tx,
    );

    if (!created) {
      return { transaction, created: false };
    }

    const accountMap = await this.repo.ensureAccountsForPosting(params.tenantId, tx);

    const entryRows: NewLedgerEntry[] = params.specs.map((spec) => {
      const accountId = accountMap.get(spec.accountCode);
      if (!accountId) {
        throw new Error(`Missing accountId for ledger account '${spec.accountCode}'`);
      }
      return {
        transactionId: transaction.id,
        accountId,
        direction: spec.direction,
        amountRwf: spec.amountRwf,
      };
    });

    await this.repo.insertEntries(entryRows, tx);

    return { transaction, created: true };
  }

  /**
   * PAY-03: Records receipt of a deposit (`deposit_received:{depositId}`).
   * DEBIT PROVIDER_CLEARING, CREDIT DEPOSITS_HELD.
   * Idempotent: posting twice with the same `depositId` is a no-op on replay.
   */
  public async postDepositReceived(
    tx: DbTransaction,
    input: PostDepositReceivedInput,
  ): Promise<PostLedgerResult> {
    const specs = buildDepositReceivedEntries(input.amountRwf);
    return this.postEntries(tx, {
      depositId: input.depositId,
      type: 'deposit_received',
      idempotencyKey: `deposit_received:${input.depositId}`,
      description: input.description ?? `Deposit received for deposit ${input.depositId}`,
      specs,
    });
  }

  /**
   * PAY-03 & PAY-04: Records a deposit refund (`refund:{depositId}`).
   * DEBIT DEPOSITS_HELD, CREDIT REFUNDS_PAYABLE.
   * Enforces that refund amount cannot exceed net amount currently held for the deposit.
   * Idempotent: posting twice with the same `depositId` is a no-op on replay.
   */
  public async postRefund(tx: DbTransaction, input: PostRefundInput): Promise<PostLedgerResult> {
    const idempotencyKey = `refund:${input.depositId}`;

    // Fast-path replay check before checking held balance
    const existing = await this.repo.findTransactionByIdempotencyKey(idempotencyKey, tx);
    if (existing) {
      return { transaction: existing, created: false };
    }

    const specs = buildRefundEntries(input.amountRwf);
    const netHeld = await this.repo.getNetHeldForDeposit(input.depositId, tx);
    if (input.amountRwf > netHeld) {
      throw new UnprocessableError(
        `Refund amount (${String(input.amountRwf)} RWF) exceeds held deposit balance (${String(netHeld)} RWF)`,
        ERROR_CODES.INVALID_TRANSITION,
        { depositId: input.depositId, requestedRwf: input.amountRwf, netHeldRwf: netHeld },
      );
    }

    return this.postEntries(tx, {
      depositId: input.depositId,
      type: 'refund',
      idempotencyKey,
      description: input.description ?? `Refund recorded for deposit ${input.depositId}`,
      specs,
    });
  }

  /**
   * PAY-03: Records deposit forfeiture on renter no-show (`forfeit:{depositId}`).
   * DEBIT DEPOSITS_HELD, CREDIT AGENCY_PAYABLE:{tenantId}, optional CREDIT PLATFORM_REVENUE.
   * Idempotent: posting twice with the same `depositId` is a no-op on replay.
   */
  public async postForfeit(tx: DbTransaction, input: PostForfeitInput): Promise<PostLedgerResult> {
    if (!input.tenantId || input.tenantId.trim().length === 0) {
      throw new ValidationError('tenantId is required when posting deposit forfeit');
    }

    const idempotencyKey = `forfeit:${input.depositId}`;

    const existing = await this.repo.findTransactionByIdempotencyKey(idempotencyKey, tx);
    if (existing) {
      return { transaction: existing, created: false };
    }

    const specs = buildForfeitEntries({
      amountRwf: input.amountRwf,
      tenantId: input.tenantId,
      ...(input.feeRwf !== undefined ? { feeRwf: input.feeRwf } : {}),
    });

    const netHeld = await this.repo.getNetHeldForDeposit(input.depositId, tx);
    if (input.amountRwf > netHeld) {
      throw new UnprocessableError(
        `Forfeit amount (${String(input.amountRwf)} RWF) exceeds held deposit balance (${String(netHeld)} RWF)`,
        ERROR_CODES.INVALID_TRANSITION,
        { depositId: input.depositId, requestedRwf: input.amountRwf, netHeldRwf: netHeld },
      );
    }

    return this.postEntries(tx, {
      depositId: input.depositId,
      type: 'forfeit',
      idempotencyKey,
      tenantId: input.tenantId,
      description: input.description ?? `Deposit forfeited for deposit ${input.depositId}`,
      specs,
    });
  }
}

export const ledgerService = new LedgerService();
