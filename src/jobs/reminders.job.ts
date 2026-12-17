/**
 * Automated reminders (PRD §4.5, §5.2 — "automatic reminders").
 *
 * Both sweeps are idempotent: the `reminderSentAt` stamp is what prevents a
 * second send, so a re-run after a crash cannot spam anyone. Each run is
 * bounded (batch size, concurrency, time budget; see ./batch.ts) so it ends
 * safely inside Vercel's 30s function limit.
 */
import { prisma } from '../config/database.js';
import { logger } from '../config/logger.js';
import { notificationService } from '../services/notification.service.js';
import { mailService } from '../services/mail.service.js';
import { APPOINTMENT_TYPE_LABELS } from '../config/constants.js';
import { businessFormatter } from '../services/availability.service.js';
import { runSweep, type BatchResult, type SweepOptions } from './batch.js';

/**
 * How far ahead appointment reminders look. Vercel Cron runs the sweep once a
 * day, so the window must span a full day between runs: with a 48h look-ahead
 * every appointment is first seen 24-48h before it starts (a 24h window would
 * miss anything that starts between one run's cutoff and the next run), and
 * `reminderSentAt` stops it being sent again on later runs. Appointments booked
 * with less notice are caught on the next run while still in the future.
 */
export const APPOINTMENT_REMINDER_LOOKAHEAD_HOURS = 48;

/** Per-run limits; defaults come from ./batch.ts. */
export interface ReminderRunOptions {
  batchSize?: number;
  concurrency?: number;
  budgetMs?: number;
  itemTimeoutMs?: number;
  /** Millisecond clock for the start budget, injectable for tests. */
  clock?: () => number;
}

function sweepOptions<T>(
  options: ReminderRunOptions,
  onTimeout: (item: T) => Promise<unknown>,
): SweepOptions<T> {
  return {
    batchSize: options.batchSize,
    concurrency: options.concurrency,
    budgetMs: options.budgetMs,
    itemTimeoutMs: options.itemTimeoutMs,
    now: options.clock,
    onTimeout,
  };
}

const releaseAppointment = (id: string) =>
  prisma.appointment.update({ where: { id }, data: { reminderSentAt: null } });
const releaseRegistration = (id: string) =>
  prisma.webinarRegistration.update({ where: { id }, data: { reminderSentAt: null } });

/** Reminds attendees of appointments starting within the look-ahead window, once each. */
export async function sendAppointmentReminders(
  options: { now?: Date; lookaheadHours?: number } & ReminderRunOptions = {},
): Promise<BatchResult> {
  const now = options.now ?? new Date();
  const windowEnd = new Date(
    now.getTime() + (options.lookaheadHours ?? APPOINTMENT_REMINDER_LOOKAHEAD_HOURS) * 3_600_000,
  );
  const formatter = businessFormatter();

  const result = await runSweep(
    'appointment-reminders',
    (excludeIds, take) =>
      prisma.appointment.findMany({
        where: {
          status: 'CONFIRMED',
          startsAt: { gte: now, lte: windowEnd },
          reminderSentAt: null,
          ...(excludeIds.length ? { id: { notIn: excludeIds } } : {}),
        },
        select: {
          id: true,
          reference: true,
          type: true,
          format: true,
          startsAt: true,
          meetingUrl: true,
          location: true,
          guestName: true,
          guestEmail: true,
          studentProfile: { select: { userId: true } },
        },
        // Soonest first, so a run cut short serves the most urgent.
        orderBy: { startsAt: 'asc' },
        take,
      }),
    (appointment) => appointment.id,
    async (appointment, ctx) => {
      // Claim the row right before sending so two overlapping runs cannot both
      // remind, and rows this run never reaches stay unclaimed for the next.
      const claim = await prisma.appointment.updateMany({
        where: { id: appointment.id, reminderSentAt: null },
        data: { reminderSentAt: new Date() },
      });
      if (claim.count === 0) return false;

      const data = {
        reference: appointment.reference,
        startsAt: appointment.startsAt,
        startsAtLabel: formatter.dateTimeWithZone(appointment.startsAt),
        meetingUrl: appointment.meetingUrl,
        meetingLinkPending: appointment.format === 'ONLINE' && !appointment.meetingUrl,
        location: appointment.location,
      };

      try {
        if (appointment.studentProfile) {
          await notificationService.dispatch({
            userId: appointment.studentProfile.userId,
            event: 'appointment.reminder',
            title: `Reminder: ${APPOINTMENT_TYPE_LABELS[appointment.type]} on ${formatter.longDate(appointment.startsAt)}`,
            actionUrl: '/portal/appointments',
            emailTemplate: 'appointment-reminder',
            emailData: data,
          });
        } else if (appointment.guestEmail) {
          // Guest bookings have no account, so they are emailed directly.
          await mailService.send({
            to: appointment.guestEmail,
            subject: `Reminder: your Waylen consultation on ${formatter.longDate(appointment.startsAt)}`,
            template: 'appointment-reminder',
            data: { fullName: appointment.guestName, ...data, showPreferences: false },
          });
        }
      } catch (err) {
        // Release the claim so the next run retries; one failure must not stop the batch.
        logger.error({ err, appointmentId: appointment.id }, 'Appointment reminder failed');
        await releaseAppointment(appointment.id).catch((releaseErr) =>
          logger.error({ err: releaseErr }, 'Could not release reminder claim'),
        );
        throw err;
      }
      // Sent after the claim was released for taking too long: re-stamp so the
      // next run doesn't send it again (best effort).
      if (ctx.timedOut) await restamp(() => stampAppointment(appointment.id));
      return true;
    },
    sweepOptions(options, (appointment: { id: string }) => releaseAppointment(appointment.id)),
  );

  if (result.fetched > 0) logger.info(result, 'Appointment reminders processed');
  return result;
}

