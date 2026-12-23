import { randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../src/db/index.js';
import { ledgerAccounts, ledgerEntries, ledgerTransactions } from '../../src/db/schema/ledger.js';

describe('Ledger Immutability & Balance Triggers (tests/integration/ledger-rules.test.ts)', () => {
  const suffix = randomUUID().slice(0, 8);
  let clearingAccountId = '';
  let heldAccountId = '';
  const createdTxIds: string[] = [];

  beforeAll(async () => {
    const [acc1, acc2] = await db
      .insert(ledgerAccounts)
      .values([
        {
          code: `TEST_CLEARING_${suffix}`,
          kind: 'asset',
          currency: 'RWF',
        },
        {
          code: `TEST_HELD_${suffix}`,
          kind: 'liability',
          currency: 'RWF',
        },
      ])
      .returning({ id: ledgerAccounts.id });

    if (!acc1 || !acc2) throw new Error('Failed to seed test ledger accounts');
    clearingAccountId = acc1.id;
    heldAccountId = acc2.id;
  });

  afterAll(async () => {
    // Note: triggers block DELETE on ledger_entries/ledger_transactions directly;
    // disable user triggers only in test teardown so test data cleans up cleanly.
    if (createdTxIds.length > 0) {
      await db.transaction(async (tx) => {
        await tx.execute('ALTER TABLE ledger_entries DISABLE TRIGGER USER');
        await tx.execute('ALTER TABLE ledger_transactions DISABLE TRIGGER USER');
        await tx.delete(ledgerEntries).where(inArray(ledgerEntries.transactionId, createdTxIds));
        await tx.delete(ledgerTransactions).where(inArray(ledgerTransactions.id, createdTxIds));
        await tx.execute('ALTER TABLE ledger_entries ENABLE TRIGGER USER');
        await tx.execute('ALTER TABLE ledger_transactions ENABLE TRIGGER USER');
      });
    }
    if (clearingAccountId && heldAccountId) {
      await db
        .delete(ledgerAccounts)
        .where(inArray(ledgerAccounts.id, [clearingAccountId, heldAccountId]));
    }
  });

  it('allows balanced double-entry transactions and blocks UPDATE/DELETE on ledger_entries and ledger_transactions', async () => {
    const txRecord = await db.transaction(async (tx) => {
      const [createdTx] = await tx
        .insert(ledgerTransactions)
        .values({
          type: 'deposit_received',
          idempotencyKey: `bal-${suffix}`,
          description: 'Balanced deposit receipt test',
        })
        .returning();
      if (!createdTx) throw new Error('Failed to insert ledger transaction');

      await tx.insert(ledgerEntries).values([
        {
          transactionId: createdTx.id,
          accountId: clearingAccountId,
          direction: 'debit',
          amountRwf: 10_000,
        },
        {
          transactionId: createdTx.id,
          accountId: heldAccountId,
          direction: 'credit',
          amountRwf: 10_000,
        },
      ]);

      return createdTx;
    });

    createdTxIds.push(txRecord.id);

    const entries = await db
      .select()
      .from(ledgerEntries)
      .where(eq(ledgerEntries.transactionId, txRecord.id));
    expect(entries).toHaveLength(2);
    const firstEntry = entries[0];
    if (!firstEntry) throw new Error('Expected first ledger entry');

    const expectImmutableError = async (promise: Promise<unknown>) => {
      const err = await promise.catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      const msg = ((err as Error).cause as Error | undefined)?.message ?? (err as Error).message;
      expect(msg).toMatch(/immutable/i);
    };

    // 1. UPDATE on ledger_entries fails
    await expectImmutableError(
      db
        .update(ledgerEntries)
        .set({ amountRwf: 12_000 })
        .where(eq(ledgerEntries.id, firstEntry.id)),
    );

    // 2. DELETE on ledger_entries fails
    await expectImmutableError(db.delete(ledgerEntries).where(eq(ledgerEntries.id, firstEntry.id)));

    // 3. UPDATE on ledger_transactions fails
    await expectImmutableError(
      db
        .update(ledgerTransactions)
        .set({ description: 'Tampered description' })
        .where(eq(ledgerTransactions.id, txRecord.id)),
    );

    // 4. DELETE on ledger_transactions fails
    await expectImmutableError(
      db.delete(ledgerTransactions).where(eq(ledgerTransactions.id, txRecord.id)),
    );
  });

  it('rejects unbalanced transactions at COMMIT time', async () => {
    // Case A: Debits (10,000) != Credits (9,500)
    await expect(
      db.transaction(async (tx) => {
        const [unbalancedTx] = await tx
          .insert(ledgerTransactions)
          .values({
            type: 'deposit_received',
            idempotencyKey: `unbal-1-${suffix}`,
            description: 'Unbalanced amounts test',
          })
          .returning({ id: ledgerTransactions.id });
        if (!unbalancedTx) throw new Error('Failed to insert tx');

        await tx.insert(ledgerEntries).values([
          {
            transactionId: unbalancedTx.id,
            accountId: clearingAccountId,
            direction: 'debit',
            amountRwf: 10_000,
          },
          {
            transactionId: unbalancedTx.id,
            accountId: heldAccountId,
            direction: 'credit',
            amountRwf: 9_500,
          },
        ]);
      }),
    ).rejects.toSatisfy((e: unknown) =>
      /Unbalanced ledger transaction/i.test(
        ((e as Error).cause as Error | undefined)?.message ?? (e as Error).message,
      ),
    );

    // Case B: Single-sided debit entry with no offsetting credit
    await expect(
      db.transaction(async (tx) => {
        const [singleEntryTx] = await tx
          .insert(ledgerTransactions)
          .values({
            type: 'fee',
            idempotencyKey: `unbal-2-${suffix}`,
            description: 'Single entry test',
          })
          .returning({ id: ledgerTransactions.id });
        if (!singleEntryTx) throw new Error('Failed to insert tx');

        await tx.insert(ledgerEntries).values({
          transactionId: singleEntryTx.id,
          accountId: clearingAccountId,
          direction: 'debit',
          amountRwf: 5_000,
        });
      }),
    ).rejects.toSatisfy((e: unknown) =>
      /Unbalanced ledger transaction/i.test(
        ((e as Error).cause as Error | undefined)?.message ?? (e as Error).message,
      ),
    );
  });
});
