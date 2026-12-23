import { and, asc, desc, eq, gte, inArray, lte, or, sql } from 'drizzle-orm';
import { db } from '../../../db/index.js';
import { ledgerAccounts, ledgerEntries, ledgerTransactions } from '../../../db/schema/ledger.js';
import { deposits } from '../../../db/schema/payments.js';
import { viewingBookings } from '../../../db/schema/viewings.js';
import { ValidationError } from '../../../shared/errors/index.js';
import { buildPage, decodeCursor, type Page } from '../../../shared/utils/pagination.js';
import type {
  AdminDepositItemDto,
  AdminLedgerEntryDto,
  AdminLedgerTransactionItemDto,
  AdminListDepositsQuery,
  AdminListLedgerTransactionsQuery,
} from '../dtos/payment.dto.js';

function parseOptionalIsoDate(raw: string | undefined, label: string): Date | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    throw new ValidationError(`Invalid '${label}' ISO 8601 timestamp`);
  }
  return parsed;
}

export class PaymentReadService {
  public async listAdminDeposits(
    query: AdminListDepositsQuery = {},
  ): Promise<Page<AdminDepositItemDto>> {
    const limit = query.limit ?? 20;
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
      throw new ValidationError('limit must be an integer between 1 and 50');
    }

    const fromDate = parseOptionalIsoDate(query.from, 'from');
    const toDate = parseOptionalIsoDate(query.to, 'to');

    const conditions = [
      ...(query.status !== undefined ? [eq(deposits.status, query.status)] : []),
      ...(query.tenantId !== undefined ? [eq(viewingBookings.tenantId, query.tenantId)] : []),
      ...(fromDate !== undefined ? [gte(deposits.createdAt, fromDate)] : []),
      ...(toDate !== undefined ? [lte(deposits.createdAt, toDate)] : []),
    ];

    if (query.cursor !== undefined) {
      const decoded = decodeCursor(query.cursor);
      if (typeof decoded.sortValue !== 'string') {
        throw new ValidationError('Invalid cursor sortValue');
      }
      const cursorDate = new Date(decoded.sortValue);
      if (Number.isNaN(cursorDate.getTime())) {
        throw new ValidationError('Invalid cursor timestamp');
      }

      const keysetClause = or(
        sql`${deposits.createdAt} < ${cursorDate.toISOString()}::timestamptz`,
        and(
          sql`${deposits.createdAt} = ${cursorDate.toISOString()}::timestamptz`,
          sql`${deposits.id} > ${decoded.id}::uuid`,
        ),
      );
      if (keysetClause) {
        conditions.push(keysetClause);
      }
    }

    const rows = await db
      .select({
        deposit: deposits,
        tenantId: viewingBookings.tenantId,
      })
      .from(deposits)
      .innerJoin(viewingBookings, eq(deposits.bookingId, viewingBookings.id))
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(desc(deposits.createdAt), asc(deposits.id))
      .limit(limit + 1);

    const mapped: AdminDepositItemDto[] = rows.map(({ deposit, tenantId }) => ({
      id: deposit.id,
      bookingId: deposit.bookingId,
      tenantId,
      payerId: deposit.payerId,
      amountRwf: deposit.amountRwf,
      status: deposit.status,
      provider: deposit.provider,
      providerReference: deposit.providerReference,
      phone: deposit.phone,
      failureReason: deposit.failureReason,
      createdAt: deposit.createdAt.toISOString(),
      updatedAt: deposit.updatedAt.toISOString(),
    }));

    return buildPage(mapped, limit, (item) => ({
      sortValue: item.createdAt,
      id: item.id,
    }));
  }

  public async listAdminLedgerTransactions(
    query: AdminListLedgerTransactionsQuery = {},
  ): Promise<Page<AdminLedgerTransactionItemDto>> {
    const limit = query.limit ?? 20;
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
      throw new ValidationError('limit must be an integer between 1 and 50');
    }

    const fromDate = parseOptionalIsoDate(query.from, 'from');
    const toDate = parseOptionalIsoDate(query.to, 'to');

    const conditions = [
      ...(query.depositId !== undefined ? [eq(ledgerTransactions.depositId, query.depositId)] : []),
      ...(query.type !== undefined ? [eq(ledgerTransactions.type, query.type)] : []),
      ...(fromDate !== undefined ? [gte(ledgerTransactions.createdAt, fromDate)] : []),
      ...(toDate !== undefined ? [lte(ledgerTransactions.createdAt, toDate)] : []),
    ];

    if (query.cursor !== undefined) {
      const decoded = decodeCursor(query.cursor);
      if (typeof decoded.sortValue !== 'string') {
        throw new ValidationError('Invalid cursor sortValue');
      }
      const cursorDate = new Date(decoded.sortValue);
      if (Number.isNaN(cursorDate.getTime())) {
        throw new ValidationError('Invalid cursor timestamp');
      }

      const keysetClause = or(
        sql`${ledgerTransactions.createdAt} < ${cursorDate.toISOString()}::timestamptz`,
        and(
          sql`${ledgerTransactions.createdAt} = ${cursorDate.toISOString()}::timestamptz`,
          sql`${ledgerTransactions.id} > ${decoded.id}::uuid`,
        ),
      );
      if (keysetClause) {
        conditions.push(keysetClause);
      }
    }

    const txRows = await db
      .select()
      .from(ledgerTransactions)
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(desc(ledgerTransactions.createdAt), asc(ledgerTransactions.id))
      .limit(limit + 1);

    const pagedTxs = buildPage(txRows, limit, (row) => ({
      sortValue: row.createdAt.toISOString(),
      id: row.id,
    }));

    if (pagedTxs.items.length === 0) {
      return { items: [], nextCursor: null };
    }

    const txIds = pagedTxs.items.map((t) => t.id);
    const entryRows = await db
      .select({
        entry: ledgerEntries,
        accountCode: ledgerAccounts.code,
      })
      .from(ledgerEntries)
      .innerJoin(ledgerAccounts, eq(ledgerEntries.accountId, ledgerAccounts.id))
      .where(inArray(ledgerEntries.transactionId, txIds))
      .orderBy(asc(ledgerEntries.createdAt), asc(ledgerEntries.id));

    const entriesByTxId = new Map<string, AdminLedgerEntryDto[]>();
    for (const { entry, accountCode } of entryRows) {
      const list = entriesByTxId.get(entry.transactionId) ?? [];
      list.push({
        id: entry.id,
        accountId: entry.accountId,
        accountCode,
        direction: entry.direction,
        amountRwf: entry.amountRwf,
        createdAt: entry.createdAt.toISOString(),
      });
      entriesByTxId.set(entry.transactionId, list);
    }

    const items: AdminLedgerTransactionItemDto[] = pagedTxs.items.map((txRow) => {
      const entries = entriesByTxId.get(txRow.id) ?? [];
      const debits = entries
        .filter((e) => e.direction === 'debit')
        .reduce((sum, e) => sum + e.amountRwf, 0);
      const credits = entries
        .filter((e) => e.direction === 'credit')
        .reduce((sum, e) => sum + e.amountRwf, 0);

      return {
        id: txRow.id,
        depositId: txRow.depositId,
        type: txRow.type,
        idempotencyKey: txRow.idempotencyKey,
        description: txRow.description,
        createdAt: txRow.createdAt.toISOString(),
        entries,
        balanced: entries.length >= 2 && debits === credits,
      };
    });

    return {
      items,
      nextCursor: pagedTxs.nextCursor,
    };
  }
}

export const paymentReadService = new PaymentReadService();
