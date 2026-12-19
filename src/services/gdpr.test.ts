import { describe, it, expect, beforeAll, beforeEach, afterAll, onTestFinished, vi } from 'vitest';
import { Prisma, type PrismaClient } from '@/lib/prisma-client';
import { formatDayHeader } from '@/lib/format';
import crypto from 'crypto';
import {
  exportStudentData,
  exportTeacherData,
  deleteStudentAccount,
  deleteTeacherAccount,
} from './gdpr';
import { saveTeacherPhoto } from './teacher-photo';
import * as dbLocks from '@/lib/db-locks';
import { log } from '@/lib/log';
import { isTransientDbError } from '@/lib/api-errors';
import { hhmmToTime } from '@/lib/time-of-day';
import { startOfLocalDay } from '@/lib/timezone';
import { createClassFixture, createStudioClassFixture } from '../../tests/class-fixtures';
import { expectErased } from '../../tests/erasure-assertions';
import { typedCallError, pgCause, pgPoolTimeout } from '../../tests/adapter-errors';
import type { StudentPushPrefs, TeacherPushPrefs } from '@/lib/push-policy';
import { createPrismaClient } from '@/lib/prisma-client';

const prisma = createPrismaClient();
const uniqueSuffix = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;

/**
 * Self-contained fixture: a fresh teacher, room, and open class with one
 * student holding a `waiting` `WaitlistEntry` on it. No helper in this file
 * produces a waiting entry, so this builds the whole chain from scratch
 * rather than reusing the shared `describe('GDPR (DB)', ...)` fixtures —
 * those students get erased by other tests in that block, and test order is
 * not something to depend on.
 *
 * This file's one caller below always takes the defaults (`waiting: true,
 * entryStatus: 'waiting'`) and passes only `registered: false`; the
 * `waiting: false` shape and the other `entryStatus` values are exercised by
 * this same helper's copy in `gdpr-lock-order.test.ts` (#459).
 */
async function makeStudentWaitingInClass(
  {
    waiting = true,
    registered = false,
    entryStatus = 'waiting',
  }: {
    waiting?: boolean;
    registered?: boolean;
    /**
     * The status of the entry `waiting: true` creates. Defaults to `waiting`
     * because that is what every caller wanted before `expired` had a writer.
     *
     * It matters that this is a knob rather than a constant: the erasure's
     * `waitlistEntry.deleteMany` is unscoped by status, so its `Class` lock set
     * has to cover entries of EVERY status, and a fixture that can only produce
     * `waiting` rows cannot tell a correct lock set from one that merely
     * happens to coincide with it.
     */
    entryStatus?: 'waiting' | 'promoted' | 'claimed' | 'expired' | 'removed';
  } = {},
) {
  const suffix = `gdpr-lock-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const teacher = await prisma.teacher.create({
    data: {
      firstName: 'Lock',
      lastName: 'Teacher',
      email: `${suffix}@test.local`,
      account: { create: { email: `${suffix}@test.local` } },
      bio: 'Class-lock fixture',
      pageSlug: suffix,
    },
    select: { id: true, accountId: true },
  });
  const room = await prisma.room.create({
    data: {
      venueName: 'Lock Studio',
      address: `${suffix} St`,
      city: 'Amsterdam',
      postcode: '1234LK',
      floor: '1',
      roomName: 'Main',
      maxCapacity: 20,
      createdById: teacher.id,
    },
    select: { id: true },
  });
  const teacherRoom = await prisma.teacherRoom.create({
    data: { teacherId: teacher.id, roomId: room.id, capacityOverride: 15, rentalRate: 30 },
    select: { id: true },
  });
  const cls = await createClassFixture(prisma, {
      teacherId: teacher.id,
      teacherRoomId: teacherRoom.id,
      classType: 'Lock class',
      date: new Date('2099-06-01'),
      startTime: hhmmToTime('09:00'),
      durationMinutes: 60,
      roomCost: 20,
      minRate: 15,
      targetRate: 25,
      minStudents: 1,
      maxStudents: 10,
      status: 'open',
    });
  const student = await prisma.student.create({
    data: {
      firstName: 'Lock',
      lastName: 'Student',
      email: `${suffix}-student@test.local`,
      incomeTier: 2,
    },
    select: { id: true },
  });
  if (waiting) {
    await prisma.waitlistEntry.create({
      data: { classId: cls.id, studentId: student.id, position: 1, status: entryStatus },
    });
  }
  const registration = registered
    ? await prisma.registration.create({
        data: { classId: cls.id, studentId: student.id, status: 'registered', tierAtBooking: 2 },
        select: { id: true },
      })
    : null;
  return {
    studentId: student.id,
    classId: cls.id,
    teacherId: teacher.id,
    roomId: room.id,
    accountId: teacher.accountId,
    registrationId: registration?.id ?? null,
  };
}

/**
 * Tears down everything `makeStudentWaitingInClass` created. Called from a
 * `finally` in each test that uses the fixture (round 1 review, M5) — an
 * assertion failure between creating the fixture and this call must still
 * reap it, not leak the teacher/room/class/student/account rows into the
 * next run.
 */
async function cleanupStudentWaitingInClass(
  fixture: Awaited<ReturnType<typeof makeStudentWaitingInClass>>,
): Promise<void> {
  // `WaitlistEntry.class` is `onDelete: Cascade`, so any surviving entry
  // (e.g. the erasure never ran because an earlier assertion threw) goes
  // with the class below — no separate delete needed for it here.
  await prisma.calendarEntry.deleteMany({ where: { classes: { some: { id: fixture.classId } } } });
  await prisma.teacherRoom.deleteMany({ where: { teacherId: fixture.teacherId } });
  await prisma.room.deleteMany({ where: { id: fixture.roomId } });
  await prisma.student.deleteMany({ where: { id: fixture.studentId } });
  await prisma.teacher.deleteMany({ where: { id: fixture.teacherId } });
  await prisma.account.deleteMany({ where: { id: fixture.accountId } });
}

describe('GDPR (DB)', () => {
  let teacherId: string;
  let roomId: string;
  let teacherRoomId: string;
  let studentId: string;
let studentAccountId: string;
  let completedClassId: string;
  let openClassId: string;

  beforeAll(async () => {
    const teacher = await prisma.teacher.create({
      data: {
        firstName: 'Gdpr',
        lastName: 'Teacher',
        email: `gdpr-teacher-${uniqueSuffix}@test.local`,
        account: { create: { email: `gdpr-teacher-${uniqueSuffix}@test.local` } },
        bio: 'GDPR tests',
        pageSlug: `gdpr-teacher-${uniqueSuffix}`,
        paymentLink: 'https://revolut.me/gdpr-teacher',
        scheduleShareKey: `share-${uniqueSuffix}`,
        bankAccounts: { create: { currency: 'EUR', holderName: 'G. Teacher', iban: 'NL00TEST0123456789' } },
      },
    });
    teacherId = teacher.id;

    const room = await prisma.room.create({
      data: {
        venueName: 'GDPR Studio',
        address: `${uniqueSuffix} GDPR St`,
        city: 'Amsterdam',
        postcode: '1234GD',
        floor: '1',
        roomName: 'Main',
        maxCapacity: 20,
        createdById: teacherId,
      },
    });
    roomId = room.id;
    const tr = await prisma.teacherRoom.create({
      data: { teacherId, roomId, capacityOverride: 15, rentalRate: 30 },
    });
    teacherRoomId = tr.id;

    const student = await prisma.student.create({
      data: {
        firstName: 'Gdpr',
        lastName: 'Student',
        email: `gdpr-student-${uniqueSuffix}@test.local`,
        incomeTier: 2,
        phone: '+31600000000',
        claimedAt: new Date(),
        account: { create: { email: `gdpr-student-${uniqueSuffix}@test.local` } },
      },
    });
    studentId = student.id;
    studentAccountId = student.accountId!;

    await prisma.teacherStudent.create({ data: { teacherId, studentId } });
    await prisma.studentPrivacy.create({
      // `shareAge` on, against its default, so the export's copy of it is seen.
      data: { studentId, teacherId, shareFullName: true, shareAge: true },
    });

    const mkClass = (status: 'completed' | 'open', date: string) =>
      createClassFixture(prisma, {
          teacherId,
          teacherRoomId,
          classType: `GDPR ${status}`,
          date: new Date(date),
          startTime: hhmmToTime('09:00'),
          durationMinutes: 60,
          roomCost: 20,
          minRate: 15,
          targetRate: 25,
          minStudents: 1,
          maxStudents: 10,
          status,
        });

    const completed = await mkClass('completed', '2026-06-01');
    completedClassId = completed.id;
    const open = await mkClass('open', '2099-06-01');
    openClassId = open.id;

    const completedReg = await prisma.registration.create({
      data: { classId: completedClassId, studentId, status: 'attended', tierAtBooking: 2, price: 11.5 },
    });
    await prisma.payment.create({
      data: {
        registrationId: completedReg.id,
        amount: 11.5,
        status: 'pending',
        studentReportedAt: new Date('2026-06-02T10:00:00Z'),
      },
    });
    await prisma.registration.create({
      data: { classId: openClassId, studentId, status: 'registered', tierAtBooking: 2 },
    });
    await prisma.notification.create({
      data: {
        recipientType: 'student',
        recipientId: studentId,
        type: 'booking_confirmed',
        title: 'Booking confirmed',
        body: 'test',
        relatedClassId: openClassId,
      },
    });
    // The teacher's copy carries the student's first name — must be scrubbed.
    await prisma.notification.create({
      data: {
        recipientType: 'teacher',
        recipientId: teacherId,
        type: 'booking_confirmed',
        title: 'New booking',
        body: 'Gdpr booked GDPR open.',
        relatedClassId: openClassId,
      },
    });
    await prisma.session.create({
      data: {
        id: crypto.randomBytes(32).toString('hex'),
        accountId: studentAccountId,
        expiresAt: new Date(Date.now() + 86400000),
      },
    });
  });

  afterAll(async () => {
    await prisma.notification.deleteMany({
      where: { relatedClassId: { in: [completedClassId, openClassId] } },
    });
    await prisma.payment.deleteMany({ where: { registration: { classId: completedClassId } } });
    await prisma.registration.deleteMany({ where: { classId: { in: [completedClassId, openClassId] } } });
    await prisma.calendarEntry.deleteMany({ where: { classes: { some: { id: { in: [completedClassId, openClassId] } } } } });
    await prisma.teacherRoom.deleteMany({ where: { id: teacherRoomId } });
    await prisma.room.delete({ where: { id: roomId } });
    await prisma.student.delete({ where: { id: studentId } });
    await prisma.teacher.delete({ where: { id: teacherId } });
    await prisma.magicLinkToken.deleteMany({ where: { email: { contains: uniqueSuffix } } });
    await prisma.handoffAttemptBudget.deleteMany({ where: { email: { contains: uniqueSuffix } } });
    await prisma.$disconnect();
  });

  /** Sign-in state held under `email`: a link token and a handoff budget. */
  async function seedSignInState(email: string) {
    await prisma.magicLinkToken.create({
      data: {
        tokenHash: `gdpr-${email}`,
        email,
        expiresAt: new Date(Date.now() + 15 * 60_000),
      },
    });
    await prisma.handoffAttemptBudget.create({
      data: { email, attempts: 3, windowStartsAt: new Date() },
    });
  }

  async function signInStateCount(email: string) {
    return {
      tokens: await prisma.magicLinkToken.count({ where: { email } }),
      budgets: await prisma.handoffAttemptBudget.count({ where: { email } }),
    };
  }

  it('exports the student’s class reminder choice as stored (#721)', async () => {
    await prisma.student.update({
      where: { id: studentId },
      data: { classReminder: 'evening_before', classReminderChannel: 'inbox' },
    });
    const exported = await exportStudentData(prisma, studentId);
    expect(exported.profile).toMatchObject({ classReminder: 'evening_before', classReminderChannel: 'inbox' });
  });

  it('export contains profile, bookings, and payment state', async () => {
    const data = await exportStudentData(prisma, studentId);
    expect(data.profile.email).toContain('gdpr-student');
    expect(data.profile.phone).toBe('+31600000000');
    expect(data.bookings.length).toBeGreaterThanOrEqual(2);
    const paidBooking = data.bookings.find((b) => b.payment);
    expect(paidBooking?.payment?.status).toBe('pending');
    expect(paidBooking?.payment?.studentReportedAt).toEqual(new Date('2026-06-02T10:00:00Z'));
    expect(data.privacySettings).toHaveLength(1);
    expect(data.privacySettings[0]).toMatchObject({
      shareFullName: true,
      shareEmail: false,
      sharePhone: false,
      shareBirthday: false,
      shareAge: true,
      shareAddress: false,
    });
  });

  it('student deletion anonymizes, cancels upcoming, and keeps financial rows', async () => {
    const studentEmail = `gdpr-student-${uniqueSuffix}@test.local`;
    await seedSignInState(studentEmail);
    expect(await signInStateCount(studentEmail)).toEqual({ tokens: 1, budgets: 1 });

    await deleteStudentAccount(prisma, studentId);

    // Sign-in state held under the erased address is gone.
    expect(await signInStateCount(studentEmail)).toEqual({ tokens: 0, budgets: 0 });

    const student = await prisma.student.findUniqueOrThrow({ where: { id: studentId } });
    expect(student.firstName).toBe('Deleted');
    expect(student.email).toBe(`deleted-${studentId}@deleted.invalid`);
    expect(student.phone).toBeNull();
    expect(student.deletedAt).not.toBeNull();

    // Pure personal data gone
    expect(await prisma.studentPrivacy.count({ where: { studentId } })).toBe(0);
    expect(await prisma.teacherStudent.count({ where: { studentId } })).toBe(0);
    expect(
      await prisma.notification.count({ where: { recipientType: 'student', recipientId: studentId } }),
    ).toBe(0);
    expect(
      await prisma.session.count({ where: { accountId: studentAccountId } }),
    ).toBe(0);

    // Upcoming booking cancelled; charged history intact
    const upcoming = await prisma.registration.findFirst({
      where: { classId: openClassId, studentId },
    });
    expect(upcoming?.status).toBe('cancelled');

    const charged = await prisma.registration.findFirst({
      where: { classId: completedClassId, studentId },
      include: { payment: true },
    });
    expect(charged?.status).toBe('attended');
    expect(charged?.payment?.status).toBe('pending');
    expect(Number(charged?.payment?.amount)).toBe(11.5);

    // The teacher's "X booked" notification no longer names the student
    const teacherCopy = await prisma.notification.findFirst({
      where: { recipientType: 'teacher', recipientId: teacherId, relatedClassId: openClassId },
    });
    expect(teacherCopy?.body).not.toContain('Gdpr');
    expect(teacherCopy?.body).toContain('deleted');
  });

  it('removes the erased student from every announcement audience', async () => {
    const mkStudent = (tag: string) =>
      prisma.student.create({
        data: {
          firstName: 'Audience',
          lastName: tag,
          email: `gdpr-audience-${tag}-${uniqueSuffix}@test.local`,
          incomeTier: 3,
        },
      });
    const keep = await mkStudent('keep');
    const gone = await mkStudent('gone');
    const a = await prisma.announcement.create({
      data: {
        teacherId,
        message: `erase ${uniqueSuffix}`,
        recipientCount: 2,
        audienceStudentIds: [gone.id, keep.id].sort(),
      },
    });
    // Never named the subject, so the scrub must leave it unwritten: an
    // `UPDATE` that merely matched it would give it a new row version.
    const untouched = await prisma.announcement.create({
      data: {
        teacherId,
        message: `erase elsewhere ${uniqueSuffix}`,
        recipientCount: 1,
        audienceStudentIds: [keep.id],
      },
    });
    const rowVersion = async (id: string) =>
      (await prisma.$queryRaw<{ xmin: string }[]>`
        SELECT xmin::text AS xmin FROM "Announcement" WHERE id = ${id}`)[0]?.xmin;
    try {
      const versionBefore = await rowVersion(untouched.id);
      await deleteStudentAccount(prisma, gone.id);
      const after = await prisma.announcement.findUniqueOrThrow({ where: { id: a.id } });
      expect(after.audienceStudentIds).toEqual([keep.id]);
      expect(after.recipientCount).toBe(2); // a snapshot of what was sent, not a live count
      expect(versionBefore).toBeDefined();
      expect(await rowVersion(untouched.id)).toBe(versionBefore);
    } finally {
      await prisma.announcement.deleteMany({ where: { id: { in: [a.id, untouched.id] } } });
      await prisma.student.deleteMany({ where: { id: { in: [keep.id, gone.id] } } });
    }
  });

  /**
   * #112. `waiting: true, registered: false` is the load-bearing shape: a
   * class whose ONLY audience is its queue. `gdpr.ts` already closes these
   * entries (`:748`) but built its recipient list from registrations alone,
   * and gated the whole build behind `if (registrations.length > 0)` — so
   * this exact fixture is the one that catches both halves. A fixture with a
   * registered student too would pass against the unfixed guard, because the
   * build would run for the registered student and the waiter would ride
   * along on the concatenation.
   */
  it('tells a queued student when the teacher erases their account, with nobody registered', async () => {
    const fixture = await makeStudentWaitingInClass({ waiting: true, registered: false });
    try {
      await deleteTeacherAccount(prisma, fixture.teacherId);

      const note = await prisma.notification.findFirstOrThrow({
        where: {
          recipientType: 'student',
          recipientId: fixture.studentId,
          relatedClassId: fixture.classId,
          type: 'class_cancelled',
        },
      });

      // The body names the class — type, day, time. Pinned here because it was
      // otherwise unpinned on this path: reverting the body to its pre-#112
      // text passed this whole file, and the widened `select` (`date`,
      // `startTime`) went unpinned with it. The other two paths assert their
      // own bodies; this one is the same rule and needs the same guard.
      //
      // `relatedClassId` survives here — the class stays as `cancelled` rather
      // than being deleted — but a cancelled class returns null from
      // `studentNotificationHref`, so the link is inert and the body is still
      // all the student has.
      expect(note.body).toContain('Lock class'); // the fixture's classType
      expect(note.body).toContain(formatDayHeader(new Date('2099-06-01')));
      expect(note.body).toContain('09:00');

      const entry = await prisma.waitlistEntry.findFirstOrThrow({
        where: { classId: fixture.classId, studentId: fixture.studentId },
      });
      expect(entry.status).toBe('removed');

      // `removed` alone reads as "the student withdrew"; the export carries
      // the class's own cancellation beside it, as its bookings half does.
      const exported = await exportStudentData(prisma, fixture.studentId);
      expect(exported.waitlist).toEqual([
        expect.objectContaining({ status: 'removed', classCancelledAt: expect.any(Date) }),
      ]);
    } finally {
      await prisma.notification.deleteMany({ where: { recipientId: fixture.studentId } });
      await cleanupStudentWaitingInClass(fixture);
    }
  });

  it('teacher deletion cancels upcoming classes, notifies, and anonymizes', async () => {
    // Fresh student registered on the teacher's open class (recreate an
    // open class since the previous one now has a cancelled registration).
    const other = await prisma.student.create({
      data: {
        firstName: 'Other',
        lastName: 'Student',
        email: `gdpr-other-${uniqueSuffix}@test.local`,
        incomeTier: 3,
      },
    });
    await prisma.registration.create({
      data: { classId: openClassId, studentId: other.id, status: 'registered', tierAtBooking: 3 },
    });

    const teacherEmail = `gdpr-teacher-${uniqueSuffix}@test.local`;
    await seedSignInState(teacherEmail);
    expect(await signInStateCount(teacherEmail)).toEqual({ tokens: 1, budgets: 1 });

    await deleteTeacherAccount(prisma, teacherId);

    // Sign-in state held under the erased address is gone.
    expect(await signInStateCount(teacherEmail)).toEqual({ tokens: 0, budgets: 0 });

    const teacher = await prisma.teacher.findUniqueOrThrow({ where: { id: teacherId } });
    expect(teacher.firstName).toBe('Deleted');
    expect(await prisma.teacherBankAccount.count({ where: { teacherId } })).toBe(0);
    expect(teacher.pageSlug).toBe(`deleted-${teacherId}`);
    expect(teacher.paymentLink).toBeNull();
    expect(teacher.scheduleShareKey).toBeNull();
    expect(teacher.deletedAt).not.toBeNull();

    // Cancellation is the ENTRY's column since #327 — the class keeps its
    // `open` status, which is asserted alongside so a regression that wrote
    // neither reads as what it is.
    const openClass = await prisma.class.findUniqueOrThrow({ where: { id: openClassId }, include: { calendarEntry: true } });
    expect(openClass.status).toBe('open');
    expect(openClass.calendarEntry.cancelledAt).not.toBeNull();

    // Registered student was told
    const note = await prisma.notification.findFirst({
      where: { recipientType: 'student', recipientId: other.id, type: 'class_cancelled' },
    });
    expect(note).not.toBeNull();

    // Completed class (the students' payment history) survives
    const completed = await prisma.class.findUniqueOrThrow({ where: { id: completedClassId }, include: { calendarEntry: true } });
    expect(completed.status).toBe('completed');

    await prisma.notification.deleteMany({ where: { recipientId: other.id } });
    await prisma.registration.deleteMany({ where: { studentId: other.id } });
    await prisma.student.delete({ where: { id: other.id } });
  });
});

describe('GDPR on dual-role accounts', () => {
  const prisma = createPrismaClient();
  const suffix = `gdpr-dual-${Date.now()}`;
  let accountId: string;
  let teacherId: string;
  let studentId: string;
  let soloAccountId: string;
  let soloStudentId: string;
  let sessionId: string;

  beforeAll(async () => {
    const teacher = await prisma.teacher.create({
      data: {
        firstName: 'Dual',
        lastName: 'Gdpr',
        email: `${suffix}@test.local`,
        bio: 'Dual erasure fixtures',
        pageSlug: suffix,
        account: { create: { email: `${suffix}@test.local` } },
      },
    });
    teacherId = teacher.id;
    accountId = teacher.accountId;
    const student = await prisma.student.create({
      data: {
        firstName: 'Dual',
        lastName: 'Gdpr',
        email: `${suffix}-s@test.local`,
        claimedAt: new Date(),
        account: { connect: { id: accountId } },
      },
    });
    studentId = student.id;
    sessionId = crypto.randomBytes(32).toString('hex');
    await prisma.session.create({
      data: { id: sessionId, accountId, expiresAt: new Date(Date.now() + 86400000) },
    });

    const solo = await prisma.student.create({
      data: {
        firstName: 'Solo',
        lastName: 'Gdpr',
        email: `${suffix}-solo@test.local`,
        claimedAt: new Date(),
        account: { create: { email: `${suffix}-solo@test.local` } },
      },
    });
    soloStudentId = solo.id;
    soloAccountId = solo.accountId!;
    await prisma.removedPasskey.createMany({
      data: [accountId, soloAccountId].map((id) => ({ accountId: id, credentialCreatedAt: new Date('2026-01-01T00:00:00Z') })),
    });
    await prisma.passkeyRevokeToken.createMany({
      data: [accountId, soloAccountId].map((id) => ({
        tokenHash: `erasure-revoke-${id}`, accountId: id, credentialId: 'c', expiresAt: new Date(Date.now() + 86_400_000),
      })),
    });
  });

  afterAll(async () => {
    await prisma.session.deleteMany({ where: { accountId: { in: [accountId, soloAccountId] } } });
    await prisma.passkeyRevokeToken.deleteMany({ where: { accountId: { in: [accountId, soloAccountId] } } });
    await prisma.removedPasskey.deleteMany({ where: { accountId: { in: [accountId, soloAccountId] } } });
    await prisma.student.deleteMany({ where: { id: { in: [studentId, soloStudentId] } } });
    await prisma.teacher.deleteMany({ where: { id: teacherId } });
    await prisma.account.deleteMany({ where: { id: { in: [accountId, soloAccountId] } } });
    await prisma.$disconnect();
  });

  it('erasing the student half of a dual account keeps sessions and the account email', async () => {
    await deleteStudentAccount(prisma, studentId);

    // The living teacher profile still uses this account.
    expect(await prisma.session.count({ where: { accountId } })).toBe(1);
    expect(await prisma.removedPasskey.count({ where: { accountId } })).toBe(1);
    expect(await prisma.passkeyRevokeToken.count({ where: { accountId } })).toBe(1);
    const account = await prisma.account.findUniqueOrThrow({ where: { id: accountId } });
    expect(account.email).toBe(`${suffix}@test.local`);
  });

  it('erasing the last profile scrubs the account email too', async () => {
    await deleteStudentAccount(prisma, soloStudentId);

    const account = await prisma.account.findUniqueOrThrow({ where: { id: soloAccountId } });
    expect(account.email).toBe(`deleted-${soloAccountId}@deleted.invalid`);
    expect(await prisma.removedPasskey.count({ where: { accountId: soloAccountId } })).toBe(0);
    expect(await prisma.passkeyRevokeToken.count({ where: { accountId: soloAccountId } })).toBe(0);
  });

  it('composed route order (student half, then teacher half) leaves nothing behind', async () => {
    // The student half was erased in the first test — now the teacher
    // half goes, completing exactly what DELETE /api/account does for a
    // dual account. Everything auth-related must be gone.
    await deleteTeacherAccount(prisma, teacherId);

    expect(await prisma.session.count({ where: { accountId } })).toBe(0);
    expect(await prisma.passkeyCredential.count({ where: { accountId } })).toBe(0);
    expect(await prisma.removedPasskey.count({ where: { accountId } })).toBe(0);
    expect(await prisma.passkeyRevokeToken.count({ where: { accountId } })).toBe(0);
    const account = await prisma.account.findUniqueOrThrow({ where: { id: accountId } });
    expect(account.email).toBe(`deleted-${accountId}@deleted.invalid`);
    const teacher = await prisma.teacher.findUniqueOrThrow({ where: { id: teacherId } });
    expect(teacher.deletedAt).not.toBeNull();
    expect(teacher.firstName).toBe('Deleted');
  });
});

/**
 * One account per keep/delete combination erasure's `PushSubscription`
 * guard has to get right: a student erased with and without a surviving
 * teacher profile on the same account, and the mirror for a teacher erasure.
 * The "survives" fixtures also carry the export assertions, run before
 * their profile is erased, so each covers both a non-default push-column
 * export and the all-false state erasure leaves behind.
 */
describe('GDPR erasure carries PushSubscription and push preferences (#724)', () => {
  const prisma = createPrismaClient();
  const suffix = `gdpr-push-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;

  let dualAccountId: string;
  let dualTeacherId: string;
  let dualStudentId: string;
  let soloStudentAccountId: string;
  let soloStudentId: string;
  let reverseDualAccountId: string;
  let reverseDualTeacherId: string;
  let reverseDualStudentId: string;
  let soloTeacherAccountId: string;
  let soloTeacherId: string;

  const endpointFor = (tag: string) => `https://push.invalid/${suffix}-${tag}`;
  const seedPush = (accountId: string, tag: string) =>
    prisma.pushSubscription.create({
      data: { accountId, endpoint: endpointFor(tag), p256dh: 'unused-by-test', auth: 'unused' },
    });

  // Narrows to the ids `beforeAll` actually assigned before any throw cut it
  // short, so a partial failure there cleans up what exists instead of
  // handing `deleteMany` an `in` array still holding `undefined` entries —
  // which fails the cleanup call itself, masking `beforeAll`'s own error
  // behind a second one about the array rather than the original failure.
  const liveIds = (ids: (string | undefined)[]): string[] =>
    ids.filter((id): id is string => id !== undefined);

  beforeAll(async () => {
    // Student erased while the teacher on the same account survives.
    const dualTeacher = await prisma.teacher.create({
      data: {
        firstName: 'Dual', lastName: 'Push', email: `${suffix}-dual@test.local`,
        bio: 'push erasure fixture', pageSlug: `${suffix}-dual`,
        account: { create: { email: `${suffix}-dual@test.local` } },
      },
      select: { id: true, accountId: true },
    });
    dualTeacherId = dualTeacher.id;
    dualAccountId = dualTeacher.accountId;
    const dualStudent = await prisma.student.create({
      data: {
        firstName: 'Dual', lastName: 'Push', email: `${suffix}-dual-s@test.local`,
        claimedAt: new Date(), account: { connect: { id: dualAccountId } },
        // Every push column below starts `true`, not left at its mixed
        // default — the erasure test that checks them afterward only shows
        // a real write if each one started `true`; one left at its
        // already-`false` default would stay `false` whether or not the
        // erasure ever touched it.
        pushWaitlist: true, pushClassChanges: true, pushPayments: true,
        pushClassReminders: true, pushAnnouncements: true, pushInvitations: true,
      },
      select: { id: true },
    });
    dualStudentId = dualStudent.id;
    await seedPush(dualAccountId, 'dual');

    // Student erased with no other live profile on the account.
    const soloStudent = await prisma.student.create({
      data: {
        firstName: 'Solo', lastName: 'Push', email: `${suffix}-solo-s@test.local`,
        claimedAt: new Date(), account: { create: { email: `${suffix}-solo-s@test.local` } },
        // Same reasoning as the dual student fixture above: every push
        // column below starts `true`, so the erasure test's all-false
        // check is a real write, not an already-false column staying put.
        pushWaitlist: true, pushClassChanges: true, pushPayments: true,
        pushClassReminders: true, pushAnnouncements: true, pushInvitations: true,
      },
      select: { id: true, accountId: true },
    });
    soloStudentId = soloStudent.id;
    soloStudentAccountId = soloStudent.accountId!;
    await seedPush(soloStudentAccountId, 'solo-student');

    // Teacher erased while the student on the same account survives.
    const reverseTeacher = await prisma.teacher.create({
      data: {
        firstName: 'Reverse', lastName: 'Push', email: `${suffix}-rev@test.local`,
        bio: 'push erasure fixture', pageSlug: `${suffix}-rev`,
        account: { create: { email: `${suffix}-rev@test.local` } },
        // Same reasoning as the dual student fixture above: every push
        // column below starts `true`, so the erasure test's all-false
        // check is a real write, not an already-false column staying put.
        pushAutoCancelled: true, pushBookings: true, pushClassCompleted: true,
        pushClassReminders: true, pushInvitations: true,
      },
      select: { id: true, accountId: true },
    });
    reverseDualTeacherId = reverseTeacher.id;
    reverseDualAccountId = reverseTeacher.accountId;
    const reverseStudent = await prisma.student.create({
      data: {
        firstName: 'Reverse', lastName: 'Push', email: `${suffix}-rev-s@test.local`,
        claimedAt: new Date(), account: { connect: { id: reverseDualAccountId } },
      },
      select: { id: true },
    });
    reverseDualStudentId = reverseStudent.id;
    await seedPush(reverseDualAccountId, 'reverse-dual');

    // Teacher erased with no other live profile on the account.
    const soloTeacher = await prisma.teacher.create({
      data: {
        firstName: 'SoloT', lastName: 'Push', email: `${suffix}-solo-t@test.local`,
        bio: 'push erasure fixture', pageSlug: `${suffix}-solo-t`,
        account: { create: { email: `${suffix}-solo-t@test.local` } },
        // Same reasoning as the dual student fixture above: every push
        // column below starts `true`, so the erasure test's all-false
        // check is a real write, not an already-false column staying put.
        pushAutoCancelled: true, pushBookings: true, pushClassCompleted: true,
        pushClassReminders: true, pushInvitations: true,
      },
      select: { id: true, accountId: true },
    });
    soloTeacherId = soloTeacher.id;
    soloTeacherAccountId = soloTeacher.accountId;
    await seedPush(soloTeacherAccountId, 'solo-teacher');
  });

  afterAll(async () => {
    const accountIds = liveIds([
      dualAccountId, soloStudentAccountId, reverseDualAccountId, soloTeacherAccountId,
    ]);
    const studentIds = liveIds([dualStudentId, soloStudentId, reverseDualStudentId]);
    const teacherIds = liveIds([dualTeacherId, reverseDualTeacherId, soloTeacherId]);

    if (accountIds.length > 0) {
      await prisma.pushSubscription.deleteMany({ where: { accountId: { in: accountIds } } });
    }
    if (studentIds.length > 0) {
      await prisma.student.deleteMany({ where: { id: { in: studentIds } } });
    }
    if (teacherIds.length > 0) {
      await prisma.teacher.deleteMany({ where: { id: { in: teacherIds } } });
    }
    if (accountIds.length > 0) {
      await prisma.account.deleteMany({ where: { id: { in: accountIds } } });
    }
    await prisma.$disconnect();
  });

  // Each column gets its own pattern of values across the passes below (its
  // index + 1, in binary), so an export that reads one column into another's
  // field disagrees with at least one pass. The fixtures go back to all-true
  // afterwards, which the erasure cases below rely on.
  const mixedPatterns = <K extends string>(columns: readonly K[]): Array<Record<K, boolean>> =>
    [0, 1, 2].map((bit) =>
      Object.fromEntries(columns.map((column, i) => [column, (((i + 1) >> bit) & 1) === 1])) as Record<K, boolean>);

  it('exports a student’s push columns with their current values, and no PushSubscription field', async () => {
    const columns = [
      'pushWaitlist', 'pushClassChanges', 'pushPayments', 'pushClassReminders', 'pushAnnouncements', 'pushInvitations',
    ] as const satisfies ReadonlyArray<keyof StudentPushPrefs>;
    try {
      for (const values of mixedPatterns(columns)) {
        await prisma.student.update({ where: { id: dualStudentId }, data: values });
        const exported = await exportStudentData(prisma, dualStudentId);
        expect(exported.profile).toMatchObject(values);
        expect(JSON.stringify(exported)).not.toContain(endpointFor('dual'));
      }
    } finally {
      await prisma.student.update({
        where: { id: dualStudentId },
        data: Object.fromEntries(columns.map((column) => [column, true])),
      });
    }
  });

  it('exports a teacher’s push columns with their current values, and no PushSubscription field', async () => {
    const columns = [
      'pushAutoCancelled', 'pushBookings', 'pushClassCompleted', 'pushClassReminders', 'pushInvitations',
    ] as const satisfies ReadonlyArray<keyof TeacherPushPrefs>;
    try {
      for (const values of mixedPatterns(columns)) {
        await prisma.teacher.update({ where: { id: reverseDualTeacherId }, data: values });
        const exported = await exportTeacherData(prisma, reverseDualTeacherId);
        expect(exported.profile).toMatchObject(values);
        expect(JSON.stringify(exported)).not.toContain(endpointFor('reverse-dual'));
      }
    } finally {
      await prisma.teacher.update({
        where: { id: reverseDualTeacherId },
        data: Object.fromEntries(columns.map((column) => [column, true])),
      });
    }
  });

  it('erasing a student whose account still has a live teacher profile keeps the PushSubscription', async () => {
    await expectErased(deleteStudentAccount(prisma, dualStudentId));
    expect(await prisma.pushSubscription.count({ where: { accountId: dualAccountId } })).toBe(1);
    const student = await prisma.student.findUniqueOrThrow({ where: { id: dualStudentId } });
    expect(student).toMatchObject({
      pushWaitlist: false,
      pushClassChanges: false,
      pushPayments: false,
      pushClassReminders: false,
      pushAnnouncements: false,
      pushInvitations: false,
    });
  });

  it('erasing a student whose account has no other live profile deletes the PushSubscription', async () => {
    await expectErased(deleteStudentAccount(prisma, soloStudentId));
    expect(await prisma.pushSubscription.count({ where: { accountId: soloStudentAccountId } })).toBe(0);
    const student = await prisma.student.findUniqueOrThrow({ where: { id: soloStudentId } });
    expect(student).toMatchObject({
      pushWaitlist: false,
      pushClassChanges: false,
      pushPayments: false,
      pushClassReminders: false,
      pushAnnouncements: false,
      pushInvitations: false,
    });
  });

  it('erasing a teacher whose account still has a live student profile keeps the PushSubscription', async () => {
    await expectErased(deleteTeacherAccount(prisma, reverseDualTeacherId));
    expect(await prisma.pushSubscription.count({ where: { accountId: reverseDualAccountId } })).toBe(1);
    const teacher = await prisma.teacher.findUniqueOrThrow({ where: { id: reverseDualTeacherId } });
    expect(teacher).toMatchObject({
      pushAutoCancelled: false,
      pushBookings: false,
      pushClassCompleted: false,
      pushClassReminders: false,
      pushInvitations: false,
    });
  });

  it('erasing a teacher whose account has no other live profile deletes the PushSubscription', async () => {
    await expectErased(deleteTeacherAccount(prisma, soloTeacherId));
    expect(await prisma.pushSubscription.count({ where: { accountId: soloTeacherAccountId } })).toBe(0);
    const teacher = await prisma.teacher.findUniqueOrThrow({ where: { id: soloTeacherId } });
    expect(teacher).toMatchObject({
      pushAutoCancelled: false,
      pushBookings: false,
      pushClassCompleted: false,
      pushClassReminders: false,
      pushInvitations: false,
    });
  });
});

