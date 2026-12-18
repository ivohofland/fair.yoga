import type { CalendarEntry, Class, Currency, Prisma, PrismaClient, StudioClass } from '@/lib/prisma-client';
import { readClassStart } from '@/lib/class-start';
import { hhmmToTime } from '@/lib/time-of-day';

/**
 * Fixture builders for the two class families, taking the FLAT shape a class
 * had before #327 and writing the two rows it takes now.
 *
 * Every suite in this repo builds its own classes inline, and #327 turned each
 * of those creates into an entry plus a child. Two builders rather than ~150
 * hand-split literals: the split is the same everywhere, it is not what any of
 * those tests is about, and a hand-split copy per file is ~150 places for the
 * `kind` literal or a moved column to be got wrong quietly.
 *
 * NOT a production helper, and deliberately not shared with `src/`. The
 * production creates are three (`api/classes`, `api/studio-classes`, and each
 * generator's `createManyAndReturn`) and each has a shape of its own — a
 * generator writes many rows in two statements, a route writes one nested. A
 * builder wide enough for all three would hide exactly the thing those files
 * have to state.
 *
 * The return value carries `calendarEntry`, so a caller can read the entry's id
 * without a second query — several suites hold the entry to write `cancelledAt`
 * or to assert the slot constraint refused.
 */

/** The calendar identity, which #327 moved off both children. */
interface EntryFixtureFields {
  teacherId: string;
  classType: string;
  date: Date;
  startTime: Date;
  durationMinutes: number;
  /** Cancellation is one column for both families now. */
  cancelledAt?: Date | null;
  /** Who is teaching instead (#986); exclusive with `cancelledAt`. */
  substituteName?: string | null;
  /** What `templateId` used to be: the rule a generated row hangs off. */
  scheduleRuleId?: string | null;
  /** The entry's own id, for suites that pin one. */
  calendarEntryId?: string;
}

/**
 * `currency` is required on both children in production (every writer stamps
 * it from the teacher), but a fixture rarely has a stake in it, so the
 * builders default it to EUR and a suite that does care passes its own.
 */
type ClassOwnFields = Omit<
  Prisma.ClassUncheckedCreateInput,
  'calendarEntryId' | 'kind' | 'calendarEntry' | 'currency'
> & { currency?: Currency };

type StudioClassOwnFields = Omit<
  Prisma.StudioClassUncheckedCreateInput,
  'calendarEntryId' | 'kind' | 'calendarEntry' | 'currency'
> & { currency?: Currency };

export type ClassWithEntry = Class & { calendarEntry: CalendarEntry };
export type StudioClassWithEntry = StudioClass & { calendarEntry: CalendarEntry };

type AnyClient = PrismaClient | Prisma.TransactionClient;

/**
 * `kind` is set once, on the parent. It is half of the composite foreign key,
 * so Prisma omits it from the nested child input and fills it from the entry —
 * measured on the generated client during Task 2a, and the reason the seed does
 * the same.
 */
