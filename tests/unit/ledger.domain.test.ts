import { describe, expect, it } from 'vitest';
import {
  agencyPayableAccountCode,
  assertBalanced,
  buildDepositReceivedEntries,
  buildForfeitEntries,
  buildRefundEntries,
  buildRefundPayoutEntries,
  InvalidLedgerAmountError,
  SYSTEM_LEDGER_ACCOUNTS,
  UnbalancedLedgerError,
} from '../../src/modules/payments/ledger/ledger.domain.js';

describe('Ledger Domain Pure Functions (PAY-03)', () => {
  const tenantId = '11111111-1111-4111-8111-111111111101';

  it('produces balanced entries for deposit_received', () => {
    const entries = buildDepositReceivedEntries(10_000);
    expect(() => {
      assertBalanced(entries);
    }).not.toThrow();
    expect(entries).toEqual([
      {
        accountCode: SYSTEM_LEDGER_ACCOUNTS.PROVIDER_CLEARING,
        direction: 'debit',
        amountRwf: 10_000,
      },
      {
        accountCode: SYSTEM_LEDGER_ACCOUNTS.DEPOSITS_HELD,
        direction: 'credit',
        amountRwf: 10_000,
      },
    ]);
  });

  it('produces balanced entries for refund and refund payout', () => {
    const refundEntries = buildRefundEntries(15_000);
    expect(() => {
      assertBalanced(refundEntries);
    }).not.toThrow();
    expect(refundEntries).toEqual([
      {
        accountCode: SYSTEM_LEDGER_ACCOUNTS.DEPOSITS_HELD,
        direction: 'debit',
        amountRwf: 15_000,
      },
      {
        accountCode: SYSTEM_LEDGER_ACCOUNTS.REFUNDS_PAYABLE,
        direction: 'credit',
        amountRwf: 15_000,
      },
    ]);

    const payoutEntries = buildRefundPayoutEntries(15_000);
    expect(() => {
      assertBalanced(payoutEntries);
    }).not.toThrow();
    expect(payoutEntries).toEqual([
      {
        accountCode: SYSTEM_LEDGER_ACCOUNTS.REFUNDS_PAYABLE,
        direction: 'debit',
        amountRwf: 15_000,
      },
      {
        accountCode: SYSTEM_LEDGER_ACCOUNTS.PROVIDER_CLEARING,
        direction: 'credit',
        amountRwf: 15_000,
      },
    ]);
  });

  it('produces balanced entries for forfeit with and without platform fee', () => {
    // Without platform fee -> 2 entries
    const noFeeEntries = buildForfeitEntries({ amountRwf: 10_000, tenantId });
    expect(() => {
      assertBalanced(noFeeEntries);
    }).not.toThrow();
    expect(noFeeEntries).toEqual([
      {
        accountCode: SYSTEM_LEDGER_ACCOUNTS.DEPOSITS_HELD,
        direction: 'debit',
        amountRwf: 10_000,
      },
      {
        accountCode: agencyPayableAccountCode(tenantId),
        direction: 'credit',
        amountRwf: 10_000,
      },
    ]);

    // With platform fee -> 3 entries (10,000 debit = 8,500 agency + 1,500 platform)
    const withFeeEntries = buildForfeitEntries({
      amountRwf: 10_000,
      tenantId,
      feeRwf: 1_500,
    });
    expect(() => {
      assertBalanced(withFeeEntries);
    }).not.toThrow();
    expect(withFeeEntries).toEqual([
      {
        accountCode: SYSTEM_LEDGER_ACCOUNTS.DEPOSITS_HELD,
        direction: 'debit',
        amountRwf: 10_000,
      },
      {
        accountCode: agencyPayableAccountCode(tenantId),
        direction: 'credit',
        amountRwf: 8_500,
      },
      {
        accountCode: SYSTEM_LEDGER_ACCOUNTS.PLATFORM_REVENUE,
        direction: 'credit',
        amountRwf: 1_500,
      },
    ]);
  });

  it('rejects non-positive or non-integer amounts and unbalanced entry lists', () => {
    expect(() => buildDepositReceivedEntries(0)).toThrow(InvalidLedgerAmountError);
    expect(() => buildDepositReceivedEntries(-500)).toThrow(InvalidLedgerAmountError);
    expect(() => buildDepositReceivedEntries(100.5)).toThrow(InvalidLedgerAmountError);

    expect(() => {
      assertBalanced([
        { accountCode: 'PROVIDER_CLEARING', direction: 'debit', amountRwf: 10_000 },
        { accountCode: 'DEPOSITS_HELD', direction: 'credit', amountRwf: 9_000 },
      ]);
    }).toThrow(UnbalancedLedgerError);

    expect(() => {
      assertBalanced([{ accountCode: 'PROVIDER_CLEARING', direction: 'debit', amountRwf: 10_000 }]);
    }).toThrow(UnbalancedLedgerError);
  });
});
