/**
 * GDPR — data export (Art. 15/20) and account erasure (Art. 17).
 *
 * Erasure strategy: ANONYMIZE, don't cascade-delete. Registrations,
 * payments, and completed classes are the *other party's* bookkeeping
 * (Art. 17(3)(b) legal-obligation grounds) — hard deletes would destroy a
 * teacher's revenue history or a student's payment obligations. Personal
 * fields are wiped and the rows keep their financial meaning; anonymized
 * data falls outside the GDPR (Recital 26).
 */

import crypto from 'crypto';
import { erasedAddress } from '@/lib/erased-address';
import { DEFAULT_INCOME_TIER } from '@/lib/tiers';
import { Prisma } from '@/lib/prisma-client';
import type { PrismaClient, ClassStatus, WaitlistStatus } from '@/lib/prisma-client';
import type { VisibilityFlags } from '@/lib/student-visibility';
import { createBulkNotifications, type CreateNotificationInput } from './notifications';
import { formatDayHeader } from '@/lib/format';
import { timeToHHmm } from '@/lib/time-of-day';
import { completeClass } from './class-lifecycle';
import { mollieDeps, type MollieDeps } from './mollie-deps';
import { revokeDroppedGrant } from './processor-connection';
import { openToken, TokenCipherError } from '@/lib/processor-token-cipher';
import { logDegraded } from '@/lib/degradation';
import { handleSpotFreed, reorderWaitingEntries, SpotFreedError, spotFreedLoss } from './waitlist';
import {
  CLASS_TO_ENTRY_JOIN,
  CLASS_TO_WAITLIST_JOIN,
  lockAccountForSignOut,
  lockClassRowsOrdered,
  lockStudentForErasure,
  lockTeacherForNoKeyUpdate,
  setLockTimeout,
  statusInList,
  statusesWhere,
} from '@/lib/db-locks';
import { transientDbFailure } from '@/lib/api-errors';
import { log } from '@/lib/log';
import { bankAccountDataSelect } from '@/lib/payment-methods';
import type { StudentPushPrefs, TeacherPushPrefs } from '@/lib/push-policy';
import { startOfLocalDay } from '@/lib/timezone';
import { withSlot as withClassSlot } from './class-template-lifecycle';
import { withSlot as withStudioSlot } from './studio-class-template-lifecycle';
import { signOutEverywhereTx } from './account-sign-out';
import { deleteAccountPasskeys } from './passkey-credentials';

// ---------------------------------------------------------------------------
// Push preference columns — the export's copy and the erased value
// ---------------------------------------------------------------------------

/**
 * The erased value of every student push column. Typed against
 * `StudentPushPrefs`, so a push column added there does not compile until
 * erasure resets it.
 */
const STUDENT_PUSH_ERASED = {
  pushWaitlist: false,
  pushClassChanges: false,
  pushPayments: false,
  pushClassReminders: false,
  pushAnnouncements: false,
  pushInvitations: false,
} as const satisfies Record<keyof StudentPushPrefs, false>;

/** The teacher twin of `STUDENT_PUSH_ERASED`, typed against `TeacherPushPrefs`. */
const TEACHER_PUSH_ERASED = {
  pushAutoCancelled: false,
  pushBookings: false,
  pushClassCompleted: false,
  pushClassReminders: false,
  pushInvitations: false,
} as const satisfies Record<keyof TeacherPushPrefs, false>;

/**
 * The student's push columns as the export carries them. The return type is
 * `StudentPushPrefs`, so a push column added there does not compile until it
 * is exported.
 */
function exportedStudentPushPrefs(student: StudentPushPrefs): StudentPushPrefs {
  return {
    pushWaitlist: student.pushWaitlist,
    pushClassChanges: student.pushClassChanges,
    pushPayments: student.pushPayments,
    pushClassReminders: student.pushClassReminders,
    pushAnnouncements: student.pushAnnouncements,
    pushInvitations: student.pushInvitations,
  };
}

/** The teacher twin of `exportedStudentPushPrefs`, typed `TeacherPushPrefs`. */
function exportedTeacherPushPrefs(teacher: TeacherPushPrefs): TeacherPushPrefs {
  return {
    pushAutoCancelled: teacher.pushAutoCancelled,
    pushBookings: teacher.pushBookings,
    pushClassCompleted: teacher.pushClassCompleted,
    pushClassReminders: teacher.pushClassReminders,
    pushInvitations: teacher.pushInvitations,
  };
}

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

/** Everything we hold about a student, in portable JSON. */
export async function exportStudentData(db: PrismaClient, studentId: string) {
  const student = await db.student.findUniqueOrThrow({
    where: { id: studentId },
    include: {
      studentPrivacy: {
        include: { teacher: { select: { firstName: true, lastName: true, pageSlug: true } } },
      },
      teacherStudents: {
        include: { teacher: { select: { firstName: true, lastName: true, pageSlug: true } } },
      },
      registrations: {
        include: {
          class: {
            select: {
              status: true,
              // The currency the class priced in: `price` and the payment's
              // `amount` are denominated in it.
              currency: true,
              // The calendar identity moved to the entry (#327), the teacher
              // with it. `cancelledAt` is selected because `status` can no
              // longer carry a cancellation, and an Art. 15 export that stops
              // saying a class was called off has lost a fact.
              calendarEntry: {
                select: {
                  classType: true,
                  date: true,
                  startTime: true,
                  cancelledAt: true,
                  teacher: { select: { firstName: true, lastName: true } },
                },
              },
            },
          },
          payment: {
            select: {
              amount: true,
              vatAmount: true,
              status: true,
              method: true,
              paidAt: true,
              studentReportedAt: true,
              // The student's own payments through the teacher's processor and
              // the refunds of them. Selected field by field: the processor's
              // identifiers, the profile and the checkout link are not the
              // student's data and are not exported.
              processorAttempts: {
                select: {
                  method: true,
                  status: true,
                  amount: true,
                  currency: true,
                  paidAt: true,
                  refunds: {
                    select: { amount: true, status: true, requestedAt: true },
                    orderBy: { requestedAt: 'asc' },
                  },
                },
                orderBy: { createdAt: 'asc' },
              },
            },
          },
        },
      },
      waitlistEntries: {
        include: {
          class: {
            select: {
              calendarEntry: { select: { classType: true, date: true, startTime: true, cancelledAt: true } },
            },
          },
        },
      },
    },
  });

  const notifications = await db.notification.findMany({
    where: { recipientType: 'student', recipientId: studentId },
    select: { type: true, title: true, body: true, isRead: true, createdAt: true },
    orderBy: { createdAt: 'asc' },
  });

  // Keyed by address, not by `studentId` — a teacher can type an address into
  // their CRM before (or without) the owner ever holding a Student row, which
  // is the whole point of `Invitation` being a separate table. The match
  // below needs no case-normalisation: addresses are stored lowercase
  // (`docs/data-model.md`, "Email is lowercase everywhere").
  const subjectEmail = student.email;
  const invitations = await db.invitation.findMany({
    where: { email: subjectEmail },
    select: {
      status: true,
      firstName: true,
      lastName: true,
      createdAt: true,
      respondedAt: true,
      teacher: { select: { firstName: true, lastName: true, pageSlug: true } },
    },
    orderBy: { createdAt: 'asc' },
  });
  // Only the refusals this profile made. An older block on the same address
  // belongs to an erased profile, and this export must not narrate it to
  // whoever holds the address now — `docs/data-model.md` (TeacherBlock).
  const blocks = await db.teacherBlock.findMany({
    where: { email: subjectEmail, createdAt: { gte: student.createdAt } },
    select: {
      createdAt: true,
      teacher: { select: { firstName: true, lastName: true, pageSlug: true } },
    },
    orderBy: { createdAt: 'asc' },
  });

  return {
    exportedAt: new Date().toISOString(),
    format: 'fair.yoga student data export v1',
    profile: {
      firstName: student.firstName,
      lastName: student.lastName,
      email: student.email,
      incomeTier: student.incomeTier,
      phone: student.phone,
      birthday: student.birthday,
      address: student.address,
      classReminder: student.classReminder,
      classReminderChannel: student.classReminderChannel,
      emailNotifications: student.emailNotifications,
      ...exportedStudentPushPrefs(student),
      createdAt: student.createdAt,
    },
    privacySettings: student.studentPrivacy.map((p) => ({
      teacher: `${p.teacher.firstName} ${p.teacher.lastName}`,
      shareFullName: p.shareFullName,
      shareEmail: p.shareEmail,
      sharePhone: p.sharePhone,
      shareBirthday: p.shareBirthday,
      shareAge: p.shareAge,
      shareAddress: p.shareAddress,
      receiveComms: p.receiveComms,
    }) satisfies Record<keyof VisibilityFlags | 'receiveComms', boolean> & { teacher: string }),
    teachers: student.teacherStudents.map((t) => ({
      teacher: `${t.teacher.firstName} ${t.teacher.lastName}`,
      page: t.teacher.pageSlug,
      since: t.createdAt,
    })),
    bookings: student.registrations.map((r) => ({
      class: r.class.calendarEntry.classType,
      teacher: `${r.class.calendarEntry.teacher.firstName} ${r.class.calendarEntry.teacher.lastName}`,
      date: r.class.calendarEntry.date,
      startTime: timeToHHmm(r.class.calendarEntry.startTime),
      status: r.status,
      classCancelledAt: r.class.calendarEntry.cancelledAt,
      tierAtBooking: r.tierAtBooking,
      currency: r.class.currency,
      price: r.price,
      payment: r.payment ? { ...r.payment, currency: r.class.currency } : null,
      registeredAt: r.registeredAt,
      donationInvitedAt: r.donationInvitedAt,
      donationPromptHiddenAt: r.donationPromptHiddenAt,
    })),
    waitlist: student.waitlistEntries.map((w) => ({
      class: w.class.calendarEntry.classType,
      date: w.class.calendarEntry.date,
      status: w.status,
      // `removed` is written both by a student leaving and by the class being
      // cancelled; this is what tells the two apart.
      classCancelledAt: w.class.calendarEntry.cancelledAt,
      position: w.position,
    })),
    // Records held ABOUT the subject rather than created by them: a teacher
    // typed their address into a CRM and guessed at their name. `nameTheyUsed`
    // is that guess — it is not the subject's own profile name and can differ
    // from it, so the export has to show it rather than fold it into
    // `profile`.
    invitations: invitations.map((i) => ({
      teacher: `${i.teacher.firstName} ${i.teacher.lastName}`,
      page: i.teacher.pageSlug,
      nameTheyUsed: `${i.firstName} ${i.lastName}`.trim(),
      status: i.status,
      invitedAt: i.createdAt,
      respondedAt: i.respondedAt,
    })),
    blockedTeachers: blocks.map((b) => ({
      teacher: `${b.teacher.firstName} ${b.teacher.lastName}`,
      page: b.teacher.pageSlug,
      since: b.createdAt,
    })),
    notifications,
  };
}

