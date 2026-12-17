import { randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { db, type DbOrTx } from '../../../db/index.js';
import type { TenantInvite } from '../../../db/schema/agencies.js';
import { users } from '../../../db/schema/identity.js';
import {
  ConflictError,
  ERROR_CODES,
  ForbiddenError,
  GoneError,
  UnauthorizedError,
  UnprocessableError,
  ValidationError,
} from '../../../shared/errors/index.js';
import { logger } from '../../../shared/middlewares/requestLogger.js';
import type { CreateInviteRequest, InviteResponse } from '../dtos/agency.dto.js';
import { hashInviteToken, InviteRepository } from '../repositories/invite.repository.js';
import { MemberRepository } from '../repositories/member.repository.js';
import type { TransactionRunner } from './agency.service.js';

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

export interface UserEmailLookup {
  findEmailByUserId(userId: string): Promise<string | null>;
}

const defaultUserEmailLookup: UserEmailLookup = {
  async findEmailByUserId(userId: string): Promise<string | null> {
    const [row] = await db
      .select({ email: users.email })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    return row?.email ?? null;
  },
};

export type SendInviteEmailFn = (params: {
  email: string;
  tenantId: string;
  rawToken: string;
  expiresAt: Date;
}) => Promise<void>;

const defaultSendInviteEmail: SendInviteEmailFn = async ({ email, tenantId, expiresAt }) => {
  // Email delivery worker will be wired in Week 7; never log rawToken
  logger.info({ email, tenantId, expiresAt: expiresAt.toISOString() }, 'Tenant invite created');
};

function toInviteResponse(invite: TenantInvite): InviteResponse {
  return {
    id: invite.id,
    tenantId: invite.tenantId,
    email: invite.email,
    role: invite.role,
    expiresAt: invite.expiresAt.toISOString(),
    acceptedAt: invite.acceptedAt ? invite.acceptedAt.toISOString() : null,
    createdAt: invite.createdAt.toISOString(),
  };
}

export class InviteService {
  constructor(
    private readonly inviteRepo: InviteRepository = new InviteRepository(),
    private readonly memberRepo: MemberRepository = new MemberRepository(),
    private readonly userLookup: UserEmailLookup = defaultUserEmailLookup,
    private readonly runInTransaction: TransactionRunner = <T>(fn: (tx: DbOrTx) => Promise<T>) =>
      db.transaction(fn),
    private readonly sendInviteEmail: SendInviteEmailFn = defaultSendInviteEmail,
  ) {}

  public async create(
    tenantId: string,
    inviterUserId: string,
    input: CreateInviteRequest,
  ): Promise<InviteResponse> {
    const actor = await this.memberRepo.findByUser(inviterUserId);
    if (
      !actor ||
      actor.tenantId !== tenantId ||
      actor.status !== 'active' ||
      actor.role !== 'admin'
    ) {
      throw new ForbiddenError(
        'Only active workspace admins can invite members',
        ERROR_CODES.FORBIDDEN,
      );
    }

    const normalizedEmail = input.email.trim().toLowerCase();
    if (!normalizedEmail.includes('@')) {
      throw new ValidationError('A valid email address is required');
    }

    const existingInvite = await this.inviteRepo.findPendingByTenantAndEmail(
      tenantId,
      normalizedEmail,
    );
    if (existingInvite) {
      throw new UnprocessableError(
        'An active invitation is already pending for this email',
        ERROR_CODES.INVITE_PENDING,
      );
    }

    const rawToken = randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + SEVEN_DAYS_MS);

    const created = await this.inviteRepo.insert({
      tenantId,
      email: normalizedEmail,
      role: input.role,
      rawToken,
      invitedBy: inviterUserId,
      expiresAt,
    });

    await this.sendInviteEmail({
      email: normalizedEmail,
      tenantId,
      rawToken,
      expiresAt,
    });

    return toInviteResponse(created);
  }

  public async accept(rawToken: string, userId: string): Promise<InviteResponse> {
    if (!rawToken || rawToken.trim().length === 0) {
      throw new UnauthorizedError('Invalid invitation token', ERROR_CODES.INVALID_TOKEN);
    }

    const tokenHash = hashInviteToken(rawToken.trim());
    const invite = await this.inviteRepo.findByHash(tokenHash);

    if (!invite || invite.acceptedAt !== null) {
      throw new UnauthorizedError(
        'Invitation token is invalid or has already been used',
        ERROR_CODES.INVALID_TOKEN,
      );
    }

    if (invite.expiresAt <= new Date()) {
      throw new GoneError('This invitation link has expired', ERROR_CODES.INVITE_EXPIRED);
    }

    const userEmail = await this.userLookup.findEmailByUserId(userId);
    if (!userEmail) {
      throw new UnauthorizedError('Authenticated user not found', ERROR_CODES.UNAUTHENTICATED);
    }

    if (userEmail.trim().toLowerCase() !== invite.email.trim().toLowerCase()) {
      throw new UnprocessableError(
        'Your account email does not match the invited email address',
        ERROR_CODES.INVITE_EMAIL_MISMATCH,
      );
    }

    const existingMembership = await this.memberRepo.findByUser(userId);
    if (existingMembership && existingMembership.status === 'active') {
      throw new ConflictError(
        'You already belong to an active workspace',
        ERROR_CODES.ALREADY_IN_WORKSPACE,
      );
    }

    const acceptedInvite = await this.runInTransaction(async (tx) => {
      const marked = await this.inviteRepo.markAccepted(invite.id, new Date(), tx);
      if (!marked) {
        throw new UnauthorizedError(
          'Invitation token has already been used',
          ERROR_CODES.INVALID_TOKEN,
        );
      }

      const existingInTenant = await this.memberRepo.findByTenantAndUser(
        invite.tenantId,
        userId,
        tx,
      );

      if (existingInTenant) {
        await this.memberRepo.update(
          existingInTenant.id,
          { role: invite.role, status: 'active' },
          tx,
        );
      } else {
        await this.memberRepo.insert(
          {
            tenantId: invite.tenantId,
            userId,
            role: invite.role,
            status: 'active',
          },
          tx,
        );
      }

      return marked;
    });

    return toInviteResponse(acceptedInvite);
  }
}

export const inviteService = new InviteService();