// #166 added two tables holding a person's email address plus the first and
// last name a TEACHER typed for them. Neither erasure nor the subject-access
// export knew they existed (re-review I2). The tests below are ordered:
// export first, then student erasure, then teacher erasure — each reads the
// state the previous one left.
describe('GDPR reaches Invitation and TeacherBlock (#166 review I2)', () => {
  const prisma = createPrismaClient();
  const suffix = `gdpr-inv-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  // Used to carry uppercase on purpose, to prove the invitation/block
  // lookups bridged `Student.email`'s typed casing to `Invitation.email` and
  // `TeacherBlock.email`'s lowercase-by-construction one. That row is
  // unrepresentable now: `Student_email_lowercase_check` and
  // `Account_email_lowercase_check` (#170 Task 2) reject it, and the
  // bridging itself is gone (#170 Task 3) — every email below is lowercase
  // by construction, matching what every column now enforces.
  const email = `Gdpr-Inv-${suffix}@Test.Local`.toLowerCase();
  let inviterId: string;
  let inviterAccountId: string;
  let blockerId: string;
  let blockerAccountId: string;
  let movedId: string;
  let movedAccountId: string;
  let decoyId: string;
  let decoyAccountId: string;
  let studentId: string;
  let studentAccountId: string;
  let strangerInvitationId: string;
  let movedInvitationId: string;
  let decoyInvitationId: string;
  let blockerInvitationId: string;
  let inviterInvitationId: string;
  let staleMarkerId: string;
  let staleMarkerAccountId: string;
  let staleMarkerInvitationId: string;
  let legacyId: string;
  let legacyAccountId: string;
  let legacyInvitationId: string;
  const movedAwayEmail = `${suffix}-moved-away@test.local`;
  const staleMarkerAwayEmail = `${suffix}-stale-marker-away@test.local`;

  // The shape `gdpr.ts`'s `anonymizedEmail` writes: `deleted-` plus a
  // `crypto.randomUUID()` (32 hex digits, 4 hyphens — 36 characters) plus
  // `@deleted.invalid`.
  const ANONYMIZED_INVITATION_VALUE =
    /^deleted-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}@deleted\.invalid$/;

  /**
   * Whether `value` is an anonymised Invitation email/lastNotifiedEmail —
   * both that it has the random-token shape AND that it does not contain
   * `subjectId`. `!includes(subjectId)` is the half that pins #502:
   * `Student.id` is a uuid, so the shape check alone matches the exact
   * pre-fix value `deleted-${studentId}@deleted.invalid`. The shape check
   * pins only that the write reached the intended format. That the token is
   * random rather than a uuid-shaped derivation of the subject's id is
   * pinned by the two-erasure test below, not here.
   */
  function isAnonymizedInvitationValue(value: string | null, subjectId: string): value is string {
    return value !== null && !value.includes(subjectId) && ANONYMIZED_INVITATION_VALUE.test(value);
  }

  function expectAnonymizedInvitationValue(value: string | null, subjectId: string) {
    expect(value).not.toBeNull();
    expect(value as string).not.toContain(subjectId);
    expect(value as string).toMatch(ANONYMIZED_INVITATION_VALUE);
  }

  const mkTeacher = async (label: string) => {
    const teacher = await prisma.teacher.create({
      data: {
        firstName: 'Inv',
        lastName: label,
        email: `${suffix}-${label}@test.local`,
        bio: 'I2 fixtures',
        pageSlug: `${suffix}-${label}`,
        account: { create: { email: `${suffix}-${label}@test.local` } },
      },
      select: { id: true, accountId: true },
    });
    return teacher;
  };

  beforeAll(async () => {
    const inviter = await mkTeacher('inviter');
    inviterId = inviter.id;
    inviterAccountId = inviter.accountId;
    const blocker = await mkTeacher('blocker');
    blockerId = blocker.id;
    blockerAccountId = blocker.accountId;
    const moved = await mkTeacher('moved');
    movedId = moved.id;
    movedAccountId = moved.accountId;
    const decoy = await mkTeacher('decoy');
    decoyId = decoy.id;
    decoyAccountId = decoy.accountId;
    const staleMarker = await mkTeacher('stale');
    staleMarkerId = staleMarker.id;
    staleMarkerAccountId = staleMarker.accountId;
    const legacy = await mkTeacher('legacy');
    legacyId = legacy.id;
    legacyAccountId = legacy.accountId;

    const student = await prisma.student.create({
      data: {
        firstName: 'Inv',
        lastName: 'Subject',
        email,
        claimedAt: new Date(),
        account: { create: { email } },
      },
      select: { id: true, accountId: true },
    });
    studentId = student.id;
    studentAccountId = student.accountId!;

    // Two teachers, so the anonymised address has to stay unique per teacher
    // (`@@unique([teacherId, email])`) rather than collapsing two rows onto
    // one value. Different statuses, so the `respondedAt`/`status` CHECK is
    // exercised from both sides of it.
    const inviterInvitation = await prisma.invitation.create({
      data: {
        teacherId: inviterId, email, firstName: 'Sam', lastName: 'Typo',
        status: 'accepted', respondedAt: new Date('2026-02-03T04:05:06.000Z'),
        lastNotifiedAt: new Date('2026-02-03T04:05:06.000Z'), lastNotifiedEmail: email,
      },
      select: { id: true },
    });
    inviterInvitationId = inviterInvitation.id;
    // `delivered: false` via the `TeacherBlock` producer — an ordinary
    // re-invite of someone who blocked this teacher, which
    // `docs/data-model.md`'s `delivered` row is explicit is not decoy-shaped.
    // The `link.linked` decoy proper is the `decoyId` row below; both are
    // here because the anonymisation assertions must hold across every
    // producer of that column, and a future edit scoping `gdpr.ts`'s writers
    // by `delivered` (a plausible "consistency" change, given #502 groups
    // both writers by that column) would otherwise silently leave a real
    // address unanonymised with nothing here to notice.
    //
    // The one fixture here with NO `lastNotifiedAt`, deliberately: that is
    // the only shape the first erasure statement matches, and since
    // `POST /api/students` writes the marker unconditionally, the only rows
    // that shape now describes are ones predating
    // `20260901114046_invitation_last_notified`. They still hold real
    // addresses, so the statement still needs a fixture — but it is a legacy
    // population, not where the app's rows land. Every other subject-
    // addressed row below carries the marker, as an app-created row does.
    const blockerInvitation = await prisma.invitation.create({
      data: {
        teacherId: blockerId, email, firstName: 'Sammy', lastName: 'Typo',
        status: 'declined', respondedAt: new Date('2026-03-04T05:06:07.000Z'),
        delivered: false, isArchived: true,
      },
      select: { id: true },
    });
    blockerInvitationId = blockerInvitation.id;
    await prisma.teacherBlock.create({ data: { teacherId: blockerId, email } });

    // A third teacher's row, shaped like the `inviterId` row above (accepted,
    // a marker set to the subject's real address) — then, immediately, the
    // state a `PUT /api/invitations/[id]` typo correction leaves behind: PUT
    // moves `email` off the subject's address while the row is still
    // `pending` (#500 refuses it once `accepted`), the invitee then accepts
    // at the new address, and CURRENT `email` moves off the subject's
    // address entirely while the marker (`lastNotifiedEmail`) is left
    // holding it. A fresh teacher is needed
    // for this: `@@unique([teacherId, email])` already has both `inviterId`
    // and `blockerId` holding a row keyed on (their id, the subject's
    // email), so a same-teacher second row at that address could not even
    // be created. This is the row the third, marker-keyed erasure statement
    // in `gdpr.ts` exists to reach — the first two statements match on the
    // row's CURRENT `email`, which is no longer the subject's here.
    const movedInvitation = await prisma.invitation.create({
      data: {
        teacherId: movedId, email, firstName: 'Mo', lastName: 'Typo',
        status: 'accepted', respondedAt: new Date('2026-04-05T06:07:08.000Z'),
        lastNotifiedAt: new Date('2026-04-05T06:07:08.000Z'), lastNotifiedEmail: email,
      },
      select: { id: true },
    });
    movedInvitationId = movedInvitation.id;
    // `delivered: false` alongside the new address, because that is what
    // `PUT /api/invitations/[id]` writes on every genuine re-address — the
    // route stamps it whenever the incoming `email` differs from the stored
    // one (#502's Fix #3). Statement 3 in `gdpr.ts` exists solely for
    // re-addressed rows, so `false` is its entire production input: leaving
    // this row at the schema default would make the one fixture covering that
    // statement the opposite of every row it will ever see.
    // Archived as well, and for the same reason the decoy is: this is the
    // only row the third, marker-keyed statement reaches, so without it an
    // `isArchived` narrowing of that statement leaves the subject's real
    // address in `lastNotifiedEmail` with nothing here to notice. A teacher
    // re-addressing a contact and then filing it away is an ordinary pair of
    // actions, not a contrived one.
    await prisma.invitation.update({
      where: { id: movedInvitationId },
      data: { email: movedAwayEmail, delivered: false, isArchived: true },
    });

    // A SECOND row for the third, marker-keyed statement, and `pending` where
    // `movedId`'s is `accepted`. Re-addressing is a `pending`-row action —
    // `PUT /api/invitations/[id]` refuses it once a row is `accepted` (#500),
    // so `movedId`'s story (re-addressed, then accepted at the new address)
    // is the rarer end of that path and a row that simply stays outstanding
    // is the commoner one. Without this fixture, narrowing statement 3 by
    // `status: { not: 'pending' }` leaves the subject's real address standing
    // in `last_notified_email` and every assertion here still passes, since
    // the only row that statement reached was answered. Left unarchived so
    // statement 3 keeps one row on each side of `isArchived` too.
    // The second fixture for the FIRST statement, and the `pending` one —
    // `blockerId`'s is `declined`, so it satisfies a narrowing to answered
    // rows and cannot catch one. That statement's population is legacy (see
    // `blockerId`'s comment), but legacy rows are real rows holding real
    // addresses, and a narrowing there would strand exactly the outstanding
    // ones. `delivered` is left at the schema default `true`, which is also
    // what `20260901114046_invitation_last_notified` backfilled every
    // pre-existing row to regardless of its actual delivery history — so
    // this row is shaped like what that migration left behind, and it gives
    // the first statement a `delivered: true` row where it otherwise had
    // only a `false` one.
    const legacyInvitation = await prisma.invitation.create({
      data: {
        teacherId: legacyId, email, firstName: 'Legacy', lastName: 'Pending',
      },
      select: { id: true },
    });
    legacyInvitationId = legacyInvitation.id;

    const staleMarkerInvitation = await prisma.invitation.create({
      data: {
        teacherId: staleMarkerId, email: staleMarkerAwayEmail,
        firstName: 'Stale', lastName: 'Marker', delivered: false,
        lastNotifiedAt: new Date('2026-06-07T08:09:10.000Z'), lastNotifiedEmail: email,
      },
      select: { id: true },
    });
    staleMarkerInvitationId = staleMarkerInvitation.id;

    // The #417/#418 decoy proper (#520): a teacher guesses the address of a
    // student already on their roster who has not shared it, and
    // `inviteContact` computes `delivered: false` from `link.linked` rather
    // than from a block. The row is `pending` and stays `pending` — the
    // invitee never saw it — which is the shape the other two subject-
    // addressed rows here cannot stand in for: both carry a `respondedAt`, so
    // an erasure narrowed to rows that were answered would pass without them.
    // The roster link is what makes this the `link.linked` producer rather
    // than an arbitrary outstanding invite; no erasure statement reads it.
    //
    // `lastNotifiedAt`/`lastNotifiedEmail` are set because a decoy that
    // reached the database has them: `POST /api/students` writes that marker
    // UNCONDITIONALLY, before and regardless of the `delivered` gate that
    // decides whether an email actually goes out (see that route's own
    // comment for why it must not depend on it). A decoy without the marker
    // is a row only the pre-`20260901114046_invitation_last_notified` world
    // could hold, and it lands in the FIRST erasure statement — which is
    // therefore not where the app's rows are. `isArchived` is the other half
    // of realism: `GET /api/invitations?archived=true` serves archived rows
    // with `email`/`firstName`/`lastName` selected, so an erasure narrowed to
    // unarchived rows would leave a real address on a page the teacher reads.
    await prisma.teacherStudent.create({ data: { teacherId: decoyId, studentId } });
    const decoyInvitation = await prisma.invitation.create({
      data: {
        teacherId: decoyId, email, firstName: 'Sammie', lastName: 'Guess',
        delivered: false, isArchived: true,
        lastNotifiedAt: new Date('2026-05-06T07:08:09.000Z'), lastNotifiedEmail: email,
      },
      select: { id: true },
    });
    decoyInvitationId = decoyInvitation.id;

    // Somebody else entirely, on the teacher who gets erased last: the point
    // of clearing a teacher's contacts is that they hold OTHER people's
    // addresses, and an anonymised row alone could not show that.
    const stranger = await prisma.invitation.create({
      data: {
        teacherId: blockerId, email: `${suffix}-stranger@test.local`,
        firstName: 'A', lastName: 'Stranger',
      },
      select: { id: true },
    });
    strangerInvitationId = stranger.id;
  });

  afterAll(async () => {
    // Invitation and TeacherBlock cascade off Teacher.
    await prisma.teacher.deleteMany({
      where: {
        id: { in: [inviterId, blockerId, movedId, decoyId, staleMarkerId, legacyId] },
      },
    });
    await prisma.student.deleteMany({ where: { id: studentId } });
    await prisma.account.deleteMany({
      where: {
        id: {
          in: [
            inviterAccountId, blockerAccountId, movedAccountId, decoyAccountId,
            staleMarkerAccountId, legacyAccountId, studentAccountId,
          ],
        },
      },
    });
    await prisma.$disconnect();
  });

  it('the subject-access export lists the invitations and blocks held about them', async () => {
    const data = await exportStudentData(prisma, studentId);

    // The name is the teacher's guess at who this person is, held about them
    // without their involvement — precisely the kind of record Art. 15 is
    // for, and it appears nowhere else in the export.
    // Four of the six rows: `movedId`'s and `staleMarkerId`'s `email` have
    // both already moved off the subject's address, and this export keys on
    // that current address.
    expect(data.invitations).toHaveLength(4);
    const accepted = data.invitations.find((i) => i.status === 'accepted');
    expect(accepted?.teacher).toBe('Inv inviter');
    expect(accepted?.nameTheyUsed).toBe('Sam Typo');
    expect(data.invitations.find((i) => i.status === 'declined')?.teacher).toBe('Inv blocker');
    // Withholding delivery withholds the email, not the record: the decoy is
    // a name someone guessed at this address, so Art. 15 owes it to them.
    // Matched on the teacher, not on `status === 'pending'` — two fixtures
    // are pending now, and `find` would have picked between them arbitrarily.
    expect(data.invitations.find((i) => i.teacher === 'Inv decoy')?.nameTheyUsed)
      .toBe('Sammie Guess');

    expect(data.blockedTeachers).toHaveLength(1);
    expect(data.blockedTeachers[0]?.teacher).toBe('Inv blocker');
  });

  it('erasing a student anonymises the invitations that name them', async () => {
    await deleteStudentAccount(prisma, studentId);

    // Excluding the stranger row by id, not by `firstName: { not: 'A' }` —
    // that filter silently drops any future fixture whose name starts with
    // an A, turning an unexpected extra row into a false pass rather than a
    // failure.
    const allRows = await prisma.invitation.findMany({
      where: {
        teacherId: { in: [inviterId, blockerId, movedId, decoyId, staleMarkerId, legacyId] },
        id: { not: strangerInvitationId },
      },
      orderBy: { teacherId: 'asc' },
    });
    expect(allRows.map((r) => r.id).sort()).toEqual(
      [
        inviterInvitationId, blockerInvitationId, movedInvitationId, decoyInvitationId,
        staleMarkerInvitationId, legacyInvitationId,
      ].sort(),
    );

    // The three rows whose CURRENT `email` was still the subject's real
    // address at erasure time.
    const rows = allRows.filter(
      (r) => r.id !== movedInvitationId && r.id !== staleMarkerInvitationId,
    );
    expect(rows).toHaveLength(4);
    for (const row of rows) {
      expectAnonymizedInvitationValue(row.email, studentId);
      expect(row.firstName).toBe('Deleted');
      expect(row.lastName).toBe('Student');
      if (row.lastNotifiedEmail !== null) {
        expectAnonymizedInvitationValue(row.lastNotifiedEmail, studentId);
      }
    }
    // "One token, reused across every `Invitation` write below" (`gdpr.ts`'s
    // own comment on `anonymizedEmail`) as a tested property, not just spec
    // prose nothing here verifies. The `inviterId` row falls under the
    // second erasure statement, which writes `email` and `lastNotifiedEmail`
    // from that same local in one call, so the two columns agree if and only
    // if the reuse is real WITHIN that one statement — the next assertion
    // extends the proof ACROSS statements: `blockerId`'s row (written by the
    // first statement) against `inviterId`'s (the second), which only agree
    // if both calls shared the one token this erasure run minted.
    const inviterRow = rows.find((r) => r.teacherId === inviterId);
    const blockerRow = rows.find((r) => r.teacherId === blockerId);
    expect(inviterRow).toBeDefined();
    expect(blockerRow).toBeDefined();
    expect(inviterRow?.email).toBe(inviterRow?.lastNotifiedEmail);
    expect(blockerRow?.email).toBe(inviterRow?.email);

    // The teacher's own filing state is theirs, not the subject's: the
    // decline still stands as a tombstone and the acceptance still records
    // when it happened, and the decoy nobody ever answered is still
    // outstanding. Scrubbing those would rewrite the teacher's history, and
    // the CHECK constraint binding `respondedAt` to `status` would reject a
    // half-done job anyway. `pending` being in that set is what makes the
    // loop above load-bearing for #520: an erasure narrowed to rows that were
    // answered — "leave outstanding invites alone" — would leave the decoy's
    // real address standing, and the other two subject-addressed rows cannot
    // catch that narrowing, since both were answered.
    // No `respondedAt` assertion beside this one: the CHECK above is a
    // biconditional (`("respondedAt" IS NULL) = (status = 'pending')`), so
    // given these statuses the database already entails every `respondedAt`
    // this test could assert, and such an assertion could not fail.
    expect(rows.map((r) => r.status).sort())
      .toEqual(['accepted', 'declined', 'pending', 'pending']);
    expect(rows.some((r) => isAnonymizedInvitationValue(r.lastNotifiedEmail, studentId))).toBe(true);

    // #520 decided that the rename the loop above pins is accepted rather
    // than closed: it is observable to a teacher watching a guessed address,
    // and every alternative leaves an erased person's plaintext address on a
    // row that teacher reads forever. `docs/data-model.md`'s
    // Invitation-erasure paragraph owns that reasoning. What is added here is
    // the one property nothing pinned before — that the erasure does not
    // launder the delivery marker on its way past. `docs/data-model.md`'s
    // `delivered` row claims `deleteStudentAccount` never writes this column;
    // a row that came out `true` would read as genuinely delivered to every
    // future writer scoping on it, quietly converting a decoy into one.
    // Only the `inviterId` row is `true` — it is the one fixture here that
    // was neither blocked, re-addressed, nor planted at a guessed address.
    expect(allRows.filter((r) => !r.delivered).map((r) => r.id).sort())
      .toEqual(
        [decoyInvitationId, blockerInvitationId, movedInvitationId, staleMarkerInvitationId].sort(),
      );

    // The `movedId` fixture: its CURRENT `email` had already moved off the
    // subject's address before erasure ran (the beforeAll `update` above,
    // simulating a `PUT /api/invitations/[id]` typo correction made while
    // the row was still `pending`, before the invitee accepted at the new
    // address — #500 refuses that same edit once a row is `accepted`), so
    // it was never the subject's address AT ERASURE TIME — the first two
    // erasure statements in `gdpr.ts` match on that CURRENT `email` and so
    // leave this row's identity columns untouched, which the next two
    // assertions pin. Only `lastNotifiedEmail`, which still held the
    // subject's real address, is reached — by the third, marker-keyed
    // statement `gdpr.ts` adds for exactly this gap.
    const moved = allRows.find((r) => r.id === movedInvitationId);
    expect(moved?.email).toBe(movedAwayEmail);
    expect(moved?.firstName).toBe('Mo');
    expectAnonymizedInvitationValue(moved?.lastNotifiedEmail ?? null, studentId);

    // The third leg of the cross-statement proof above: the third erasure
    // statement (marker-keyed, reaching only `lastNotifiedEmail`) writes the
    // same shared token too.
    expect(moved?.lastNotifiedEmail).toBe(inviterRow?.email);

    // The same three assertions for the `staleMarkerId` row, which differs
    // from `movedId`'s only in still being `pending`. That difference is the
    // whole point: `movedId`'s row was answered, so it satisfies a narrowing
    // of the third statement to answered rows and cannot catch one. This row
    // is the tripwire for that narrowing — re-addressing is a `pending`-row
    // action, so it is also the commoner shape of the two.
    const staleMarkerRow = allRows.find((r) => r.id === staleMarkerInvitationId);
    expect(staleMarkerRow?.email).toBe(staleMarkerAwayEmail);
    expect(staleMarkerRow?.firstName).toBe('Stale');
    expectAnonymizedInvitationValue(staleMarkerRow?.lastNotifiedEmail ?? null, studentId);
    expect(staleMarkerRow?.lastNotifiedEmail).toBe(inviterRow?.email);

    // Deliberately untouched: #171 decided erasure keeps a student's
    // refusals, and this pins it — `docs/data-model.md` (TeacherBlock) has
    // why.
    const block = await prisma.teacherBlock.findFirst({ where: { teacherId: blockerId } });
    expect(block?.email).toBe(email);
  });

  it('erasing a teacher deletes the contacts they typed about other people', async () => {
    expect(await prisma.invitation.count({ where: { teacherId: blockerId } })).toBe(2);

    await deleteTeacherAccount(prisma, blockerId);

    expect(await prisma.invitation.count({ where: { teacherId: blockerId } })).toBe(0);
    expect(
      await prisma.invitation.findUnique({ where: { id: strangerInvitationId } }),
    ).toBeNull();
    // The other teacher's contacts are none of this erasure's business.
    expect(await prisma.invitation.count({ where: { teacherId: inviterId } })).toBe(1);
  });

  it('two erasures anonymise Invitation rows to different tokens', async () => {
    // Self-contained: the shared `studentId`/`inviterId` fixtures above are
    // already erased by this point, and a second `deleteStudentAccount` call
    // on the same student reports already-erased rather than performing it.
    // Proving the token isn't a second deterministic derivation (e.g.
    // accidentally hashing something else student-identifying, which would
    // just move the oracle rather than close it) needs two genuinely
    // independent erasures.
    const pairSuffix = `${suffix}-pair`;
    const teacher = await mkTeacher('pair');
    const makeErasedSubject = async (label: string) => {
      const subjectEmail = `${pairSuffix}-${label}@test.local`;
      const student = await prisma.student.create({
        data: {
          firstName: label, lastName: 'Subject', email: subjectEmail,
          claimedAt: new Date(), account: { create: { email: subjectEmail } },
        },
        select: { id: true, accountId: true },
      });
      const invitation = await prisma.invitation.create({
        data: { teacherId: teacher.id, email: subjectEmail, firstName: label, lastName: 'Guess' },
        select: { id: true },
      });
      await deleteStudentAccount(prisma, student.id);
      return { student, invitationId: invitation.id };
    };

    const a = await makeErasedSubject('a');
    const b = await makeErasedSubject('b');

    const rowA = await prisma.invitation.findUniqueOrThrow({ where: { id: a.invitationId } });
    const rowB = await prisma.invitation.findUniqueOrThrow({ where: { id: b.invitationId } });
    expectAnonymizedInvitationValue(rowA.email, a.student.id);
    expectAnonymizedInvitationValue(rowB.email, b.student.id);
    expect(rowA.email).not.toBe(rowB.email);

    await prisma.teacher.deleteMany({ where: { id: teacher.id } });
    await prisma.student.deleteMany({ where: { id: { in: [a.student.id, b.student.id] } } });
    await prisma.account.deleteMany({
      where: { id: { in: [teacher.accountId, a.student.accountId!, b.student.accountId!] } },
    });
  });
});

describe('exportStudentData filters blocks by profile creation (#171)', () => {
  const prisma = createPrismaClient();
  const suffix = `gdpr-export-block-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const email = `${suffix}@test.local`;
  let teacherId: string;
  let teacherAccountId: string;
  const studentIds: string[] = [];
  const accountIds: string[] = [];

  afterAll(async () => {
    await prisma.teacherBlock.deleteMany({ where: { teacherId } });
    await prisma.teacher.deleteMany({ where: { id: teacherId } });
    await prisma.student.deleteMany({ where: { id: { in: studentIds } } });
    await prisma.account.deleteMany({ where: { id: { in: [teacherAccountId, ...accountIds] } } });
    await prisma.$disconnect();
  });

  it('does not list a block an erased profile left behind, on a new profile at the same address', async () => {
    const teacher = await prisma.teacher.create({
      data: {
        firstName: 'Export', lastName: 'Teacher', email: `${suffix}-teacher@test.local`,
        account: { create: { email: `${suffix}-teacher@test.local` } },
        bio: '#171 export-filter fixture', pageSlug: suffix,
      },
      select: { id: true, accountId: true },
    });
    teacherId = teacher.id;
    teacherAccountId = teacher.accountId;

    const firstAccount = await prisma.account.create({ data: { email } });
    const firstStudent = await prisma.student.create({
      data: {
        firstName: 'First', lastName: 'Student', email,
        claimedAt: new Date(), accountId: firstAccount.id,
      },
      select: { id: true },
    });
    studentIds.push(firstStudent.id);
    accountIds.push(firstAccount.id);

    await prisma.teacherBlock.create({ data: { teacherId, email } });

    await deleteStudentAccount(prisma, firstStudent.id);

    // The block is what survives the erasure — assert it, or a regression
    // that deleted the row along with the profile would pass the export
    // assertion below for the wrong reason.
    const survived = await prisma.teacherBlock.findUnique({
      where: { teacherId_email: { teacherId, email } },
      select: { id: true },
    });
    expect(survived).not.toBeNull();

    // A new profile arrives on the same address — the erasure freed it.
    const secondAccount = await prisma.account.create({ data: { email } });
    const secondStudent = await prisma.student.create({
      data: {
        firstName: 'Second', lastName: 'Student', email,
        claimedAt: new Date(), accountId: secondAccount.id,
      },
      select: { id: true },
    });
    studentIds.push(secondStudent.id);
    accountIds.push(secondAccount.id);

    const data = await exportStudentData(prisma, secondStudent.id);
    expect(data.blockedTeachers).toEqual([]);
  });
});