export async function createClassFixture(
  db: AnyClient,
  data: EntryFixtureFields & ClassOwnFields,
): Promise<ClassWithEntry> {
  const {
    teacherId,
    classType,
    date,
    startTime,
    durationMinutes,
    cancelledAt,
    substituteName,
    scheduleRuleId,
    calendarEntryId,
    ...classFields
  } = data;

  // `Class_teacherRoomId_roomArchived_fkey` (#339) widened the room link into
  // a composite FK on `(teacherRoomId, roomArchived)`, so the child's mirror
  // column must match the room's actual state or the create fails on the FK
  // before this fixture ever reaches what the test is about. `classFields`
  // never sets `roomArchived` itself, so this always wins — explicit rather
  // than relying on that non-overlap, so a future field on `classFields`
  // can't silently start winning instead. A roomless (online) class has no
  // room to copy from and holds `false` (`Class_format_shape`).
  const roomArchived = classFields.teacherRoomId == null
    ? false
    : (await db.teacherRoom.findUniqueOrThrow({ where: { id: classFields.teacherRoomId } })).isArchived;

  const entry = await db.calendarEntry.create({
    data: {
      ...(calendarEntryId !== undefined ? { id: calendarEntryId } : {}),
      teacherId,
      kind: 'regular',
      classType,
      date,
      startTime,
      durationMinutes,
      cancelledAt: cancelledAt ?? null,
      substituteName: substituteName ?? null,
      scheduleRuleId: scheduleRuleId ?? null,
      // `in_progress` first when the caller asked for `completed` — see below.
      classes: {
        create: {
          ...classFields,
          currency: classFields.currency ?? 'EUR',
          roomArchived,
          ...(classFields.status === 'completed' ? { status: 'in_progress' as const } : {}),
        },
      },
    },
    include: { classes: true },
  });

  const { classes, ...bareEntry } = entry;
  const cls = classes[0];
  if (!cls) throw new Error('createClassFixture: the nested class row did not come back');

  // A COMPLETED fixture is created live and then TRANSITIONED, never inserted
  // already-completed — because `completeClass` (`class-lifecycle.ts`) is how a
  // class reaches `completed` in this application, and it gets there by
  // updating a live row. A fixture that INSERTed at `completed` would stage a
  // state no writer in `src/` produces.
  //
  // NOT because of the marker any more. `class_sync_entry_completed` now hangs
  // off `AFTER INSERT` as well as `AFTER UPDATE OF status`, so an insert
  // straight to `completed` stamps `CalendarEntry.classCompletedAt` too — that
  // is what `20260826140000_entry_guard_restorations` closed, and
  // `calendar-entry.test.ts` pins both paths. The transition is kept for
  // realism, which is the reason that survives.
  if (classFields.status === 'completed') {
    // No `in_progress` update here: the create above already inserted the row
    // in that status, so this is the one transition that actually changes
    // `status`.
    await db.class.update({ where: { id: cls.id }, data: { status: 'completed' } });
    const marked = await db.calendarEntry.findUniqueOrThrow({ where: { id: bareEntry.id } });
    return { ...cls, calendarEntry: marked };
  }
  return { ...cls, calendarEntry: bareEntry };
}

/** The studio twin. Same split, `kind: 'studio'`. */
export async function createStudioClassFixture(
  db: AnyClient,
  data: EntryFixtureFields & StudioClassOwnFields,
): Promise<StudioClassWithEntry> {
  const {
    teacherId,
    classType,
    date,
    startTime,
    durationMinutes,
    cancelledAt,
    substituteName,
    scheduleRuleId,
    calendarEntryId,
    ...studioFields
  } = data;

  const entry = await db.calendarEntry.create({
    data: {
      ...(calendarEntryId !== undefined ? { id: calendarEntryId } : {}),
      teacherId,
      kind: 'studio',
      classType,
      date,
      startTime,
      durationMinutes,
      cancelledAt: cancelledAt ?? null,
      substituteName: substituteName ?? null,
      scheduleRuleId: scheduleRuleId ?? null,
      studioClasses: { create: { ...studioFields, currency: studioFields.currency ?? 'EUR' } },
    },
    include: { studioClasses: true },
  });

  const { studioClasses, ...bareEntry } = entry;
  const sc = studioClasses[0];
  if (!sc) throw new Error('createStudioClassFixture: the nested row did not come back');
  return { ...sc, calendarEntry: bareEntry };
}

/**
 * A fixture date offset so two fixtures from the same counter cannot overlap
 * in `CalendarEntry_teacher_slot_excl`.
 *
 * That constraint became a RANGE overlap in #327 (`EXCLUDE USING gist
 * ("teacherId" WITH =, span WITH &&)`), where the key it replaced was an exact
 * `(teacherId, date, startTime)`. The per-call MINUTE offset these suites used
 * against the old key is no longer enough on its own: two 60-minute classes
 * one minute apart overlap. A per-call DAY offset is enough whatever the
 * duration, which is why the offset moves to the date rather than being
 * widened in the time.
 *
 * A whole day per call rather than a rounded-up duration, deliberately: a
 * time-only offset is bounded by the 24 hours in a day, and several of these
 * suites make more fixtures than that allows — so that bound would come back
 * as a puzzle the next time someone added a test to one of them.
 *
 * NOT for suites whose fixture DATE is part of what they assert — the two
 * generators and the template lifecycles read week occupancy off it. Those
 * space their fixtures in time instead, with a gap at least as wide as the
 * fixture's own duration.
 *
 * Neither offset works when a fixture's start time is derived from the wall
 * clock rather than a literal — unknown until the fixture runs, so it can't
 * be spaced deterministically against a sibling on the same teacher. The only
 * sound guarantee there is a dedicated teacher fixture for that one class:
 * the constraint's `teacherId WITH =` scoping rules out overlap outright,
 * independent of either fixture's date or time (#575).
 */
