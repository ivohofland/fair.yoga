import { describe, it, expect } from 'vitest';
import { substitutePreviewCents } from './substitute-preview';
import { billAtLeastMinimum } from './tier-estimates';

const base = { roomCost: 20, minRate: 10, targetRate: 40, minStudents: 3, maxStudents: 6, vatPercent: 0 };

describe('substitutePreviewCents (#986, decision 12)', () => {
  it('previews the rate at the current bookings and the target rate at a full class', () => {
    const out = substitutePreviewCents(base, [3, 3, 3, 3]);
    expect(out.currentCents).toBe(billAtLeastMinimum(base, [3, 3, 3, 3]).earningsCents);
    expect(out.currentCents).toBe(2000);
    expect(out.fullCents).toBe(4000);
  });

  it('passes the shortfall of a class below its minimum, and never goes below zero', () => {
    const one = substitutePreviewCents(base, [3]);
    expect(one.currentCents).toBe(Math.max(0, billAtLeastMinimum(base, [3]).earningsCents));
    expect(one.currentCents).toBeLessThan(1000);
    expect(substitutePreviewCents(base, []).currentCents).toBe(0);
  });

  it('shows zero while a negative minimum rate leaves nothing, and the full figure once the class fills', () => {
    const subsidised = { ...base, minRate: -15, targetRate: 30 };
    const out = substitutePreviewCents(subsidised, [3, 3, 3]);
    expect(billAtLeastMinimum(subsidised, [3, 3, 3]).earningsCents).toBe(-1500);
    expect(out).toEqual({ currentCents: 0, fullCents: 3000 });
  });

  it('counts walk-ins past the maximum as they are', () => {
    const tiers = [3, 3, 3, 3, 3, 3, 3] as const;
    const out = substitutePreviewCents(base, tiers);
    expect(out.fullCents).toBe(out.currentCents);
  });
});