// #174. `deleteTeacherAccount` cancels through a compare-and-swap — the
// `tx.calendarEntry.updateMany` in its loop, guarded by `cancelledAt: null`
// AND a `status` still in `CANCELLABLE_STATUSES` — and this block pins what
// happens when that guard does NOT match the class it is handed: a warn and
// a skip of the whole per-class body, never a silent cancel and never a
// half-applied one (the waitlist close and the notifications below the CAS
// must not run either).
//
// Constructed directly, not raced. Since #367 the pre-lock runs before the
// read and the read is scoped to the ids that lock returned, so the timing
// window the earlier version of this test reproduced is gone. The test below
// manufactures the disagreement instead: `lockClassRowsOrdered` is mocked to
// hand back the id of a `completed` class, which its real predicate would
// never have matched. Which disagreements can still arise for real is argued
// at the CAS itself in `gdpr.ts`, and summarised at the mock below.
describe('deleteTeacherAccount cancels by compare-and-swap (#174)', () => {
  const prisma = createPrismaClient();
  const suffix = `gdpr-cas-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  let teacherId: string;
  let accountId: string;
  let roomId: string;
  let teacherRoomId: string;
  let registeredStudentId: string;
  let waitingStudentId: string;
  let spentStudentId: string;

  beforeAll(async () => {
    const teacher = await prisma.teacher.create({
      data: {
        firstName: 'Cas',
        lastName: 'Teacher',
        email: `${suffix}@test.local`,
        account: { create: { email: `${suffix}@test.local` } },
        bio: 'CAS erasure fixture',
        pageSlug: suffix,
      },
      select: { id: true, accountId: true },
    });
    teacherId = teacher.id;
    accountId = teacher.accountId;

    const room = await prisma.room.create({
      data: {
        venueName: 'CAS Studio',
        address: `${suffix} St`,
        city: 'Amsterdam',
        postcode: '1234CD',
        floor: '1',
        roomName: 'Main',
        maxCapacity: 20,
        createdById: teacherId,
      },
      select: { id: true },
    });
    roomId = room.id;

    const teacherRoom = await prisma.teacherRoom.create({
      data: { teacherId, roomId, capacityOverride: 15, rentalRate: 30 },
      select: { id: true },
    });
    teacherRoomId = teacherRoom.id;

    // Shared students, each named for the role it plays. The first two exist
    // so that a skip which is real (the class row untouched) can be told apart
    // from one that is only half-applied (the row untouched but the
    // waitlist/notification side effects below the CAS still ran). The third
    // holds a spent waitlist entry, which is what stops the mixed-status test
    // below from having to borrow a student whose name says otherwise.
    const registered = await prisma.student.create({
      data: { firstName: 'Cas', lastName: 'Registered', email: `${suffix}-registered@test.local`, incomeTier: 2 },
      select: { id: true },
    });
    registeredStudentId = registered.id;
    const waiting = await prisma.student.create({
      data: { firstName: 'Cas', lastName: 'Waiting', email: `${suffix}-waiting@test.local`, incomeTier: 2 },
      select: { id: true },
    });
    waitingStudentId = waiting.id;
    const spent = await prisma.student.create({
      data: { firstName: 'Cas', lastName: 'Spent', email: `${suffix}-spent@test.local`, incomeTier: 2 },
      select: { id: true },
    });
    spentStudentId = spent.id;
  });

  afterAll(async () => {
    await prisma.notification.deleteMany({
      where: { recipientId: { in: [registeredStudentId, waitingStudentId, spentStudentId] } },
    });
    await prisma.waitlistEntry.deleteMany({
      where: { studentId: { in: [registeredStudentId, waitingStudentId, spentStudentId] } },
    });
    await prisma.registration.deleteMany({
      where: { studentId: { in: [registeredStudentId, waitingStudentId, spentStudentId] } },
    });
    await prisma.calendarEntry.deleteMany({ where: { teacherId } });
    await prisma.student.deleteMany({
      where: { id: { in: [registeredStudentId, waitingStudentId, spentStudentId] } },
    });
    await prisma.teacherRoom.deleteMany({ where: { teacherId } });
    await prisma.room.delete({ where: { id: roomId } });
    await prisma.teacher.delete({ where: { id: teacherId } });
    await prisma.account.deleteMany({ where: { id: accountId } });
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    // The first test in this block already runs `deleteTeacherAccount` to
    // completion on this same shared `teacherId` (`beforeAll`), which sets
    // `deletedAt`. A second erasure of an already-erased teacher reports
    // already-erased rather than performing it (see this function's tail) —
    // a different, unrelated outcome from the one a later test in this block
    // exercises — so this restores the row to live before erasing it again.
    // Restoring `email` off its `@deleted.invalid` value is load-bearing
    // too, and for a different reason: the `teacherEmailWhenDiagnosticRan`
    // assertion in the CAS-skip test below only proves the read ran
    // post-commit because it starts from a non-`@deleted.invalid` address —
    // left at the first test's stale `deleted-<id>@deleted.invalid`, that
    // assertion would match trivially even if the diagnostic read ran
    // pre-commit, inside the transaction. Harmless before the first test
    // too: the teacher already starts live from `beforeAll`, so this resets
    // it to the same live state.
    await prisma.teacher.update({
      where: { id: teacherId },
      data: {
        email: `${suffix}@test.local`,
        firstName: 'Cas',
        lastName: 'Teacher',
        bio: 'CAS erasure fixture',
        pageSlug: suffix,
        deletedAt: null,
      },
    });
  });

  it('warns and skips when a locked id turns out not to be cancellable', async () => {
    const cls = await createClassFixture(prisma, {
      teacherId,
      teacherRoomId,
      classType: 'CAS class',
      date: new Date('2026-06-01'),
      startTime: hhmmToTime('09:00'),
      durationMinutes: 60,
      roomCost: 20,
      minRate: 15,
      targetRate: 25,
      minStudents: 1,
      maxStudents: 10,
      status: 'completed',
    });
    const classId = cls.id;

    await prisma.registration.create({
      data: { classId, studentId: registeredStudentId, status: 'registered', tierAtBooking: 2 },
    });
    await prisma.waitlistEntry.create({
      data: { classId, studentId: waitingStudentId, position: 1, status: 'waiting' },
    });

    const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    onTestFinished(() => warn.mockRestore());

    // The COMPLETED shape of the disagreement, and only that shape: the
    // fixture is `completed`, so it is the CAS's status conjunct that
    // fails while its `cancelledAt: null` one still holds.
    //
    // Staged, not raced, and it could not be raced -- since #367 a
    // concurrent completion cannot produce this for real either, because
    // `completeClass` takes the same `Class` row lock and so queues behind
    // this transaction's hold. Mocking `lockClassRowsOrdered` to hand back
    // an id its real predicate would never match is the only way in.
    //
    // The CANCELLED shape -- a cancellable status with `cancelledAt`
    // already set -- fails the OTHER conjunct, is still reachable for real,
    // and has its own test in the describe below.
    const original = dbLocks.lockClassRowsOrdered;
    const spy = vi
      .spyOn(dbLocks, 'lockClassRowsOrdered')
      .mockImplementation(async (tx, source) => {
        const ids = await original(tx, source);
        return source.entries === true ? [...ids, classId] : ids;
      });
    onTestFinished(() => spy.mockRestore());

    await deleteTeacherAccount(prisma, teacherId);

    const after = await prisma.class.findUniqueOrThrow({
      where: { id: classId },
      include: { calendarEntry: true },
    });
    expect(after.status).toBe('completed');
    expect(after.calendarEntry.cancelledAt).toBeNull();

    const waitlistEntry = await prisma.waitlistEntry.findUniqueOrThrow({
      where: { classId_studentId: { classId, studentId: waitingStudentId } },
    });
    expect(waitlistEntry.status).toBe('waiting');
    const cancelledNotice = await prisma.notification.findFirst({
      where: {
        recipientType: 'student',
        recipientId: registeredStudentId,
        type: 'class_cancelled',
        relatedClassId: classId,
      },
    });
    expect(cancelledNotice).toBeNull();

    const teacher = await prisma.teacher.findUniqueOrThrow({ where: { id: teacherId } });
    expect(teacher.email).toMatch(/@deleted\.invalid$/);

    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        classId,
        observedStatus: 'completed',
        // Live and never cancelled — this reads the entry's own
        // `cancelledAt` column directly, which is already `null` (#407
        // item 3). The `?? null` FALLBACK itself only substitutes when
        // `observed` is missing entirely — that branch is the row-deleted
        // test below.
        observedCancelledAt: null,
        waitingEntriesLeft: 1,
      }),
      expect.stringContaining('cancel CAS matched nothing'),
    );
  });

  it('reports row-deleted when the class row is gone by the time the diagnostic reads it', async () => {
    // Completed and ineligible, exactly like the sibling test above. The
    // mechanism this test adds is deleting the row for real between commit
    // and the diagnostic read, so `observed` comes back `null` rather than
    // throwing. `row-deleted` is the `?? 'row-deleted'` fallback's own
    // branch, reachable since #242 moved this read after the transaction's
    // locks release (#407 item 1).
    const cls = await createClassFixture(prisma, {
      teacherId,
      teacherRoomId,
      classType: 'row-deleted class',
      date: new Date('2026-06-03'),
      startTime: hhmmToTime('09:00'),
      durationMinutes: 60,
      roomCost: 20,
      minRate: 15,
      targetRate: 25,
      minStudents: 1,
      maxStudents: 10,
      status: 'completed',
    });
    const classId = cls.id;
    const calendarEntryId = cls.calendarEntry.id;

    await prisma.waitlistEntry.create({
      data: { classId, studentId: waitingStudentId, position: 1, status: 'waiting' },
    });

    const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    onTestFinished(() => warn.mockRestore());

    const original = dbLocks.lockClassRowsOrdered;
    const spy = vi
      .spyOn(dbLocks, 'lockClassRowsOrdered')
      .mockImplementation(async (tx, source) => {
        const ids = await original(tx, source);
        return source.entries === true ? [...ids, classId] : ids;
      });
    onTestFinished(() => spy.mockRestore());

    // Deletes the row for real, inside the diagnostic's own `findUnique`
    // call, then lets the real query run — it returns a genuine `null`,
    // not a mocked one. `docs/data-model.md`'s "deleting the entry
    // cascades to the child" note covers the `Class` row; `WaitlistEntry`
    // is a second, separate `onDelete: Cascade` in `prisma/schema.prisma`,
    // so the residual queue this row held is gone with it too, and
    // `waitingEntriesLeft` below is 0 for that reason, not because the
    // count read failed.
    const rowDeleting = prisma.$extends({
      query: {
        class: {
          async findUnique({ args, query }) {
            if ((args.where as { id?: string }).id !== classId) return query(args);
            await prisma.calendarEntry.delete({ where: { id: calendarEntryId } });
            return query(args);
          },
        },
      },
    }) as unknown as PrismaClient;

    await expect(deleteTeacherAccount(rowDeleting, teacherId)).resolves.toEqual({ erased: true });

    const teacher = await prisma.teacher.findUniqueOrThrow({ where: { id: teacherId } });
    expect(teacher.email).toMatch(/@deleted\.invalid$/);

    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        classId,
        observedStatus: 'row-deleted',
        // The actual `?? null` fallback branch: `observed` is missing
        // entirely here, so this is the substituted default, not a real
        // column read (contrast the sibling test above, which reads a
        // live entry's own `cancelledAt`).
        observedCancelledAt: null,
        waitingEntriesLeft: 0,
      }),
      expect.stringContaining('cancel CAS matched nothing'),
    );
  });

  it('reports a CAS skip after commit, so a failing diagnostic cannot roll the erasure back', async () => {
    // `completed` directly, not raced there: since #367 the pre-lock takes
    // the `Class` row before this transaction reads it at all, so a
    // concurrent `completeClass` can no longer land between an unlocked read
    // and the CAS — it queues behind the hold instead (see the sibling
    // test's own comment above). Getting a CAS miss into this test therefore
    // needs the same injection the sibling uses: create the row already
    // ineligible and hand its id back from `lockClassRowsOrdered` anyway.
    const cls = await createClassFixture(prisma, {
      teacherId,
      teacherRoomId,
      classType: 'diagnostic class',
      date: new Date('2026-06-02'),
      startTime: hhmmToTime('09:00'),
      durationMinutes: 60,
      roomCost: 20,
      minRate: 15,
      targetRate: 25,
      minStudents: 1,
      maxStudents: 10,
      status: 'completed',
    });
    const classId = cls.id;

    await prisma.waitlistEntry.create({
      data: { classId, studentId: waitingStudentId, position: 1, status: 'waiting' },
    });

    const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    onTestFinished(() => warn.mockRestore());

    // Same mock the sibling test above uses, for the same reason: the real
    // predicate would never match an already-`completed` row, so the only
    // way to land it in `upcoming` is to hand its id back alongside the
    // genuinely-locked ones.
    const originalLock = dbLocks.lockClassRowsOrdered;
    const lockSpy = vi
      .spyOn(dbLocks, 'lockClassRowsOrdered')
      .mockImplementation(async (tx, source) => {
        const ids = await originalLock(tx, source);
        return source.entries === true ? [...ids, classId] : ids;
      });
    onTestFinished(() => lockSpy.mockRestore());

    // What the diagnostic read saw of the teacher row when it ran. Read via
    // `prisma`, never `tx` — the erasure's own transaction handle — so a
    // plain SELECT under READ COMMITTED never blocks on the erasure's row
    // lock and never sees its uncommitted write. It returns the last
    // COMMITTED version. So
    // an anonymized email here means the diagnostic ran AFTER the commit,
    // which is the whole of what #242 changes. Inside the transaction it
    // would read the original address: the erasure's own
    // `teacher.updateMany` is the last statement in that transaction, well
    // after this loop.
    let teacherEmailWhenDiagnosticRan: string | null = null;

    const failing = prisma.$extends({
      query: {
        class: {
          async findUnique({ args, query }) {
            if ((args.where as { id?: string }).id !== classId) return query(args);
            const teacher = await prisma.teacher.findUniqueOrThrow({
              where: { id: teacherId },
              select: { email: true },
            });
            teacherEmailWhenDiagnosticRan = teacher.email;
            throw new Error('injected: diagnostic status read failed');
          },
        },
        waitlistEntry: {
          async count({ args, query }) {
            if ((args.where as { classId?: string } | undefined)?.classId !== classId) {
              return query(args);
            }
            throw new Error('injected: diagnostic waitlist count failed');
          },
        },
      },
    }) as unknown as PrismaClient;

    // Precondition for the assertion below: if `beforeEach`'s `email`
    // restore is ever trimmed as apparently-redundant cleanup, this is what
    // catches it — without it, `teacherEmailWhenDiagnosticRan` would match
    // `/@deleted\.invalid$/` vacuously against the SIBLING test's stale
    // address, even if this diagnostic read ran pre-commit.
    const before = await prisma.teacher.findUniqueOrThrow({
      where: { id: teacherId },
      select: { email: true },
    });
    expect(before.email).not.toMatch(/@deleted\.invalid$/);

    // Resolves. A diagnostic that can reject the erasure is the defect.
    await expect(deleteTeacherAccount(failing, teacherId)).resolves.toEqual({ erased: true });

    // The erasure committed.
    const teacher = await prisma.teacher.findUniqueOrThrow({ where: { id: teacherId } });
    expect(teacher.email).toMatch(/@deleted\.invalid$/);

    // And it had ALREADY committed when the diagnostic ran — the property
    // `.catch()` alone cannot deliver, because a caught statement error still
    // leaves a Postgres transaction poisoned (docs/lock-order.md).
    expect(teacherEmailWhenDiagnosticRan).toMatch(/@deleted\.invalid$/);

    // Both sentinels fired, and "could not look" stays distinct from "it was
    // gone" (`row-deleted`) and from "not cancelled" (`null`).
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        classId,
        observedStatus: 'unknown',
        observedCancelledAt: 'unknown',
        waitingEntriesLeft: -1,
      }),
      expect.stringContaining('cancel CAS matched nothing'),
    );

    // The skip was real: the class kept the status it was created with, and
    // its queue was not closed.
    const after = await prisma.class.findUniqueOrThrow({ where: { id: classId } });
    expect(after.status).toBe('completed');
    const entry = await prisma.waitlistEntry.findUniqueOrThrow({
      where: { classId_studentId: { classId, studentId: waitingStudentId } },
    });
    expect(entry.status).toBe('waiting');
  });

  it('keeps a real waitlist count even when the status read fails on its own', async () => {
    const cls = await createClassFixture(prisma, {
      teacherId,
      teacherRoomId,
      classType: 'mixed diagnostic class',
      date: new Date('2026-06-04'),
      startTime: hhmmToTime('09:00'),
      durationMinutes: 60,
      roomCost: 20,
      minRate: 15,
      targetRate: 25,
      minStudents: 1,
      maxStudents: 10,
      status: 'completed',
    });
    const classId = cls.id;

    await prisma.waitlistEntry.create({
      data: { classId, studentId: waitingStudentId, position: 1, status: 'waiting' },
    });

    const originalLock = dbLocks.lockClassRowsOrdered;
    const lockSpy = vi
      .spyOn(dbLocks, 'lockClassRowsOrdered')
      .mockImplementation(async (tx, source) => {
        const ids = await originalLock(tx, source);
        return source.entries === true ? [...ids, classId] : ids;
      });
    onTestFinished(() => lockSpy.mockRestore());

    const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    onTestFinished(() => warn.mockRestore());

    // Only the STATUS read is injected to fail — the count read is real.
    // Proves the two reads' guards are independent: a
    // `Promise.all([...]).catch(...)` refactor of the post-commit loop
    // would blank BOTH values out whenever EITHER read fails, discarding a
    // genuine residual count exactly when an operator needs it most.
    const halfFailing = prisma.$extends({
      query: {
        class: {
          async findUnique({ args, query }) {
            if ((args.where as { id?: string }).id !== classId) return query(args);
            throw new Error('injected: status read failed');
          },
        },
      },
    }) as unknown as PrismaClient;

    await expect(deleteTeacherAccount(halfFailing, teacherId)).resolves.toEqual({ erased: true });

    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        classId,
        observedStatus: 'unknown',
        observedCancelledAt: 'unknown',
        waitingEntriesLeft: 1,
      }),
      expect.stringContaining('cancel CAS matched nothing'),
    );
  });

  it('a diagnostic loop failure does not fail the already-committed erasure', async () => {
    const cls = await createClassFixture(prisma, {
      teacherId,
      teacherRoomId,
      classType: 'diagnostic loop class',
      date: new Date('2026-06-05'),
      startTime: hhmmToTime('09:00'),
      durationMinutes: 60,
      roomCost: 20,
      minRate: 15,
      targetRate: 25,
      minStudents: 1,
      maxStudents: 10,
      status: 'completed',
    });
    const classId = cls.id;

    const originalLock = dbLocks.lockClassRowsOrdered;
    const lockSpy = vi
      .spyOn(dbLocks, 'lockClassRowsOrdered')
      .mockImplementation(async (tx, source) => {
        const ids = await originalLock(tx, source);
        return source.entries === true ? [...ids, classId] : ids;
      });
    onTestFinished(() => lockSpy.mockRestore());

    // `log.warn` is the one unguarded statement left in the post-commit
    // loop after item 4's fix — both reads guard themselves with their own
    // `.catch()`. This proves the loop's OWN try/catch is the backstop, not
    // the individual reads' guards, which never fire in this test.
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {
      throw new Error('injected: log.warn failed');
    });
    onTestFinished(() => warn.mockRestore());
    const error = vi.spyOn(log, 'error').mockImplementation(() => undefined);
    onTestFinished(() => error.mockRestore());

    await expect(deleteTeacherAccount(prisma, teacherId)).resolves.toEqual({ erased: true });

    const teacher = await prisma.teacher.findUniqueOrThrow({ where: { id: teacherId } });
    expect(teacher.email).toMatch(/@deleted\.invalid$/);

    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ teacherId, classId }),
      expect.stringContaining('post-commit skip diagnostic failed'),
    );
  });

  it('does not log a skip diagnostic for a class it collected before the erasure itself rolled back', async () => {
    // Same injection as the sibling tests above: the real predicate would
    // never match an already-`completed` row, so its id is only in
    // `upcoming` because the lock mock hands it back anyway.
    const cls = await createClassFixture(prisma, {
      teacherId,
      teacherRoomId,
      classType: 'rollback diagnostic class',
      date: new Date('2026-06-06'),
      startTime: hhmmToTime('09:00'),
      durationMinutes: 60,
      roomCost: 20,
      minRate: 15,
      targetRate: 25,
      minStudents: 1,
      maxStudents: 10,
      status: 'completed',
    });
    const classId = cls.id;

    const original = dbLocks.lockClassRowsOrdered;
    const spy = vi
      .spyOn(dbLocks, 'lockClassRowsOrdered')
      .mockImplementation(async (tx, source) => {
        const ids = await original(tx, source);
        return source.entries === true ? [...ids, classId] : ids;
      });
    onTestFinished(() => spy.mockRestore());

    // A prior test's own successful erasure already anonymized this
    // account's email — reset it to a live value first, so the assertion
    // below can tell "survived" from "was already anonymized regardless".
    await prisma.account.update({ where: { id: accountId }, data: { email: `${suffix}@test.local` } });

    // Stages the losing half of a concurrent double-erasure directly,
    // rather than actually racing two calls: soft-delete the teacher up
    // front, so THIS SAME transaction attempt both collects the class
    // above as a skip AND then fails its own `teacher.updateMany` CAS
    // (`erased.count === 0`) — the shape #407 item 2 names.
    await prisma.teacher.update({ where: { id: teacherId }, data: { deletedAt: new Date() } });

    const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    onTestFinished(() => warn.mockRestore());

    const outcome = await deleteTeacherAccount(prisma, teacherId);
    expect(outcome).toEqual({ erased: false, reason: 'already-erased' });

    // A genuine rollback observation, not an inference: no live student
    // profile shares this account, so the transaction's own
    // `tx.account.update` anonymizing the email runs — and succeeds —
    // before the final CAS that aborts it. A live email here means that
    // write was undone, not merely that it never ran.
    const account = await prisma.account.findUniqueOrThrow({ where: { id: accountId } });
    expect(account.email).toBe(`${suffix}@test.local`);

    // Sanity check, not a rollback proof by itself: the sibling tests
    // above show this same fixture's `completed` status makes its CAS
    // report `count: 0` even when the erasure commits normally, so this
    // check alone can't distinguish a rollback from a commit.
    const after = await prisma.class.findUniqueOrThrow({
      where: { id: classId },
      include: { calendarEntry: true },
    });
    expect(after.status).toBe('completed');
    expect(after.calendarEntry.cancelledAt).toBeNull();

    // The sibling tests above use this same injection with a POSITIVE
    // warn assertion, so a broken injection (nothing collected as a skip)
    // fails those loudly first — this negative assertion is not this
    // branch's only guard against a vacuous pass.
    expect(warn).not.toHaveBeenCalledWith(
      expect.objectContaining({ classId }),
      expect.stringContaining('cancel CAS matched nothing'),
    );
  });

  /**
   * `waitingEntriesLeft` counts the `waiting` entries, not the queue's history.
   *
   * A queue that is entirely `waiting` cannot tell those apart — against one
   * the count's `status` filter is a no-op — so this stages a queue with both
   * a live head and a spent entry. That is the difference between a residual
   * an operator still has to clean up and one that is already gone.
   *
   * Two students because `WaitlistEntry` is unique on `(classId, studentId)`,
   * so one class cannot hold two entries for the same student. Both rows
   * survive the erasure — a skipped class `continue`s before the waitlist
   * sweep, so nothing on this path closes or deletes the queue. The one
   * `waiting` row left standing is the residual the diagnostic reports; the
   * `removed` one is not.
   *
   * The class is `completed`, which the real predicate would never hand back as
   * cancellable — it reaches the skip path only because the
   * `lockClassRowsOrdered` mock below appends its id, the same injection the
   * sibling tests in this block use.
   */
  it('counts only the waiting entries, not a queue that already moved on', async () => {
    const cls = await createClassFixture(prisma, {
      teacherId,
      teacherRoomId,
      classType: 'mixed waitlist class',
      date: new Date('2026-06-07'),
      startTime: hhmmToTime('09:00'),
      durationMinutes: 60,
      roomCost: 20,
      minRate: 15,
      targetRate: 25,
      minStudents: 1,
      maxStudents: 10,
      status: 'completed',
    });
    const classId = cls.id;

    await prisma.waitlistEntry.create({
      data: { classId, studentId: waitingStudentId, position: 1, status: 'waiting' },
    });
    // The row that makes this test bite. `removed` is a spent entry: nobody is
    // owed anything for it, so counting it would report a residual that is not
    // there.
    await prisma.waitlistEntry.create({
      data: { classId, studentId: spentStudentId, position: 2, status: 'removed' },
    });

    const original = dbLocks.lockClassRowsOrdered;
    const spy = vi
      .spyOn(dbLocks, 'lockClassRowsOrdered')
      .mockImplementation(async (tx, source) => {
        const ids = await original(tx, source);
        return source.entries === true ? [...ids, classId] : ids;
      });
    onTestFinished(() => spy.mockRestore());

    const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    onTestFinished(() => warn.mockRestore());

    await deleteTeacherAccount(prisma, teacherId);

    // The staged mix, asserted as a mix rather than as a total. A total of 2
    // would still hold if someone flipped the spent row to `waiting` — and then
    // `waitingEntriesLeft` reads 2, the expectation below gets rebaselined to
    // 2, and the `status` filter goes unexercised with nothing red.
    // Pinning both statuses reddens on that edit as well as on a deleted row.
    // Nothing on this path DELETES a waitlist row; that the queue was not
    // CLOSED is what `waitingEntriesLeft: 1` rules out, since the sweep this
    // skip bypasses would leave 0.
    const staged = await prisma.waitlistEntry.findMany({
      where: { classId },
      select: { status: true },
    });
    expect(staged.map((e) => e.status).sort()).toEqual(['removed', 'waiting']);

    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ classId, waitingEntriesLeft: 1 }),
      expect.stringContaining('cancel CAS matched nothing'),
    );
  });
});

/**
 * The CAS's OTHER conjunct, which the describe above does not reach: a
 * cancellable status with `cancelledAt` already set, so it is
 * `cancelledAt: null` that refuses and the status check that passes.
 *
 * This is the one cause of a lock/CAS disagreement that is still reachable
 * for real. The pre-lock is `FOR UPDATE OF c` — the `Class` row only — while
 * its `e."cancelledAt" IS NULL` conjunct reads the JOINED, unlocked
 * `CalendarEntry`, and `EvalPlanQual` re-fetches locked rows only. A
 * canceller that takes `Class` first and then writes the entry (`POST
 * /api/classes/[id]/cancel`, the canonical order) can therefore commit while
 * the pre-lock is still WAITING on the class row, leaving the entry half of
 * the predicate evaluated against a pre-wait snapshot. `gdpr.ts` argues that
 * at the CAS itself; `docs/lock-order.md` records the same mechanism for
 * `transitionClass`.
 *
 * Staged rather than raced all the same: winning that wait on purpose means
 * stalling a statement mid-flight inside Postgres, which a test cannot do.
 * So the entry is cancelled up front and its id injected into the lock set,
 * the same mock the describe above uses. What that leaves worth asserting is
 * the CAS's handling — a warn that names `cancelledAt` as the cause, a skip,
 * and an entry still carrying the canceller's own timestamp.
 *
 * Its own fixtures, not the describe above's: `deleteTeacherAccount`
 * soft-deletes the teacher it erases, so a second erasure of the same one
 * reports already-erased rather than erasing again.
 */
describe('deleteTeacherAccount cancel CAS loses to a concurrent cancellation (#367)', () => {
  const prisma = createPrismaClient();
  const suffix = `gdpr-cas-cancelled-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  let teacherId: string;
  let accountId: string;
  let roomId: string;
  let teacherRoomId: string;

  beforeAll(async () => {
    const teacher = await prisma.teacher.create({
      data: {
        firstName: 'CasCancel',
        lastName: 'Teacher',
        email: `${suffix}@test.local`,
        account: { create: { email: `${suffix}@test.local` } },
        bio: 'CAS cancellation fixture',
        pageSlug: suffix,
      },
      select: { id: true, accountId: true },
    });
    teacherId = teacher.id;
    accountId = teacher.accountId;

    const room = await prisma.room.create({
      data: {
        venueName: 'CAS Cancel Studio',
        address: `${suffix} St`,
        city: 'Amsterdam',
        postcode: '1234CE',
        floor: '1',
        roomName: 'Main',
        maxCapacity: 20,
        createdById: teacherId,
      },
      select: { id: true },
    });
    roomId = room.id;

    const teacherRoom = await prisma.teacherRoom.create({
      data: { teacherId, roomId, capacityOverride: 15, rentalRate: 30 },
      select: { id: true },
    });
    teacherRoomId = teacherRoom.id;
  });

  afterAll(async () => {
    await prisma.calendarEntry.deleteMany({ where: { teacherId } });
    await prisma.teacherRoom.deleteMany({ where: { teacherId } });
    await prisma.room.deleteMany({ where: { id: roomId } });
    await prisma.teacher.deleteMany({ where: { id: teacherId } });
    await prisma.account.deleteMany({ where: { id: accountId } });
    await prisma.$disconnect();
  });

  it('warns and skips when the entry was cancelled by a concurrent writer', async () => {
    const cls = await createClassFixture(prisma, {
      teacherId,
      teacherRoomId,
      classType: 'CAS cancelled class',
      date: new Date('2099-06-01'),
      startTime: hhmmToTime('09:00'),
      durationMinutes: 60,
      roomCost: 20,
      minRate: 15,
      targetRate: 25,
      minStudents: 1,
      maxStudents: 10,
      status: 'open',
    });
    const classId = cls.id;

    // What the concurrent canceller committed while the pre-lock waited.
    // A fixed instant, so the assertion below can tell "left alone" from
    // "re-cancelled with a fresh timestamp".
    const cancelledAt = new Date('2026-01-02T03:04:05.000Z');
    await prisma.calendarEntry.update({
      where: { id: cls.calendarEntry.id },
      data: { cancelledAt },
    });

    const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    onTestFinished(() => warn.mockRestore());

    // The real predicate excludes this id now (`e."cancelledAt" IS NULL`),
    // which is exactly the disagreement being staged: under the mechanism in
    // this describe's docblock the pre-lock would have returned it anyway,
    // off a snapshot taken before the canceller committed.
    const original = dbLocks.lockClassRowsOrdered;
    const spy = vi
      .spyOn(dbLocks, 'lockClassRowsOrdered')
      .mockImplementation(async (tx, source) => {
        const ids = await original(tx, source);
        return source.entries === true ? [...ids, classId] : ids;
      });
    onTestFinished(() => spy.mockRestore());

    await deleteTeacherAccount(prisma, teacherId);

    const after = await prisma.class.findUniqueOrThrow({
      where: { id: classId },
      include: { calendarEntry: true },
    });
    // `open` is in `CANCELLABLE_STATUSES`, so the status conjunct passed and
    // only `cancelledAt: null` can have refused the CAS, which is what makes
    // this test the one that covers that conjunct.
    //
    // Measured, by deleting `cancelledAt: null` from the CAS's `where` and
    // re-running this: the write is not silently accepted and does not
    // become a duplicate notification, it becomes `23514` from
    // `entry_terminal_liveness_guard` — a cancelled REGULAR entry's
    // `cancelledAt` is frozen in the database — which aborts the whole
    // erasure transaction. So the conjunct is what turns a lost race into a
    // skip instead of a failed Article 17 request.
    expect(after.status).toBe('open');
    expect(after.calendarEntry.cancelledAt).toEqual(cancelledAt);

    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        classId,
        observedStatus: 'open',
        observedCancelledAt: cancelledAt,
      }),
      expect.stringContaining('cancel CAS matched nothing'),
    );

    // The erasure itself still finished — a CAS that declines one class does
    // not abandon the Article 17 work around it.
    const teacher = await prisma.teacher.findUniqueOrThrow({ where: { id: teacherId } });
    expect(teacher.email).toMatch(/@deleted\.invalid$/);
  });
});

