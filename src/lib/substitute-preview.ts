import { billAtLeastMinimum } from '@/lib/tier-estimates';
import { MAX_CLASS_SIZE } from '@/lib/schemas';
import { DEFAULT_INCOME_TIER, type IncomeTier } from '@/lib/tiers';
import type { ClassPricingInput } from '@/services/pricing';

/**
 * What a substitute would get for a tiered class (#986, decision 12), in
 * whole cents: at the bookings it has now, and if every seat were taken (the
 * empty ones filled at the default tier). Both use the maths completion
 * bills with and stop at zero, so a class below its minimum previews the
 * shortfall it would really carry.
 */
export function substitutePreviewCents(
  input: Omit<ClassPricingInput, 'studentTiers'>,
  chargedTiers: readonly IncomeTier[],
): { currentCents: number; fullCents: number } {
  const share = (tiers: readonly IncomeTier[]): number =>
    Math.max(0, billAtLeastMinimum(input, tiers).earningsCents);
  const full = [...chargedTiers];
  const seats = Math.min(input.maxStudents, MAX_CLASS_SIZE);
  while (full.length < seats) full.push(DEFAULT_INCOME_TIER);
  return { currentCents: share(chargedTiers), fullCents: share(full) };
}
