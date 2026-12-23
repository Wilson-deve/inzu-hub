import type { LedgerEntryDirection, LedgerTransactionType } from '../../../db/schema/ledger.js';
import type { DepositStatus, PaymentProvider } from '../../../db/schema/payments.js';

export interface InitiateDepositRequest {
  /**
   * Rwandan mobile number (+2507XXXXXXXX). Defaults to authenticated user's profile phone.
   */
  phone?: string;
}

export interface InitiateDepositResponse {
  depositId: string;
  status: 'pending';
}

export interface DepositSummaryResponse {
  id: string;
  status: DepositStatus;
  amountRwf: number;
  bookingId: string;
  updatedAt: string;
}

export interface AdminListDepositsQuery {
  status?: DepositStatus;
  tenantId?: string;
  from?: string;
  to?: string;
  /**
   * @isInt
   * @minimum 1
   * @maximum 50
   */
  limit?: number;
  cursor?: string;
}

export interface AdminDepositItemDto {
  id: string;
  bookingId: string;
  tenantId: string;
  payerId: string;
  amountRwf: number;
  status: DepositStatus;
  provider: PaymentProvider;
  providerReference: string;
  phone: string;
  failureReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AdminListLedgerTransactionsQuery {
  depositId?: string;
  type?: LedgerTransactionType;
  from?: string;
  to?: string;
  /**
   * @isInt
   * @minimum 1
   * @maximum 50
   */
  limit?: number;
  cursor?: string;
}

export interface AdminLedgerEntryDto {
  id: string;
  accountId: string;
  accountCode: string;
  direction: LedgerEntryDirection;
  amountRwf: number;
  createdAt: string;
}

export interface AdminLedgerTransactionItemDto {
  id: string;
  depositId: string | null;
  type: LedgerTransactionType;
  idempotencyKey: string;
  description: string;
  createdAt: string;
  entries: AdminLedgerEntryDto[];
  balanced: boolean;
}
