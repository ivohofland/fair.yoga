import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { BASE_URL, freshIp, uniqueSuffix } from '../helpers';
import { createClassFixture, startedEarlierToday, wallSlotAt } from '../class-fixtures';
import { hhmmToTime } from '@/lib/time-of-day';
import { mintScheduleShareKey } from '@/services/schedule-share';
import { createPrismaClient } from '@/lib/prisma-client';

const prisma = createPrismaClient();
const suffix = uniqueSuffix();
const slug = `public-page-${suffix}`;
const STARTED_AT = startedEarlierToday(10);
const STARTED = `StartedFlow${suffix.replace(/\W/g, '')}`;
const UPCOMING = `UpcomingFlow${suffix.replace(/\W/g, '')}`;

describe('GET /[slug] (page) — the public class list', () => {
  let teacherId = '';

  beforeAll(async () => {
    const email = `public-page-${suffix}@test.local`;
    const teacher = await prisma.teacher.create({
      data: {
        firstName: 'Public',
        lastName: 'Page',
        email,
        bio: 'Public page fixture teacher',
        pageSlug: slug,
        defaultTimezone: 'UTC',
        account: { create: { email } },
      },
      select: { id: true },
    });
    teacherId = teacher.id;
    const room = await prisma.room.create({
      data: { venueName: 'Page Studio', address: 'a', city: 'Amsterdam', postcode: '1000AA', maxCapacity: 10, createdById: teacherId },
    });
    const tr = await prisma.teacherRoom.create({
      data: { teacherId, roomId: room.id, capacityOverride: 10, rentalRate: 20 },
    });
    const own = { teacherId, teacherRoomId: tr.id, roomCost: 20, minRate: 10, targetRate: 30, minStudents: 2, maxStudents: 10, status: 'open' as const };
    if (STARTED_AT !== null) {
      const started = wallSlotAt(STARTED_AT, 'UTC');
      await createClassFixture(prisma, { ...own, classType: STARTED, ...started, durationMinutes: 5 });
    }
    const tomorrow = new Date(Date.now() + 24 * 60 * 60_000);
    await createClassFixture(prisma, {
      ...own,
      classType: UPCOMING,
      date: new Date(`${tomorrow.toISOString().slice(0, 10)}T00:00:00Z`),
      startTime: hhmmToTime('10:00'),
      durationMinutes: 60,
    });
  });

  afterAll(async () => {
    await prisma.calendarEntry.deleteMany({ where: { teacherId } });
    await prisma.teacherRoom.deleteMany({ where: { teacherId } });
    await prisma.room.deleteMany({ where: { createdById: teacherId } });
    await prisma.teacher.delete({ where: { id: teacherId } });
    await prisma.$disconnect();
  });

  it.skipIf(STARTED_AT === null)('lists an upcoming open class and not one that started earlier today', async () => {
    const res = await fetch(`${BASE_URL}/${slug}`, { headers: freshIp() });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html.includes(UPCOMING), 'upcoming class listed').toBe(true);
    expect(html.includes(STARTED), 'started class listed').toBe(false);
  });

  it('names the substitute on the card and on the booking page, and the class stays bookable (#986)', async () => {
    const tr = await prisma.teacherRoom.findFirstOrThrow({ where: { teacherId } });
    const inTwoDays = new Date(Date.now() + 2 * 24 * 60 * 60_000);
    const covered = await createClassFixture(prisma, {
      teacherId, teacherRoomId: tr.id, roomCost: 20, minRate: 10, targetRate: 30, minStudents: 2, maxStudents: 10,
      status: 'open', classType: `Covered${suffix.replace(/\W/g, '')}`,
      date: new Date(`${inTwoDays.toISOString().slice(0, 10)}T00:00:00Z`), startTime: hhmmToTime('10:00'),
      durationMinutes: 60, substituteName: 'Sam <b>Rivers</b>',
    });
    const list = await (await fetch(`${BASE_URL}/${slug}`, { headers: freshIp() })).text();
    expect(list).toContain('Substitute: Sam &lt;b&gt;Rivers&lt;/b&gt;');
    expect(list).toContain(`/${slug}/book/${covered.id}`);
    const book = await fetch(`${BASE_URL}/${slug}/book/${covered.id}`, { headers: freshIp() });
    expect(book.status).toBe(200);
    expect(await book.text()).toContain('Sam &lt;b&gt;Rivers&lt;/b&gt; is teaching this class');
  });

  it('links the calendar feed only while sharing is on, and the href holds the key', async () => {
    const before = await (await fetch(`${BASE_URL}/${slug}`, { headers: freshIp() })).text();
    expect(before).not.toContain('webcal://');
    const key = mintScheduleShareKey();
    await prisma.teacher.update({ where: { id: teacherId }, data: { scheduleShareKey: key } });
    const on = await (await fetch(`${BASE_URL}/${slug}`, { headers: freshIp() })).text();
    expect(on).toMatch(new RegExp(`href="webcal://[^"]+/feed/${key}\\.ics"`));
    expect(on.replace(/<!-- -->/g, '')).toMatch(/Subscribe to Public(&#x27;|')s schedule/);
    await prisma.teacher.update({ where: { id: teacherId }, data: { scheduleShareKey: null } });
    const off = await (await fetch(`${BASE_URL}/${slug}`, { headers: freshIp() })).text();
    expect(off).not.toContain('webcal://');
  });
});
