import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { BASE_URL, cookie, freshIp, uniqueSuffix, seedSession } from '../helpers';
import { createStudioClassFixture, slotDate } from '../class-fixtures';
import { hhmmToTime } from '@/lib/time-of-day';
import { startOfLocalDay } from '@/lib/timezone';
import { createPrismaClient } from '@/lib/prisma-client';

const prisma = createPrismaClient();
const suffix = uniqueSuffix();

/** `PUT /api/studio-classes/[id]` and a substitute's name (#986). */
describe('substitute on a studio class (#986)', () => {
  let teacherId = '';
  let accountId = '';
  let token = '';
  let counter = 0;

  /** A studio class on a day of its own, before or after today, optionally named. */
  async function makeStudio(when: 'past' | 'future', o: { substituteName?: string; cancelled?: boolean } = {}) {
    counter += 1;
    const sc = await createStudioClassFixture(prisma, {
      teacherId,
      classType: `Studio sub ${counter}`,
      date: slotDate(startOfLocalDay(new Date(), 'UTC'), when === 'past' ? -counter : counter),
      startTime: hhmmToTime('09:00'),
      durationMinutes: 60,
      location: 'Community Studio',
      hourlyRate: 40,
      ...(o.cancelled ? { cancelledAt: new Date() } : {}),
    });
    if (o.substituteName !== undefined) {
      await prisma.calendarEntry.update({ where: { id: sc.calendarEntry.id }, data: { substituteName: o.substituteName } });
    }
    return { id: sc.id, entryId: sc.calendarEntry.id };
  }

  const put = (id: string, body: unknown) =>
    fetch(`${BASE_URL}/api/studio-classes/${id}`, {
      method: 'PUT',
      headers: { ...cookie(token), ...freshIp(), 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

  const entryOf = (s: { entryId: string }) => prisma.calendarEntry.findUniqueOrThrow({ where: { id: s.entryId } });

  beforeAll(async () => {
    await prisma.$connect();
    const email = `studiosub-${suffix}@test.local`;
    const teacher = await prisma.teacher.create({
      data: {
        firstName: 'Studio', lastName: 'Sub', email, bio: 'Studio substitute fixture',
        pageSlug: `studiosub-${suffix}`, defaultTimezone: 'UTC', account: { create: { email } },
      },
      select: { id: true, accountId: true },
    });
    teacherId = teacher.id;
    accountId = teacher.accountId;
    token = await seedSession(prisma, accountId);
    // `next dev` compiles a route on its first request.
    await put('warm-up', { studentCount: 1 }).catch(() => {});
  }, 60_000);

  afterAll(async () => {
    if (teacherId) {
      await prisma.calendarEntry.deleteMany({ where: { teacherId } });
      await prisma.session.deleteMany({ where: { accountId } });
      await prisma.teacher.deleteMany({ where: { id: teacherId } });
      await prisma.account.deleteMany({ where: { id: accountId } });
    }
    await prisma.$disconnect();
  });

  it('cancelling a substituted studio class clears the name in the same write', async () => {
    const s = await makeStudio('future', { substituteName: 'Anna' });
    const res = await put(s.id, { cancelledAt: new Date().toISOString() });
    expect(res.status).toBe(200);
    const entry = await entryOf(s);
    expect(entry.cancelledAt).not.toBeNull();
    expect(entry.substituteName).toBeNull();
  });
});
