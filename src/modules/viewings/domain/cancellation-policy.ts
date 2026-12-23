export type CancellationActor = 'renter' | 'agent' | 'admin';

export type CancellationOutcome = 'refund' | 'forfeit';

export interface CancellationPolicyConfig {
  /**
   * Minimum notice window (in hours) before `startsAt` for a renter cancellation
   * to receive a full refund. Defaults to 24 hours.
   */
  freeCancellationHours: number;
}

export const DEFAULT_CANCELLATION_POLICY: Readonly<CancellationPolicyConfig> = {
  freeCancellationHours: 24,
};

export interface DecideCancellationOutcomeInput {
  cancelledBy: CancellationActor;
  startsAt: Date;
  now: Date;
}

const MS_PER_HOUR = 60 * 60 * 1000;

/**
 * Pure cancellation outcome policy (`VWG-06`):
 * - Agent or Tenant admin cancellation: always `'refund'`.
 * - Renter cancellation >= `freeCancellationHours` (default 24h) before `startsAt`: `'refund'`.
 * - Renter cancellation < `freeCancellationHours` before `startsAt`: `'forfeit'`.
 */
export function decideOutcome(
  input: DecideCancellationOutcomeInput,
  policy: CancellationPolicyConfig = DEFAULT_CANCELLATION_POLICY,
): CancellationOutcome {
  if (input.cancelledBy === 'agent' || input.cancelledBy === 'admin') {
    return 'refund';
  }

  if (!Number.isFinite(policy.freeCancellationHours) || policy.freeCancellationHours < 0) {
    throw new Error('freeCancellationHours must be a non-negative number');
  }

  const noticeWindowMs = policy.freeCancellationHours * MS_PER_HOUR;
  const remainingMs = input.startsAt.getTime() - input.now.getTime();

  return remainingMs >= noticeWindowMs ? 'refund' : 'forfeit';
}
