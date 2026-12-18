import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createPrismaClient, type RegistrationStatus } from '@/lib/prisma-client';
import { hhmmToTime } from '@/lib/time-of-day';
import { createClassFixture, slotDate, slotTime } from '../../tests/class-fixtures';
import { completeClass } from './class-lifecycle';
import { claimCorrectionInvitation, recordDonationTotal } from './donations';

const prisma = createPrismaClient();
const uniqueSuffix = `donations-${Date.now()}`;

describe('completeClass on a donation class (#912)', () => {
  let teacherId: string;
  let roomId: string;
  let teacherRoomId: string;
  const studentIds: string[] = [];
  let classCounter = 0;
  let studentCounter = 0;

  const makeClass = (extra: { pricingMode?: 'tiered' | 'donation'; minRate?: number; targetRate?: number } = {}) => {
    classCounter += 1;
    return createClassFixture(prisma, {
      teacherId,
      teacherRoomId,
      classType: 'Vinyasa',
      date: slotDate('2026-06-01', classCounter),
      startTime: hhmmToTime(slotTime(540)),
      durationMinutes: 75,
      roomCost: 35,
      minRate: 0,
      targetRate: 0,
      minStudents: 1,
      maxStudents: 12,
      status: 'in_progress',
      settingsLocked: true,
      pricingMode: 'donation',
      ...extra,
    });
  };

  const seedStudent = async (i: number) => {
    const student = await prisma.student.create({
      data: {
        firstName: `Giver${i}`,
        lastName: 'Test',
        email: `giver-${i}-${uniqueSuffix}@test.local`,
        incomeTier: 3,
      },
    });
    studentIds.push(student.id);
    return student.id;
  };

  const register = async (
    classId: string,
    status: RegistrationStatus,
    extra: { isWalkIn?: boolean } = {},
  ) => {
    studentCounter += 1;
    const studentId = await seedStudent(studentCounter);
    const reg = await prisma.registration.create({
      data: { classId, studentId, status, tierAtBooking: 3, ...extra },
    });
    return { id: reg.id, studentId };
  };

  beforeAll(async () => {
    const teacher = await prisma.teacher.create({
      data: {
        firstName: 'Donation',
        lastName: 'Teacher',
        email: `donation-teacher-${uniqueSuffix}@test.local`,
        account: { create: { email: `donation-teacher-${uniqueSuffix}@test.local` } },
        bio: 'Test teacher for donation completion tests',
        pageSlug: `donation-teacher-${uniqueSuffix}`,
      },
    });
    teacherId = teacher.id;
    const room = await prisma.room.create({
      data: {
        venueName: 'Donation Studio',
        address: `${uniqueSuffix} Donation St`,
        city: 'Amsterdam',
        postcode: '5678CD',
        floor: '2',
        roomName: 'Main',
        maxCapacity: 20,
        createdById: teacherId,
      },
    });
    roomId = room.id;
    const teacherRoom = await prisma.teacherRoom.create({
      data: { teacherId, roomId, capacityOverride: 15, rentalRate: 35 },
    });
    teacherRoomId = teacherRoom.id;
  });

  afterAll(async () => {
    await prisma.notification.deleteMany({
      where: { OR: [{ relatedClass: { calendarEntry: { teacherId } } }, { recipientId: { in: [...studentIds, teacherId] } }] },
    });
    await prisma.payment.deleteMany({ where: { registration: { class: { calendarEntry: { teacherId } } } } });
    await prisma.registration.deleteMany({ where: { class: { calendarEntry: { teacherId } } } });
    await prisma.calendarEntry.deleteMany({ where: { teacherId } });
    for (const sid of studentIds) await prisma.student.delete({ where: { id: sid } });
    await prisma.teacherRoom.delete({ where: { id: teacherRoomId } });
    await prisma.room.delete({ where: { id: roomId } });
    await prisma.teacher.delete({ where: { id: teacherId } });
    await prisma.$disconnect();
  });

  it('writes no Payment, leaves the snapshot null and stamps exactly registered + attended (#912)', async () => {
    const cls = await makeClass();
    const regs = {
      registered: await register(cls.id, 'registered'),
      attended: await register(cls.id, 'attended'),
      walkIn: await register(cls.id, 'registered', { isWalkIn: true }),
      noShow: await register(cls.id, 'no_show'),
      lateCancel: await register(cls.id, 'late_cancel'),
      cancelled: await register(cls.id, 'cancelled'),
    };
    const result = await completeClass(prisma, cls.id, { sweepAt: new Date('2099-01-01T00:00:00Z') });
    expect(result.ok).toBe(true);

    expect(await prisma.payment.count({ where: { registration: { classId: cls.id } } })).toBe(0);
    const row = await prisma.class.findUniqueOrThrow({ where: { id: cls.id } });
    expect(row.status).toBe('completed');
    expect(row.totalRevenue).toBeNull();
    expect(row.vatTotal).toBeNull();
    expect(row.effectiveTeacherRate).toBeNull();
    expect(row.donationTotal).toBeNull();
    expect(row.totalStudents).toBe(5); // the CHARGED_STATUSES count, as tiered completion writes it

    const stamped = await prisma.registration.findMany({
      where: { classId: cls.id, donationInvitedAt: { not: null } },
      select: { id: true },
    });
    expect(stamped.map((r) => r.id).sort()).toEqual(
      [regs.registered.id, regs.attended.id, regs.walkIn.id].sort(),
    );

    const invites = await prisma.notification.findMany({
      where: { relatedClassId: cls.id, type: 'donation_invitation' },
    });
    expect(invites.map((n) => n.recipientId).sort()).toEqual(
      [regs.registered.studentId, regs.attended.studentId, regs.walkIn.studentId].sort(),
    );
    for (const n of invites) {
      expect(n.body).not.toMatch(/€|\d+[.,]\d{2}|IBAN|NL\d{2}/);
    }

    const notice = await prisma.notification.findFirstOrThrow({
      where: { relatedClassId: cls.id, recipientType: 'teacher' },
    });
    expect(notice.body).toMatch(/is complete — 3 students invited to give\.$/);
    expect(await prisma.registration.count({ where: { classId: cls.id, price: { not: null } } })).toBe(0);
  });

  it('tells the teacher of a covered donation class whose the recorded total is, without the name (#986)', async () => {
    const cls = await makeClass();
    await prisma.calendarEntry.update({ where: { id: cls.calendarEntryId }, data: { substituteName: 'Sam Rivers' } });
    await register(cls.id, 'attended');
    await completeClass(prisma, cls.id, { sweepAt: new Date('2099-01-01T00:00:00Z') });
    const notice = await prisma.notification.findFirstOrThrow({
      where: { relatedClassId: cls.id, recipientType: 'teacher' },
    });
    expect(notice.body).toMatch(
      /is complete — 1 student invited to give\. A substitute taught it: what is given, less room and VAT, is theirs\.$/,
    );
    expect(notice.body).not.toContain('Sam');
  });

  it('a donation class nobody came to completes with "No one to invite." (#912)', async () => {
    const cls = await makeClass();
    await register(cls.id, 'no_show');
    await completeClass(prisma, cls.id, { sweepAt: new Date('2099-01-01T00:00:00Z') });
    const notice = await prisma.notification.findFirstOrThrow({
      where: { relatedClassId: cls.id, recipientType: 'teacher' },
    });
    expect(notice.body).toMatch(/is complete\. No one to invite\.$/);
  });

  it('never re-stamps a booking already invited (#912)', async () => {
    const cls = await makeClass();
    const { id: regId } = await register(cls.id, 'attended');
    // A value completion cannot produce: it stamps the current time.
    const reserved = new Date('2000-01-01T00:00:00.000Z');
    await prisma.registration.update({ where: { id: regId }, data: { donationInvitedAt: reserved } });
    await completeClass(prisma, cls.id, { sweepAt: new Date('2099-01-01T00:00:00Z') });
    const after = await prisma.registration.findUniqueOrThrow({ where: { id: regId } });
    expect(after.donationInvitedAt?.toISOString()).toBe(reserved.toISOString());
    expect(await prisma.notification.count({ where: { relatedClassId: cls.id, type: 'donation_invitation' } })).toBe(0);
  });

  it('an erasure completion (finishedEarly) invites nobody (#912, Review Focus 2)', async () => {
    const cls = await makeClass();
    const { id: regId } = await register(cls.id, 'attended');
    await completeClass(prisma, cls.id, { finishedEarly: true });
    expect((await prisma.registration.findUniqueOrThrow({ where: { id: regId } })).donationInvitedAt).toBeNull();
    expect(await prisma.notification.count({ where: { relatedClassId: cls.id, type: 'donation_invitation' } })).toBe(0);
  });

  it('a tiered class still bills as before and stamps nothing (#912)', async () => {
    const cls = await makeClass({ pricingMode: 'tiered', minRate: 15, targetRate: 25 });
    await register(cls.id, 'attended');
    await completeClass(prisma, cls.id, { sweepAt: new Date('2099-01-01T00:00:00Z') });
    expect(await prisma.payment.count({ where: { registration: { classId: cls.id } } })).toBe(1);
    expect(await prisma.registration.count({ where: { classId: cls.id, donationInvitedAt: { not: null } } })).toBe(0);
  });
  describe('claimCorrectionInvitation (#912)', () => {
    const done = { sweepAt: new Date('2099-01-01T00:00:00Z') };

    it('a no_show corrected to attended after completion is invited once (#912)', async () => {
      const cls = await makeClass();
      const { id: regId } = await register(cls.id, 'no_show');
      await completeClass(prisma, cls.id, done);
      await prisma.registration.update({ where: { id: regId }, data: { status: 'attended' } });
      expect(await claimCorrectionInvitation(prisma, regId)).toBe('invited');
      expect(await claimCorrectionInvitation(prisma, regId)).toBe('not_invited');
      expect(await prisma.notification.count({ where: { relatedClassId: cls.id, type: 'donation_invitation' } })).toBe(1);
    });

    it('attended → no_show → attended again sends nothing new (#912, Review Focus 5)', async () => {
      const cls = await makeClass();
      const { id: regId } = await register(cls.id, 'attended');
      await completeClass(prisma, cls.id, done);
      await prisma.registration.update({ where: { id: regId }, data: { status: 'no_show' } });
      await prisma.registration.update({ where: { id: regId }, data: { status: 'attended' } });
      expect(await claimCorrectionInvitation(prisma, regId)).toBe('not_invited');
      expect(await prisma.notification.count({ where: { relatedClassId: cls.id, type: 'donation_invitation' } })).toBe(1);
    });

    it('a correction before completion does not invite on its own (#912)', async () => {
      const cls = await makeClass();
      const { id: regId } = await register(cls.id, 'attended');
      expect(await claimCorrectionInvitation(prisma, regId)).toBe('not_invited');
      expect((await prisma.registration.findUniqueOrThrow({ where: { id: regId } })).donationInvitedAt).toBeNull();
    });

    it('a tiered class is never invited (#912)', async () => {
      const cls = await makeClass({ pricingMode: 'tiered', minRate: 15, targetRate: 25 });
      const { id: regId } = await register(cls.id, 'no_show');
      await completeClass(prisma, cls.id, done);
      await prisma.registration.update({ where: { id: regId }, data: { status: 'attended' } });
      expect(await claimCorrectionInvitation(prisma, regId)).toBe('not_invited');
    });
  });
});