/** Everything we hold about a teacher, in portable JSON. */
export async function exportTeacherData(db: PrismaClient, teacherId: string) {
  const teacher = await db.teacher.findUniqueOrThrow({
    where: { id: teacherId },
    include: {
      teacherRooms: { include: { room: true } },
      scheduleRules: { include: { classTemplates: true, studioClassTemplates: true } },
      // Both class families reached through `calendarEntries` now (#327):
      // `Class` and `StudioClass` left `Teacher`'s own relations for the
      // entry's, and each entry carries at most one of either family. Same
      // shape as `scheduleRules` above, one layer down.
      calendarEntries: {
        include: {
          classes: { include: { _count: { select: { registrations: true } } } },
          studioClasses: true,
        },
      },
      announcements: true,
      photo: { select: { bytes: true } },
      bankAccounts: { select: bankAccountDataSelect, orderBy: { currency: 'asc' } },
      // Field by field, never the row: it holds the sealed tokens.
      processorConnection: {
        select: {
          processor: true,
          organizationId: true,
          profileId: true,
          testmode: true,
          connectedAt: true,
          disconnectedAt: true,
        },
      },
      payoutChanges: {
        select: { kind: true, accountCurrency: true, before: true, after: true, createdAt: true },
        orderBy: { createdAt: 'asc' },
      },
    },
  });

  const notifications = await db.notification.findMany({
    where: { recipientType: 'teacher', recipientId: teacherId },
    select: { type: true, title: true, body: true, isRead: true, createdAt: true },
    orderBy: { createdAt: 'asc' },
  });

  return {
    exportedAt: new Date().toISOString(),
    format: 'fair.yoga teacher data export v1',
    profile: {
      firstName: teacher.firstName,
      lastName: teacher.lastName,
      email: teacher.email,
      bio: teacher.bio,
      pageSlug: teacher.pageSlug,
      currency: teacher.currency,
      defaultVatPercent: teacher.defaultVatPercent.toNumber(),
      paymentLink: teacher.paymentLink,
      defaultTimezone: teacher.defaultTimezone,
      bookingNotifications: teacher.bookingNotifications,
      emailOnClassCompleted: teacher.emailOnClassCompleted,
      emailOnInvitation: teacher.emailOnInvitation,
      ...exportedTeacherPushPrefs(teacher),
      classReminder: teacher.classReminder,
      classReminderChannel: teacher.classReminderChannel,
      createdAt: teacher.createdAt,
      photo: teacher.photo
        ? { contentType: 'image/webp' as const, base64: Buffer.from(teacher.photo.bytes).toString('base64') }
        : null,
    },
    bankAccounts: teacher.bankAccounts,
    processorConnection: teacher.processorConnection,
    payoutChanges: teacher.payoutChanges,
    rooms: teacher.teacherRooms.map((tr) => ({
      venue: tr.room.venueName,
      room: tr.room.roomName,
      address: `${tr.room.address}, ${tr.room.city}`,
      rentalRate: tr.rentalRate,
      currency: teacher.currency,
      capacity: tr.capacityOverride,
    })),
    // Both template families reached via `scheduleRules` now (issue 298) —
    // `classTemplates`/`studioClassTemplates` left `Teacher`'s own relations
    // for the rule's, and each rule carries at most one of either family.
    recurringTemplates: teacher.scheduleRules.flatMap((r) =>
      r.classTemplates.map((ct) => ({ ...withClassSlot(ct, r), currency: teacher.currency })),
    ),
    // `cancelledAt` alongside `status` on both families, because since #327
    // `status` cannot say a class was cancelled and an Art. 15 export that
    // stops reporting a cancellation has lost a fact the subject held.
    classes: teacher.calendarEntries.flatMap((e) =>
      e.classes.map((c) => ({
        classType: e.classType,
        date: e.date,
        startTime: timeToHHmm(e.startTime),
        durationMinutes: e.durationMinutes,
        status: c.status,
        format: c.format,
        videoUrl: c.videoUrl,
        pricingMode: c.pricingMode,
        currency: c.currency,
        cancelledAt: e.cancelledAt,
        substituteName: e.substituteName,
        substitutePaidAt: c.substitutePaidAt,
        registrations: c._count.registrations,
        totalRevenue: c.totalRevenue,
        effectiveTeacherRate: c.effectiveTeacherRate,
        vatPercent: c.vatPercent,
        vatTotal: c.vatTotal,
        donationTotal: c.donationTotal,
      })),
    ),
    studioClasses: teacher.calendarEntries.flatMap((e) =>
      e.studioClasses.map((sc) => ({
        ...sc,
        classType: e.classType,
        date: e.date,
        startTime: timeToHHmm(e.startTime),
        durationMinutes: e.durationMinutes,
        cancelledAt: e.cancelledAt,
        substituteName: e.substituteName,
      })),
    ),
    studioClassTemplates: teacher.scheduleRules.flatMap((r) =>
      r.studioClassTemplates.map((sct) => ({ ...withStudioSlot(sct, r), currency: teacher.currency })),
    ),
    announcements: teacher.announcements.map((a) => ({
      message: a.message,
      sentAt: a.sentAt,
    })),
    notifications,
  };
}

// ---------------------------------------------------------------------------
// Erasure
// ---------------------------------------------------------------------------

/**
 * Which profile an erasure is working on.
 *
 * Exported because `DELETE /api/account` decides what its failure message may
 * claim from exactly this distinction and used to re-declare the union inline.
 * Two independent copies of one closed set is a third profile kind compiling
 * cleanly in one file while being silently omitted from the other — and the
 * omitted one is the file that writes the sentence a user reads about their
 * own erasure.
 */
export type ErasureHalf = 'student' | 'teacher';

/**
 * What an erasure did. `erased: false` is not a failure: the profile was
 * already erased — by an earlier call, or by a concurrent one that won — and
 * this call's own transaction rolled back whole rather than commit a
 * redundant second pass. A caller that ignores the value is still correct —
 * the goal holds either way. Every genuine failure rejects.
 */
export type ErasureOutcome = { erased: true } | { erased: false; reason: 'already-erased' };

/**
 * Thrown inside each erasure's own transaction when it finds its profile
 * already erased, solely so the transaction ABORTS rather than committing a
 * second, redundant erasure. Private to this file: caught by the same
 * function around its own `db.$transaction` and turned into `{ erased:
 * false, reason: 'already-erased' }` — it never escapes this module.
 *
 * In `deleteStudentAccount` the throw is not what prevents a doubled
 * `spot_available` broadcast. A second concurrent erasure of the same student
 * waits at `lockStudentForErasure` until the first commits, so it reads
 * `upcoming` only after the first has cancelled those registrations and has no
 * class to hand `handleSpotFreed`: the `Student` lock prevents the doubled
 * broadcast. The throw is what stops that second, redundant transaction
 * committing at all. `gdpr-lock-order.test.ts` ("erases once when the same
 * student erasure runs twice concurrently") pins the abort through its
 * already-erased-count assertion.
 */
class AlreadyErasedError extends Error {
  constructor(readonly half: ErasureHalf) {
    super(`${half} profile is already erased`);
    this.name = 'AlreadyErasedError';
  }
}

/**
 * `null` when `committing` aborted on `AlreadyErasedError`; the transaction
 * has rolled back whole. Every other rejection passes through unchanged.
 *
 * `T extends object` is what keeps `null` an unambiguous sentinel: it
 * excludes a transaction result that could itself be `null`/`undefined`, so
 * the `null` this function returns can only ever mean the abort.
 */
async function unlessAlreadyErased<T extends object>(committing: Promise<T>): Promise<T | null> {
  try {
    return await committing;
  } catch (err) {
    if (err instanceof AlreadyErasedError) return null;
    throw err;
  }
}

/**
 * One entry `ErasureLockSetError` found: the columns that say where it was
 * written and when, which is what identifies the writer that bypassed the
 * gate. None of them is personal data.
 */
export type ErasureLockSetStray = Readonly<{
  classId: string;
  status: WaitlistStatus;
  createdAt: Date;
}>;

/**
 * Thrown when `deleteStudentAccount` finds a `WaitlistEntry` for its subject in
 * a class its ordered pre-lock did not lock. The transaction aborts whole, so
 * nothing is erased; a retry's pre-lock covers the class that appeared, and
 * its delete removes the entry — so `strays` is the only record of it. Why no
 * writer should be able to cause it: `docs/lock-order.md`, "The `Student` row
 * is the erasure's gate".
 */
export class ErasureLockSetError extends Error {
  constructor(
    readonly studentId: string,
    readonly strays: readonly ErasureLockSetStray[],
  ) {
    super(
      `student ${studentId} holds ${strays.length} waitlist entries outside the erasure's lock set, in classes ${strays.map((s) => s.classId).join(', ')}`,
    );
    this.name = 'ErasureLockSetError';
  }
}

/**
 * Deletes a student account: personal data wiped, financial history kept.
 * - profile fields anonymized, email replaced with an unroutable unique one
 * - privacy rows, roster links, waitlist entries, notifications, sessions,
 *   magic-link tokens: deleted
 * - their id removed from the `Announcement.audienceStudentIds` rows that
 *   exist when this runs (a send in flight can still write it back;
 *   `docs/lock-order.md`, "`Announcement` rows: the audience scrub (#48)")
 * - `Invitation` rows naming this address anonymized in place, keeping the
 *   teacher's filing state without the identity behind it
 * - `TeacherBlock` rows left standing on purpose — they are what carries the
 *   subject's refusal past that anonymization (#171, `docs/data-model.md`)
 * - upcoming registrations cancelled (teachers see the spot free up);
 *   charged/past registrations and payments remain, attributed to
 *   "Deleted Student"
 */
