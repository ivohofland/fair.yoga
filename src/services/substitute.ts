import type { PrismaClient } from '@/lib/prisma-client';
import { lockClassRow } from '@/lib/db-locks';
import { classEarningsCents } from '@/lib/reporting';
import { substituteEditable } from '@/lib/substitute-window';
import { substituteSplitCents } from '@/lib/teacher-earnings';
import { classStartInstant } from '@/lib/timezone';
import { notifySubstituteChanged } from './substitute-notice';

export type SetClassSubstituteResult =
  | { ok: true; outcome: 'applied' | 'unchanged'; substituteName: string | null; notified: number }
  | { ok: false; reason: 'not_found' | 'forbidden' | 'cancelled' | 'window_closed' };

/**
 * Sets, changes or removes (`null`) who teaches an own class in the teacher's
 * place (#986). `name` is already validated (`substituteNameField`).
 *
 * Ownership is answered before any lock is taken. The rest is decided from a
 * re-read under `lockClassRow`, which takes `Class` and then its entry, the
 * order every writer of the pair takes (`docs/lock-order.md`): refusals
 * first, then the unchanged answer, then the write.
 *
 * Students are told only while the class is open and its start is still
 * ahead of `now`; a draft has nobody to tell, and from the start on the news
 * is about something under way or over. A write after completion clears the
 * paid tick, because the amount ticked off was owed to another name.
 */
export async function setClassSubstitute(
  db: PrismaClient,
  teacherId: string,
  classId: string,
  name: string | null,
  now: Date,
): Promise<SetClassSubstituteResult> {
  const owner = await db.class.findUnique({
    where: { id: classId },
    select: { calendarEntry: { select: { teacherId: true } } },
  });
  if (!owner) return { ok: false, reason: 'not_found' };
  if (owner.calendarEntry.teacherId !== teacherId) return { ok: false, reason: 'forbidden' };

  return db.$transaction(async (tx): Promise<SetClassSubstituteResult> => {
    await lockClassRow(tx, classId);
    const cls = await tx.class.findUnique({
      where: { id: classId },
      select: {
        status: true,
        substitutePaidAt: true,
        calendarEntry: {
          select: {
            id: true,
            cancelledAt: true,
            classCompletedAt: true,
            substituteName: true,
            date: true,
            startTime: true,
            teacher: { select: { defaultTimezone: true } },
          },
        },
      },
    });
    if (!cls) return { ok: false, reason: 'not_found' };
    const entry = cls.calendarEntry;
    if (entry.cancelledAt !== null) return { ok: false, reason: 'cancelled' };
    if (!substituteEditable({ status: cls.status, cancelledAt: null, classCompletedAt: entry.classCompletedAt }, now)) {
      return { ok: false, reason: 'window_closed' };
    }
    if (entry.substituteName === name) {
      return { ok: true, outcome: 'unchanged', substituteName: name, notified: 0 };
    }

    await tx.calendarEntry.update({ where: { id: entry.id }, data: { substituteName: name } });
    if (cls.substitutePaidAt !== null) {
      await tx.class.update({ where: { id: classId }, data: { substitutePaidAt: null } });
    }

    const startsAhead = classStartInstant(entry, entry.teacher.defaultTimezone).getTime() > now.getTime();
    const notified = cls.status === 'open' && startsAhead
      ? await notifySubstituteChanged(tx, { classId, next: name })
      : 0;
    return { ok: true, outcome: 'applied', substituteName: name, notified };
  });
}

export type SetSubstitutePaidResult =
  | { ok: true; outcome: 'applied' | 'unchanged'; substitutePaidAt: Date | null }
  | { ok: false; reason: 'not_found' | 'forbidden' | 'no_share' };

/**
 * Sets or clears the teacher's private tick that the substitute's share of a
 * completed class was settled (#986, decision 13).
 *
 * The share is read under `lockClassRow`, the lock `recordDonationTotal`
 * writes under, so a total re-recorded at the same moment cannot leave a tick
 * standing on an amount that has moved. Setting needs a completed, covered
 * class whose share is known and above zero. Clearing a tick that is not set
 * answers unchanged whatever the class holds.
 */
export async function setSubstitutePaid(
  db: PrismaClient,
  teacherId: string,
  classId: string,
  paid: boolean,
  now: Date = new Date(),
): Promise<SetSubstitutePaidResult> {
  const owner = await db.class.findUnique({
    where: { id: classId },
    select: { calendarEntry: { select: { teacherId: true } } },
  });
  if (!owner) return { ok: false, reason: 'not_found' };
  if (owner.calendarEntry.teacherId !== teacherId) return { ok: false, reason: 'forbidden' };

  return db.$transaction(async (tx): Promise<SetSubstitutePaidResult> => {
    await lockClassRow(tx, classId);
    const cls = await tx.class.findUnique({
      where: { id: classId },
      select: {
        status: true,
        substitutePaidAt: true,
        currency: true,
        pricingMode: true,
        roomCost: true,
        vatPercent: true,
        totalRevenue: true,
        vatTotal: true,
        donationTotal: true,
        totalStudents: true,
        calendarEntry: { select: { date: true, substituteName: true, cancelledAt: true } },
      },
    });
    if (!cls) return { ok: false, reason: 'not_found' };

    if (!paid) {
      if (cls.substitutePaidAt === null) return { ok: true, outcome: 'unchanged', substitutePaidAt: null };
      await tx.class.update({ where: { id: classId }, data: { substitutePaidAt: null } });
      return { ok: true, outcome: 'applied', substitutePaidAt: null };
    }

    const covered = cls.status === 'completed'
      && cls.calendarEntry.cancelledAt === null
      && cls.calendarEntry.substituteName !== null;
    const share = covered ? substituteSplitCents(classEarningsCents(cls)) : null;
    if (share === null || share.substituteCents <= 0) return { ok: false, reason: 'no_share' };
    if (cls.substitutePaidAt !== null) {
      return { ok: true, outcome: 'unchanged', substitutePaidAt: cls.substitutePaidAt };
    }
    await tx.class.update({ where: { id: classId }, data: { substitutePaidAt: now } });
    return { ok: true, outcome: 'applied', substitutePaidAt: now };
  });
}
