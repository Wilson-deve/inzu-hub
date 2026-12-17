import { and, asc, desc, eq, or, sql } from 'drizzle-orm';
import { db, type DbOrTx } from '../../../db/index.js';
import {
  tenantMembers,
  type NewTenantMember,
  type TenantMember,
} from '../../../db/schema/agencies.js';
import { users } from '../../../db/schema/identity.js';
import { ValidationError } from '../../../shared/errors/index.js';
import { buildPage, decodeCursor, type Page } from '../../../shared/utils/pagination.js';

export type TenantMemberRole = TenantMember['role'];
export type TenantMemberStatus = TenantMember['status'];

export interface UserMembershipContext {
  tenantId: string;
  role: TenantMemberRole;
  status: TenantMemberStatus;
}

export interface TenantMemberWithUser extends TenantMember {
  fullName: string;
  email: string;
  phone: string | null;
}

export type UpdateTenantMemberInput = Partial<Pick<TenantMember, 'role' | 'status'>>;

export class MemberRepository {
  public async insert(data: NewTenantMember, executor: DbOrTx = db): Promise<TenantMember> {
    const [created] = await executor.insert(tenantMembers).values(data).returning();
    if (!created) {
      throw new Error('Failed to insert tenant member record');
    }
    return { ...created };
  }

  public async findByUser(
    userId: string,
    executor: DbOrTx = db,
  ): Promise<UserMembershipContext | null> {
    const [found] = await executor
      .select({
        tenantId: tenantMembers.tenantId,
        role: tenantMembers.role,
        status: tenantMembers.status,
      })
      .from(tenantMembers)
      .where(eq(tenantMembers.userId, userId))
      .orderBy(asc(tenantMembers.status), desc(tenantMembers.createdAt))
      .limit(1);

    return found
      ? {
          tenantId: found.tenantId,
          role: found.role,
          status: found.status,
        }
      : null;
  }

  public async listByTenant(
    tenantId: string,
    cursor?: string,
    limit = 20,
    executor: DbOrTx = db,
  ): Promise<Page<TenantMemberWithUser>> {
    const conditions = [eq(tenantMembers.tenantId, tenantId)];

    if (cursor !== undefined) {
      const decoded = decodeCursor(cursor);
      if (typeof decoded.sortValue !== 'string') {
        throw new ValidationError('Invalid cursor sortValue for tenant members list');
      }
      const cursorDate = new Date(decoded.sortValue);
      if (Number.isNaN(cursorDate.getTime())) {
        throw new ValidationError('Invalid timestamp in pagination cursor');
      }

      const keysetClause = or(
        sql`${tenantMembers.createdAt} < ${cursorDate.toISOString()}::timestamptz`,
        and(
          sql`${tenantMembers.createdAt} = ${cursorDate.toISOString()}::timestamptz`,
          sql`${tenantMembers.id} > ${decoded.id}::uuid`,
        ),
      );
      if (keysetClause) {
        conditions.push(keysetClause);
      }
    }

    const rows = await executor
      .select({
        member: tenantMembers,
        fullName: users.fullName,
        email: users.email,
        phone: users.phone,
      })
      .from(tenantMembers)
      .innerJoin(users, eq(tenantMembers.userId, users.id))
      .where(and(...conditions))
      .orderBy(desc(tenantMembers.createdAt), asc(tenantMembers.id))
      .limit(limit + 1);

    const mapped: TenantMemberWithUser[] = rows.map((row) => ({
      ...row.member,
      fullName: row.fullName,
      email: row.email,
      phone: row.phone,
    }));

    return buildPage(mapped, limit, (item) => ({
      sortValue: item.createdAt.toISOString(),
      id: item.id,
    }));
  }

  public async update(
    id: string,
    patch: UpdateTenantMemberInput,
    executor: DbOrTx = db,
  ): Promise<TenantMember | null> {
    const [updated] = await executor
      .update(tenantMembers)
      .set(patch)
      .where(eq(tenantMembers.id, id))
      .returning();

    return updated ? { ...updated } : null;
  }

  public async findById(id: string, executor: DbOrTx = db): Promise<TenantMember | null> {
    const [found] = await executor
      .select()
      .from(tenantMembers)
      .where(eq(tenantMembers.id, id))
      .limit(1);
    return found ? { ...found } : null;
  }

  public async findByTenantAndUser(
    tenantId: string,
    userId: string,
    executor: DbOrTx = db,
  ): Promise<TenantMember | null> {
    const [found] = await executor
      .select()
      .from(tenantMembers)
      .where(and(eq(tenantMembers.tenantId, tenantId), eq(tenantMembers.userId, userId)))
      .limit(1);
    return found ? { ...found } : null;
  }

  public async countActiveAdmins(tenantId: string, executor: DbOrTx = db): Promise<number> {
    const rows = await executor
      .select({ id: tenantMembers.id })
      .from(tenantMembers)
      .where(
        and(
          eq(tenantMembers.tenantId, tenantId),
          eq(tenantMembers.role, 'admin'),
          eq(tenantMembers.status, 'active'),
        ),
      );
    return rows.length;
  }
}

export const memberRepository = new MemberRepository();
