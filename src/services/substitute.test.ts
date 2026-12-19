import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'crypto';
import { createPrismaClient } from '@/lib/prisma-client';
import { createClassFixture, wallSlotAt } from '../../tests/class-fixtures';
import { substituteEditable } from '@/lib/substitute-window';
import { setClassSubstitute, setSubstitutePaid } from './substitute';
import { substituteNameForEmail } from './substitute-notice';

const prisma = createPrismaClient();
const suffix = `subsvc-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

describe('substituteEditable', () => {
  const completedAt = new Date('2026-12-01T10:00:00Z');
  const at = (ms: number) => new Date(completedAt.getTime() + ms);

  it.each(['draft', 'open', 'in_progress'] as const)('a live %s class is editable', (status) => {
    expect(substituteEditable({ status, cancelledAt: null, classCompletedAt: null }, completedAt)).toBe(true);
  });

  it('a cancelled class is not, whatever its status', () => {
    expect(substituteEditable({ status: 'open', cancelledAt: completedAt, classCompletedAt: null }, completedAt)).toBe(false);
  });

  // The window as a literal: a test reading the constant would move with it.
  it('a completed class is editable for 7 days and not a minute longer', () => {
    const completed = { status: 'completed' as const, cancelledAt: null, classCompletedAt: completedAt };
    expect(substituteEditable(completed, at(7 * DAY - MINUTE))).toBe(true);
    expect(substituteEditable(completed, at(7 * DAY))).toBe(true);
    expect(substituteEditable(completed, at(7 * DAY + MINUTE))).toBe(false);
  });

  it('a completed class with no completion marker is not editable', () => {
    expect(substituteEditable({ status: 'completed', cancelledAt: null, classCompletedAt: null }, completedAt)).toBe(false);
  });
});

/**
 * Every class has a teacher of its own: starts are derived from the wall
 * clock, so two fixtures of one teacher could meet in the slot constraint.
 */
describe('setClassSubstitute and setSubstitutePaid (DB, #986)', () => {
  const teacherIds: string[] = [];
  const accountIds: string[] = [];
  const studentIds: string[] = [];
  let seq = 0;

  interface Owned {
    teacherId: string;
    classId: string;
    entryId: string;
    registeredId: string;
    waitingId: string;
    startsAt: Date;
  }

  async function makeOwned(o: {
    status?: 'draft' | 'open' | 'in_progress' | 'completed';
    startsAt?: Date;
    timeZone?: string;
    pricingMode?: 'tiered' | 'donation';
    cancelled?: boolean;
    empty?: boolean;
  } = {}): Promise<Owned> {
    seq += 1;
    const tag = `${suffix}-${seq}`;
    const timeZone = o.timeZone ?? 'UTC';
    const teacher = await prisma.teacher.create({
      data: {
        firstName: 'Sub', lastName: 'Svc', email: `${tag}@test.local`, bio: '', pageSlug: tag,
        defaultTimezone: timeZone, account: { create: { email: `${tag}@test.local` } },
      },
      select: { id: true, accountId: true },
    });
    teacherIds.push(teacher.id);
    accountIds.push(teacher.accountId);
    // Truncated to the minute, as a stored slot is.
    const startsAt = new Date(Math.floor((o.startsAt ?? new Date(Date.now() + 3 * DAY)).getTime() / MINUTE) * MINUTE);
    const tiered = (o.pricingMode ?? 'tiered') === 'tiered';
    const cls = await createClassFixture(prisma, {
      teacherId: teacher.id, teacherRoomId: null, format: 'online', classType: 'Covered flow',
      ...wallSlotAt(startsAt, timeZone), durationMinutes: 60,
      roomCost: 0, minRate: tiered ? 10 : 0, targetRate: tiered ? 20 : 0, minStudents: 1, maxStudents: 1,
      status: o.status ?? 'open', pricingMode: o.pricingMode ?? 'tiered',
      ...(o.cancelled ? { cancelledAt: new Date() } : {}),
    });
    let registeredId = '';
    let waitingId = '';
    if (!o.empty) {
      const make = async (role: string) => {
        const s = await prisma.student.create({
          data: { firstName: 'Sub', lastName: role, email: `${tag}-${role}@test.local`, incomeTier: 3 },
        });
        studentIds.push(s.id);
        return s.id;
      };
      registeredId = await make('reg');
      waitingId = await make('wait');
      await prisma.registration.create({
        data: { classId: cls.id, studentId: registeredId, tierAtBooking: 3, status: 'registered' },
      });
      await prisma.waitlistEntry.create({ data: { classId: cls.id, studentId: waitingId, position: 1 } });
    }
    return { teacherId: teacher.id, classId: cls.id, entryId: cls.calendarEntry.id, registeredId, waitingId, startsAt };
  }

  const set = (o: Owned, name: string | null, now: Date = new Date()) =>
    setClassSubstitute(prisma, o.teacherId, o.classId, name, now);
  const nameOf = async (o: Owned) =>
    (await prisma.calendarEntry.findUniqueOrThrow({ where: { id: o.entryId } })).substituteName;
  const tickOf = async (o: Owned) =>
    (await prisma.class.findUniqueOrThrow({ where: { id: o.classId } })).substitutePaidAt;
  const notices = (o: Owned) =>
    prisma.notification.findMany({ where: { relatedClassId: o.classId }, orderBy: { createdAt: 'asc' } });
  const completedAtOf = async (o: Owned) => {
    const at = (await prisma.calendarEntry.findUniqueOrThrow({ where: { id: o.entryId } })).classCompletedAt;
    if (at === null) throw new Error('fixture is not completed');
    return at;
  };
  /** Gives a completed class the snapshot completion would have written. */
  const billed = (o: Owned, totalRevenue: number) =>
    prisma.class.update({ where: { id: o.classId }, data: { totalRevenue, vatTotal: 0, totalStudents: 1 } });

  afterAll(async () => {
    await prisma.notification.deleteMany({ where: { recipientId: { in: studentIds } } });
    await prisma.calendarEntry.deleteMany({ where: { teacherId: { in: teacherIds } } });
    await prisma.student.deleteMany({ where: { id: { in: studentIds } } });
    await prisma.teacher.deleteMany({ where: { id: { in: teacherIds } } });
    await prisma.account.deleteMany({ where: { id: { in: accountIds } } });
    await prisma.$disconnect();
  });

  describe('an open class before its start', () => {
    let o: Owned;
    beforeAll(async () => { o = await makeOwned(); });

    it('setting tells the registered and the waiting student once each, with no name in the row', async () => {
      expect(await set(o, 'Anna Zeldenrust')).toEqual({
        ok: true, outcome: 'applied', substituteName: 'Anna Zeldenrust', notified: 2,
      });
      expect(await nameOf(o)).toBe('Anna Zeldenrust');
      const rows = await notices(o);
      expect(rows.map((r) => [r.recipientId, r.type]).sort()).toEqual(
        [[o.registeredId, 'substitute_changed'], [o.waitingId, 'substitute_changed']].sort(),
      );
      for (const row of rows) {
        expect(row.recipientType).toBe('student');
        expect(`${row.title} ${row.body}`).not.toMatch(/Anna|Zeldenrust/);
        expect(row.body).toContain('a substitute is teaching this class');
      }
    });

    it('the same name again is unchanged and tells nobody', async () => {
      expect(await set(o, 'Anna Zeldenrust')).toEqual({
        ok: true, outcome: 'unchanged', substituteName: 'Anna Zeldenrust', notified: 0,
      });
      expect(await notices(o)).toHaveLength(2);
    });

    it('changing tells both again, still with no name', async () => {
      expect(await set(o, 'Bram Zeldenrust')).toMatchObject({ outcome: 'applied', notified: 2 });
      const rows = await notices(o);
      expect(rows).toHaveLength(4);
      expect(rows.every((r) => !/Anna|Bram|Zeldenrust/.test(`${r.title} ${r.body}`))).toBe(true);
    });

    it('the email reads the name current when it is sent', async () => {
      const [first] = await notices(o);
      // The first row was written for Anna; Bram has replaced her since.
      expect(await substituteNameForEmail(prisma, first!)).toBe('Bram Zeldenrust');
    });

    it('clearing reads as the teacher teaching again', async () => {
      expect(await set(o, null)).toMatchObject({ outcome: 'applied', substituteName: null, notified: 2 });
      expect(await nameOf(o)).toBeNull();
      const rows = await notices(o);
      expect(rows).toHaveLength(6);
      for (const row of rows.slice(4)) expect(row.body).toContain('your teacher is teaching this class again');
      expect(await substituteNameForEmail(prisma, rows[0]!)).toBeNull();
    });

    it('clearing what is already clear is unchanged and tells nobody', async () => {
      expect(await set(o, null)).toEqual({ ok: true, outcome: 'unchanged', substituteName: null, notified: 0 });
      expect(await notices(o)).toHaveLength(6);
    });
  });

  it('a draft class takes a name and tells nobody', async () => {
    const o = await makeOwned({ status: 'draft' });
    expect(await set(o, 'Anna')).toMatchObject({ outcome: 'applied', notified: 0 });
    expect(await nameOf(o)).toBe('Anna');
    expect(await notices(o)).toHaveLength(0);
  });

  it('an in-progress class takes a name and tells nobody', async () => {
    const o = await makeOwned({ status: 'in_progress', startsAt: new Date(Date.now() - 20 * MINUTE) });
    expect(await set(o, 'Anna')).toMatchObject({ outcome: 'applied', notified: 0 });
    expect(await notices(o)).toHaveLength(0);
  });

  it('an open class whose start has passed takes a name and tells nobody', async () => {
    const o = await makeOwned({ startsAt: new Date(Date.now() - 2 * MINUTE) });
    expect(await set(o, 'Anna')).toMatchObject({ outcome: 'applied', notified: 0 });
    expect(await nameOf(o)).toBe('Anna');
    expect(await notices(o)).toHaveLength(0);
  });

  // The start is an instant: a wall-clock reading in the wrong zone puts
  // Auckland's class thirteen hours away from where it is.
  describe('the start-instant boundary, for a teacher in Pacific/Auckland', () => {
    it('a minute before the start tells the students', async () => {
      const o = await makeOwned({ timeZone: 'Pacific/Auckland' });
      expect(await set(o, 'Anna', new Date(o.startsAt.getTime() - MINUTE))).toMatchObject({ notified: 2 });
    });

    it('at the start, and a minute after, tells nobody', async () => {
      const o = await makeOwned({ timeZone: 'Pacific/Auckland' });
      expect(await set(o, 'Anna', o.startsAt)).toMatchObject({ outcome: 'applied', notified: 0 });
      expect(await set(o, 'Bram', new Date(o.startsAt.getTime() + MINUTE))).toMatchObject({ outcome: 'applied', notified: 0 });
    });
  });

  describe('after completion', () => {
    it('inside the window: applies, tells nobody, and clears the paid tick', async () => {
      const o = await makeOwned({ status: 'completed', startsAt: new Date(Date.now() - 2 * HOUR), timeZone: 'Pacific/Auckland' });
      await billed(o, 75);
      const completedAt = await completedAtOf(o);
      const inside = new Date(completedAt.getTime() + 7 * DAY - HOUR);

      expect(await set(o, 'Anna', inside)).toMatchObject({ outcome: 'applied', notified: 0 });
      expect(await setSubstitutePaid(prisma, o.teacherId, o.classId, true)).toMatchObject({ outcome: 'applied' });
      expect(await tickOf(o)).not.toBeNull();

      expect(await set(o, 'Bram', inside)).toMatchObject({ outcome: 'applied', notified: 0 });
      expect(await tickOf(o)).toBeNull();
      expect(await notices(o)).toHaveLength(0);
    });

    it('a minute past the window: refused, and nothing is written', async () => {
      const o = await makeOwned({ status: 'completed', startsAt: new Date(Date.now() - 2 * HOUR), timeZone: 'Pacific/Auckland' });
      const completedAt = await completedAtOf(o);
      const outside = new Date(completedAt.getTime() + 7 * DAY + MINUTE);
      expect(await set(o, 'Anna', outside)).toEqual({ ok: false, reason: 'window_closed' });
      expect(await nameOf(o)).toBeNull();
    });
  });

  it('a cancelled class is refused', async () => {
    const o = await makeOwned({ cancelled: true });
    expect(await set(o, 'Anna')).toEqual({ ok: false, reason: 'cancelled' });
    expect(await nameOf(o)).toBeNull();
  });

  it('another teacher is refused before anything else, and a missing class is not found', async () => {
    const o = await makeOwned({ cancelled: true, empty: true });
    const other = await makeOwned({ empty: true });
    expect(await setClassSubstitute(prisma, other.teacherId, o.classId, 'Anna', new Date())).toEqual({ ok: false, reason: 'forbidden' });
    expect(await setClassSubstitute(prisma, o.teacherId, crypto.randomUUID(), 'Anna', new Date())).toEqual({ ok: false, reason: 'not_found' });
    expect(await setSubstitutePaid(prisma, other.teacherId, o.classId, true)).toEqual({ ok: false, reason: 'forbidden' });
    expect(await setSubstitutePaid(prisma, o.teacherId, crypto.randomUUID(), true)).toEqual({ ok: false, reason: 'not_found' });
  });

  describe('the paid tick', () => {
    const completed = (pricingMode: 'tiered' | 'donation' = 'tiered') =>
      makeOwned({ status: 'completed', startsAt: new Date(Date.now() - 2 * HOUR), pricingMode, empty: true });
    const paid = (o: Owned, value: boolean) => setSubstitutePaid(prisma, o.teacherId, o.classId, value);

    it('sets, answers unchanged the second time, clears, and answers unchanged again', async () => {
      const o = await completed();
      await billed(o, 75);
      await set(o, 'Anna');

      const first = await paid(o, true);
      expect(first).toMatchObject({ ok: true, outcome: 'applied' });
      const stamped = await tickOf(o);
      expect(stamped).not.toBeNull();
      expect(await paid(o, true)).toEqual({ ok: true, outcome: 'unchanged', substitutePaidAt: stamped });

      expect(await paid(o, false)).toEqual({ ok: true, outcome: 'applied', substitutePaidAt: null });
      expect(await tickOf(o)).toBeNull();
      expect(await paid(o, false)).toEqual({ ok: true, outcome: 'unchanged', substitutePaidAt: null });
    });

    it('is refused on a class with no substitute', async () => {
      const o = await completed();
      await billed(o, 75);
      expect(await paid(o, true)).toEqual({ ok: false, reason: 'no_share' });
    });

    it('is refused where the share is zero', async () => {
      const o = await completed();
      await billed(o, 0);
      await set(o, 'Anna');
      expect(await paid(o, true)).toEqual({ ok: false, reason: 'no_share' });
      expect(await tickOf(o)).toBeNull();
    });

    it('is refused on a donation class with no recorded total', async () => {
      const o = await completed('donation');
      await set(o, 'Anna');
      expect(await paid(o, true)).toEqual({ ok: false, reason: 'no_share' });
    });

    it('is refused before the class completes', async () => {
      const o = await makeOwned({ empty: true });
      await set(o, 'Anna');
      expect(await paid(o, true)).toEqual({ ok: false, reason: 'no_share' });
    });

    it('clearing on a class with nothing to tick answers unchanged', async () => {
      const o = await makeOwned({ empty: true });
      expect(await paid(o, false)).toEqual({ ok: true, outcome: 'unchanged', substitutePaidAt: null });
    });
  });
});
