import type { Job } from 'bullmq';
import { eq } from 'drizzle-orm';
import { db } from '../../../db/index.js';
import { listings } from '../../../db/schema/listings.js';
import { notifications } from '../../../db/schema/notifications.js';
import { viewingBookings, viewingSlots } from '../../../db/schema/viewings.js';
import type { NotificationDispatchPayload } from '../../../shared/events/outbox-publisher.job.js';
import {
  NotificationService,
  type NotificationTemplateName,
} from '../services/notification.service.js';

export interface DirectNotificationJobData {
  notificationId: string;
  dedupeKey?: string;
}

export type SendNotificationJobData = DirectNotificationJobData | NotificationDispatchPayload;

export class SendNotificationJobHandler {
  constructor(private readonly notificationSvc: NotificationService = new NotificationService()) {}

  private async materializeBookingNotifications(
    payload: NotificationDispatchPayload,
  ): Promise<string[]> {
    const bookingId = payload.aggregateId;
    const [row] = await db
      .select({
        bookingId: viewingBookings.id,
        renterId: viewingBookings.renterId,
        cancelReason: viewingBookings.cancelReason,
        agentId: viewingSlots.agentId,
        startsAt: viewingSlots.startsAt,
        listingId: listings.id,
        listingTitle: listings.title,
        district: listings.district,
      })
      .from(viewingBookings)
      .innerJoin(viewingSlots, eq(viewingBookings.slotId, viewingSlots.id))
      .innerJoin(listings, eq(viewingBookings.listingId, listings.id))
      .where(eq(viewingBookings.id, bookingId))
      .limit(1);

    if (!row) {
      return [];
    }

    const commonVars = {
      bookingId: row.bookingId,
      listingId: row.listingId,
      listingTitle: row.listingTitle,
      district: row.district,
      startsAt: row.startsAt.toISOString(),
      reason: row.cancelReason ?? 'Cancelled',
      ...payload.data,
    };

    const targets: Array<{
      userId: string;
      template: NotificationTemplateName;
      dedupeKey: string;
      extra?: Record<string, unknown>;
    }> = [];

    if (payload.eventType === 'booking.confirmed') {
      targets.push(
        {
          userId: row.renterId,
          template: 'booking-confirmed',
          dedupeKey: `event:${payload.outboxEventId}:renter:email`,
        },
        {
          userId: row.agentId,
          template: 'agent-new-booking',
          dedupeKey: `event:${payload.outboxEventId}:agent:email`,
          extra: { eventLabel: 'confirmed' },
        },
      );
    } else if (payload.eventType === 'booking.cancelled') {
      targets.push(
        {
          userId: row.renterId,
          template: 'booking-cancelled',
          dedupeKey: `event:${payload.outboxEventId}:renter:email`,
        },
        {
          userId: row.agentId,
          template: 'agent-new-booking',
          dedupeKey: `event:${payload.outboxEventId}:agent:email`,
          extra: { eventLabel: 'cancelled' },
        },
      );
    } else if (payload.eventType === 'booking.completed') {
      targets.push({
        userId: row.agentId,
        template: 'agent-new-booking',
        dedupeKey: `event:${payload.outboxEventId}:agent:email`,
        extra: { eventLabel: 'completed' },
      });
    }

    const ids: string[] = [];
    for (const target of targets) {
      const [inserted] = await db
        .insert(notifications)
        .values({
          userId: target.userId,
          bookingId: row.bookingId,
          channel: 'email',
          template: target.template,
          payload: { ...commonVars, ...(target.extra ?? {}) },
          status: 'queued',
          dedupeKey: target.dedupeKey,
        })
        .onConflictDoNothing({ target: notifications.dedupeKey })
        .returning({ id: notifications.id });

      if (inserted) {
        ids.push(inserted.id);
      } else {
        const [existing] = await db
          .select({ id: notifications.id })
          .from(notifications)
          .where(eq(notifications.dedupeKey, target.dedupeKey))
          .limit(1);
        if (existing) {
          ids.push(existing.id);
        }
      }
    }

    return ids;
  }

  public async handleJob(job: Job<SendNotificationJobData>): Promise<void> {
    const maxAttempts = job.opts.attempts ?? 5;
    const isFinalAttempt = job.attemptsMade + 1 >= maxAttempts;

    if ('notificationId' in job.data && typeof job.data.notificationId === 'string') {
      await this.notificationSvc.sendById(job.data.notificationId, isFinalAttempt);
      return;
    }

    if ('outboxEventId' in job.data && job.data.aggregateType === 'booking') {
      const notificationIds = await this.materializeBookingNotifications(job.data);
      for (const id of notificationIds) {
        await this.notificationSvc.sendById(id, isFinalAttempt);
      }
    }
  }
}

export const sendNotificationJobHandler = new SendNotificationJobHandler();