describe('deleteTeacherAccount locks and reads the same snapshot (#367)', () => {
  const prisma = createPrismaClient();
  const suffix = `gdpr-lockread-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  let teacherId: string;
  let accountId: string;
  let roomId: string;
  let teacherRoomId: string;

  beforeAll(async () => {
    const teacher = await prisma.teacher.create({
      data: {
        firstName: 'LockRead',
        lastName: 'Teacher',
        email: `${suffix}@test.local`,
        account: { create: { email: `${suffix}@test.local` } },
        bio: 'Lock-then-read fixture',
        pageSlug: suffix,
      },
      select: { id: true, accountId: true },
    });
    teacherId = teacher.id;
    accountId = teacher.accountId;

    const room = await prisma.room.create({
      data: {
        venueName: 'LockRead Studio',
        address: `${suffix} St`,
        city: 'Amsterdam',
        postcode: '1234LR',
        floor: '1',
        roomName: 'Main',
        maxCapacity: 20,
        createdById: teacherId,
      },
      select: { id: true },
    });
    roomId = room.id;

    const teacherRoom = await prisma.teacherRoom.create({
      data: { teacherId, roomId, capacityOverride: 15, rentalRate: 30 },
      select: { id: true },
    });
    teacherRoomId = teacherRoom.id;
  });

  afterAll(async () => {
    await prisma.calendarEntry.deleteMany({ where: { teacherId } });
    await prisma.teacherRoom.deleteMany({ where: { teacherId } });
    await prisma.room.deleteMany({ where: { id: roomId } });
    await prisma.teacher.deleteMany({ where: { id: teacherId } });
    await prisma.account.deleteMany({ where: { id: accountId } });
    await prisma.$disconnect();
  });

  it('cancels a class that becomes cancellable immediately before the class lock runs', async () => {
    // Fires exactly once, at the moment deleteTeacherAccount's Class+
    // CalendarEntry pre-lock is about to run (source.entries === true is
    // unique to that call — the two template locks above it in gdpr.ts are
    // separate inline $queryRaw statements, not calls to this function).
    // Creating the class HERE, immediately before letting the real lock
    // statement run, is the latest a class can appear and still be caught:
    // after everything the erasure has done so far (the two template locks),
    // and before the class pre-lock's own predicate evaluates. It therefore
    // lands in `lockedIds`, and so in the `id: { in: lockedIds }` read the
    // cancel loop walks.
    const original = dbLocks.lockClassRowsOrdered;
    let injectedClassId: string | undefined;
    const spy = vi
      .spyOn(dbLocks, 'lockClassRowsOrdered')
      .mockImplementation(async (tx, source) => {
        if (source.entries === true) {
          const created = await createClassFixture(prisma, {
            teacherId,
            teacherRoomId,
            classType: 'Injected class',
            date: new Date('2099-01-01'),
            startTime: hhmmToTime('09:00'),
            durationMinutes: 60,
            roomCost: 20,
            minRate: 15,
            targetRate: 25,
            minStudents: 1,
            maxStudents: 10,
            status: 'open',
          });
          injectedClassId = created.id;
        }
        return original(tx, source);
      });
    onTestFinished(() => spy.mockRestore());

    await deleteTeacherAccount(prisma, teacherId);

    expect(injectedClassId).toBeDefined();
    const after = await prisma.class.findUniqueOrThrow({
      where: { id: injectedClassId! },
      include: { calendarEntry: true },
    });
    // Lock set and read set are one set, so a class that appears this late
    // is cancelled like any other. Give the cancel loop a separately-timed
    // `findMany` to walk instead of `lockedIds` — the shape #367 replaced —
    // and this class is locked by the pre-lock's own fresh predicate but
    // never visited by the loop, surviving uncancelled under a teacher whose
    // account no longer exists. That is what this assertion catches.
    expect(after.calendarEntry.cancelledAt).not.toBeNull();
  });
});

/**
 * `CANCELLABLE_STATUSES` classifies `in_progress` cancellable, and
 * `gdpr.test.ts`'s "renders exactly the statuses classified cancellable"
 * (below) pins that the ordered pre-lock's rendered SQL says so — but the
 * rendered fragment is not proof that a real `in_progress` class is ever
 * cancelled by the CAS loop that reads it, which is a distinct claim (#245
 * review, Important 14).
 *
 * It cannot be proved by simply creating an `in_progress` class before
 * calling `deleteTeacherAccount`: this function's own top-of-function sweep
 * (`db.class.findMany({ where: { status: 'in_progress', ... } })`, above)
 * completes every `in_progress` class of this teacher's BEFORE the erasure
 * transaction even opens, so a class already `in_progress` at that point
 * never reaches the CAS loop as `in_progress` at all — it reaches it as
 * `completed`. The shape that DOES reach the loop as `in_progress` is the
 * same race "locks and reads the same snapshot (#367)" above proves for
 * `open`: a class becoming cancellable in the window between that sweep and
 * the class pre-lock's own predicate. Reusing that injection point with
 * `status: 'in_progress'` is therefore not a stand-in for a direct fixture —
 * it is the only way an `in_progress` class can legitimately reach this
 * loop at all.
 */
describe('deleteTeacherAccount cancels an in_progress class on the CAS loop, not just in the SQL text (#245)', () => {
  const prisma = createPrismaClient();
  const suffix = `gdpr-inprogress-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  let teacherId: string;
  let accountId: string;
  let roomId: string;
  let teacherRoomId: string;
  let completedClassId: string;

  beforeAll(async () => {
    const teacher = await prisma.teacher.create({
      data: {
        firstName: 'InProgress',
        lastName: 'Teacher',
        email: `${suffix}@test.local`,
        account: { create: { email: `${suffix}@test.local` } },
        bio: 'in_progress cancellation fixture',
        pageSlug: suffix,
      },
      select: { id: true, accountId: true },
    });
    teacherId = teacher.id;
    accountId = teacher.accountId;

    const room = await prisma.room.create({
      data: {
        venueName: 'InProgress Studio',
        address: `${suffix} St`,
        city: 'Amsterdam',
        postcode: '1234IP',
        floor: '1',
        roomName: 'Main',
        maxCapacity: 20,
        createdById: teacherId,
      },
      select: { id: true },
    });
    roomId = room.id;

    const teacherRoom = await prisma.teacherRoom.create({
      data: { teacherId, roomId, capacityOverride: 15, rentalRate: 30 },
      select: { id: true },
    });
    teacherRoomId = teacherRoom.id;

    // The negative control: never `in_progress` at any point, so it is
    // never seen by the top-of-function completion sweep either, and the
    // CAS loop's own status conjunct must be what keeps it uncancelled.
    const completed = await createClassFixture(prisma, {
      teacherId,
      teacherRoomId,
      classType: 'Completed control',
      date: new Date('2026-06-01'),
      startTime: hhmmToTime('09:00'),
      durationMinutes: 60,
      roomCost: 20,
      minRate: 15,
      targetRate: 25,
      minStudents: 1,
      maxStudents: 10,
      status: 'completed',
    });
    completedClassId = completed.id;
  });

  afterAll(async () => {
    await prisma.calendarEntry.deleteMany({ where: { teacherId } });
    await prisma.teacherRoom.deleteMany({ where: { teacherId } });
    await prisma.room.deleteMany({ where: { id: roomId } });
    await prisma.teacher.deleteMany({ where: { id: teacherId } });
    await prisma.account.deleteMany({ where: { id: accountId } });
    await prisma.$disconnect();
  });

  it('cancels a class that is in_progress when the CAS loop reaches it, and leaves a completed one alone', async () => {
    // Same injection point as "locks and reads the same snapshot (#367)"
    // above: `source.entries === true` fires exactly once, at
    // deleteTeacherAccount's own Class+CalendarEntry pre-lock — AFTER the
    // top-of-function `completeClass` sweep over `in_progress` classes has
    // already run and found none. `status: 'in_progress'` here, where that
    // test used `'open'`.
    const original = dbLocks.lockClassRowsOrdered;
    let injectedClassId: string | undefined;
    const spy = vi
      .spyOn(dbLocks, 'lockClassRowsOrdered')
      .mockImplementation(async (tx, source) => {
        if (source.entries === true) {
          const created = await createClassFixture(prisma, {
            teacherId,
            teacherRoomId,
            classType: 'Injected in-progress class',
            date: new Date('2026-06-02'),
            startTime: hhmmToTime('09:00'),
            durationMinutes: 60,
            roomCost: 20,
            minRate: 15,
            targetRate: 25,
            minStudents: 1,
            maxStudents: 10,
            status: 'in_progress',
          });
          injectedClassId = created.id;
        }
        return original(tx, source);
      });
    onTestFinished(() => spy.mockRestore());

    await deleteTeacherAccount(prisma, teacherId);

    expect(injectedClassId).toBeDefined();
    const inProgressAfter = await prisma.class.findUniqueOrThrow({
      where: { id: injectedClassId! },
      include: { calendarEntry: true },
    });
    // Still `in_progress` — this erasure cancels via the entry's
    // `cancelledAt`, it does not flip `Class.status` (#327).
    expect(inProgressAfter.status).toBe('in_progress');
    expect(inProgressAfter.calendarEntry.cancelledAt).not.toBeNull();

    const completedAfter = await prisma.class.findUniqueOrThrow({
      where: { id: completedClassId },
      include: { calendarEntry: true },
    });
    expect(completedAfter.calendarEntry.cancelledAt).toBeNull();
  });
});