export async function deleteStudentAccount(
  db: PrismaClient,
  studentId: string,
): Promise<ErasureOutcome> {
  const student = await db.student.findUniqueOrThrow({
    where: { id: studentId },
    select: { email: true, firstName: true, accountId: true },
  });

  const freedClassIds = await unlessAlreadyErased(db.$transaction(async (tx) => {
    // FIRST statement, unconditionally — not left to a lock helper further down.
    //
    // The bound used to arrive only as a side effect of the old `lockClassRow`
    // loop, which ran only when the list it iterated came back non-empty. That
    // list was `waiting`-only when this paragraph was first written (#174 Task
    // 5, `sortedWaitingClassIds`) and every status by the time the loop was
    // removed (#216/#182, `sortedEntryClassIds`) — NOT the `waitingClassIds`
    // reorder list below, which is a live identifier this paragraph drifted
    // onto during a partial edit and never described. Under either version a
    // student the loop's own read returned nothing for — waiting in zero
    // classes then, holding no entry at all later, the common case either way
    // — got an UNBOUNDED wait on every statement in this transaction,
    // including a `registration.updateMany` that can contend with the
    // 60-second transitions sweep, and the erasure hung with no feedback until
    // Prisma's own transaction timeout eventually refused to start the NEXT
    // statement. That timeout cannot roll back a statement already blocked
    // inside Postgres, only decline to begin another one, which is what made
    // this transaction's budget — the flat `{ timeout: 20_000 }` below, a
    // `Math.min` of a pre-transaction count until #240 — a wish rather than a
    // guarantee for exactly those erasures. Round 2 review measured both
    // halves of that asymmetry directly (see the `timeout` option's own
    // comment); it was recorded there as intended, which it was not — nothing
    // in the GDPR-clock rationale for bounding this transaction depends on the
    // subject being on a waitlist.
    //
    // Idempotent with the ordered pre-lock's own `SET LOCAL`: a later one
    // overwrites the earlier rather than stacking (`db-locks.ts`, and
    // `db-locks.test.ts` checks it).
    await setLockTimeout(tx);

    // The `Student` row, right after `setLockTimeout` and before any other
    // lock — any `Class` row included (#183). The pre-lock below starts after
    // this lock is granted, so its snapshot holds every entry committed before
    // then. Which writers take the other half of this gate, and so cannot add
    // an entry after it, and why this mode: `docs/lock-order.md`, "The
    // `Student` row is the erasure's gate".
    await lockStudentForErasure(tx, studentId);

    // EVERY entry, not just the `waiting` ones, because the delete below takes
    // every entry the student holds, of every status — but only in the classes
    // this statement returns, and the check after the closing update refuses
    // to commit if any entry lies outside them. So the lock set has to cover
    // every entry the student holds, and this statement is what defines the
    // lock set.
    //
    // A `waiting`-only read would miss entries the delete still takes:
    // `closeQueueOnStart` (#216) flips a never-promoted student's `waiting`
    // row to `expired` when the class starts, and that class must stay in the
    // lock set.
    //
    // Not narrowed to "statuses another writer can still touch" either:
    // `addToWaitlist` revives an existing entry of ANY status on a rejoin
    // (`waitlist.ts`, the `existingEntry` branch — it updates back to
    // `waiting` rather than creating), so there is no terminal status here
    // whose row is provably nobody else's to write. A lock set that covers
    // every entry, whatever its status, does not depend on such a claim
    // staying true.
    //
    // Taken before this transaction's first write. The comment above that
    // first write, further down, says why the order matters and not just the
    // fact of locking.
    //
    // ONE statement, not a `lockClassRow` loop, and the difference is not
    // stylistic. `lockClassRow` is two round trips (`setLockTimeout`, then the
    // `FOR UPDATE`), so a loop cost 2N of them and the transaction budget had to
    // grow with N to pay for it. Measured on an idle local Postgres, the loop
    // took 6.0s where this statement takes 13ms for the same class set. On the
    // single 2GB VPS this deployment targets (`CLAUDE.md`) the loop's ceiling
    // was reachable, and reaching it was terminal rather than transient — see
    // this transaction's `timeout` option below.
    //
    // Through the shared helper (#237), which owns all of that: ascending by
    // `c.id` so two concurrent erasures take any shared classes in one order,
    // `FOR UPDATE OF c` so only the `Class` rows are locked, the dedupe
    // Postgres forces by refusing `DISTINCT` alongside `FOR UPDATE`, and — the
    // part a loop cannot have — the lock taken BY the statement that chooses
    // the rows, so there is no window between choosing them and holding them.
    // That holds for the entries this statement sees. An entry created after
    // it would be outside its set, and keeping one from appearing is the
    // `Student` lock's job, above.
    // `@@unique([classId, studentId])` means one entry per class per student,
    // so this join could not duplicate a class anyway; the helper's dedupe is
    // for its other callers.
    //
    // EVERY status, matching the delete below, which is unscoped by status. A
    // closed entry's class is contended too: the walk-in resolver in
    // `POST /api/registrations` writes `expired` entries under this same class
    // row lock.
    //
    // VERDICT (#327): no `entries: true`. This transaction writes no
    // `CalendarEntry` column. Its `upcoming` read and its registration cancel
    // both filter on `calendarEntry: { cancelledAt: null }`, which is a
    // predicate on a relation, not a decision this lock has to serialise.
    const lockedClassIds = await lockClassRowsOrdered(tx, {
      join: CLASS_TO_WAITLIST_JOIN,
      where: Prisma.sql`w."studentId" = ${studentId}`,
    });

    // Record which open classes free a spot — the waitlist hook runs on
    // them after the erasure commits. A read, so it takes no lock of its own;
    // what matters is where it sits. Read under the class locks, so a
    // promotion of this student that committed while the pre-lock waited is
    // in it (#367's lock-then-read shape). That holds for the classes in the
    // lock set; a registration in any other class is read without its
    // class's lock.
    // `calendarEntry: { cancelledAt: null }` beside the statuses (#327): a
    // cancelled class keeps its `draft`/`open` status now, and this list feeds
    // `handleSpotFreed` — which has nothing to free on a class that is off.
    const upcoming = await tx.registration.findMany({
      where: {
        studentId,
        status: 'registered',
        class: { status: { in: ['draft', 'open'] }, calendarEntry: { cancelledAt: null } },
      },
      select: { classId: true, class: { select: { status: true } } },
    });

    // Read AFTER the lock rather than before it, and only over
    // `lockedClassIds`, so every class it names is one this transaction holds:
    // it cannot see a queue another writer is mid-change, and the reorder loop
    // below renumbers only held classes. The reorder stays `waiting`-only:
    // closed rows keep stale positions by design
    // (`WaitlistEntry_waiting_position_key` is partial on
    // `status = 'waiting'`), so a class where this student held only a closed
    // entry must still be LOCKED but has nothing to renumber.
    const waitingClassIds = (
      await tx.waitlistEntry.findMany({
        where: { studentId, status: 'waiting', classId: { in: lockedClassIds } },
        select: { classId: true },
      })
    ).map((w) => w.classId);

    // The classes are locked above, before this transaction's first write
    // below, and the placement matters, not just the fact of locking:
    // `promoteNext` drops a stale head and `withdrawWaitingEntriesForTeacher`
    // clears every entry, and both take the Class row's lock BEFORE writing
    // `WaitlistEntry`. Locking after this transaction's own writes would let
    // it hold a `WaitlistEntry` row lock — from, e.g., the
    // `waitlistEntry.deleteMany` below — while *requesting* the Class lock, at
    // the same moment one of those functions held the Class lock while
    // *requesting* that same `WaitlistEntry` row: transaction A holds row
    // lock 1 and waits on lock 2; transaction B holds lock 2 and waits on
    // lock 1. Postgres detects that cycle and kills one side with error
    // `40P01 deadlock detected` — reproduced in #174's review, and the victim
    // can be this erasure or a student's booking, Postgres's choice, not this
    // code's. Locking every affected class above, before any write, makes
    // this transaction's acquisition order match theirs (Class row, then its
    // children) — the same convention `withdrawWaitingEntriesForTeacher`'s
    // docblock (`waitlist.ts`) documents as "a correctness requirement rather
    // than a style note," now for the same reason there as here.
    //
    // Not covered by the escape argument in `waitlist.ts`'s
    // `withdrawWaitingEntriesForTeacher` docblock: that argument turns on
    // only ever moving an entry OUT of `waiting`, and this renumbers rows
    // belonging to OTHER students, racing every other writer of
    // `WaitlistEntry.position` on the same class. Each of those takes that
    // class's row lock first — `docs/lock-order.md`, "Known conformance".
    //
    // Ascending by id is this project's intended order for taking more than
    // one `Class` row, and every site that does goes through the shared
    // helper `lockClassRowsOrdered` (`db-locks.ts`). Which sites those are,
    // and how to re-derive the set, is `docs/lock-order.md`'s
    // "Ordering WITHIN `Class`" — it owns that census; a second copy here
    // would go stale against it silently.
    //
    // `archiveOrUnarchiveTemplate`'s pre-lock is not total — a row its
    // `deleteMany` matches can escape it. When that escape can pair with
    // THIS function into an AB-BA cycle is `docs/lock-order.md`'s
    // ("One escape survives").
    //
    // The order lives in ONE place — the helper's `ORDER BY c.id` — so two
    // callers that share the helper cannot take a pair in opposite
    // sequences, whatever their reads return. That it stays true is
    // pinned by `db-locks-lock-order.test.ts` (the helper's own order) and by
    // the deadlock test `gdpr-lock-order.test.ts` runs, which races the two
    // erasures' pre-locks directly ("does not deadlock when a
    // teacher erasure and a student erasure overlap on two classes") and fails
    // with `40P01` if the clause is removed.
    // Cancel upcoming registrations so open classes free the spots.
    // The same predicate as the `upcoming` read above, `cancelledAt: null`
    // included, and it has to stay the same: this write is what that read
    // predicts. A cancelled class frees no spot, so its registrations are left
    // exactly as they were — which is what `status: { in: ['draft','open'] }`
    // did on its own before cancellation left the enum.
    await tx.registration.updateMany({
      where: {
        studentId,
        status: 'registered',
        class: { status: { in: ['draft', 'open'] }, calendarEntry: { cancelledAt: null } },
      },
      data: { status: 'cancelled', cancelledAt: new Date() },
    });

    // `StudentPrivacy` BEFORE `TeacherStudent` — this project's one order
    // for these two tables (#174 task 7; see `docs/lock-order.md`).
    // `unlinkTeacher` (services/invitations.ts) used to take them the other
    // way round, and racing it against this transaction deadlocked for
    // real — not a theoretical inversion, a reproduced `40P01 deadlock
    // detected` — because `unlinkTeacher`'s own `StudentPrivacy` write is
    // never an empty upsert (six real columns), so it always takes the row
    // lock. `unlinkTeacher` now takes them in this same order.
    await tx.studentPrivacy.deleteMany({ where: { studentId } });
    await tx.teacherStudent.deleteMany({ where: { studentId } });
    // Only in the classes the pre-lock holds, so this never waits on an entry
    // whose class it does not hold. An entry anywhere else fails the check
    // after the closing update below.
    await tx.waitlistEntry.deleteMany({ where: { studentId, classId: { in: lockedClassIds } } });

    // Invitations are keyed by address, not by `studentId` — a teacher can
    // hold a CRM contact for someone with no Student row at all — so this
    // matches on the address directly, with no normalisation needed: addresses
    // are stored lowercase (`docs/data-model.md`, "Email is lowercase
    // everywhere").
    //
    // Anonymised rather than deleted, and the reason is narrower than it
    // looks: what survives a scrub but not a delete is the teacher's own
    // filing state — `status` and `respondedAt` — not the refusal itself.
    // The write below frees `(teacherId, email)` exactly as a delete would,
    // and `inviteContact` looks that key up by the address the teacher types,
    // so this address stops answering `DECLINED` to a re-invite. The refusal
    // itself is not on this row — the `TeacherBlock` below holds it and this
    // function leaves it standing (#522); `docs/data-model.md`'s
    // Invitation-erasure paragraph has the chain.
    // `status` and `respondedAt` therefore
    // stay exactly as they are; the identity columns change, plus
    // `lastNotifiedEmail` wherever it still holds the subject's address —
    // independent of what the row's CURRENT `email` is, since `PUT
    // /api/invitations/[id]` can move `email` on without touching the
    // marker — a resent invitation's "last invited" marker otherwise keeps
    // the erased person's real address forever, on a row they can no longer
    // reach. Split into three statements rather than one: setting
    // `lastNotifiedEmail` on a row where `lastNotifiedAt` is still null
    // would violate `Invitation_last_notified_pair_check`, and the third
    // statement below matches on the marker itself rather than on the row's
    // current `email`, so it has to run independently of the first two.
    //
    // The replacement satisfies both constraints the branch added:
    // `Invitation_email_lowercase_check` (uuid + `@deleted.invalid` is
    // already lowercase — true of every `deleted-<uuid>@deleted.invalid`
    // write in this file, so it equally satisfies the matching CHECK on
    // `Account`, `Student` and `Teacher`) and
    // `Invitation_responded_at_status_check` (this write touches neither
    // side of it). It also stays unique per teacher, so a student invited by
    // several teachers anonymises to one value without colliding on
    // `@@unique([teacherId, email])`.
    //
    // Random, not derived from `studentId`: a token built from the subject's
    // own id would let a teacher who plants a guessed-address decoy
    // invitation read the anonymised `email` back via `GET /api/invitations`
    // and recover the specific `Student.id` behind it (#502). One token per
    // erasure call, reused across every `Invitation` write below. See
    // `docs/superpowers/specs/2026-09-08-invitation-erasure-tombstone-design.md`
    // ("Fix #1") for why that reuse is safe.
    //
    // Unscoped by `delivered`, and by `status` and `isArchived`, on purpose
    // (#520): the rename is observable to a teacher who guessed the address,
    // and every narrowing that would hide it leaves the erased person's real
    // address readable instead. `docs/data-model.md`'s Invitation-erasure
    // paragraph decides that trade-off; `gdpr.test.ts` pins it.
    const anonymizedEmail = erasedAddress(crypto.randomUUID());
    await tx.invitation.updateMany({
      where: { email: student.email, lastNotifiedAt: null },
      data: {
        email: anonymizedEmail,
        firstName: 'Deleted',
        lastName: 'Student',
      },
    });
    await tx.invitation.updateMany({
      where: { email: student.email, lastNotifiedAt: { not: null } },
      data: {
        email: anonymizedEmail,
        firstName: 'Deleted',
        lastName: 'Student',
        lastNotifiedEmail: anonymizedEmail,
      },
    });
    // The two statements above only catch rows whose CURRENT `email` is
    // the subject's — but `PUT /api/invitations/[id]` can move `email` on
    // without touching the marker, so a row invited under the subject's
    // address, then corrected to someone else's, still carries the
    // subject's real address in `lastNotifiedEmail` and is invisible to
    // either statement above. This third statement is independent of
    // those two and closes that gap: it matches on the MARKER, not on the
    // row's current identity. Safe against
    // `Invitation_last_notified_pair_check`: every row this matches
    // already has `lastNotifiedEmail` non-null, which the CHECK already
    // requires to be paired with a non-null `lastNotifiedAt`, and this
    // statement leaves `lastNotifiedAt` untouched. Deliberately not
    // touching `email`/`firstName`/`lastName` here — on these rows the
    // row's current address belongs to a different person the teacher may
    // still be corresponding with; only the stale marker is the subject's.
    await tx.invitation.updateMany({
      where: { lastNotifiedEmail: student.email },
      data: { lastNotifiedEmail: anonymizedEmail },
    });

    // `TeacherBlock` is deliberately not touched (#171): these rows are the
    // subject's refusals, and the scrub above frees the `Invitation` key a
    // refusal could otherwise have leaned on. Why they are kept rather than
    // scrubbed, hashed or expired: `docs/data-model.md` (TeacherBlock).
    await tx.notification.deleteMany({ where: { recipientType: 'student', recipientId: studentId } });
    // Sessions, passkeys and push subscriptions belong to the account. They
    // die with the erased profile unless a live teacher profile still uses
    // the account.
    if (student.accountId) {
      const teacherOnAccount = await tx.teacher.findFirst({
        where: { accountId: student.accountId, deletedAt: null },
        select: { id: true },
      });
      if (!teacherOnAccount) {
        // `docs/lock-order.md`, "The `Account` row orders multi-session
        // sign-out writes".
        const lock = await lockAccountForSignOut(tx, student.accountId);
        if (lock === null) throw new Error(`student ${studentId}'s account row is gone`);
        await signOutEverywhereTx(tx, lock);
        await deleteAccountPasskeys(tx, lock, null);
        await tx.removedPasskey.deleteMany({ where: { accountId: student.accountId } });
        await tx.passkeyRevokeToken.deleteMany({ where: { accountId: student.accountId } });
        // Last live profile erased: the account email is PII too.
        await tx.account.update({
          where: { id: student.accountId },
          data: { email: erasedAddress(student.accountId) },
        });
      }
    }
    await tx.magicLinkToken.deleteMany({ where: { email: student.email } });
    await tx.handoffAttemptBudget.deleteMany({ where: { email: student.email } });

    // The teacher's "X booked …" notifications carry the student's first
    // name — scrub them for the classes this student booked. Matching by
    // body prefix can catch a same-named classmate; anonymizing that copy
    // too is the safe direction to err in.
    const bookedClassIds = (
      await tx.registration.findMany({
        where: { studentId },
        select: { classId: true },
      })
    ).map((r) => r.classId);
    if (bookedClassIds.length > 0) {
      await tx.notification.updateMany({
        where: {
          recipientType: 'teacher',
          type: 'booking_confirmed',
          relatedClassId: { in: bookedClassIds },
          body: { startsWith: `${student.firstName} booked ` },
        },
        data: { body: 'A student (account since deleted) booked this class.' },
      });
      // The processor notices that open with the student's first name,
      // scrubbed the same way and for the same classes.
      await tx.notification.updateMany({
        where: {
          recipientType: 'teacher',
          type: 'payment_paid_twice',
          relatedClassId: { in: bookedClassIds },
          body: { startsWith: `${student.firstName} also paid ` },
        },
        data: { body: 'A student (account since deleted) paid twice. You can refund it from the payment.' },
      });
      await tx.notification.updateMany({
        where: {
          recipientType: 'teacher',
          type: 'payment_charged_back',
          relatedClassId: { in: bookedClassIds },
          body: { startsWith: `${student.firstName} disputed ` },
        },
        data: { body: 'A student (account since deleted) disputed a payment with their bank and it was taken back.' },
      });
    }

    // A teacher's `Announcement` rows record who each send notified, and this
    // student's id is one of those entries: removed here, `recipientCount`
    // left as the snapshot it is. After the class pre-lock like every write
    // here; which locks this takes and who else holds them:
    // `docs/lock-order.md`, "`Announcement` rows: the audience scrub (#48)".
    await tx.$executeRaw`
      UPDATE "Announcement"
      SET "audienceStudentIds" = array_remove("audienceStudentIds", ${studentId})
      WHERE "audienceStudentIds" @> ARRAY[${studentId}]::text[]`;

    // Every class here is held: `waitingClassIds` is read only over
    // `lockedClassIds`, which the ordered pre-lock above took before this
    // transaction's first write — see the comment above that write for why
    // placement, not just the fact of locking, matters here. The lock has
    // been held since before this transaction wrote anything at all.
    for (const classId of waitingClassIds) {
      await reorderWaitingEntries(tx, classId);
    }

    // `deletedAt: null` in the WHERE, and a throw on a count of 0: the scope
    // alone would let a second concurrent erasure of this student commit a
    // redundant second pass. What the throw does and does not prevent:
    // `AlreadyErasedError`'s docblock.
    //
    // Not an error condition, which is why the sentinel is typed rather than
    // generic: the caller wanted this profile erased and it is —
    // `unlessAlreadyErased` turns this into `{ erased: false, reason:
    // 'already-erased' }` for the caller.
    const erased = await tx.student.updateMany({
      where: { id: studentId, deletedAt: null },
      data: {
        firstName: 'Deleted',
        lastName: 'Student',
        // `studentId`-derived because a teacher reading it is already
        // scoped to that student (unlike `Invitation.email`, reachable via
        // a guessed address) — see the spec's Fix #1.
        email: erasedAddress(studentId),
        phone: null,
        birthday: null,
        address: null,
        incomeTier: DEFAULT_INCOME_TIER,
        emailNotifications: false,
        ...STUDENT_PUSH_ERASED,
        deletedAt: new Date(),
      },
    });
    if (erased.count === 0) throw new AlreadyErasedError('student');

    // Refuses to commit an erasure whose scoped `waitlistEntry.deleteMany`
    // above missed one of the subject's entries: the transaction fails whole
    // with `ErasureLockSetError` instead of leaving an entry behind for an
    // erased profile. Why nothing should reach it: `docs/lock-order.md`, "The
    // `Student` row is the erasure's gate".
    //
    // Here, after the closing update, and not beside the delete. That
    // `UPDATE` changes `email`, a plain unique index, so it takes `FOR UPDATE`
    // on the student's row, which waits for every in-flight insert of a row
    // referencing this student (each holds `FOR KEY SHARE` on it). An entry a
    // writer was still inserting when the delete ran has committed by now,
    // and this read sees it.
    const strays = await tx.waitlistEntry.findMany({
      where: { studentId },
      select: { classId: true, status: true, createdAt: true },
    });
    if (strays.length > 0) throw new ErasureLockSetError(studentId, strays);

    return upcoming.filter((r) => r.class.status === 'open').map((r) => r.classId);
  }, {
    // Flat, and that is a decision rather than a default. It used to be
    // `Math.min(5_000 + waitingCount * 2_000, 20_000)`, sized from a count read
    // before the transaction opened. The term is gone; the ceiling it rarely
    // reached is now the whole rule.
    //
    // WHY THE TERM COULD NOT BE MADE HONEST. It priced neither of the two
    // things that scale with the size of this erasure:
    //
    //   - It counted `waiting` entries, but the lock set is every class the
    //     student holds an entry in of ANY status — the pre-lock's join carries
    //     no status predicate, deliberately, see there. A student with 0
    //     `waiting` and 30 closed entries got 5_000ms against a statement
    //     asking for 30 row locks.
    //   - It did not count `reorderWaitingEntries` (`waitlist.ts`) at all: a
    //     `findMany` plus up to M individual `UPDATE`s per class, each
    //     separately bounded by the same 2s.
    //
    // A term that prices neither axis, and whose only possible effect is to
    // grant LESS than the ceiling already permits, is worse than the ceiling
    // alone. Computing it also cost a round trip before the transaction opened
    // and a documented stale-read window, because the count ran outside any
    // transaction and a waitlist join could land in the gap.
    //
    // AND THE ARGUMENT THAT KEPT IT `waiting`-ONLY WAS INVERTED, which is the
    // part worth reading before reviving it. Commit `7298311` reverted an
    // all-status count on the grounds that such a count is monotone for the
    // life of the account, so "past the `Math.min` ceiling the erasure would
    // fail, and the retry would re-read the same count and fail identically —
    // an account that can never be erased". That does not survive its own
    // arithmetic: `min(5_000 + N * 2_000, 20_000)` is monotone NON-DECREASING
    // in N and capped, so an all-status count could only ever grant MORE budget
    // than a `waiting`-only one for the same account, never less. It could not
    // have caused a failure the smaller count avoids. What actually made those
    // accounts un-erasable was the `lockClassRow` LOOP — two round trips per
    // class, measured at 6.0s against the single statement's 13ms for the same
    // class set. That commit removed the loop and reverted the count in one
    // change, and its subject line — "the erasure's lock loop grew with
    // account age until erasure was impossible" — credits the loop, so this is
    // not a claim that it missed the cause. The narrower and defensible one:
    // the comment it left on the count attributed the fix to the revert, and
    // the revert is the half that provably cannot have helped.
    //
    // 20_000ms. Generous enough that the realistic case always finishes — and
    // "realistic case" is measured on the axis that governs the cost, which is
    // the number of classes the student holds a `WaitlistEntry` in of ANY
    // status, because that set IS the pre-lock's lock set. (This sentence used
    // to read "no plausible legitimate student waiting in more than a handful
    // of classes at once", sizing the budget on the very axis the paragraphs
    // above spend twenty lines discrediting.) That set is ONE student's own
    // entries, so what sizes it is how many classes that student is queued in
    // at once — a handful — and not how many teachers share the deployment.
    //
    // #238 SHRINKS THAT AXIS; IT DOES NOT BOUND IT. The mismatch is between two
    // predicates: the pre-lock above joins `WaitlistEntry` with NO status
    // predicate, so its lock set is every class this student holds ANY entry
    // in, while `reapClosedWaitlistEntries` (`waitlist-retention.ts`) deletes
    // only entries with `registrationId IS NULL` and a status outside
    // `FULFILLED_WAITLIST_STATUSES`, on a terminal class more than
    // `WAITLIST_RETENTION_DAYS` old. NO BACKGROUND SWEEP EVER REAPS A FULFILLED
    // ENTRY. The one thing that deletes them is the `deleteMany` below, in this
    // very function — which is not a counter-example but the point: it runs
    // once per account, at that account's own request, so it cannot bound a set
    // that grows while the account is alive. (An earlier version of this clause
    // said fulfilled entries are reaped "by nothing, here or anywhere", which
    // was false in the file it was written in.) So a student who waitlists
    // weekly and gets promoted accumulates ~52 permanent entries a year, each
    // holding its class in this lock set for the life of the account. What #238
    // bounds is the UNFULFILLED share; the set still grows with account age,
    // just more slowly. Stated at this length because "bounded by the retention
    // window" is the natural shorthand and it is wrong.
    //
    // Which is why the number below is a ceiling on damage rather than a
    // forecast of need.
    //
    // NOT sized from statement cost, and the measurement is what says so:
    // this whole statement set, whatever plans its statements get, already ran
    // inside 5_000ms, which is Prisma's default transaction timeout and the
    // only budget this function had before #174 gave it an explicit one. So
    // the 20s buys nothing for statement time.
    // It is headroom for the pathological LOCK-WAIT case below, where
    // `lock_timeout` is armed per acquisition and N contended rows can cost up
    // to N * 2s inside one budget.
    //
    // Bounded enough that a pathological N cannot hold one of this app's
    // Postgres connections for more than 20s, against the 105s an uncapped
    // 50-class case would have taken (50 * 2s of lock waits on top of the 5s
    // base). One cost of that number, recorded as a cost rather than argued
    // away: one erasure can occupy one pooled connection for the whole
    // budget, and a concurrent request that cannot get a connection gives up
    // at the pool's bound while the erasure is still running: the pool can
    // give up before the transaction does. Survivable rather than fine —
    // `api-errors.ts` classifies that wait as the transient `pool_exhausted`
    // and answers it with retry advice.
    // The pool's size and its bound: `docs/technical-architecture.md`, "Where
    // Prisma comes from".
    //
    // WHAT THIS DOES NOT BOUND, and the distinction is why the number above is
    // not a guarantee. Prisma's interactive-transaction timeout refuses to
    // START a statement past the budget; it cannot cancel one already blocked
    // inside Postgres. Two consequences, both measured rather than read off the
    // docs:
    //
    //   - `lock_timeout` is armed PER LOCK ACQUISITION, not per statement, so
    //     the ordered pre-lock over N contended rows can spend up to N * 2s
    //     while no single wait exceeds the bound. Measured 2026-08-16: two
    //     `Class` rows held by sessions releasing at 1.5s and 3.0s, one waiter
    //     at `lock_timeout='2s'` taking both in ONE statement, SUCCEEDED after
    //     2.67s. What #237's helper collapses to O(1) is round trips, not
    //     waiting.
    //   - `SET LOCAL lock_timeout` governs every statement left in this
    //     transaction, not just the `FOR UPDATE`s. Measured with a lock on the
    //     erased student's own `Registration` row, unrelated to any waitlist:
    //     `registration.updateMany` failed at ~2086ms with `55P03 canceling
    //     statement due to lock timeout`. That bound arrives from
    //     `setLockTimeout` at the top of this transaction, unconditionally —
    //     before it did, a student waiting in zero classes got an UNBOUNDED
    //     wait, which is what made this ceiling a wish rather than a rule.
    //
    // So the honest claim: every WAIT here is bounded at 2s, this budget bounds
    // how long Prisma will keep STARTING statements, and neither bounds the
    // transaction's total time in the pathological case. When the budget does
    // bind, the erasure aborts with P2028 — safe and retryable, because this
    // function is one transaction end to end (its only work outside it is the
    // post-commit `handleSpotFreed` loop, which swallows its own errors), so a
    // throw means nothing landed, except a connection lost mid-`COMMIT`.
    timeout: 20_000,
  }));
  if (freedClassIds === null) return { erased: false, reason: 'already-erased' };

  // The seats are freed and the erasure is committed — a promotion failure
  // must not undo either, so errors are logged and swallowed.
  //
  // Split by transience for the reason `promoteAfterCancel`
  // (`api/registrations/[id]/route.ts`) carries in full: #212 put the
  // broadcast branch behind `lockClassRow` and #104 put the auto-promote
  // branch there too, so `55P03` is reachable here on EITHER branch — and the
  // auto-promote one is much the larger surface, since `getWaitlistWindow`
  // returns it for everything up to (class start − `CLAIM_WINDOW_MINUTES`)
  // against `CLAIM_WINDOW_MINUTES` of `first_come_first_claimed`.
  // `api-errors.ts` reserves `error` for things that should page someone. This loop is the likelier of the two call sites
  // to hit it — an erasure holds every class row it locks until its own
  // transaction commits, so a concurrent cancel on a shared class is exactly
  // the contention that times out.
  //
  // `branch` in the payload below is that same window, read off
  // `SpotFreedError.window` — `promoteAfterCancel` carries the full case for
  // logging it, including why `'unknown'` is the honest answer for a failure
  // before the window resolves.
  for (const classId of freedClassIds) {
    try {
      await handleSpotFreed(db, classId);
    } catch (err) {
      try {
        // `-1` and its blind spot: same shape and same caveat as
        // `promoteAfterCancel`'s, which carries the reasoning in full.
        const waiting = await db.waitlistEntry
          .count({ where: { classId, status: 'waiting' } })
          .catch(() => -1);
        const failure = transientDbFailure(err);
        const transient = failure !== null;
        const window = err instanceof SpotFreedError ? err.window : null;
        log[failure?.level ?? 'error'](
          { err, classId, waiting, transient, transientKind: failure?.kind ?? null, branch: window ?? 'unknown' },
          transient
            ? `gdpr: spot-freed hook hit a transient database failure after erasure — ${spotFreedLoss(window)}`
            : `gdpr: spot-freed hook failed after erasure — ${spotFreedLoss(window)}`,
        );
      } catch (loggingErr) {
        // The erasure has ALREADY COMMITTED — `handleSpotFreed`'s own
        // failure above is a real (if now-unlogged) miss, but an UNCAUGHT
        // throw from the code handling it would reject `deleteStudentAccount`
        // for an erasure that fully succeeded. The diagnostic read already
        // guards itself with `.catch()`; this is the backstop for what that
        // doesn't — `log.warn`/`log.error` itself, or a future addition to
        // this block. Same shape as `deleteTeacherAccount`'s post-commit
        // loop, and for the same reason (issue #242).
        log.error(
          { err: loggingErr, classId },
          'gdpr: spot-freed hook diagnostic failed unexpectedly',
        );
      }
    }
  }
  return { erased: true };
}

