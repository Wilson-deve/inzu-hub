import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../src/db/index.js';
import { users } from '../../src/db/schema/identity.js';
import { notifications } from '../../src/db/schema/notifications.js';
import {
  NotificationService,
  type EmailMessage,
  type NotificationProvider,
  type SmsMessage,
} from '../../src/modules/notifications/services/notification.service.js';

describe('NotificationService & Templates (NTF-01 & NTF-02)', () => {
  const suffix = randomUUID().slice(0, 8);
  let userId = '';
  const createdNotifIds: string[] = [];

  beforeAll(async () => {
    const [user] = await db
      .insert(users)
      .values({
        email: `notif-user-${suffix}@inzuhub.rw`,
        phone: `+250788${suffix
          .replace(/[^0-9]/g, '4')
          .slice(0, 6)
          .padEnd(6, '7')}`,
        passwordHash: 'hash',
        fullName: 'Grace Mukamana',
      })
      .returning({ id: users.id });
    if (!user) throw new Error('Failed to seed user');
    userId = user.id;
  });

  afterAll(async () => {
    for (const id of createdNotifIds) {
      await db.delete(notifications).where(eq(notifications.id, id));
    }
    if (userId) await db.delete(users).where(eq(users.id, userId));
  });

  it('renders Handlebars templates, records email/SMS sends on fake provider, transitions queued -> sent, and skips retries', async () => {
    const sentEmails: EmailMessage[] = [];
    const sentSms: SmsMessage[] = [];

    const fakeProvider: NotificationProvider = {
      async sendEmail(msg) {
        sentEmails.push(msg);
      },
      async sendSms(msg) {
        sentSms.push(msg);
      },
    };

    const service = new NotificationService(fakeProvider);

    const [emailNotif, smsNotif] = await db
      .insert(notifications)
      .values([
        {
          userId,
          channel: 'email',
          template: 'booking-confirmed',
          payload: {
            bookingId: 'bk-101',
            listingTitle: 'Gisenyi Lakefront Villa',
            district: 'Rubavu',
            startsAt: '2027-05-01T10:00:00.000Z',
          },
          status: 'queued',
          dedupeKey: `test-email-${suffix}`,
        },
        {
          userId,
          channel: 'sms',
          template: 'booking-reminder',
          payload: {
            bookingId: 'bk-101',
            listingTitle: 'Gisenyi Lakefront Villa',
            district: 'Rubavu',
            startsAt: '2027-05-01T10:00:00.000Z',
            window: '24h',
          },
          status: 'queued',
          dedupeKey: `test-sms-${suffix}`,
        },
      ])
      .returning({ id: notifications.id });

    if (!emailNotif || !smsNotif) throw new Error('Failed to seed notifications');
    createdNotifIds.push(emailNotif.id, smsNotif.id);

    // Send email + retry -> fake provider records exactly 1 email
    await service.sendById(emailNotif.id);
    await service.sendById(emailNotif.id);

    expect(sentEmails).toHaveLength(1);
    expect(sentEmails[0]?.body).toContain('Grace Mukamana');
    expect(sentEmails[0]?.body).toContain('Gisenyi Lakefront Villa');

    const [dbEmail] = await db
      .select()
      .from(notifications)
      .where(eq(notifications.id, emailNotif.id));
    expect(dbEmail?.status).toBe('sent');
    expect(dbEmail?.sentAt).toBeInstanceOf(Date);

    // Send SMS -> fake provider records 1 SMS
    await service.sendById(smsNotif.id);
    expect(sentSms).toHaveLength(1);
    expect(sentSms[0]?.body).toContain('Reminder (24h)');
  });

  it("marks status 'failed' when provider fails on final attempt", async () => {
    const failingProvider: NotificationProvider = {
      async sendEmail() {
        throw new Error('SMTP gateway timeout');
      },
      async sendSms() {
        throw new Error('SMS gateway timeout');
      },
    };

    const service = new NotificationService(failingProvider);

    const [notif] = await db
      .insert(notifications)
      .values({
        userId,
        channel: 'email',
        template: 'listing-rejected',
        payload: {
          listingTitle: 'Kigali Apartment',
          reason: 'Photos are blurry',
        },
        status: 'queued',
        dedupeKey: `test-fail-${suffix}`,
      })
      .returning({ id: notifications.id });
    if (!notif) throw new Error('Failed to seed failing notification');
    createdNotifIds.push(notif.id);

    await expect(service.sendById(notif.id, true)).rejects.toThrow('SMTP gateway timeout');

    const [dbNotif] = await db.select().from(notifications).where(eq(notifications.id, notif.id));
    expect(dbNotif?.status).toBe('failed');
  });
});