/**
 * A student erasure's post-commit `handleSpotFreed` loop, and what it logs
 * when the hook fails after the erasure committed. The concurrent duplicate
 * itself is raced in `gdpr-lock-order.test.ts`, under this describe's name;
 * what keeps that duplicate from broadcasting a second time is
 * `AlreadyErasedError`'s docblock (`gdpr.ts`).
 *
 * The class sits in the final-hour `first_come_first_claimed` window on
 * purpose: that is the only window where `handleSpotFreed` broadcasts rather
 * than auto-promoting. The tests below that fail past window resolution —
 * inside the broadcast write, or in the diagnostic read that follows it —
 * depend on landing in this branch.
 */
describe('student erasure is retry-safe against a concurrent duplicate (#196)', () => {
  const prisma = createPrismaClient();

  /**
   * A student holding the only seat in an open class, with one other student
   * waiting on it, a third holding a spent (`removed`) entry, and `now` half
   * an hour inside the broadcast window.
   *
   * `target` = now + 30m puts class start half an hour out, inside the
   * claim window `[start − 1h, start)` (#236) — the deadline plays no part.
   * Computed from the clock rather than hard-coded, because the window is
   * relative to it. The teacher is `UTC` so `date` + `startTime` map to the
   * instant this arithmetic assumes — the suite itself runs under
   * `TZ=America/New_York` (vitest.config.ts).
   *
   * Its own teacher, room, class and students, per the file's convention: the
   * shared `describe('GDPR (DB)')` fixtures get erased by other tests there.
   */
  async function makeStudentWithFreedSpot() {
    const suffix = `gdpr-race-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const teacher = await prisma.teacher.create({
      data: {
        firstName: 'Race',
        lastName: 'Teacher',
        email: `${suffix}@test.local`,
        account: { create: { email: `${suffix}@test.local` } },
        bio: 'Concurrent-erasure fixture',
        pageSlug: suffix,
        defaultTimezone: 'UTC',
      },
      select: { id: true, accountId: true },
    });
    const room = await prisma.room.create({
      data: {
        venueName: 'Race Studio',
        address: `${suffix} St`,
        city: 'Amsterdam',
        postcode: '1234RC',
        floor: '1',
        roomName: 'Main',
        maxCapacity: 20,
        createdById: teacher.id,
      },
      select: { id: true },
    });
    const teacherRoom = await prisma.teacherRoom.create({
      data: { teacherId: teacher.id, roomId: room.id, capacityOverride: 15, rentalRate: 30 },
      select: { id: true },
    });

    const target = new Date(Date.now() + 30 * 60 * 1000);
    const cls = await createClassFixture(prisma, {
        teacherId: teacher.id,
        teacherRoomId: teacherRoom.id,
        classType: 'Race class',
        date: new Date(`${target.toISOString().slice(0, 10)}T00:00:00Z`),
        startTime: hhmmToTime(target.toISOString().slice(11, 16)),
        durationMinutes: 60,
        roomCost: 20,
        minRate: 15,
        targetRate: 25,
        minStudents: 1,
        maxStudents: 1,
        cancelDeadline: 'HOURS_48',
        autoCancelCheck: 'HOURS_2',
        status: 'open',
      });
    const student = await prisma.student.create({
      data: {
        firstName: 'Race',
        lastName: 'Student',
        email: `${suffix}-student@test.local`,
        incomeTier: 2,
      },
      select: { id: true },
    });
    await prisma.registration.create({
      data: { classId: cls.id, studentId: student.id, status: 'registered', tierAtBooking: 2 },
    });
    const waiter = await prisma.student.create({
      data: {
        firstName: 'Race',
        lastName: 'Waiter',
        email: `${suffix}-waiter@test.local`,
        incomeTier: 2,
      },
      select: { id: true },
    });
    await prisma.waitlistEntry.create({
      data: { classId: cls.id, studentId: waiter.id, position: 1, status: 'waiting' },
    });
    // A queue with a history, not just a head. The spot-freed diagnostic
    // reports how many students were left un-told, and with a single `waiting`
    // entry on the class its `status` filter is a no-op. The test named 'names
    // the broadcast branch, and counts only the waiting students, when the
    // spot-freed hook fails after erasure' is what holds this row to that job.
    //
    // A THIRD student, deliberately: the obvious place for a spent entry is
    // `student` above, and that would defang the assertion, because erasing
    // that student deletes their own waitlist rows and the count would read 1
    // whether or not the filter survived. This one is nobody's erasure target.
    const spentWaiter = await prisma.student.create({
      data: {
        firstName: 'Race',
        lastName: 'Spent',
        email: `${suffix}-spent@test.local`,
        incomeTier: 2,
      },
      select: { id: true },
    });
    await prisma.waitlistEntry.create({
      data: { classId: cls.id, studentId: spentWaiter.id, position: 2, status: 'removed' },
    });

    return {
      studentId: student.id,
      waiterId: waiter.id,
      spentWaiterId: spentWaiter.id,
      classId: cls.id,
      teacherId: teacher.id,
      roomId: room.id,
      accountId: teacher.accountId,
    };
  }

  /** Reaps a fixture whether or not the erasures under test got that far. */
  async function cleanup(fixture: Awaited<ReturnType<typeof makeStudentWithFreedSpot>>) {
    await prisma.notification.deleteMany({
      where: {
        recipientId: {
          in: [fixture.studentId, fixture.waiterId, fixture.spentWaiterId, fixture.teacherId],
        },
      },
    });
    await prisma.registration.deleteMany({ where: { classId: fixture.classId } });
    await prisma.calendarEntry.deleteMany({ where: { classes: { some: { id: fixture.classId } } } });
    await prisma.teacherRoom.deleteMany({ where: { teacherId: fixture.teacherId } });
    await prisma.room.deleteMany({ where: { id: fixture.roomId } });
    await prisma.student.deleteMany({
      where: { id: { in: [fixture.studentId, fixture.waiterId, fixture.spentWaiterId] } },
    });
    await prisma.teacher.deleteMany({ where: { id: fixture.teacherId } });
    await prisma.account.deleteMany({ where: { id: fixture.accountId } });
  }

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('a diagnostic-loop failure after a lost handleSpotFreed race does not fail the already-committed erasure', async () => {
    const fixture = await makeStudentWithFreedSpot();
    try {
      // Fails `handleSpotFreed`'s own FIRST statement (`waitlist.ts`:
      // `db.class.findUnique({ where: { id }, include: { calendarEntry:
      // { include: { teacher: ... } } } })`) without touching
      // `deleteStudentAccount`'s own reads of the same class, which use
      // `select`, never `include`, for `Class`. Matched on both `where.id`
      // and the presence of `include` so this can't accidentally catch a
      // read this erasure's own transaction needs to succeed.
      const failing = prisma.$extends({
        query: {
          class: {
            async findUnique({ args, query }) {
              const where = args.where as { id?: string } | undefined;
              if (where?.id !== fixture.classId || !('include' in args)) return query(args);
              throw typedCallError(pgCause('55P03', 'canceling statement due to lock timeout'));
            },
          },
        },
      }) as unknown as PrismaClient;

      // `log.warn` is the one unguarded statement left in the diagnostic
      // block after this fix — the waitlist-count read already guards
      // itself with `.catch()`. Shaping the injected error as transient
      // (above) routes the middle catch to `log.warn`, not `log.error` —
      // leaving `log.error` free for the backstop's own call to use for
      // real, rather than colliding with the injected failure.
      const warn = vi.spyOn(log, 'warn').mockImplementation(() => {
        throw new Error('injected: log.warn failed');
      });
      onTestFinished(() => warn.mockRestore());
      const error = vi.spyOn(log, 'error').mockImplementation(() => undefined);
      onTestFinished(() => error.mockRestore());

      await expect(deleteStudentAccount(failing, fixture.studentId)).resolves.toEqual({
        erased: true,
      });

      const student = await prisma.student.findUniqueOrThrow({ where: { id: fixture.studentId } });
      expect(student.deletedAt).not.toBeNull();
      expect(error).toHaveBeenCalledWith(
        expect.objectContaining({ classId: fixture.classId }),
        expect.stringContaining('spot-freed hook diagnostic failed unexpectedly'),
      );
    } finally {
      await cleanup(fixture);
    }
  }, 15_000);

  /**
   * The branch reaches the log line.
   *
   * Before this the erasure's loop logged one message that was true whichever
   * branch threw — "the freed seat was neither promoted nor broadcast" — so an
   * operator reading it could not tell one student's lost seat from N students
   * never told about one. The window is resolved inside the hook; this asserts
   * it survives the throw.
   *
   * It carries a second job the name does not say: the same line's `waiting`
   * count. The fixture stages a spent entry beside the waiting one, so a count
   * that ignored `status` would report 2 here. Retarget this test and that
   * goes with it.
   */
  it('names the broadcast branch, and counts only the waiting students, when the spot-freed hook fails after erasure', async () => {
    const fixture = await makeStudentWithFreedSpot();
    try {
      const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
      onTestFinished(() => warn.mockRestore());

      // Inject INSIDE the broadcast transaction, past the point where the window
      // resolves — unlike the sibling test above, which fails the opening
      // `class.findUnique` and therefore gets the honest `null` branch.
      // `createBulkNotifications` (`services/notifications.ts`) issues exactly
      // one `notification.createMany`, and matching on the `spot_available` type
      // keeps this from touching any other notification write.
      const failing = prisma.$extends({
        query: {
          notification: {
            async createMany({ args, query }) {
              const rows = args.data as Array<{ type?: string }> | undefined;
              if (!Array.isArray(rows) || !rows.some((r) => r.type === 'spot_available')) {
                return query(args);
              }
              throw typedCallError(pgCause('55P03', 'canceling statement due to lock timeout'));
            },
          },
        },
      }) as unknown as PrismaClient;

      await expect(deleteStudentAccount(failing, fixture.studentId)).resolves.toEqual({
        erased: true,
      });

      const logged = warn.mock.calls.find(
        (c) => (c[0] as { classId?: string } | undefined)?.classId === fixture.classId,
      );
      // `waiting` is how many students this lost broadcast actually cost, so it
      // counts the queue's live head and not its history — the fixture's
      // `removed` entry is what tells those two apart. Asserted as a mix rather
      // than as a total, because a total of 2 survives someone flipping that
      // spent row to `waiting`, which makes the `status` filter a no-op with
      // nothing red.
      const staged = await prisma.waitlistEntry.findMany({
        where: { classId: fixture.classId },
        select: { status: true },
      });
      expect(staged.map((e) => e.status).sort()).toEqual(['removed', 'waiting']);
      expect(logged?.[0]).toMatchObject({
        classId: fixture.classId,
        waiting: 1,
        transient: true,
        transientKind: 'lock_timeout',
        branch: 'first_come_first_claimed',
      });
      expect(logged?.[1]).toBe(
        'gdpr: spot-freed hook hit a transient database failure after erasure — the waiting students were not told the seat is free',
      );
    } finally {
      await cleanup(fixture);
    }
  }, 15_000);

  /**
   * The sibling read this loop guards with its own `.catch()`: the test
   * above fails `handleSpotFreed` but leaves this diagnostic's own
   * `waitlistEntry.count` read real, so it can only ever prove a
   * successful count, not the sentinel. `-1`, not `0`, is the same call
   * `promoteAfterCancel` makes for the identical reason
   * (`api/registrations/[id]/route.ts`, which `gdpr.ts`'s own comment on
   * this line points to): "a count no real queue can take keeps the line
   * honest about not knowing rather than claiming nobody waited." Without
   * this test, that `.catch()` in `deleteStudentAccount`'s post-commit
   * loop can be mutated from `-1` to `0` and the whole suite stays green —
   * an operator reading `waiting: 0` on a failed broadcast would then
   * conclude nobody was waiting, on a queue that may be full of students
   * never told their seat was free.
   */
  it('logs the -1 sentinel, not 0, when the diagnostic\'s own waitlist-count read fails after the spot-freed hook fails', async () => {
    const fixture = await makeStudentWithFreedSpot();
    try {
      const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
      onTestFinished(() => warn.mockRestore());

      // Same broadcast-write injection as the sibling test above — it is
      // what makes `handleSpotFreed` throw at all — plus a second
      // injection on the diagnostic's OWN count read (`deleteStudentAccount`'s
      // post-commit loop in `gdpr.ts`), which the sibling test above leaves
      // real. Matched on `classId` alone: this fixture's class is never at
      // capacity when the loop runs (the erased student's freed seat is
      // what got it here), so `handleSpotFreed`'s own `isFull` branch never
      // runs its own count read. And if that reasoning were ever wrong —
      // this match reaching a count inside `handleSpotFreed`'s own
      // transaction instead of this one — the collision would not pass
      // silently: that read's injected error carries no SQLSTATE to make it
      // transient, so the loop below would route to `log.error` instead of
      // `log.warn`, and `warn.mock.calls.find(...)` would come back
      // `undefined` against a real payload. This test fails loudly on that,
      // not quietly.
      const failing = prisma.$extends({
        query: {
          notification: {
            async createMany({ args, query }) {
              const rows = args.data as Array<{ type?: string }> | undefined;
              if (!Array.isArray(rows) || !rows.some((r) => r.type === 'spot_available')) {
                return query(args);
              }
              throw typedCallError(pgCause('55P03', 'canceling statement due to lock timeout'));
            },
          },
          waitlistEntry: {
            async count({ args, query }) {
              if ((args.where as { classId?: string } | undefined)?.classId !== fixture.classId) {
                return query(args);
              }
              throw new Error('injected: diagnostic waitlist count failed');
            },
          },
        },
      }) as unknown as PrismaClient;

      await expect(deleteStudentAccount(failing, fixture.studentId)).resolves.toEqual({
        erased: true,
      });

      const logged = warn.mock.calls.find(
        (c) => (c[0] as { classId?: string } | undefined)?.classId === fixture.classId,
      );
      expect(logged?.[0]).toMatchObject({
        classId: fixture.classId,
        waiting: -1,
        transient: true,
        transientKind: 'lock_timeout',
        branch: 'first_come_first_claimed',
      });
    } finally {
      await cleanup(fixture);
    }
  }, 15_000);

  /**
   * The other kind at this site: `pool_exhausted` is transient too, but its own
   * level in `TRANSIENT_KIND_LEVEL` (`lib/api-errors.ts`) is `error`, not
   * `warn`. Injected as pg-pool's wait timeout rather than a `55P03`, so the
   * classifier's pool-timeout path (not just its SQLSTATE path) is exercised
   * at this site.
   */
  it('names the broadcast branch at error level for a pool_exhausted failure after erasure', async () => {
    const fixture = await makeStudentWithFreedSpot();
    try {
      const error = vi.spyOn(log, 'error').mockImplementation(() => undefined);
      onTestFinished(() => error.mockRestore());

      const failing = prisma.$extends({
        query: {
          notification: {
            async createMany({ args, query }) {
              const rows = args.data as Array<{ type?: string }> | undefined;
              if (!Array.isArray(rows) || !rows.some((r) => r.type === 'spot_available')) {
                return query(args);
              }
              throw pgPoolTimeout();
            },
          },
        },
      }) as unknown as PrismaClient;

      await expect(deleteStudentAccount(failing, fixture.studentId)).resolves.toEqual({
        erased: true,
      });

      const logged = error.mock.calls.find(
        (c) => (c[0] as { classId?: string } | undefined)?.classId === fixture.classId,
      );
      expect(logged?.[0]).toMatchObject({
        classId: fixture.classId,
        waiting: 1,
        transient: true,
        transientKind: 'pool_exhausted',
        branch: 'first_come_first_claimed',
      });
      expect(logged?.[1]).toBe(
        'gdpr: spot-freed hook hit a transient database failure after erasure — the waiting students were not told the seat is free',
      );
    } finally {
      await cleanup(fixture);
    }
  }, 15_000);
});

/**
 * The teacher half of the same guard (#196 branch 2, Task 3), which had no
 * test at all — `deleteStudentAccount`'s abort was pinned by
 * `gdpr-lock-order.test.ts`'s "erases once when the same student erasure runs
 * twice concurrently" (#459) and `deleteTeacherAccount`'s identical
 * already-erased guard by nothing.
 *
 * Sequential, and that is not a weaker version of that race: what this guard
 * protects is the write itself, and a second call reaches that write with or
 * without one. An unscoped `teacher.update` re-runs the whole anonymisation
 * over an already-erased profile and re-stamps `deletedAt`, moving the
 * erasure's own timestamp forward. That is a GDPR record of when the Article
 * 17 request was satisfied, and it does not need a race to be wrong.
 *
 * `DELETE /api/account` cannot reach this sequentially (`validateSession`
 * resolves only live profiles, so a retry arrives with `teacherId` null) —
 * which is exactly why the service is where it has to be tested.
 */
describe('teacher erasure refuses to erase an already-erased profile (#196)', () => {
  const prisma = createPrismaClient();
  const suffix = `gdpr-twice-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  let teacherId: string;
  let accountId: string;

  beforeAll(async () => {
    const teacher = await prisma.teacher.create({
      data: {
        firstName: 'Twice',
        lastName: 'Teacher',
        email: `${suffix}@test.local`,
        account: { create: { email: `${suffix}@test.local` } },
        bio: 'Second-erasure fixture',
        pageSlug: suffix,
      },
      select: { id: true, accountId: true },
    });
    teacherId = teacher.id;
    accountId = teacher.accountId;
  });

  afterAll(async () => {
    await prisma.session.deleteMany({ where: { accountId } });
    await prisma.teacher.deleteMany({ where: { id: teacherId } });
    await prisma.account.deleteMany({ where: { id: accountId } });
    await prisma.$disconnect();
  });

  it('reports already-erased and leaves the first erasure untouched', async () => {
    await deleteTeacherAccount(prisma, teacherId);
    const first = await prisma.teacher.findUniqueOrThrow({ where: { id: teacherId } });

    const outcome = await deleteTeacherAccount(prisma, teacherId);

    // The erasure timestamp is what a second, unguarded pass would rewrite,
    // so it is asserted before the outcome's shape: dropping the guard fails
    // on "the record of when this account was erased moved", not on "the
    // outcome differed".
    const after = await prisma.teacher.findUniqueOrThrow({ where: { id: teacherId } });
    expect(after.deletedAt).toEqual(first.deletedAt);

    expect(outcome).toEqual({ erased: false, reason: 'already-erased' });
  }, 20_000);
});

/**
 * `unlessAlreadyErased` (`gdpr.ts`) swallows only `AlreadyErasedError` —
 * every other rejection out of the transaction passes through unchanged.
 * This pins that a genuine failure still does.
 */
describe('deleteTeacherAccount propagates a genuine transaction failure (#213)', () => {
  const prisma = createPrismaClient();
  const suffix = `gdpr-teacher-fail-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const email = `${suffix}@test.local`;
  let teacherId: string;
  let accountId: string;

  beforeAll(async () => {
    const teacher = await prisma.teacher.create({
      data: {
        firstName: 'Fail',
        lastName: 'Teacher',
        email,
        account: { create: { email } },
        bio: 'Non-sentinel rejection fixture',
        pageSlug: suffix,
      },
      select: { id: true, accountId: true },
    });
    teacherId = teacher.id;
    accountId = teacher.accountId;
  });

  afterAll(async () => {
    await prisma.teacher.deleteMany({ where: { id: teacherId } });
    await prisma.account.deleteMany({ where: { id: accountId } });
    await prisma.$disconnect();
  });

  it('rejects with the injected error rather than reporting already-erased', async () => {
    const failing = prisma.$extends({
      query: {
        magicLinkToken: {
          async deleteMany({ args, query }) {
            const where = args.where as { email?: string } | undefined;
            if (where?.email !== email) return query(args);
            throw new Error('injected: magic link cleanup failed');
          },
        },
      },
    }) as unknown as PrismaClient;

    await expect(deleteTeacherAccount(failing, teacherId)).rejects.toThrow(
      'injected: magic link cleanup failed',
    );

    // A genuine rollback observation, not an inference: no live student
    // profile shares this account, so the transaction's own
    // `tx.account.update` anonymizing the email runs — and succeeds —
    // before the injected `magicLinkToken.deleteMany` failure. A live email
    // here means that write was undone, not merely that it never ran. (The
    // teacher CAS itself runs after the injection point, so it never fires
    // either way — asserting `teacher.deletedAt` here would pass with or
    // without the rollback.)
    const account = await prisma.account.findUniqueOrThrow({ where: { id: accountId } });
    expect(account.email).toBe(email);
  });
});

/**
 * #280: deleteTeacherAccount cancels future studio classes on teacher erasure,
 * while sparing past and today's studio classes as income records.
 */
describe('deleteTeacherAccount cancels future studio classes (#280)', () => {
  const prisma = createPrismaClient();
  const suffix = `gdpr-studio-cancel-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  let teacherId: string;
  let accountId: string;
  let templateId: string;
  let pastClassId: string;
  let todayClassId: string;
  let futureClassId: string;

  beforeAll(async () => {
    const teacher = await prisma.teacher.create({
      data: {
        firstName: 'Studio Cancel',
        lastName: 'Teacher',
        email: `${suffix}@test.local`,
        account: { create: { email: `${suffix}@test.local` } },
        bio: 'Erasure studio cancel fixture',
        pageSlug: suffix,
        defaultTimezone: 'America/New_York',
      },
      select: { id: true, accountId: true },
    });
    teacherId = teacher.id;
    accountId = teacher.accountId;

    const template = await prisma.studioClassTemplate.create({
      data: {
        scheduleRule: {
          create: {
            teacherId,
            kind: 'studio',
            classType: 'Studio Cancel vs Erasure',
            dayOfWeek: 3,
            startTime: hhmmToTime('08:00'),
            durationMinutes: 60,
          },
        },
        location: 'Studio Cancel Test',
        hourlyRate: 50,
      },
      select: { id: true },
    });
    templateId = template.id;

    const localToday = startOfLocalDay(new Date(), 'America/New_York');
    const localPast = new Date(localToday);
    localPast.setUTCDate(localPast.getUTCDate() - 7);
    const localFuture = new Date(localToday);
    localFuture.setUTCDate(localFuture.getUTCDate() + 7);

    const pastClass = await prisma.studioClass.create({
      data: {
        location: 'Studio Cancel Test',
        currency: 'EUR',
        hourlyRate: 50,
        calendarEntry: {
          create: {
            teacherId,
            kind: 'studio',
            classType: 'Studio Cancel vs Erasure',
            date: localPast,
            startTime: hhmmToTime('08:00'),
            durationMinutes: 60,
          },
        },
      },
      select: { id: true, calendarEntryId: true },
    });
    pastClassId = pastClass.calendarEntryId;

    const todayClass = await prisma.studioClass.create({
      data: {
        location: 'Studio Cancel Test',
        currency: 'EUR',
        hourlyRate: 50,
        calendarEntry: {
          create: {
            teacherId,
            kind: 'studio',
            classType: 'Studio Cancel vs Erasure',
            date: localToday,
            startTime: hhmmToTime('08:00'),
            durationMinutes: 60,
          },
        },
      },
      select: { id: true, calendarEntryId: true },
    });
    todayClassId = todayClass.calendarEntryId;

    const futureClass = await prisma.studioClass.create({
      data: {
        location: 'Studio Cancel Test',
        currency: 'EUR',
        hourlyRate: 50,
        calendarEntry: {
          create: {
            teacherId,
            kind: 'studio',
            classType: 'Studio Cancel vs Erasure',
            date: localFuture,
            startTime: hhmmToTime('08:00'),
            durationMinutes: 60,
          },
        },
      },
      select: { id: true, calendarEntryId: true },
    });
    futureClassId = futureClass.calendarEntryId;
  });

  afterAll(async () => {
    await prisma.calendarEntry.deleteMany({
      where: { teacherId },
    });
    await prisma.studioClassTemplate.deleteMany({ where: { id: templateId } });
    await prisma.teacher.deleteMany({ where: { id: teacherId } });
    await prisma.account.deleteMany({ where: { id: accountId } });
    await prisma.$disconnect();
  });

  it('cancels future studio classes while sparing past and today studio classes', async () => {
    await deleteTeacherAccount(prisma, teacherId);

    // Future studio class must be cancelled
    const futureEntry = await prisma.calendarEntry.findUniqueOrThrow({
      where: { id: futureClassId },
    });
    expect(futureEntry.cancelledAt).not.toBeNull();

    // Past studio class must NOT be cancelled (income record)
    const pastEntry = await prisma.calendarEntry.findUniqueOrThrow({
      where: { id: pastClassId },
    });
    expect(pastEntry.cancelledAt).toBeNull();

    // Today's studio class must NOT be cancelled (income record)
    const todayEntry = await prisma.calendarEntry.findUniqueOrThrow({
      where: { id: todayClassId },
    });
    expect(todayEntry.cancelledAt).toBeNull();

    // Template's schedule rule must be archived
    const rule = await prisma.scheduleRule.findUniqueOrThrow({
      where: {
        id: (await prisma.studioClassTemplate.findUniqueOrThrow({ where: { id: templateId } })).scheduleRuleId,
      },
    });
    expect(rule.isArchived).toBe(true);
    expect(rule.isActive).toBe(false);
  });
});

describe('the cancellable-status classification reaches the pre-lock (#245)', () => {
  const prisma = createPrismaClient();
  const suffix = `gdpr-cancellable-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  let teacherId: string;
  let accountId: string;

  beforeAll(async () => {
    const teacher = await prisma.teacher.create({
      data: {
        firstName: 'Cancellable',
        lastName: 'Teacher',
        email: `${suffix}@test.local`,
        account: { create: { email: `${suffix}@test.local` } },
        bio: 'Status-partition fixture',
        pageSlug: suffix,
      },
      select: { id: true, accountId: true },
    });
    teacherId = teacher.id;
    accountId = teacher.accountId;
  });

  afterAll(async () => {
    await prisma.session.deleteMany({ where: { accountId } });
    await prisma.teacher.deleteMany({ where: { id: teacherId } });
    await prisma.account.deleteMany({ where: { id: accountId } });
    await prisma.$disconnect();
  });

  // The compiler holds MEMBERSHIP — `satisfies Record<ClassStatus, boolean>`
  // makes a fifth `ClassStatus` an error until someone classifies it. This
  // holds the DERIVATION: that the classification reaches the SQL the
  // pre-lock actually issues, so flipping a `true` cannot stay a local edit
  // that no test can see. The two together are the pin; neither alone is.
  //
  // Read off the fragment rather than a fixture's outcome because the
  // rendered `IN (…)` list is the thing that would go stale — a per-status
  // class fixture would assert the same fact through four times the setup,
  // and would still pass if the list and the record disagreed about a status
  // no fixture happened to cover.
  it('renders exactly the statuses classified cancellable', async () => {
    const original = dbLocks.lockClassRowsOrdered;
    const predicates: string[] = [];
    const spy = vi
      .spyOn(dbLocks, 'lockClassRowsOrdered')
      .mockImplementation(async (tx, source) => {
        predicates.push(source.where.strings.join(' ? '));
        return original(tx, source);
      });
    onTestFinished(() => spy.mockRestore());

    await deleteTeacherAccount(prisma, teacherId);

    expect(predicates).toHaveLength(1);
    expect(predicates[0]).toContain("c.status IN ('draft', 'open', 'in_progress')");
  });
});

/**
 * ONE DECOY SERVES BOTH CONJUNCTS. `classD` belongs to a different teacher AND
 * carries a different student's waiting entry, so `e."teacherId" =
 * victimTeacher` excludes it and `w."studentId" = victimStudent` excludes it
 * too — and either conjunct's deletion pulls it into that pre-lock's set.
 *
 * What this adds over the sibling lock-order suite, and the measurement
 * behind it: `docs/superpowers/specs/2026-09-05-pre-lock-scope-decoys-design.md`
 * ("A. `gdpr.ts` — both erasures").
 */
describe('the erasure pre-locks are scoped to their own owner (#453)', () => {
  const prisma = createPrismaClient();
  const suffix = `gdpr-scope-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  let victimTeacherId: string;
  let victimTeacherAccountId: string;
  let decoyTeacherId: string;
  let decoyTeacherAccountId: string;
  let roomId: string;
  let victimStudentId: string;
  let victimStudentAccountId: string;
  let decoyStudentId: string;
  let classAId: string;
  let classDId: string;
  let classDEntryId: string;

  beforeAll(async () => {
    const victimTeacher = await prisma.teacher.create({
      data: {
        firstName: 'Scope',
        lastName: 'Victim',
        email: `${suffix}-victim@test.local`,
        account: { create: { email: `${suffix}-victim@test.local` } },
        bio: 'Scope fixture',
        pageSlug: `${suffix}-victim`,
      },
      select: { id: true, accountId: true },
    });
    victimTeacherId = victimTeacher.id;
    victimTeacherAccountId = victimTeacher.accountId;

    const decoyTeacher = await prisma.teacher.create({
      data: {
        firstName: 'Scope',
        lastName: 'Bystander',
        email: `${suffix}-decoy@test.local`,
        account: { create: { email: `${suffix}-decoy@test.local` } },
        bio: 'Scope decoy',
        pageSlug: `${suffix}-decoy`,
      },
      select: { id: true, accountId: true },
    });
    decoyTeacherId = decoyTeacher.id;
    decoyTeacherAccountId = decoyTeacher.accountId;

    const room = await prisma.room.create({
      data: {
        venueName: 'Scope Studio',
        address: `${suffix} St`,
        city: 'Amsterdam',
        postcode: '1234SC',
        floor: '1',
        roomName: 'Main',
        maxCapacity: 20,
        createdById: victimTeacherId,
      },
      select: { id: true },
    });
    roomId = room.id;

    // A `TeacherRoom` per teacher on the one shared `Room`: the rate is
    // per-teacher and never shared, so the decoy needs its own row.
    const victimRoom = await prisma.teacherRoom.create({
      data: { teacherId: victimTeacherId, roomId, capacityOverride: 15, rentalRate: 30 },
      select: { id: true },
    });
    const decoyRoom = await prisma.teacherRoom.create({
      data: { teacherId: decoyTeacherId, roomId, capacityOverride: 15, rentalRate: 30 },
      select: { id: true },
    });

    const base = {
      classType: 'Scope class',
      startTime: hhmmToTime('09:00'),
      durationMinutes: 60,
      roomCost: 20,
      minRate: 15,
      targetRate: 25,
      minStudents: 1,
      maxStudents: 10,
      status: 'open' as const,
    };

    const classA = await createClassFixture(prisma, {
      ...base,
      teacherId: victimTeacherId,
      teacherRoomId: victimRoom.id,
      date: new Date('2099-06-01'),
    });
    classAId = classA.id;

    const classD = await createClassFixture(prisma, {
      ...base,
      teacherId: decoyTeacherId,
      teacherRoomId: decoyRoom.id,
      date: new Date('2099-06-01'),
    });
    classDId = classD.id;
    classDEntryId = classD.calendarEntry.id;

    // WITH an account: `deleteStudentAccount` deletes its sessions and
    // passkeys and anonymises the account's email, but only when no other
    // live teacher profile shares that account — a student created with no
    // account at all skips that branch entirely.
    const victimStudent = await prisma.student.create({
      data: {
        firstName: 'Scope',
        lastName: 'Student',
        email: `${suffix}-student@test.local`,
        incomeTier: 2,
        claimedAt: new Date(),
        account: { create: { email: `${suffix}-student@test.local` } },
      },
      select: { id: true, accountId: true },
    });
    victimStudentId = victimStudent.id;
    victimStudentAccountId = victimStudent.accountId!;

    // No account: nothing erases this one.
    const decoyStudent = await prisma.student.create({
      data: {
        firstName: 'Scope',
        lastName: 'Waiter',
        email: `${suffix}-waiter@test.local`,
        incomeTier: 2,
      },
      select: { id: true },
    });
    decoyStudentId = decoyStudent.id;

    await prisma.waitlistEntry.create({
      data: { classId: classAId, studentId: victimStudentId, position: 1, status: 'waiting' },
    });
    await prisma.waitlistEntry.create({
      data: { classId: classDId, studentId: decoyStudentId, position: 1, status: 'waiting' },
    });
  });

  afterAll(async () => {
    const studentIds = [victimStudentId, decoyStudentId];
    const teacherIds = [victimTeacherId, decoyTeacherId];
    await prisma.notification.deleteMany({ where: { recipientId: { in: [...studentIds, ...teacherIds] } } });
    await prisma.waitlistEntry.deleteMany({ where: { studentId: { in: studentIds } } });
    await prisma.studentPrivacy.deleteMany({ where: { studentId: { in: studentIds } } });
    await prisma.teacherStudent.deleteMany({ where: { studentId: { in: studentIds } } });
    await prisma.calendarEntry.deleteMany({ where: { teacherId: { in: teacherIds } } });
    await prisma.student.deleteMany({ where: { id: { in: studentIds } } });
    await prisma.teacherRoom.deleteMany({ where: { teacherId: { in: teacherIds } } });
    await prisma.room.deleteMany({ where: { id: roomId } });
    await prisma.teacher.deleteMany({ where: { id: { in: teacherIds } } });
    await prisma.account.deleteMany({
      where: { id: { in: [victimTeacherAccountId, decoyTeacherAccountId, victimStudentAccountId] } },
    });
    await prisma.$disconnect();
  });

  /**
   * The ids the pre-lock ACTUALLY held, read off the helper rather than
   * re-derived from a fixture. Calls through, so the erasure runs for real —
   * the same shape as the fragment-reading spy in the describe above, which
   * reads `source.where` where this reads the return value.
   *
   * A text pin on `source.where` could not replace this: `.strings` is the
   * tagged template's STATIC text, so the owner id renders as `?` and a
   * predicate scoped to the WRONG owner reads identically to the right one.
   */
  const captureLockSets = (): string[][] => {
    const original = dbLocks.lockClassRowsOrdered;
    const lockSets: string[][] = [];
    const spy = vi.spyOn(dbLocks, 'lockClassRowsOrdered').mockImplementation(async (tx, source) => {
      const ids = await original(tx, source);
      lockSets.push(ids);
      return ids;
    });
    onTestFinished(() => spy.mockRestore());
    return lockSets;
  };

  // These two tests share one fixture, and each erasure is one-shot — an
  // erased account cannot be erased again — so neither test can be re-run
  // against this fixture on its own, and an `it.only` on either one still
  // needs the whole `beforeAll`.
  it('locks only classes the erased student actually waits in', async () => {
    const lockSets = captureLockSets();

    await deleteStudentAccount(prisma, victimStudentId);

    expect(lockSets).toHaveLength(1);
    // `classD` carries a waiting entry too — just not this student's. Drop
    // `w."studentId"` from the pre-lock and it appears here.
    expect(lockSets[0]).toEqual([classAId]);

    // The decoy's entry is untouched. HONEST ABOUT WHAT THIS CATCHES: it
    // cannot fail on a widened pre-lock, because the `waitlistEntry.deleteMany`
    // re-scopes on `studentId` independently. It guards that `deleteMany`'s own
    // scope, which is a different regression.
    const decoyEntry = await prisma.waitlistEntry.findFirstOrThrow({
      where: { classId: classDId, studentId: decoyStudentId },
    });
    expect(decoyEntry.status).toBe('waiting');
  });

  it('locks only the erased teacher’s own classes, and cancels no one else’s', async () => {
    const lockSets = captureLockSets();

    await deleteTeacherAccount(prisma, victimTeacherId);

    expect(lockSets).toHaveLength(1);
    expect(lockSets[0]).toEqual([classAId]);

    // NOT witnessed by either mutation run against this file: mutation 1
    // (`e."teacherId"` dropped) fails the `lockSets` assertion just above,
    // before the run ever reaches here, and mutation 2 only touches the
    // sibling test above. Its job is different: the CAS cancel loop below the
    // pre-lock (`gdpr.ts`) writes `calendarEntry.updateMany` keyed on the
    // locked id and the class's own status, with no second `teacherId` check
    // of its own — so the pre-lock's `WHERE` is the only thing standing
    // between this erasure and a bystander's schedule, and this assertion is
    // what fails if that ever stops being true.
    const decoyEntry = await prisma.calendarEntry.findUniqueOrThrow({ where: { id: classDEntryId } });
    expect(decoyEntry.cancelledAt).toBeNull();
  });
});

/** #46: the stored photo is personal data — exported with the profile, deleted by erasure. */
describe('teacher erasure and export reach the profile photo (#46)', () => {
  const prisma = createPrismaClient();
  const teacherIds: string[] = [];

  async function makeTeacher(): Promise<string> {
    const s = `gdpr-photo-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const t = await prisma.teacher.create({
      data: {
        firstName: 'Photo', lastName: 'Teacher', email: `${s}@test.local`,
        account: { create: { email: `${s}@test.local` } }, bio: '', pageSlug: s,
      },
      select: { id: true },
    });
    teacherIds.push(t.id);
    return t.id;
  }

  afterAll(async () => {
    if (teacherIds.length > 0) {
      const accounts = await prisma.teacher.findMany({ where: { id: { in: teacherIds } }, select: { accountId: true } });
      await prisma.teacher.deleteMany({ where: { id: { in: teacherIds } } }); // cascades TeacherPhoto
      await prisma.account.deleteMany({ where: { id: { in: accounts.map((a) => a.accountId) } } });
    }
    await prisma.$disconnect();
  });

  it('teacher erasure deletes the stored photo and the export carried it', async () => {
    const teacherId = await makeTeacher();
    const saved = await saveTeacherPhoto(prisma, teacherId, Buffer.from('face'));
    if (!saved.saved) throw new Error('save refused');
    const exported = await exportTeacherData(prisma, teacherId);
    expect(exported.profile.photo).toEqual({ contentType: 'image/webp', base64: Buffer.from('face').toString('base64') });
    await expectErased(deleteTeacherAccount(prisma, teacherId));
    expect(await prisma.teacherPhoto.count({ where: { teacherId } })).toBe(0);
  }, 20_000);

  it('teacher erasure deletes every bank account and the export carried them', async () => {
    const teacherId = await makeTeacher();
    await prisma.teacherBankAccount.createMany({
      data: [
        { teacherId, currency: 'EUR', holderName: 'P. Teacher', iban: 'NL91ABNA0417164300', bic: 'ABNANL2A' },
        { teacherId, currency: 'GBP', holderName: 'P. Teacher', sortCode: '123456', accountNumber: '12345678' },
      ],
    });
    const exported = await exportTeacherData(prisma, teacherId);
    expect(exported.bankAccounts).toEqual([
      { currency: 'EUR', holderName: 'P. Teacher', iban: 'NL91ABNA0417164300', bic: 'ABNANL2A', sortCode: null, accountNumber: null, routingNumber: null, bankCode: null },
      { currency: 'GBP', holderName: 'P. Teacher', iban: null, bic: null, sortCode: '123456', accountNumber: '12345678', routingNumber: null, bankCode: null },
    ]);
    await expectErased(deleteTeacherAccount(prisma, teacherId));
    expect(await prisma.teacherBankAccount.count({ where: { teacherId } })).toBe(0);
  }, 20_000);

  it('teacher erasure deletes payout-change events and pause tokens, and the export carried the events (#786)', async () => {
    const teacherId = await makeTeacher();
    const event = await prisma.payoutChangeEvent.create({
      data: { teacherId, kind: 'bank_account_changed', accountCurrency: 'EUR', before: '•••• 4300', after: '•••• 1234' },
    });
    await prisma.payoutPauseToken.create({
      data: { tokenHash: `erasure-${event.id}`, teacherId, eventId: event.id, expiresAt: new Date(Date.now() + 86_400_000) },
    });
    const exported = await exportTeacherData(prisma, teacherId);
    expect(exported.payoutChanges).toEqual([
      { kind: 'bank_account_changed', accountCurrency: 'EUR', before: '•••• 4300', after: '•••• 1234', createdAt: event.createdAt },
    ]);
    await expectErased(deleteTeacherAccount(prisma, teacherId));
    expect(await prisma.payoutChangeEvent.count({ where: { teacherId } })).toBe(0);
    expect(await prisma.payoutPauseToken.count({ where: { teacherId } })).toBe(0);
  }, 20_000);

  it('exports the payment link as stored (#785)', async () => {
    const teacherId = await makeTeacher();
    await prisma.teacher.update({ where: { id: teacherId }, data: { paymentLink: 'https://revolut.me/photo-teacher' } });
    const exported = await exportTeacherData(prisma, teacherId);
    expect(exported.profile.paymentLink).toBe('https://revolut.me/photo-teacher');
  });

  it('exports the default VAT percent as stored (#833)', async () => {
    const teacherId = await makeTeacher();
    await prisma.teacher.update({ where: { id: teacherId }, data: { defaultVatPercent: new Prisma.Decimal(9) } });
    const exported = await exportTeacherData(prisma, teacherId);
    expect(exported.profile.defaultVatPercent).toBe(9);
  });

  it('exports photo: null for a teacher without one', async () => {
    const teacherId = await makeTeacher();
    const exported = await exportTeacherData(prisma, teacherId);
    expect(exported.profile.photo).toBeNull();
  });

  it('exports the teacher’s class reminder choice as stored (#721)', async () => {
    const teacherId = await makeTeacher();
    await prisma.teacher.update({
      where: { id: teacherId },
      data: { classReminder: 'one_hour_before', classReminderChannel: 'email' },
    });
    const exported = await exportTeacherData(prisma, teacherId);
    expect(exported.profile).toMatchObject({ classReminder: 'one_hour_before', classReminderChannel: 'email' });
  });

  it('exports the teacher’s notification preferences as stored', async () => {
    const teacherId = await makeTeacher();
    await prisma.teacher.update({
      where: { id: teacherId },
      data: { bookingNotifications: 'inbox_only', emailOnClassCompleted: false, emailOnInvitation: false },
    });
    const exported = await exportTeacherData(prisma, teacherId);
    expect(exported.profile).toMatchObject({
      bookingNotifications: 'inbox_only',
      emailOnClassCompleted: false,
      emailOnInvitation: false,
    });
  });
});