/** #986: the paid tick names an amount, so it goes when that amount moves. */
describe('recordDonationTotal and the substitute paid tick (#986)', () => {
  const suffix = `donsub-${Date.now()}`;
  let teacherId = '';
  let accountId = '';
  let roomId = '';
  let teacherRoomId = '';
  let counter = 0;
  const tickedAt = new Date('2026-06-02T10:00:00Z');

  /** A completed donation class with a 35.00 room, optionally covered and ticked. */
  async function makeCompleted(o: { donationTotal: number | null; substituteName?: string; ticked?: boolean }) {
    counter += 1;
    const cls = await createClassFixture(prisma, {
      teacherId, teacherRoomId, classType: 'Donation covered',
      date: slotDate('2026-03-01', counter), startTime: hhmmToTime('18:00'), durationMinutes: 60,
      roomCost: 35, minRate: 0, targetRate: 0, minStudents: 1, maxStudents: 12,
      status: 'completed', pricingMode: 'donation',
    });
    if (o.substituteName !== undefined) {
      await prisma.calendarEntry.update({ where: { id: cls.calendarEntry.id }, data: { substituteName: o.substituteName } });
    }
    await prisma.class.update({
      where: { id: cls.id },
      data: { donationTotal: o.donationTotal, substitutePaidAt: o.ticked ? tickedAt : null },
    });
    return cls.id;
  }

  const record = (classId: string, amount: number | null) => recordDonationTotal(prisma, teacherId, classId, amount);
  const row = (classId: string) => prisma.class.findUniqueOrThrow({ where: { id: classId } });

  beforeAll(async () => {
    const email = `${suffix}@test.local`;
    const teacher = await prisma.teacher.create({
      data: { firstName: 'DonSub', lastName: 'Teacher', email, bio: '', pageSlug: suffix, account: { create: { email } } },
      select: { id: true, accountId: true },
    });
    teacherId = teacher.id;
    accountId = teacher.accountId;
    const room = await prisma.room.create({
      data: {
        venueName: 'DonSub Studio', address: `${suffix} St`, city: 'Amsterdam', postcode: '5678CD',
        roomName: 'Main', maxCapacity: 20, createdById: teacherId,
      },
    });
    roomId = room.id;
    teacherRoomId = (await prisma.teacherRoom.create({
      data: { teacherId, roomId, capacityOverride: 15, rentalRate: 35 },
    })).id;
  });

  afterAll(async () => {
    await prisma.calendarEntry.deleteMany({ where: { teacherId } });
    await prisma.teacherRoom.deleteMany({ where: { teacherId } });
    await prisma.room.deleteMany({ where: { id: roomId } });
    await prisma.teacher.deleteMany({ where: { id: teacherId } });
    await prisma.account.deleteMany({ where: { id: accountId } });
  });

  it('a new total that changes the share clears the tick in the same write', async () => {
    const classId = await makeCompleted({ donationTotal: 100, substituteName: 'Anna', ticked: true });
    expect(await record(classId, 120)).toEqual({ ok: true, outcome: 'applied', donationTotal: 120 });
    const after = await row(classId);
    expect(Number(after.donationTotal)).toBe(120);
    expect(after.substitutePaidAt).toBeNull();
  });

  it('clearing the total makes the share unknown and clears the tick', async () => {
    const classId = await makeCompleted({ donationTotal: 100, substituteName: 'Anna', ticked: true });
    expect(await record(classId, null)).toMatchObject({ outcome: 'applied', donationTotal: null });
    expect((await row(classId)).substitutePaidAt).toBeNull();
  });

  it('a new total that leaves the share equal keeps the tick', async () => {
    // Both totals are below the 35.00 room, so the share is zero either way.
    const classId = await makeCompleted({ donationTotal: 10, substituteName: 'Anna', ticked: true });
    expect(await record(classId, 20)).toMatchObject({ outcome: 'applied', donationTotal: 20 });
    expect((await row(classId)).substitutePaidAt).toEqual(tickedAt);
  });

  it('the same total again is unchanged and keeps the tick', async () => {
    const classId = await makeCompleted({ donationTotal: 100, substituteName: 'Anna', ticked: true });
    expect(await record(classId, 100)).toEqual({ ok: true, outcome: 'unchanged', donationTotal: 100 });
    expect((await row(classId)).substitutePaidAt).toEqual(tickedAt);
  });

  it('an unsubstituted class is recorded as before, with no tick to touch', async () => {
    const classId = await makeCompleted({ donationTotal: null });
    expect(await record(classId, 80)).toEqual({ ok: true, outcome: 'applied', donationTotal: 80 });
    const after = await row(classId);
    expect(Number(after.donationTotal)).toBe(80);
    expect(after.substitutePaidAt).toBeNull();
  });
});