/**
 * Whether a teacher erasure cancels a class in this status. The ONE
 * classification `CANCELLABLE_STATUSES` below is derived from.
 */
const CLASS_STATUS_CANCELLABILITY = {
  draft: true,
  open: true,
  in_progress: true,
  completed: false,
} as const satisfies Record<ClassStatus, boolean>;

/**
 * The statuses a teacher erasure cancels, DERIVED from
 * `CLASS_STATUS_CANCELLABILITY` above rather than restated beside it.
 *
 * Every reader has to agree on it, so each derives from this array rather
 * than restating the statuses: Prisma filters spread it, raw SQL goes through
 * `CANCELLABLE_STATUSES_SQL` below.
 * What restating costs was measured rather than argued —
 * `SCHEDULED_STATUSES_SQL`'s own docblock (`class-template-lifecycle.ts`)
 * records dropping a status from one of two hand-written lists as having
 * "left every test covering this function green, silently re-opening the
 * deadlock the pre-lock exists to close".
 *
 * `satisfies Record<ClassStatus, boolean>` is the tether: a fifth
 * `ClassStatus` is a compile error on `CLASS_STATUS_CANCELLABILITY` until
 * someone says whether an erasure cancels it, and because this array is
 * derived from that classification, the answer reaches this list without a
 * second edit. The previous shape — a hand-written array annotated `readonly
 * ClassStatus[]` — erased the literals, so a fifth member changed nothing
 * here and left those classes uncancelled on an Article 17 path with every
 * test green.
 *
 * Derived via `statusesWhere` (`db-locks.ts`), which is where the
 * `Object.freeze` is justified. Prisma's `in` wants a mutable array, so call
 * sites spread.
 */
