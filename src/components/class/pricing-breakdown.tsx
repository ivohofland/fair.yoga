import type { Class } from '@/lib/prisma-client';
import { substituteSplitCents, teacherEarningsCents } from '@/lib/teacher-earnings';
import { SubstituteShare } from '@/components/class/substitute-share';
import { formatMoney } from '@/lib/format';
import { INCOME_TIERS, type IncomeTier } from '@/lib/tiers';

interface TierPrice {
  tier: IncomeTier;
  price: number;
}

interface PricingBreakdownProps {
  cls: Class;
  tierPrices: TierPrice[];
  /** Who taught instead, when someone did; their share comes off the teacher's earnings. */
  substituteName: string | null;
}

export function PricingBreakdown({ cls, tierPrices, substituteName }: PricingBreakdownProps) {
  const totalRevenue = cls.totalRevenue ? Number(cls.totalRevenue) : 0;
  const roomCost = Number(cls.roomCost);
  const vatTotal = cls.vatTotal ? Number(cls.vatTotal) : 0;
  const earningsCents = teacherEarningsCents({
    totalCents: Math.round(totalRevenue * 100),
    roomCents: Math.round(roomCost * 100),
    vatCents: Math.round(vatTotal * 100),
  });
  const split = substituteName === null ? null : substituteSplitCents(earningsCents);
  const teacherEarnings = (split === null ? earningsCents : split.teacherCents) / 100;
  const totalStudents = cls.totalStudents ?? 0;
  const chargesVat = Number(cls.vatPercent) > 0;

  // Group by tier, using the actual stored price
  const tierSummary: { tier: IncomeTier; price: number; count: number }[] = [];
  for (const tier of INCOME_TIERS) {
    const entries = tierPrices.filter((tp) => tp.tier === tier);
    const first = entries[0];
    if (first) {
      tierSummary.push({ tier, price: first.price, count: entries.length });
    }
  }

  return (
    <div className="py-6">
      <h2 className="type-subtitle mb-4">Pricing breakdown</h2>

      {/* Teacher earnings — the payoff, Display-size sans semibold teal */}
      <div className="bg-teal-tint rounded-card p-5 text-center">
        <span className="type-label">{chargesVat ? 'Your earnings (excl. VAT)' : 'Your earnings'}</span>
        <p className="type-number text-[28px] leading-[1.25] mt-1">
          {formatMoney(teacherEarnings, cls.currency)}
        </p>
      </div>

      <div className="mt-4">
        {cls.format === 'in_person' && (
          <div className="min-h-12 py-2 border-b border-border flex justify-between items-center">
            <span className="type-body">Room cost</span>
            <span className="tabular-nums text-brown">{formatMoney(roomCost, cls.currency)}</span>
          </div>
        )}
        {chargesVat && (
          <div className="min-h-12 py-2 border-b border-border flex justify-between items-center">
            <span className="type-body">VAT</span>
            <span className="tabular-nums text-brown">{formatMoney(vatTotal, cls.currency)}</span>
          </div>
        )}
        {split !== null && substituteName !== null && (
          <SubstituteShare
            classId={cls.id}
            name={substituteName}
            substituteCents={split.substituteCents}
            currency={cls.currency}
            paid={cls.substitutePaidAt !== null}
          />
        )}
        <div className="min-h-12 py-2 border-b border-border flex justify-between items-center">
          <span className="type-body">Students charged</span>
          <span className="tabular-nums text-ink">{totalStudents}</span>
        </div>
        <div className="min-h-12 py-2 border-b border-border flex justify-between items-center">
          <span className="type-body">Rate</span>
          <span className="tabular-nums text-ink">
            {formatMoney(Number(cls.minRate), cls.currency)} &ndash; {formatMoney(Number(cls.targetRate), cls.currency)}
          </span>
        </div>
        <div className="min-h-12 py-2 border-b border-border flex justify-between items-center">
          <span className="type-body">{chargesVat ? 'Total revenue (incl. VAT)' : 'Total revenue'}</span>
          <span className="type-number">{formatMoney(totalRevenue, cls.currency)}</span>
        </div>
      </div>

      {/* Price per tier */}
      {tierSummary.length > 0 && (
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
      )}
    </div>
  );
}
