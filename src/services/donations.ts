import { Prisma, type PrismaClient } from '@/lib/prisma-client';
import { lockClassRow } from '@/lib/db-locks';
import { DONATION_INVITED_STATUSES } from '@/lib/registration-status';
import { formatDayHeader } from '@/lib/format';
import { timeToHHmm } from '@/lib/time-of-day';
import { classEarningsCents } from '@/lib/reporting';
import { substituteSplitCents } from '@/lib/teacher-earnings';
import { createBulkNotifications, type CreateNotificationInput } from '@/services/notifications';

export type InvitedRow = { id: string; studentId: string };

/**
 * Stamps every booking of `classId` that came and was not yet invited, and
 * returns exactly the rows it stamped — the invitations go to these, never
 * to a re-read. Requires a transaction holding `lockClassRow` for `classId`.
 */
export async function claimCompletionInvitations(
  tx: Prisma.TransactionClient,
  classId: string,
  at: Date,
): Promise<InvitedRow[]> {
  return tx.registration.updateManyAndReturn({
    where: { classId, status: { in: [...DONATION_INVITED_STATUSES] }, donationInvitedAt: null },
    data: { donationInvitedAt: at },
    select: { id: true, studentId: true },
  });
}

export function donationInvitation(
  studentId: string,
  cls: { id: string; calendarEntry: { classType: string } },
): CreateNotificationInput {
  return {
    recipientType: 'student',
    recipientId: studentId,
    type: 'donation_invitation',
    title: 'Thank you for coming',
    body: `Thank you for coming to ${cls.calendarEntry.classType}. It was by donation — if you'd like to give, here's how.`,
    relatedClassId: cls.id,
  };
}

export type DonationNoticeClass = {
  id: string;
  calendarEntry: { teacherId: string; classType: string; date: Date; startTime: Date; substituteName: string | null };
};

export function donationCompletionNotice(cls: DonationNoticeClass, invited: number): CreateNotificationInput {
  const { classType, date, startTime, teacherId, substituteName } = cls.calendarEntry;
  // Says whose the money is, never who: a stored notice holds no third person's name.
  const covered = substituteName === null ? '' : ' A substitute taught it: what is given, less room and VAT, is theirs.';
  const lead = `${classType} class on ${formatDayHeader(date)} at ${timeToHHmm(startTime)} is complete`;
  return {
    recipientType: 'teacher',
    recipientId: teacherId,
    type: 'payment_request',
    title: 'Class completed',
    body: (invited === 0
      ? `${lead}. No one to invite.`
      : `${lead} — ${invited} ${invited === 1 ? 'student' : 'students'} invited to give.`) + covered,
    relatedClassId: cls.id,
  };
}

/**
 * Invites a booking a teacher has just corrected to `attended`, if this is the
 * first time it has been invited (#912). Takes `lockClassRow` first
 * (`docs/lock-order.md`, "`Registration` status writers outside the class
 * lock"); invites only if this booking is `attended`, uninvited, and its class
 * is a completed, uncancelled donation class.
 */
export async function claimCorrectionInvitation(
  db: PrismaClient,
  registrationId: string,
): Promise<'invited' | 'not_invited'> {
  return db.$transaction(async (tx) => {
    const found = await tx.registration.findUnique({ where: { id: registrationId }, select: { classId: true } });
    if (!found) return 'not_invited';
    await lockClassRow(tx, found.classId);
    const [row] = await tx.registration.updateManyAndReturn({
      where: {
        id: registrationId,
        status: 'attended',
        donationInvitedAt: null,
        class: { status: 'completed', pricingMode: 'donation', calendarEntry: { cancelledAt: null } },
      },
      data: { donationInvitedAt: new Date() },
      select: { studentId: true },
    });
    if (!row) return 'not_invited';
    const cls = await tx.class.findUniqueOrThrow({
      where: { id: found.classId },
      select: { id: true, calendarEntry: { select: { classType: true } } },
    });
    await createBulkNotifications(tx, [donationInvitation(row.studentId, cls)]);
    return 'invited';
  });
}

export type HidePromptResult =
  | { kind: 'hidden'; hiddenAt: Date }
  | { kind: 'unchanged'; hiddenAt: Date }
  | { kind: 'not_found' }
  | { kind: 'forbidden' }
  | { kind: 'not_invited' };

/**
 * Hides a student's own donation prompt (#912). Takes no class lock: it writes
 * only `donationPromptHiddenAt`, no `status`, and the conditional write makes a
 * concurrent Hide answer `unchanged` with the instant that won. `studentId` is
 * matched against the booking's owner.
 */