const CANCELLABLE_STATUSES: readonly ClassStatus[] = statusesWhere(CLASS_STATUS_CANCELLABILITY);

/**
 * `CANCELLABLE_STATUSES` as SQL text, for the raw-SQL predicates — the readers
 * of that list that cannot go through a Prisma `{ in: [...] }` filter,
 * because `FOR UPDATE OF c` and `ORDER BY` have no query-builder equivalent.
 * Why the rendering is `Prisma.raw` and why that is safe: `statusInList` (`db-locks.ts`).
 */
const CANCELLABLE_STATUSES_SQL = statusInList(CANCELLABLE_STATUSES);

/**
 * Deletes a teacher account: upcoming classes are cancelled with student
 * notifications, personal/business data wiped; completed classes and
 * payments remain so students keep their payment records.
 *
 * The constants above sit between this and `deleteStudentAccount` rather
 * than beside their first use for a lint reason recorded in #237 task 7 —
 * declaring them next to the student erasure tripped `no-unused-vars` until
 * the pre-lock below consumed them. They belong ABOVE this docblock, not
 * between it and the function: a docblock binds to whatever declaration
 * follows it, so parking them in that gap silently reassigned this summary to
 * `CANCELLABLE_STATUSES` and left this function undocumented on hover.
 */
export async function deleteTeacherAccount(
  db: PrismaClient,
  teacherId: string,
  deps: MollieDeps | null = mollieDeps(),
): Promise<ErasureOutcome> {
  const teacher = await db.teacher.findUniqueOrThrow({
    where: { id: teacherId },
    select: { email: true, accountId: true, defaultTimezone: true },
  });

  // A class already underway has happened — complete it (pricing, payment
  // records, notifications) instead of pretending it was cancelled
  // mid-session. The billing is the students' payment history too.
  // `cancelledAt: null` beside the status (#327): a cancelled class keeps its
  // `in_progress` status now, and `completeClass` bills — so without it this
  // erasure would run the pricing engine over a class the teacher had already
  // called off. (`completeClass` refuses one anyway; this is what keeps the
  // erasure from asking.)
  const inProgress = await db.class.findMany({
    where: { calendarEntry: { teacherId, cancelledAt: null }, status: 'in_progress' },
    select: { id: true },
  });
  for (const cls of inProgress) {
    // `completeClass` now opens with `lockClassRow`'s 2s `lock_timeout`
    // (#174), narrower than the ~5s default Prisma gives the transaction
    // that lock sits in, so this call can now fail faster than it used to.
    // The kind of failure is unchanged — it could always throw, and that is
    // deliberately left uncaught here, not wrapped in a try — but bounded
    // beats unbounded, and the next reader should not have to re-derive why
    // the window moved.
    // `finishedEarly`: erasure closes in-flight classes regardless of the
    // clock — the subject's right does not wait for the class to end.
    const result = await completeClass(db, cls.id, { finishedEarly: true });
    if (!result.ok) {
      // Fall through: the cancel sweep below still picks the class up.
      //
      // `log`, not `console.error` — it is imported and used elsewhere in
      // this file, and a bare `console.error` writes a line with no level, no
      // request context and no structured fields, so it is invisible to every
      // filtered view an operator actually reads.
      //
      // `warn`, not `error`, and with the status this class was actually
      // found in. The commonest way to land here is `completeClass` refusing
      // `completed → completed` — which is precisely what the LOSER of two
      // concurrent erasures of the same teacher hits, and that loser's own
      // erasure reports already-erased rather than a failure. Paging someone
      // for the expected outcome of a race this design chooses to lose
      // gracefully trains them to ignore the line. `observedStatus` is what
      // separates that benign case from a genuine refusal, and it is the
      // same field `deleteTeacherAccount`'s own class CAS reports below.
      // `.catch` because this read exists only to enrich a log line, and a
      // diagnostic must never be able to fail the operation it describes:
      // unguarded, a pool timeout here would throw out of a GDPR erasure that
      // was on track to succeed, and the route would tell the user their
      // teaching data may have survived. `'unknown'` is kept distinct from
      // `'row-deleted'` — conflating "we could not look" with "it was gone"
      // is how a read failure gets filed as a finding.
      const observed = await db.class
        .findUnique({ where: { id: cls.id }, select: { status: true } })
        .catch(() => 'unread' as const);
      const observedStatus =
        observed === 'unread' ? 'unknown' : (observed?.status ?? 'row-deleted');

      // `warn` for the one refusal that is routine — the loser of two
      // concurrent erasures, whose class is already `completed`. Everything
      // else here is `error` and means it: a class that vanished, or one that
      // went `cancelled` and so will never be completed, never priced, and
      // never billed — the students' payment history quietly short by a
      // class. That is not a level nobody watches.
      const benignDuplicate = observedStatus === 'completed';
      log[benignDuplicate ? 'warn' : 'error'](
        { teacherId, classId: cls.id, reason: result.error, observedStatus },
        'teacher erasure: could not complete an in-progress class first',
      );
    }
  }

  // #911. The video links on the teacher's completed and cancelled classes,
  // cleared BEFORE the erasure and allowed to throw: a transient failure
  // (55P03) reaches the route as a retryable 503 while the session still
  // lives. Not inside the transaction below, whose only `Class` lock is its live classes — a
  // second ordered lock there could take a lower id after a higher one
  // (`docs/lock-order.md`, "Ordering WITHIN `Class`"). The live classes'
  // links are cleared inside it, under its own pre-lock.
  await clearTeacherClassLinks(db, teacherId, 'terminal');

  const committed = await unlessAlreadyErased(db.$transaction(
    async (tx) => {
      // Collected, not logged, inside this transaction — see the loop below
      // this call for why the diagnostic that explains each id cannot run
      // here. RETURNED rather than pushed into a variable this closure
      // captures: the value then exists only if the transaction committed,
      // so "logged a skip for an erasure that rolled back" is not a state
      // this function can reach. Same shape as `deleteStudentAccount`'s
      // `freedClassIds` above.
      const skipped: string[] = [];

      // The `Teacher` row, this transaction's first lock (#758), ahead of the
      // template and `Class` locks below. The reason for the mode and the
      // order is `docs/lock-order.md`, "The `Teacher` row is the first lock
      // (#758)".
      //
      // Its answer is not consulted: an erased or absent teacher is refused
      // by the `teacher.updateMany` count check at the end of this
      // transaction.
      await lockTeacherForNoKeyUpdate(tx, teacherId);

      // Template child rows locked next, ordered by id (#229), after the
      // `Teacher` lock and ahead of every `Class` lock. `ClassTemplate` before
      // `Class` is the canonical direction; which sites take that order is
      // `docs/lock-order.md`'s "Resolved: `{Class, ClassTemplate}` order
      // standardised (#229)".
      //
      // Mirrors `lockClassRowsOrdered`'s discipline (`db-locks.ts`): two
      // transactions locking an overlapping set of `ClassTemplate` rows in
      // different orders is an AB-BA cycle exactly like the `Class` case
      // that helper exists for. This is the fix for a gap Task 3 left
      // `known-open` here: before issue 298 this bulk write targeted
      // `ClassTemplate` directly, and a bare `updateMany` locks the rows it
      // matches, so it already serialised against
      // `claimRuleForGeneration`'s `FOR UPDATE OF tpl`
      // (`entry-generation.ts`, called through the per-family wrapper
      // `claimTemplateForGeneration` in `class-generator.ts`) for free.
      // `isActive`/`isArchived` moved to
      // `ScheduleRule`, so that free lock stopped covering the child.
      //
      // Not a theoretical gap — measured. `ACTIVE_TEMPLATE_WHERE`
      // (`lib/template-selection.ts`), which the sweep's own `findMany`
      // selects candidates with, carries no `teacher.deletedAt` filter at
      // all: it tests only `scheduleRule.isActive`/`isArchived`. So an
      // hourly sweep already mid-loop for this teacher when this transaction
      // opens is not merely possible in theory, it is a candidate set the
      // sweep's own selection query cannot distinguish from any other live
      // teacher's. Restoring the child lock is what makes the sweep's claim
      // wait here the same way it waits on `archiveOrUnarchiveTemplate`.
      //
      // `setLockTimeout` called explicitly here — `lockTeacherForNoKeyUpdate`
      // above and `lockClassRowsOrdered` below call it internally too, but
      // `SET LOCAL` is transaction-scoped, so a repeat is a harmless no-op.
      await setLockTimeout(tx);
      await tx.$queryRaw`
        SELECT ct."id" FROM "ClassTemplate" ct
          JOIN "ScheduleRule" sr ON sr."id" = ct."scheduleRuleId"
        WHERE sr."teacherId" = ${teacherId}
        ORDER BY ct."id"
        FOR UPDATE OF ct`;
      await tx.$queryRaw`
        SELECT sct."id" FROM "StudioClassTemplate" sct
          JOIN "ScheduleRule" sr ON sr."id" = sct."scheduleRuleId"
        WHERE sr."teacherId" = ${teacherId}
        ORDER BY sct."id"
        FOR UPDATE OF sct`;

      // Class + its CalendarEntry, locked ascending, in one ordered
      // pre-lock, BEFORE any read of this teacher's classes WITHIN THIS
      // TRANSACTION. (The completion sweep above this `$transaction` reads
      // them too — `db.class.findMany` over `in_progress` — but it runs
      // before this transaction opens, so it is ordered against nothing
      // here.) Pinned by the regression test "cancels a class that becomes
      // cancellable immediately before the class lock runs" (#367).
      //
      // Lock set and read set are identical by construction now: the read
      // below asks for exactly `lockedIds`, not a separately re-evaluated
      // predicate. What still escapes: a class created or rescheduled into
      // a cancellable status AFTER this statement runs — inherent to any
      // read-then-transact system, not a gap this design leaves open by
      // choice.
      //
      // First among the `Class`/`CalendarEntry` locks, though not the
      // transaction's first lock acquisition overall — the `Teacher` lock
      // (#758) and the template locks (#229) above come before it. It is the
      // transaction's first read of any `Class`
      // data at all. Same wording `docs/lock-order.md` uses for this site,
      // and deliberately no ordinal: `lockClassRowsOrdered` issues a
      // statement per table when `entries` is set, so an absolute count is
      // a fact about a helper in another file.
      //
      // VERDICT (#327): this transaction WRITES entry-level state — the
      // cancel below is `CalendarEntry.cancelledAt`, and its CAS
      // re-evaluates that column — so the entry rows are locked here too,
      // keeping the lock set a superset of the write set. The sibling
      // pre-lock in `deleteStudentAccount` above does NOT take
      // them: it never reads or writes an entry column.
      const lockedIds = await lockClassRowsOrdered(tx, {
        join: CLASS_TO_ENTRY_JOIN,
        where: Prisma.sql`e."teacherId" = ${teacherId}
          AND e."cancelledAt" IS NULL
          AND c.status IN (${CANCELLABLE_STATUSES_SQL})`,
        entries: true,
      });

      // Read AFTER the lock, scoped to exactly the ids it holds — under the
      // rows this transaction now holds, mirroring `deleteStudentAccount`'s
      // own lock-then-read shape above in this file. `orderBy` is kept for
      // the notification loop's determinism only; `lockedIds` is already
      // ascending (`lockClassRowsOrdered`'s own contract), so this read is
      // not what orders the locks.
      const upcoming = await tx.class.findMany({
        where: { id: { in: lockedIds } },
        orderBy: { id: 'asc' },
        select: {
          id: true,
          calendarEntry: {
            select: { id: true, classType: true, date: true, startTime: true },
          },
        },
      });

      for (const cls of upcoming) {
        // Compare-and-swap, and still live enforcement rather than a
        // formality. `upcoming` is read scoped to `lockedIds`, so every row
        // reaching this loop was already held by the pre-lock above before
        // this transaction's own read ran (#367) — which closes the
        // completion race, not the cancellation one.
        //
        // COMPLETED concurrently: closed. `completeClass`
        // (`class-lifecycle.ts`) takes `lockClassRow` before it writes
        // `Class.status`, so it queues behind this hold rather than racing
        // it, and the pre-lock's `c.status IN (…)` is a predicate on the row
        // that statement actually locks.
        //
        // CANCELLED concurrently: NOT closed. That statement is `FOR UPDATE
        // OF c` — the `Class` row only — while its `e."cancelledAt" IS NULL`
        // conjunct reads the JOINED, unlocked `CalendarEntry`, and
        // `EvalPlanQual` re-fetches locked rows only. So a canceller that
        // takes `Class` first and then writes the entry (`POST
        // /api/classes/[id]/cancel`, the canonical order) can commit while
        // this statement is still WAITING on the class row, leaving the entry
        // half of the predicate evaluated against a pre-wait snapshot — the
        // same mechanism `docs/lock-order.md` records for `transitionClass`.
        //
        // Which is why `cancelledAt: null` below sits BESIDE the status check
        // rather than being redundant with it: since #327 a cancelled class
        // keeps its `draft`/`open`/`in_progress` status, so
        // `CANCELLABLE_STATUSES` no longer excludes one, and without this
        // conjunct the write below would try to re-set `cancelledAt` on an
        // already-terminal entry — measured: `entry_terminal_liveness_guard`
        // rejects that with `23514`, aborting the whole erasure rather than
        // merely re-notifying a student.
        //
        // Either cause fails loud IF THE ERASURE COMMITS — a warn and a
        // skip — rather than silently
        // cancelling a class this loop should not have: cancelling a
        // completed one would strip a class that already has Payment rows and
        // students who have been asked to pay.
        //
        // Skipping the CANCEL is the right handling: a completed class is one
        // erasure deliberately leaves standing (see this function's
        // docblock), so landing on one late is not an error, it is the same
        // outcome by a different route.
        //
        // Skipping SILENTLY was not. `count === 0` has four distinct causes —
        // the class completed concurrently, it was cancelled concurrently,
        // the row was deleted, or something nobody has thought of — and a
        // bare `continue` distinguished none of them, emitted nothing, and
        // returned `void`, so from outside this function the difference
        // between "erased 12 classes" and "erased 12 classes and skipped one
        // it could not explain" was invisible. Re-read to say WHICH cause
        // fired, following the precedent `updateClass` (`class-lifecycle.ts`)
        // sets for its own second check. `warn`, not `error`: the two
        // expected causes are races this CAS exists to lose gracefully.
        //
        // The write is the ENTRY's `cancelledAt` since #327, with the class
        // half of the predicate carried through the relation so the CAS still
        // asks the same question it always did: cancel this class only while
        // it is live and not yet completed.
        const cancelled = await tx.calendarEntry.updateMany({
          where: {
            id: cls.calendarEntry.id,
            cancelledAt: null,
            classes: { some: { status: { in: [...CANCELLABLE_STATUSES] } } },
          },
          // A cancelled entry carries no substitute
          // (`CalendarEntry_not_cancelled_and_substituted`).
          data: { cancelledAt: new Date(), substituteName: null },
        });

        if (cancelled.count === 0) {
          // The id is collected here and the cause is read after this
          // transaction commits; the loop below the transaction says why the
          // read cannot happen here.
          //
          // This `continue` skips the waitlist sweep too, deliberately —
          // "does not touch the waitlist" is exactly what the test "warns and
          // skips when a locked id turns out not to be cancellable" pins,
          // because a HALF-applied skip (CAS refused, waitlist
          // and notifications applied anyway) would tell a student their
          // class was cancelled after `completeClass` had already asked them
          // to pay for it.
          skipped.push(cls.id);
          continue;
        }

        // #112. Read before closing them: `updateMany` returns a count, not
        // rows, and these students are recipients. The update itself is
        // unchanged — this path has always closed the queue correctly and has
        // simply never told anyone it had.
        const waiting = await tx.waitlistEntry.findMany({
          where: { classId: cls.id, status: 'waiting' },
          select: { studentId: true },
        });
        await tx.waitlistEntry.updateMany({
          where: { classId: cls.id, status: 'waiting' },
          data: { status: 'removed' },
        });

        // Read HERE, under the row lock the pre-lock above already took —
        // `upcoming` never selected this data to begin with, so this is
        // the only place it is fetched, not a second read replacing a
        // stale eager-load. The same defect and the same fix as
        // `autoCancelClasses` (`class-transitions.ts`), for the same
        // reason its comment gives: a cancelled class nobody was told
        // about is worse than one that stays open one more sweep. Under
        // the lock, a registration writer either committed before this
        // transaction's own class-level read — and is in this read — or
        // is blocked behind the held row until this transaction ends
        // (#367).
        //
        // `status: 'registered'` only, deliberately narrower than the sibling
        // site's `registered`/`attended`/`no_show`: this predicate is
        // unchanged from the eager-load it replaces, and widening who an
        // erasure emails is a product decision, not a lock-discipline fix.
        const registrations = await tx.registration.findMany({
          where: { classId: cls.id, status: 'registered' },
          select: { studentId: true },
        });
        // Guard on the CONCATENATED list, not on `registrations`. A class
        // whose only audience is its queue has no registrations at all, and
        // that is precisely the case #112 exists to cover — keying this on
        // `registrations.length` drops the notification for exactly the
        // student it was added for, and every fixture with both audiences
        // passes anyway.
        const recipients = [...registrations, ...waiting];
        if (recipients.length > 0) {
          const notifications: CreateNotificationInput[] = recipients.map((r) => ({
            recipientType: 'student' as const,
            recipientId: r.studentId,
            type: 'class_cancelled' as const,
            title: 'Class cancelled',
            body: `${cls.calendarEntry.classType} class on ${formatDayHeader(cls.calendarEntry.date)} at ${timeToHHmm(cls.calendarEntry.startTime)} has been cancelled — the teacher closed their account.`,
            relatedClassId: cls.id,
          }));
          await createBulkNotifications(tx, notifications);
        }
      }

      // #911. The video link is a teacher-typed URL, often naming them. These
      // rows are the pre-lock's own, so the write takes no lock this
      // transaction does not already hold; the teacher's other classes are
      // cleared by `clearTeacherClassLinks`, before and after this
      // transaction.
      await tx.class.updateMany({
        where: { id: { in: lockedIds }, videoUrl: { not: null } },
        data: { videoUrl: null },
      });

      // Cancel future studio entries (#280). Studio classes have no student
      // registrations or waitlists to notify, so a single bulk write suffices.
      // Uses `gt: today` matching `archiveOrUnarchiveStudioTemplate`'s boundary
      // to preserve today's and past classes as income records.
      await tx.calendarEntry.updateMany({
        where: {
          teacherId,
          kind: 'studio',
          cancelledAt: null,
          date: { gt: startOfLocalDay(new Date(), teacher.defaultTimezone) },
        },
        data: { cancelledAt: new Date(), substituteName: null },
      });

      // `isActive`/`isArchived` live on `ScheduleRule` now (issue 298), kept
      // as two statements — one per `kind` — mirroring the pre-split shape
      // rather than collapsing to one `updateMany` over both families.
      await tx.scheduleRule.updateMany({
        where: { teacherId, kind: 'regular' },
        data: { isActive: false, isArchived: true },
      });
      await tx.scheduleRule.updateMany({
        where: { teacherId, kind: 'studio' },
        data: { isActive: false, isArchived: true },
      });
      // The templates' links go with the teacher (#911); these rows are held
      // by the `FOR UPDATE OF ct` pre-lock above.
      await tx.classTemplate.updateMany({
        where: { scheduleRule: { teacherId }, videoUrl: { not: null } },
        data: { videoUrl: null },
      });
      // `StudentPrivacy` BEFORE `TeacherStudent` — the same order
      // `deleteStudentAccount` above and `unlinkTeacher`
      // (services/invitations.ts) both take these two rows in (#174 task 7;
      // see `docs/lock-order.md`). `unlinkTeacher` used to disagree and
      // deadlocked for real against this table pair; not repeating that
      // inversion here is the whole point of writing the order down.
      await tx.studentPrivacy.deleteMany({ where: { teacherId } });
      await tx.teacherStudent.deleteMany({ where: { teacherId } });
      // The teacher's CRM contacts — every one an address and a name they
      // typed about somebody ELSE. Deleted rather than anonymized, unlike the
      // student-side scrub above: the only thing an `Invitation` row means is
      // "this teacher may/may not invite this address", and with the teacher
      // erased there is nobody left to invite anyone. A tombstone guarding a
      // door that no longer exists is just a retained address. Safe on the
      // read side too — `listPendingInvitations` and `acceptInvitation` both
      // filter `deletedAt: null`, so these rows were already invisible to
      // every invitee the moment `deletedAt` below is set.
      //
      // `TeacherBlock` is NOT swept with them, and the asymmetry is
      // deliberate: this is a soft delete (`deletedAt` below, row retained),
      // so the rows have to survive a hypothetical restore. A restored
      // teacher whose contacts are gone simply re-types them; a restored
      // teacher whose blocks are gone has been silently un-refused by every
      // student who refused them, by either route — `docs/data-model.md`
      // (TeacherBlock) has which acts write one. Erring toward the refusal is
      // the only direction that cannot hurt the person the block protects.
      // Student erasure keeps them too — see `deleteStudentAccount` above.
      await tx.invitation.deleteMany({ where: { teacherId } });
      await tx.notification.deleteMany({ where: { recipientType: 'teacher', recipientId: teacherId } });
      // Sessions, passkeys and push subscriptions belong to the account.
      // They die with the erased profile unless a live student profile
      // still uses the account.
      {
        const studentOnAccount = await tx.student.findFirst({
          where: { accountId: teacher.accountId, deletedAt: null },
          select: { id: true },
        });
        if (!studentOnAccount) {
          // The same lock as the student erasure's block above.
          const lock = await lockAccountForSignOut(tx, teacher.accountId);
          if (lock === null) throw new Error(`teacher ${teacherId}'s account row is gone`);
          await signOutEverywhereTx(tx, lock);
          await deleteAccountPasskeys(tx, lock, null);
          await tx.removedPasskey.deleteMany({ where: { accountId: teacher.accountId } });
          await tx.passkeyRevokeToken.deleteMany({ where: { accountId: teacher.accountId } });
          // Last live profile erased: the account email is PII too.
          await tx.account.update({
            where: { id: teacher.accountId },
            data: { email: erasedAddress(teacher.accountId) },
          });
        }
      }
      await tx.magicLinkToken.deleteMany({ where: { email: teacher.email } });
      await tx.handoffAttemptBudget.deleteMany({ where: { email: teacher.email } });

      // Scoped and aborting, for the same reason the student erasure above
      // is — see that write for the argument. It matters MORE here now:
      // the post-commit diagnostic loop below only runs once this
      // transaction has committed, so this abort is what keeps a losing
      // duplicate from logging a residual warn for a skip it never
      // actually made. Done anyway so the two halves answer a repeated
      // request the same way: the route reads each half's outcome
      // separately, and a teacher half that silently re-erased while the
      // student half reported already-erased would make that asymmetry look
      // arbitrary to the next reader.
      //
      // What this abort does NOT undo, stated so it is not mistaken for a
      // whole-function guard: the `completeClass` loop at the top of this
      // function runs BEFORE this transaction opens and commits per class.
      // A loser that reaches this throw has already been through that
      // loop — but which of the two concurrent calls for a given class
      // wrote anything depends on which reached it first, not on which
      // later loses this CAS. When the winner's call reaches a class
      // first, the loser's own call for it is the one `validateTransition`
      // refuses (`completed → completed`), and that call writes nothing.
      // When the loser's call reaches it first instead, the loser's own
      // call is what completes and bills the class, and it is the
      // winner's later call for that same class that gets refused. Either
      // way a refused call is logged by the loop above, not silently
      // dropped. It levels on `observedStatus`: `warn` when the class is
      // already `completed`, which is exactly the benign case and pages
      // nobody, and `error` for every other reason, which are real. So a
      // routine concurrent duplicate is visible without being alarming,
      // and a class that silently went unbilled still reaches whoever
      // watches `error`.
      // And `completeClass`'s 2s `lock_timeout` is
      // deliberately uncaught there, so a loser that waits too long throws
      // something that is NOT this sentinel and takes `erasureFailure`
      // instead. Either way the guarding is done by that loop, not by this.
      const erased = await tx.teacher.updateMany({
        where: { id: teacherId, deletedAt: null },
        data: {
          firstName: 'Deleted',
          lastName: 'Teacher',
          email: erasedAddress(teacherId),
          bio: '',
          pageSlug: `deleted-${teacherId}`,
          scheduleShareKey: null,
          customDomain: null,
          paymentLink: null,
          ...TEACHER_PUSH_ERASED,
          deletedAt: new Date(),
        },
      });
      if (erased.count === 0) throw new AlreadyErasedError('teacher');

      // After the `Teacher` lock at the top of this transaction, never
      // before it: that lock is what waits out an upload holding the teacher
      // row (`lockLiveTeacher`, `FOR SHARE`), and this DELETE's own snapshot
      // then sees the row that upload wrote.
      // `docs/lock-order.md`, "The `Teacher` row is the photo upload's gate (#46)".
      await tx.teacherPhoto.deleteMany({ where: { teacherId } });
      // Also after the `Teacher` lock: the erased teacher keeps no bank account.
      await tx.teacherBankAccount.deleteMany({ where: { teacherId } });
      // Tokens first: they reference the events.
      await tx.payoutPauseToken.deleteMany({ where: { teacherId } });
      await tx.payoutChangeEvent.deleteMany({ where: { teacherId } });

      // The Mollie connection goes last, after the `TeacherStudent` delete
      // above, and its place is held by a test. Deleting it nulls
      // `connectionId` on the teacher's attempts; placed before the
      // `TeacherStudent` delete, it would hold those attempts and then wait
      // on a link. Why that wait could close a cycle: `docs/lock-order.md`,
      // "The `ProcessorConnection` row is a leaf lock (#896)".
      //
      // Read and removed in one statement, so the sealed refresh token
      // returned is the one deleted. Nothing is sent to Mollie in this
      // transaction; the grant is revoked after commit.
      const connection = await tx.processorConnection.findUnique({ where: { teacherId }, select: { id: true } });
      const droppedGrant =
        connection === null
          ? null
          : await tx.processorConnection.delete({
              where: { id: connection.id },
              select: { id: true, refreshToken: true, revokedAt: true },
            });
      await tx.oAuthState.deleteMany({ where: { teacherId } });

      return { skipped, droppedGrant };
    },
    // `isActive`/`isArchived` live on `ScheduleRule` now (issue 298); the
    // ordered `FOR UPDATE OF ct`/`FOR UPDATE OF sct` pre-locks above the two
    // `updateMany`s take the same child row `claimTemplateForGeneration` /
    // `claimStudioTemplateForGeneration` (class-generator.ts,
    // studio-class-generator.ts) hold `FOR UPDATE` on for the duration of
    // their own per-template transactions (#95), so this erasure serialises
    // against a sweep or a resume in progress the same way the archive's own
    // child lock does now — one statement for both families, inside
    // `archiveOrUnarchiveRule` (`rule-lifecycle.ts`).
    //
    // This site needs the matching 10s budget more than those four
    // do, not just for symmetry: by the time this transaction opens,
    // `deleteTeacherAccount` has already run `completeClass` for every
    // in-progress class above — pricing, payments, and notifications
    // committed outside this transaction, not inside it. A P2028 here rolls
    // back the erasure but not that billing, leaving the two halves of one
    // account-deletion request permanently out of sync, and it surfaces as an
    // opaque 500 on `DELETE /api/account` rather than a merely-failed archive
    // click the teacher can just retry. This transaction is also already the
    // longest of the five sites: it loops over every upcoming class doing an
    // update plus bulk notifications before it ever reaches the template
    // rows, so it has less headroom against Prisma's 5s default than the
    // archive/pause sites did even before a lock wait enters the picture.
    { timeout: 10_000 },
  ));
  // #911. The backstop for the pre-clear above the transaction: a class that
  // became terminal, or was created, between the two. Logged, not thrown,
  // because the erasure has committed and the session that could retry is
  // gone.
  try {
    await clearTeacherClassLinks(db, teacherId, 'all');
  } catch (err) {
    log.error({ err, teacherId }, 'teacher erasure: the class video links were not cleared');
  }
  // #986. After commit only, unlike the links: a name on a completed class
  // decides how its earnings split, so clearing it ahead of an erasure that
  // then failed would change a live teacher's figures. Each family in its own
  // try, so one failing leaves the other cleared. Logged, not thrown, for the
  // same reason as the links; both passes run before the already-erased
  // return below, so re-running the erasure finishes what a failure left.
  try {
    await clearTeacherClassSubstituteNames(db, teacherId);
  } catch (err) {
    log.error({ err, teacherId }, 'teacher erasure: the class substitute names were not cleared');
  }
  try {
    await clearTeacherStudioSubstituteNames(db, teacherId);
  } catch (err) {
    log.error({ err, teacherId }, 'teacher erasure: the studio substitute names were not cleared');
  }
  if (committed === null) return { erased: false, reason: 'already-erased' };
  const { skipped: skippedClassIds, droppedGrant } = committed;

  // After commit, not awaited: the connection row is gone, so a failure has
  // nothing to retry from and is logged by `revokeDroppedGrant`.
  if (droppedGrant !== null && droppedGrant.revokedAt === null && droppedGrant.refreshToken !== null) {
    if (deps === null) {
      log.warn(
        { connectionId: droppedGrant.id },
        'teacher erasure: Mollie is not configured, so the erased teacher’s grant stays authorized at Mollie',
      );
    } else {
      let refreshToken: string | null = null;
      try {
        refreshToken = openToken(droppedGrant.refreshToken, deps.config.tokenKey);
      } catch (err) {
        if (!(err instanceof TokenCipherError)) throw err;
        logDegraded(
          'PROCESSOR_TOKEN_UNREADABLE',
          { connectionId: droppedGrant.id },
          'the erased teacher’s stored processor token could not be opened, so it was not revoked',
          err,
        );
      }
      if (refreshToken !== null) revokeDroppedGrant(deps, refreshToken, droppedGrant.id);
    }
  }

  // The cause of each skipped cancel, read AFTER the commit.
  //
  // These two reads exist only to enrich the line below, and a diagnostic
  // must never be able to fail the operation it describes — the same rule
  // the `completeClass` loop above states. Inside the transaction that rule
  // is unreachable by any `.catch()`: Postgres aborts the whole transaction
  // at the first statement error and Prisma issues no per-statement
  // savepoint, so a guard there would swallow a retryable `55P03` and let
  // the next statement raise `25P02` instead — which `isTransientDbError`
  // does not classify, turning a 503 "try again" into a 500 "contact
  // support". Measured; see `docs/lock-order.md`, "A diagnostic read inside
  // an interactive transaction cannot be guarded (issue #242)". Out here the
  // erasure is committed and a failed read costs only the field it fills.
  //
  // What the reader gives up by reading late: the pre-lock above DOES hold
  // this row and its entry under `FOR UPDATE` for the rest of the
  // transaction — a class reaching this branch was held, not merely read
  // (see the pre-lock's own comment). Reading post-commit releases that
  // hold before the read runs, so `observedStatus`/`observedCancelledAt`
  // are a best-effort snapshot, not the locked one the CAS itself saw.
  // Accepted anyway: a diagnostic that could fail a committed erasure is
  // the defect this PR exists to remove, and the CAS's own outcome — which
  // class got skipped, and why the CAS missed — is unaffected either way.
  //
  // `waitingEntriesLeft` is the residual this skip leaves behind: any
  // `waiting` entry on a class that can never promote anyone, belonging to a
  // teacher who no longer exists. An operator seeing a count GREATER THAN
  // ZERO knows there is a row to clean up — `-1` is the read-failure
  // sentinel below and says nothing about the residual — which is the
  // whole difference between a known residual and a silent one. Since #112
  // it carries a second meaning
  // — the happy path above NOTIFIES the queue as well as closing it, so a
  // count GREATER THAN ZERO here is also "this many students heard nothing
  // from this path". That is tolerable only because every WAY a class can
  // leave `draft`/`open`/`in_progress` behind the CAS's back already
  // notifies the queue itself: completing owes no cancellation notice, a
  // concurrent cancellation came from the manual route or
  // `autoCancelClasses` (which tells them, since #112), and a hard delete
  // can only be `archiveOrUnarchiveRule` or the studio route's own
  // `calendarEntry.delete` (which tell them too). This is a claim about
  // WRITE PATHS, not about `observedStatus`'s own value set — that field
  // also reports `'unknown'` (the read itself failed) and the class's real
  // status for a concurrent cancellation (`ClassStatus` has had no
  // `cancelled` member since #327), neither of which is one of these three
  // causes. Add a fourth way for a class to leave `draft|open|in_progress`
  // unnoticed and this argument is what breaks.
  //
  // Wrapped in a blanket try/catch below — not in place of guarding each
  // statement individually (the two reads still do, and should stay that
  // way), but as the backstop for whatever a future addition to this loop
  // forgets to guard.
  for (const classId of skippedClassIds) {
    try {
      // `'unread'` kept distinct from a missing row and from a null
      // `cancelledAt`: conflating "we could not look" with "it was gone", or
      // with "it was not cancelled", is how a read failure gets filed as a
      // finding. `-1` is the same sentinel `deleteStudentAccount`'s
      // post-commit loop and `promoteAfterCancel`
      // (`api/registrations/[id]/route.ts`) use, and carries the same blind
      // spot: the error itself is discarded.
      const observed = await db.class
        .findUnique({
          where: { id: classId },
          select: { status: true, calendarEntry: { select: { cancelledAt: true } } },
        })
        .catch(() => 'unread' as const);
      const waitingEntriesLeft = await db.waitlistEntry
        .count({ where: { classId, status: 'waiting' } })
        .catch(() => -1);
      log.warn(
        {
          teacherId,
          classId,
          // Both halves, because neither answers alone any more: a concurrent
          // cancellation leaves `status` untouched and only `cancelledAt`
          // shows it.
          observedStatus: observed === 'unread' ? 'unknown' : (observed?.status ?? 'row-deleted'),
          observedCancelledAt:
            observed === 'unread' ? 'unknown' : (observed?.calendarEntry.cancelledAt ?? null),
          waitingEntriesLeft,
        },
        'teacher erasure: class cancel CAS matched nothing',
      );
    } catch (err) {
      // The erasure has ALREADY COMMITTED by the time this loop runs — an
      // uncaught throw here would reject `deleteTeacherAccount` for an
      // erasure that fully succeeded, and `erasureFailure`
      // (`api/account/route.ts`) would tell the teacher the rest of their
      // data is unchanged, over a session it has already destroyed. Both
      // reads above guard themselves individually; this is the backstop for
      // whatever neither of them catches — `log.warn` itself, or a future
      // statement someone adds to this loop without its own guard.
      log.error(
        { err, teacherId, classId },
        'teacher erasure: post-commit skip diagnostic failed unexpectedly',
      );
    }
  }
  return { erased: true };
}

