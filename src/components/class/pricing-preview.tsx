import type { Class, Registration } from '@/lib/prisma-client';
import { formatMoney } from '@/lib/format';
import { INCOME_TIERS, type IncomeTier } from '@/lib/tiers';
import { toIncomeTier } from '@/lib/tiers.server';
import { billAtLeastMinimum } from '@/lib/tier-estimates';
import { substituteSplitCents } from '@/lib/teacher-earnings';
import { CHARGED_STATUSES } from '@/lib/registration-status';

/**
 * Only the three registration columns this component reads. It used to ask for
 * `Registration & { student: Student }`, which forced its one caller
 * (`(teacher)/class/[id]/(overview)/page.tsx`) to load every `Student` column for a
 * component that touches no student field at all — #167 narrowed that query to
 * the name projection, so this type now states what is actually consumed.
 *
 * `price` is deliberately absent even though the render shows prices: those
 * come from `pricing.students`, computed here, not from the registration rows.
 * Naming a column this component does not read would over-state the contract
 * and push the next caller into widening its query to satisfy the type — the
 * failure this comment exists to prevent.
 */
type PricedRegistration = Pick<Registration, 'id' | 'status' | 'tierAtBooking'>;

type ClassWithRegistrations = Class & {
  registrations: PricedRegistration[];
};

interface PricingPreviewProps {
  cls: ClassWithRegistrations;
  /** Who is teaching instead, when someone is; the estimate then shows the split. */
  substituteName: string | null;
}

export function PricingPreview({ cls, substituteName }: PricingPreviewProps) {
  const activeRegistrations = cls.registrations.filter(
    (r) => CHARGED_STATUSES.includes(r.status),
  );

  if (activeRegistrations.length === 0) {
    return (
      <div className="py-6">
        <h2 className="type-subtitle mb-3">Pricing preview</h2>
        <p className="type-body">
          Pricing preview will appear when students register.
        </p>
      </div>
    );
  }

  const studentTiers = activeRegistrations.map((r) =>
    toIncomeTier(r.tierAtBooking, { registrationId: r.id }),
  );

  const { billed, earningsCents, vatCents } = billAtLeastMinimum(
    {
      roomCost: Number(cls.roomCost),
      minRate: Number(cls.minRate),
      targetRate: Number(cls.targetRate),
      minStudents: cls.minStudents,
      maxStudents: cls.maxStudents,
      vatPercent: Number(cls.vatPercent),
    },
    studentTiers,
  );

  // Build a summary by tier for preview display. Each priced record carries
  // its own tier and ratio, so there is no index to match up and no undefined
  // to guard — the two checks this replaced existed only because the price
  // and the ratio came from different places.
  const tierSummary: { tier: IncomeTier; ratio: number; price: number; count: number }[] = [];
  for (const tier of INCOME_TIERS) {
    const forTier = billed.filter((s) => s.tier === tier);
    const first = forTier[0];
    if (first) {
      tierSummary.push({ tier, ratio: first.ratio, price: first.price, count: forTier.length });
    }
  }

  const split = substituteName === null ? null : substituteSplitCents(earningsCents);
  const estimatedEarnings = (split === null ? earningsCents : split.teacherCents) / 100;
  const chargesVat = Number(cls.vatPercent) > 0;

  return (
    <div className="py-6">
      <h2 className="type-subtitle mb-1">Pricing estimate</h2>
      <p className="type-caption mb-4">
        Based on {activeRegistrations.length} registered student{activeRegistrations.length !== 1 ? 's' : ''}
      </p>

      {/* Estimated earnings — most prominent */}
      <div className="bg-teal-tint rounded-card p-5 text-center">
        <span className="type-label">
          {chargesVat ? 'Estimated earnings (excl. VAT)' : 'Estimated earnings'}
        </span>
        <p className="type-number text-[28px] leading-[1.25] mt-1">
          {formatMoney(estimatedEarnings, cls.currency)}
        </p>
      </div>

      <div className="mt-4">
        {cls.format === 'in_person' && (
          <div className="min-h-12 py-2 border-b border-border flex justify-between items-center">
            <span className="type-body">Room cost</span>
            <span className="tabular-nums text-brown">{formatMoney(Number(cls.roomCost), cls.currency)}</span>
          </div>
        )}
        {chargesVat && (
          <div className="min-h-12 py-2 border-b border-border flex justify-between items-center">
            <span className="type-body">VAT</span>
            <span className="tabular-nums text-brown">{formatMoney(vatCents / 100, cls.currency)}</span>
          </div>
        )}
        {split !== null && (
          <div className="min-h-12 py-2 border-b border-border flex justify-between items-center">
            <span className="type-body">For {substituteName} (estimate)</span>
            <span className="type-number">{formatMoney(split.substituteCents / 100, cls.currency)}</span>
          </div>
        )}
        <div className="min-h-12 py-2 border-b border-border flex justify-between items-center">
          <span className="type-body">Students</span>
          <span className="tabular-nums text-ink">{cls.minStudents} min &middot; {cls.maxStudents} max</span>
        </div>
        <div className="min-h-12 py-2 border-b border-border flex justify-between items-center">
          <span className="type-body">{chargesVat ? 'Rate (excl. VAT)' : 'Rate'}</span>
          <span className="tabular-nums text-ink">
            {formatMoney(Number(cls.minRate), cls.currency)} &ndash; {formatMoney(Number(cls.targetRate), cls.currency)}
          </span>
        </div>
      </div>

      {/* Per-tier prices */}
      <div className="mt-5">
        <h3 className="type-label mb-1">Price per tier</h3>
        {tierSummary.map((row) => (
          <div key={row.tier} className="flex justify-between items-center min-h-12 py-2 border-b border-border last:border-b-0">
            <span className="type-body">
              Tier {row.tier}
              <span className="type-caption ml-1.5">{row.count} {row.count === 1 ? 'student' : 'students'}</span>
            </span>
            <span className="type-number">{formatMoney(row.price, cls.currency)}</span>
          </div>
        ))}
      </div>
    </div>
  );
}
