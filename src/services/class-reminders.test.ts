import { describe, it, expect, beforeAll, afterAll, beforeEach, onTestFinished, vi } from 'vitest';
import {
  type PrismaClient,
  type ClassStatus,
  type RegistrationStatus,
  type ReminderChannel,
  type ReminderTiming,
} from '@/lib/prisma-client';
import crypto from 'crypto';
import { processClassReminders, reminderCandidateDates } from './class-reminders';
import { hhmmToTime } from '@/lib/time-of-day';
import { log } from '@/lib/log';
import * as timezone from '@/lib/timezone';
import * as emailTemplates from '@/lib/email-templates';
import { verifyUnsubscribeToken } from '@/lib/unsubscribe-token';
import { STUDENT_BOOKINGS_PATH } from '@/lib/notification-links';
import { createClassFixture, createStudioClassFixture } from '../../tests/class-fixtures';
import { scopeSweep } from '../../tests/scoped-sweep';
import { createPrismaClient } from '@/lib/prisma-client';

const deliverMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/email-lettermint', () => ({ deliverViaLettermint: deliverMock }));

const linkLookup = vi.hoisted(() => ({ failNext: false }));
vi.mock('./video-link-for-email', async (importActual) => {
  const actual = await importActual<typeof import('./video-link-for-email')>();
  return {
    ...actual,
    videoLinkForEmail: (...args: Parameters<typeof actual.videoLinkForEmail>) => {
      if (linkLookup.failNext) {
        linkLookup.failNext = false;
        return Promise.reject(new Error('link lookup down'));
      }
      return actual.videoLinkForEmail(...args);
    },
  };
});