/**
 * Clears the video link on a teacher's classes (#911): the link is a URL the
 * teacher typed, often naming them, and a completed or cancelled class
 * outlives the erasure as its students' bookkeeping. `terminal` limits it to
 * classes the erasure does not cancel (a status `CLASS_STATUS_CANCELLABILITY`
 * marks false) and cancelled ones, whose link no one can use any more, so
 * clearing it before an erasure that then fails loses nothing; `all` also
 * reaches a class still live. Its own transaction, whose one lock is the
 * ordered pre-lock below; idempotent. Throws on failure.
 */
async function clearTeacherClassLinks(
  db: PrismaClient,
  teacherId: string,
  scope: 'terminal' | 'all',
): Promise<void> {
  const linked = await db.class.findFirst({
    where: { videoUrl: { not: null }, calendarEntry: { teacherId } },
    select: { id: true },
  });
  if (linked === null) return;
  const terminal =
    scope === 'terminal'
      ? Prisma.sql`AND (c.status NOT IN (${CANCELLABLE_STATUSES_SQL}) OR e."cancelledAt" IS NOT NULL)`
      : Prisma.empty;
  await db.$transaction(async (tx) => {
    // VERDICT (#327): no `entries: true`. This transaction writes only
    // `Class.videoUrl`. Its predicate reads the entry's `teacherId`, which no
    // writer changes, and `cancelledAt`, which on a regular entry is never
    // cleared once set: a stale read can only miss a class cancelled
    // meanwhile, which the erasure's post-commit pass still reaches.
    const ids = await lockClassRowsOrdered(tx, {
      join: CLASS_TO_ENTRY_JOIN,
      where: Prisma.sql`e."teacherId" = ${teacherId} AND c."videoUrl" IS NOT NULL ${terminal}`,
    });
    if (ids.length > 0) await tx.class.updateMany({ where: { id: { in: ids } }, data: { videoUrl: null } });
  });
}

