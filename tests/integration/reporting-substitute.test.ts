import { describe, it, expect, afterAll } from 'vitest';
import { BASE_URL, cookie, uniqueSuffix, seedSession, teardownTeacher } from '../helpers';
import { createClassFixture, createStudioClassFixture } from '../class-fixtures';
import { hhmmToTime } from '@/lib/time-of-day';
import { createPrismaClient } from '@/lib/prisma-client';

const prisma = createPrismaClient();
const suffix = uniqueSuffix();

/**
 * `/settings/reporting` with classes a substitute taught (#986, decision 15):
 * they leave the counts, an own class keeps its room cost and its shortfall,
 * and the empty state reads whether anything completed, not the class count.
 */
describe('GET /settings/reporting — covered classes (#986)', () => {
  const teacherIds: string[] = [];
  const studentIds: string[] = [];
  let seq = 0;

  async function teacher(): Promise<{ id: string; token: string; teacherRoomId: string }> {
    seq += 1;
    const email = `report-sub-${seq}-${suffix}@test.local`;
    const t = await prisma.teacher.create({
      data: {
        firstName: 'Report', lastName: `Sub${seq}`, email, bio: 'x', pageSlug: `report-sub-${seq}-${suffix}`,
        defaultTimezone: 'UTC', account: { create: { email } },
      },
    });
    teacherIds.push(t.id);
    const room = await prisma.room.create({
      data: { venueName: 'Report Sub', address: 'a', city: 'Amsterdam', postcode: '1000AA', maxCapacity: 10, createdById: t.id },
    });
    const tr = await prisma.teacherRoom.create({ data: { teacherId: t.id, roomId: room.id, capacityOverride: 10, rentalRate: 20 } });
    return { id: t.id, token: await seedSession(prisma, t.accountId), teacherRoomId: tr.id };
  }

  async function completed(
    t: { id: string; teacherRoomId: string },
    o: { day: string; roomCost: number; totalRevenue: number; substituteName?: string },
  ): Promise<void> {
    const cls = await createClassFixture(prisma, {
      teacherId: t.id, teacherRoomId: t.teacherRoomId, classType: 'Reported', date: new Date(`${o.day}T00:00:00Z`),
      startTime: hhmmToTime('08:00'), durationMinutes: 60, roomCost: o.roomCost, totalRevenue: o.totalRevenue,
      vatTotal: 0, totalStudents: 1, minRate: 10, targetRate: 20, minStudents: 1, maxStudents: 10,
      status: 'completed', ...(o.substituteName === undefined ? {} : { substituteName: o.substituteName }),
    });
    const email = `report-sub-st-${studentIds.length}-${suffix}@test.local`;
    const s = await prisma.student.create({ data: { firstName: 'Rep', lastName: 'Student', email, incomeTier: 3 } });
    studentIds.push(s.id);
    await prisma.registration.create({ data: { classId: cls.id, studentId: s.id, status: 'attended', tierAtBooking: 3 } });
  }

  const page = async (token: string): Promise<string> => {
    const res = await fetch(`${BASE_URL}/settings/reporting`, { headers: cookie(token) });
    expect(res.status).toBe(200);
    return (await res.text()).replace(/<!-- -->/g, '');
  };
  const valueAfter = (html: string, label: string): string | undefined =>
    new RegExp(`${label}</span><span[^>]*><span[^>]*>([^<]*)<`).exec(html)?.[1];

  afterAll(async () => {
    await prisma.registration.deleteMany({ where: { studentId: { in: studentIds } } });
    await prisma.student.deleteMany({ where: { id: { in: studentIds } } });
    for (const id of teacherIds) {
      await prisma.calendarEntry.deleteMany({ where: { teacherId: id } });
      await prisma.teacherRoom.deleteMany({ where: { teacherId: id } });
      await prisma.room.deleteMany({ where: { createdById: id } });
      await teardownTeacher(prisma, id);
    }
    await prisma.$disconnect();
  });

  it('counts only the class the teacher taught, and keeps the covered class\'s room cost', async () => {
    const t = await teacher();
    await completed(t, { day: '2026-08-03', roomCost: 20, totalRevenue: 60 });
    await completed(t, { day: '2026-08-10', roomCost: 25, totalRevenue: 100, substituteName: 'Sam' });
    const html = await page(t.token);
    expect(html).toContain('1 classes · 1 student reached');
    expect(valueAfter(html, 'Your classes')).toBe('€40.00');
    expect(valueAfter(html, 'Room costs paid')).toBe('€45.00');
    expect(html).not.toContain('Sam');
  });

  it('shows the report, not the empty state, to a teacher whose only completed class was covered', async () => {
    const t = await teacher();
    await completed(t, { day: '2026-08-03', roomCost: 25, totalRevenue: 15, substituteName: 'Sam' });
    const html = await page(t.token);
    expect(html).not.toContain('Nothing to report yet');
    expect(html).toContain('0 classes · 0 students reached');
    expect(valueAfter(html, 'Your classes')).toBe('−€10.00');
    expect(valueAfter(html, 'Room costs paid')).toBe('€25.00');
  });

  it('shows the empty state to a teacher whose only rows are covered studio classes', async () => {
    const t = await teacher();
    await createStudioClassFixture(prisma, {
      teacherId: t.id, classType: 'Covered studio', date: new Date('2026-08-03T00:00:00Z'),
      startTime: hhmmToTime('08:00'), durationMinutes: 60, location: 'Loft', hourlyRate: 40, substituteName: 'Kim',
    });
    expect(await page(t.token)).toContain('Nothing to report yet');
  });
});
