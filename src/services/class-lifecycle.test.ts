import { describe, it, expect, beforeAll, afterAll, afterEach, beforeEach, onTestFinished, vi } from 'vitest';
import { type PrismaClient, ClassStatus, type Currency } from '@/lib/prisma-client';
import { classStartInstant } from '@/lib/timezone';
import { classEndInstant, autoFinishAt, finishOpensAt, walkInOpensAt } from '@/lib/finish-window';
import { hhmmToTime, timeToHHmm } from '@/lib/time-of-day';
import { formatDayHeader } from '@/lib/format';
import { log } from '@/lib/log';
import {
  VALID_TRANSITIONS,
  TERMINAL_CLASS_STATUSES,
  ECONOMIC_FIELDS,
  canTransition,
  validateTransition,
  sourceStatesFor,
  isEconomicFieldLocked,
  transitionClass,
  completeClass,
  updateClass,
  UpdateClassInvariantError,
  type EconomicField,
} from './class-lifecycle';
import { autoCancelClasses } from './class-transitions';
import { redecideAfterMove } from './auto-cancel-decision';
import { scopeSweep } from '../../tests/scoped-sweep';
import { studentPaymentRequestBody } from '@/lib/payment-request-copy';
import { PAYMENTS_PAUSED_COPY } from '@/lib/payment-methods';
import { createClassFixture, slotDate, slotTime, wallSlotAt } from '../../tests/class-fixtures';
import { estimateTierPrices } from '@/lib/tier-estimates';
import { calculateClassPricing } from './pricing';
import { includedVatCents } from '@/lib/vat';
import type { IncomeTier } from '@/lib/tiers';
import { createPrismaClient } from '@/lib/prisma-client';

// We use string literals matching the Prisma ClassStatus enum values.
// This keeps tests independent of the Prisma client being generated.

/**
 * `CompletionTiming` is REQUIRED, and this is what enforces it.
 *
 * The union's whole argument is that silence must not mean "skip the clock" —
 * but a default (`timing: CompletionTiming = { finishedEarly: true }`) restores
 * exactly that and passes `tsc` and every runtime test, because no call site
 * omits the argument. Only an unused `@ts-expect-error` can catch it: this
 * function is never called, and `tsconfig.json` includes every `.ts` in the
 * repo, so weakening the signature fails the build on this line rather than
 * leaving a green suite. Same instrument, same reason, as
 * `_theBrandRejectsABareClient` in `lib/db-locks.test.ts`.
 *
 * This check is verified by `npm run typecheck` only (`tsc --noEmit`) and is
 * invisible to Vitest runtime test execution (tests do not typecheck or transpile types).
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
async function _completionTimingIsRequired(db: PrismaClient): Promise<void> {
  // @ts-expect-error Omitting the timing must never mean "do not check the clock".
  await completeClass(db, 'never-called');
}

/**
 * `CompletionTiming`'s variants exclude one another: a timing that names two
 * callers does not say which edge applies, so it must not compile. An object
 * literal is checked for excess properties against the union as a whole, so a
 * plain union of `{ sweepAt }` and `{ teacherAt }` accepts one carrying both.
 * Same instrument as `_completionTimingIsRequired` above: verified by
 * `tsc --noEmit` only.
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
async function _completionTimingVariantsExclude(db: PrismaClient): Promise<void> {
  // @ts-expect-error A sweep and a teacher at once: which edge?
  await completeClass(db, 'never-called', { sweepAt: new Date(), teacherAt: new Date() });
  // @ts-expect-error A clock and no clock at once.
  await completeClass(db, 'never-called', { teacherAt: new Date(), finishedEarly: true });
}

/**
 * A `date` + `startTime` pair whose start instant is `minutesAgo` behind now IN
 * THE TEACHER'S ZONE, while reading as still-to-come if the same wall clock is
 * taken for UTC (#249 review, S1).
 *
 * The two guards read `Teacher.defaultTimezone`, and until this existed nothing
 * checked that they did: replacing `cls.teacher.defaultTimezone` with a literal
 * `'UTC'` in either one left the whole suite green, because every fixture was
 * either far enough from now that both readings agreed or was already stated in
 * UTC. A guard that decides in the wrong zone is off by the offset — up to
 * fourteen hours — which is more than enough to refuse an edit a teacher is
 * entitled to make, or to permit one they are not.
 *
 * The fixture zone is `Europe/Amsterdam` (the schema default, UTC+1/+2), which
 * is EAST of UTC — so the naive reading lands LATER than the truth, and the
 * discriminating window is "already started locally, not yet started if you
 * misread it as UTC". 30 minutes clears the narrower winter offset (+1) without
 * assuming the summer one.
 *
 * Derived from the clock at call time rather than written out, because a
 * literal would be a scheduled failure — exactly what the 2027-03-09 fixture
 * further down this file turned out to be. Callers assert the premise itself
 * (`utcMisreading > now`), so a fixture that stops discriminating fails loudly
 * instead of passing vacuously.
 */
function localWallClockMinutesAgo(minutes: number, timeZone: string) {
  const target = new Date(Date.now() - minutes * 60_000);
  const parts: Partial<Record<Intl.DateTimeFormatPartTypes, number>> = {};
  for (const { type, value } of new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(target)) {
    if (type !== 'literal') parts[type] = Number(value);
  }
  const pad = (n: number) => String(n).padStart(2, '0');
  return {
    date: new Date(Date.UTC(parts.year!, parts.month! - 1, parts.day!)),
    startTime: `${pad(parts.hour!)}:${pad(parts.minute!)}`,
    // What a guard that hardcoded UTC would compute for the same pair.
    utcMisreading: new Date(
      Date.UTC(parts.year!, parts.month! - 1, parts.day!, parts.hour!, parts.minute!),
    ),
  };
}

/**
 * Fakes only `Date`, at an instant clear of either DST transition of its year,
 * and restores real timers when the calling test ends, passed or failed.
 * Whatever builds a wall-clock slot from the clock needs it: on a real one,
 * the slot is unrepresentable or misread in the repeated hour of an autumn
 * clock change.
 */
function pinDateClear() {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2037-06-10T10:00:00.000Z'));
  onTestFinished(() => {
    vi.useRealTimers();
  });
}

