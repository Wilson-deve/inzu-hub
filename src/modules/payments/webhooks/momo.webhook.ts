import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import { env } from '../../../config/env.js';
import { db } from '../../../db/index.js';
import { webhookEvents } from '../../../db/schema/payments.js';
import { ERROR_CODES, UnauthorizedError, ValidationError } from '../../../shared/errors/index.js';
import { outboxQueue } from '../../../shared/queue/queues.js';

export interface EnqueueWebhookProcessFn {
  (webhookEventId: string): Promise<void>;
}

const defaultEnqueueFn: EnqueueWebhookProcessFn = async (webhookEventId: string) => {
  await outboxQueue.add(
    'process-momo-webhook',
    { webhookEventId },
    { jobId: `webhook-${webhookEventId}` },
  );
};

function verifyOptionalHmacSignature(
  rawBody: Buffer,
  signatureHeader: string | string[] | undefined,
): boolean | null {
  const rawSig =
    typeof signatureHeader === 'string'
      ? signatureHeader.trim()
      : Array.isArray(signatureHeader) && signatureHeader[0]
        ? signatureHeader[0].trim()
        : '';

  // Sandbox callbacks without a signature header store `signatureValid = null`
  if (!rawSig) {
    return null;
  }

  const providedHex = rawSig.replace(/^sha256=/i, '').toLowerCase();
  const expectedHex = createHmac('sha256', env.MOMO_WEBHOOK_SECRET).update(rawBody).digest('hex');

  const providedBuf = Buffer.from(providedHex, 'utf8');
  const expectedBuf = Buffer.from(expectedHex, 'utf8');

  if (providedBuf.length !== expectedBuf.length) {
    return false;
  }

  return timingSafeEqual(providedBuf, expectedBuf);
}

function buildEventKey(payload: Record<string, unknown>, rawBody: Buffer): string {
  const reference =
    typeof payload.referenceId === 'string' && payload.referenceId.trim().length > 0
      ? payload.referenceId.trim()
      : typeof payload.externalId === 'string' && payload.externalId.trim().length > 0
        ? payload.externalId.trim()
        : typeof payload.financialTransactionId === 'string' &&
            payload.financialTransactionId.trim().length > 0
          ? payload.financialTransactionId.trim()
          : '';

  const status =
    typeof payload.status === 'string' && payload.status.trim().length > 0
      ? payload.status.trim().toUpperCase()
      : '';

  if (reference && status) {
    return `${reference}:${status}`;
  }

  const bodyDigest = createHash('sha256').update(rawBody).digest('hex');
  return `raw:${bodyDigest}`;
}

/**
 * Creates the plain Express router for `POST /v1/webhooks/momo` (`PAY-02`).
 * Must be mounted BEFORE `express.json()` in `src/app.ts` so `express.raw` captures raw bytes.
 */
export function createMomoWebhookRouter(
  enqueueFn: EnqueueWebhookProcessFn = defaultEnqueueFn,
): Router {
  const router = express.Router();

  router.post(
    '/v1/webhooks/momo',
    express.raw({ type: '*/*', limit: '50kb' }),
    async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      try {
        const rawBody = Buffer.isBuffer(req.body)
          ? req.body
          : Buffer.from(typeof req.body === 'string' ? req.body : '', 'utf8');

        if (rawBody.length === 0) {
          throw new ValidationError('Empty webhook payload');
        }

        const signatureHeader = req.headers['x-callback-signature'] ?? req.headers['x-signature'];
        const signatureValid = verifyOptionalHmacSignature(rawBody, signatureHeader);

        if (signatureValid === false) {
          throw new UnauthorizedError(
            'Invalid webhook HMAC signature',
            ERROR_CODES.UNAUTHENTICATED,
          );
        }

        let parsed: unknown;
        try {
          parsed = JSON.parse(rawBody.toString('utf8'));
        } catch {
          throw new ValidationError('Webhook body must be valid JSON');
        }

        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
          throw new ValidationError('Webhook JSON payload must be an object');
        }

        const payload = parsed as Record<string, unknown>;
        const eventKey = buildEventKey(payload, rawBody);

        // Insert raw event idempotently (`ON CONFLICT (provider, event_key) DO NOTHING`)
        const [inserted] = await db
          .insert(webhookEvents)
          .values({
            provider: 'momo',
            eventKey,
            payload,
            signatureValid,
            status: 'received',
            attempts: 0,
          })
          .onConflictDoNothing({
            target: [webhookEvents.provider, webhookEvents.eventKey],
          })
          .returning({ id: webhookEvents.id });

        // Enqueue background processing job ONLY on first receipt (never do ledger work here)
        if (inserted) {
          await enqueueFn(inserted.id);
        }

        res.status(200).json({ received: true });
      } catch (err: unknown) {
        next(err);
      }
    },
  );

  return router;
}

export const momoWebhookRouter: Router = createMomoWebhookRouter();
