import type { Prisma, PrismaClient } from '@/lib/prisma-client';
import type { TransactionClientOnly } from '@/lib/db-locks';
import { formatDayHeader } from '@/lib/format';
import { timeToHHmm } from '@/lib/time-of-day';
import { ACTIVE_REGISTRATION_STATUSES } from '@/lib/registration-status';
import { SUBSTITUTE_TEACHING_COPY } from '@/lib/substitute-copy';
import { createBulkNotifications, type CreateNotificationInput } from './notifications';

/**
 * The students a change of substitute is news to (#986): those holding a
 * seat and those waiting for one, erased students left out. A student is
 * listed once.
 */
async function substituteNoticeRecipients(
  db: PrismaClient | Prisma.TransactionClient,
  classId: string,
): Promise<string[]> {
  const [registrations, waiting] = await Promise.all([
    db.registration.findMany({
      where: { classId, status: { in: [...ACTIVE_REGISTRATION_STATUSES] }, student: { deletedAt: null } },
      select: { studentId: true },
    }),
    db.waitlistEntry.findMany({
      where: { classId, status: 'waiting', student: { deletedAt: null } },
      select: { studentId: true },
    }),
  ]);
  return [...new Set([...registrations, ...waiting].map((r) => r.studentId))];
}

/**
 * How many students a change of substitute would be sent to right now, for
 * the teacher's confirmation step. The write decides for itself who is told.
 */
export async function countSubstituteNoticeRecipients(db: PrismaClient, classId: string): Promise<number> {
  return (await substituteNoticeRecipients(db, classId)).length;
}

/**
 * Tells the students who hold a seat or wait for one that a substitute
 * teaches the class, or that the teacher does again (`next === null`).
 *
 * Neither the title nor the body carries the name, so no inbox row and no
 * data export holds a third person's name; the email reads the entry's
 * current one when it is sent (`substituteNameForEmail`).
 *
 * Awaited, for the reasons `notifyVideoLinkChanged` gives: it inserts inbox
 * rows and reaches no provider. Takes a transaction client so the rows
 * commit or roll back with the write; the inserts' `relatedClassId` takes
 * `FOR KEY SHARE` on the class, so the caller holds that class's row lock
 * first. Whether anyone should be told at all (the class is open and has not
 * started) is the caller's to decide.
 *
 * Returns the number of students notified.
 */
export async function notifySubstituteChanged(
  db: TransactionClientOnly,
  input: { classId: string; next: string | null },
): Promise<number> {
  const recipients = await substituteNoticeRecipients(db, input.classId);
  if (recipients.length === 0) return 0;

  const entry = await db.calendarEntry.findFirstOrThrow({
    where: { classes: { some: { id: input.classId } } },
    select: { classType: true, date: true, startTime: true },
  });
  const when = `${entry.classType} on ${formatDayHeader(entry.date)} at ${timeToHHmm(entry.startTime)}`;
  const copy = input.next === null
    ? { title: `${entry.classType}: your teacher is teaching again`, body: `${when}: your teacher is teaching this class again.` }
    : { title: `Substitute for ${entry.classType}`, body: `${when}: ${SUBSTITUTE_TEACHING_COPY}.` };

  const notifications: CreateNotificationInput[] = recipients.map((studentId) => ({
    recipientType: 'student',
    recipientId: studentId,
    type: 'substitute_changed',
    ...copy,
    relatedClassId: input.classId,
  }));
  return createBulkNotifications(db, notifications);
}

/**
 * The substitute's name a `substitute_changed` email may carry, read when the
 * email is sent rather than when the notification was written: a name the
 * teacher corrected since is never emailed, and none is once it was removed
 * or the class cancelled.
 */
export async function substituteNameForEmail(
  db: PrismaClient,
  n: { recipientType: string; type: string; relatedClassId: string | null },
): Promise<string | null> {
  if (n.recipientType !== 'student' || n.type !== 'substitute_changed' || n.relatedClassId === null) return null;
  const entry = await db.calendarEntry.findFirst({
    where: { classes: { some: { id: n.relatedClassId } }, cancelledAt: null },
    select: { substituteName: true },
  });
  return entry?.substituteName ?? null;
}
