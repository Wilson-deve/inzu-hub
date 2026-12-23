import { and, eq, inArray, sql } from 'drizzle-orm';
import { db, type DbOrTx, type DbTransaction } from '../../../db/index.js';
import {
  ledgerAccounts,
  ledgerEntries,
  ledgerTransactions,
  type LedgerAccount,
  type LedgerEntry,
  type LedgerTransaction,
  type NewLedgerAccount,
  type NewLedgerEntry,
  type NewLedgerTransaction,
} from '../../../db/schema/ledger.js';
import { agencyPayableAccountCode, SYSTEM_LEDGER_ACCOUNTS } from './ledger.domain.js';

export class LedgerRepository {
  /**
   * Ensures a ledger account exists (`INSERT ... ON CONFLICT (code) DO NOTHING`)
   * and returns the resolved account row.
   */
  public async ensureAccount(
    data: NewLedgerAccount,
    executor: DbOrTx = db,
  ): Promise<LedgerAccount> {
    await executor
      .insert(ledgerAccounts)
      .values(data)
      .onConflictDoNothing({ target: ledgerAccounts.code });

    const [account] = await executor
      .select()
      .from(ledgerAccounts)
      .where(eq(ledgerAccounts.code, data.code))
      .limit(1);

    if (!account) {
      throw new Error(`Failed to resolve ledger account '${data.code}'`);
    }

    return { ...account };
  }

  /**
   * Resolves all required system accounts (`PROVIDER_CLEARING`, `DEPOSITS_HELD`,
   * `REFUNDS_PAYABLE`, `PLATFORM_REVENUE`) and optionally `AGENCY_PAYABLE:{tenantId}`
   * into a `Map<code, accountId>`.
   */
  public async ensureAccountsForPosting(
    tenantId: string | undefined,
    executor: DbOrTx = db,
  ): Promise<Map<string, string>> {
    const accountsToEnsure: NewLedgerAccount[] = [
      {
        code: SYSTEM_LEDGER_ACCOUNTS.PROVIDER_CLEARING,
        kind: 'asset',
        currency: 'RWF',
      },
      {
        code: SYSTEM_LEDGER_ACCOUNTS.DEPOSITS_HELD,
        kind: 'liability',
        currency: 'RWF',
      },
      {
        code: SYSTEM_LEDGER_ACCOUNTS.REFUNDS_PAYABLE,
        kind: 'liability',
        currency: 'RWF',
      },
      {
        code: SYSTEM_LEDGER_ACCOUNTS.PLATFORM_REVENUE,
        kind: 'revenue',
        currency: 'RWF',
      },
    ];

    if (tenantId !== undefined) {
      accountsToEnsure.push({
        code: agencyPayableAccountCode(tenantId),
        kind: 'liability',
        tenantId,
        currency: 'RWF',
      });
    }

    const map = new Map<string, string>();
    for (const spec of accountsToEnsure) {
      const account = await this.ensureAccount(spec, executor);
      map.set(account.code, account.id);
    }

    return map;
  }

  /**
   * Finds an existing ledger transaction by its unique `idempotencyKey`.
   */
  public async findTransactionByIdempotencyKey(
    idempotencyKey: string,
    executor: DbOrTx = db,
  ): Promise<LedgerTransaction | null> {
    const [found] = await executor
      .select()
      .from(ledgerTransactions)
      .where(eq(ledgerTransactions.idempotencyKey, idempotencyKey))
      .limit(1);

    return found ? { ...found } : null;
  }

  /**
   * Attempts to insert a new ledger transaction (`ON CONFLICT (idempotency_key) DO NOTHING`).
   * Returns `{ transaction, created: true }` when newly inserted, or `{ transaction, created: false }`
   * when an identical `idempotencyKey` was already posted.
   */
  public async insertTransactionIdempotent(
    data: NewLedgerTransaction,
    tx: DbTransaction,
  ): Promise<{ transaction: LedgerTransaction; created: boolean }> {
    const [inserted] = await tx
      .insert(ledgerTransactions)
      .values(data)
      .onConflictDoNothing({ target: ledgerTransactions.idempotencyKey })
      .returning();

    if (inserted) {
      return { transaction: { ...inserted }, created: true };
    }

    const existing = await this.findTransactionByIdempotencyKey(data.idempotencyKey, tx);
    if (!existing) {
      throw new Error(`Failed to resolve existing ledger transaction '${data.idempotencyKey}'`);
    }

    return { transaction: existing, created: false };
  }

  /**
   * Inserts balanced double-entry lines for a newly created `ledger_transactions` row.
   */
  public async insertEntries(entries: NewLedgerEntry[], tx: DbTransaction): Promise<LedgerEntry[]> {
    const inserted = await tx.insert(ledgerEntries).values(entries).returning();
    return inserted.map((row) => ({ ...row }));
  }

  /**
   * Calculates the net RWF amount currently held in `DEPOSITS_HELD` for a given `depositId`
   * (`SUM(credits to DEPOSITS_HELD) - SUM(debits to DEPOSITS_HELD)` across transactions linked to `depositId`).
   */
  public async getNetHeldForDeposit(depositId: string, executor: DbOrTx = db): Promise<number> {
    const [heldAccount] = await executor
      .select({ id: ledgerAccounts.id })
      .from(ledgerAccounts)
      .where(eq(ledgerAccounts.code, SYSTEM_LEDGER_ACCOUNTS.DEPOSITS_HELD))
      .limit(1);

    if (!heldAccount) {
      return 0;
    }

    const [row] = await executor
      .select({
        netHeld: sql<string>`
          COALESCE(
            SUM(
              CASE
                WHEN ${ledgerEntries.direction} = 'credit' THEN ${ledgerEntries.amountRwf}
                ELSE -${ledgerEntries.amountRwf}
              END
            ),
            0
          )
        `,
      })
      .from(ledgerEntries)
      .innerJoin(ledgerTransactions, eq(ledgerEntries.transactionId, ledgerTransactions.id))
      .where(
        and(
          eq(ledgerTransactions.depositId, depositId),
          eq(ledgerEntries.accountId, heldAccount.id),
          inArray(ledgerTransactions.type, ['deposit_received', 'refund', 'forfeit']),
        ),
      );

    return Number(row?.netHeld ?? 0);
  }
}

export const ledgerRepository = new LedgerRepository();