/** #758: every amount in an export names its currency. */
describe('exports carry currency (#758)', () => {
  const prisma = createPrismaClient();
  const suffix = `gdpr-cur-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  let teacherId: string;
  let accountId: string;
  let studentId: string;
  let roomId: string;

  beforeAll(async () => {
    const teacher = await prisma.teacher.create({
      data: {
        firstName: 'Cur', lastName: 'Teacher', email: `${suffix}@test.local`,
        account: { create: { email: `${suffix}@test.local` } },
        bio: '', pageSlug: suffix, currency: 'GBP',
      },
      select: { id: true, accountId: true },
    });
    teacherId = teacher.id;
    accountId = teacher.accountId;
    const room = await prisma.room.create({
      data: {
        venueName: 'Cur Studio', address: `${suffix} St`, city: 'London', postcode: 'N1',
        floor: '1', roomName: 'Main', maxCapacity: 20, createdById: teacherId,
      },
      select: { id: true },
    });
    roomId = room.id;
    const teacherRoom = await prisma.teacherRoom.create({
      data: { teacherId, roomId, capacityOverride: 15, rentalRate: 30 },
      select: { id: true },
    });
    // Stamped CHF and SEK, deliberately unlike the teacher's GBP: an export
    // that read a class's currency off the teacher would pass on equal values.
    const cls = await createClassFixture(prisma, {
      teacherId, teacherRoomId: teacherRoom.id, classType: 'Cur class',
      date: new Date('2099-06-01'), startTime: hhmmToTime('09:00'), durationMinutes: 60,
      roomCost: 20, minRate: 15, targetRate: 25, minStudents: 1, maxStudents: 10,
      status: 'open', currency: 'CHF',
    });
    await createStudioClassFixture(prisma, {
      teacherId, classType: 'Cur studio', date: new Date('2099-06-02'),
      startTime: hhmmToTime('09:00'), durationMinutes: 60,
      location: 'Cur', hourlyRate: 50, currency: 'SEK',
    });
    await prisma.studioClassTemplate.create({
      data: {
        scheduleRule: {
          create: {
            teacherId, kind: 'studio', classType: 'Cur tpl', dayOfWeek: 2,
            startTime: hhmmToTime('10:00'), durationMinutes: 60,
          },
        },
        location: 'Cur', hourlyRate: 40,
      },
    });
    const student = await prisma.student.create({
      data: { firstName: 'Cur', lastName: 'Student', email: `${suffix}-s@test.local`, incomeTier: 2 },
      select: { id: true },
    });
    studentId = student.id;
    await prisma.registration.create({
      data: {
        classId: cls.id, studentId, status: 'registered', tierAtBooking: 2, price: 12,
        payment: { create: { amount: 12 } },
      },
    });
  });

  afterAll(async () => {
    if (studentId) await prisma.student.deleteMany({ where: { id: studentId } });
    if (teacherId) {
      await prisma.calendarEntry.deleteMany({ where: { teacherId } });
      await prisma.scheduleRule.deleteMany({ where: { teacherId } });
      await prisma.teacherRoom.deleteMany({ where: { teacherId } });
      if (roomId) await prisma.room.deleteMany({ where: { id: roomId } });
      await prisma.teacher.deleteMany({ where: { id: teacherId } });
      await prisma.account.deleteMany({ where: { id: accountId } });
    }
    await prisma.$disconnect();
  });

  it('teacher export: each class and studio class carries its own currency, the rest the teacher’s', async () => {
    const exported = await exportTeacherData(prisma, teacherId);
    expect(exported.profile.currency).toBe('GBP');
    expect(exported.classes.map((c) => c.currency)).toEqual(['CHF']);
    expect(exported.studioClasses.map((c) => c.currency)).toEqual(['SEK']);
    expect(exported.rooms.map((r) => r.currency)).toEqual(['GBP']);
    expect(exported.studioClassTemplates.map((t) => t.currency)).toEqual(['GBP']);
  });

  it('student export: booking and payment carry their class’s currency', async () => {
    const exported = await exportStudentData(prisma, studentId);
    expect(exported.bookings).toHaveLength(1);
    expect(exported.bookings[0]).toMatchObject({ currency: 'CHF' });
    expect(exported.bookings[0]?.payment).toMatchObject({ currency: 'CHF' });
  });
});

/** #819: the VAT a class charged is part of what an export tells the subject. */
describe('exports carry VAT (#819)', () => {
  const prisma = createPrismaClient();
  const suffix = `gdpr-vat-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  let teacherId: string;
  let accountId: string;
  let studentId: string;
  let roomId: string;

  beforeAll(async () => {
    const teacher = await prisma.teacher.create({
      data: {
        firstName: 'Vat', lastName: 'Teacher', email: `${suffix}@test.local`,
        account: { create: { email: `${suffix}@test.local` } },
        bio: '', pageSlug: suffix,
      },
      select: { id: true, accountId: true },
    });
    teacherId = teacher.id;
    accountId = teacher.accountId;
    const room = await prisma.room.create({
      data: {
        venueName: 'Vat Studio', address: `${suffix} St`, city: 'Utrecht', postcode: '3511',
        floor: '1', roomName: 'Main', maxCapacity: 20, createdById: teacherId,
      },
      select: { id: true },
    });
    roomId = room.id;
    const teacherRoom = await prisma.teacherRoom.create({
      data: { teacherId, roomId, capacityOverride: 15, rentalRate: 30 },
      select: { id: true },
    });
    const economics = { roomCost: 30, minRate: 40, targetRate: 80, minStudents: 1, maxStudents: 10 };
    const cls = await createClassFixture(prisma, {
      teacherId, teacherRoomId: teacherRoom.id, classType: 'Vat class',
      date: new Date('2099-06-01'), startTime: hhmmToTime('09:00'), durationMinutes: 60,
      ...economics, status: 'open', vatPercent: 9,
      totalRevenue: 119.9, vatTotal: 9.9, effectiveTeacherRate: 80,
    });
    await prisma.classTemplate.create({
      data: {
        scheduleRule: {
          create: {
            teacherId, kind: 'regular', classType: 'Vat tpl', dayOfWeek: 3,
            startTime: hhmmToTime('11:00'), durationMinutes: 60, isActive: true,
          },
        },
        teacherRoom: { connect: { id: teacherRoom.id } },
        description: 'Vat template',
        ...economics,
        vatPercent: 21,
      },
    });
    const student = await prisma.student.create({
      data: { firstName: 'Vat', lastName: 'Student', email: `${suffix}-s@test.local`, incomeTier: 2 },
      select: { id: true },
    });
    studentId = student.id;
    await prisma.registration.create({
      data: {
        classId: cls.id, studentId, status: 'registered', tierAtBooking: 2, price: 12,
        payment: { create: { amount: 12, vatAmount: 0.99 } },
      },
    });
  });

  afterAll(async () => {
    if (studentId) await prisma.student.deleteMany({ where: { id: studentId } });
    if (teacherId) {
      await prisma.calendarEntry.deleteMany({ where: { teacherId } });
      await prisma.scheduleRule.deleteMany({ where: { teacherId } });
      await prisma.teacherRoom.deleteMany({ where: { teacherId } });
      if (roomId) await prisma.room.deleteMany({ where: { id: roomId } });
      await prisma.teacher.deleteMany({ where: { id: teacherId } });
      await prisma.account.deleteMany({ where: { id: accountId } });
    }
    await prisma.$disconnect();
  });

  it('teacher export: a class carries its VAT percent and total, a template its percent', async () => {
    const exported = await exportTeacherData(prisma, teacherId);
    expect(exported.classes.map((c) => ({ p: Number(c.vatPercent), t: Number(c.vatTotal) }))).toEqual([{ p: 9, t: 9.9 }]);
    expect(exported.recurringTemplates.map((t) => Number(t.vatPercent))).toEqual([21]);
  });

  it('student export: the payment carries its VAT amount', async () => {
    const exported = await exportStudentData(prisma, studentId);
    expect(Number(exported.bookings[0]?.payment?.vatAmount)).toBe(0.99);
  });
});

