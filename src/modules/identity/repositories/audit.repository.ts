import { db, type DbOrTx } from '../../../db/index.js';
import { auditLog, type AuditLogEntry, type NewAuditLogEntry } from '../../../db/schema/audit.js';

export class AuditRepository {
  /**
   * Appends a single immutable entry to `audit_log`.
   */
  public async insert(data: NewAuditLogEntry, executor: DbOrTx = db): Promise<AuditLogEntry> {
    const [created] = await executor.insert(auditLog).values(data).returning();
    if (!created) {
      throw new Error('Failed to insert audit log entry');
    }
    return { ...created };
  }
}

export const auditRepository = new AuditRepository();
