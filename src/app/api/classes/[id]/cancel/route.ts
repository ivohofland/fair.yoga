import { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import {
  respondTyped,
  respondError,
  respondRefusal,
  respondUnchanged,
  requireTeacher,
  isErrorResponse,
  withErrorHandler,
} from '@/lib/api-utils';
import { codedRefusal, type CodedRefusal } from '@/lib/api-error-codes';
import { notCancellableMessage } from '@/lib/transition-refusal';
import { formatDayHeader } from '@/lib/format';
import { createBulkNotifications, type CreateNotificationInput } from '@/services/notifications';
import { timeToHHmm } from '@/lib/time-of-day';
import { lockClassRow } from '@/lib/db-locks';
import { CLASS_GONE } from '../shared';

type CancelApplied = { ok: true; cancelled: true };

type CancelOutcome =
  | { kind: 'cancelled' }
  | { kind: 'unchanged' }
  | { kind: 'refused'; refusal: CodedRefusal };

/**
 * The regular family's cancel door (#327).
 *
 * Cancellation stopped being a transition when `cancelled` left `ClassStatus`:
 * there is no target status to move to, and the wire format would be naming a
 * value the enum does not have. It is `CalendarEntry.cancelledAt` now, which
 * both families share — but each family keeps its OWN door, because their duty
 * of care genuinely differs. This one has to notify every registered student
 * and close the waitlist; a `StudioClass` has neither, and its existing PUT
 * already writes the same column.
 *
 * The block below is `POST …/transition`'s cancel branch, moved rather than
 * rewritten — the notification set, the queue close and the re-read under the
 * CAS are all #112's, and none of that reasoning changed.
 *
 * No body. The old endpoint took `{ status: 'cancelled' }`; the URL now says
 * the whole request, so there is nothing left to parse or validate.
 */
export const POST = withErrorHandler(async (
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) => {
  const session = await requireTeacher(request);
  if (isErrorResponse(session)) return session;

  const { id } = await params;

  const cls = await prisma.class.findUnique({
    where: { id },
    include: { calendarEntry: { select: { id: true, teacherId: true } } },
  });
  if (!cls) return respondRefusal(CLASS_GONE);
  if (cls.calendarEntry.teacherId !== session.teacherId) {
    return respondError('Not your class', 403);
  }

  const outcome = await prisma.$transaction(async (tx): Promise<CancelOutcome> => {
    // `Class` then `CalendarEntry`, the order every writer of this pair takes
    // (`db-locks.ts`). The old branch relied on its CAS `UPDATE` to take the
    // `Class` lock for free; the CAS now writes the ENTRY, so the free lock
    // would land on the wrong row — the same shape `updateClass` was rewritten
    // for. It also brings this path the 2s bound it never had — the branch
    // this replaced reached the `Class` row through a bare CAS with no
    // `setLockTimeout` ahead of it, so it waited as long as it took.
    // `waitlist.ts`'s docblock carries that among the `WaitlistEntry`-adjacent
    // writers and their bounds.
    await lockClassRow(tx, id);

    // The CAS moved to the entry with the column. The class-side conjunct is
    // carried through the relation so it still asks what it always did:
    // cancel this class only while it is a draft or open.
    const updated = await tx.calendarEntry.updateMany({
      where: {
        id: cls.calendarEntry.id,
        cancelledAt: null,
        classes: { some: { status: { in: ['draft', 'open'] } } },
      },
      // A cancelled entry carries no substitute
      // (`CalendarEntry_not_cancelled_and_substituted`), so the name goes in
      // the write that cancels.
      data: { cancelledAt: new Date(), substituteName: null },
    });
    if (updated.count === 0) {
      // Re-read under the lock rather than naming `cls`, the handler's
      // top-of-function snapshot taken outside this transaction. Cheap here:
      // the CAS already failed, so there is nothing left to protect by not
      // reading.
      const current = await tx.class.findUnique({
        where: { id },
        select: { status: true, calendarEntry: { select: { cancelledAt: true } } },
      });

      // GONE, not "still whatever the snapshot said". A failed CAS leaves the
      // row freely deletable in that window: archiving a recurring template
      // hard-deletes its future `draft`/`open` instances, the same status set
      // this CAS matches on.
      if (!current) return { kind: 'refused', refusal: CLASS_GONE };

      // Already cancelled: what the request asks for holds, and nothing is
      // written or sent. Asked before the status, because a cancelled class
      // keeps whatever status it had.
      if (current.calendarEntry.cancelledAt !== null) return { kind: 'unchanged' };

      return {
        kind: 'refused',
        refusal: codedRefusal('CLASS_NOT_CANCELLABLE', notCancellableMessage(current.status)),
      };
    }

    const registrations = await tx.registration.findMany({
      where: { classId: id, status: 'registered' },
      select: { studentId: true },
    });
    const waiting = await tx.waitlistEntry.findMany({
      where: { classId: id, status: 'waiting' },
      select: { studentId: true },
    });
    if (waiting.length > 0) {
      await tx.waitlistEntry.updateMany({
        where: { classId: id, status: 'waiting' },
        data: { status: 'removed' },
      });
    }

    // Named in full — type, day, time — like the three service paths #112
    // fixed. `relatedClassId` below is set and still does not help: this
    // transaction has just cancelled the class, and `studentNotificationHref`
    // (`lib/notification-links.ts`) links only an `open` class, deliberately,
    // so the inbox row is inert. A waitlisted recipient has even less — their
    // entry was closed to `removed` a few lines above, which drops the class
    // off `/bookings`.
    //
    // Re-read under the lock this transaction holds — not from `cls`, the
    // handler's top-of-function read, taken outside it. A never-booked class
    // can still be moved; an ever-booked one cannot (`LOCKED_FIELDS`,
    // `lib/class-fields.ts`), so for any class with recipients the two reads
    // agree. Reading under the lock keeps the notice's day and time from
    // resting on that: it names what the row holds as the cancellation commits.
    const fresh = await tx.calendarEntry.findUniqueOrThrow({
      where: { id: cls.calendarEntry.id },
      select: { classType: true, date: true, startTime: true },
    });
    const notifications: CreateNotificationInput[] = [...registrations, ...waiting].map((r) => ({
      recipientType: 'student' as const,
      recipientId: r.studentId,
      type: 'class_cancelled' as const,
      title: 'Class cancelled',
      body: `${fresh.classType} class on ${formatDayHeader(fresh.date)} at ${timeToHHmm(fresh.startTime)} has been cancelled by your teacher.`,
      relatedClassId: id,
    }));
    if (notifications.length > 0) {
      await createBulkNotifications(tx, notifications);
    }
    return { kind: 'cancelled' };
  });

  if (outcome.kind === 'refused') {
    const { refusal } = outcome;
    return respondRefusal(refusal);
  }
  if (outcome.kind === 'unchanged') {
    return respondUnchanged<CancelApplied>({ ok: true, cancelled: true });
  }
  return respondTyped<CancelApplied>({ ok: true, cancelled: true });
});