/**
 * `TransitionDbResult`'s type parameter is what makes each function's real
 * range a compiler fact rather than a docblock claim, and this is what enforces
 * it (#249 review, S6).
 *
 * Never called. `tsconfig.json` includes every `.ts` in the repo, so widening
 * either signature back to the bare five-member union turns these
 * `@ts-expect-error` directives into unused-directive errors and fails the
 * build — the same instrument as `_completionTimingIsRequired` above.
 *
 * Each line names a reason the OTHER function returns, which is the confusion
 * worth catching: the two share a result type and differ only in which
 * refusals they can reach.
 *
 * These checks are verified by `npm run typecheck` only (`tsc --noEmit`) and
 * are invisible to Vitest runtime test execution (tests do not typecheck or transpile types).
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
async function _transitionRangesAreNarrow(db: PrismaClient): Promise<void> {
  const transitioned = await transitionClass(db, 'never-called', 'open');
  if (!transitioned.ok) {
    // @ts-expect-error `NOT_ENDED_YET` is completeClass's, never transitionClass's.
    void (transitioned.reason === 'NOT_ENDED_YET');
  }

  const completed = await completeClass(db, 'never-called', { finishedEarly: true });
  if (!completed.ok) {
    // @ts-expect-error `STARTS_IN_PAST` is transitionClass's, never completeClass's.
    void (completed.reason === 'STARTS_IN_PAST');
    // @ts-expect-error `CONCURRENT_MODIFICATION` likewise — only the CAS reports it.
    void (completed.reason === 'CONCURRENT_MODIFICATION');
  }
}

describe('VALID_TRANSITIONS', () => {
  it('defines transitions for every ClassStatus value', () => {
    const allStatuses = [
      'draft',
      'open',
      'in_progress',
      'completed',
    ] as const;

    for (const status of allStatuses) {
      expect(VALID_TRANSITIONS).toHaveProperty(status);
      expect(Array.isArray(VALID_TRANSITIONS[status])).toBe(true);
    }
  });

  // #327: cancellation left the enum, so the table describes only real status
  // moves and each live state has exactly one outgoing edge. The cancel door
  // is `POST /api/classes/[id]/cancel`, which writes
  // `CalendarEntry.cancelledAt` and never touches `status`.
  it('draft can only transition to open', () => {
    expect(VALID_TRANSITIONS['draft']).toEqual(['open']);
  });

  it('open can only transition to in_progress', () => {
    expect(VALID_TRANSITIONS['open']).toEqual(['in_progress']);
  });

  it('in_progress can only transition to completed', () => {
    expect(VALID_TRANSITIONS['in_progress']).toEqual(['completed']);
  });

  it('completed is a terminal state with no transitions', () => {
    expect(VALID_TRANSITIONS['completed']).toEqual([]);
  });
});

describe('canTransition', () => {
  it('returns true for valid transitions', () => {
    expect(canTransition('draft', 'open')).toBe(true);
    expect(canTransition('open', 'in_progress')).toBe(true);
    expect(canTransition('in_progress', 'completed')).toBe(true);
  });

  it('returns false for invalid transitions', () => {
    expect(canTransition('draft', 'completed')).toBe(false);
    expect(canTransition('draft', 'in_progress')).toBe(false);
    expect(canTransition('open', 'draft')).toBe(false);
    expect(canTransition('open', 'completed')).toBe(false);
    expect(canTransition('in_progress', 'draft')).toBe(false);
    expect(canTransition('in_progress', 'open')).toBe(false);
  });

  it('returns false for transitions out of terminal states', () => {
    expect(canTransition('completed', 'open')).toBe(false);
    expect(canTransition('completed', 'draft')).toBe(false);
    expect(canTransition('completed', 'in_progress')).toBe(false);
  });

  it('returns false for self-transitions', () => {
    expect(canTransition('draft', 'draft')).toBe(false);
    expect(canTransition('open', 'open')).toBe(false);
    expect(canTransition('in_progress', 'in_progress')).toBe(false);
    expect(canTransition('completed', 'completed')).toBe(false);
  });
});

describe('validateTransition', () => {
  it('returns { ok: true } for valid transitions', () => {
    expect(validateTransition('draft', 'open')).toEqual({ ok: true });
    expect(validateTransition('open', 'in_progress')).toEqual({ ok: true });
    expect(validateTransition('in_progress', 'completed')).toEqual({
      ok: true,
    });
  });

  it('returns { ok: false, error } for invalid transitions', () => {
    const result = validateTransition('draft', 'completed');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('draft');
      expect(result.error).toContain('completed');
    }
  });

  it('returns { ok: false, error } for transitions out of terminal states', () => {
    const result = validateTransition('completed', 'open');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('completed');
    }
  });

  it('error message describes the invalid transition', () => {
    const result = validateTransition('completed', 'draft');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(typeof result.error).toBe('string');
      expect(result.error.length).toBeGreaterThan(0);
    }
  });

  it('carries the pair it refused, including a request for the status already held', () => {
    expect(validateTransition('draft', 'completed')).toEqual({
      ok: false,
      reason: 'ILLEGAL_TRANSITION',
      error: expect.any(String),
      from: 'draft',
      to: 'completed',
    });
    expect(validateTransition('open', 'open')).toEqual({
      ok: false,
      reason: 'ILLEGAL_TRANSITION',
      error: expect.any(String),
      from: 'open',
      to: 'open',
    });
  });
});

// `sourceStatesFor` is the inverse of `VALID_TRANSITIONS` above, and it is
// what `transitionClass`'s compare-and-swap predicate is built from — a
// silent drift here (say, a target status left out when a new transition is
// added) would show up as `transitionClass` refusing a transition that
// `VALID_TRANSITIONS` calls legal, or vice versa. Hand-derived per status,
// the same way `describe('VALID_TRANSITIONS', ...)` above pins each row by
// hand, rather than re-deriving the expectation from `VALID_TRANSITIONS`
// itself, which would only prove the function agrees with itself.
describe('sourceStatesFor', () => {
  it('draft has no source states — nothing transitions into the initial state', () => {
    // Load-bearing, not incidental: transitionClass's CAS predicate becomes
    // `status: { in: [] }` for a `draft` target, which Prisma turns into a
    // Postgres `IN ()` that matches no row. `updateMany` therefore always
    // reports `count: 0` for a `draft` target, so a request to transition
    // *into* `draft` — which `transitionClassSchema` (`schemas.ts`, whose
    // `z.enum` still lists `'draft'`) does
    // accept as a target — is always refused, and the row is left untouched.
    expect(sourceStatesFor('draft')).toEqual([]);
  });

  it('open is reachable only from draft', () => {
    expect(sourceStatesFor('open')).toEqual(['draft']);
  });

  it('in_progress is reachable only from open', () => {
    expect(sourceStatesFor('in_progress')).toEqual(['open']);
  });

  it('completed is reachable only from in_progress', () => {
    expect(sourceStatesFor('completed')).toEqual(['in_progress']);
  });

  // #327: cancellation is not a status, so no state is a source for it and
  // `sourceStatesFor` has nothing to be asked. `open` is reachable from
  // `draft` alone — the pair that replaced this case.
  it('open is reachable only from draft', () => {
    expect(sourceStatesFor('open')).toEqual(['draft']);
  });
});

describe('isEconomicFieldLocked', () => {
  it('returns true when settingsLocked is true', () => {
    expect(isEconomicFieldLocked(true)).toBe(true);
  });

  it('returns false when settingsLocked is false', () => {
    expect(isEconomicFieldLocked(false)).toBe(false);
  });
});

describe('ECONOMIC_FIELDS', () => {
  it('contains exactly the economic fields', () => {
    expect(ECONOMIC_FIELDS).toEqual([
      'roomCost',
      'minRate',
      'targetRate',
      'minStudents',
      'maxStudents',
      'vatPercent',
    ]);
  });

  it('is readonly (frozen)', () => {
    expect(Object.isFrozen(ECONOMIC_FIELDS)).toBe(true);
  });
});

// ===========================================================================
// Integration tests — DB operations
// ===========================================================================

const prisma = createPrismaClient();
const uniqueSuffix = Date.now();

describe('transitionClass (DB)', () => {
  let teacherId: string;
  let roomId: string;
  let teacherRoomId: string;
  let utcTeacherId: string;
  let utcTeacherRoomId: string;
  let studentId: string;

  // Per-test classes for the queue-close tests below (#216) — a date none of
  // the four hand-written tests above use, so the counter-derived startTime
  // only has to avoid colliding with itself across the two calls in this
  // describe, not with those tests' literal '09:00'/'10:00' slots. Mirrors
  // `completeClass (DB)`'s own `makeClass` below.
  let makeClassCounter = 0;
  /**
   * 2099, not "a couple of months out". #249's publish guard reads the clock,
   * so a fixture dated in what was the future when it was written fails once
   * enough time passes. These were `2026-06-0X` and had already aged into the
   * past by the time that guard was added.
   */
  const makeClass = ({ status }: { status: ClassStatus }) => {
    makeClassCounter += 1;
    return createClassFixture(prisma, {
        teacherId,
        teacherRoomId,
        classType: 'Vinyasa',
        // A DAY per call, not a minute (#327): the slot constraint is a range
        // overlap now, so two 60-minute fixtures a minute apart collide.
        date: slotDate('2099-06-05', makeClassCounter),
        startTime: hhmmToTime(slotTime(0)),
        durationMinutes: 60,
        roomCost: 35,
        minRate: 15,
        targetRate: 25,
        minStudents: 4,
        maxStudents: 12,
        status,
      });
  };

  // A class whose start sits at a chosen distance from now, for the manual-start
  // window (#766). Every such class shares this teacher's overlapping slots,
  // so each is removed after its test.
  const nearNowEntryIds: string[] = [];
  const makeClassStartingAt = async (status: ClassStatus, start: Date) => {
    const { date, startTime } = wallSlotAt(start, 'UTC');
    const cls = await createClassFixture(prisma, {
      teacherId: utcTeacherId,
      teacherRoomId: utcTeacherRoomId,
      classType: 'Vinyasa',
      date,
      startTime,
      durationMinutes: 60,
      roomCost: 35,
      minRate: 15,
      targetRate: 25,
      minStudents: 4,
      maxStudents: 12,
      status,
    });
    nearNowEntryIds.push(cls.calendarEntryId);
    return cls;
  };

  afterEach(async () => {
    vi.useRealTimers();
    await prisma.calendarEntry.deleteMany({ where: { id: { in: nearNowEntryIds.splice(0) } } });
  });

  beforeAll(async () => {
    const teacher = await prisma.teacher.create({
      data: {
        firstName: 'Transition',
        lastName: 'Teacher',
        email: `transition-teacher-${uniqueSuffix}@test.local`,
        account: { create: { email: `transition-teacher-${uniqueSuffix}@test.local` } },
        bio: 'Test teacher for transition tests',
        pageSlug: `transition-teacher-${uniqueSuffix}`,
      },
    });
    teacherId = teacher.id;

    const room = await prisma.room.create({
      data: {
        venueName: 'Transition Studio',
        address: `${uniqueSuffix} Transition St`,
        city: 'Amsterdam',
        postcode: '1234AB',
        floor: '1',
        roomName: 'Main',
        maxCapacity: 20,
        createdById: teacherId,
      },
    });
    roomId = room.id;

    const teacherRoom = await prisma.teacherRoom.create({
      data: {
        teacherId,
        roomId,
        capacityOverride: 15,
        rentalRate: 35,
      },
    });
    teacherRoomId = teacherRoom.id;

    // Owner of the near-now classes `makeClassStartingAt` builds. UTC, so a
    // wall slot names exactly one instant even on the night the Amsterdam
    // clock repeats an hour; the Amsterdam teacher above stays for the cases
    // that read the start in that zone.
    const utcTeacher = await prisma.teacher.create({
      data: {
        firstName: 'Transition',
        lastName: 'Utc',
        email: `transition-utc-teacher-${uniqueSuffix}@test.local`,
        account: { create: { email: `transition-utc-teacher-${uniqueSuffix}@test.local` } },
        bio: 'UTC test teacher for transition tests',
        pageSlug: `transition-utc-teacher-${uniqueSuffix}`,
        defaultTimezone: 'UTC',
      },
    });
    utcTeacherId = utcTeacher.id;
    const utcTeacherRoom = await prisma.teacherRoom.create({
      data: { teacherId: utcTeacherId, roomId, capacityOverride: 15, rentalRate: 35 },
    });
    utcTeacherRoomId = utcTeacherRoom.id;

    // Needed by the queue-close tests below (#216), which put a waiting
    // WaitlistEntry under a class this block owns — hoisted here rather than
    // created inline, per this file's fixture rule.
    const student = await prisma.student.create({
      data: {
        firstName: 'Transition',
        lastName: 'Student',
        email: `transition-student-${uniqueSuffix}@test.local`,
        incomeTier: 3,
      },
    });
    studentId = student.id;
  });

  afterAll(async () => {
    // Not because it blocks the delete below: `WaitlistEntry.class` is
    // `onDelete: Cascade` (`prisma/schema.prisma`), so a waitlist row
    // disappears with its class whether or not this line ever runs. What
    // actually blocks teardown is the surviving `Class` row itself, via the
    // plain `Class.teacherRoomId` FK — `calendarEntry.deleteMany` below (which
    // takes the classes with it) has to run
    // before `teacherRoom.deleteMany`/`room.delete` further down, or those
    // fail on the FK instead. Kept anyway: harmless, and mildly defensive.
    // Same shape as `completeClass (DB)`'s afterAll below and
    // `addToWaitlist + removeFromWaitlist (DB)`'s in waitlist.test.ts.
    await prisma.waitlistEntry.deleteMany({
      where: { class: { calendarEntry: { teacherId: { in: [teacherId, utcTeacherId] } } } },
    });
    // Clean up all classes created during tests, then fixtures
    await prisma.calendarEntry.deleteMany({ where: { teacherId: { in: [teacherId, utcTeacherId] } } });
    await prisma.student.delete({ where: { id: studentId } });
    await prisma.teacherRoom.deleteMany({ where: { teacherId: { in: [teacherId, utcTeacherId] } } });
    await prisma.room.delete({ where: { id: roomId } });
    await prisma.teacher.deleteMany({ where: { id: { in: [teacherId, utcTeacherId] } } });
    await prisma.$disconnect();
  });

  it('transitions draft to open', async () => {
    const cls = await createClassFixture(prisma, {
        teacherId,
        teacherRoomId,
        classType: 'Hatha',
        date: new Date('2099-06-01'),
        startTime: hhmmToTime('09:00'),
        durationMinutes: 60,
        roomCost: 35,
        minRate: 15,
        targetRate: 25,
        minStudents: 4,
        maxStudents: 12,
        status: 'draft',
      });

    const result = await transitionClass(prisma, cls.id, 'open');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.newStatus).toBe('open');
    }

    const updated = await prisma.class.findUnique({ where: { id: cls.id }, include: { calendarEntry: true } });
    expect(updated?.status).toBe('open');
  });

  it('rejects invalid transition (draft to completed)', async () => {
    const cls = await createClassFixture(prisma, {
        teacherId,
        teacherRoomId,
        classType: 'Hatha',
        date: new Date('2026-06-02'),
        startTime: hhmmToTime('10:00'),
        durationMinutes: 60,
        roomCost: 35,
        minRate: 15,
        targetRate: 25,
        minStudents: 4,
        maxStudents: 12,
        status: 'draft',
      });

    const result = await transitionClass(prisma, cls.id, 'completed');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('draft');
      expect(result.error).toContain('completed');
    }

    const unchanged = await prisma.class.findUnique({ where: { id: cls.id }, include: { calendarEntry: true } });
    expect(unchanged?.status).toBe('draft');
  });

  it('returns error for non-existent class', async () => {
    const result = await transitionClass(prisma, 'non-existent-id', 'open');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('not found');
    }
  });

  /**
   * Two sequential statements in one test body cannot pin a race by
   * themselves: cancelling the row *before* calling `transitionClass` just
   * gives a read-then-write implementation a fresh row to read, and it
   * correctly refuses too — proven by running this test against the
   * pre-fix body, which also passes it. What a real interleaving requires is
   * a caller whose *read* is already stale by the time it decides, which a
   * sequential test cannot produce without interposing on the read itself.
   *
   * So the row is genuinely cancelled up front, and then the read
   * `transitionClass` performs is hooked to keep reporting `open` regardless
   * — standing in for a read taken before the cancel committed. A
   * read-then-write implementation trusts that lie and writes `in_progress`
   * straight over the real `cancelled` row via a plain `update`, which this
   * hook does not intercept. The CAS's `updateMany` predicate, by contrast,
   * is evaluated by Postgres against the real row at write time, independent
   * of anything any `SELECT` reported — so it is the write itself that has
   * to refuse here, not a second read noticing the row moved.
   */
  it('refuses to write over a status that changed after the caller decided', async () => {
    const cls = await createClassFixture(prisma, {
        teacherId,
        teacherRoomId,
        classType: 'Hatha',
        date: new Date('2026-06-03'),
        startTime: hhmmToTime('09:00'),
        durationMinutes: 60,
        roomCost: 35,
        minRate: 15,
        targetRate: 25,
        minStudents: 4,
        maxStudents: 12,
        status: 'open',
      });

    // Cancellation writes the ENTRY since #327; the class keeps its status.
    await prisma.calendarEntry.update({
      where: { id: cls.calendarEntryId },
      data: { cancelledAt: new Date() },
    });

    // Cast for the same reason as the interposition tests in
    // `class-template-lifecycle.test.ts`'s `updateClassTemplate`,
    // `archiveOrUnarchiveTemplate`, and `pauseOrResumeTemplate` blocks, and
    // `invitations.revive.test.ts` (`:99`): `$extends` returns a client
    // missing `$on`, so it is not assignable to `transitionClass`'s
    // `PrismaClient`-typed `db` parameter even though every method it calls
    // here is the real one, running against the real database.
    const stale = prisma.$extends({
      query: {
        class: {
          async findUnique({ args, query }) {
            const row = await query(args);
            return row === null ? row : { ...row, status: 'open' as const };
          },
        },
      },
    }) as unknown as PrismaClient;

    const result = await transitionClass(stale, cls.id, 'in_progress');

    // Order matters for what a regression reports: checking the row first
    // means a read-then-write implementation's failure shows as the actual
    // overwrite ("expected 'in_progress' to be 'cancelled'"), not just a
    // wrong boolean.
    // Cancellation left `ClassStatus` in #327, so "did not overwrite" is
    // read from the two rows together: the status untouched at `open`, the
    // entry still cancelled.
    const after = await prisma.class.findUniqueOrThrow({ where: { id: cls.id }, include: { calendarEntry: true } });
    expect(after.status).toBe('open');
    expect(after.calendarEntry.cancelledAt).not.toBeNull();

    // The error text is asserted, not just `ok === false`: after Task 8
    // lands a Postgres trigger, a bare `ok === false` would also be
    // satisfiable by the trigger throwing instead of by this CAS refusing —
    // `Concurrent modification` is this function's own vocabulary for
    // exactly this case (`updateMany` matched nothing, yet the read now
    // calls the move legal), not the trigger's.
    expect(result.ok).toBe(false);
    // `CANCELLED`, not `CONCURRENT_MODIFICATION`, since #327: the stale read
    // this test interposes reports a status the transition table calls legal,
    // and it is the ENTRY that refuses. Still this function's own vocabulary
    // rather than a trigger's, which is what the paragraph above is about.
    if (!result.ok) expect(result.reason).toBe('CANCELLED');
  });

  it('reports a missing class differently from an illegal transition', async () => {
    const cls = await createClassFixture(prisma, {
        teacherId,
        teacherRoomId,
        classType: 'Hatha',
        date: new Date('2026-06-04'),
        startTime: hhmmToTime('09:00'),
        durationMinutes: 60,
        roomCost: 35,
        minRate: 15,
        targetRate: 25,
        minStudents: 4,
        maxStudents: 12,
        status: 'completed',
      });

    const illegal = await transitionClass(prisma, cls.id, 'open');
    expect(illegal.ok).toBe(false);
    // Also #249's fall-through: this class is dated in the past AND targeted at
    // `open`, so a publish guard that refused instead of falling through would
    // answer STARTS_IN_PAST here. Its fixture stays past-dated for that reason.
    if (!illegal.ok) expect(illegal.error).toMatch(/Invalid transition/);

    const missing = await transitionClass(prisma, 'no-such-class-id', 'open');
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error).toMatch(/Class not found/);
  });

  it('answers a request for the status the class already holds as ILLEGAL_TRANSITION carrying that pair', async () => {
    const cls = await makeClass({ status: 'open' });

    const result = await transitionClass(prisma, cls.id, 'open');

    expect(result).toMatchObject({ ok: false, reason: 'ILLEGAL_TRANSITION', from: 'open', to: 'open' });
    const after = await prisma.class.findUniqueOrThrow({ where: { id: cls.id } });
    expect(after.status).toBe('open');
  });

  // The route turns a same-status ILLEGAL_TRANSITION into `unchanged`, so the
  // cancellation has to be reported first or a cancelled class reads as done.
  it('reports CANCELLED ahead of the status a cancelled class already holds', async () => {
    const cls = await makeClass({ status: 'open' });
    await prisma.calendarEntry.update({
      where: { id: cls.calendarEntryId },
      data: { cancelledAt: new Date() },
    });

    const result = await transitionClass(prisma, cls.id, 'open');

    expect(result).toMatchObject({ ok: false, reason: 'CANCELLED' });
  });

  it('closes the waitlist when it moves a class to in_progress', async () => {
    const cls = await makeClassStartingAt('open', new Date());
    const entry = await prisma.waitlistEntry.create({
      data: { classId: cls.id, studentId, position: 1, status: 'waiting' },
    });

    const result = await transitionClass(prisma, cls.id, 'in_progress');
    expect(result.ok).toBe(true);

    const after = await prisma.waitlistEntry.findUniqueOrThrow({ where: { id: entry.id } });
    expect(after.status).toBe('expired');
  });

  it('leaves the waitlist alone when it moves a class to open', async () => {
    // The close is predicated on the TARGET, not on "any successful CAS".
    // Without that predicate this row would be expired by a draft -> open
    // publish, which is the opposite of what the queue means.
    const cls = await makeClass({ status: 'draft' });
    const entry = await prisma.waitlistEntry.create({
      data: { classId: cls.id, studentId, position: 1, status: 'waiting' },
    });

    const result = await transitionClass(prisma, cls.id, 'open');
    expect(result.ok).toBe(true);

    const after = await prisma.waitlistEntry.findUniqueOrThrow({ where: { id: entry.id } });
    expect(after.status).toBe('waiting');
  });

  it('refuses to publish a draft whose start has already passed (#249)', async () => {
    // No typo needed for this one — a draft written for last Friday and
    // published the following week is enough. `transitionClass` had no date
    // predicate at all before #249.
    const cls = await createClassFixture(prisma, {
        teacherId,
        teacherRoomId,
        classType: 'Vinyasa',
        date: new Date('2020-01-01'),
        startTime: hhmmToTime('09:00'),
        durationMinutes: 60,
        roomCost: 35,
        minRate: 15,
        targetRate: 25,
        minStudents: 4,
        maxStudents: 12,
        status: 'draft',
      });

    const result = await transitionClass(prisma, cls.id, 'open');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('STARTS_IN_PAST');

    // Refused means not written.
    const after = await prisma.class.findUniqueOrThrow({ where: { id: cls.id }, include: { calendarEntry: true } });
    expect(after.status).toBe('draft');
  });

  it('reads the start in the teacher\'s zone, not UTC, when publishing (#249)', async () => {
    // The zone conjunct. Publishing is refused because the class started half
    // an hour ago IN AMSTERDAM — and the same wall clock read as UTC is still
    // ahead of now, so a guard that hardcoded `'UTC'` would publish it. Nothing
    // else in this file separates those two readings.
    pinDateClear();
    const { date, startTime, utcMisreading } = localWallClockMinutesAgo(30, 'Europe/Amsterdam');

    // The premise, asserted rather than assumed. If the offset ever stopped
    // exceeding 30 minutes this fixture would silently stop discriminating and
    // the test below would pass for the wrong reason.
    expect(utcMisreading.getTime()).toBeGreaterThan(Date.now());
    expect(classStartInstant({ date, startTime: hhmmToTime(startTime) }, 'Europe/Amsterdam').getTime()).toBeLessThan(
      Date.now(),
    );

    const cls = await createClassFixture(prisma, {
        teacherId,
        teacherRoomId,
        classType: 'Zoned',
        date,
        startTime: hhmmToTime(startTime),
        durationMinutes: 60,
        roomCost: 35,
        minRate: 15,
        targetRate: 25,
        minStudents: 4,
        maxStudents: 12,
        status: 'draft',
      });
    // Half an hour ago is near now, so it would overlap the window tests'
    // slots below.
    nearNowEntryIds.push(cls.calendarEntryId);

    const result = await transitionClass(prisma, cls.id, 'open');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('STARTS_IN_PAST');

    const after = await prisma.class.findUniqueOrThrow({ where: { id: cls.id }, include: { calendarEntry: true } });
    expect(after.status).toBe('draft');
  });

  describe('starting a class by hand (#766)', () => {
    const MINUTE = 60_000;

    // `wallSlotAt` truncates to the minute, so the start is an exact minute and
    // the window's edge is exact too: fake only `Date`, which leaves the
    // driver's timers alone.
    const fixedStart = () => new Date(Date.UTC(2031, 5, 10, 10, 0, 0));

    it('refuses a start before the walk-in window and writes nothing', async () => {
      const early = await makeClassStartingAt('open', new Date(Date.now() + 20 * MINUTE));
      const farAhead = await makeClassStartingAt('open', new Date(Date.now() + 3 * 24 * 60 * MINUTE));

      for (const cls of [early, farAhead]) {
        const result = await transitionClass(prisma, cls.id, 'in_progress');
        expect(result).toMatchObject({
          ok: false,
          reason: 'TOO_EARLY',
          error: 'This class can be started from 15 minutes before its start time.',
        });
        const after = await prisma.class.findUniqueOrThrow({ where: { id: cls.id } });
        expect(after.status).toBe('open');
      }
    });

    it('starts at the window edge, not a millisecond before it', async () => {
      const start = fixedStart();
      const cls = await makeClassStartingAt('open', start);
      const edge = walkInOpensAt(start).getTime();

      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(edge - 1);
      const before = await transitionClass(prisma, cls.id, 'in_progress');
      expect(before).toMatchObject({ ok: false, reason: 'TOO_EARLY' });

      vi.setSystemTime(edge);
      const at = await transitionClass(prisma, cls.id, 'in_progress');
      expect(at.ok).toBe(true);
      const after = await prisma.class.findUniqueOrThrow({ where: { id: cls.id } });
      expect(after.status).toBe('in_progress');
    });

    it('lets the other refusals keep their own reasons for an early class', async () => {
      const soon = new Date(Date.now() + 2 * 24 * 60 * MINUTE);

      // draft -> in_progress is illegal whatever the clock says.
      const draft = await makeClassStartingAt('draft', soon);
      expect(await transitionClass(prisma, draft.id, 'in_progress')).toMatchObject({
        ok: false,
        reason: 'ILLEGAL_TRANSITION',
      });

      // A cancelled class answers CANCELLED, not TOO_EARLY.
      const cancelled = await makeClassStartingAt('open', new Date(soon.getTime() + 4 * 60 * MINUTE));
      await prisma.calendarEntry.update({
        where: { id: cancelled.calendarEntryId },
        data: { cancelledAt: new Date() },
      });
      expect(await transitionClass(prisma, cancelled.id, 'in_progress')).toMatchObject({
        ok: false,
        reason: 'CANCELLED',
      });

      // A missing row answers NOT_FOUND.
      expect(await transitionClass(prisma, 'no-such-class-id', 'in_progress')).toMatchObject({
        ok: false,
        reason: 'NOT_FOUND',
      });
    });

    it('does not apply the window to the open target', async () => {
      const cls = await makeClassStartingAt('draft', new Date(Date.now() + 2 * 24 * 60 * MINUTE));
      expect((await transitionClass(prisma, cls.id, 'open')).ok).toBe(true);
    });
  });

  it('refuses a manual start whose class start is unreadable, writing nothing', async () => {
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined as unknown as void);
    const info = vi.spyOn(log, 'info').mockImplementation(() => undefined as unknown as void);
    try {
      let transactions = 0;
      const db = {
        class: {
          findUnique: async () => ({
            status: 'open' as ClassStatus,
            calendarEntry: {
              date: new Date('2099-06-01T00:00:00.000Z'),
              startTime: new Date('garbage'),
              cancelledAt: null,
              teacher: { defaultTimezone: 'UTC' },
            },
          }),
        },
        $transaction: async () => {
          transactions += 1;
          return true;
        },
      } as unknown as PrismaClient;

      const result = await transitionClass(db, 'stub-class', 'in_progress');

      expect(result).toMatchObject({ ok: false, reason: 'TOO_EARLY' });
      expect(transactions).toBe(0);
    } finally {
      warn.mockRestore();
      info.mockRestore();
    }
  });

  it('still starts an open class whose time has come (#249)', async () => {
    // The target conjunct. `open -> in_progress` is a class starting, so its
    // start instant being in the past is not merely allowed, it is the whole
    // precondition. A guard that fired on every target would stop every class
    // in the product from ever starting.
    const cls = await createClassFixture(prisma, {
        teacherId,
        teacherRoomId,
        classType: 'Vinyasa',
        date: new Date('2020-01-01'),
        startTime: hhmmToTime('10:00'),
        durationMinutes: 60,
        roomCost: 35,
        minRate: 15,
        targetRate: 25,
        minStudents: 4,
        maxStudents: 12,
        status: 'open',
      });

    const result = await transitionClass(prisma, cls.id, 'in_progress');
    expect(result.ok).toBe(true);

    // The row, not just the return value. Every refusal test on this branch
    // asserts the stored state because "refused" has to mean "did not write";
    // the permit case owes the same evidence in the other direction, or it
    // passes against an implementation that returns `ok` and writes nothing.
    const after = await prisma.class.findUniqueOrThrow({ where: { id: cls.id }, include: { calendarEntry: true } });
    expect(after.status).toBe('in_progress');
  });

  describe('publishing and the auto-cancel decision (#836)', () => {
    const MINUTE = 60_000;

    it('stamps the decision when a class is published inside its check window, and the sweep then leaves it', async () => {
      // HOURS_2 check, start 90 minutes out: the check time passed 30 minutes ago.
      const now = new Date();
      const cls = await makeClassStartingAt('draft', new Date(now.getTime() + 90 * MINUTE));

      const result = await transitionClass(prisma, cls.id, 'open');
      expect(result.ok).toBe(true);
      const after = await prisma.class.findUniqueOrThrow({ where: { id: cls.id } });
      expect(after.autoCancelDecidedAt).not.toBeNull();

      const scoped = scopeSweep(prisma, { Class: { id: { in: [cls.id] } } });
      expect(await autoCancelClasses(scoped.db, now)).toBe(0);
      const swept = await prisma.class.findUniqueOrThrow({ where: { id: cls.id }, include: { calendarEntry: true } });
      expect(swept.calendarEntry.cancelledAt).toBeNull();
      expect(swept.status).toBe('open');
    });

    it('leaves the decision open when a class is published before its check time', async () => {
      const cls = await makeClassStartingAt('draft', new Date(Date.now() + 3 * 24 * 60 * MINUTE));
      await transitionClass(prisma, cls.id, 'open');
      const after = await prisma.class.findUniqueOrThrow({ where: { id: cls.id } });
      expect(after.autoCancelDecidedAt).toBeNull();
    });
  });
});

