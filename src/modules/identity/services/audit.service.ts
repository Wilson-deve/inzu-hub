import { db, type DbOrTx } from '../../../db/index.js';
import type { AuditLogEntry } from '../../../db/schema/audit.js';
import { getContext } from '../../../shared/context/request-context.js';
import { AuditRepository } from '../repositories/audit.repository.js';

export type AuditAction =
  | 'auth.login'
  | 'auth.login_failed'
  | 'user.suspended'
  | 'listing.approved'
  | 'listing.rejected'
  | 'booking.cancelled'
  | 'booking.completed'
  | 'booking.no_show'
  | 'deposit.refunded';

export interface RecordAuditInput {
  action: AuditAction;
  entityType: string;
  entityId: string;
  metadata?: Record<string, unknown>;
  /**
   * Optional explicit overrides (e.g., recording `actorId` during `auth.login`
   * before `authentication` middleware has run on subsequent requests).
   */
  actorId?: string | null;
  tenantId?: string | null;
  ip?: string | null;
}

export class AuditService {
  constructor(private readonly auditRepo: AuditRepository = new AuditRepository()) {}

  /**
   * Records a sensitive audit event into `audit_log`, automatically enriching
   * `actorId`, `tenantId`, `requestId`, and `ip` from the active request context.
   */
  public async record(input: RecordAuditInput, executor: DbOrTx = db): Promise<AuditLogEntry> {
    const ctx = getContext();

    const actorId = input.actorId !== undefined ? input.actorId : (ctx?.userId ?? null);
    const tenantId = input.tenantId !== undefined ? input.tenantId : (ctx?.tenantId ?? null);
    const ip = input.ip !== undefined ? input.ip : (ctx?.ip ?? null);
    const requestId = ctx?.requestId ?? 'system';

    return this.auditRepo.insert(
      {
        actorId,
        tenantId,
        action: input.action,
        entityType: input.entityType,
        entityId: input.entityId,
        metadata: input.metadata ?? {},
        ip,
        requestId,
      },
      executor,
    );
  }
}

export const auditService = new AuditService();
