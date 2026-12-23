export const SYSTEM_LEDGER_ACCOUNTS = {
  PROVIDER_CLEARING: 'PROVIDER_CLEARING',
  DEPOSITS_HELD: 'DEPOSITS_HELD',
  REFUNDS_PAYABLE: 'REFUNDS_PAYABLE',
  PLATFORM_REVENUE: 'PLATFORM_REVENUE',
} as const;

export type SystemLedgerAccountCode =
  (typeof SYSTEM_LEDGER_ACCOUNTS)[keyof typeof SYSTEM_LEDGER_ACCOUNTS];

export type LedgerDirection = 'debit' | 'credit';

export interface LedgerEntrySpec {
  accountCode: string;
  direction: LedgerDirection;
  amountRwf: number;
}

export class UnbalancedLedgerError extends Error {
  public readonly totalDebits: number;
  public readonly totalCredits: number;

  constructor(totalDebits: number, totalCredits: number, message?: string) {
    super(
      message ??
        `Ledger entries are unbalanced: debits (${String(totalDebits)} RWF) != credits (${String(totalCredits)} RWF)`,
    );
    this.name = 'UnbalancedLedgerError';
    this.totalDebits = totalDebits;
    this.totalCredits = totalCredits;
  }
}

export class InvalidLedgerAmountError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidLedgerAmountError';
  }
}

/**
 * Returns the canonical account code for a tenant workspace's payable liability account.
 */
export function agencyPayableAccountCode(tenantId: string): string {
  const trimmed = tenantId.trim();
  if (!trimmed) {
    throw new InvalidLedgerAmountError('tenantId is required for AGENCY_PAYABLE account code');
  }
  return `AGENCY_PAYABLE:${trimmed}`;
}

function assertPositiveIntegerRwf(amountRwf: number, label = 'amountRwf'): void {
  if (!Number.isInteger(amountRwf) || amountRwf <= 0) {
    throw new InvalidLedgerAmountError(
      `${label} must be a positive integer in RWF (received ${String(amountRwf)})`,
    );
  }
}

/**
 * Verifies that `entries` has at least 2 lines, every line has a positive integer `amountRwf`,
 * and `SUM(debit) === SUM(credit)`.
 */
export function assertBalanced(entries: readonly LedgerEntrySpec[]): void {
  if (entries.length < 2) {
    throw new UnbalancedLedgerError(
      0,
      0,
      `A double-entry transaction requires at least 2 entries (received ${String(entries.length)})`,
    );
  }

  let totalDebits = 0;
  let totalCredits = 0;

  for (const entry of entries) {
    assertPositiveIntegerRwf(entry.amountRwf, `entry(${entry.accountCode}).amountRwf`);
    if (entry.direction === 'debit') {
      totalDebits += entry.amountRwf;
    } else {
      totalCredits += entry.amountRwf;
    }
  }

  if (totalDebits !== totalCredits) {
    throw new UnbalancedLedgerError(totalDebits, totalCredits);
  }
}

/**
 * Deposit received (`deposit_received`):
 * - DEBIT  PROVIDER_CLEARING (asset increases)
 * - CREDIT DEPOSITS_HELD     (liability to renter/agency increases)
 */
export function buildDepositReceivedEntries(amountRwf: number): LedgerEntrySpec[] {
  assertPositiveIntegerRwf(amountRwf);
  const entries: LedgerEntrySpec[] = [
    {
      accountCode: SYSTEM_LEDGER_ACCOUNTS.PROVIDER_CLEARING,
      direction: 'debit',
      amountRwf,
    },
    {
      accountCode: SYSTEM_LEDGER_ACCOUNTS.DEPOSITS_HELD,
      direction: 'credit',
      amountRwf,
    },
  ];
  assertBalanced(entries);
  return entries;
}

/**
 * Refund initiated (`refund`):
 * - DEBIT  DEPOSITS_HELD   (held deposit liability decreases)
 * - CREDIT REFUNDS_PAYABLE (payable obligation to renter increases)
 */
export function buildRefundEntries(amountRwf: number): LedgerEntrySpec[] {
  assertPositiveIntegerRwf(amountRwf);
  const entries: LedgerEntrySpec[] = [
    {
      accountCode: SYSTEM_LEDGER_ACCOUNTS.DEPOSITS_HELD,
      direction: 'debit',
      amountRwf,
    },
    {
      accountCode: SYSTEM_LEDGER_ACCOUNTS.REFUNDS_PAYABLE,
      direction: 'credit',
      amountRwf,
    },
  ];
  assertBalanced(entries);
  return entries;
}

/**
 * Refund paid out via provider (`refund` settlement):
 * - DEBIT  REFUNDS_PAYABLE   (payable obligation clears)
 * - CREDIT PROVIDER_CLEARING (provider clearing asset decreases)
 */
export function buildRefundPayoutEntries(amountRwf: number): LedgerEntrySpec[] {
  assertPositiveIntegerRwf(amountRwf);
  const entries: LedgerEntrySpec[] = [
    {
      accountCode: SYSTEM_LEDGER_ACCOUNTS.REFUNDS_PAYABLE,
      direction: 'debit',
      amountRwf,
    },
    {
      accountCode: SYSTEM_LEDGER_ACCOUNTS.PROVIDER_CLEARING,
      direction: 'credit',
      amountRwf,
    },
  ];
  assertBalanced(entries);
  return entries;
}

/**
 * Deposit forfeited on renter no-show (`forfeit`):
 * - DEBIT  DEPOSITS_HELD               (`amountRwf`)
 * - CREDIT AGENCY_PAYABLE:{tenantId}   (`amountRwf - feeRwf`)
 * - CREDIT PLATFORM_REVENUE            (`feeRwf`, omitted when `feeRwf === 0`)
 */
export function buildForfeitEntries(params: {
  amountRwf: number;
  tenantId: string;
  feeRwf?: number;
}): LedgerEntrySpec[] {
  const { amountRwf, tenantId, feeRwf = 0 } = params;
  assertPositiveIntegerRwf(amountRwf);

  if (!Number.isInteger(feeRwf) || feeRwf < 0 || feeRwf >= amountRwf) {
    throw new InvalidLedgerAmountError(
      `feeRwf must be an integer >= 0 and strictly less than amountRwf (${String(amountRwf)})`,
    );
  }

  const agencyShareRwf = amountRwf - feeRwf;
  const entries: LedgerEntrySpec[] = [
    {
      accountCode: SYSTEM_LEDGER_ACCOUNTS.DEPOSITS_HELD,
      direction: 'debit',
      amountRwf,
    },
    {
      accountCode: agencyPayableAccountCode(tenantId),
      direction: 'credit',
      amountRwf: agencyShareRwf,
    },
  ];

  if (feeRwf > 0) {
    entries.push({
      accountCode: SYSTEM_LEDGER_ACCOUNTS.PLATFORM_REVENUE,
      direction: 'credit',
      amountRwf: feeRwf,
    });
  }

  assertBalanced(entries);
  return entries;
}
