import { and, eq } from 'drizzle-orm';
import { db, type DbOrTx } from '../../../db/index.js';
import { deposits, type Deposit, type NewDeposit } from '../../../db/schema/payments.js';

export class DepositRepository {
  public async insert(data: NewDeposit, executor: DbOrTx = db): Promise<Deposit> {
    const [created] = await executor.insert(deposits).values(data).returning();
    if (!created) {
      throw new Error('Failed to insert deposit record');
    }
    return { ...created };
  }

  public async findById(id: string, executor: DbOrTx = db): Promise<Deposit | null> {
    const [found] = await executor.select().from(deposits).where(eq(deposits.id, id)).limit(1);

    return found ? { ...found } : null;
  }

  public async findByProviderReference(
    providerReference: string,
    executor: DbOrTx = db,
  ): Promise<Deposit | null> {
    const [found] = await executor
      .select()
      .from(deposits)
      .where(eq(deposits.providerReference, providerReference))
      .limit(1);

    return found ? { ...found } : null;
  }

  public async findByPayerAndIdempotencyKey(
    payerId: string,
    idempotencyKey: string,
    executor: DbOrTx = db,
  ): Promise<Deposit | null> {
    const [found] = await executor
      .select()
      .from(deposits)
      .where(and(eq(deposits.payerId, payerId), eq(deposits.idempotencyKey, idempotencyKey)))
      .limit(1);

    return found ? { ...found } : null;
  }

  public async hasSucceededForBooking(bookingId: string, executor: DbOrTx = db): Promise<boolean> {
    const [found] = await executor
      .select({ id: deposits.id })
      .from(deposits)
      .where(and(eq(deposits.bookingId, bookingId), eq(deposits.status, 'succeeded')))
      .limit(1);

    return found !== undefined;
  }

  public async updateStatus(
    id: string,
    status: Deposit['status'],
    failureReason: string | null = null,
    executor: DbOrTx = db,
  ): Promise<Deposit | null> {
    const [updated] = await executor
      .update(deposits)
      .set({
        status,
        failureReason,
        updatedAt: new Date(),
      })
      .where(eq(deposits.id, id))
      .returning();

    return updated ? { ...updated } : null;
  }
}

export const depositRepository = new DepositRepository();