describe('completeClass (DB)', () => {
  let teacherId: string;
  let roomId: string;
  let teacherRoomId: string;
  let classId: string;
  const studentIds: string[] = [];

  // For the tests below that need a class of their own rather than the
  // fixture `classId` this block's first case mutates to 'completed'.
  // Mirrors `updateClass (DB)`'s `makeClass` closure — reuses the shared
  // teacher/room fixture from `beforeAll` instead of standing up a fresh one
  // per test.
  // Counter-derived DATE: the beforeAll below plants a class at 18:00 for this
  // same teacher, and every call here needs a slot of its own too. No test in
  // this block reads or asserts the literal startTime, only the id, so the
  // fixture keeps one `slotTime(540)` start and walks the date instead — see
  // `slotDate` at the call site below, and the `#327` note beside it for why a
  // minute per call stopped being enough. Stated without a call count
  // deliberately: the wording this replaces named two, and the block has held
  // more than that for some time without anything noticing.
  let makeClassCounter = 0;
  const makeClass = ({ status, durationMinutes = 75, currency, vatPercent }: { status: ClassStatus; durationMinutes?: number; currency?: Currency; vatPercent?: number }) => {
    makeClassCounter += 1;
    return createClassFixture(prisma, {
        teacherId,
        teacherRoomId,
        classType: 'Vinyasa',
        // A DAY per call, not a minute (#327) — see `slotDate`. The test below
        // that passes a literal completion instant ('completes a class
        // rescheduled EARLIER', `sweepAt: new Date('2026-06-01T16:30:00Z')`)
        // holds for any counter offset because it moves its own fixture to a
        // fixed date a week earlier first, ahead of every date `slotDate` can
        // produce.
        date: slotDate('2026-06-01', makeClassCounter),
        startTime: hhmmToTime(slotTime(540)),
        durationMinutes,
        roomCost: 35,
        minRate: 15,
        targetRate: 25,
        minStudents: 4,
        maxStudents: 12,
        status,
        settingsLocked: true,
        ...(currency !== undefined ? { currency } : {}),
        ...(vatPercent !== undefined ? { vatPercent } : {}),
      });
  };

  beforeAll(async () => {
    const teacher = await prisma.teacher.create({
      data: {
        firstName: 'Complete',
        lastName: 'Teacher',
        email: `complete-teacher-${uniqueSuffix}@test.local`,
        account: { create: { email: `complete-teacher-${uniqueSuffix}@test.local` } },
        bio: 'Test teacher for complete tests',
        pageSlug: `complete-teacher-${uniqueSuffix}`,
      },
    });
    teacherId = teacher.id;

    const room = await prisma.room.create({
      data: {
        venueName: 'Complete Studio',
        address: `${uniqueSuffix} Complete St`,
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
      data: {
        teacherId,
        roomId,
        capacityOverride: 15,
        rentalRate: 35,
      },
    });
    teacherRoomId = teacherRoom.id;

    // Create the in_progress class
    const cls = await createClassFixture(prisma, {
        teacherId,
        teacherRoomId,
        classType: 'Vinyasa',
        date: new Date('2026-06-01'),
        startTime: hhmmToTime('18:00'),
        durationMinutes: 75,
        roomCost: 35,
        minRate: 15,
        targetRate: 25,
        minStudents: 4,
        maxStudents: 12,
        status: 'in_progress',
        settingsLocked: true,
      });
    classId = cls.id;

    // Create 5 students with tiers 1-5
    for (let i = 1; i <= 5; i++) {
      const student = await prisma.student.create({
        data: {
          firstName: `Student${i}`,
          lastName: 'Test',
          email: `student-${i}-${uniqueSuffix}@test.local`,
          incomeTier: i,
        },
      });
      studentIds.push(student.id);
    }

    // Create 4 'registered' registrations (tiers 1-4) and 1 'cancelled' (tier 5)
    for (let i = 0; i < 4; i++) {
      await prisma.registration.create({
        data: {
          classId,
          studentId: studentIds[i]!,
          status: 'registered',
          tierAtBooking: i + 1,
        },
      });
    }
    await prisma.registration.create({
      data: {
        classId,
        studentId: studentIds[4]!,
        status: 'cancelled',
        tierAtBooking: 5,
        cancelledAt: new Date(),
      },
    });
  });

  afterAll(async () => {
    // Clean up in dependency order: waitlist entries → payments → registrations → class → students → teacherRoom → room → teacher.
    // Filtered by teacherId, not just the fixed `classId`, so this also
    // catches the extra classes `makeClass` creates below.
    // Not because it blocks the delete below: `WaitlistEntry.class` is
    // `onDelete: Cascade` (`prisma/schema.prisma`), so a waitlist row
    // disappears with its class whether or not this line ever runs. What
    // actually blocks teardown is the surviving `Class` row itself, via the
    // plain `Class.teacherRoomId` FK — `calendarEntry.deleteMany` below (which
    // takes the classes with it) has to run
    // before `teacherRoom.delete` further down, or that fails on the FK
    // instead. Kept anyway: harmless, and mildly defensive.
    await prisma.waitlistEntry.deleteMany({ where: { class: { calendarEntry: { teacherId } } } });
    await prisma.payment.deleteMany({
      where: { registration: { class: { calendarEntry: { teacherId } } } },
    });
    await prisma.registration.deleteMany({ where: { class: { calendarEntry: { teacherId } } } });
    await prisma.calendarEntry.deleteMany({ where: { teacherId } });
    for (const sid of studentIds) {
      await prisma.student.delete({ where: { id: sid } });
    }
    await prisma.teacherRoom.delete({ where: { id: teacherRoomId } });
    await prisma.room.delete({ where: { id: roomId } });
    await prisma.teacher.delete({ where: { id: teacherId } });
    await prisma.$disconnect();
  });

  it('calculates pricing and creates payments for charged registrations', async () => {
    const result = await completeClass(prisma, classId, { finishedEarly: true });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.newStatus).toBe('completed');
    }

    // Verify class was updated
    const cls = await prisma.class.findUnique({ where: { id: classId }, include: { calendarEntry: true } });
    expect(cls?.status).toBe('completed');
    expect(cls?.totalStudents).toBe(4);
    expect(cls?.effectiveTeacherRate).not.toBeNull();
    expect(cls?.totalRevenue).not.toBeNull();

    // Verify charged registrations have price and tierRatio set
    const chargedRegs = await prisma.registration.findMany({
      where: { classId, status: { not: 'cancelled' } },
      orderBy: { tierAtBooking: 'asc' },
    });
    expect(chargedRegs).toHaveLength(4);
    for (const reg of chargedRegs) {
      expect(reg.price).not.toBeNull();
      expect(reg.tierRatio).not.toBeNull();
      expect(Number(reg.price)).toBeGreaterThan(0);
    }

    // Verify cancelled registration has no price
    const cancelledReg = await prisma.registration.findFirst({
      where: { classId, status: 'cancelled' },
    });
    expect(cancelledReg?.price).toBeNull();

    // Verify 4 Payment records exist
    const payments = await prisma.payment.findMany({
      where: { registration: { classId } },
    });
    expect(payments).toHaveLength(4);
    for (const payment of payments) {
      expect(payment.status).toBe('pending');
      expect(Number(payment.amount)).toBeGreaterThan(0);
    }

    // Verify each charged student received a payment-request notification
    // carrying their exact price, and the teacher got a summary.
    const studentNotes = await prisma.notification.findMany({
      where: { relatedClassId: classId, recipientType: 'student', type: 'payment_request' },
    });
    expect(studentNotes).toHaveLength(4);
    const entry = cls!.calendarEntry;
    for (const reg of chargedRegs) {
      const note = studentNotes.find((n) => n.recipientId === reg.studentId);
      expect(note).toBeDefined();
      expect(note!.body).toContain(`€${Number(reg.price).toFixed(2)}`);
      expect(note!.body).toContain(entry.classType);
      expect(note!.body).toContain(formatDayHeader(entry.date));
      expect(note!.body).toContain(timeToHHmm(entry.startTime));
      expect(note!.body).toContain('Pay your teacher directly.');
    }

    const teacherNote = await prisma.notification.findFirstOrThrow({
      where: { relatedClassId: classId, recipientType: 'teacher', type: 'payment_request' },
    });
    expect(teacherNote.body).toContain(entry.classType);
    expect(teacherNote.body).toContain(formatDayHeader(entry.date));
    expect(teacherNote.body).toContain(timeToHHmm(entry.startTime));
    expect(teacherNote.body).toContain('completed —');
    expect(teacherNote.body).toContain('payment requests sent.');

    await prisma.notification.deleteMany({ where: { relatedClassId: classId } });
  });

  it.each([
    { label: 'positive earnings: the teacher keeps nothing', minRate: 12, own: '€0.00' },
    { label: 'negative earnings: the shortfall stays the teacher\'s', minRate: -4, own: '−€4.00' },
  ])('states the teacher\'s own share on a covered class, without the name ($label) (#986)', async ({ minRate, own }) => {
    const covered = await createClassFixture(prisma, {
      teacherId, teacherRoomId, classType: 'Covered Flow', date: new Date('2026-06-04'),
      startTime: hhmmToTime('10:00'), durationMinutes: 60, roomCost: 40, minRate, targetRate: 20,
      minStudents: 4, maxStudents: 10, status: 'in_progress', settingsLocked: true, substituteName: 'Sam Rivers',
    });
    for (let i = 0; i < 4; i++) {
      await prisma.registration.create({
        data: { classId: covered.id, studentId: studentIds[i]!, status: 'registered', tierAtBooking: i + 1 },
      });
    }
    try {
      expect((await completeClass(prisma, covered.id, { finishedEarly: true })).ok).toBe(true);
      const note = await prisma.notification.findFirstOrThrow({
        where: { relatedClassId: covered.id, recipientType: 'teacher', type: 'payment_request' },
      });
      expect(note.body).toContain(
        `completed — a substitute taught it, so your own earnings are ${own}, 4 payment requests sent.`,
      );
      expect(note.body).not.toContain('Sam');
    } finally {
      await prisma.notification.deleteMany({ where: { relatedClassId: covered.id } });
      await prisma.calendarEntry.delete({ where: { id: covered.calendarEntryId } });
    }
  });

  it('formats negative teacher earnings with minus sign before euro sign in completion notification', async () => {
    // Class with roomCost 40, minRate -4, 4 students -> pricing totalCost = 36 -> earnings = -4.00
    const negClass = await createClassFixture(prisma, {
      teacherId,
      teacherRoomId,
      classType: 'Subsidized Flow',
      date: new Date('2026-06-02'),
      startTime: hhmmToTime('10:00'),
      durationMinutes: 60,
      roomCost: 40,
      minRate: -4,
      targetRate: 20,
      minStudents: 4,
      maxStudents: 10,
      status: 'in_progress',
      settingsLocked: true,
    });
    for (let i = 0; i < 4; i++) {
      await prisma.registration.create({
        data: {
          classId: negClass.id,
          studentId: studentIds[i]!,
          status: 'registered',
          tierAtBooking: i + 1,
        },
      });
    }

    try {
      const result = await completeClass(prisma, negClass.id, { finishedEarly: true });
      expect(result.ok).toBe(true);

      const teacherNote = await prisma.notification.findFirstOrThrow({
        where: { relatedClassId: negClass.id, recipientType: 'teacher', type: 'payment_request' },
      });
      expect(teacherNote.body).toContain('completed — −€4.00 earnings, 4 payment requests sent.');

      const studentNote = await prisma.notification.findFirstOrThrow({
        where: { relatedClassId: negClass.id, recipientType: 'student', type: 'payment_request' },
      });
      expect(studentNote.body).toMatch(/Your price for Subsidized Flow class .* is €\d+\.\d{2}\. Pay your teacher directly\./);
    } finally {
      await prisma.notification.deleteMany({ where: { relatedClassId: negClass.id } });
    }
  });

  it('explains the charge to no-shows and late cancels, in the one payment message each student gets', async () => {
    const cls = await makeClass({ status: 'in_progress' });
    const statuses = ['attended', 'registered', 'no_show', 'late_cancel'] as const;
    try {
      for (const [i, status] of statuses.entries()) {
        await prisma.registration.create({
          data: {
            classId: cls.id,
            studentId: studentIds[i]!,
            status,
            tierAtBooking: i + 1,
            ...(status === 'late_cancel' ? { cancelledAt: new Date() } : {}),
          },
        });
      }

      const result = await completeClass(prisma, cls.id, { finishedEarly: true });
      expect(result.ok).toBe(true);

      for (const [i, status] of statuses.entries()) {
        const reg = await prisma.registration.findFirstOrThrow({
          where: { classId: cls.id, studentId: studentIds[i]! },
        });
        // Every notification this student got about this class: exactly one,
        // the payment request.
        const notes = await prisma.notification.findMany({
          where: { relatedClassId: cls.id, recipientType: 'student', recipientId: studentIds[i]! },
        });
        expect(notes).toHaveLength(1);
        expect(notes[0]!.type).toBe('payment_request');
        expect(notes[0]!.title).toBe('Payment requested');
        expect(notes[0]!.body).toBe(
          studentPaymentRequestBody(status, cls.calendarEntry, Number(reg.price), 'directly', cls.currency),
        );
      }

      // Literal anchors, so the test does not only compare the builder with itself.
      const bodyFor = async (studentId: string) =>
        (await prisma.notification.findFirstOrThrow({
          where: { relatedClassId: cls.id, recipientType: 'student', recipientId: studentId },
        })).body;
      expect(await bodyFor(studentIds[1]!)).toMatch(/^Your price for /);
      expect(await bodyFor(studentIds[2]!)).toMatch(/^We missed you at /);
      expect(await bodyFor(studentIds[3]!)).toMatch(/^You cancelled your booking for .* after the cancellation deadline\./);
    } finally {
      await prisma.notification.deleteMany({ where: { relatedClassId: cls.id } });
    }
  });

  it('leaves "Pay your teacher directly" out of the payment request when the teacher has a payment method', async () => {
    const cls = await makeClass({ status: 'in_progress' });
    await prisma.teacherBankAccount.create({
      data: { teacherId, currency: 'EUR', holderName: 'L. Teacher', iban: 'NL91ABNA0417164300' },
    });
    try {
      await prisma.registration.create({
        data: { classId: cls.id, studentId: studentIds[0]!, status: 'attended', tierAtBooking: 3 },
      });
      await prisma.registration.create({
        data: { classId: cls.id, studentId: studentIds[1]!, status: 'no_show', tierAtBooking: 3 },
      });

      const result = await completeClass(prisma, cls.id, { finishedEarly: true });
      expect(result.ok).toBe(true);

      const bodyFor = async (studentId: string) =>
        (await prisma.notification.findFirstOrThrow({
          where: { relatedClassId: cls.id, recipientType: 'student', recipientId: studentId },
        })).body;
      expect(await bodyFor(studentIds[0]!)).toMatch(/^Your price for .* is €\d+\.\d{2}\.$/);
      const noShow = await bodyFor(studentIds[1]!);
      expect(noShow).toMatch(/^We missed you at .* If this isn't right, talk to your teacher\.$/);
      expect(noShow).not.toContain('Pay your teacher directly');
    } finally {
      await prisma.teacherBankAccount.deleteMany({ where: { teacherId } });
      await prisma.notification.deleteMany({ where: { relatedClassId: cls.id } });
    }
  });

  it('leaves "Pay your teacher directly" out of the payment request when the teacher has a payment link and no bank account', async () => {
    const cls = await makeClass({ status: 'in_progress' });
    expect(await prisma.teacherBankAccount.count({ where: { teacherId } })).toBe(0);
    await prisma.teacher.update({ where: { id: teacherId }, data: { paymentLink: 'https://paypal.me/lifecycle' } });
    try {
      await prisma.registration.create({
        data: { classId: cls.id, studentId: studentIds[0]!, status: 'attended', tierAtBooking: 3 },
      });
      await prisma.registration.create({
        data: { classId: cls.id, studentId: studentIds[1]!, status: 'no_show', tierAtBooking: 3 },
      });

      const result = await completeClass(prisma, cls.id, { finishedEarly: true });
      expect(result.ok).toBe(true);

      const bodyFor = async (studentId: string) =>
        (await prisma.notification.findFirstOrThrow({
          where: { relatedClassId: cls.id, recipientType: 'student', recipientId: studentId },
        })).body;
      expect(await bodyFor(studentIds[0]!)).toMatch(/^Your price for .* is €\d+\.\d{2}\.$/);
      const noShow = await bodyFor(studentIds[1]!);
      expect(noShow).toMatch(/^We missed you at .* If this isn't right, talk to your teacher\.$/);
      expect(noShow).not.toContain('Pay your teacher directly');
    } finally {
      await prisma.teacher.update({ where: { id: teacherId }, data: { paymentLink: null } });
      await prisma.notification.deleteMany({ where: { relatedClassId: cls.id } });
    }
  });

  // Paused never reads as zero methods: the request is still created, and
  // tells the student to hold off rather than to pay the teacher directly.
  it('still creates the payment request while the teacher has paused payments, telling the student to hold off', async () => {
    const cls = await makeClass({ status: 'in_progress' });
    await prisma.teacher.update({
      where: { id: teacherId },
      data: { paymentLink: 'https://paypal.me/lifecycle', paymentsPausedAt: new Date() },
    });
    try {
      await prisma.registration.create({
        data: { classId: cls.id, studentId: studentIds[0]!, status: 'attended', tierAtBooking: 3 },
      });
      await prisma.registration.create({
        data: { classId: cls.id, studentId: studentIds[1]!, status: 'no_show', tierAtBooking: 3 },
      });

      const result = await completeClass(prisma, cls.id, { finishedEarly: true });
      expect(result.ok).toBe(true);
      expect(await prisma.payment.count({ where: { registration: { classId: cls.id } } })).toBe(2);

      const bodyFor = async (studentId: string) =>
        (await prisma.notification.findFirstOrThrow({
          where: { relatedClassId: cls.id, recipientType: 'student', recipientId: studentId, type: 'payment_request' },
        })).body;
      expect(await bodyFor(studentIds[0]!)).toMatch(
        /^Your price for .* is €\d+\.\d{2}\. Payment details are being checked — please hold off for now\.$/,
      );
      const noShow = await bodyFor(studentIds[1]!);
      expect(noShow).toContain(PAYMENTS_PAUSED_COPY);
      expect(noShow).not.toContain('Pay your teacher directly');
    } finally {
      await prisma.teacher.update({ where: { id: teacherId }, data: { paymentLink: null, paymentsPausedAt: null } });
      await prisma.notification.deleteMany({ where: { relatedClassId: cls.id } });
    }
  });

  // The class's own currency, not the teacher's: a CHF class under a EUR
  // teacher with a euro account is priced in CHF, and its students are told
  // to pay the teacher directly because the teacher holds no CHF account.
  it('words a CHF class in CHF, with no bank method, under a EUR teacher who has only a euro account', async () => {
    const cls = await makeClass({ status: 'in_progress', currency: 'CHF' });
    await prisma.teacherBankAccount.create({
      data: { teacherId, currency: 'EUR', holderName: 'L. Teacher', iban: 'NL91ABNA0417164300' },
    });
    try {
      await prisma.registration.create({
        data: { classId: cls.id, studentId: studentIds[0]!, status: 'attended', tierAtBooking: 3 },
      });
      await prisma.registration.create({
        data: { classId: cls.id, studentId: studentIds[1]!, status: 'no_show', tierAtBooking: 3 },
      });

      const result = await completeClass(prisma, cls.id, { finishedEarly: true });
      expect(result.ok).toBe(true);

      const bodyFor = async (studentId: string) =>
        (await prisma.notification.findFirstOrThrow({
          where: { relatedClassId: cls.id, recipientType: 'student', recipientId: studentId },
        })).body;
      expect(await bodyFor(studentIds[0]!)).toMatch(/^Your price for .* is CHF \d+\.\d{2}\. Pay your teacher directly\.$/);
      expect(await bodyFor(studentIds[1]!)).toMatch(
        /^We missed you at .* CHF \d+\.\d{2}\. Pay your teacher directly — if this isn't right, talk to your teacher\.$/,
      );
      const teacherNote = await prisma.notification.findFirstOrThrow({
        where: { relatedClassId: cls.id, recipientType: 'teacher', type: 'payment_request' },
      });
      // Two students under a minimum of four, priced at the minimum (#836):
      // the teacher absorbs the shortfall, so the earnings carry a sign.
      expect(teacherNote.body).toMatch(/completed — −CHF \d+\.\d{2} earnings, 2 payment requests sent\.$/);
      expect(teacherNote.body).not.toContain('€');
    } finally {
      await prisma.teacherBankAccount.deleteMany({ where: { teacherId } });
      await prisma.notification.deleteMany({ where: { relatedClassId: cls.id } });
    }
  });

  describe('pricing below the minimum (#836)', () => {
    // `makeClass`: roomCost 35, minRate 15, targetRate 25, minStudents 4.
    const economics = { roomCost: 35, minRate: 15, targetRate: 25, minStudents: 4, maxStudents: 12, vatPercent: 0 };

    const completeWith = async (tiers: readonly IncomeTier[]) => {
      const cls = await makeClass({ status: 'in_progress' });
      for (const [i, tier] of tiers.entries()) {
        await prisma.registration.create({
          data: { classId: cls.id, studentId: studentIds[i]!, status: 'registered', tierAtBooking: tier },
        });
      }
      expect((await completeClass(prisma, cls.id, { finishedEarly: true })).ok).toBe(true);
      const after = await prisma.class.findUniqueOrThrow({
        where: { id: cls.id },
        include: { registrations: { include: { payment: true }, orderBy: { tierAtBooking: 'asc' } } },
      });
      const teacherNote = await prisma.notification.findFirstOrThrow({
        where: { relatedClassId: cls.id, recipientType: 'teacher', type: 'payment_request' },
      });
      await prisma.notification.deleteMany({ where: { relatedClassId: cls.id } });
      return { after, teacherNote };
    };

    it('prices a class below its minimum as if it had its minimum, billing only the real students', async () => {
      // Padded to [2, 4, 3, 3]: a ratio sum of exactly 4, so every share is a
      // whole cent and no leftover cent decides the comparison below.
      const { after, teacherNote } = await completeWith([2, 4]);

      const billed = after.registrations.map((r) => Number(r.payment?.amount));
      expect(billed).toEqual([10, 15]);
      expect(after.registrations.map((r) => Number(r.price))).toEqual([10, 15]);

      // The ceiling each student was shown with the other already booked.
      const quotedFor = (tier: IncomeTier, others: IncomeTier[]) =>
        estimateTierPrices({ ...economics, registeredTiers: others })[tier - 1];
      expect(billed[0]).toBeLessThanOrEqual(quotedFor(2, [4])!);
      expect(billed[1]).toBeLessThanOrEqual(quotedFor(4, [2])!);

      // Money actually billed, students actually charged; the teacher absorbs
      // the shortfall, so their rate is what is left after the room.
      expect(Number(after.totalRevenue)).toBe(25);
      expect(after.totalStudents).toBe(2);
      expect(Number(after.effectiveTeacherRate)).toBe(-10);
      expect(teacherNote.body).toContain('completed — −€10.00 earnings, 2 payment requests sent.');
    });

    it('records each payment\'s VAT, the class total, and earnings excl. VAT', async () => {
      const cls = await makeClass({ status: 'in_progress', vatPercent: 9 });
      for (const [i, tier] of ([1, 3, 5] as const).entries()) {
        await prisma.registration.create({
          data: { classId: cls.id, studentId: studentIds[i]!, status: 'registered', tierAtBooking: tier },
        });
      }
      expect((await completeClass(prisma, cls.id, { finishedEarly: true })).ok).toBe(true);
      const payments = await prisma.payment.findMany({ where: { registration: { classId: cls.id } } });
      const after = await prisma.class.findUniqueOrThrow({ where: { id: cls.id } });
      await prisma.notification.deleteMany({ where: { relatedClassId: cls.id } });

      const vatCents = payments.reduce((s, p) => s + Math.round(Number(p.vatAmount) * 100), 0);
      expect(vatCents).toBeGreaterThan(0);
      for (const p of payments) {
        expect(Math.round(Number(p.vatAmount) * 100)).toBe(includedVatCents(Math.round(Number(p.amount) * 100), 9000));
      }
      expect(Math.round(Number(after.vatTotal) * 100)).toBe(vatCents);
      expect(Math.round(Number(after.effectiveTeacherRate) * 100)).toBe(
        Math.round(Number(after.totalRevenue) * 100) - Math.round(Number(after.roomCost) * 100) - vatCents,
      );
    });

    it('prices a class at its minimum exactly as the engine does unpadded', async () => {
      const tiers: IncomeTier[] = [1, 2, 3, 4];
      const { after } = await completeWith(tiers);

      const engine = calculateClassPricing({ ...economics, studentTiers: tiers });
      expect(after.registrations.map((r) => Number(r.payment?.amount))).toEqual(engine.students.map((s) => s.price));
      expect(after.registrations.map((r) => Number(r.payment?.amount))).toEqual([8.9, 10.96, 13.7, 16.44]);
      expect(Number(after.totalRevenue)).toBe(50);
      expect(Number(after.effectiveTeacherRate)).toBe(15);
      expect(after.totalStudents).toBe(4);
    });
  });

  it('returns error for non-existent class', async () => {
    const result = await completeClass(prisma, 'non-existent-id', { finishedEarly: true });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('not found');
    }
  });

  /**
   * The refusal's SHAPE is the assertion, not the absence of Payment rows.
   * After the terminality trigger lands (Task 8), "no Payment rows" is
   * satisfied by the trigger alone and would no longer prove this gate.
   *
   * Nothing here waits or races: the cancel is a plain, already-committed
   * update issued before `completeClass` is even called. What this pins is
   * `completeClass`'s own status gate — the `validateTransition` call.
   *
   * That gate is NOT uniquely pinned here, and the mutation says so: reducing
   * it to a no-op also fails "decides from the class row the holder left
   * behind, not from a read taken before the wait", which now lives in
   * `class-lifecycle-lock-order.test.ts` and whose own refusal comes from the
   * same gate. What is unique here is that this case reaches the gate with no
   * concurrency at all — and, since #468, from the parallel tier, where that
   * one no longer runs.
   */
  it('refuses to complete a class that is already cancelled', async () => {
    const cls = await makeClass({ status: 'in_progress' });
    await prisma.calendarEntry.update({
      where: { id: cls.calendarEntryId },
      data: { cancelledAt: new Date() },
    });

    const result = await completeClass(prisma, cls.id, { finishedEarly: true });

    expect(result.ok).toBe(false);
    // `CANCELLED`, not `ILLEGAL_TRANSITION`: since #327 a cancelled class
    // keeps a live status, so the state machine sees a legal move and it is
    // the entry's own column that refuses.
    if (!result.ok) expect(result.reason).toBe('CANCELLED');
    expect(await prisma.payment.count({ where: { registration: { classId: cls.id } } })).toBe(0);
  });

  /**
   * The service keeps refusing `completed → completed`. The complete route is
   * what answers it `unchanged`; `autoCompleteClasses` and teacher erasure
   * branch on this refusal and must keep seeing it.
   */
  it('refuses an already-completed class as ILLEGAL_TRANSITION from completed, and bills nothing twice', async () => {
    const cls = await makeClass({ status: 'open' });
    await prisma.registration.create({
      data: { classId: cls.id, studentId: studentIds[2]!, status: 'registered', tierAtBooking: 3 },
    });
    try {
      expect(await completeClass(prisma, cls.id, { finishedEarly: true })).toMatchObject({ ok: true });
      expect(await prisma.payment.count({ where: { registration: { classId: cls.id } } })).toBe(1);

      const again = await completeClass(prisma, cls.id, { finishedEarly: true });

      expect(again).toMatchObject({
        ok: false,
        reason: 'ILLEGAL_TRANSITION',
        from: 'completed',
        to: 'completed',
      });
      expect(await prisma.payment.count({ where: { registration: { classId: cls.id } } })).toBe(1);
    } finally {
      // `Notification.relatedClass` is `onDelete: SetNull`; the block's
      // `afterAll` removes the class, not these.
      await prisma.notification.deleteMany({ where: { relatedClassId: cls.id } });
    }
  });

  it('closes the waitlist when a teacher completes an open class directly', async () => {
    const cls = await makeClass({ status: 'open' });
    await prisma.registration.create({
      data: { classId: cls.id, studentId: studentIds[0]!, status: 'registered', tierAtBooking: 3 },
    });
    const entry = await prisma.waitlistEntry.create({
      data: { classId: cls.id, studentId: studentIds[1]!, position: 1, status: 'waiting' },
    });

    const result = await completeClass(prisma, cls.id, { finishedEarly: true });
    expect(result.ok).toBe(true);

    const after = await prisma.waitlistEntry.findUniqueOrThrow({ where: { id: entry.id } });
    // `expired`, not `removed`: this student never got in, they did not leave.
    expect(after.status).toBe('expired');
  });

  /** The row's own start and end, so a counter-derived fixture time never goes stale. */
  async function spanOf(cls: { calendarEntryId: string }): Promise<{ start: Date; end: Date }> {
    const row = await prisma.calendarEntry.findUniqueOrThrow({ where: { id: cls.calendarEntryId } });
    return {
      start: classStartInstant(row, 'Europe/Amsterdam'),
      end: classEndInstant(row, 'Europe/Amsterdam'),
    };
  }

  async function endOf(cls: { calendarEntryId: string }): Promise<Date> {
    return (await spanOf(cls)).end;
  }

  /**
   * The sweep's edge. `autoFinishAt` is end + grace; one millisecond before it
   * the class is still inside the teacher's attendance window and must stay
   * `in_progress`. Exactly at it, the class completes: the guard is
   * `at < edge`, so an instant equal to the edge qualifies.
   */
  it('keeps a class in progress until autoFinishAt under sweepAt', async () => {
    const cls = await makeClass({ status: 'in_progress' });
    const edge = autoFinishAt(await endOf(cls));

    const early = await completeClass(prisma, cls.id, { sweepAt: new Date(edge.getTime() - 1) });
    expect(early.ok).toBe(false);
    // The REASON: `autoCompleteClasses` branches on it to log at `warn`.
    if (!early.ok) expect(early.reason).toBe('NOT_ENDED_YET');
    expect((await prisma.class.findUniqueOrThrow({ where: { id: cls.id } })).status).toBe('in_progress');

    const onTime = await completeClass(prisma, cls.id, { sweepAt: edge });
    expect(onTime.ok).toBe(true);
    expect((await prisma.class.findUniqueOrThrow({ where: { id: cls.id } })).status).toBe('completed');
  });

  /** The teacher's edge: finishOpensAt, end − grace. */
  it('lets a teacher finish from finishOpensAt and not a millisecond before', async () => {
    const cls = await makeClass({ status: 'in_progress' });
    const edge = finishOpensAt(await spanOf(cls));

    const early = await completeClass(prisma, cls.id, { teacherAt: new Date(edge.getTime() - 1) });
    expect(early.ok).toBe(false);
    if (!early.ok) expect(early.reason).toBe('NOT_ENDED_YET');

    const onTime = await completeClass(prisma, cls.id, { teacherAt: edge });
    expect(onTime.ok).toBe(true);
  });

  /**
   * A class no longer than the grace: end − grace falls before the start, so
   * the teacher's edge is the start itself. A millisecond before it the class
   * has not begun and must not be billed.
   */
  it('refuses a teacher finish before the start of a class no longer than the grace', async () => {
    const cls = await makeClass({ status: 'in_progress', durationMinutes: 10 });
    const { start } = await spanOf(cls);

    const early = await completeClass(prisma, cls.id, { teacherAt: new Date(start.getTime() - 1) });
    expect(early.ok).toBe(false);
    if (!early.ok) expect(early.reason).toBe('NOT_ENDED_YET');
    expect((await prisma.class.findUniqueOrThrow({ where: { id: cls.id } })).status).toBe('in_progress');

    const onTime = await completeClass(prisma, cls.id, { teacherAt: start });
    expect(onTime.ok).toBe(true);
  });

  /**
   * Review Focus 3: the pre-start billing hole. An `open` class completed by a
   * teacher outside the window writes nothing — no status flip, no queue
   * close, no Payment, no notification — because the clock is checked before
   * the first write.
   */
  it('refuses a teacher finish on an open class outside the window and writes nothing', async () => {
    const cls = await makeClass({ status: 'open' });
    await prisma.registration.create({
      data: { classId: cls.id, studentId: studentIds[0]!, status: 'registered', tierAtBooking: 3 },
    });
    const entry = await prisma.waitlistEntry.create({
      data: { classId: cls.id, studentId: studentIds[1]!, position: 1, status: 'waiting' },
    });
    // An hour before the window opens: with this fixture's 75 minutes, the
    // class's own start instant.
    const tooEarly = new Date(finishOpensAt(await spanOf(cls)).getTime() - 60 * 60_000);

    const result = await completeClass(prisma, cls.id, { teacherAt: tooEarly });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('NOT_ENDED_YET');
    expect((await prisma.class.findUniqueOrThrow({ where: { id: cls.id } })).status).toBe('open');
    expect((await prisma.waitlistEntry.findUniqueOrThrow({ where: { id: entry.id } })).status).toBe('waiting');
    expect(await prisma.payment.count({ where: { registration: { classId: cls.id } } })).toBe(0);
    expect(await prisma.notification.count({ where: { relatedClassId: cls.id } })).toBe(0);
  });

  /** Review Focus 2: an `open` class the start sweep never reached, inside the window. */
  it('finishes an open class inside the window and closes its queue', async () => {
    const cls = await makeClass({ status: 'open' });
    await prisma.registration.create({
      data: { classId: cls.id, studentId: studentIds[0]!, status: 'registered', tierAtBooking: 3 },
    });
    const entry = await prisma.waitlistEntry.create({
      data: { classId: cls.id, studentId: studentIds[1]!, position: 1, status: 'waiting' },
    });
    try {
      const result = await completeClass(prisma, cls.id, { teacherAt: finishOpensAt(await spanOf(cls)) });
      expect(result.ok).toBe(true);
      expect((await prisma.waitlistEntry.findUniqueOrThrow({ where: { id: entry.id } })).status).toBe('expired');
    } finally {
      await prisma.notification.deleteMany({ where: { relatedClassId: cls.id } });
    }
  });

  /**
   * Review Focus 1: status before clock. A class already completed and dated
   * after `teacherAt` answers `ILLEGAL_TRANSITION` from `completed` to
   * `completed` — which the route turns into 200 unchanged — never
   * `NOT_ENDED_YET`, a red error for a goal that already holds.
   */
  it('answers an already-completed class by its status, not by the clock', async () => {
    const cls = await makeClass({ status: 'completed' });
    const before = new Date((await endOf(cls)).getTime() - 24 * 60 * 60_000);

    const result = await completeClass(prisma, cls.id, { teacherAt: before });

    expect(result).toMatchObject({ ok: false, reason: 'ILLEGAL_TRANSITION', from: 'completed', to: 'completed' });
  });

  it.each([
    ['sweepAt', (d: Date) => ({ sweepAt: d })],
    ['teacherAt', (d: Date) => ({ teacherAt: d })],
  ] as const)('throws rather than completing when %s is not a real date', async (_name, timing) => {
    const cls = await makeClass({ status: 'in_progress' });
    await expect(completeClass(prisma, cls.id, timing(new Date('not-a-date')))).rejects.toThrow(TypeError);
    expect((await prisma.class.findUniqueOrThrow({ where: { id: cls.id } })).status).toBe('in_progress');
  });

  /**
   * The OTHER direction of the reschedule the guard exists to catch. Moving a
   * class LATER must block completion (the sibling above); moving it EARLIER
   * must not, because the class really has ended. Nothing pinned this, so a
   * future "improvement" that compared the absolute distance between the two
   * instants — rather than their order — would look correct and quietly refuse
   * to complete classes that finished early.
   */
  it('completes a class rescheduled EARLIER, where the guard must not fire', async () => {
    const cls = await makeClass({ status: 'in_progress' });
    // A week before the block's base date, so it is behind every fixture
    // offset `slotDate` can produce.
    await prisma.calendarEntry.update({
      where: { id: cls.calendarEntryId },
      data: { date: new Date('2026-05-25') },
    });

    const result = await completeClass(prisma, cls.id, {
      sweepAt: new Date('2026-06-01T16:30:00Z'),
    });
    expect(result.ok).toBe(true);

    const updated = await prisma.class.findUniqueOrThrow({ where: { id: cls.id }, include: { calendarEntry: true } });
    expect(updated.status).toBe('completed');
  });

  it('stores the room as a loss when nobody was charged', async () => {
    const { id } = await makeClass({ status: 'in_progress' });
    await prisma.class.update({ where: { id }, data: { roomCost: 30 } });
    expect((await completeClass(prisma, id, { finishedEarly: true })).ok).toBe(true);
    const after = await prisma.class.findUniqueOrThrow({ where: { id } });
    expect(Number(after.totalRevenue)).toBe(0);
    expect(Number(after.effectiveTeacherRate)).toBe(-30);
  });

  it("erasure's finishedEarly checks no clock", async () => {
    // `finishedEarly` exists for `deleteTeacherAccount`, which closes
    // in-flight classes during erasure whatever the clock says.
    const cls = await makeClass({ status: 'in_progress' });
    const result = await completeClass(prisma, cls.id, { finishedEarly: true });
    expect(result.ok).toBe(true);
  });
});