/**
 * Clears the substitute name on every own-class entry of a teacher (#986): it
 * is a third person's name the teacher typed, and the entries the erasure does
 * not cancel outlive it as income records and as their students' bookkeeping.
 * Idempotent. Throws on failure.
 */
async function clearTeacherClassSubstituteNames(db: PrismaClient, teacherId: string): Promise<void> {
  const named = await db.calendarEntry.findFirst({
    where: { teacherId, kind: 'regular', substituteName: { not: null } },
    select: { id: true },
  });
  if (named === null) return;
  await db.$transaction(async (tx) => {
    // VERDICT (#327): `entries: true`. This transaction writes the entry's
    // `substituteName`, so it takes `Class` and then the entry, the order
    // `docs/lock-order.md` fixes for the pair.
    const ids = await lockClassRowsOrdered(tx, {
      join: CLASS_TO_ENTRY_JOIN,
      where: Prisma.sql`e."teacherId" = ${teacherId} AND e."substituteName" IS NOT NULL`,
      entries: true,
    });
    if (ids.length > 0) {
      await tx.calendarEntry.updateMany({
        where: { classes: { some: { id: { in: ids } } } },
        data: { substituteName: null },
      });
    }
  });
}

/**
 * The studio half of `clearTeacherClassSubstituteNames`, for the same reason.
 * It touches no `StudioClass` row, so it needs no lock beyond the rows it
 * updates (`docs/lock-order.md`). Idempotent. Throws on failure.
 */
async function clearTeacherStudioSubstituteNames(db: PrismaClient, teacherId: string): Promise<void> {
  await db.calendarEntry.updateMany({
    where: { teacherId, kind: 'studio', substituteName: { not: null } },
    data: { substituteName: null },
  });
}
