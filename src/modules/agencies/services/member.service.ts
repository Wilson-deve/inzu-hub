import { and, eq } from 'drizzle-orm';
import { db, type DbOrTx } from '../../../db/index.js';
import { viewingSlots } from '../../../db/schema/viewings.js';
import {
  ERROR_CODES,
  ForbiddenError,
  NotFoundError,
  UnprocessableError,
  ValidationError,
} from '../../../shared/errors/index.js';
import type { Page } from '../../../shared/utils/pagination.js';
import type { TenantMemberResponse, UpdateMemberRequest } from '../dtos/agency.dto.js';
import { MemberRepository, type TenantMemberWithUser } from '../repositories/member.repository.js';
import type { TransactionRunner } from './agency.service.js';

export type CancelAgentSlotsFn = (
  tenantId: string,
  agentUserId: string,
  tx: DbOrTx,
) => Promise<void>;

const defaultCancelAgentSlots: CancelAgentSlotsFn = async (tenantId, agentUserId, tx) => {
  await tx
    .update(viewingSlots)
    .set({ status: 'cancelled' })
    .where(
      and(
        eq(viewingSlots.tenantId, tenantId),
        eq(viewingSlots.agentId, agentUserId),
        eq(viewingSlots.status, 'open'),
      ),
    );
};

function toMemberResponse(row: TenantMemberWithUser): TenantMemberResponse {
  return {
    id: row.id,
    tenantId: row.tenantId,
    userId: row.userId,
    fullName: row.fullName,
    email: row.email,
    phone: row.phone,
    role: row.role,
    status: row.status,
    createdAt: row.createdAt.toISOString(),
  };
}

export class MemberService {
  constructor(
    private readonly memberRepo: MemberRepository = new MemberRepository(),
    private readonly runInTransaction: TransactionRunner = <T>(fn: (tx: DbOrTx) => Promise<T>) =>
      db.transaction(fn),
    private readonly cancelOpenSlots: CancelAgentSlotsFn = defaultCancelAgentSlots,
  ) {}

  public async list(
    tenantId: string,
    actorUserId: string,
    cursor?: string,
    limit = 20,
  ): Promise<Page<TenantMemberResponse>> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
      throw new ValidationError('limit must be an integer between 1 and 50');
    }

    const actor = await this.memberRepo.findByUser(actorUserId);
    if (!actor || actor.tenantId !== tenantId || actor.status !== 'active') {
      throw new ForbiddenError(
        'Only active workspace members can view the member list',
        ERROR_CODES.FORBIDDEN,
      );
    }

    const page = await this.memberRepo.listByTenant(tenantId, cursor, limit);
    return {
      items: page.items.map(toMemberResponse),
      nextCursor: page.nextCursor,
    };
  }

  public async update(
    tenantId: string,
    memberId: string,
    actorUserId: string,
    input: UpdateMemberRequest,
  ): Promise<TenantMemberResponse> {
    const actor = await this.memberRepo.findByUser(actorUserId);
    if (
      !actor ||
      actor.tenantId !== tenantId ||
      actor.status !== 'active' ||
      actor.role !== 'admin'
    ) {
      throw new ForbiddenError(
        'Only active workspace admins can manage members',
        ERROR_CODES.FORBIDDEN,
      );
    }

    const target = await this.memberRepo.findById(memberId);
    if (!target || target.tenantId !== tenantId) {
      throw new NotFoundError(`Member ${memberId} not found`, ERROR_CODES.NOT_FOUND, {
        memberId,
      });
    }

    const nextRole = input.role ?? target.role;
    const nextStatus = input.status ?? target.status;

    // Guard: cannot deactivate or demote the last active admin of the workspace
    const isCurrentlyActiveAdmin = target.role === 'admin' && target.status === 'active';
    const willRemainActiveAdmin = nextRole === 'admin' && nextStatus === 'active';

    if (isCurrentlyActiveAdmin && !willRemainActiveAdmin) {
      const activeAdmins = await this.memberRepo.countActiveAdmins(tenantId);
      if (activeAdmins <= 1) {
        throw new UnprocessableError(
          'Cannot deactivate or demote the last active admin of a workspace',
          ERROR_CODES.LAST_ADMIN,
        );
      }
    }

    const updatedMember = await this.runInTransaction(async (tx) => {
      const updated = await this.memberRepo.update(
        memberId,
        {
          ...(input.role !== undefined ? { role: input.role } : {}),
          ...(input.status !== undefined ? { status: input.status } : {}),
        },
        tx,
      );

      if (!updated) {
        throw new NotFoundError(`Member ${memberId} not found`, ERROR_CODES.NOT_FOUND, {
          memberId,
        });
      }

      // TEN-03: when an agent/member is deactivated, cancel all their open viewing slots
      if (target.status === 'active' && nextStatus === 'deactivated') {
        await this.cancelOpenSlots(tenantId, target.userId, tx);
      }

      return updated;
    });

    // Hydrate user profile fields via list or direct user lookup
    const page = await this.memberRepo.listByTenant(tenantId, undefined, 50);
    const hydrated = page.items.find((m) => m.id === updatedMember.id);

    return {
      id: updatedMember.id,
      tenantId: updatedMember.tenantId,
      userId: updatedMember.userId,
      fullName: hydrated?.fullName ?? '',
      email: hydrated?.email ?? '',
      phone: hydrated?.phone ?? null,
      role: updatedMember.role,
      status: updatedMember.status,
      createdAt: updatedMember.createdAt.toISOString(),
    };
  }
}

export const memberService = new MemberService();