vi.mock('@/lib/log', () => ({
  log: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

const prisma = createPrismaClient();
const uniqueSuffix = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
let n = 0;

function sendsTo(email: string): number {
  return deliverMock.mock.calls.filter(([args]) => args.to === email).length;
}

/** The one email sent to `email`, as handed to the adapter. */
function mailTo(email: string): { subject: string; html: string; headers?: Record<string, string> } {
  const calls = deliverMock.mock.calls.filter(([args]) => args.to === email);
  expect(calls).toHaveLength(1);
  return calls[0]![0] as { subject: string; html: string; headers?: Record<string, string> };
}

/** The target the mail's List-Unsubscribe header was signed for. */
function unsubscribeTargetOf(mail: { headers?: Record<string, string> }) {
  const url = /^<(.+)>$/.exec(mail.headers?.['List-Unsubscribe'] ?? '')?.[1];
  const token = url === undefined ? null : new URL(url).searchParams.get('t');
  return token === null ? null : verifyUnsubscribeToken(token);
}

const START = new Date('2099-06-10T18:00:00Z');
const MORNING = new Date('2099-06-10T07:00:00Z');
const MINUTE = 60 * 1000;
const { CLASS_REMINDER_EMAIL_FOOTER } = emailTemplates;

describe('reminderCandidateDates', () => {
  it('spans two UTC days back to three forward, at midnight', () => {
    expect(reminderCandidateDates(new Date('2099-06-10T23:30:00Z'))).toEqual({
      from: new Date('2099-06-08T00:00:00Z'),
      to: new Date('2099-06-13T00:00:00Z'),
    });
  });
});

describe('processClassReminders (DB)', () => {
  const teacherIds: string[] = [];
  const accountIds: string[] = [];
  const roomIds: string[] = [];
  const classIds: string[] = [];
  const studentIds: string[] = [];

  const savedApiKey = process.env.LETTERMINT_API_TOKEN;
  const savedDryRun = process.env.EMAIL_DRY_RUN;

  interface Fixture {
    teacherId: string;
    teacherEmail: string;
    classId: string;
    calendarEntryId: string;
  }

  /**
   * A sweep over `f` whose client runs `between` once, after the class's
   * registration read returns and before any of its claims: the reads it
   * judged due on are stale by the time it claims. The hook is attached
   * before `scopeSweep`, so it sees the sweep's own args.
   */
  function interposeBeforeClaims(f: Fixture, registrationId: string, between: () => Promise<void>) {
    const state = { interposed: 0, sawFixture: false };
    const client = prisma.$extends({
      query: {
        registration: {
          async findMany({ args, query }) {
            const rows = await query(args);
            // Keyed on the candidate read's shape: the only registration read
            // asking for unstamped rows.
            const where = args.where as { classReminderSentAt?: unknown } | undefined;
            if (where?.classReminderSentAt !== null || state.interposed > 0) return rows;
            state.interposed += 1;
            state.sawFixture = rows.some((r) => r.id === registrationId);
            await between();
            return rows;
          },
        },
      },
      // `$extends` returns a client missing `$on`; every method used is the real one.
    }) as unknown as PrismaClient;
    return {
      state,
      sweep: (now: Date) =>
        processClassReminders(scopeSweep(client, { Class: { calendarEntry: { teacherId: f.teacherId } } }).db, now),
    };
  }

  /** A teacher of the test's own (UTC unless overridden), with one class on 2099-06-10 at 18:00. */
  async function seed(
    teacherOverrides: Partial<{
      classReminder: ReminderTiming;
      classReminderChannel: ReminderChannel;
      defaultTimezone: string;
    }> = {},
    classOverrides: Partial<{
      status: ClassStatus;
      cancelledAt: Date;
      startTime: string;
      /** An online class, with this link (or none yet), instead of one in a room. */
      online: { videoUrl: string | null };
    }> = {},
  ): Promise<Fixture> {
    const k = n++;
    const teacherEmail = `classrem-teacher-${uniqueSuffix}-${k}@test.local`;
    const teacher = await prisma.teacher.create({
      data: {
        firstName: 'Remy',
        lastName: 'Teacher',
        email: teacherEmail,
        account: { create: { email: teacherEmail } },
        bio: 'Class reminder tests',
        pageSlug: `classrem-teacher-${uniqueSuffix}-${k}`,
        defaultTimezone: 'UTC',
        ...teacherOverrides,
      },
    });
    teacherIds.push(teacher.id);
    if (teacher.accountId !== null) accountIds.push(teacher.accountId);

    const room = await prisma.room.create({
      data: {
        venueName: 'ClassRem Studio',
        address: `${uniqueSuffix}-${k} ClassRem St`,
        city: 'Amsterdam',
        postcode: '1234CR',
        maxCapacity: 20,
        createdById: teacher.id,
      },
    });
    roomIds.push(room.id);
    const teacherRoom = await prisma.teacherRoom.create({
      data: { teacherId: teacher.id, roomId: room.id, capacityOverride: 15, rentalRate: 30 },
    });

    const place = classOverrides.online === undefined
      ? { teacherRoomId: teacherRoom.id, roomCost: 20 }
      : { teacherRoomId: null, format: 'online' as const, videoUrl: classOverrides.online.videoUrl, roomCost: 0 };
    const cls = await createClassFixture(prisma, {
      teacherId: teacher.id,
      ...place,
      classType: 'Flow',
      date: new Date('2099-06-10'),
      startTime: hhmmToTime(classOverrides.startTime ?? '18:00'),
      durationMinutes: 60,
      minRate: 15,
      targetRate: 25,
      minStudents: 1,
      maxStudents: 12,
      status: classOverrides.status ?? 'open',
      cancelledAt: classOverrides.cancelledAt ?? null,
    });
    classIds.push(cls.id);
    return { teacherId: teacher.id, teacherEmail, classId: cls.id, calendarEntryId: cls.calendarEntryId };
  }

  async function book(
    f: Fixture,
    studentOverrides: Partial<{ classReminder: ReminderTiming; classReminderChannel: ReminderChannel }> = {},
    regOverrides: Partial<{ registeredAt: Date; status: RegistrationStatus }> = {},
  ) {
    const student = await prisma.student.create({
      data: {
        firstName: 'Rem',
        lastName: 'Inder',
        email: `rem-${uniqueSuffix}-${n++}@test.local`,
        incomeTier: 3,
        ...studentOverrides,
      },
    });
    studentIds.push(student.id);
    const registration = await prisma.registration.create({
      data: {
        classId: f.classId,
        studentId: student.id,
        status: 'registered',
        tierAtBooking: 3,
        registeredAt: new Date('2099-06-01T00:00:00Z'),
        ...regOverrides,
      },
    });
    return { student, registration };
  }

  /** The sweep, narrowed to this fixture teacher's `Class` rows. */
  function run(f: Fixture, now: Date) {
    return processClassReminders(
      scopeSweep(prisma, { Class: { calendarEntry: { teacherId: f.teacherId } } }).db,
      now,
    );
  }

  const studentRows = (studentId: string) =>
    prisma.notification.findMany({
      where: { recipientType: 'student', recipientId: studentId, type: 'class_reminder' },
    });
  const teacherRows = (teacherId: string) =>
    prisma.notification.findMany({
      where: { recipientType: 'teacher', recipientId: teacherId, type: 'class_reminder' },
    });
  const stampOf = async (registrationId: string) =>
    (await prisma.registration.findUniqueOrThrow({ where: { id: registrationId } })).classReminderSentAt;

  beforeAll(() => {
    // Force the real-send path: a key is configured and dry-run is off.
    process.env.LETTERMINT_API_TOKEN = 'lm_test_dummy';
    delete process.env.EMAIL_DRY_RUN;
  });

  beforeEach(() => {
    deliverMock.mockReset();
    deliverMock.mockResolvedValue({ ok: true });
    vi.mocked(log.error).mockClear();
  });

  afterAll(async () => {
    if (savedApiKey === undefined) delete process.env.LETTERMINT_API_TOKEN;
    else process.env.LETTERMINT_API_TOKEN = savedApiKey;
    if (savedDryRun === undefined) delete process.env.EMAIL_DRY_RUN;
    else process.env.EMAIL_DRY_RUN = savedDryRun;

    // Every filter below is an `in` over an id array collected by the seeds: an
    // empty `in` matches nothing, so a failed seed cannot widen a delete.
    await prisma.notification.deleteMany({ where: { recipientId: { in: [...studentIds, ...teacherIds] } } });
    await prisma.registration.deleteMany({ where: { classId: { in: classIds } } });
    await prisma.calendarEntry.deleteMany({ where: { teacherId: { in: teacherIds } } });
    await prisma.student.deleteMany({ where: { id: { in: studentIds } } });
    await prisma.teacherRoom.deleteMany({ where: { teacherId: { in: teacherIds } } });
    await prisma.room.deleteMany({ where: { id: { in: roomIds } } });
    await prisma.teacher.deleteMany({ where: { id: { in: teacherIds } } });
    await prisma.account.deleteMany({ where: { id: { in: accountIds } } });
    await prisma.$disconnect();
  });

  it('reminds a morning_of / inbox_and_email student once, in the inbox and by email', async () => {
    const f = await seed({ classReminder: 'off' });
    const { student, registration } = await book(f, { classReminder: 'morning_of', classReminderChannel: 'inbox_and_email' });

    const result = await run(f, MORNING);

    expect(result.studentReminders).toBe(1);
    const rows = await studentRows(student.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.emailSent).toBe(true);
    expect(rows[0]!.relatedClassId).toBe(f.classId);
    expect(rows[0]!.title).toBe('Class reminder');
    expect(rows[0]!.body).toBe('Your Flow on Wednesday, 10 Jun at 18:00 with Remy.');
    const mail = mailTo(student.email);
    expect(mail.subject).toBe('Class reminder');
    expect(mail.html).toContain('Your Flow on Wednesday, 10 Jun at 18:00 with Remy.');
    expect(mail.html).toContain(CLASS_REMINDER_EMAIL_FOOTER);
    expect(mail.html).toContain(`${STUDENT_BOOKINGS_PATH}"`);
    expect(mail.html).not.toContain('/schedule"');
    expect(unsubscribeTargetOf(mail)).toEqual({ kind: 'student_reminders', subjectId: student.id });
    expect(mail.html).toContain('>Unsubscribe</a>');
    expect(await stampOf(registration.id)).toEqual(MORNING);
  });

  it('sends a reminder as class mail: no Reply-To, on the class route', async () => {
    const savedRoute = process.env.LETTERMINT_CLASS_ROUTE;
    process.env.LETTERMINT_CLASS_ROUTE = 'class-route-test';
    onTestFinished(() => {
      if (savedRoute === undefined) delete process.env.LETTERMINT_CLASS_ROUTE;
      else process.env.LETTERMINT_CLASS_ROUTE = savedRoute;
    });
    const f = await seed({ classReminder: 'off' });
    const { student } = await book(f, { classReminder: 'morning_of', classReminderChannel: 'email' });

    await run(f, MORNING);

    const payload = mailTo(student.email);
    expect(payload).not.toHaveProperty('replyTo');
    expect(payload).toHaveProperty('route', 'class-route-test');
  });

  it('sends once across two runs', async () => {
    const f = await seed({ classReminder: 'off' });
    const { student } = await book(f, { classReminder: 'morning_of', classReminderChannel: 'inbox_and_email' });

    const first = await run(f, MORNING);
    const second = await run(f, new Date(MORNING.getTime() + 5 * MINUTE));

    expect(first.studentReminders).toBe(1);
    expect(second.studentReminders).toBe(0);
    expect(await studentRows(student.id)).toHaveLength(1);
    expect(sendsTo(student.email)).toBe(1);
  });

  it('sends once when two sweeps overlap on the same registration', async () => {
    const f = await seed({ classReminder: 'off' });
    const { student } = await book(f, { classReminder: 'morning_of', classReminderChannel: 'inbox_and_email' });

    let interposed = 0;
    const overlapping = prisma.$extends({
      query: {
        registration: {
          async findMany({ args, query }) {
            const rows = await query(args);
            // Keyed on the candidate read's shape: the only registration read
            // asking for unstamped rows.
            const where = args.where as { classReminderSentAt?: unknown } | undefined;
            if (where?.classReminderSentAt !== null || interposed > 0) return rows;
            interposed += 1;
            // A whole second sweep, on a client built from the plain one so it
            // never re-enters this hook, landing between this sweep's read and
            // its claim — the scheduler tick and a cron request overlapping.
            await run(f, MORNING);
            return rows;
          },
        },
      },
      // `$extends` returns a client missing `$on`; every method used is the real one.
    }) as unknown as PrismaClient;

    const outer = await processClassReminders(
      scopeSweep(overlapping, { Class: { calendarEntry: { teacherId: f.teacherId } } }).db,
      MORNING,
    );

    expect(interposed).toBe(1);
    expect(sendsTo(student.email)).toBe(1);
    expect(await studentRows(student.id)).toHaveLength(1);
    // The interposed sweep won the claim; this one found it taken and skipped.
    expect(outer.studentReminders).toBe(0);
  });

  it('inbox-only writes a row and sends no email', async () => {
    const f = await seed({ classReminder: 'off' });
    const { student } = await book(f, { classReminder: 'morning_of', classReminderChannel: 'inbox' });

    const result = await run(f, MORNING);

    expect(result.studentReminders).toBe(1);
    expect(await studentRows(student.id)).toHaveLength(1);
    expect(sendsTo(student.email)).toBe(0);
  });

  it('email-only sends and writes no row, and stamps the registration', async () => {
    const f = await seed({ classReminder: 'off' });
    const { student, registration } = await book(f, { classReminder: 'morning_of', classReminderChannel: 'email' });

    const result = await run(f, MORNING);

    expect(result.studentReminders).toBe(1);
    expect(sendsTo(student.email)).toBe(1);
    expect(await studentRows(student.id)).toHaveLength(0);
    expect(await stampOf(registration.id)).toEqual(MORNING);
  });

  it('timing off: nothing, and no stamp', async () => {
    const f = await seed({ classReminder: 'off' });
    const { student, registration } = await book(f, { classReminder: 'off' });
    expect(await prisma.registration.count({ where: { id: registration.id, status: 'registered' } })).toBe(1);

    const result = await run(f, MORNING);

    expect(result.studentReminders).toBe(0);
    expect(await studentRows(student.id)).toHaveLength(0);
    expect(sendsTo(student.email)).toBe(0);
    expect(await stampOf(registration.id)).toBeNull();
  });

  it('skips a registration made after its reminder moment', async () => {
    const f = await seed({ classReminder: 'off' });
    const { student, registration } = await book(
      f,
      { classReminder: 'morning_of' },
      { registeredAt: new Date(MORNING.getTime() + MINUTE) },
    );
    expect(await prisma.registration.count({ where: { id: registration.id, status: 'registered' } })).toBe(1);

    const result = await run(f, new Date(MORNING.getTime() + 10 * MINUTE));

    expect(result.studentReminders).toBe(0);
    expect(await studentRows(student.id)).toHaveLength(0);
    expect(sendsTo(student.email)).toBe(0);
    expect(await stampOf(registration.id)).toBeNull();
  });

  it('skips a cancelled registration', async () => {
    const f = await seed({ classReminder: 'off' });
    const { student, registration } = await book(f, {}, { status: 'cancelled' });
    expect(await prisma.registration.count({ where: { id: registration.id } })).toBe(1);

    const result = await run(f, MORNING);

    expect(result.studentReminders).toBe(0);
    expect(await studentRows(student.id)).toHaveLength(0);
    expect(sendsTo(student.email)).toBe(0);
    expect(await stampOf(registration.id)).toBeNull();
  });

  it('sends nothing before the moment', async () => {
    const f = await seed();
    const { student, registration } = await book(f);
    expect(await prisma.registration.count({ where: { id: registration.id, status: 'registered' } })).toBe(1);

    const result = await run(f, new Date(MORNING.getTime() - MINUTE));

    expect(result).toEqual({ studentReminders: 0, teacherReminders: 0, emailFailures: 0 });
    expect(await studentRows(student.id)).toHaveLength(0);
    expect(await teacherRows(f.teacherId)).toHaveLength(0);
    expect(deliverMock).not.toHaveBeenCalled();
  });

  it('sends nothing at start', async () => {
    const f = await seed();
    const { student, registration } = await book(f);
    expect(await prisma.registration.count({ where: { id: registration.id, status: 'registered' } })).toBe(1);

    const result = await run(f, START);

    expect(result).toEqual({ studentReminders: 0, teacherReminders: 0, emailFailures: 0 });
    expect(await studentRows(student.id)).toHaveLength(0);
    expect(await teacherRows(f.teacherId)).toHaveLength(0);
    expect(deliverMock).not.toHaveBeenCalled();
    expect(await stampOf(registration.id)).toBeNull();
  });

  it('skips a class whose entry is cancelled', async () => {
    const f = await seed({}, { cancelledAt: new Date('2099-06-01T00:00:00Z') });
    const { student, registration } = await book(f);
    expect(await prisma.registration.count({ where: { id: registration.id, status: 'registered' } })).toBe(1);

    const result = await run(f, MORNING);

    expect(result).toEqual({ studentReminders: 0, teacherReminders: 0, emailFailures: 0 });
    expect(await studentRows(student.id)).toHaveLength(0);
    expect(await teacherRows(f.teacherId)).toHaveLength(0);
    expect(deliverMock).not.toHaveBeenCalled();
  });

  it('skips a draft class', async () => {
    const f = await seed({}, { status: 'draft' });
    const { student, registration } = await book(f);
    expect(await prisma.registration.count({ where: { id: registration.id, status: 'registered' } })).toBe(1);

    const result = await run(f, MORNING);

    expect(result).toEqual({ studentReminders: 0, teacherReminders: 0, emailFailures: 0 });
    expect(await studentRows(student.id)).toHaveLength(0);
    expect(await teacherRows(f.teacherId)).toHaveLength(0);
    expect(deliverMock).not.toHaveBeenCalled();
  });

  it('skips an erased student', async () => {
    const f = await seed({ classReminder: 'off' });
    const { student, registration } = await book(f);
    await prisma.student.update({ where: { id: student.id }, data: { deletedAt: new Date('2099-06-02T00:00:00Z') } });
    expect(await prisma.registration.count({ where: { id: registration.id, status: 'registered' } })).toBe(1);

    const result = await run(f, MORNING);

    expect(result.studentReminders).toBe(0);
    expect(await studentRows(student.id)).toHaveLength(0);
    expect(sendsTo(student.email)).toBe(0);
    expect(await stampOf(registration.id)).toBeNull();
  });

  describe('a class a substitute is teaching (#986)', () => {
    const cover = (f: Fixture) =>
      prisma.calendarEntry.updateMany({ where: { classes: { some: { id: f.classId } } }, data: { substituteName: 'Sam Rivers' } });

    it('reminds the student that a substitute is teaching, without either name', async () => {
      const f = await seed({ classReminder: 'off' });
      await cover(f);
      const { student } = await book(f, { classReminder: 'morning_of', classReminderChannel: 'inbox_and_email' });

      expect((await run(f, MORNING)).studentReminders).toBe(1);

      const rows = await studentRows(student.id);
      expect(rows[0]!.body).toBe('Your Flow on Wednesday, 10 Jun at 18:00. A substitute is teaching this class.');
      expect(mailTo(student.email).html).toContain('A substitute is teaching this class.');
      expect(mailTo(student.email).html).not.toContain('Sam');
    });

    it('does not remind the teacher, who is not teaching it, and leaves the stamp unset', async () => {
      const f = await seed({ classReminder: 'morning_of', classReminderChannel: 'inbox_and_email' });
      await cover(f);
      await book(f, { classReminder: 'off' });

      expect((await run(f, MORNING)).teacherReminders).toBe(0);

      expect(await teacherRows(f.teacherId)).toHaveLength(0);
      const cls = await prisma.class.findUniqueOrThrow({ where: { id: f.classId } });
      expect(cls.teacherReminderSentAt).toBeNull();
    });
  });

  it('reminds the teacher once, with the registration count', async () => {
    const f = await seed({ classReminder: 'morning_of', classReminderChannel: 'inbox_and_email' });
    await book(f, { classReminder: 'off' });
    await book(f, { classReminder: 'off' });
    // Neither counts as registered.
    await book(f, { classReminder: 'off' }, { status: 'cancelled' });
    await book(f, { classReminder: 'off' }, { status: 'late_cancel' });
    expect(await prisma.registration.count({ where: { classId: f.classId } })).toBe(4);

    const first = await run(f, MORNING);

    expect(first.teacherReminders).toBe(1);
    const rows = await teacherRows(f.teacherId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.body).toBe('Flow on Wednesday, 10 Jun at 18:00 — 2 registered so far.');
    expect(rows[0]!.emailSent).toBe(true);
    expect(rows[0]!.relatedClassId).toBe(f.classId);
    const mail = mailTo(f.teacherEmail);
    expect(mail.subject).toBe('Class reminder');
    expect(mail.html).toContain('Flow on Wednesday, 10 Jun at 18:00 — 2 registered so far.');
    expect(mail.html).toContain(CLASS_REMINDER_EMAIL_FOOTER);
    expect(mail.html).toContain('/schedule"');
    expect(mail.html).not.toContain(`${STUDENT_BOOKINGS_PATH}"`);
    expect(unsubscribeTargetOf(mail)).toEqual({ kind: 'teacher_reminders', subjectId: f.teacherId });
    const cls = await prisma.class.findUniqueOrThrow({ where: { id: f.classId } });
    expect(cls.teacherReminderSentAt).toEqual(MORNING);

    const second = await run(f, new Date(MORNING.getTime() + 5 * MINUTE));
    expect(second.teacherReminders).toBe(0);
    expect(await teacherRows(f.teacherId)).toHaveLength(1);
    expect(sendsTo(f.teacherEmail)).toBe(1);
  });

  describe('an online class (#911)', () => {
    const LINK = `https://example.invalid/online-911-${uniqueSuffix}`;

    it("emails the student the class's link, and keeps it out of the inbox row", async () => {
      const f = await seed({ classReminder: 'off' }, { online: { videoUrl: LINK } });
      const { student } = await book(f, { classReminder: 'morning_of', classReminderChannel: 'inbox_and_email' });

      await run(f, MORNING);

      const [row] = await studentRows(student.id);
      expect(row!.body).toBe('Your Flow on Wednesday, 10 Jun at 18:00 with Remy.');
      expect(row!.title).not.toContain(LINK);
      const mail = mailTo(student.email);
      expect(mail.html).toContain(`href="${LINK}"`);
      expect(mail.html).toContain('>Join the class</a>');
    });

    it('still sends the reminder, without the Join button, when the link lookup fails', async () => {
      const f = await seed({ classReminder: 'off' }, { online: { videoUrl: LINK } });
      const { student } = await book(f, { classReminder: 'morning_of', classReminderChannel: 'email' });
      linkLookup.failNext = true;

      const result = await run(f, MORNING);

      const mail = mailTo(student.email);
      expect(mail.html).not.toContain(LINK);
      expect(mail.html).not.toContain('Join the class');
      expect(result.emailFailures).toBe(0);
      expect(log.error).toHaveBeenCalledWith(
        expect.objectContaining({ classId: f.classId, recipientId: student.id }),
        expect.stringContaining('link'),
      );
    });

    it('emails the link the class holds when the reminder goes out', async () => {
      const f = await seed({ classReminder: 'off' }, { online: { videoUrl: LINK } });
      const { student } = await book(f, { classReminder: 'morning_of', classReminderChannel: 'email' });
      const replaced = `${LINK}-replaced`;
      await prisma.class.update({ where: { id: f.classId }, data: { videoUrl: replaced } });

      await run(f, MORNING);

      expect(mailTo(student.email).html).toContain(`href="${replaced}"`);
    });

    it('tells the student the link is still to come when the class has none', async () => {
      const f = await seed({ classReminder: 'off' }, { online: { videoUrl: null } });
      const { student } = await book(f, { classReminder: 'morning_of', classReminderChannel: 'inbox_and_email' });

      await run(f, MORNING);

      const [row] = await studentRows(student.id);
      expect(row!.body).toBe(
        'Your Flow on Wednesday, 10 Jun at 18:00 with Remy. Your teacher will share the video link before class.',
      );
      expect(mailTo(student.email).html).not.toContain('Join the class');
    });

    it('ends the teacher reminder with the no-link sentence when the class has no link', async () => {
      const f = await seed({ classReminder: 'morning_of', classReminderChannel: 'inbox_and_email' }, { online: { videoUrl: null } });
      await book(f, { classReminder: 'off' });

      await run(f, MORNING);

      const [row] = await teacherRows(f.teacherId);
      expect(row!.body).toBe(
        'Flow on Wednesday, 10 Jun at 18:00 — 1 registered so far. No video link yet — add one so your students can join.',
      );
      expect(mailTo(f.teacherEmail).html).not.toContain('Join the class');
    });

    it('leaves the teacher reminder as it is when the class has a link, and never emails the teacher the link', async () => {
      const f = await seed({ classReminder: 'morning_of', classReminderChannel: 'inbox_and_email' }, { online: { videoUrl: LINK } });
      await book(f, { classReminder: 'off' });

      await run(f, MORNING);

      const [row] = await teacherRows(f.teacherId);
      expect(row!.body).toBe('Flow on Wednesday, 10 Jun at 18:00 — 1 registered so far.');
      expect(mailTo(f.teacherEmail).html).not.toContain(LINK);
    });
  });

  it('reminds the teacher once when two sweeps overlap on the same class', async () => {
    const f = await seed({ classReminder: 'morning_of', classReminderChannel: 'inbox_and_email' });

    let interposed = 0;
    const overlapping = prisma.$extends({
      query: {
        class: {
          async findMany({ args, query }) {
            const rows = await query(args);
            if (interposed > 0) return rows;
            interposed += 1;
            // Same interleaving as the student case, on the candidate read.
            await run(f, MORNING);
            return rows;
          },
        },
      },
      // `$extends` returns a client missing `$on`; every method used is the real one.
    }) as unknown as PrismaClient;

    const outer = await processClassReminders(
      scopeSweep(overlapping, { Class: { calendarEntry: { teacherId: f.teacherId } } }).db,
      MORNING,
    );

    expect(interposed).toBe(1);
    expect(sendsTo(f.teacherEmail)).toBe(1);
    expect(await teacherRows(f.teacherId)).toHaveLength(1);
    expect(outer.teacherReminders).toBe(0);
  });

  it('skips the teacher of a class created after their moment, and still reminds its students', async () => {
    const f = await seed({ classReminder: 'morning_of', classReminderChannel: 'inbox' });
    await prisma.class.update({ where: { id: f.classId }, data: { createdAt: new Date(MORNING.getTime() + MINUTE) } });
    const { student, registration } = await book(f, { classReminder: 'morning_of', classReminderChannel: 'inbox' });

    const result = await run(f, new Date(MORNING.getTime() + 10 * MINUTE));

    expect(result).toEqual({ studentReminders: 1, teacherReminders: 0, emailFailures: 0 });
    expect(await stampOf(registration.id)).toEqual(new Date(MORNING.getTime() + 10 * MINUTE));
    expect(await studentRows(student.id)).toHaveLength(1);
    expect(await teacherRows(f.teacherId)).toHaveLength(0);
    expect((await prisma.class.findUniqueOrThrow({ where: { id: f.classId } })).teacherReminderSentAt).toBeNull();
  });

  it('teacher timing off: no teacher reminder, no stamp', async () => {
    const f = await seed({ classReminder: 'off' });
    await book(f, { classReminder: 'off' });
    expect(await prisma.class.count({ where: { id: f.classId, status: 'open' } })).toBe(1);

    const result = await run(f, MORNING);

    expect(result.teacherReminders).toBe(0);
    expect(await teacherRows(f.teacherId)).toHaveLength(0);
    expect(sendsTo(f.teacherEmail)).toBe(0);
    const cls = await prisma.class.findUniqueOrThrow({ where: { id: f.classId } });
    expect(cls.teacherReminderSentAt).toBeNull();
  });

  it('skips an erased teacher', async () => {
    const f = await seed({ classReminder: 'morning_of' });
    await prisma.teacher.update({ where: { id: f.teacherId }, data: { deletedAt: new Date('2099-06-02T00:00:00Z') } });
    expect(await prisma.class.count({ where: { id: f.classId, status: 'open' } })).toBe(1);

    const result = await run(f, MORNING);

    expect(result.teacherReminders).toBe(0);
    expect(await teacherRows(f.teacherId)).toHaveLength(0);
    expect(sendsTo(f.teacherEmail)).toBe(0);
  });

  it('never reminds about a studio class', async () => {
    const f = await seed({ classReminder: 'morning_of', classReminderChannel: 'inbox' });
    await createStudioClassFixture(prisma, {
      teacherId: f.teacherId,
      classType: 'Studio Flow',
      date: new Date('2099-06-10'),
      startTime: hhmmToTime('12:00'),
      durationMinutes: 60,
      location: 'Studio Loft',
      hourlyRate: 45,
    });
    expect(await prisma.calendarEntry.count({ where: { teacherId: f.teacherId, kind: 'studio' } })).toBe(1);

    const result = await run(f, MORNING);

    // The regular class alone accounts for every row the teacher received.
    expect(result.teacherReminders).toBe(1);
    const rows = await teacherRows(f.teacherId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.relatedClassId).toBe(f.classId);
  });

  it('a sweep whose every send fails rejects, keeps the stamp, and does not retry', async () => {
    const f = await seed({ classReminder: 'off' });
    const { student, registration } = await book(f, { classReminderChannel: 'email' });
    deliverMock.mockResolvedValueOnce({ ok: false, reason: 'boom' });

    await expect(run(f, MORNING)).rejects.toThrow(
      'class reminders: 1 reminder email(s) failed and will not be retried, 0 class(es) failed (1 student, 0 teacher reminders claimed)',
    );

    expect(sendsTo(student.email)).toBe(1);
    expect(await stampOf(registration.id)).toEqual(MORNING);
    expect(log.error).toHaveBeenCalledWith(expect.objectContaining({ reason: 'boom' }), expect.any(String));

    const second = await run(f, new Date(MORNING.getTime() + 5 * MINUTE));
    expect(second.studentReminders).toBe(0);
    expect(sendsTo(student.email)).toBe(1);
  });

  it('a send that throws is a failed send; the sweep carries on to the next student, then rejects', async () => {
    const f = await seed({ classReminder: 'off' });
    const a = await book(f, { classReminderChannel: 'email' });
    const b = await book(f, { classReminderChannel: 'email' });
    const thrown = new Error('socket hang up');
    deliverMock.mockRejectedValueOnce(thrown);

    await expect(run(f, MORNING)).rejects.toThrow(
      'class reminders: 1 reminder email(s) failed and will not be retried, 0 class(es) failed (2 student, 0 teacher reminders claimed)',
    );

    expect(deliverMock).toHaveBeenCalledTimes(2);
    expect(sendsTo(a.student.email)).toBe(1);
    expect(sendsTo(b.student.email)).toBe(1);
    expect(await stampOf(a.registration.id)).toEqual(MORNING);
    expect(await stampOf(b.registration.id)).toEqual(MORNING);
    // The seam folds the throw into a reported failure, so its message is the reason.
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ classId: f.classId, recipientType: 'student', reason: 'socket hang up' }),
      'class reminder email failed; not retried',
    );
  });

  it('a render that throws is a failed send of that reminder, not a failed class', async () => {
    const f = await seed({ classReminder: 'off' });
    const { student, registration } = await book(f, { classReminderChannel: 'email' });
    const thrown = new Error('render failed');
    const spy = vi.spyOn(emailTemplates, 'renderNotificationEmail').mockImplementationOnce(() => {
      throw thrown;
    });
    onTestFinished(() => spy.mockRestore());

    await expect(run(f, MORNING)).rejects.toThrow(
      'class reminders: 1 reminder email(s) failed and will not be retried, 0 class(es) failed (1 student, 0 teacher reminders claimed)',
    );

    expect(sendsTo(student.email)).toBe(0);
    expect(await stampOf(registration.id)).toEqual(MORNING);
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ classId: f.classId, err: thrown }),
      'class reminder email failed; not retried',
    );
  });

  it('one class failing does not stop the classes after it, and the sweep then rejects', async () => {
    const f1 = await seed({ classReminder: 'off' });
    const f2 = await seed({ classReminder: 'off' });
    const r1 = await book(f1, { classReminderChannel: 'inbox' });
    const r2 = await book(f2, { classReminderChannel: 'inbox' });
    // The sweep walks classes in `id` order: fail the first one it reaches.
    const [failing, later] = [f1, f2].sort((x, y) => (x.classId < y.classId ? -1 : 1)) as [Fixture, Fixture];
    const laterStudent = later === f1 ? r1 : r2;
    const failingStudent = later === f1 ? r2 : r1;
    const forced = new Error('forced registration read failure');
    const failingClient = prisma.$extends({
      query: {
        registration: {
          async findMany({ args, query }) {
            const where = args.where as { classId?: unknown } | undefined;
            if (where?.classId === failing.classId) throw forced;
            return query(args);
          },
        },
      },
      // `$extends` returns a client missing `$on`; every method used is the real one.
    }) as unknown as PrismaClient;
    const scoped = scopeSweep(failingClient, {
      Class: { calendarEntry: { teacherId: { in: [f1.teacherId, f2.teacherId] } } },
    });

    await expect(processClassReminders(scoped.db, MORNING)).rejects.toThrow(
      'class reminders: 0 reminder email(s) failed and will not be retried, 1 class(es) failed (1 student, 0 teacher reminders claimed)',
    );

    expect(await studentRows(laterStudent.student.id)).toHaveLength(1);
    expect(await stampOf(laterStudent.registration.id)).toEqual(MORNING);
    expect(await stampOf(failingStudent.registration.id)).toBeNull();
    expect(log.error).toHaveBeenCalledWith(
      { classId: failing.classId, err: forced },
      'class reminders failed for this class; the sweep carries on',
    );
  });

  it('skips a class whose start cannot be read, naming it once', async () => {
    const f = await seed({ classReminder: 'morning_of' });
    const { student, registration } = await book(f);
    expect(await prisma.registration.count({ where: { id: registration.id, status: 'registered' } })).toBe(1);
    const spy = vi.spyOn(timezone, 'classStartInstant').mockReturnValueOnce(new Date(Number.NaN));
    onTestFinished(() => spy.mockRestore());

    const result = await run(f, MORNING);

    expect(result).toEqual({ studentReminders: 0, teacherReminders: 0, emailFailures: 0 });
    expect(await studentRows(student.id)).toHaveLength(0);
    expect(log.error).toHaveBeenCalledWith({ classId: f.classId }, 'class reminders: unreadable class start; skipped');
  });

  it('reminds no one when the entry is cancelled between the candidate read and the claims', async () => {
    const f = await seed({ classReminder: 'morning_of', classReminderChannel: 'inbox_and_email' });
    const { student, registration } = await book(f, { classReminder: 'morning_of', classReminderChannel: 'inbox_and_email' });
    const { state, sweep } = interposeBeforeClaims(f, registration.id, async () => {
      await prisma.calendarEntry.update({ where: { id: f.calendarEntryId }, data: { cancelledAt: MORNING } });
    });

    const result = await sweep(MORNING);

    expect(state).toEqual({ interposed: 1, sawFixture: true });
    expect(result).toEqual({ studentReminders: 0, teacherReminders: 0, emailFailures: 0 });
    expect(deliverMock).not.toHaveBeenCalled();
    expect(await studentRows(student.id)).toHaveLength(0);
    expect(await teacherRows(f.teacherId)).toHaveLength(0);
    expect(await stampOf(registration.id)).toBeNull();
    expect((await prisma.class.findUniqueOrThrow({ where: { id: f.classId } })).teacherReminderSentAt).toBeNull();
  });

  it('reminds no one when the class leaves open between the candidate read and the claims', async () => {
    const f = await seed({ classReminder: 'morning_of', classReminderChannel: 'inbox_and_email' });
    const { student, registration } = await book(f, { classReminder: 'morning_of', classReminderChannel: 'inbox_and_email' });
    const { state, sweep } = interposeBeforeClaims(f, registration.id, async () => {
      await prisma.class.update({ where: { id: f.classId }, data: { status: 'in_progress' } });
    });

    const result = await sweep(MORNING);

    expect(state).toEqual({ interposed: 1, sawFixture: true });
    expect(result).toEqual({ studentReminders: 0, teacherReminders: 0, emailFailures: 0 });
    expect(deliverMock).not.toHaveBeenCalled();
    expect(await studentRows(student.id)).toHaveLength(0);
    expect(await teacherRows(f.teacherId)).toHaveLength(0);
    expect(await stampOf(registration.id)).toBeNull();
    expect((await prisma.class.findUniqueOrThrow({ where: { id: f.classId } })).teacherReminderSentAt).toBeNull();
  });

  it('skips a registration cancelled and rebooked after its moment between the read and the claim', async () => {
    const f = await seed({ classReminder: 'off' });
    const { student, registration } = await book(f, { classReminder: 'morning_of', classReminderChannel: 'inbox_and_email' });
    const rebookedAt = new Date(MORNING.getTime() + 5 * MINUTE);
    const { state, sweep } = interposeBeforeClaims(f, registration.id, async () => {
      await prisma.registration.update({
        where: { id: registration.id },
        data: { status: 'cancelled', cancelledAt: rebookedAt },
      });
      // The columns the claim reads, as a rebooking leaves them: booked again
      // after the moment, stamp cleared.
      await prisma.registration.update({
        where: { id: registration.id },
        data: { status: 'registered', cancelledAt: null, registeredAt: rebookedAt, classReminderSentAt: null },
      });
    });

    const result = await sweep(new Date(MORNING.getTime() + 10 * MINUTE));

    expect(state).toEqual({ interposed: 1, sawFixture: true });
    expect(result.studentReminders).toBe(0);
    expect(sendsTo(student.email)).toBe(0);
    expect(await studentRows(student.id)).toHaveLength(0);
    expect(await stampOf(registration.id)).toBeNull();
  });

  it("times reminders on the teacher's zone (Europe/Amsterdam, summer time)", async () => {
    // 18:00 CEST is 16:00Z: the student's one-hour-before moment is 15:00Z,
    // and the teacher's evening-before moment is 19:00 CEST the day before,
    // 17:00Z on 2099-06-09. Read in UTC, both would be two hours later.
    const f = await seed({
      defaultTimezone: 'Europe/Amsterdam',
      classReminder: 'evening_before',
      classReminderChannel: 'inbox',
    });
    const { student } = await book(f, { classReminder: 'one_hour_before', classReminderChannel: 'inbox' });

    const teacherBefore = await run(f, new Date('2099-06-09T16:59:00Z'));
    const teacherAt = await run(f, new Date('2099-06-09T17:00:00Z'));
    const studentBefore = await run(f, new Date('2099-06-10T14:59:00Z'));
    const studentAt = await run(f, new Date('2099-06-10T15:00:00Z'));

    expect(teacherBefore).toEqual({ studentReminders: 0, teacherReminders: 0, emailFailures: 0 });
    expect(teacherAt).toEqual({ studentReminders: 0, teacherReminders: 1, emailFailures: 0 });
    expect(studentBefore).toEqual({ studentReminders: 0, teacherReminders: 0, emailFailures: 0 });
    expect(studentAt).toEqual({ studentReminders: 1, teacherReminders: 0, emailFailures: 0 });
    expect(await teacherRows(f.teacherId)).toHaveLength(1);
    expect(await studentRows(student.id)).toHaveLength(1);
  });

  it("reads the class's start in the teacher's zone (America/New_York, summer time)", async () => {
    // 18:00 EDT is 22:00Z, so one hour before is 21:00Z. Read in UTC the start
    // would be 18:00Z, already past at 21:00Z.
    const f = await seed({
      defaultTimezone: 'America/New_York',
      classReminder: 'one_hour_before',
      classReminderChannel: 'inbox',
    });
    const { student } = await book(f, { classReminder: 'one_hour_before', classReminderChannel: 'inbox' });

    const result = await run(f, new Date('2099-06-10T21:00:00Z'));

    expect(result).toEqual({ studentReminders: 1, teacherReminders: 1, emailFailures: 0 });
    const rows = await studentRows(student.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.body).toBe('Your Flow on Wednesday, 10 Jun at 18:00 with Remy.');
    expect(await teacherRows(f.teacherId)).toHaveLength(1);
    // The teacher chose the inbox: no email, though the reminder went out.
    expect(sendsTo(f.teacherEmail)).toBe(0);
  });

  it("names the class's local day when its start falls on the next UTC day (America/New_York)", async () => {
    // 21:00 EDT on 10 June is 01:00Z on 11 June; one hour before is 00:00Z.
    const f = await seed(
      { defaultTimezone: 'America/New_York', classReminder: 'off' },
      { startTime: '21:00' },
    );
    const { student } = await book(f, { classReminder: 'one_hour_before', classReminderChannel: 'inbox' });

    const result = await run(f, new Date('2099-06-11T00:00:00Z'));

    expect(result.studentReminders).toBe(1);
    const rows = await studentRows(student.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.body).toBe('Your Flow on Wednesday, 10 Jun at 21:00 with Remy.');
  });

  it("a failed teacher send rejects the sweep and keeps the class's stamp; email-only writes no row", async () => {
    const f = await seed({ classReminder: 'morning_of', classReminderChannel: 'email' });
    deliverMock.mockResolvedValueOnce({ ok: false, reason: 'boom' });

    await expect(run(f, MORNING)).rejects.toThrow(
      'class reminders: 1 reminder email(s) failed and will not be retried, 0 class(es) failed (0 student, 1 teacher reminders claimed)',
    );

    expect(sendsTo(f.teacherEmail)).toBe(1);
    expect(await teacherRows(f.teacherId)).toHaveLength(0);
    expect((await prisma.class.findUniqueOrThrow({ where: { id: f.classId } })).teacherReminderSentAt).toEqual(MORNING);
  });
});
