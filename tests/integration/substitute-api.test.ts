import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { BASE_URL, cookie, freshIp, uniqueSuffix, seedSession } from '../helpers';
import { expectApplied } from '../api-assertions';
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
      status: o.status ?? 'open',
      pricingMode: o.pricingMode ?? 'tiered',
      ...(o.cancelled ? { cancelledAt: new Date() } : {}),
    });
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
});
