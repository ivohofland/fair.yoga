/** A class's money, in whole cents, from which the teacher's share is derived. */
export interface EarningsInput {
  /** What the students were billed. */
  totalCents: number;
  roomCents: number;
  /** The VAT contained in `totalCents`. */
  vatCents: number;
}

/**
 * What the teacher keeps from a class: what was billed, less the room and the
 * VAT. Screens derive it from these lines rather than reading a stored figure,
 * so the lines shown always add up to the total; see
 * docs/superpowers/specs/2026-09-14-past-class-payment-breakdown-design.md.
 */
export function teacherEarningsCents({ totalCents, roomCents, vatCents }: EarningsInput): number {
  return totalCents - roomCents - vatCents;
}

/**
 * How a covered class's earnings divide between the substitute and the
 * teacher (#986): the substitute gets them down to zero and no further, and
 * a shortfall stays the teacher's. `null` while the earnings are unknown.
 */
export function substituteSplitCents(
  earnings: number | null,
): { substituteCents: number; teacherCents: number } | null {
  if (earnings === null) return null;
  const substituteCents = Math.max(0, earnings);
  return { substituteCents, teacherCents: earnings - substituteCents };
}