/** #911: an online class's link is the teacher's own data — exported, then cleared by erasure. */
describe('online class links in the teacher export and erasure (#911)', () => {
  const prisma = createPrismaClient();
  const suffix = `gdpr-link-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const teacherIds: string[] = [];
  const accountIds: string[] = [];
  const link = (name: string) => `https://zoom.example.invalid/my/${suffix}-${name}`;
  const economics = { roomCost: 0, minRate: 15, targetRate: 25, minStudents: 1, maxStudents: 10 };

  async function makeTeacher(tag: string): Promise<string> {
    const email = `${suffix}-${tag}@test.local`;
    const t = await prisma.teacher.create({
      data: { firstName: 'Link', lastName: 'Teacher', email, account: { create: { email } }, bio: '', pageSlug: `${suffix}-${tag}` },
      select: { id: true, accountId: true },
    });
    teacherIds.push(t.id);
    accountIds.push(t.accountId);
    return t.id;
  }

  async function onlineClass(
    teacherId: string,
    date: string,
    status: 'open' | 'completed',
    videoUrl: string,
    cancelledAt: Date | null = null,
  ): Promise<string> {
    const cls = await createClassFixture(prisma, {
      teacherId, teacherRoomId: null, format: 'online', videoUrl, classType: 'Online flow',
      date: new Date(date), startTime: hhmmToTime('18:00'), durationMinutes: 60,
      ...economics, status, cancelledAt,
    });
    return cls.id;
  }

  async function onlineTemplate(teacherId: string, videoUrl: string): Promise<string> {
    const tpl = await prisma.classTemplate.create({
      data: {
        scheduleRule: {
          create: {
            teacherId, kind: 'regular', classType: 'Online tpl', dayOfWeek: 2,
            startTime: hhmmToTime('07:00'), durationMinutes: 60, isActive: true,
          },
        },
        format: 'online',
        videoUrl,
        description: 'Online template',
        ...economics,
      },
      select: { id: true },
    });
    return tpl.id;
  }

  afterAll(async () => {
    await prisma.calendarEntry.deleteMany({ where: { teacherId: { in: teacherIds } } });
    await prisma.scheduleRule.deleteMany({ where: { teacherId: { in: teacherIds } } });
    await prisma.teacher.deleteMany({ where: { id: { in: teacherIds } } });
    await prisma.account.deleteMany({ where: { id: { in: accountIds } } });
    await prisma.$disconnect();
  });

  it('the export carries each class’s format and link', async () => {
    const teacherId = await makeTeacher('export');
    await onlineClass(teacherId, '2099-03-01', 'open', link('export'));
    const exported = await exportTeacherData(prisma, teacherId);
    expect(exported.classes).toEqual([
      expect.objectContaining({ classType: 'Online flow', format: 'online', videoUrl: link('export') }),
    ]);
  });

  it('erasure clears the link on every class and template of the teacher, and on no one else’s', async () => {
    const teacherId = await makeTeacher('erased');
    const upcoming = await onlineClass(teacherId, '2099-03-02', 'open', link('upcoming'));
    const completed = await onlineClass(teacherId, '2026-01-05', 'completed', link('completed'));
    const cancelled = await onlineClass(teacherId, '2099-03-03', 'open', link('cancelled'), new Date());
    const template = await onlineTemplate(teacherId, link('template'));
    const bystanderId = await makeTeacher('bystander');
    const bystanderClass = await onlineClass(bystanderId, '2099-03-02', 'open', link('bystander'));
    const bystanderTemplate = await onlineTemplate(bystanderId, link('bystander-tpl'));

    await expectErased(deleteTeacherAccount(prisma, teacherId));

    const classes = await prisma.class.findMany({
      where: { id: { in: [upcoming, completed, cancelled] } },
      select: { videoUrl: true, format: true },
    });
    expect(classes).toHaveLength(3);
    expect(classes.every((c) => c.videoUrl === null && c.format === 'online')).toBe(true);
    expect((await prisma.classTemplate.findUniqueOrThrow({ where: { id: template } })).videoUrl).toBeNull();

    expect((await prisma.class.findUniqueOrThrow({ where: { id: bystanderClass } })).videoUrl).toBe(link('bystander'));
    expect((await prisma.classTemplate.findUniqueOrThrow({ where: { id: bystanderTemplate } })).videoUrl).toBe(
      link('bystander-tpl'),
    );
  }, 20_000);

  it('clears the completed and cancelled classes before the erasure transaction opens', async () => {
    const teacherId = await makeTeacher('pre-clear');
    const completed = await onlineClass(teacherId, '2026-01-06', 'completed', link('pre-completed'));
    const cancelled = await onlineClass(teacherId, '2099-03-05', 'open', link('pre-cancelled'), new Date());

    // The erasure's own pre-lock is its lock call with `entries`; read what a
    // second connection sees at that moment.
    const seen: Array<string | null> = [];
    const original = dbLocks.lockClassRowsOrdered;
    const spy = vi.spyOn(dbLocks, 'lockClassRowsOrdered').mockImplementation(async (tx, source) => {
      if (source.entries === true) {
        const rows = await prisma.class.findMany({
          where: { id: { in: [completed, cancelled] } },
          select: { videoUrl: true },
        });
        seen.push(...rows.map((r) => r.videoUrl));
      }
      return original(tx, source);
    });
    onTestFinished(() => spy.mockRestore());

    await expectErased(deleteTeacherAccount(prisma, teacherId));
    expect(seen).toEqual([null, null]);
  }, 20_000);

  it('a failed pre-clear throws a retryable error and erases nothing', async () => {
    const teacherId = await makeTeacher('pre-clear-fails');
    const upcoming = await onlineClass(teacherId, '2099-03-06', 'open', link('kept-upcoming'));
    const completed = await onlineClass(teacherId, '2026-01-07', 'completed', link('kept-completed'));

    // The pre-clear is the erasure's first lock call without `entries`.
    const original = dbLocks.lockClassRowsOrdered;
    const spy = vi.spyOn(dbLocks, 'lockClassRowsOrdered').mockImplementation(async (tx, source) => {
      if (source.entries !== true) throw typedCallError(pgCause('55P03', 'canceling statement due to lock timeout'));
      return original(tx, source);
    });
    onTestFinished(() => spy.mockRestore());

    const err: unknown = await deleteTeacherAccount(prisma, teacherId).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).not.toBeNull();
    expect(isTransientDbError(err)).toBe(true);
    expect((await prisma.teacher.findUniqueOrThrow({ where: { id: teacherId } })).deletedAt).toBeNull();
    const links = await prisma.class.findMany({ where: { id: { in: [upcoming, completed] } }, select: { videoUrl: true } });
    expect(links.map((l) => l.videoUrl).sort()).toEqual([link('kept-completed'), link('kept-upcoming')].sort());
  }, 20_000);

  it('the post-commit pass clears a link the pre-clear missed, and logs when it fails', async () => {
    const missed = await makeTeacher('backstop');
    const missedClass = await onlineClass(missed, '2026-01-08', 'completed', link('backstop'));
    const failed = await makeTeacher('backstop-fails');
    const failedClass = await onlineClass(failed, '2026-01-09', 'completed', link('backstop-fails'));
    const upcoming = await onlineClass(failed, '2099-03-07', 'open', link('in-tx'));
    const template = await onlineTemplate(failed, link('tpl-in-tx'));

    // Lock calls without `entries`, in order: the pre-clear, then the
    // post-commit pass. The pre-clear is made to miss (lock nothing); the
    // pass either runs for real or, for the second teacher, fails.
    let calls = 0;
    let failPass = false;
    const original = dbLocks.lockClassRowsOrdered;
    const spy = vi.spyOn(dbLocks, 'lockClassRowsOrdered').mockImplementation(async (tx, source) => {
      if (source.entries === true) return original(tx, source);
      calls += 1;
      if (calls % 2 === 1) return [];
      if (failPass) throw new Error('post-commit clear failed');
      return original(tx, source);
    });
    onTestFinished(() => spy.mockRestore());
    const error = vi.spyOn(log, 'error').mockImplementation(() => undefined);
    onTestFinished(() => error.mockRestore());

    await expectErased(deleteTeacherAccount(prisma, missed));
    expect((await prisma.class.findUniqueOrThrow({ where: { id: missedClass } })).videoUrl).toBeNull();

    failPass = true;
    await expectErased(deleteTeacherAccount(prisma, failed));
    expect((await prisma.class.findUniqueOrThrow({ where: { id: failedClass } })).videoUrl).toBe(link('backstop-fails'));
    // The live class and the template are cleared inside the erasure itself.
    expect((await prisma.class.findUniqueOrThrow({ where: { id: upcoming } })).videoUrl).toBeNull();
    expect((await prisma.classTemplate.findUniqueOrThrow({ where: { id: template } })).videoUrl).toBeNull();
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ teacherId: failed }),
      'teacher erasure: the class video links were not cleared',
    );
  }, 20_000);
});