// ===========================================================================


// ===========================================================================

describe('updateClass (DB)', () => {
  let teacherId: string;
  let roomId: string;
  let teacherRoomId: string;

  // `settingsLocked` is written directly here because it is an INPUT
  // precondition for this function, not the behaviour under test. The genuine
  // flip — a real registration setting it — is covered by
  // registrations-api's `locks settings atomically with the first
  // registration`. Do not copy this shortcut into a test that claims to cover
  // the flip itself.
  //
  // `status` (#247) is the same shortcut for the same reason: writing a
  // terminal status directly is an INPUT precondition for updateClass's own
  // guard, not the behaviour under test, and it bypasses `completeClass` /
  // `transitionClass` and the state machine's own transition guards entirely.
  // A test that claims to cover a class actually REACHING a terminal status —
  // as opposed to what updateClass does once it is already sitting in one —
  // needs to drive it through those, not through this fixture.
  // Counter-derived DATE: every test in this block shares one teacher and one
  // start time, and none of them reads or asserts the created row's literal
  // startTime (the one test that changes it does so via an updateClass() call,
  // asserted against its new value, not this one) — so a distinct date per
  // call is what keeps every create legal under
  // `CalendarEntry_teacher_slot_excl` without touching any assertion. See the
  // `#327` note at the call site for why a minute per call stopped being
  // enough. Deliberately stated without a call count: the previous wording
  // named one ("8 times"), and #247 adding tests here falsified it silently.
  let makeClassCounter = 0;
  /**
   * FAR-FUTURE ON PURPOSE, and it is not cosmetic.
   *
   * `autoCompleteClasses` sweeps `{ status: 'in_progress' }` GLOBALLY — no
   * teacher filter — and `class-transitions.test.ts`'s `'does not complete a
   * class rescheduled after the sweep read it'` asserts the global count is
   * 0 against a frozen clock of 2026-07-20. This block's `it.each` control
   * plants `in_progress` fixtures, so on the previous date of 2026-06-01 any
   * of them surviving an interrupted run (the `afterAll` cleans up, a killed
   * process does not) would fail a test in another file, in a way that
   * self-heals on the next run because the sweep consumes the leftover. That
   * is the shape of a flake that gets three sessions of investigation.
   *
   * A 2099 date is outside every sweep window, so a leftover is inert.
   */
  const FIXTURE_DATE = '2099-06-01';
  /**
   * #249 needs fixtures on both sides of "now". `FIXTURE_DATE` (2099) is the
   * default and stays the default; `PAST_FIXTURE_DATE` is unambiguously behind
   * every clock this suite will ever run under, so no test here needs an
   * injected `now`.
   */
  const PAST_FIXTURE_DATE = '2020-01-01';
  /**
   * `state` is `ClassStatus` PLUS `'cancelled'` since #327: cancellation left
   * the enum, so the fixture takes the freeze the tests want to describe and
   * decides which of the two rows carries it — a cancelled class is `open`
   * with a `cancelledAt` on its entry, which is exactly what a real cancel
   * produces.
   */
  const makeClass = (
    settingsLocked: boolean,
    state: ClassStatus | 'cancelled' = 'draft',
    date: string = FIXTURE_DATE,
  ) => {
    makeClassCounter += 1;
    return createClassFixture(prisma, {
        teacherId,
        teacherRoomId,
        classType: 'Hatha',
        // A DAY per call, not a minute (#327): the slot constraint is a range
        // overlap now, so two 60-minute fixtures a minute apart collide. The
        // date assertions below therefore compare against the fixture's OWN
        // date rather than against the base literal.
        date: slotDate(date, makeClassCounter),
        startTime: hhmmToTime(slotTime(0)),
        durationMinutes: 60,
        roomCost: 35,
        minRate: 15,
        targetRate: 25,
        minStudents: 4,
        maxStudents: 12,
        status: state === 'cancelled' ? 'open' : state,
        cancelledAt: state === 'cancelled' ? new Date() : null,
        settingsLocked,
      });
  };

  beforeAll(async () => {
    const teacher = await prisma.teacher.create({
      data: {
        firstName: 'Update',
        lastName: 'Teacher',
        email: `update-teacher-${uniqueSuffix}@test.local`,
        account: { create: { email: `update-teacher-${uniqueSuffix}@test.local` } },
        bio: 'Test teacher for updateClass tests',
        pageSlug: `update-teacher-${uniqueSuffix}`,
      },
    });
    teacherId = teacher.id;

    const room = await prisma.room.create({
      data: {
        venueName: 'Update Studio',
        address: `${uniqueSuffix} Update St`,
        city: 'Amsterdam',
        postcode: '1234AB',
        floor: '1',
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
    // Guarded: an undefined filter turns deleteMany into an unfiltered
    // delete-all across the table.
    if (teacherId) {
      await prisma.calendarEntry.deleteMany({ where: { teacherId } });
      await prisma.teacherRoom.deleteMany({ where: { teacherId } });
    }
    if (roomId) await prisma.room.delete({ where: { id: roomId } });
    if (teacherId) await prisma.teacher.delete({ where: { id: teacherId } });
    await prisma.$disconnect();
  });

  it('returns not_found for an unknown class', async () => {
    const result = await updateClass(prisma, 'non-existent-id', { classType: 'Vinyasa' });
    expect(result).toEqual({ ok: false, reason: 'not_found' });
  });

  it('applies a non-economic edit to an unlocked class', async () => {
    const cls = await makeClass(false);

    const result = await updateClass(prisma, cls.id, { description: 'Updated' });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.cls.description).toBe('Updated');

    const stored = await prisma.class.findUniqueOrThrow({ where: { id: cls.id }, include: { calendarEntry: true } });
    expect(stored.description).toBe('Updated');
  });

  it('applies an economic edit to an unlocked class', async () => {
    const cls = await makeClass(false);

    const result = await updateClass(prisma, cls.id, {
      roomCost: 42,
      minRate: 5,
      targetRate: 60,
      minStudents: 2,
      maxStudents: 20,
    });
    expect(result.ok).toBe(true);

    // Every economic field, not a sample: these are the pricing engine's
    // inputs, and stripping any one of them from the write used to leave this
    // suite green.
    const stored = await prisma.class.findUniqueOrThrow({ where: { id: cls.id }, include: { calendarEntry: true } });
    expect(Number(stored.roomCost)).toBe(42);
    expect(Number(stored.minRate)).toBe(5);
    expect(Number(stored.targetRate)).toBe(60);
    expect(stored.minStudents).toBe(2);
    expect(stored.maxStudents).toBe(20);
  });

  it('applies the non-economic fields, including clearing description to null', async () => {
    const cls = await makeClass(false);
    await prisma.class.update({ where: { id: cls.id }, data: { description: 'Set first' } });

    // 2099, AND IT HAS TO STAY OUT THERE. This is the only test in the file
    // that sends `date` and `startTime` together and expects the write to
    // land, which since #249 makes it the one DB-level test that reddens if
    // the `startsInPast` conjunct is dropped and `movesStart` left to decide
    // alone. That is also what makes its fixture date load-bearing rather
    // than arbitrary: the guard reads `new Date()`, so a merely-plausible
    // future date is a failure with a due date. It was 2027-03-09 and would
    // have gone red that afternoon.
    const result = await updateClass(prisma, cls.id, {
      classType: 'Vinyasa',
      startTime: hhmmToTime('18:30'),
      durationMinutes: 75,
      description: null,
      date: new Date('2099-03-09'),
    });
    expect(result.ok).toBe(true);

    const stored = await prisma.class.findUniqueOrThrow({ where: { id: cls.id }, include: { calendarEntry: true } });
    expect(stored.calendarEntry.classType).toBe('Vinyasa');
    expect(timeToHHmm(stored.calendarEntry.startTime)).toBe('18:30');
    expect(stored.calendarEntry.durationMinutes).toBe(75);
    expect(stored.description).toBeNull();
    // Compared as a date string, not with toEqual, so timezone handling on
    // this @db.Date column can't produce a false pass or fail around midnight.
    expect(stored.calendarEntry.date.toISOString().slice(0, 10)).toBe('2099-03-09');
  });

  it('rejects an economic edit to a locked class, naming the fields sent', async () => {
    const cls = await makeClass(true);

    // Sent in the reverse of ECONOMIC_FIELDS' own declaration order, so the
    // returned tuple's ordering is shown to come from the constant rather
    // than from the caller.
    const result = await updateClass(prisma, cls.id, { minRate: 1, roomCost: 999 });
    expect(result).toEqual({ ok: false, reason: 'locked', fields: ['roomCost', 'minRate'] });

    const stored = await prisma.class.findUniqueOrThrow({ where: { id: cls.id }, include: { calendarEntry: true } });
    expect(Number(stored.roomCost)).toBe(35);
    expect(Number(stored.minRate)).toBe(15);
  });

  it('allows a non-economic edit to a locked class — the lock is scoped to economics', async () => {
    const cls = await makeClass(true);

    const result = await updateClass(prisma, cls.id, { description: 'Still editable' });
    expect(result.ok).toBe(true);

    const stored = await prisma.class.findUniqueOrThrow({ where: { id: cls.id }, include: { calendarEntry: true } });
    expect(stored.description).toBe('Still editable');
    expect(Number(stored.roomCost)).toBe(35);
  });

  it('rejects a mixed economic + non-economic body atomically', async () => {
    const cls = await makeClass(true);

    const result = await updateClass(prisma, cls.id, { description: 'x', roomCost: 999 });
    expect(result).toEqual({ ok: false, reason: 'locked', fields: ['roomCost'] });

    const stored = await prisma.class.findUniqueOrThrow({ where: { id: cls.id }, include: { calendarEntry: true } });
    expect(stored.description).toBeNull();
    expect(Number(stored.roomCost)).toBe(35);
  });

  describe('a booked class cannot be moved (#836)', () => {
    it.each([
      ['date', { date: new Date('2099-03-09') }, ['date']],
      ['startTime', { startTime: hhmmToTime('18:30') }, ['startTime']],
      ['both', { date: new Date('2099-03-09'), startTime: hhmmToTime('18:30') }, ['date', 'startTime']],
    ] as const)('refuses a %s edit on a locked class as locked, and writes nothing', async (_label, edit, fields) => {
      const cls = await makeClass(true, 'open');

      const result = await updateClass(prisma, cls.id, edit);
      expect(result).toEqual({ ok: false, reason: 'locked', fields });

      const stored = await prisma.class.findUniqueOrThrow({ where: { id: cls.id }, include: { calendarEntry: true } });
      expect(stored.calendarEntry.date.toISOString()).toBe(cls.calendarEntry.date.toISOString());
      expect(timeToHHmm(stored.calendarEntry.startTime)).toBe(timeToHHmm(cls.calendarEntry.startTime));
    });

    it('ignores a resend of the stored date and start time beside an edit it allows, and writes no schedule', async () => {
      const cls = await makeClass(true, 'open');

      const result = await updateClass(prisma, cls.id, {
        date: new Date(cls.calendarEntry.date),
        startTime: new Date(cls.calendarEntry.startTime),
        description: 'Same slot, new words',
      });
      expect(result.ok).toBe(true);

      const stored = await prisma.class.findUniqueOrThrow({ where: { id: cls.id }, include: { calendarEntry: true } });
      expect(stored.description).toBe('Same slot, new words');
      expect(stored.calendarEntry.date.toISOString()).toBe(cls.calendarEntry.date.toISOString());
      expect(timeToHHmm(stored.calendarEntry.startTime)).toBe(timeToHHmm(cls.calendarEntry.startTime));
    });

    it('names only the economic field when the date and start time are resent unchanged', async () => {
      const cls = await makeClass(true, 'open');

      const result = await updateClass(prisma, cls.id, {
        date: new Date(cls.calendarEntry.date),
        startTime: new Date(cls.calendarEntry.startTime),
        targetRate: 999,
      });
      expect(result).toEqual({ ok: false, reason: 'locked', fields: ['targetRate'] });
    });

    it('still names a changed date when the start time is resent unchanged', async () => {
      const cls = await makeClass(true, 'open');

      const result = await updateClass(prisma, cls.id, {
        date: new Date('2099-03-09'),
        startTime: new Date(cls.calendarEntry.startTime),
      });
      expect(result).toEqual({ ok: false, reason: 'locked', fields: ['date'] });
    });

    it('lists the economic fields before the schedule ones in one refusal', async () => {
      const cls = await makeClass(true, 'open');

      const result = await updateClass(prisma, cls.id, { date: new Date('2099-03-09'), roomCost: 999 });
      expect(result).toEqual({ ok: false, reason: 'locked', fields: ['roomCost', 'date'] });
    });

    it('still lets a locked class change its duration, type and description', async () => {
      const cls = await makeClass(true, 'open');

      const result = await updateClass(prisma, cls.id, {
        durationMinutes: 75,
        classType: 'Yin',
        description: 'Longer today',
      });
      expect(result.ok).toBe(true);

      const stored = await prisma.class.findUniqueOrThrow({ where: { id: cls.id }, include: { calendarEntry: true } });
      expect(stored.calendarEntry.durationMinutes).toBe(75);
      expect(stored.calendarEntry.classType).toBe('Yin');
      expect(stored.description).toBe('Longer today');
    });
  });

  it('returns no_fields for an empty body', async () => {
    const cls = await makeClass(false);

    const result = await updateClass(prisma, cls.id, {});
    expect(result).toEqual({ ok: false, reason: 'no_fields' });
  });

  it('answers an all-undefined payload as no_fields before any write', async () => {
    const cls = await makeClass(false);

    // Prisma sends no UPDATE for a data object whose every value is
    // undefined: it counts the rows the filter matches instead. A payload of
    // nothing must therefore be answered before any write is attempted, as
    // `no_fields`, rather than read off a count.
    const result = await updateClass(prisma, cls.id, { description: undefined });
    expect(result).toEqual({ ok: false, reason: 'no_fields' });
  });

  it('refuses a date edit on a completed class, and writes nothing (#247)', async () => {
    const cls = await makeClass(false, 'completed');

    const result = await updateClass(prisma, cls.id, { date: new Date('2020-01-01') });
    expect(result).toEqual({ ok: false, reason: 'terminal', state: 'completed' });

    // "Refused" has to mean "did not write". #247 is a data-loss issue: the
    // wrong date is what makes waitlist-retention's sweep delete this class's
    // unfulfilled queue, so a refusal that still moved the column would close
    // nothing.
    const after = await prisma.class.findUniqueOrThrow({ where: { id: cls.id }, include: { calendarEntry: true } });
    expect(after.calendarEntry.date.toISOString()).toBe(cls.calendarEntry.date.toISOString());
  });

  it('refuses a date edit on a cancelled class too', async () => {
    const cls = await makeClass(false, 'cancelled');

    const result = await updateClass(prisma, cls.id, { date: new Date('2020-01-01') });
    expect(result).toEqual({ ok: false, reason: 'terminal', state: 'cancelled' });

    // Same "did not write" check as the completed case above, and not
    // optional here either: `reapClosedWaitlistEntries` reaps a `cancelled`
    // class's queue too, not only a `completed` one, so a refuse-but-write bug
    // on this path is the identical data-loss shape as T1's.
    const after = await prisma.class.findUniqueOrThrow({ where: { id: cls.id }, include: { calendarEntry: true } });
    expect(after.calendarEntry.date.toISOString()).toBe(cls.calendarEntry.date.toISOString());
  });

  it('freezes the whole class, not a field list — a description edit is refused', async () => {
    const cls = await makeClass(false, 'completed');

    const result = await updateClass(prisma, cls.id, { description: 'Annotated afterwards' });
    expect(result).toEqual({ ok: false, reason: 'terminal', state: 'completed' });

    const after = await prisma.class.findUniqueOrThrow({ where: { id: cls.id }, include: { calendarEntry: true } });
    expect(after.description).toBeNull();
  });

  it('refuses an economic edit on a completed class nobody booked', async () => {
    // settingsLocked is written by the FIRST REGISTRATION, so a class that
    // reached `completed` with no bookings still carries `false` and would
    // otherwise accept this edit — on a row whose totals completeClass has
    // already written. The economic lock and the terminal freeze gate on
    // different events; this is the gap between them.
    const cls = await makeClass(false, 'completed');

    const result = await updateClass(prisma, cls.id, { roomCost: 999 });
    expect(result).toEqual({ ok: false, reason: 'terminal', state: 'completed' });

    // Cheap and consistent with T1/T2: assert the economic column did not move.
    const after = await prisma.class.findUniqueOrThrow({ where: { id: cls.id }, include: { calendarEntry: true } });
    expect(Number(after.roomCost)).toBe(35);
  });

  it('reports terminal, not locked, when the class is both', async () => {
    // Pins the ORDER of the two early checks. Neither freeze lifts, so "which
    // one lifts" cannot be the tiebreak — `updateClass`'s docblock owns that
    // argument and an earlier copy of it here got it wrong, which is why this
    // one cites rather than restates. SCOPE is the tiebreak, and the
    // consequence is what belongs in a test comment: `locked` reports the
    // refusal as being about economic fields when every field is refused, so a
    // teacher told "locked: roomCost" reasonably retries with a `description`
    // edit, which also fails. `terminal` is the answer that does not invite a
    // wrong retry.
    const cls = await makeClass(true, 'completed');

    const result = await updateClass(prisma, cls.id, { roomCost: 999 });
    expect(result).toEqual({ ok: false, reason: 'terminal', state: 'completed' });

    // Cheap and consistent with T1/T2/T4: assert the economic column did not
    // move — under either refusal reason this class would refuse the write,
    // but only `terminal` is the true one here.
    const after = await prisma.class.findUniqueOrThrow({ where: { id: cls.id }, include: { calendarEntry: true } });
    expect(Number(after.roomCost)).toBe(35);
  });

  it('refuses a date edit that moves a live class into the past (#249)', async () => {
    const cls = await makeClass(false, 'open');

    const result = await updateClass(prisma, cls.id, { date: new Date('2020-01-01') });
    expect(result).toEqual({ ok: false, reason: 'past_start' });

    // "Refused" has to mean "did not write" — the same assertion #247's tests
    // make, for the same reason. A refusal that still moved the column is what
    // leaves `waitlist-retention`'s sweep a class dated 2020 to reap, and the
    // sweep is a `deleteMany`.
    const after = await prisma.class.findUniqueOrThrow({ where: { id: cls.id }, include: { calendarEntry: true } });
    expect(after.calendarEntry.date.toISOString()).toBe(cls.calendarEntry.date.toISOString());
  });

  it('answers past_start, not locked, when the class is both (#249)', async () => {
    // THE PRECEDENCE, which the guard's placement asserts and nothing checked.
    // `past_start` is checked BEFORE the economic lock, and the ordering is a
    // decision rather than an accident: a past-start refusal is about the whole
    // request, where `locked` is about a subset of its fields. Reporting
    // "roomCost is locked" to someone whose real problem is that the class
    // started yesterday sends them to change the wrong thing.
    //
    // The mirror of `'reports terminal, not locked, when the class is both'`
    // one door up, and it fails if the two checks are ever swapped — which
    // costs nothing to do and passes `tsc`.
    const cls = await makeClass(true, 'open');

    const result = await updateClass(prisma, cls.id, {
      date: new Date(PAST_FIXTURE_DATE),
      roomCost: 999,
    });
    expect(result).toEqual({ ok: false, reason: 'past_start' });

    // Under either refusal this class refuses the write, so the returned reason
    // is the only thing that distinguishes them — assert the column too, since
    // "refused" has meant "did not write" everywhere else on this branch.
    const after = await prisma.class.findUniqueOrThrow({ where: { id: cls.id }, include: { calendarEntry: true } });
    expect(Number(after.roomCost)).toBe(35);
    expect(after.calendarEntry.date.toISOString()).toBe(cls.calendarEntry.date.toISOString());
  });

  describe('the auto-cancel decision (#836)', () => {
    const MINUTE = 60_000;

    // The slots below are `wallSlotAt` of now plus an offset, and `wallSlotAt`
    // refuses an instant in a repeated wall-clock hour, so a real clock would
    // fail in the repeated hour of an autumn clock change.
    beforeEach(pinDateClear);

    it('stamps the decision when a reschedule puts the start inside the check window', async () => {
      const cls = await makeClass(false, 'open');
      const { date, startTime } = wallSlotAt(new Date(Date.now() + 90 * MINUTE), 'Europe/Amsterdam');

      const result = await updateClass(prisma, cls.id, { date, startTime });
      expect(result.ok).toBe(true);
      const after = await prisma.class.findUniqueOrThrow({ where: { id: cls.id } });
      expect(after.autoCancelDecidedAt).not.toBeNull();
    });

    it('clears the decision when an unbooked decided class is moved to a check time still ahead', async () => {
      const cls = await makeClass(false, 'open');
      await prisma.class.update({ where: { id: cls.id }, data: { autoCancelDecidedAt: new Date('2026-01-02T03:04:05.000Z') } });
      const { date, startTime } = wallSlotAt(new Date(Date.now() + 7 * 24 * 60 * MINUTE), 'Europe/Amsterdam');

      const result = await updateClass(prisma, cls.id, { date, startTime });
      expect(result.ok).toBe(true);
      const after = await prisma.class.findUniqueOrThrow({ where: { id: cls.id } });
      expect(after.autoCancelDecidedAt).toBeNull();
    });

    it('redecideAfterMove leaves a booked class\'s decision alone, even from a caller that holds no lock', async () => {
      const cls = await makeClass(true, 'open');
      const decidedAt = new Date('2026-01-02T03:04:05.000Z');
      await prisma.class.update({ where: { id: cls.id }, data: { autoCancelDecidedAt: decidedAt } });

      // The check time of this 2099 class is far ahead, so an unbooked class
      // would have its marker cleared here.
      await prisma.$transaction((tx) => redecideAfterMove(tx, cls.id, new Date()));

      const after = await prisma.class.findUniqueOrThrow({ where: { id: cls.id } });
      expect(after.autoCancelDecidedAt?.toISOString()).toBe(decidedAt.toISOString());
    });

    it('clears the decision on a start-time-only move too', async () => {
      const cls = await makeClass(false, 'open');
      await prisma.class.update({ where: { id: cls.id }, data: { autoCancelDecidedAt: new Date('2026-01-02T03:04:05.000Z') } });

      const result = await updateClass(prisma, cls.id, { startTime: hhmmToTime('18:30') });
      expect(result.ok).toBe(true);
      const after = await prisma.class.findUniqueOrThrow({ where: { id: cls.id } });
      expect(after.autoCancelDecidedAt).toBeNull();
    });

    it('keeps a decided class decided when it is moved within its check window', async () => {
      const cls = await makeClass(false, 'open');
      await prisma.class.update({ where: { id: cls.id }, data: { autoCancelDecidedAt: new Date('2026-01-02T03:04:05.000Z') } });
      // Short and early, so it shares the window with the 90-minute slot the
      // stamp test above takes without overlapping it.
      const { date, startTime } = wallSlotAt(new Date(Date.now() + 20 * MINUTE), 'Europe/Amsterdam');

      expect((await updateClass(prisma, cls.id, { date, startTime, durationMinutes: 15 })).ok).toBe(true);
      const after = await prisma.class.findUniqueOrThrow({ where: { id: cls.id } });
      expect(after.autoCancelDecidedAt).not.toBeNull();
    });

    it.each([
      ['duration', { durationMinutes: 75 }],
      ['class type', { classType: 'Yin' }],
    ] as const)('leaves the decision as it was on a %s-only edit', async (_label, edit) => {
      const cls = await makeClass(false, 'open');
      const decidedAt = new Date('2026-01-02T03:04:05.000Z');
      await prisma.class.update({ where: { id: cls.id }, data: { autoCancelDecidedAt: decidedAt } });

      expect((await updateClass(prisma, cls.id, edit)).ok).toBe(true);
      const after = await prisma.class.findUniqueOrThrow({ where: { id: cls.id } });
      expect(after.autoCancelDecidedAt?.toISOString()).toBe(decidedAt.toISOString());
    });

    it('leaves a draft undecided when it is moved inside its check window', async () => {
      const cls = await makeClass(false, 'draft');
      const { date, startTime } = wallSlotAt(new Date(Date.now() + 50 * MINUTE), 'Europe/Amsterdam');

      expect((await updateClass(prisma, cls.id, { date, startTime, durationMinutes: 15 })).ok).toBe(true);
      const after = await prisma.class.findUniqueOrThrow({ where: { id: cls.id } });
      expect(after.autoCancelDecidedAt).toBeNull();
    });

    it('does not stamp an undecided class moved to a start days ahead', async () => {
      const cls = await makeClass(false, 'open');
      const { date, startTime } = wallSlotAt(new Date(Date.now() + 3 * 24 * 60 * MINUTE), 'Europe/Amsterdam');

      expect((await updateClass(prisma, cls.id, { date, startTime })).ok).toBe(true);
      const after = await prisma.class.findUniqueOrThrow({ where: { id: cls.id } });
      expect(after.autoCancelDecidedAt).toBeNull();
    });
  });

  it("reads the start in the teacher's zone, not UTC, when rescheduling (#249)", async () => {
    // `transitionClass`'s twin, on the other door. The edit moves this class to
    // a slot that passed half an hour ago in Amsterdam and is still ahead of
    // now if the same wall clock is misread as UTC — so `'UTC'` hardcoded here
    // would accept the write instead of refusing it.
    pinDateClear();
    const cls = await makeClass(false, 'open');
    const { date, startTime, utcMisreading } = localWallClockMinutesAgo(30, 'Europe/Amsterdam');

    expect(utcMisreading.getTime()).toBeGreaterThan(Date.now());

    const result = await updateClass(prisma, cls.id, { date, startTime: hhmmToTime(startTime) });
    expect(result).toEqual({ ok: false, reason: 'past_start' });

    // Refused means not written, as everywhere else on this branch.
    const after = await prisma.class.findUniqueOrThrow({ where: { id: cls.id }, include: { calendarEntry: true } });
    expect(after.calendarEntry.date.toISOString()).toBe(cls.calendarEntry.date.toISOString());
  });

  it('leaves a non-scheduling edit alone on a class that has already started (#249)', async () => {
    // The conjunct test. An `open` class whose start has passed is a state the
    // system legitimately produces — the generator makes one every time it runs
    // after a template's own weekday start time, and every class is in it for
    // up to the 60 seconds before the transition sweep. Editing its description
    // must stay legal; only a write that MOVES the start is refused.
    const cls = await makeClass(false, 'open', PAST_FIXTURE_DATE);

    const result = await updateClass(prisma, cls.id, { description: 'Updated' });
    expect(result.ok).toBe(true);
  });

  it('allows a full-form save that leaves a past start exactly where it was (#249)', async () => {
    // The `movesStart` conjunct, and the reason it exists. This models what
    // `ClassEditForm` actually PUTs — every field, including `date` and
    // `startTime` unchanged — on a past-dated draft, which is a permanent
    // legitimate state: create is unguarded (spec §6) and no sweep selects
    // drafts. Guarding on the fields SENT alone refused this, because the form
    // always sends them, so a teacher could not edit the description of a stale
    // draft without also re-dating it. The rule is "may not NEWLY place the
    // start in the past"; this write places nothing.
    const cls = await makeClass(false, 'draft', PAST_FIXTURE_DATE);

    const result = await updateClass(prisma, cls.id, {
      description: 'Updated',
      date: cls.calendarEntry.date,
      startTime: cls.calendarEntry.startTime,
      classType: cls.calendarEntry.classType,
      durationMinutes: cls.calendarEntry.durationMinutes,
    });
    expect(result.ok).toBe(true);

    const after = await prisma.class.findUniqueOrThrow({ where: { id: cls.id }, include: { calendarEntry: true } });
    expect(after.description).toBe('Updated');
    expect(after.calendarEntry.date.toISOString()).toBe(cls.calendarEntry.date.toISOString());
  });

  it('still refuses a full-form save that MOVES a live class into the past (#249)', async () => {
    // The other half of the same conjunct: relaxing to "moved" must not open
    // the door #249 was filed to close. Same full payload shape as above, but
    // the date genuinely moves backwards.
    const cls = await makeClass(false, 'open');

    const result = await updateClass(prisma, cls.id, {
      description: 'Updated',
      date: new Date(PAST_FIXTURE_DATE),
      startTime: cls.calendarEntry.startTime,
    });
    expect(result).toEqual({ ok: false, reason: 'past_start' });

    const after = await prisma.class.findUniqueOrThrow({ where: { id: cls.id }, include: { calendarEntry: true } });
    expect(after.calendarEntry.date.toISOString()).toBe(cls.calendarEntry.date.toISOString());
    expect(after.description).toBeNull();
  });

  it('checks a startTime-only edit against the stored date (#249)', async () => {
    // The other conjunct. The obvious wrong guard fires only when `date` is
    // sent; this class's date is already past, so moving only its startTime
    // still lands in the past and must still be refused.
    //
    // 23:59 RATHER THAN A ROUND NUMBER, and it is not arbitrary — do not tidy
    // it. This test's job (spec §8, T3) is to prove the merge falls back to
    // `cls.date`, and its mutation is a fallback that ignores the stored date
    // and uses today instead. With a mid-morning time that mutation SURVIVES
    // whenever the suite runs later in the day than the time chosen: today at
    // 10:00 is itself past, so the broken guard still answers `past_start` and
    // the test stays green against it. Measured, not predicted — it survived a
    // run at 11:35. Against 23:59 the mutated guard sees a start still ahead,
    // returns ok, and the test goes red as it should.
    const cls = await makeClass(false, 'open', PAST_FIXTURE_DATE);

    const result = await updateClass(prisma, cls.id, { startTime: hhmmToTime('23:59') });
    expect(result).toEqual({ ok: false, reason: 'past_start' });

    const after = await prisma.class.findUniqueOrThrow({ where: { id: cls.id }, include: { calendarEntry: true } });
    expect(timeToHHmm(after.calendarEntry.startTime)).not.toBe('23:59');
  });

  /**
   * Derived, not listed. `class-terminal-date.test.ts` builds the same control
   * set as the enum minus the terminal constant and says in its own docblock
   * that this literal is the inferior version it is mirroring — so the two
   * shapes shipped side by side. A literal generates the same three cases
   * today and silently generates the wrong ones tomorrow: add a status to the
   * enum and it is never exercised; move one INTO the terminal set and the
   * literal keeps asserting that a now-frozen class still updates.
   */
  const NON_TERMINAL_STATUSES = Object.values(ClassStatus).filter(
    (s) => !TERMINAL_CLASS_STATUSES.includes(s),
  );

  it.each(NON_TERMINAL_STATUSES)(
    'still updates a %s class — the freeze starts at terminality, not at "not editable in the UI"',
    async (status) => {
      // `in_progress` is here deliberately. The teacher edit page redirects
      // away from it, but the API allows it and should: the retention sweep
      // reads only terminal classes, and completeClass's clock check
      // (`sweepAt`/`teacherAt`) already handles a class rescheduled out from
      // under a completion. Without this case a mutation that froze
      // `in_progress` too would pass every other test in this file.
      const cls = await makeClass(false, status);

      const result = await updateClass(prisma, cls.id, { description: `Edited while ${status}` });
      expect(result.ok).toBe(true);

      const after = await prisma.class.findUniqueOrThrow({ where: { id: cls.id }, include: { calendarEntry: true } });
      expect(after.description).toBe(`Edited while ${status}`);
    },
  );

  /**
   * THE COMPARE-AND-SWAP, AGAINST A REAL DATABASE. Every other test of the
   * `notIn` conjunct is a stub that asserts the SHAPE OF THE OBJECT HANDED TO
   * PRISMA — replace `status: { notIn: [...] }` with `{}` and only those stub
   * tests redden, because nothing else demonstrates that Postgres actually
   * refuses the write.
   *
   * That gap matters more than it looks. The DB trigger backstops `date` and
   * ONLY `date`. For any other column — `description` here — the conjunct is
   * the sole thing standing between a completion that commits mid-request and
   * a write onto a frozen class, and this suite's own standard is that a
   * refusal has to mean the row was not written, not merely that an error was
   * returned. Until this test, that standard was unmet for exactly the path
   * the conjunct exists to cover.
   *
   * The race is staged, not waited for: a query extension flips the class to
   * `completed` after `updateClass`'s OPENING read has already returned
   * `open`, so the early return sees a live class and steps aside. Same shape
   * as `class-transitions.test.ts`'s `'does not complete a class rescheduled
   * after the sweep read it'`. `reads` is asserted because a hook that fired
   * on the wrong call would stage a different race than the one described and
   * still produce a green `terminal`.
   */
  it('refuses the write at the database when the class completes mid-request', async () => {
    const cls = await makeClass(false, 'open');

    let reads = 0;
    const racing = prisma.$extends({
      query: {
        class: {
          async findUnique({ args, query }) {
            const row = await query(args);
            reads += 1;
            if (reads === 1) {
              await prisma.class.update({ where: { id: cls.id }, data: { status: 'completed' } });
            }
            return row;
          },
        },
      },
    }) as unknown as PrismaClient;

    const result = await updateClass(racing, cls.id, { description: 'Edited mid-completion' });

    expect(result).toEqual({ ok: false, reason: 'terminal', state: 'completed' });
    // The opening read, then the re-read in the `count === 0` branch. Three
    // would mean the write was retried; one would mean the early return
    // answered and the CAS never ran.
    expect(reads).toBe(2);

    // The assertion the stubs cannot make: the row is untouched. `description`
    // is not economic and not `date`, so no trigger and no `settingsLocked`
    // check was ever involved — this is the conjunct alone.
    const after = await prisma.class.findUniqueOrThrow({ where: { id: cls.id }, include: { calendarEntry: true } });
    expect(after.description).toBeNull();
    expect(after.status).toBe('completed');
  });

  it('answers terminal, not no_fields, for a body that asks for nothing', async () => {
    // Pins the OTHER ordering the early return participates in. #247 put the
    // terminal check above the `hasEdit` check, so an empty or all-undefined
    // `PUT` to a terminal class answers 409 `terminal` where it used to answer
    // 400 `no_fields`. Nothing was wrong with either answer and nothing broke;
    // what was missing is a record that the order is CHOSEN. The sibling
    // ordering — `terminal` before `locked` — has such a record in
    // `'reports terminal, not locked, when the class is both'`, and this one
    // did not, so moving the early return below `hasEdit` (a plausible
    // tidy-up, since the cheapest check conventionally goes first) would have
    // silently changed a status code with no test to notice.
    //
    // The choice: `terminal` describes the CLASS, `no_fields` describes the
    // payload, and only one of them survives the obvious retry. A teacher told
    // "no fields" adds fields and fails again; a teacher told "that class can
    // no longer be changed" stops. Same reasoning as the `locked` case, which
    // is why the two orderings agree.
    const cls = await makeClass(false, 'completed');

    expect(await updateClass(prisma, cls.id, {})).toEqual({
      ok: false,
      reason: 'terminal',
      state: 'completed',
    });

    // Both no-op shapes, because they are not the same code path until they
    // reach `hasEdit`: `'treats an all-undefined payload as no edit, not as a
    // vanished row'` above exists precisely because `{ description: undefined }`
    // once reached the write and came back with a zero count. Pinning only `{}`
    // would leave the shape that actually caused a bug unpinned.
    expect(await updateClass(prisma, cls.id, { description: undefined })).toEqual({
      ok: false,
      reason: 'terminal',
      state: 'completed',
    });
  });

  describe('merged-row economics (#221)', () => {
    const economics = (id: string) =>
      prisma.class.findUniqueOrThrow({
        where: { id },
        select: { roomCost: true, minRate: true, targetRate: true, minStudents: true, maxStudents: true },
      });

    it.each([
      ['maxStudents below the stored minStudents', { maxStudents: 2 }, 'students_order'],
      ['minStudents above the stored maxStudents', { minStudents: 13 }, 'students_order'],
      ['minRate above the stored targetRate', { minRate: 30 }, 'rate_order'],
      ['targetRate below the stored minRate', { targetRate: 5 }, 'rate_order'],
      ['minRate subsidising past the stored roomCost', { minRate: -500 }, 'room_subsidy'],
    ] as const)('refuses %s and leaves the row unchanged', async (_label, edit, rule) => {
      const cls = await makeClass(false);
      const before = await economics(cls.id);

      const result = await updateClass(prisma, cls.id, edit);

      expect(result.ok).toBe(false);
      if (result.ok || result.reason !== 'invalid_economics') throw new Error(`expected invalid_economics, got ${JSON.stringify(result)}`);
      expect(result.violations.map((v) => v.rule)).toEqual([rule]);
      expect(await economics(cls.id)).toEqual(before);
    });

    it('refuses a roomCost edit that leaves a stored negative minRate subsidising past it', async () => {
      const cls = await makeClass(false);
      await prisma.class.update({ where: { id: cls.id }, data: { minRate: -20 } });

      const result = await updateClass(prisma, cls.id, { roomCost: 10 });

      expect(result).toMatchObject({ ok: false, reason: 'invalid_economics' });
      expect(Number((await economics(cls.id)).roomCost)).toBe(35);
    });

    it('rolls back a non-economic field sent alongside the invalid economics', async () => {
      const cls = await makeClass(false);
      const result = await updateClass(prisma, cls.id, { description: 'should not land', maxStudents: 2 });
      expect(result).toMatchObject({ ok: false, reason: 'invalid_economics' });
      const stored = await prisma.class.findUniqueOrThrow({ where: { id: cls.id } });
      expect(stored.description).not.toBe('should not land');
    });

    it('applies a partial economic edit that stays valid against the stored row', async () => {
      const cls = await makeClass(false);
      const result = await updateClass(prisma, cls.id, { maxStudents: 4 });
      expect(result.ok).toBe(true);
      expect((await economics(cls.id)).maxStudents).toBe(4);
    });

    it('applies an edit to both rates that stays valid against the stored row', async () => {
      const cls = await makeClass(false);
      const result = await updateClass(prisma, cls.id, { minRate: 30, targetRate: 40 });
      expect(result.ok).toBe(true);
      const stored = await economics(cls.id);
      expect([Number(stored.minRate), Number(stored.targetRate)]).toEqual([30, 40]);
    });

    it('answers locked, not invalid_economics, for a settings-locked class', async () => {
      const cls = await makeClass(true);
      const result = await updateClass(prisma, cls.id, { maxStudents: 2 });
      expect(result).toMatchObject({ ok: false, reason: 'locked' });
    });

    /**
     * The in-transaction ordering: a class that locks or freezes BETWEEN
     * `updateClass`'s opening read and the row lock it takes inside the
     * transaction. The opening read still sees the class unlocked and live, so
     * neither pre-transaction check fires — these cases land on the economics
     * pre-check's read through the CAS filter, which comes back empty and
     * leaves the refusal to the CAS itself.
     *
     * `maxStudents: 2` is sent because it also breaks `students_order` against
     * the fixture's stored `minStudents: 4` — the edit has to be invalid on
     * its own terms, or a pre-check that ignored the CAS filter would answer
     * the same as one that honoured it.
     */
    const raceAfterOpeningRead = (flip: () => Promise<unknown>) => {
      let flipped = false;
      return prisma.$extends({
        query: {
          class: {
            async findUnique({ args, query }) {
              const row = await query(args);
              if (!flipped) {
                flipped = true;
                await flip();
              }
              return row;
            },
          },
        },
      }) as unknown as PrismaClient;
    };

    it('answers locked, not invalid_economics, for a class that locks between the read and the row lock', async () => {
      const cls = await makeClass(false);
      const racing = raceAfterOpeningRead(() =>
        prisma.class.update({ where: { id: cls.id }, data: { settingsLocked: true } }));

      const result = await updateClass(racing, cls.id, { maxStudents: 2 });
      expect(result).toMatchObject({ ok: false, reason: 'locked' });
    });

    it('answers terminal, not invalid_economics, for a class that completes between the read and the row lock', async () => {
      const cls = await makeClass(false, 'open');
      const racing = raceAfterOpeningRead(() =>
        prisma.class.update({ where: { id: cls.id }, data: { status: 'completed' } }));

      const result = await updateClass(racing, cls.id, { maxStudents: 2 });
      expect(result).toEqual({ ok: false, reason: 'terminal', state: 'completed' });
      expect((await economics(cls.id)).maxStudents).toBe(12);
    });

    it('answers terminal, not invalid_economics, for a class cancelled between the read and the row lock', async () => {
      const cls = await makeClass(false, 'open');
      const racing = raceAfterOpeningRead(() =>
        prisma.calendarEntry.update({ where: { id: cls.calendarEntryId }, data: { cancelledAt: new Date() } }));

      const result = await updateClass(racing, cls.id, { maxStudents: 2 });
      expect(result).toEqual({ ok: false, reason: 'terminal', state: 'cancelled' });
      expect((await economics(cls.id)).maxStudents).toBe(12);
    });
  });
});

describe('updateClass — the count === 0 branches', () => {
  // Reaching `count === 0` needs the row to change between updateClass's read
  // and its write. Against a real database that is a genuine race with no
  // deterministic trigger — which is why #72's wrong status shipped unnoticed.
  //
  // The stub RECORDS what it was called with. That matters: a stub that only
  // returns `{ count: 0 }` proves the classification is right while proving
  // nothing about the query that produced it — with such a stub, deleting the
  // `settingsLocked: false` guard from the compare-and-swap left every test
  // passing.
  type UpdateManyArgs = { where: Record<string, unknown>; data: Record<string, unknown> };
  type FindFirstArgs = { where: Record<string, unknown> };

  function stubDb(opts: {
    settingsLocked: boolean;
    // What a read under the lock sees; defaults to `settingsLocked`. Set it
    // true to stage a first registration landing after the opening read.
    settingsLockedAfter?: boolean;
    rowSurvives: boolean;
    // Reported by updateClass's opening read. Defaults to a non-terminal value
    // so every pre-#247 case in this block behaves exactly as it did.
    status?: ClassStatus;
    // Reported by the re-read inside the `count === 0` branch. Defaults to
    // `status`; set it different to stage the completion race.
    statusAfter?: ClassStatus;
    // The stored `startTime` the opening read reports. Defaults to a readable
    // one; the only caller that overrides it is the field-gate case below,
    // which needs a value `classStartInstant` cannot parse — an Invalid Date.
    // Unreachable from validated input — `CalendarEntry.startTime` is
    // `@db.Time`, and no schema accepts a value `hhmmToTime` could turn into
    // one — so a stub is the only way to stand it up at all.
    startTime?: Date;
    // The entry's own cancellation, reported by both reads. Cancellation is a
    // column rather than a status since #327, so a stub that only spoke
    // `status` could no longer stage the frozen cases at all.
    cancelledAt?: Date | null;
  }) {
    const updateManyCalls: UpdateManyArgs[] = [];
    const entryUpdateManyCalls: UpdateManyArgs[] = [];
    const findFirstCalls: FindFirstArgs[] = [];
    // Resolved once rather than as a `??` chain at each use, so "statusAfter
    // defaults to status, which defaults to open" is a statement rather than
    // operator precedence, and `'open'` appears in one place.
    const statusOnRead = opts.status ?? 'open';
    const statusOnReRead = opts.statusAfter ?? statusOnRead;
    const cancelledAt = opts.cancelledAt ?? null;
    let reads = 0;
    const entry = {
      id: 'stub-entry',
      teacherId: 'stub-teacher',
      // #249's guard reads these. Future-dated and UTC so the cases in this
      // block that predate the guard behave exactly as they did.
      //
      // NOT because "no stub test sends a past date" — one does, and an
      // earlier version of this comment said otherwise. `'answers a
      // visibly-terminal row from the read'` sends 2020-01-01. What spares it
      // is the terminal check returning first, which is that test's whole
      // point; the guard's own precedence is what makes the claim true, not
      // the fixtures.
      date: new Date('2099-06-01T00:00:00.000Z'),
      startTime: opts.startTime ?? hhmmToTime('09:00'),
      cancelledAt,
      teacher: { defaultTimezone: 'UTC' },
    };
    const readClass = () => {
      reads += 1;
      if (reads === 1) {
        return {
          id: 'stub-class',
          settingsLocked: opts.settingsLocked,
          status: statusOnRead,
          calendarEntry: entry,
        };
      }
      return opts.rowSurvives
        ? { id: 'stub-class', status: statusOnReRead, calendarEntry: { cancelledAt } }
        : null;
    };
    // The economics pre-check (#221) reads through the CAS filter. Its row
    // carries the five columns it selects, valid against one another, so the
    // check passes on real comparisons and the request reaches the CAS this
    // block is about. Counted in `reads` alongside the opening read and the
    // CAS re-check.
    const readEconomics = async (args: FindFirstArgs) => {
      reads += 1;
      findFirstCalls.push(args);
      // #836's booked-since read asks for a locked row; this stub's row is
      // locked only when the fixture says so.
      if (args.where.settingsLocked === true && !(opts.settingsLockedAfter ?? opts.settingsLocked)) return null;
      return opts.rowSurvives
        ? { roomCost: 35, minRate: 15, targetRate: 25, minStudents: 4, maxStudents: 12 }
        : null;
    };
    // `updateClass` opens a transaction and takes `lockClassRow` since #327, so
    // the stub has to answer `$transaction` and the two raw lock statements as
    // well as the model calls. The lock reads return nothing and are not
    // recorded: what this block is about is the WHERE of the writes.
    const tx = {
      $executeRawUnsafe: async () => 0,
      $queryRaw: async () => [],
      class: {
        findUnique: readClass,
        findFirst: readEconomics,
        updateMany: async (args: UpdateManyArgs) => {
          updateManyCalls.push(args);
          return { count: 0 };
        },
      },
      calendarEntry: {
        updateMany: async (args: UpdateManyArgs) => {
          entryUpdateManyCalls.push(args);
          return { count: 0 };
        },
      },
    };
    const db = {
      class: { findUnique: readClass },
      $transaction: async (cb: (t: typeof tx) => unknown) => cb(tx),
    } as unknown as PrismaClient;
    // A getter, not a snapshot: it must read the live `reads` closure
    // variable at assertion time, after updateClass has run.
    return { db, updateManyCalls, entryUpdateManyCalls, findFirstCalls, get reads() { return reads; } };
  }

  it('reports locked when the row survives — the compare-and-swap lost its race', async () => {
    const stub = stubDb({ settingsLocked: false, rowSurvives: true });
    const { db, updateManyCalls, findFirstCalls } = stub;

    const result = await updateClass(db, 'stub-class', { roomCost: 42 });
    expect(result).toEqual({ ok: false, reason: 'locked', fields: ['roomCost'] });

    // Proves the CAS path actually ran rather than the early lock-check, which
    // returns an identical value and would otherwise be indistinguishable —
    // and pins the guard whose removal this suite previously did not notice.
    const casWhere = {
      id: 'stub-class',
      settingsLocked: false,
      status: { notIn: [...TERMINAL_CLASS_STATUSES] },
      calendarEntry: { cancelledAt: null },
    };
    expect(updateManyCalls).toHaveLength(1);
    expect(updateManyCalls[0]?.where).toEqual(casWhere);
    // The economics pre-check reads through the same filter, so a row the CAS
    // would refuse is never checked for economics.
    expect(findFirstCalls).toHaveLength(1);
    expect(findFirstCalls[0]?.where).toEqual(casWhere);

    // The opening read, the economics pre-check's own read (#221 — this
    // request sends `roomCost`, so `sentEconomic !== null`), and one CAS
    // re-check — a spurious fourth read would be invisible to every
    // other assertion here. Read via `stub.reads`, not a destructured copy,
    // because a getter destructured before `updateClass` runs captures its
    // value at that instant (0), not the live count.
    expect(stub.reads).toBe(3);
  });

  it('reports not_found when economic fields were sent but the row is gone', async () => {
    // The Critical finding from PR #78's review: this combination used to be
    // reported as `locked`, naming a plausible field, for a class that had
    // actually been deleted mid-request.
    const { db } = stubDb({ settingsLocked: false, rowSurvives: false });

    const result = await updateClass(db, 'stub-class', { roomCost: 42 });
    expect(result).toEqual({ ok: false, reason: 'not_found' });
  });

  it('reports not_found when no economic field was sent — the row was deleted (#72)', async () => {
    // The originally-filed bug (#72): a row that vanished mid-request must
    // answer `not_found`, not `locked` with an empty field list naming no
    // field the caller could act on.
    const stub = stubDb({ settingsLocked: false, rowSurvives: false });
    const { db, updateManyCalls } = stub;

    const result = await updateClass(db, 'stub-class', { description: 'x' });
    expect(result).toEqual({ ok: false, reason: 'not_found' });

    // No economic fields sent, so the filter must NOT constrain settingsLocked.
    expect(updateManyCalls[0]?.where).toEqual({
      id: 'stub-class',
      status: { notIn: [...TERMINAL_CLASS_STATUSES] },
      calendarEntry: { cancelledAt: null },
    });

    // Exactly the opening read plus one re-check — a spurious third
    // `findUnique` would be invisible to every other assertion here. Read via
    // `stub.reads`, not a destructured copy — see the comment in the case above.
    expect(stub.reads).toBe(2);
  });

  it('answers a visibly-locked row from the read, without attempting the write', async () => {
    const { db, updateManyCalls } = stubDb({ settingsLocked: true, rowSurvives: true });

    const result = await updateClass(db, 'stub-class', { roomCost: 42 });
    expect(result).toEqual({ ok: false, reason: 'locked', fields: ['roomCost'] });

    // The point of this case: the pre-check answered it. Deleting that check
    // leaves the result identical (the compare-and-swap re-derives it), so
    // only the absence of a write attempt distinguishes the two.
    expect(updateManyCalls).toHaveLength(0);
  });

  it('throws rather than guessing when a zero count contradicts a surviving row', async () => {
    const { db } = stubDb({ settingsLocked: false, rowSurvives: true });

    // Only the stub can produce this: a real Prisma UPDATE with a defined
    // value cannot report zero matches for a row that still exists. Pinned
    // because the alternative — inventing a plausible reason — is the exact
    // defect #72 was filed for.
    await expect(updateClass(db, 'stub-class', { description: 'x' }))
      .rejects.toThrow(UpdateClassInvariantError);
  });

  it('reports terminal when the class completed between the read and the write', async () => {
    const stub = stubDb({
      settingsLocked: false,
      rowSurvives: true,
      status: 'open',
      statusAfter: 'completed',
    });
    const { db, updateManyCalls } = stub;

    // A DESCRIPTION-only edit, so `sentEconomic` is null and the write lands
    // on `Class` — which is the row whose CAS answers `terminal`. A date-only
    // edit takes the entry's CAS instead and answers `frozen`; that is the
    // case immediately below, and the two are separate because #327 gave the
    // two rows separate refusals.
    const result = await updateClass(db, 'stub-class', { description: 'x' });
    expect(result).toEqual({ ok: false, reason: 'terminal', state: 'completed' });

    // Proves the CAS path ran rather than the early return, which is
    // otherwise indistinguishable — it returns the same shape.
    expect(updateManyCalls).toHaveLength(1);
    expect(stub.reads).toBe(2);
  });

  /**
   * #327. The ENTRY's half of the same race, and it must not collapse into
   * the class's: a `Class` miss means terminal STATUS, a `CalendarEntry` miss
   * means a frozen SCHEDULE, and they reach the teacher as different
   * sentences (`CLASS_TERMINAL` versus `CLASS_SCHEDULE_FROZEN`).
   */
  it('reports frozen when the ENTRY refuses a reschedule it lost the race for', async () => {
    const stub = stubDb({ settingsLocked: false, rowSurvives: true });
    const { db, updateManyCalls, entryUpdateManyCalls } = stub;

    // FUTURE-dated deliberately: #249's guard sits above this path and would
    // answer a past date first, which would leave this branch untested while
    // the test still looked green.
    const result = await updateClass(db, 'stub-class', { date: new Date('2099-07-01') });
    expect(result).toEqual({ ok: false, reason: 'frozen' });

    // The CLASS half never ran — this request touches only entry columns —
    // which is the "each side runs only if it has work" guard, and the reason
    // an unconditional `updateMany` with nothing to set could not be read as a
    // lost race.
    expect(updateManyCalls).toHaveLength(0);
    expect(entryUpdateManyCalls).toHaveLength(1);
    expect(entryUpdateManyCalls[0]?.where).toEqual({
      id: 'stub-entry',
      classCompletedAt: null,
      NOT: { kind: 'regular', cancelledAt: { not: null } },
    });
  });

  it('reports locked when a first booking lands between the read and a schedule-only write (#836)', async () => {
    const stub = stubDb({ settingsLocked: false, settingsLockedAfter: true, rowSurvives: true });
    const { db, updateManyCalls, entryUpdateManyCalls } = stub;

    const result = await updateClass(db, 'stub-class', { date: new Date('2099-07-01') });
    expect(result).toEqual({ ok: false, reason: 'locked', fields: ['date'] });

    // Answered under the lock, before either row was written.
    expect(updateManyCalls).toHaveLength(0);
    expect(entryUpdateManyCalls).toHaveLength(0);
  });

  it('constrains the write to non-terminal rows under both filter shapes', async () => {
    // Asserted against the constant, not a `['completed','cancelled']`
    // literal: what this test owns is "the conjunct is present and derived",
    // while the constant's own VALUES are pinned against the trigger SQL by
    // class-terminal-status.test.ts. Restating them here would duplicate that
    // pin badly — it would go stale independently.
    //
    // Task 1's two pre-existing stub tests already pin these same two `where`
    // shapes individually; kept anyway as the only test whose name states the
    // property and the only one showing both arms side by side under the
    // derived constant.
    // Both halves of the freeze, on the two rows that now carry them: the
    // status conjunct on `Class`, the cancellation on its entry.
    const live = {
      status: { notIn: [...TERMINAL_CLASS_STATUSES] },
      calendarEntry: { cancelledAt: null },
    };

    const economic = stubDb({ settingsLocked: false, rowSurvives: false });
    await updateClass(economic.db, 'stub-class', { roomCost: 42 });
    expect(economic.updateManyCalls[0]?.where).toEqual({
      id: 'stub-class',
      settingsLocked: false,
      ...live,
    });
    expect(economic.findFirstCalls[0]?.where).toEqual(economic.updateManyCalls[0]?.where);

    const plain = stubDb({ settingsLocked: false, rowSurvives: false });
    await updateClass(plain.db, 'stub-class', { description: 'x' });
    expect(plain.updateManyCalls[0]?.where).toEqual({ id: 'stub-class', ...live });
  });

  /**
   * #249 review, I1. THE FIELD GATE, and the only case in which it decides
   * anything.
   *
   * `if (data.date !== undefined || data.startTime !== undefined)` reads like
   * an optimisation in front of `movesStart`, and for every readable row it is
   * one: with neither field sent, both `classStartInstant` calls get identical
   * arguments and `movesStart` is false on its own. The review that found this
   * deleted the gate and watched all 77 tests stay green, which was true when
   * it was measured.
   *
   * Failing closed changed that. An unparseable stored `startTime` makes both
   * instants `NaN`, and `NaN !== NaN` is TRUE — so without this gate a
   * description-only edit reads as a start-moving one, `startsInPast` refuses
   * it, and a teacher fixing a typo is told their class has already started.
   * That is precisely the over-refusal commit 089736e already had to undo
   * once: the rule is that a write may not NEWLY PLACE the start in the past,
   * and a payload carrying no scheduling field places nothing.
   *
   * So the gate is load-bearing, and this is the test that says so — delete
   * either and this reddens. It has to be a stub: `CalendarEntry.startTime` is
   * `@db.Time`, so no DB row can be stood up in this state.
   */
  it('lets a non-scheduling edit through even when the stored startTime is unreadable', async () => {
    const { db, updateManyCalls } = stubDb({
      settingsLocked: false,
      rowSurvives: false,
      startTime: new Date('garbage'),
    });

    const result = await updateClass(db, 'stub-class', { description: 'x' });

    // Reaches the compare-and-swap rather than being refused above it. The
    // stub's `updateMany` always reports `count: 0`, so `CONCURRENT_MODIFICATION`
    // with the row gone is the far side of the guard — `past_start` would be
    // the near side.
    expect(result).not.toEqual({ ok: false, reason: 'past_start' });
    expect(updateManyCalls).toHaveLength(1);
  });

  /**
   * #249 re-review. The refusal must be a REFUSAL, not a `RangeError`.
   *
   * `startsInPast` fails closed, so an unreadable input is refused rather than
   * waved through — and the refusal path then serialises the very values that
   * are unreadable into its log line. `toISOString()` throws on an Invalid
   * Date, so the fix for the fail-open introduced a throw on exactly the input
   * it was added to catch: `updateClass(db, id, { date: new Date('nonsense') })`
   * answered `RangeError: Invalid time value` where it should answer
   * `past_start`. Measured before this test existed.
   *
   * Not reachable over HTTP — `isoDate` (`schemas.ts`) refines the string
   * through a `toISOString()` round-trip, so the route's `new Date(dateString)`
   * is always valid. It is reachable through the SERVICE, which takes a `Date`
   * and is framework-agnostic by design (CLAUDE.md), and a service that throws
   * where its own result type says it refuses is wrong regardless of who can
   * currently reach it.
   *
   * A stub, because `isoDate` means no route and no fixture can produce this.
   */
  it('refuses an unreadable date rather than throwing while logging it', async () => {
    const { db } = stubDb({ settingsLocked: false, rowSurvives: false });

    const result = await updateClass(db, 'stub-class', { date: new Date('nonsense') });
    expect(result).toEqual({ ok: false, reason: 'past_start' });
  });

  it('answers a visibly-terminal row from the read, without attempting the write', async () => {
    const { db, updateManyCalls } = stubDb({
      settingsLocked: false,
      rowSurvives: true,
      status: 'completed',
    });

    const result = await updateClass(db, 'stub-class', { date: new Date('2020-01-01') });
    expect(result).toEqual({ ok: false, reason: 'terminal', state: 'completed' });

    // The point of this case, and the mirror of its `locked` sibling above:
    // the pre-check answered it WITHOUT attempting a write. That is the
    // query-count half of the evidence, and this test owns it. It is not the
    // only test that can see the early return, and deleting it does not leave
    // the result identical everywhere: Task 1's `'reports terminal, not
    // locked, when the class is both'` (T5) owns the correctness half — a
    // class that is both terminal and settings-locked with an economic field
    // sent falls through to `locked` once this check is gone, before the CAS
    // ever runs.
    expect(updateManyCalls).toHaveLength(0);
  });
});

/**
 * An unreadable schedule places no finish window, and `completeClass` must not
 * read that as a window already passed: every comparison against an Invalid
 * Date is `false`, so `at < edge` would let every caller through to billing.
 *
 * A stub, because `CalendarEntry.startTime` is `@db.Time` and no row can be
 * stood up with a value `classStartInstant` cannot read.
 */
describe('completeClass — an unreadable schedule', () => {
  function stubDb() {
    const writes: unknown[] = [];
    const tx = {
      $executeRawUnsafe: async () => 0,
      $queryRaw: async () => [],
      class: {
        findUnique: async () => ({
          id: 'stub-class',
          status: 'in_progress' as ClassStatus,
          registrations: [],
          calendarEntry: {
            teacherId: 'stub-teacher',
            classType: 'Vinyasa',
            date: new Date('2026-06-01T00:00:00.000Z'),
            startTime: new Date('garbage'),
            durationMinutes: 75,
            cancelledAt: null,
            teacher: { defaultTimezone: 'Europe/Amsterdam' },
          },
        }),
        update: async (args: unknown) => {
          writes.push(args);
          return {};
        },
      },
    };
    const db = {
      $transaction: async (cb: (t: typeof tx) => unknown) => cb(tx),
    } as unknown as PrismaClient;
    return { db, writes };
  }

  it.each([
    ['sweepAt', { sweepAt: new Date('2027-01-01T00:00:00.000Z') }],
    ['teacherAt', { teacherAt: new Date('2027-01-01T00:00:00.000Z') }],
  ] as const)('refuses under %s, writes nothing, and logs the class at error', async (_name, timing) => {
    const error = vi.spyOn(log, 'error').mockImplementation(() => undefined as unknown as void);
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined as unknown as void);
    try {
      const { db, writes } = stubDb();

      const result = await completeClass(db, 'stub-class', timing);

      expect(result).toMatchObject({ ok: false, reason: 'NOT_ENDED_YET' });
      expect(writes).toEqual([]);
      expect(error).toHaveBeenCalledWith(expect.objectContaining({ classId: 'stub-class' }), expect.any(String));
    } finally {
      error.mockRestore();
      warn.mockRestore();
    }
  });
});

describe("updateClass's non-empty tuple guarantee", () => {
  /**
   * Pinned compile-time check verified by `npm run typecheck` only (`tsc --noEmit`)
   * and invisible to Vitest runtime test execution (tests do not typecheck or transpile types).
   */
  it('depends on noUncheckedIndexedAccess, which is pinned here', () => {
    const [first] = [] as EconomicField[];
    // @ts-expect-error `first` is `EconomicField | undefined` under
    // noUncheckedIndexedAccess (tsconfig.json). If that flag is ever relaxed
    // this assignment stops erroring, this directive becomes the error, and
    // the build tells us — instead of updateClass's "proven, not asserted"
    // narrowing quietly becoming a no-op.
    const pinned: EconomicField = first;
    expect(pinned).toBeUndefined();
  });
});
