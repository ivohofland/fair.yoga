import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { BASE_URL, cookie, freshIp, uniqueSuffix, seedSession } from '../helpers';
import { expectRefusal } from '../api-assertions';
import { createStudioClassFixture, slotDate } from '../class-fixtures';
import { raceBehindHolder } from '../holder-race';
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

  const ok = async (res: Response): Promise<{ substituteName: string | null; cancelledAt: string | null }> => {
    expect(res.status).toBe(200);
    return ((await res.json()) as { data: { substituteName: string | null; cancelledAt: string | null } }).data;
  };

  it('a future class: set, change and clear', async () => {
    const s = await makeStudio('future');
    expect((await ok(await put(s.id, { substituteName: '  Anna ' }))).substituteName).toBe('Anna');
    expect((await entryOf(s)).substituteName).toBe('Anna');
    expect((await ok(await put(s.id, { substituteName: 'Bram' }))).substituteName).toBe('Bram');
    expect((await ok(await put(s.id, { substituteName: '' }))).substituteName).toBeNull();
    expect((await entryOf(s)).substituteName).toBeNull();
    await put(s.id, { substituteName: 'Anna' });
    expect((await ok(await put(s.id, { substituteName: null }))).substituteName).toBeNull();
  });

  it('GET carries the name', async () => {
    const s = await makeStudio('future', { substituteName: 'Anna' });
    const res = await fetch(`${BASE_URL}/api/studio-classes/${s.id}`, { headers: { ...cookie(token), ...freshIp() } });
    expect(((await res.json()) as { data: { substituteName: string | null } }).data.substituteName).toBe('Anna');
  });

  it('a past class, an income record, still accepts a name', async () => {
    const s = await makeStudio('past');
    expect((await ok(await put(s.id, { substituteName: 'Anna' }))).substituteName).toBe('Anna');
    expect((await ok(await put(s.id, { substituteName: 'Bram', studentCount: 7 }))).substituteName).toBe('Bram');
  });

  it('a past class refuses the whole body when a gated field rides beside the name', async () => {
    const s = await makeStudio('past');
    await expectRefusal(await put(s.id, { substituteName: 'Anna', location: 'Elsewhere' }), 'STUDIO_CLASS_INCOME_RECORD');
    expect((await entryOf(s)).substituteName).toBeNull();
  });

  it('refuses a name that is too long, or spans lines', async () => {
    const s = await makeStudio('future');
    expect((await put(s.id, { substituteName: 'a'.repeat(61) })).status).toBe(400);
    expect((await put(s.id, { substituteName: 'An\nna' })).status).toBe(400);
    expect((await entryOf(s)).substituteName).toBeNull();
  });

  it('a cancelled class refuses a name with the code, and accepts clearing one it does not have', async () => {
    const s = await makeStudio('future', { cancelled: true });
    await expectRefusal(await put(s.id, { substituteName: 'Anna' }), 'CLASS_CANCELLED');
    expect((await entryOf(s)).substituteName).toBeNull();
    expect((await ok(await put(s.id, { substituteName: null }))).substituteName).toBeNull();
  });

  it('one body that restores and names is accepted, because the class ends live', async () => {
    const s = await makeStudio('future', { cancelled: true });
    const data = await ok(await put(s.id, { cancelledAt: null, substituteName: 'Anna' }));
    expect(data).toMatchObject({ cancelledAt: null, substituteName: 'Anna' });
  });

  it('one body that cancels and names is refused, and neither is written', async () => {
    const s = await makeStudio('future');
    await expectRefusal(
      await put(s.id, { cancelledAt: new Date().toISOString(), substituteName: 'Anna' }),
      'CLASS_CANCELLED',
    );
    const entry = await entryOf(s);
    expect(entry.cancelledAt).toBeNull();
    expect(entry.substituteName).toBeNull();
  });

  it('a name written while a cancellation commits answers the coded refusal, not a 500', async () => {
    const s = await makeStudio('future');
    const { result, parked } = await raceBehindHolder(
      async (tx) => { await tx.calendarEntry.update({ where: { id: s.entryId }, data: { cancelledAt: new Date() } }); },
      () => put(s.id, { substituteName: 'Anna' }),
    );
    expect(parked).toBe(true);
    await expectRefusal(result, 'CLASS_CANCELLED');
    const entry = await entryOf(s);
    expect(entry.cancelledAt).not.toBeNull();
    expect(entry.substituteName).toBeNull();
  });

  it('no studio write told anyone anything', async () => {
    expect(await prisma.notification.count({ where: { recipientId: teacherId } })).toBe(0);
  });
});
