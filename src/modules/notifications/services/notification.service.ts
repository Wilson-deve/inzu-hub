import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { eq } from 'drizzle-orm';
import Handlebars from 'handlebars';
import { db } from '../../../db/index.js';
import { users } from '../../../db/schema/identity.js';
import { notifications } from '../../../db/schema/notifications.js';
import { logger } from '../../../shared/middlewares/requestLogger.js';

export const NOTIFICATION_TEMPLATES = [
  'booking-confirmed',
  'booking-cancelled',
  'booking-reminder',
  'agent-new-booking',
  'listing-rejected',
] as const;

export type NotificationTemplateName = (typeof NOTIFICATION_TEMPLATES)[number];

export interface EmailMessage {
  to: string;
  subject: string;
  body: string;
}

export interface SmsMessage {
  to: string;
  body: string;
}

export interface NotificationProvider {
  sendEmail(msg: EmailMessage): Promise<void>;
  sendSms(msg: SmsMessage): Promise<void>;
}

const defaultProvider: NotificationProvider = {
  async sendEmail(msg: EmailMessage): Promise<void> {
    logger.info({ to: msg.to, subject: msg.subject }, 'Sending email notification');
  },
  async sendSms(msg: SmsMessage): Promise<void> {
    logger.info({ to: msg.to }, 'Sending SMS notification');
  },
};

const SUBJECT_BY_TEMPLATE: Readonly<Record<string, string>> = {
  'booking-confirmed': 'InzuHub — Viewing Booking Confirmed',
  'booking-cancelled': 'InzuHub — Viewing Booking Cancelled',
  'booking-reminder': 'InzuHub — Upcoming Property Viewing Reminder',
  'agent-new-booking': 'InzuHub — Viewing Booking Update',
  'listing-rejected': 'InzuHub — Listing Moderation Update',
};

function resolveDefaultTemplatesDir(): string {
  const distDir = resolve(process.cwd(), 'dist/modules/notifications/templates');
  if (existsSync(distDir)) {
    return distDir;
  }
  return resolve(process.cwd(), 'src/modules/notifications/templates');
}

export class NotificationService {
  private readonly compiledTemplates = new Map<string, Handlebars.TemplateDelegate>();
  private readonly templatesDir: string;

  constructor(
    private readonly provider: NotificationProvider = defaultProvider,
    templatesDir: string = resolveDefaultTemplatesDir(),
  ) {
    this.templatesDir = templatesDir;
  }

  public renderTemplate(templateName: string, context: Record<string, unknown>): string {
    let compiled = this.compiledTemplates.get(templateName);
    if (!compiled) {
      const safeName = templateName.replace(/[^a-z0-9-_]/gi, '');
      const filePath = resolve(this.templatesDir, `${safeName}.hbs`);
      const source = readFileSync(filePath, 'utf-8');
      compiled = Handlebars.compile(source, { strict: false });
      this.compiledTemplates.set(templateName, compiled);
    }
    return compiled(context).trim();
  }

  /**
   * Renders the notification template, delivers via email or SMS, and updates
   * `notifications.status` (`queued -> sent`, or `queued -> failed` on final failure).
   * Idempotent: if `status === 'sent'`, returns immediately without re-sending.
   */
  public async sendById(
    notificationId: string,
    isFinalAttempt = true,
  ): Promise<{ status: 'sent' | 'skipped' }> {
    const [record] = await db
      .select()
      .from(notifications)
      .where(eq(notifications.id, notificationId))
      .limit(1);

    if (!record) {
      logger.warn({ notificationId }, 'Notification record not found; skipping');
      return { status: 'skipped' };
    }

    // Idempotency guard: never send twice if a BullMQ job retries after provider succeeded
    if (record.status === 'sent') {
      return { status: 'skipped' };
    }

    const [recipient] = await db
      .select({
        email: users.email,
        phone: users.phone,
        fullName: users.fullName,
      })
      .from(users)
      .where(eq(users.id, record.userId))
      .limit(1);

    if (!recipient) {
      if (isFinalAttempt) {
        await db
          .update(notifications)
          .set({ status: 'failed' })
          .where(eq(notifications.id, notificationId));
      }
      throw new Error(`Notification recipient user ${record.userId} not found`);
    }

    try {
      const renderedBody = this.renderTemplate(record.template, {
        recipientName: recipient.fullName,
        ...record.payload,
      });

      if (record.channel === 'email') {
        const subject = SUBJECT_BY_TEMPLATE[record.template] ?? 'InzuHub Notification';
        await this.provider.sendEmail({
          to: recipient.email,
          subject,
          body: renderedBody,
        });
      } else {
        if (!recipient.phone) {
          throw new Error(`Recipient ${record.userId} has no phone number for SMS delivery`);
        }
        await this.provider.sendSms({
          to: recipient.phone,
          body: renderedBody,
        });
      }

      await db
        .update(notifications)
        .set({
          status: 'sent',
          sentAt: new Date(),
        })
        .where(eq(notifications.id, notificationId));

      return { status: 'sent' };
    } catch (err: unknown) {
      if (isFinalAttempt) {
        await db
          .update(notifications)
          .set({ status: 'failed' })
          .where(eq(notifications.id, notificationId));
      }
      throw err;
    }
  }
}

export const notificationService = new NotificationService();
