import { db, type DbOrTx } from '../../../db/index.js';
import type { Tenant } from '../../../db/schema/agencies.js';
import {
  ConflictError,
  ERROR_CODES,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '../../../shared/errors/index.js';
import type {
  CreateTenantRequest,
  TenantResponse,
  UpdateTenantRequest,
} from '../dtos/agency.dto.js';
import { AgencyRepository, type UpdateTenantInput } from '../repositories/agency.repository.js';
import { MemberRepository } from '../repositories/member.repository.js';

export type TransactionRunner = <T>(fn: (tx: DbOrTx) => Promise<T>) => Promise<T>;

/**
 * Generates a URL-safe slug from a workspace name:
 * lowercased, non-alphanumerics replaced by single dashes, leading/trailing dashes trimmed.
 */
export function slugifyWorkspaceName(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

  if (slug.length === 0) {
    throw new ValidationError('Workspace name must contain at least one alphanumeric character');
  }

  return slug;
}

export function toTenantResponse(tenant: Tenant): TenantResponse {
  return {
    id: tenant.id,
    type: tenant.type,
    name: tenant.name,
    slug: tenant.slug,
    phone: tenant.phone,
    email: tenant.email,
    logoKey: tenant.logoKey,
    status: tenant.status,
    defaultDepositRwf: tenant.defaultDepositRwf,
    verifiedAt: tenant.verifiedAt ? tenant.verifiedAt.toISOString() : null,
    createdAt: tenant.createdAt.toISOString(),
    updatedAt: tenant.updatedAt.toISOString(),
  };
}

function isUniqueViolation(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) {
    return false;
  }
  const pgCode = (err as { code?: unknown }).code;
  if (pgCode === '23505') {
    return true;
  }
  const cause = (err as { cause?: { code?: unknown } }).cause;
  return cause?.code === '23505';
}

export class AgencyService {
  constructor(
    private readonly agencyRepo: AgencyRepository = new AgencyRepository(),
    private readonly memberRepo: MemberRepository = new MemberRepository(),
    private readonly runInTransaction: TransactionRunner = <T>(fn: (tx: DbOrTx) => Promise<T>) =>
      db.transaction(fn),
  ) {}

  private async generateUniqueSlug(name: string, executor: DbOrTx): Promise<string> {
    const baseSlug = slugifyWorkspaceName(name);
    let candidate = baseSlug;
    let suffix = 2;

    while (await this.agencyRepo.findBySlug(candidate, executor)) {
      candidate = `${baseSlug}-${String(suffix)}`;
      suffix += 1;
    }

    return candidate;
  }

  /**
   * TEN-01: Creates a workspace ('agency' or 'individual') and assigns the creator
   * an active 'admin' membership inside the same database transaction.
   */
  public async create(creatorUserId: string, input: CreateTenantRequest): Promise<TenantResponse> {
    const trimmedName = input.name.trim();
    if (trimmedName.length < 2) {
      throw new ValidationError('Workspace name must be at least 2 characters long');
    }

    if (input.defaultDepositRwf !== undefined && input.defaultDepositRwf < 0) {
      throw new ValidationError('defaultDepositRwf cannot be negative');
    }

    const existingMembership = await this.memberRepo.findByUser(creatorUserId);
    if (existingMembership && existingMembership.status === 'active') {
      throw new ConflictError(
        'User already belongs to an active workspace',
        ERROR_CODES.ALREADY_IN_WORKSPACE,
        { tenantId: existingMembership.tenantId },
      );
    }

    try {
      const createdTenant = await this.runInTransaction(async (tx) => {
        const slug = await this.generateUniqueSlug(trimmedName, tx);

        const tenant = await this.agencyRepo.insert(
          {
            type: input.type,
            name: trimmedName,
            slug,
            ...(input.phone !== undefined ? { phone: input.phone } : {}),
            ...(input.email !== undefined ? { email: input.email.trim().toLowerCase() } : {}),
            defaultDepositRwf: input.defaultDepositRwf ?? 0,
          },
          tx,
        );

        await this.memberRepo.insert(
          {
            tenantId: tenant.id,
            userId: creatorUserId,
            role: 'admin',
            status: 'active',
          },
          tx,
        );

        return tenant;
      });

      return toTenantResponse(createdTenant);
    } catch (err: unknown) {
      // Guard against concurrent duplicate workspace creation hitting the partial unique index
      if (isUniqueViolation(err)) {
        throw new ConflictError(
          'User already belongs to an active workspace',
          ERROR_CODES.ALREADY_IN_WORKSPACE,
        );
      }
      throw err;
    }
  }

  /**
   * Fetches a workspace by ID, throwing NotFoundError if missing.
   */
  public async get(tenantId: string): Promise<TenantResponse> {
    const tenant = await this.agencyRepo.findById(tenantId);
    if (!tenant) {
      throw new NotFoundError(`Workspace ${tenantId} not found`, ERROR_CODES.NOT_FOUND, {
        tenantId,
      });
    }
    return toTenantResponse(tenant);
  }

  /**
   * TEN-04: Updates workspace profile and default viewing deposit.
   * Only an active 'admin' of the target tenant may edit.
   */
  public async update(
    tenantId: string,
    actorUserId: string,
    input: UpdateTenantRequest,
  ): Promise<TenantResponse> {
    const membership = await this.memberRepo.findByUser(actorUserId);
    if (
      !membership ||
      membership.tenantId !== tenantId ||
      membership.status !== 'active' ||
      membership.role !== 'admin'
    ) {
      throw new ForbiddenError(
        'Only active workspace admins can update workspace settings',
        ERROR_CODES.FORBIDDEN,
      );
    }

    if (input.defaultDepositRwf !== undefined && input.defaultDepositRwf < 0) {
      throw new ValidationError('defaultDepositRwf cannot be negative');
    }

    const patch: UpdateTenantInput = {};
    if (input.name !== undefined) {
      const trimmed = input.name.trim();
      if (trimmed.length < 2) {
        throw new ValidationError('Workspace name must be at least 2 characters long');
      }
      patch.name = trimmed;
    }
    if (input.logoKey !== undefined) {
      patch.logoKey = input.logoKey;
    }
    if (input.phone !== undefined) {
      patch.phone = input.phone;
    }
    if (input.email !== undefined) {
      patch.email = input.email ? input.email.trim().toLowerCase() : null;
    }
    if (input.defaultDepositRwf !== undefined) {
      patch.defaultDepositRwf = input.defaultDepositRwf;
    }

    const updated = await this.agencyRepo.update(tenantId, patch);
    if (!updated) {
      throw new NotFoundError(`Workspace ${tenantId} not found`, ERROR_CODES.NOT_FOUND, {
        tenantId,
      });
    }

    return toTenantResponse(updated);
  }

  /**
   * Marks a workspace as verified (or unverified) by platform admin.
   */
  public async verify(tenantId: string, verified = true): Promise<TenantResponse> {
    const updated = await this.agencyRepo.setVerified(tenantId, verified ? new Date() : null);
    if (!updated) {
      throw new NotFoundError(`Workspace ${tenantId} not found`, ERROR_CODES.NOT_FOUND, {
        tenantId,
      });
    }
    return toTenantResponse(updated);
  }
}

export const agencyService = new AgencyService();
