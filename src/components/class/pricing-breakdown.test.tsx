import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { Prisma } from '@/lib/prisma-client';
import { PricingBreakdown } from './pricing-breakdown';

import type { Class } from '@/lib/prisma-client';

function makeClass(overrides: Partial<Class> = {}): Class {
  return {
    id: 'cls-1',
    calendarEntryId: 'entry-1',
    kind: 'regular',
    format: 'in_person',
    teacherRoomId: 'tr-1',
    videoUrl: null,
    entryLive: true,
    isPrivate: false,
    pricingMode: 'tiered',
    roomArchived: false,
    description: null,
    currency: 'EUR',
    roomCost: new Prisma.Decimal('40.00'),
    minRate: new Prisma.Decimal('20.00'),
    targetRate: new Prisma.Decimal('60.00'),
    minStudents: 5,
    maxStudents: 15,
    cancelDeadline: 'HOURS_24',
    autoCancelCheck: 'HOURS_2',
    status: 'completed',
    settingsLocked: false,
    effectiveTeacherRate: null,
    totalRevenue: new Prisma.Decimal('90.00'),
    vatTotal: new Prisma.Decimal(0),
    donationTotal: null,
    substitutePaidAt: null,
    vatPercent: new Prisma.Decimal(0),
    totalStudents: 6,
    spotBroadcastAt: null,
    autoCancelDecidedAt: null,
    teacherReminderSentAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

describe('PricingBreakdown', () => {
  it('renders positive teacher earnings with euro sign', () => {
    // 90 revenue - 40 room = 50 earnings
    render(<PricingBreakdown substituteName={null} cls={makeClass()} tierPrices={[]} />);
    expect(screen.getByText('€50.00')).toBeInTheDocument();
  });

  it('renders negative teacher earnings with minus sign before euro sign', () => {
    // 36 revenue - 40 room = -4 earnings -> −€4.00
    render(
      <PricingBreakdown
        substituteName={null}
        cls={makeClass({ totalRevenue: new Prisma.Decimal('36.00'), roomCost: new Prisma.Decimal('40.00') })}
        tierPrices={[]}
      />,
    );
    expect(screen.getByText('−€4.00')).toBeInTheDocument();
  });

  it('renders negative minRate with minus sign before euro sign', () => {
    render(
      <PricingBreakdown
        substituteName={null}
        cls={makeClass({ minRate: new Prisma.Decimal('-20.00'), targetRate: new Prisma.Decimal('60.00') })}
        tierPrices={[]}
      />,
    );
    expect(screen.getByText(/−€20\.00\s+–\s+€60\.00/)).toBeInTheDocument();
  });

  it('renders every amount in the class currency', () => {
    const { container } = render(
      <PricingBreakdown substituteName={null} cls={makeClass({ currency: 'NOK' })} tierPrices={[{ tier: 1, price: 10.0 }]} />,
    );
    // 90 revenue - 40 room = 50 earnings; rates 20 – 60; tier 1 at 10.
    expect(screen.getByText('NOK 50.00')).toBeInTheDocument();
    expect(screen.getByText('NOK 40.00')).toBeInTheDocument();
    expect(screen.getByText(/NOK 20\.00\s+–\s+NOK 60\.00/)).toBeInTheDocument();
    expect(screen.getByText('NOK 90.00')).toBeInTheDocument();
    expect(screen.getByText('NOK 10.00')).toBeInTheDocument();
    expect(container.textContent).not.toContain('€');
  });

  it('renders price per tier when tier prices exist', () => {
    render(
      <PricingBreakdown
        substituteName={null}
        cls={makeClass()}
        tierPrices={[
          { tier: 1, price: 10.0 },
          { tier: 2, price: 14.0 },
        ]}
      />,
    );
    expect(screen.getByText('Tier 1')).toBeInTheDocument();
    expect(screen.getByText('€10.00')).toBeInTheDocument();
    expect(screen.getByText('Tier 2')).toBeInTheDocument();
    expect(screen.getByText('€14.00')).toBeInTheDocument();
  });

  describe('VAT', () => {
    function valueFor(label: string): string | null {
      return screen.getByText(label).nextElementSibling?.textContent ?? null;
    }

    it('names no VAT at 0%', () => {
      render(<PricingBreakdown substituteName={null} cls={makeClass()} tierPrices={[]} />);
      expect(screen.queryByText(/VAT/)).toBeNull();
    });

    it('labels earnings and revenue and shows the VAT row at 9%', () => {
      const cls = makeClass({
        totalRevenue: new Prisma.Decimal('119.90'),
        roomCost: new Prisma.Decimal('30.00'),
        vatTotal: new Prisma.Decimal('9.90'),
        vatPercent: new Prisma.Decimal('9'),
      });
      render(<PricingBreakdown substituteName={null} cls={cls} tierPrices={[]} />);

      expect(screen.getByText('Your earnings (excl. VAT)').nextElementSibling?.textContent).toBe('€80.00');
      expect(valueFor('VAT')).toBe('€9.90');
      expect(valueFor('Total revenue (incl. VAT)')).toBe('€119.90');
    });
  });
});

describe('PricingBreakdown, online (#911)', () => {
  it('shows the room cost line for a class in a room', () => {
    render(<PricingBreakdown substituteName={null} cls={makeClass()} tierPrices={[]} />);
    expect(screen.getByText('Room cost')).toBeInTheDocument();
  });

  it('leaves the room cost line out for an online class', () => {
    render(
      <PricingBreakdown
        substituteName={null}
        cls={makeClass({ format: 'online', teacherRoomId: null, roomCost: new Prisma.Decimal(0) })}
        tierPrices={[]}
      />,
    );
    expect(screen.queryByText('Room cost')).toBeNull();
    expect(screen.getByText('Rate')).toBeInTheDocument();
  });
});

describe('PricingBreakdown, a covered class (#986)', () => {
  const own = () => screen.getByText('Your earnings').nextElementSibling?.textContent;
  const share = () => screen.getByText('For Sam').nextElementSibling?.textContent;

  it('gives positive earnings to the substitute and leaves the teacher zero, with Mark as paid', () => {
    // 90 revenue - 40 room = 50
    render(<PricingBreakdown substituteName="Sam" cls={makeClass()} tierPrices={[]} />);
    expect(share()).toBe('€50.00');
    expect(own()).toBe('€0.00');
    screen.getByRole('button', { name: 'Mark as paid' });
  });

  it('shows a zero share with nothing to tick when earnings are exactly zero', () => {
    render(
      <PricingBreakdown substituteName="Sam" cls={makeClass({ totalRevenue: new Prisma.Decimal('40.00') })} tierPrices={[]} />,
    );
    expect(share()).toBe('€0.00');
    expect(own()).toBe('€0.00');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('keeps a shortfall with the teacher: zero for the substitute, nothing to tick', () => {
    render(
      <PricingBreakdown substituteName="Sam" cls={makeClass({ totalRevenue: new Prisma.Decimal('36.00') })} tierPrices={[]} />,
    );
    expect(share()).toBe('€0.00');
    expect(own()).toBe('−€4.00');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('reads the tick from the class', () => {
    render(
      <PricingBreakdown substituteName="Sam" cls={makeClass({ substitutePaidAt: new Date() })} tierPrices={[]} />,
    );
    screen.getByText('✓ Paid');
  });

  it('shows no substitute line on a class the teacher taught', () => {
    render(<PricingBreakdown substituteName={null} cls={makeClass()} tierPrices={[]} />);
    expect(screen.queryByText(/^For /)).toBeNull();
    expect(own()).toBe('€50.00');
  });
});
