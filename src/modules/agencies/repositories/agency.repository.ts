import { eq } from 'drizzle-orm';
import { db, type DbOrTx } from '../../../db/index.js';
import {
  tenantMembers,
  tenants,
  type NewTenant,
  type NewTenantMember,
  type Tenant,
  type TenantMember,
} from '../../../db/schema/agencies.js';

export type UpdateTenantInput = Partial<
  Pick<NewTenant, 'name' | 'slug' | 'phone' | 'email' | 'status' | 'logoKey' | 'defaultDepositRwf'>
>;

export class AgencyRepository {
  public async insert(data: NewTenant, executor: DbOrTx = db): Promise<Tenant> {
    const [created] = await executor.insert(tenants).values(data).returning();
    if (!created) throw new Error('Failed to insert tenant record');
    return { ...created };
  }

  public async findById(id: string, executor: DbOrTx = db): Promise<Tenant | null> {
    const [found] = await executor.select().from(tenants).where(eq(tenants.id, id)).limit(1);
    return found ? { ...found } : null;
  }

  public async findBySlug(slug: string, executor: DbOrTx = db): Promise<Tenant | null> {
    const [found] = await executor.select().from(tenants).where(eq(tenants.slug, slug)).limit(1);
    return found ? { ...found } : null;
  }

  public async update(
    id: string,
    patch: UpdateTenantInput,
    executor: DbOrTx = db,
  ): Promise<Tenant | null> {
    const [updated] = await executor
      .update(tenants)
      .set({ ...patch, updatedAt: new Date() })
      .where(eq(tenants.id, id))
      .returning();

    return updated ? { ...updated } : null;
  }

  public async setVerified(
    id: string,
    verifiedAt: Date | null = new Date(),
    executor: DbOrTx = db,
  ): Promise<Tenant | null> {
    const [updated] = await executor
      .update(tenants)
      .set({
        verifiedAt,
        updatedAt: new Date(),
      })
      .where(eq(tenants.id, id))
      .returning();

    return updated ? { ...updated } : null;
  }

  public async insertMember(data: NewTenantMember, executor: DbOrTx = db): Promise<TenantMember> {
    const [created] = await executor.insert(tenantMembers).values(data).returning();
    if (!created) {
      throw new Error('Failed to insert tenant member record');
    }
    return { ...created };
  }
}
export const agencyRepository = new AgencyRepository();