/** #912: what a donation class recorded is part of what an export tells the subject. */
describe('exports carry the donation fields (#912)', () => {
  const prisma = createPrismaClient();
  const suffix = `gdpr-don-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const invitedAt = new Date('2026-06-02T10:00:00Z');
  const hiddenAt = new Date('2026-06-03T10:00:00Z');
  let teacherId: string;
  let accountId: string;
  let studentId: string;
  let roomId: string;

  beforeAll(async () => {
    const teacher = await prisma.teacher.create({
      data: {
        firstName: 'Don', lastName: 'Teacher', email: `${suffix}@test.local`,
        account: { create: { email: `${suffix}@test.local` } },
        bio: '', pageSlug: suffix,
      },
      select: { id: true, accountId: true },
    });
    teacherId = teacher.id;
    accountId = teacher.accountId;
    const room = await prisma.room.create({
      data: {
        venueName: 'Don Studio', address: `${suffix} St`, city: 'Utrecht', postcode: '3511',
        floor: '1', roomName: 'Main', maxCapacity: 20, createdById: teacherId,
      },
      select: { id: true },
    });
    roomId = room.id;
    const teacherRoom = await prisma.teacherRoom.create({
      data: { teacherId, roomId, capacityOverride: 15, rentalRate: 30 },
      select: { id: true },
    });
    const economics = { roomCost: 30, minRate: 40, targetRate: 80, minStudents: 1, maxStudents: 10 };
    const cls = await createClassFixture(prisma, {
      teacherId, teacherRoomId: teacherRoom.id, classType: 'Donation class',
      date: new Date('2026-06-01'), startTime: hhmmToTime('09:00'), durationMinutes: 60,
      ...economics, status: 'completed', pricingMode: 'donation', donationTotal: 42.5,
    });
    await prisma.classTemplate.create({
      data: {
        scheduleRule: {
          create: {
            teacherId, kind: 'regular', classType: 'Donation tpl', dayOfWeek: 3,
            startTime: hhmmToTime('11:00'), durationMinutes: 60, isActive: true,
          },
        },
        teacherRoom: { connect: { id: teacherRoom.id } },
        description: 'Donation template',
        ...economics,
        pricingMode: 'donation',
      },
    });
    const student = await prisma.student.create({
      data: { firstName: 'Don', lastName: 'Student', email: `${suffix}-s@test.local`, incomeTier: 2 },
      select: { id: true },
    });
    studentId = student.id;
    await prisma.registration.create({
      data: {
        classId: cls.id, studentId, status: 'attended', tierAtBooking: 2,
        donationInvitedAt: invitedAt, donationPromptHiddenAt: hiddenAt,
      },
    });
  });

  afterAll(async () => {
    if (studentId) await prisma.student.deleteMany({ where: { id: studentId } });
    if (teacherId) {
      await prisma.calendarEntry.deleteMany({ where: { teacherId } });
      await prisma.scheduleRule.deleteMany({ where: { teacherId } });
      await prisma.teacherRoom.deleteMany({ where: { teacherId } });
      if (roomId) await prisma.room.deleteMany({ where: { id: roomId } });
      await prisma.teacher.deleteMany({ where: { id: teacherId } });
      await prisma.account.deleteMany({ where: { id: accountId } });
    }
    await prisma.$disconnect();
  });

  it('the teacher export carries each class’s pricing mode and recorded total, and each template’s mode (#912)', async () => {
    const exported = await exportTeacherData(prisma, teacherId);
    expect(exported.classes).toHaveLength(1);
    expect(exported.classes[0]).toMatchObject({ pricingMode: 'donation' });
    expect(Number(exported.classes[0]?.donationTotal)).toBe(42.5);
    expect(exported.recurringTemplates).toHaveLength(1);
    expect(exported.recurringTemplates[0]).toMatchObject({ pricingMode: 'donation' });
  });

  it('the teacher export carries neither Registration timestamp (#912)', async () => {
    const serialised = JSON.stringify(await exportTeacherData(prisma, teacherId));
    expect(serialised).not.toContain('donationInvitedAt');
    expect(serialised).not.toContain('donationPromptHiddenAt');
  });

  it('the student export carries their own invitation and hide timestamps (#912)', async () => {
    const exported = await exportStudentData(prisma, studentId);
    expect(exported.bookings).toHaveLength(1);
    expect(exported.bookings[0]).toMatchObject({
      donationInvitedAt: invitedAt,
      donationPromptHiddenAt: hiddenAt,
    });
  });
});

/** #986: a substitute's name is a third person's, typed by the teacher. */
describe('substitute names in the teacher export and erasure (#986)', () => {
  const prisma = createPrismaClient();
  const suffix = `gdpr-sub-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const teacherIds: string[] = [];
  const accountIds: string[] = [];
  const economics = { roomCost: 0, minRate: 15, targetRate: 25, minStudents: 1, maxStudents: 10 };

  async function makeTeacher(tag: string): Promise<string> {
    const email = `${suffix}-${tag}@test.local`;
    const t = await prisma.teacher.create({
      data: {
        firstName: 'Sub', lastName: 'Teacher', email, account: { create: { email } }, bio: '',
        pageSlug: `${suffix}-${tag}`, defaultTimezone: 'UTC',
      },
      select: { id: true, accountId: true },
    });
    teacherIds.push(t.id);
    accountIds.push(t.accountId);
    return t.id;
  }

  /** A named class of the teacher's; returns its entry id. */
  async function namedClass(
    teacherId: string,
    date: Date,
    status: 'open' | 'in_progress' | 'completed',
    name: string,
  ): Promise<string> {
    const cls = await createClassFixture(prisma, {
      teacherId, teacherRoomId: null, format: 'online', classType: 'Covered flow',
      date, startTime: hhmmToTime('18:00'), durationMinutes: 60, ...economics, status,
    });
    await prisma.calendarEntry.update({ where: { id: cls.calendarEntry.id }, data: { substituteName: name } });
    return cls.calendarEntry.id;
  }

  async function namedStudio(teacherId: string, date: Date, name: string): Promise<string> {
    const sc = await createStudioClassFixture(prisma, {
      teacherId, classType: 'Covered studio', date, startTime: hhmmToTime('09:00'), durationMinutes: 60,
      location: 'Studio', hourlyRate: 40,
    });
    await prisma.calendarEntry.update({ where: { id: sc.calendarEntry.id }, data: { substituteName: name } });
    return sc.calendarEntry.id;
  }

  const today = () => startOfLocalDay(new Date(), 'UTC');
  const daysFromToday = (n: number) => new Date(today().getTime() + n * 24 * 60 * 60 * 1000);
  const entry = (id: string) => prisma.calendarEntry.findUniqueOrThrow({ where: { id } });

  afterAll(async () => {
    await prisma.calendarEntry.deleteMany({ where: { teacherId: { in: teacherIds } } });
    await prisma.teacher.deleteMany({ where: { id: { in: teacherIds } } });
    await prisma.account.deleteMany({ where: { id: { in: accountIds } } });
    await prisma.$disconnect();
  });

  it('erasure cancels a substituted upcoming class and a future studio class, and clears both names', async () => {
    const teacherId = await makeTeacher('cancelled');
    const upcoming = await namedClass(teacherId, daysFromToday(30), 'open', 'Anna');
    const studio = await namedStudio(teacherId, daysFromToday(31), 'Bram');

    await expectErased(deleteTeacherAccount(prisma, teacherId));

    for (const id of [upcoming, studio]) {
      const row = await entry(id);
      expect(row.cancelledAt).not.toBeNull();
      expect(row.substituteName).toBeNull();
    }
  }, 20_000);

  it('the teacher export carries the substitute of a class and of a studio class', async () => {
    const teacherId = await makeTeacher('export');
    await namedClass(teacherId, daysFromToday(30), 'open', 'Anna');
    await namedStudio(teacherId, daysFromToday(31), 'Bram');
    await createClassFixture(prisma, {
      teacherId, teacherRoomId: null, format: 'online', classType: 'Own flow',
      date: daysFromToday(32), startTime: hhmmToTime('18:00'), durationMinutes: 60, ...economics, status: 'open',
    });

    const exported = await exportTeacherData(prisma, teacherId);
    expect(exported!.classes.map((c) => [c.classType, c.substituteName]).sort()).toEqual([
      ['Covered flow', 'Anna'],
      ['Own flow', null],
    ]);
    expect(exported!.studioClasses.map((c) => c.substituteName)).toEqual(['Bram']);
  });

  it('erasure leaves no name on a completed class, one in progress, or a past or today\'s studio entry', async () => {
    const teacherId = await makeTeacher('kept');
    const kept = {
      completed: await namedClass(teacherId, daysFromToday(-3), 'completed', 'Anna'),
      inProgress: await namedClass(teacherId, daysFromToday(-1), 'in_progress', 'Bram'),
      pastStudio: await namedStudio(teacherId, daysFromToday(-2), 'Cleo'),
      todayStudio: await namedStudio(teacherId, daysFromToday(0), 'Dana'),
    };
    // A decoy the pass must not reach: another teacher's named class.
    const otherId = await makeTeacher('decoy');
    const decoy = await namedClass(otherId, daysFromToday(-3), 'completed', 'Eli');

    await expectErased(deleteTeacherAccount(prisma, teacherId));

    for (const [label, id] of Object.entries(kept)) {
      const row = await entry(id);
      expect(row.substituteName, label).toBeNull();
      // These are not cancelled by the erasure: they stay as income records.
      expect(row.cancelledAt, label).toBeNull();
    }
    expect((await entry(decoy)).substituteName).toBe('Eli');
  }, 20_000);

  it('a repeated erasure clears a name an earlier one left, and still reports already-erased', async () => {
    const teacherId = await makeTeacher('repeat');
    const completed = await namedClass(teacherId, daysFromToday(-3), 'completed', 'Anna');
    const pastStudio = await namedStudio(teacherId, daysFromToday(-2), 'Bram');
    await expectErased(deleteTeacherAccount(prisma, teacherId));
    // What a failed first pass would have left.
    await prisma.calendarEntry.updateMany({
      where: { id: { in: [completed, pastStudio] } },
      data: { substituteName: 'Left' },
    });

    await expect(deleteTeacherAccount(prisma, teacherId)).resolves.toEqual({
      erased: false,
      reason: 'already-erased',
    });

    for (const id of [completed, pastStudio]) expect((await entry(id)).substituteName).toBeNull();
  }, 20_000);

  it('a failed own-class name pass still clears the studio names, and the erasure still reports done', async () => {
    const teacherId = await makeTeacher('half');
    const completed = await namedClass(teacherId, daysFromToday(-3), 'completed', 'Anna');
    const pastStudio = await namedStudio(teacherId, daysFromToday(-2), 'Bram');
    const original = dbLocks.lockClassRowsOrdered;
    const spy = vi
      .spyOn(dbLocks, 'lockClassRowsOrdered')
      .mockImplementation(async (tx, source) => {
        if (source.where.sql.includes('substituteName')) throw new Error('injected: name pass lock failed');
        return original(tx, source);
      });
    onTestFinished(() => spy.mockRestore());
    const logged = vi.spyOn(log, 'error').mockImplementation(() => undefined);
    onTestFinished(() => logged.mockRestore());

    await expectErased(deleteTeacherAccount(prisma, teacherId));

    expect((await entry(completed)).substituteName).toBe('Anna');
    expect((await entry(pastStudio)).substituteName).toBeNull();
    expect(logged).toHaveBeenCalledWith(
      expect.objectContaining({ teacherId }),
      'teacher erasure: the class substitute names were not cleared',
    );
  }, 20_000);
});
