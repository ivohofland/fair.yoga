import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { BASE_URL, cookie, freshIp, uniqueSuffix, seedSession } from '../helpers';
import { expectApplied, expectRefusal, expectUnchanged } from '../api-assertions';
import { createClassFixture, wallSlotAt } from '../class-fixtures';
import { createPrismaClient } from '@/lib/prisma-client';

const prisma = createPrismaClient();
const suffix = uniqueSuffix();

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/**
 * The substitute doors of an own class (#986). Every class here has a teacher
 * of its own: its start is derived from the wall clock, so no two fixtures of
 * one teacher could be kept apart in `CalendarEntry_teacher_slot_excl`.
 */
describe('substitute on an own class (#986)', () => {
  const accountIds: string[] = [];
  const teacherIds: string[] = [];
  const roomIds: string[] = [];
  const studentIds: string[] = [];
  let seq = 0;

  interface Owned {
    token: string;
    teacherId: string;
    classId: string;
    entryId: string;
    registeredId: string;
    waitingId: string;
  }

  /** A class with one registered and one waiting student, unless `empty`. */
  async function makeOwned(o: {
    status?: 'draft' | 'open' | 'in_progress' | 'completed';
    startsAt?: Date;
    timeZone?: string;
    pricingMode?: 'tiered' | 'donation';
    cancelled?: boolean;
    substituteName?: string;
    empty?: boolean;
    /** Completes the class with a marker this long in the past. */
    completedAgoMs?: number;
    /** What completion billed; with the 25.00 room this fixes the share. */
    totalRevenue?: number;
  } = {}): Promise<Owned> {
    seq += 1;
    const tag = `sub-${seq}-${suffix}`;
    const timeZone = o.timeZone ?? 'UTC';
    const teacher = await prisma.teacher.create({
      data: {
        firstName: 'Sub', lastName: `Owner${seq}`, email: `${tag}@test.local`, bio: 'Substitute fixture',
        pageSlug: tag, defaultTimezone: timeZone, currency: 'EUR', account: { create: { email: `${tag}@test.local` } },
      },
      select: { id: true, accountId: true },
    });
    teacherIds.push(teacher.id);
    accountIds.push(teacher.accountId);
    const room = await prisma.room.create({
      data: {
        venueName: 'Sub Studio', address: `${tag} St`, city: 'Amsterdam', postcode: '1000AA',
        roomName: 'Hall', maxCapacity: 20, createdById: teacher.id,
      },
    });
    roomIds.push(room.id);
    const teacherRoom = await prisma.teacherRoom.create({
      data: { teacherId: teacher.id, roomId: room.id, capacityOverride: 1, rentalRate: 25 },
    });
    const tiered = (o.pricingMode ?? 'tiered') === 'tiered';
    const cls = await createClassFixture(prisma, {
      teacherId: teacher.id,
      teacherRoomId: teacherRoom.id,
      classType: `Covered ${seq}`,
      ...wallSlotAt(o.startsAt ?? new Date(Date.now() + 3 * DAY), timeZone),
      durationMinutes: 60,
      roomCost: 25,
      minRate: tiered ? 10 : 0,
      targetRate: tiered ? 20 : 0,
      minStudents: 1,
      maxStudents: 1,
      status: o.completedAgoMs === undefined ? (o.status ?? 'open') : 'in_progress',
      pricingMode: o.pricingMode ?? 'tiered',
      ...(o.cancelled ? { cancelledAt: new Date() } : {}),
    });
    if (o.completedAgoMs !== undefined) {
      // The marker is trigger-stamped and write-once, so it cannot be
      // backdated after completion: stamp it first (NULL to a value is
      // allowed), then complete; the sync trigger writes only where NULL.
      await prisma.calendarEntry.update({
        where: { id: cls.calendarEntry.id },
        data: { classCompletedAt: new Date(Date.now() - o.completedAgoMs) },
      });
      await prisma.class.update({
        where: { id: cls.id },
        data: { status: 'completed', totalRevenue: o.totalRevenue ?? 100, vatTotal: 0, totalStudents: 1 },
      });
    }
    if (o.substituteName !== undefined) {
      await prisma.calendarEntry.update({ where: { id: cls.calendarEntry.id }, data: { substituteName: o.substituteName } });
    }
    let registeredId = '';
    let waitingId = '';
    if (!o.empty) {
      const [registered, waiting] = await Promise.all(['reg', 'wait'].map((role) =>
        prisma.student.create({
          data: { firstName: 'Sub', lastName: role, email: `${tag}-${role}@test.local`, incomeTier: 3 },
        })));
      registeredId = registered!.id;
      waitingId = waiting!.id;
      studentIds.push(registeredId, waitingId);
      await prisma.registration.create({
        data: { classId: cls.id, studentId: registeredId, tierAtBooking: 3, status: 'registered' },
      });
      await prisma.waitlistEntry.create({ data: { classId: cls.id, studentId: waitingId, position: 1 } });
    }
    return {
      token: await seedSession(prisma, teacher.accountId),
      teacherId: teacher.id,
      classId: cls.id,
      entryId: cls.calendarEntry.id,
      registeredId,
      waitingId,
    };
  }

  const send = (method: 'PUT' | 'POST', token: string, path: string, body?: unknown) =>
    fetch(`${BASE_URL}${path}`, {
      method,
      headers: { ...cookie(token), ...freshIp(), 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  const entryOf = (o: Owned) => prisma.calendarEntry.findUniqueOrThrow({ where: { id: o.entryId } });

  /** The types each student was sent about the class, oldest first. */
  async function toldTypes(o: Owned): Promise<{ registered: string[]; waiting: string[] }> {
    const rows = await prisma.notification.findMany({
      where: { recipientType: 'student', relatedClassId: o.classId },
      orderBy: { createdAt: 'asc' },
      select: { recipientId: true, type: true },
    });
    const of = (id: string) => rows.filter((r) => r.recipientId === id).map((r) => r.type);
    return { registered: of(o.registeredId), waiting: of(o.waitingId) };
  }

  beforeAll(async () => {
    await prisma.$connect();
    // `next dev` compiles a route on its first request.
    await send('POST', 'warm-up', '/api/classes/warm-up/cancel').catch(() => {});
    await send('PUT', 'warm-up', '/api/classes/warm-up/substitute', { name: null }).catch(() => {});
    await send('PUT', 'warm-up', '/api/classes/warm-up/substitute-paid', { paid: false }).catch(() => {});
  }, 60_000);

  afterAll(async () => {
    if (teacherIds.length > 0) {
      await prisma.notification.deleteMany({ where: { recipientId: { in: [...teacherIds, ...studentIds] } } });
      await prisma.calendarEntry.deleteMany({ where: { teacherId: { in: teacherIds } } });
      await prisma.teacherRoom.deleteMany({ where: { teacherId: { in: teacherIds } } });
    }
    if (roomIds.length > 0) await prisma.room.deleteMany({ where: { id: { in: roomIds } } });
    if (studentIds.length > 0) await prisma.student.deleteMany({ where: { id: { in: studentIds } } });
    if (accountIds.length > 0) await prisma.session.deleteMany({ where: { accountId: { in: accountIds } } });
    if (teacherIds.length > 0) await prisma.teacher.deleteMany({ where: { id: { in: teacherIds } } });
    if (accountIds.length > 0) await prisma.account.deleteMany({ where: { id: { in: accountIds } } });
    await prisma.$disconnect();
  });

  const putName = (o: Owned, name: unknown, token = o.token) =>
    send('PUT', token, `/api/classes/${o.classId}/substitute`, { name });
  const putPaid = (o: Owned, paid: unknown, token = o.token) =>
    send('PUT', token, `/api/classes/${o.classId}/substitute-paid`, { paid });
  const tickOf = async (o: Owned) =>
    (await prisma.class.findUniqueOrThrow({ where: { id: o.classId } })).substitutePaidAt;

  describe('PUT /api/classes/[id]/substitute', () => {
    it('set, change and clear before the start each tell the registered and the waiting student once', async () => {
      const o = await makeOwned();

      expect(await expectApplied(await putName(o, '  Anna  '))).toEqual({
        classId: o.classId, substituteName: 'Anna', notified: 2,
      });
      expect((await entryOf(o)).substituteName).toBe('Anna');
      expect(await toldTypes(o)).toEqual({ registered: ['substitute_changed'], waiting: ['substitute_changed'] });

      expect(await expectApplied(await putName(o, 'Bram'))).toMatchObject({ substituteName: 'Bram', notified: 2 });
      expect(await expectApplied(await putName(o, null))).toMatchObject({ substituteName: null, notified: 2 });
      expect((await entryOf(o)).substituteName).toBeNull();

      const rows = await prisma.notification.findMany({
        where: { relatedClassId: o.classId, type: 'substitute_changed' },
        orderBy: { createdAt: 'asc' },
      });
      expect(rows).toHaveLength(6);
      expect(rows.every((r) => !/Anna|Bram/.test(`${r.title} ${r.body}`))).toBe(true);
      // Created in one statement per write, so the last two are the removal's.
      for (const row of rows.slice(4)) expect(row.body).toContain('teaching this class again');
    });

    it('the same name, and clearing what is clear, answer unchanged and tell nobody', async () => {
      const o = await makeOwned({ substituteName: 'Anna' });
      expect(await expectUnchanged(await putName(o, 'Anna'))).toEqual({
        classId: o.classId, substituteName: 'Anna', notified: 0,
      });
      const clear = await makeOwned();
      expect(await expectUnchanged(await putName(clear, ''))).toMatchObject({ substituteName: null });
      expect(await toldTypes(o)).toEqual({ registered: [], waiting: [] });
      expect(await toldTypes(clear)).toEqual({ registered: [], waiting: [] });
    });

    it.each([
      ['61 characters', 'a'.repeat(61)],
      ['a line break', 'An\nna'],
      ['a number', 42],
    ])('refuses %s with a 400 and writes nothing', async (_label, name) => {
      const o = await makeOwned({ empty: true });
      expect((await putName(o, name)).status).toBe(400);
      expect((await entryOf(o)).substituteName).toBeNull();
    });

    it('a draft class takes a name and tells nobody', async () => {
      const o = await makeOwned({ status: 'draft' });
      expect(await expectApplied(await putName(o, 'Anna'))).toMatchObject({ notified: 0 });
      expect(await toldTypes(o)).toEqual({ registered: [], waiting: [] });
    });

    it('an in-progress class, and an open one whose start has passed, take a name and tell nobody', async () => {
      const running = await makeOwned({ status: 'in_progress', startsAt: new Date(Date.now() - 20 * MINUTE) });
      const started = await makeOwned({ startsAt: new Date(Date.now() - 2 * MINUTE) });
      for (const o of [running, started]) {
        expect(await expectApplied(await putName(o, 'Anna'))).toMatchObject({ substituteName: 'Anna', notified: 0 });
        expect(await toldTypes(o)).toEqual({ registered: [], waiting: [] });
      }
    });

    it('a teacher in Pacific/Auckland: a class starting in an hour tells, one that started an hour ago does not', async () => {
      const ahead = await makeOwned({ timeZone: 'Pacific/Auckland', startsAt: new Date(Date.now() + HOUR) });
      const behind = await makeOwned({ timeZone: 'Pacific/Auckland', startsAt: new Date(Date.now() - HOUR) });
      expect(await expectApplied(await putName(ahead, 'Anna'))).toMatchObject({ notified: 2 });
      expect(await expectApplied(await putName(behind, 'Anna'))).toMatchObject({ notified: 0 });
    });

    it('6 days 23 hours after completion: applies, tells nobody, and clears the paid tick', async () => {
      const o = await makeOwned({ completedAgoMs: 7 * DAY - HOUR, startsAt: new Date(Date.now() - 8 * DAY), substituteName: 'Anna' });
      await expectApplied(await putPaid(o, true));
      expect(await tickOf(o)).not.toBeNull();

      expect(await expectApplied(await putName(o, 'Bram'))).toMatchObject({ substituteName: 'Bram', notified: 0 });
      expect(await tickOf(o)).toBeNull();
      expect(await toldTypes(o)).toEqual({ registered: [], waiting: [] });
    });

    it('7 days and a minute after completion: refused with the code', async () => {
      const o = await makeOwned({ completedAgoMs: 7 * DAY + MINUTE, startsAt: new Date(Date.now() - 8 * DAY) });
      await expectRefusal(await putName(o, 'Anna'), 'SUBSTITUTE_WINDOW_CLOSED');
      expect((await entryOf(o)).substituteName).toBeNull();
    });

    it('a cancelled class is refused with the code', async () => {
      const o = await makeOwned({ cancelled: true });
      await expectRefusal(await putName(o, 'Anna'), 'CLASS_CANCELLED');
    });

    it('another teacher gets 403 before any refusal, a missing class 404, and no session 401', async () => {
      const o = await makeOwned({ cancelled: true, empty: true });
      const other = await makeOwned({ empty: true });
      expect((await putName(o, 'Anna', other.token)).status).toBe(403);
      await expectRefusal(
        await send('PUT', o.token, '/api/classes/00000000-0000-4000-8000-000000000000/substitute', { name: 'Anna' }),
        'NOT_FOUND',
      );
      expect((await putName(o, 'Anna', 'no-such-session')).status).toBe(401);
    });
  });

  describe('PUT /api/classes/[id]/substitute-paid', () => {
    const completed = (o: Parameters<typeof makeOwned>[0] = {}) =>
      makeOwned({ completedAgoMs: DAY, startsAt: new Date(Date.now() - 2 * DAY), empty: true, ...o });

    it('sets and clears the tick, answering unchanged when it already holds', async () => {
      const o = await completed({ substituteName: 'Anna' });
      const set = await expectApplied(await putPaid(o, true)) as { substitutePaidAt: string | null };
      expect(set.substitutePaidAt).not.toBeNull();
      expect(await expectUnchanged(await putPaid(o, true))).toEqual({ classId: o.classId, substitutePaidAt: set.substitutePaidAt });
      expect(await expectApplied(await putPaid(o, false))).toEqual({ classId: o.classId, substitutePaidAt: null });
      expect(await expectUnchanged(await putPaid(o, false))).toEqual({ classId: o.classId, substitutePaidAt: null });
    });

    it('is refused with the code where there is no substitute, a zero share, or no recorded donation total', async () => {
      const unnamed = await completed();
      const zero = await completed({ substituteName: 'Anna', totalRevenue: 25 });
      const below = await completed({ substituteName: 'Anna', totalRevenue: 10 });
      const unrecorded = await completed({ substituteName: 'Anna', pricingMode: 'donation' });
      const open = await makeOwned({ substituteName: 'Anna', empty: true });
      for (const o of [unnamed, zero, below, unrecorded, open]) {
        await expectRefusal(await putPaid(o, true), 'SUBSTITUTE_SHARE_REQUIRED');
        expect(await tickOf(o)).toBeNull();
      }
    });

    it('clearing on a class with no share answers unchanged', async () => {
      const o = await completed();
      expect(await expectUnchanged(await putPaid(o, false))).toEqual({ classId: o.classId, substitutePaidAt: null });
    });

    it('another teacher gets 403, and a body that is not a boolean 400', async () => {
      const o = await completed({ substituteName: 'Anna' });
      const other = await makeOwned({ empty: true });
      expect((await putPaid(o, true, other.token)).status).toBe(403);
      expect((await putPaid(o, 'yes')).status).toBe(400);
      expect(await tickOf(o)).toBeNull();
    });
  });

  describe('cancelling a substituted class', () => {
    it('cancels, clears the name, and sends the ordinary cancellation once', async () => {
      const o = await makeOwned({ substituteName: 'Anna' });
      await expectApplied(await send('POST', o.token, `/api/classes/${o.classId}/cancel`));

      const entry = await entryOf(o);
      expect(entry.cancelledAt).not.toBeNull();
      expect(entry.substituteName).toBeNull();
      expect(await toldTypes(o)).toEqual({ registered: ['class_cancelled'], waiting: ['class_cancelled'] });
    });
  });

  describe('the class page (#986)', () => {
    const page = async (o: Owned): Promise<string> => {
      const res = await fetch(`${BASE_URL}/class/${o.classId}`, { headers: { ...cookie(o.token), ...freshIp() } });
      expect(res.status).toBe(200);
      return (await res.text()).replace(/<!-- -->/g, '');
    };
    const offersAdd = (html: string) => html.includes('>Add substitute teacher<');
    const offersChange = (html: string) => html.includes('>Change<');

    it('offers the control on an open class and on one in progress', async () => {
      expect(offersAdd(await page(await makeOwned()))).toBe(true);
      const running = await makeOwned({ status: 'in_progress', startsAt: new Date(Date.now() - 10 * MINUTE) });
      expect(offersAdd(await page(running))).toBe(true);
    });

    it('still offers Change 6 days after completion, and only the line after 7', async () => {
      const inside = await page(await makeOwned({ completedAgoMs: 6 * DAY, substituteName: 'Anna' }));
      expect(inside).toContain('Substitute: Anna');
      expect(offersChange(inside)).toBe(true);

      const after = await page(await makeOwned({ completedAgoMs: 8 * DAY, substituteName: 'Anna' }));
      expect(after).toContain('Substitute: Anna');
      expect(offersChange(after)).toBe(false);

      const never = await page(await makeOwned({ completedAgoMs: 8 * DAY }));
      expect(offersAdd(never)).toBe(false);
    });

    it('shows nothing about a substitute on a cancelled class', async () => {
      const html = await page(await makeOwned({ cancelled: true }));
      expect(offersAdd(html)).toBe(false);
    });

    it('splits a completed class: the share for the substitute, zero for the teacher, and the tick', async () => {
      // 100.00 billed less the 25.00 room.
      const html = await page(await makeOwned({ completedAgoMs: DAY, substituteName: 'Anna', totalRevenue: 100 }));
      expect(html).toMatch(/For Anna<\/span><span[^>]*>€75\.00</);
      expect(html).toMatch(/Your earnings<\/span><p[^>]*>€0\.00</);
      expect(html).toContain('>Mark as paid<');
    });

    it('previews the split in the estimate of an open covered class', async () => {
      const html = await page(await makeOwned({ substituteName: 'Anna' }));
      expect(html).toContain('For Anna (estimate)');
    });
  });
});