/** Reminds webinar registrants 24 hours ahead (PRD §4.5). */
export async function sendWebinarReminders(options: ReminderRunOptions = {}): Promise<BatchResult> {
  const now = new Date();
  const windowEnd = new Date(now.getTime() + 24 * 3_600_000);

  const result = await runSweep(
    'webinar-reminders',
    (excludeIds, take) =>
      prisma.webinarRegistration.findMany({
        where: {
          reminderSentAt: null,
          webinar: { status: 'PUBLISHED', startsAt: { gte: now, lte: windowEnd } },
          ...(excludeIds.length ? { id: { notIn: excludeIds } } : {}),
        },
        select: {
          id: true,
          fullName: true,
          email: true,
          webinar: { select: { title: true, startsAt: true, joinUrl: true, location: true } },
        },
        orderBy: { webinar: { startsAt: 'asc' } },
        take,
      }),
    (registration) => registration.id,
    async (registration, ctx) => {
      // Claim first (as for appointments) so overlapping runs can't double-send.
      const claim = await prisma.webinarRegistration.updateMany({
        where: { id: registration.id, reminderSentAt: null },
        data: { reminderSentAt: new Date() },
      });
      if (claim.count === 0) return false;

      try {
        await mailService.send({
          to: registration.email,
          subject: `Reminder: ${registration.webinar.title} is tomorrow`,
          template: 'webinar-reminder',
          data: {
            fullName: registration.fullName,
            webinarTitle: registration.webinar.title,
            startsAt: registration.webinar.startsAt,
            joinUrl: registration.webinar.joinUrl,
            location: registration.webinar.location,
            showPreferences: false,
          },
        });
      } catch (err) {
        logger.error({ err, registrationId: registration.id }, 'Webinar reminder failed');
        await releaseRegistration(registration.id).catch((releaseErr) =>
          logger.error({ err: releaseErr }, 'Could not release reminder claim'),
        );
        throw err;
      }
      if (ctx.timedOut) await restamp(() => stampRegistration(registration.id));
      return true;
    },
    sweepOptions(options, (registration: { id: string }) => releaseRegistration(registration.id)),
  );

  if (result.fetched > 0) logger.info(result, 'Webinar reminders processed');
  return result;
}

const stampAppointment = (id: string) =>
  prisma.appointment.update({ where: { id }, data: { reminderSentAt: new Date() } });
const stampRegistration = (id: string) =>
  prisma.webinarRegistration.update({ where: { id }, data: { reminderSentAt: new Date() } });

async function restamp(write: () => Promise<unknown>): Promise<void> {
  await write().catch((err: unknown) => logger.error({ err }, 'Could not re-stamp late reminder'));
}