export function slotDate(base: Date | string, counter: number): Date {
  const d = new Date(base);
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() + counter);
  return d;
}

/**
 * Turns a running total-minutes-from-9am into a valid `HH:MM` time string,
 * wrapping cleanly into subsequent hours.
 *
 * Used beside `slotDate` to space fixtures so they do not collide under
 * `CalendarEntry_teacher_slot_excl` or `ScheduleRule_teacher_slot_excl`.
 *
 * While `slotDate` spaces fixtures by whole days when dates can vary, suites
 * whose date is fixed or part of what they assert (such as schedule rules,
 * templates, and weekly generators) must space fixtures in time instead,
 * with a gap at least as wide as the fixture's own duration.
 *
 * Enforces Postgres's `time` type upper bound ('24:00:00') with an explicit
 * error naming the offending minute offset when the counter runs out of slots,
 * and validates the resulting `HH:MM` shape.
 */
export function slotTime(totalMinutesFrom9am: number): string {
  const hour = 9 + Math.floor(totalMinutesFrom9am / 60);
  const minute = totalMinutesFrom9am % 60;
  const startTime = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
  if (hour > 24 || (hour === 24 && minute !== 0)) {
    throw new Error(
      `slotTime(${totalMinutesFrom9am}) would produce '${startTime}', past '24:00:00' — the last time-of-day value Postgres's \`time\` accepts. The caller has run its counter out of slots in this block.`,
    );
  }
  if (!/^\d{2}:[0-5]\d$/.test(startTime)) {
    throw new Error(`slotTime produced an invalid startTime: ${startTime}`);
  }
  return startTime;
}

/**
 * The `(date, startTime)` pair whose `classStartInstant` in `timeZone` is
 * `instant`, truncated to the minute. For a fixture that has to sit at a
 * given distance from now: a finish-window test cannot use a far-future date.
 *
 * Throws when the pair does not read back as `instant`. That is the earlier of
 * a repeated wall-clock hour: the slot reads back as the later occurrence, so
 * no `(date, startTime)` can name the earlier, and returning the pair would
 * hand the caller a class an hour away from the one it asked for.
 */
export function wallSlotAt(instant: Date, timeZone: string): { date: Date; startTime: Date } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      timeZone,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    })
      .formatToParts(instant)
      .map((p) => [p.type, p.value]),
  );
  const slot = {
    date: new Date(`${parts.year}-${parts.month}-${parts.day}T00:00:00Z`),
    startTime: hhmmToTime(`${parts.hour}:${parts.minute}`),
  };
  const wanted = Math.floor(instant.getTime() / 60_000) * 60_000;
  const read = readClassStart(slot, timeZone);
  if (read.fault !== null || read.instant.getTime() !== wanted) {
    throw new Error(
      `wallSlotAt: ${instant.toISOString()} in ${timeZone} is the slot ${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}, ` +
        `which reads back as ${read.instant.toISOString()}${read.fault === null ? '' : ` (${read.fault} fault)`}`,
    );
  }
  return slot;
}

/**
 * An instant `offsetMinutes` ago, clamped to no earlier than today 00:01 UTC so
 * it is always earlier on today's UTC date; `null` when now is itself before
 * 00:02 UTC, where no such instant exists. A caller skips its test on `null`.
 */
export function startedEarlierToday(offsetMinutes: number, now: Date = new Date()): Date | null {
  const startOfToday = new Date(`${now.toISOString().slice(0, 10)}T00:00:00Z`).getTime();
  const earliest = startOfToday + 60_000;
  if (now.getTime() < earliest + 60_000) return null;
  return new Date(Math.max(now.getTime() - offsetMinutes * 60_000, earliest));
}
