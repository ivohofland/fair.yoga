/**
 * @serial-tier lock-contention — each case holds a row `FOR UPDATE` on a
 * second connection while the code under test parks behind it under
 * `lockClassRow`'s 2s `lock_timeout`. The park is observed in
 * `pg_stat_activity`, not timed, but a tier-mate's lock noise can stretch the
 * hold past that bound and turn the expected answer into a `55P03`.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createPrismaClient, type Prisma } from '@/lib/prisma-client';
import { hhmmToTime } from '@/lib/time-of-day';
import { createClassFixture, slotDate } from '../../tests/class-fixtures';
import { setClassSubstitute } from './substitute';

const prisma = createPrismaClient();
// Prefixed from this file's own name, so its fixtures cannot collide with a
// serial tier-mate's on a unique email or slug.
const suffix = `sublock-${Date.now()}`;

/** How long the request may take to start waiting: inside the 2s `lock_timeout` it waits under. */
const WAIT_MS = 1_500;

function latch(): { promise: Promise<void>; open: () => void } {
  let open!: () => void;
  const promise = new Promise<void>((r) => { open = r; });
  return { promise, open };
}

/**
 * Runs `request` while a second connection holds `hold`'s locks, calls
 * `whileParked` once the request is waiting on them, then releases. `parked`
 * is false when the request never waited.
 */
async function parkBehind<T, P>(
  hold: (tx: Prisma.TransactionClient) => Promise<void>,
  request: () => Promise<T>,
  whileParked: () => Promise<P>,
): Promise<{ result: T; parked: boolean; probe: P | undefined }> {
  const holder = createPrismaClient();
  const held = latch();
  const release = latch();
  let holderPid = 0;
  const holding = holder.$transaction(async (tx) => {
    const [row] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid()::int AS pid`;
    if (row === undefined) throw new Error('pg_backend_pid returned no row');
    holderPid = row.pid;
    await hold(tx);
    held.open();
    await release.promise;
  }, { timeout: 10_000 });
  try {
    await Promise.race([held.promise, holding]);
    let settled = false;
    const pending = request().finally(() => { settled = true; });
    void pending.catch(() => undefined);
    let parked = false;
    const deadline = Date.now() + WAIT_MS;
    while (!parked && !settled && Date.now() < deadline) {
      const [row] = await prisma.$queryRaw<Array<{ pid: number }>>`
        SELECT pid FROM pg_stat_activity
         WHERE wait_event_type = 'Lock' AND ${holderPid} = ANY(pg_blocking_pids(pid))
         LIMIT 1`;
      parked = row !== undefined;
      if (!parked) await new Promise((r) => setTimeout(r, 25));
    }
    const probe = parked ? await whileParked() : undefined;
    release.open();
    await holding;
    return { result: await pending, parked, probe };
  } finally {
    release.open();
    await holding.catch(() => undefined);
    await holder.$disconnect();
  }
}

/** Whether another transaction holds this `Class` row's lock right now. */
async function classRowIsLocked(classId: string): Promise<boolean> {
  try {
    await prisma.$queryRaw`SELECT id FROM "Class" WHERE id = ${classId} FOR UPDATE NOWAIT`;
    return false;
  } catch (err) {
    if (/55P03|could not obtain lock/.test(String((err as Error).message))) return true;
    throw err;
  }
}

describe('substitute writes under the Class row lock (DB, #986)', () => {
  let teacherId = '';
  let accountId = '';
  let counter = 0;

  const makeClass = () => {
    counter += 1;
    return createClassFixture(prisma, {
      teacherId, teacherRoomId: null, format: 'online', classType: 'Lock flow',
      date: slotDate('2099-06-01', counter), startTime: hhmmToTime('18:00'), durationMinutes: 60,
      roomCost: 0, minRate: 10, targetRate: 20, minStudents: 1, maxStudents: 10, status: 'open',
    });
  };

  beforeAll(async () => {
    const email = `${suffix}@test.local`;
    const teacher = await prisma.teacher.create({
      data: { firstName: 'SubLock', lastName: 'Teacher', email, bio: '', pageSlug: suffix, account: { create: { email } } },
      select: { id: true, accountId: true },
    });
    teacherId = teacher.id;
    accountId = teacher.accountId;
  });

  afterAll(async () => {
    try {
      await prisma.calendarEntry.deleteMany({ where: { teacherId } });
      await prisma.teacher.deleteMany({ where: { id: teacherId } });
      await prisma.account.deleteMany({ where: { id: accountId } });
    } finally {
      await prisma.$disconnect();
    }
  });

  it('setClassSubstitute holds the Class row before it reaches for the entry', async () => {
    const cls = await makeClass();
    const entryId = cls.calendarEntry.id;

    // The holder has the ENTRY only. A writer that takes `Class` first parks
    // on the entry with the class row already its own; one that went entry
    // first would park holding nothing.
    const { result, parked, probe } = await parkBehind(
      async (tx) => { await tx.$queryRaw`SELECT id FROM "CalendarEntry" WHERE id = ${entryId} FOR UPDATE`; },
      () => setClassSubstitute(prisma, teacherId, cls.id, 'Anna', new Date()),
      () => classRowIsLocked(cls.id),
    );

    expect(parked).toBe(true);
    expect(probe).toBe(true);
    expect(result).toMatchObject({ ok: true, outcome: 'applied' });
  }, 15_000);
});
