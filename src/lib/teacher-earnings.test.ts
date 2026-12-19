import { describe, expect, it } from 'vitest';
import { substituteSplitCents, teacherEarningsCents } from './teacher-earnings';

describe('teacherEarningsCents', () => {
  it('is what students paid less the room', () => {
    expect(teacherEarningsCents({ totalCents: 11000, roomCents: 3000, vatCents: 0 })).toBe(8000);
  });

  it('is negative when the room cost more than students paid', () => {
    expect(teacherEarningsCents({ totalCents: 0, roomCents: 3000, vatCents: 0 })).toBe(-3000);
  });

  it('takes the VAT out as well as the room', () => {
    expect(teacherEarningsCents({ totalCents: 11990, roomCents: 3000, vatCents: 990 })).toBe(8000);
  });
});

describe('substituteSplitCents', () => {
  it('gives positive earnings to the substitute and leaves the teacher zero', () => {
    expect(substituteSplitCents(7500)).toEqual({ substituteCents: 7500, teacherCents: 0 });
  });

  it('is zero for both at zero earnings', () => {
    expect(substituteSplitCents(0)).toEqual({ substituteCents: 0, teacherCents: 0 });
  });

  it('never takes the substitute below zero: the shortfall stays the teacher\'s', () => {
    expect(substituteSplitCents(-1500)).toEqual({ substituteCents: 0, teacherCents: -1500 });
  });

  it('is unknown while the earnings are', () => {
    expect(substituteSplitCents(null)).toBeNull();
  });
});
