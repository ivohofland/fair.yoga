import type { ClassStatus } from '@/lib/prisma-client';

/**
 * How long after a class completes its substitute may still be set, changed
 * or removed (#986, decision 8). After it the name is frozen, so only that
 * week of a report can still shift.
 */
export const SUBSTITUTE_EDIT_DAYS = 7;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Whether a class's substitute is still writable at `now`: any live class
 * that has not completed, and a completed one inside the window.
 */
export function substituteEditable(
  cls: { status: ClassStatus; cancelledAt: Date | null; classCompletedAt: Date | null },
  now: Date,
): boolean {
  if (cls.cancelledAt !== null) return false;
  if (cls.status !== 'completed') return true;
  return cls.classCompletedAt !== null
    && now.getTime() - cls.classCompletedAt.getTime() <= SUBSTITUTE_EDIT_DAYS * DAY_MS;
}