export async function hideDonationPrompt(
  db: PrismaClient,
  studentId: string,
  registrationId: string,
): Promise<HidePromptResult> {
  const found = await db.registration.findUnique({
    where: { id: registrationId },
    select: { studentId: true, donationInvitedAt: true, donationPromptHiddenAt: true },
  });
  if (!found) return { kind: 'not_found' };
  if (found.studentId !== studentId) return { kind: 'forbidden' };
  if (found.donationInvitedAt === null) return { kind: 'not_invited' };
  if (found.donationPromptHiddenAt !== null) return { kind: 'unchanged', hiddenAt: found.donationPromptHiddenAt };
  const hiddenAt = new Date();
  // Raw so `updatedAt` is not bumped: a change to it after completion would show who hid.
  const written = await db.$queryRaw<{ id: string }[]>`
    UPDATE "Registration" SET "donationPromptHiddenAt" = ${hiddenAt}
    WHERE id = ${registrationId}
      AND "donationInvitedAt" IS NOT NULL
      AND "donationPromptHiddenAt" IS NULL
    RETURNING id`;
  if (written.length === 1) return { kind: 'hidden', hiddenAt };
  const reread = await db.registration.findUnique({
    where: { id: registrationId },
    select: { donationPromptHiddenAt: true },
  });
  if (reread?.donationPromptHiddenAt == null) return { kind: 'not_found' };
  return { kind: 'unchanged', hiddenAt: reread.donationPromptHiddenAt };
}

export type RecordDonationTotalResult =
  | { ok: true; outcome: 'applied' | 'unchanged'; donationTotal: number | null }
  | { ok: false; reason: 'not_found' | 'forbidden' | 'cancelled' | 'not_donation' | 'not_completed' };

const toCents = (v: number | null): number | null => (v === null ? null : Math.round(v * 100));

/**
 * Records, replaces or clears (`null`) what a donation class took in (#912).
 * `teacherId` is matched against the class's teacher.
 *
 * Ownership is answered first, before any lock. The rest is decided from a
 * re-read under `lockClassRow`, in the order cancelled, mode, completed, then
 * the unchanged answer. The lock is what lets the write also judge the
 * substitute's paid tick (#986): the share depends on the stored total and on
 * the entry's name, and `setSubstitutePaid` reads both under the same lock. A
 * total that moves the share clears the tick, because the amount ticked off
 * is no longer the amount owed.
 */
export async function recordDonationTotal(
  db: PrismaClient,
  teacherId: string,
  classId: string,
  amount: number | null,
): Promise<RecordDonationTotalResult> {
  const wanted = toCents(amount);
  const owner = await db.class.findUnique({
    where: { id: classId },
    select: { calendarEntry: { select: { teacherId: true } } },
  });
  if (!owner) return { ok: false, reason: 'not_found' };
  if (owner.calendarEntry.teacherId !== teacherId) return { ok: false, reason: 'forbidden' };

  return db.$transaction(async (tx): Promise<RecordDonationTotalResult> => {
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
        calendarEntry: { select: { date: true, cancelledAt: true } },
      },
    });
    if (!cls) return { ok: false, reason: 'not_found' };
    if (cls.calendarEntry.cancelledAt !== null) return { ok: false, reason: 'cancelled' };
    switch (cls.pricingMode) {
      case 'tiered':
        return { ok: false, reason: 'not_donation' };
      case 'donation':
        break;
      default: {
        const unhandled: never = cls.pricingMode;
        throw new Error(`recordDonationTotal: unhandled pricing mode ${String(unhandled)}`);
      }
    }
    if (cls.status !== 'completed') return { ok: false, reason: 'not_completed' };
    const stored = toCents(cls.donationTotal === null ? null : Number(cls.donationTotal));
    if (wanted === stored) {
      return { ok: true, outcome: 'unchanged', donationTotal: stored === null ? null : stored / 100 };
    }

    const donationTotal = wanted === null ? null : new Prisma.Decimal(wanted).div(100);
    const shareBefore = substituteSplitCents(classEarningsCents(cls))?.substituteCents ?? null;
    const shareAfter = substituteSplitCents(classEarningsCents({ ...cls, donationTotal }))?.substituteCents ?? null;
    await tx.class.update({
      where: { id: classId },
      data: {
        donationTotal,
        ...(cls.substitutePaidAt !== null && shareBefore !== shareAfter ? { substitutePaidAt: null } : {}),
      },
    });
    return { ok: true, outcome: 'applied', donationTotal: wanted === null ? null : wanted / 100 };
  });
}
