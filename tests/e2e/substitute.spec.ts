import { test, expect } from './fixtures';
import { createGuardedPrismaClient } from './prisma';
import { accountIdOfTeacher, accountIdOfStudent } from './account-helpers';
import { uniqueSuffix, seedSession, sessionCookie, cookie } from '../helpers';
import { hhmmToTime } from '@/lib/time-of-day';
import { createClassFixture } from '../class-fixtures';

/**
 * A substitute end to end (#986): the teacher names one on an open class with
 * a booking and confirms telling the student; the student sees the notice and
 * the line; the public page shows it; the class completes and the teacher
 * ticks the share off; the report leaves the class out of its counts. A
 * second class completes unnamed and is named afterwards.
 */

const prisma = createGuardedPrismaClient();
const suffix = uniqueSuffix();

test.describe('Substitute teacher — name, notice, split and report', () => {
  test.describe.configure({ mode: 'serial' });

  const teacherEmail = `e2e-substitute-teacher-${suffix}@test.local`;
  const studentEmail = `e2e-substitute-student-${suffix}@test.local`;
  const slug = `e2e-substitute-${suffix}`;
  const COVERED = `Covered Flow ${suffix}`;
  const LATER = `Named Later ${suffix}`;
  // Undefined until beforeAll has created them, so afterAll deletes only by ids that exist.
  let teacherId: string | undefined;
  let studentId: string | undefined;
  let roomId: string | undefined;
  let teacherAccountId: string | undefined;
  let studentAccountId: string | undefined;
  const classIds: string[] = [];
  let coveredId = '';
  let coveredEntryId = '';
  let completeUnnamed: () => Promise<string> = async () => '';
  let studentToken = '';
  let teacherToken = '';

  test.beforeAll(async ({ request }) => {
    await prisma.$connect();

    const teacher = await prisma.teacher.create({
      data: {
        firstName: 'Substitute',
        lastName: 'Owner',
        email: teacherEmail,
        account: { create: { email: teacherEmail } },
        bio: 'Fixture for the substitute e2e',
        pageSlug: slug,
        defaultTimezone: 'UTC',
      },
    });
    teacherId = teacher.id;
    teacherAccountId = await accountIdOfTeacher(prisma, teacher.id);
    teacherToken = await seedSession(prisma, teacherAccountId);

    const room = await prisma.room.create({
      data: {
        venueName: 'Substitute Studio',
        address: `${suffix} Substitute St`,
        city: 'Amsterdam',
        postcode: '1000AA',
        maxCapacity: 10,
        createdById: teacher.id,
      },
    });
    roomId = room.id;
    const teacherRoom = await prisma.teacherRoom.create({
      data: { teacherId: teacher.id, roomId: room.id, capacityOverride: 10, rentalRate: 0 },
    });

    const student = await prisma.student.create({
      data: {
        firstName: 'Substitute',
        lastName: 'Student',
        email: studentEmail,
        account: { create: { email: studentEmail } },
        claimedAt: new Date(),
        incomeTier: 3,
      },
    });
    studentId = student.id;
    studentAccountId = await accountIdOfStudent(prisma, student.id);
    studentToken = await seedSession(prisma, studentAccountId);

    const day = (offset: number): Date => {
      const d = new Date();
      d.setUTCDate(d.getUTCDate() + offset);
      d.setUTCHours(0, 0, 0, 0);
      return d;
    };
    const own = {
      teacherId: teacher.id,
      teacherRoomId: teacherRoom.id,
      startTime: hhmmToTime('09:00'),
      durationMinutes: 60,
      roomCost: 0,
      minRate: 10,
      targetRate: 20,
      minStudents: 1,
      maxStudents: 10,
    };
    const covered = await createClassFixture(prisma, { ...own, classType: COVERED, date: day(7), status: 'open' });
    coveredId = covered.id;
    coveredEntryId = covered.calendarEntry.id;
    classIds.push(coveredId);
    await prisma.registration.create({
      data: { classId: coveredId, studentId: student.id, tierAtBooking: 3, status: 'registered' },
    });
    // Completed without a name, yesterday. Created by `completeUnnamed` only
    // when the test reaches it: the report is read before then, and a class
    // left `in_progress` in the past would be finished by the server's own
    // sweep at a moment the test does not choose.
    completeUnnamed = async () => {
      const later = await createClassFixture(prisma, {
        ...own, classType: LATER, date: day(-1), status: 'completed', totalRevenue: 15, vatTotal: 0, totalStudents: 1,
      });
      classIds.push(later.id);
      await prisma.registration.create({
        data: { classId: later.id, studentId: student.id, tierAtBooking: 3, status: 'attended', price: 15 },
      });
      return later.id;
    };

    // `next dev` compiles each route on first request; warm the ones this test crosses.
    for (const [path, token] of [
      [`/class/${coveredId}`, teacherToken],
      ['/settings/reporting', teacherToken],
      ['/bookings', studentToken],
      ['/updates', studentToken],
      [`/${slug}`, studentToken],
    ] as const) {
      await request.get(path, { headers: cookie(token), maxRedirects: 0, timeout: 60_000 }).catch(() => undefined);
    }
  });

  test.afterAll(async () => {
    const accountIds = [teacherAccountId, studentAccountId].filter((id) => id !== undefined);
    if (classIds.length > 0) {
      await prisma.notification.deleteMany({ where: { relatedClassId: { in: classIds } } });
      await prisma.payment.deleteMany({ where: { registration: { classId: { in: classIds } } } });
      await prisma.registration.deleteMany({ where: { classId: { in: classIds } } });
    }
    if (teacherId !== undefined) {
      await prisma.teacherStudent.deleteMany({ where: { teacherId: { in: [teacherId] } } });
      await prisma.calendarEntry.deleteMany({ where: { teacherId: { in: [teacherId] } } });
      await prisma.teacherRoom.deleteMany({ where: { teacherId: { in: [teacherId] } } });
    }
    if (roomId !== undefined) await prisma.room.deleteMany({ where: { id: { in: [roomId] } } });
    if (accountIds.length > 0) {
      await prisma.session.deleteMany({ where: { accountId: { in: accountIds } } });
    }
    if (studentId !== undefined) await prisma.student.deleteMany({ where: { id: { in: [studentId] } } });
    if (teacherId !== undefined) await prisma.teacher.deleteMany({ where: { id: { in: [teacherId] } } });
    await prisma.account.deleteMany({ where: { email: { in: [teacherEmail, studentEmail] } } });
    await prisma.$disconnect();
  });

  test('a substitute: name, tell the student, complete, mark paid, and the report (#986)', async ({
    page,
    context,
    request,
  }) => {
    const as = async (token: string) => {
      await context.clearCookies();
      await context.addCookies([sessionCookie(token)]);
    };

    // The teacher names a substitute; one booked student will be told, so it asks first.
    await as(teacherToken);
    await page.goto(`/class/${coveredId}`);
    await page.getByRole('button', { name: 'Add substitute teacher' }).click();
    await page.getByLabel("Substitute's name").fill('Anna de Vries');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await page.getByRole('button', { name: 'Save and tell 1 student' }).click();
    await expect(page.getByText('Substitute: Anna de Vries')).toBeVisible();
    await expect(page.getByText('For Anna de Vries (estimate)')).toBeVisible();

    // The student is told, and sees the line on the booking.
    await as(studentToken);
    await page.goto('/updates');
    await expect(page.getByText(`Substitute for ${COVERED}`).first()).toBeVisible();
    await page.goto('/bookings');
    await expect(page.getByText('Substitute: Anna de Vries')).toBeVisible();

    // Anyone sees it on the public page.
    await context.clearCookies();
    await page.goto(`/${slug}`);
    await expect(page.getByText('Substitute: Anna de Vries')).toBeVisible();

    // Move the class into its past so completion opens, then finish it as the teacher.
    await prisma.calendarEntry.update({
      where: { id: coveredEntryId },
      data: { date: new Date('2026-06-01T00:00:00Z') },
    });
    await prisma.class.update({ where: { id: coveredId }, data: { status: 'in_progress' } });
    const done = await request.post(`/api/classes/${coveredId}/complete`, { headers: cookie(teacherToken) });
    expect(done.ok()).toBe(true);

    // The breakdown gives the earnings to the substitute, and the teacher ticks them off.
    await as(teacherToken);
    await page.goto(`/class/${coveredId}`);
    await expect(page.getByText('For Anna de Vries', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Mark as paid' }).click();
    await expect(page.getByText('✓ Paid', { exact: true })).toBeVisible();

    // The report counts neither the class nor its student.
    await page.goto('/settings/reporting');
    await expect(page.getByText('0 classes · 0 students reached')).toBeVisible();

    // A class that completed unnamed counts until it is named, which takes one step, and is ticked off.
    const laterId = await completeUnnamed();
    await page.goto('/settings/reporting');
    await expect(page.getByText('1 classes · 1 student reached')).toBeVisible();
    await page.goto(`/class/${laterId}`);
    await page.getByRole('button', { name: 'Add substitute teacher' }).click();
    await page.getByLabel("Substitute's name").fill('Bram');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByText('For Bram', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Mark as paid' }).click();
    await expect(page.getByText('✓ Paid', { exact: true })).toBeVisible();
    await page.goto('/settings/reporting');
    await expect(page.getByText('0 classes · 0 students reached')).toBeVisible();
  });
});
