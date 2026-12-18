import { readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { Currency, PricingMode } from '@/lib/prisma-client';
import type { Prisma } from '@/lib/prisma-client';
import * as schemas from './schemas';
import { MOLLIE_METHODS } from './processor-methods';
import { BOOKING_LINK_MESSAGES } from './payment-link';
import {
  transitionClassSchema,
  magicLinkSendSchema,
  passkeyAuthVerifySchema,
  passkeyRegisterVerifySchema,
  createClassSchema,
  createClassTemplateSchema,
  createStudioClassSchema,
  createStudioClassTemplateSchema,
  updateStudioClassSchema,
  createRoomSchema,
  updateRoomSchema,
  updateClassSchema,
  updateClassTemplateSchema,
  updateStudioClassTemplateSchema,
  updateTeacherSchema,
  teacherProfileSchema,
  updateStudentSchema,
  archiveStudentBodySchema,
  createAnnouncementSchema,
  MAX_CUSTOM_AUDIENCE,
  isSafeRelativePath,
  isLoginRedirectTarget,
  MAX_CLASS_SIZE,
  requireNormalised,
  pageSlugField,
  substituteNameField,
} from './schemas';
import type { NoneOf } from './type-pins';
import { VAT_PERCENT_MAX, vatThousandths, withVat } from './vat';
import {
  ADVERSARIAL_MEGABYTE,
  PARSE_BUDGET_MS,
  TIMING_TEST_TIMEOUT_MS,
  millisecondsToParse,
} from './input-bounds-fixtures';
import {
  NAME_MAX,
  CLASS_TYPE_MAX,
  LOCATION_MAX,
  VENUE_NAME_MAX,
  ROOM_NAME_MAX,
  ROOM_ADDRESS_MAX,
  CITY_MAX,
  POSTCODE_MAX,
  FLOOR_MAX,
  EQUIPMENT_ITEM_MAX,
  EQUIPMENT_ITEMS_MAX,
  LONG_TEXT_MAX,
  EMAIL_MAX,
  PAGE_SLUG_MAX,
  DURATION_MAX_MINUTES,
  MONEY_MAX,
  CAPACITY_MAX,
  PAYMENT_LINK_MAX,
  singleLineText,
  multiLineText,
  linkFreeText,
  singleLineCharacters,
} from './input-bounds';

/**
 * The top-level shapes an exported schema accepts: its own, or each member's
 * for a `z.union`. An entry is `undefined` where no shape can be read.
 */
function memberShapes(schema: z.ZodType): Array<Record<string, z.ZodType> | undefined> {
  return unionMembers(schema).map((member) => (member as { shape?: Record<string, z.ZodType> }).shape);
}

/**
 * The members of a `z.union`, or of the format union `classFormatUnion`
 * builds (a discriminated union behind a preprocess); the schema itself for
 * anything else.
 */
function unionMembers(schema: z.ZodType): z.ZodType[] {
  if (schema instanceof z.ZodPipe && schema.def.in instanceof z.ZodTransform) {
    return unionMembers(schema.def.out as z.ZodType);
  }
  if (schema instanceof z.ZodUnion || schema instanceof z.ZodDiscriminatedUnion) {
    return schema.options as z.ZodType[];
  }
  return [schema];
}

describe('transitionClassSchema', () => {
  it('accepts legal manual transitions', () => {
    for (const status of ['draft', 'open', 'in_progress']) {
      expect(transitionClassSchema.safeParse({ status }).success).toBe(true);
    }
  });

  it("rejects 'cancelled' — it is not a status, and has a door of its own", () => {
    // #327. Cancellation is `CalendarEntry.cancelledAt`, reached through
    // `POST /api/classes/[id]/cancel`; there is no target status to transition
    // to, and accepting the word here would name a value `ClassStatus` does
    // not have.
    expect(transitionClassSchema.safeParse({ status: 'cancelled' }).success).toBe(false);
  });

  it("rejects 'completed' — completion must run the pricing engine via /complete", () => {
    // A bare status flip to completed would skip pricing, payments, and
    // payment-request notifications entirely (silent revenue loss).
    expect(transitionClassSchema.safeParse({ status: 'completed' }).success).toBe(false);
  });
});

describe('redirect path validation', () => {
  // Every schema that carries a redirect must wire in the same relativePath
  // guard — loosening any one of them reopens the open redirect after
  // that flow's sign-in.
  const parsers: Record<string, (redirect: string) => boolean> = {
    magicLinkSendSchema: (redirect) =>
      magicLinkSendSchema.safeParse({ email: 'a@b.test', redirect }).success,
    passkeyAuthVerifySchema: (redirect) =>
      passkeyAuthVerifySchema.safeParse({ response: { id: 'cred-1' }, challengeId: 'x', redirect })
        .success,
  };

  for (const [name, parse] of Object.entries(parsers)) {
    describe(name, () => {
      it('accepts ordinary relative paths', () => {
        expect(parse('/')).toBe(true);
        expect(parse('/teacher-slug/book/abc?x=1')).toBe(true);
      });

      it('rejects absolute and protocol-relative URLs', () => {
        expect(parse('https://evil.com')).toBe(false);
        expect(parse('//evil.com')).toBe(false);
        expect(parse('')).toBe(false);
      });

      it('rejects backslash variants that browsers normalize to //', () => {
        // `/\evil.com` becomes `//evil.com` in every major browser.
        expect(parse('/\\evil.com')).toBe(false);
        expect(parse('/foo\\bar')).toBe(false);
      });
    });
  }

  it('redirect is optional in both schemas', () => {
    expect(magicLinkSendSchema.safeParse({ email: 'a@b.test' }).success).toBe(true);
    expect(
      passkeyAuthVerifySchema.safeParse({ response: { id: 'cred-1' }, challengeId: 'x' }).success,
    ).toBe(true);
  });

  it('guards the raw helper against browser backslash normalization', () => {
    expect(isSafeRelativePath('/\\evil.com')).toBe(false);
    expect(isSafeRelativePath('\\/evil.com')).toBe(false);
  });

  it('guards the raw helper against WHATWG control-whitespace stripping', () => {
    expect(isSafeRelativePath('/\t/evil.com')).toBe(false);
    expect(isSafeRelativePath('/\r/evil.com')).toBe(false);
    expect(isSafeRelativePath('/\n/evil.com')).toBe(false);
  });
});

describe('passkey verify schemas — response.id', () => {
  // Both verify schemas share one credential id schema; each is run, so
  // neither can drift from the table.
  const parsers: Record<string, (id: string) => boolean> = {
    passkeyRegisterVerifySchema: (id) =>
      passkeyRegisterVerifySchema.safeParse({ response: { id } }).success,
    passkeyAuthVerifySchema: (id) =>
      passkeyAuthVerifySchema.safeParse({ response: { id }, challengeId: 'x' }).success,
  };
  const cases: ReadonlyArray<{ label: string; id: string; accepted: boolean }> = [
    { label: '1364 characters, the bound', id: 'A'.repeat(1364), accepted: true },
    { label: 'both base64url-only characters', id: 'ab-cd_ef', accepted: true },
    { label: '1365 characters', id: 'A'.repeat(1365), accepted: false },
    { label: 'empty', id: '', accepted: false },
    { label: 'padded', id: 'AAAA=', accepted: false },
    { label: 'standard base64 +', id: 'ab+cd', accepted: false },
    { label: 'standard base64 /', id: 'ab/cd', accepted: false },
    { label: 'a NUL byte', id: 'ab\u0000cd', accepted: false },
  ];

  for (const [name, parse] of Object.entries(parsers)) {
    describe(name, () => {
      it.each(cases)('$label → accepted: $accepted', ({ id, accepted }) => {
        expect(parse(id)).toBe(accepted);
      });
    });
  }
});

describe('isLoginRedirectTarget', () => {
  // The predicate `/login`'s own page reads its `?redirect=` param through
  // (`src/app/(public)/login/page.tsx`) — pinned here so a caller building a
  // `/login?redirect=` link (`profile-setup-form.tsx`'s ACCOUNT_EXISTS panel)
  // can assert its own value against the identical rule.
  it('accepts an ordinary relative path', () => {
    expect(isLoginRedirectTarget('/account/privacy')).toBe(true);
    expect(isLoginRedirectTarget('/students/s-1')).toBe(true);
  });

  it('rejects what isSafeRelativePath already rejects', () => {
    expect(isLoginRedirectTarget('//evil.com')).toBe(false);
    expect(isLoginRedirectTarget('/\\evil.com')).toBe(false);
    expect(isLoginRedirectTarget('https://evil.com')).toBe(false);
  });

  it('rejects a path over 200 characters, accepts exactly 200', () => {
    expect(isLoginRedirectTarget('/' + 'a'.repeat(200))).toBe(false);
    expect(isLoginRedirectTarget('/' + 'a'.repeat(199))).toBe(true);
  });

  it('rejects a target that would loop the sign-in flow back on itself', () => {
    expect(isLoginRedirectTarget('/login')).toBe(false);
    expect(isLoginRedirectTarget('/login/anything')).toBe(false);
    expect(isLoginRedirectTarget('/verify')).toBe(false);
    expect(isLoginRedirectTarget('/verify/anything')).toBe(false);
  });

  // The loop guard and the shape check must read the same string. A browser
  // drops the tab and goes to `/login`, so a guard reading the raw value
  // waves through the loop it exists to stop — which is what it did until
  // #197's review found it.
  it('rejects a looping target wearing the whitespace a browser strips', () => {
    expect(isLoginRedirectTarget('/\tlogin')).toBe(false);
    expect(isLoginRedirectTarget('/\nverify')).toBe(false);
    expect(isLoginRedirectTarget('/log\rin')).toBe(false);
  });
});

describe('class size caps', () => {
  const base = {
    teacherRoomId: '4f7c2a10-1111-4222-8333-444455556666',
    classType: 'Hatha',
    date: '2099-06-01',
    startTime: '09:00',
    durationMinutes: 60,
    roomCost: 20,
    minRate: 10,
    targetRate: 20,
    cancelDeadline: 'HOURS_24',
  };

  it('accepts sizes up to the cap', () => {
    const result = createClassSchema.safeParse({
      ...base,
      minStudents: 1,
      maxStudents: MAX_CLASS_SIZE,
    });
    expect(result.success).toBe(true);
  });

  it('rejects sizes above the cap — the public page allocates per seat', () => {
    const result = createClassSchema.safeParse({
      ...base,
      minStudents: 100_000_000,
      maxStudents: 100_000_000,
    });
    expect(result.success).toBe(false);
  });
});

describe('createClassSchema', () => {
  // #146. templateId was accepted here and written straight into
  // prisma.class.create with no ownership check. It is server-set —
  // class-generator.ts sets it when a template materialises an instance — so
  // the fix was to stop declaring it, not to validate it.
  //
  // A failure here is a decision, not a chore: the handler now names every
  // field it writes, so a new key here is inert until the handler is edited
  // too — but it means a client may send that name, and it is one handler edit
  // away from being written.
  it('accepts exactly the client-settable create field set', () => {
    // Both arms of the format union, so a key either one declares is listed.
    const keys = new Set(createClassSchema.def.out.options.flatMap((arm) => Object.keys(arm.shape)));
    expect([...keys].sort()).toEqual([
      'autoCancelCheck',
      'cancelDeadline',
      'classType',
      'date',
      'description',
      'durationMinutes',
      'format',
      'isPrivate',
      'maxStudents',
      'minRate',
      'minStudents',
      'pricingMode',
      'roomCost',
      'startTime',
      'targetRate',
      'teacherRoomId',
      'vatPercent',
      'videoUrl',
    ]);
  });

  describe('the class format union (#911)', () => {
    const room = '4f7c2a10-1111-4222-8333-444455556666';
    const common = {
      classType: 'Hatha', date: '2099-06-01', startTime: '09:00', durationMinutes: 60,
      minRate: 10, targetRate: 20, minStudents: 1, maxStudents: 4,
    };

    it('reads a body without a format as in person', () => {
      const r = createClassSchema.safeParse({ ...common, teacherRoomId: room, roomCost: 5 });
      expect(r.success && r.data.format).toBe('in_person');
    });

    it('takes an online body with no room, no room cost and a normalised link', () => {
      const r = createClassSchema.safeParse({ ...common, format: 'online', videoUrl: ' https://Meet.Example.com/a ' });
      expect(r.success && r.data.format === 'online' && r.data.videoUrl).toBe('https://meet.example.com/a');
    });

    it.each([
      ['a room', { teacherRoomId: room }],
      ['a room cost', { roomCost: 5 }],
      ['an http link', { videoUrl: 'http://meet.example.com/a' }],
    ])('refuses an online body with %s', (_label, extra) => {
      expect(createClassSchema.safeParse({ ...common, format: 'online', ...extra }).success).toBe(false);
    });

    it('takes an in-person body with videoUrl null or absent', () => {
      expect(createClassSchema.safeParse({ ...common, teacherRoomId: room, roomCost: 5, videoUrl: null }).success).toBe(true);
      expect(createClassSchema.safeParse({ ...common, teacherRoomId: room, roomCost: 5 }).success).toBe(true);
    });

    it('refuses an in-person body with a link', () => {
      const r = createClassSchema.safeParse({ ...common, teacherRoomId: room, roomCost: 5, videoUrl: 'https://a.example.com' });
      expect(r.success).toBe(false);
    });

    it('runs the economics rules on an online body, where the room cost is 0', () => {
      const r = createClassSchema.safeParse({ ...common, format: 'online', minRate: -1, targetRate: 20 });
      expect(r.success).toBe(false);
    });
  });

  it('reports every broken economics rule at once, not just the first (#221)', () => {
    const result = createClassSchema.safeParse({
      teacherRoomId: '4f7c2a10-1111-4222-8333-444455556666',
      classType: 'Hatha',
      date: '2099-06-01',
      startTime: '09:00',
      durationMinutes: 60,
      roomCost: 20,
      minRate: 30,
      targetRate: 20,
      minStudents: 8,
      maxStudents: 4,
    });
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.issues.map((i) => i.message)).toEqual([
      'minStudents cannot exceed maxStudents',
      'minRate cannot exceed targetRate',
    ]);
  });
});

describe('createStudioClassSchema', () => {
  // #148. templateId and studentCount reached prisma.studioClass.create through
  // a rest spread, so neither name appeared in the handler at all.
  it('accepts exactly the client-settable studio create field set', () => {
    expect(Object.keys(createStudioClassSchema.shape).sort()).toEqual([
      'bookingUrl',
      'classType',
      'date',
      'durationMinutes',
      'hourlyRate',
      'location',
      'startTime',
    ]);
  });
});

describe('the studio booking link (#916)', () => {
  const template = {
    classType: 'Hatha',
    dayOfWeek: 1,
    startTime: '10:00',
    durationMinutes: 60,
    location: 'Studio',
    hourlyRate: 40,
  };
  const studioClass = { ...template, date: '2099-01-05' };
  const { dayOfWeek: _dayOfWeek, ...studioClassBase } = studioClass;
  void _dayOfWeek;
  const bodies = [
    ['createStudioClassTemplateSchema', (bookingUrl: unknown) => createStudioClassTemplateSchema.safeParse({ ...template, bookingUrl })],
    ['updateStudioClassTemplateSchema', (bookingUrl: unknown) => updateStudioClassTemplateSchema.safeParse({ bookingUrl })],
    ['createStudioClassSchema', (bookingUrl: unknown) => createStudioClassSchema.safeParse({ ...studioClassBase, bookingUrl })],
    ['updateStudioClassSchema', (bookingUrl: unknown) => updateStudioClassSchema.safeParse({ bookingUrl })],
  ] as const;

  describe.each(bodies)('%s', (_name, parse) => {
    it('accepts and normalises an https link', () => {
      const r = parse(' https://Studio.example/book ');
      expect(r.success && (r.data as { bookingUrl?: string | null }).bookingUrl).toBe('https://studio.example/book');
    });

    it('maps an empty string to null', () => {
      const r = parse('   ');
      expect(r.success && (r.data as { bookingUrl?: string | null }).bookingUrl).toBeNull();
    });

    it('refuses http with the secure-link message', () => {
      const r = parse('http://studio.example');
      expect(r.success).toBe(false);
      if (r.success) return;
      expect(r.error.issues.map((i) => i.message)).toEqual([BOOKING_LINK_MESSAGES.not_https]);
    });

    it('refuses javascript: as not https', () => {
      const r = parse('javascript:alert(1)');
      expect(r.success).toBe(false);
      if (r.success) return;
      expect(r.error.issues.map((i) => i.message)).toEqual([BOOKING_LINK_MESSAGES.not_https]);
    });
  });

  it('is optional on the create bodies', () => {
    expect(createStudioClassTemplateSchema.safeParse(template).success).toBe(true);
    expect(createStudioClassSchema.safeParse(studioClassBase).success).toBe(true);
  });
});

describe('updateClassSchema', () => {
  it('accepts partial payloads — every economic field is optional', () => {
    // A locked-class save omits all economic fields.
    expect(updateClassSchema.safeParse({ description: 'Bring a mat.' }).success).toBe(true);
    expect(updateClassSchema.safeParse({ minRate: 30 }).success).toBe(true);
  });

  it('accepts a partial inversion — the rule is checked on the merged row in the service (#221)', () => {
    expect(updateClassSchema.safeParse({ minRate: 30, targetRate: 20 }).success).toBe(true);
    expect(updateClassSchema.safeParse({ minStudents: 8, maxStudents: 4 }).success).toBe(true);
  });

  it('rejects unknown fields — the schema is strict', () => {
    expect(updateClassSchema.safeParse({ status: 'completed' }).success).toBe(false);
  });

  // Guards the teacher-editable allowlist in class-lifecycle.ts from the one
  // drift its compile-time pins cannot see. Those pins compare the allowlist
  // against `keyof ClassUpdateData`, and that type re-adds `date` via an
  // intersection — so `date` is in `keyof` whether or not this schema declares
  // it, and dropping it here leaves both pins green. Reading the real schema
  // object catches it, and names the field.
  //
  // A failure here is a decision, not a chore: adding a key means granting
  // teachers write access to that column. Read the allowlist's doc comment
  // before updating this list.
  it('accepts exactly the teacher-editable field set', () => {
    expect(Object.keys(updateClassSchema.shape).sort()).toEqual([
      'classType',
      'date',
      'description',
      'durationMinutes',
      'isPrivate',
      'maxStudents',
      'minRate',
      'minStudents',
      'pricingMode',
      'roomCost',
      'startTime',
      'targetRate',
      'vatPercent',
      'videoUrl',
    ]);
  });
});

describe('isoDate (via updateClassSchema.date)', () => {
  /**
   * The rolled-over calendar date. `new Date('2026-02-31')` is NOT
   * `Invalid Date` — V8 rejects an out-of-range MONTH and silently NORMALISES
   * an out-of-range DAY, so it parses as 2026-03-03. The previous
   * `!Number.isNaN(getTime())` refine therefore accepted it, and
   * `PUT /api/classes/[id]` answered 200 having moved the class three days
   * past the date the caller sent, reporting that as success.
   *
   * `CalendarEntry.date` is the column `reapClosedWaitlistEntries` reads before
   * permanently deletes a class's waitlist, so a silently rewritten value here
   * is not a cosmetic wrong answer — it is a date nobody chose deciding what
   * gets deleted.
   *
   * February is not the only case and the table says so: 31 April, 31 June and
   * 31 November roll the same way, and the leap-year pair is included because
   * a naive "day <= 31" check would pass 2026-02-29 while the calendar does
   * not — and 2028 is a leap year, so the same string is legal two years
   * later. Any implementation that special-cases lengths rather than
   * round-tripping fails at least one row here.
   */
  it.each([
    ['2026-02-31', 'February has no 31st'],
    ['2026-02-30', 'nor a 30th'],
    ['2026-02-29', '2026 is not a leap year'],
    ['2026-04-31', 'April has 30 days'],
    ['2026-06-31', 'June has 30 days'],
    ['2026-11-31', 'November has 30 days'],
  ])('rejects %s — %s', (date) => {
    expect(updateClassSchema.safeParse({ date }).success).toBe(false);
  });

  it.each([
    ['2026-02-28', 'the last real day of a non-leap February'],
    ['2028-02-29', 'a real leap day'],
    ['2026-01-31', 'a genuine 31st'],
    ['2026-12-31', 'the last day of a year'],
  ])('still accepts %s — %s', (date) => {
    expect(updateClassSchema.safeParse({ date }).success).toBe(true);
  });

  /**
   * The regex conjunct, which the round-trip alone does not cover: a
   * `Date`-parseable string in another format would round-trip to a different
   * string and be rejected for the wrong reason, so both halves are pinned
   * rather than one standing in for the other.
   */
  it.each(['2026-6-01', '06/01/2026', '2026-06-01T00:00:00Z', 'tomorrow'])(
    'rejects %s — not YYYY-MM-DD',
    (date) => {
      expect(updateClassSchema.safeParse({ date }).success).toBe(false);
    },
  );
});

describe('createClassTemplateSchema', () => {
  it('reports every broken economics rule at once, not just the first (#221)', () => {
    const result = createClassTemplateSchema.safeParse({
      teacherRoomId: '4f7c2a10-1111-4222-8333-444455556666',
      classType: 'Hatha',
      dayOfWeek: 1,
      startTime: '09:00',
      durationMinutes: 60,
      roomCost: 20,
      minRate: 30,
      targetRate: 20,
      minStudents: 8,
      maxStudents: 4,
    });
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.issues.map((i) => i.message)).toEqual([
      'minStudents cannot exceed maxStudents',
      'minRate cannot exceed targetRate',
    ]);
  });

  describe('online (#911)', () => {
    const online = {
      format: 'online',
      classType: 'Zoom flow',
      dayOfWeek: 1,
      startTime: '09:00',
      durationMinutes: 60,
      minRate: 10,
      targetRate: 20,
      minStudents: 2,
      maxStudents: 8,
    };

    it('takes no room and no room cost, and normalises the link', () => {
      const result = createClassTemplateSchema.safeParse({ ...online, videoUrl: ' https://meet.jit.si/Weekly ' });
      expect(result.success).toBe(true);
      if (!result.success) return;
      expect(result.data).toMatchObject({ format: 'online', videoUrl: 'https://meet.jit.si/Weekly' });
    });

    it('refuses a room, a room cost above 0, and a link that is not https', () => {
      expect(createClassTemplateSchema.safeParse({ ...online, teacherRoomId: '4f7c2a10-1111-4222-8333-444455556666' }).success).toBe(false);
      expect(createClassTemplateSchema.safeParse({ ...online, roomCost: 5 }).success).toBe(false);
      expect(createClassTemplateSchema.safeParse({ ...online, videoUrl: 'http://meet.jit.si/x' }).success).toBe(false);
    });

    it('refuses a link on an in-person body', () => {
      const { format: _format, ...rest } = online;
      void _format;
      const result = createClassTemplateSchema.safeParse({
        ...rest,
        teacherRoomId: '4f7c2a10-1111-4222-8333-444455556666',
        roomCost: 20,
        videoUrl: 'https://meet.jit.si/x',
      });
      expect(result.success).toBe(false);
    });
  });
});

describe('updateClassTemplateSchema', () => {
  it('accepts a partial inversion — the rule is checked on the merged row in the service (#221)', () => {
    expect(updateClassTemplateSchema.safeParse({ minRate: 30, targetRate: 20 }).success).toBe(true);
    expect(updateClassTemplateSchema.safeParse({ minStudents: 8, maxStudents: 4 }).success).toBe(true);
  });

  it('accepts a format switch with no room, and leaves the shape to the service (#911)', () => {
    expect(updateClassTemplateSchema.safeParse({ format: 'online', teacherRoomId: null, roomCost: 0 }).success).toBe(true);
    // Contradicts its format, but the format may be the stored one: the merged row decides.
    expect(updateClassTemplateSchema.safeParse({ videoUrl: 'https://meet.jit.si/x' }).success).toBe(true);
    expect(updateClassTemplateSchema.safeParse({ videoUrl: 'http://meet.jit.si/x' }).success).toBe(false);
    expect(updateClassTemplateSchema.safeParse({ format: 'hybrid' }).success).toBe(false);
  });

  // Mirrors the updateClassSchema key-set test. Less load-bearing here —
  // ClassTemplateUpdateData is a straight z.infer with no intersection, so the
  // reverse pin has no blind spot to compensate for — but it fails naming the
  // field, and it guards against someone introducing an intersection later.
  //
  // A failure here is a decision, not a chore: adding a key grants teachers
  // write access to that column. Read the allowlist's doc comment in
  // class-template-lifecycle.ts before updating this list.
  it('accepts exactly the teacher-editable field set', () => {
    expect(Object.keys(updateClassTemplateSchema.shape).sort()).toEqual([
      'autoCancelCheck',
      'cancelDeadline',
      'classType',
      'dayOfWeek',
      'description',
      'durationMinutes',
      'format',
      'isPrivate',
      'maxStudents',
      'minRate',
      'minStudents',
      'pricingMode',
      'roomCost',
      'startTime',
      'targetRate',
      'teacherRoomId',
      'vatPercent',
      'videoUrl',
    ]);
  });
});

describe('updateStudioClassTemplateSchema', () => {
  // Mirrors the updateClassTemplateSchema key-set test above, and exists for
  // the reason #114 measured: `.strict()` means an undeclared key is a 400, so
  // the ONLY way a forbidden column reaches `studioClassTemplate.update` is by
  // being declared here. A failure below is therefore a decision, not a chore.
  //
  // Read `PlainUpdateForbiddenStudioTemplateField`'s doc comment in
  // `studio-class-template-lifecycle.ts` before adding a key. Adding one that
  // names a column on that list is refused by a compile-time pin, not by this
  // test — this test is what makes an *authorized* addition deliberate.
  it('accepts exactly the teacher-editable field set', () => {
    expect(Object.keys(updateStudioClassTemplateSchema.shape).sort()).toEqual([
      'bookingUrl',
      'classType',
      'dayOfWeek',
      'durationMinutes',
      'hourlyRate',
      'location',
      'startTime',
    ]);
  });
});

describe('updateTeacherSchema.defaultTimezone', () => {
  it('accepts zones Intl can resolve', () => {
    expect(updateTeacherSchema.safeParse({ defaultTimezone: 'Europe/Amsterdam' }).success).toBe(true);
    expect(updateTeacherSchema.safeParse({ defaultTimezone: 'UTC' }).success).toBe(true);
  });

  it('accepts legacy aliases — the reason for the construct-probe over supportedValuesOf', () => {
    expect(updateTeacherSchema.safeParse({ defaultTimezone: 'Europe/Kiev' }).success).toBe(true);
  });

  it('rejects strings Intl cannot resolve', () => {
    expect(updateTeacherSchema.safeParse({ defaultTimezone: 'Not/AZone' }).success).toBe(false);
    expect(updateTeacherSchema.safeParse({ defaultTimezone: '' }).success).toBe(false);
  });

  it('stores a renamed zone under its current IANA name', () => {
    const parsed = updateTeacherSchema.parse({ defaultTimezone: 'Europe/Kiev' });
    expect(parsed.defaultTimezone).toBe('Europe/Kyiv');
  });
});

describe('updateTeacherSchema.defaultVatPercent (#833)', () => {
  it.each([0, 9, 14.975, 100])('accepts %s', (v) => {
    expect(updateTeacherSchema.safeParse({ defaultVatPercent: v }).success).toBe(true);
  });
  it.each([
    [-1, "VAT can't be negative."],
    [101, 'Keep VAT to 100% or less.'],
    [8.1234, 'Use at most 3 decimals for VAT.'],
  ])('refuses %s with its copy', (v, message) => {
    const r = updateTeacherSchema.safeParse({ defaultVatPercent: v });
    expect(r.success).toBe(false);
    expect(r.error?.issues[0]?.message).toBe(message);
  });
  it('refuses a string', () => {
    expect(updateTeacherSchema.safeParse({ defaultVatPercent: '9' }).success).toBe(false);
  });
});

describe('teacherProfileSchema.defaultTimezone', () => {
  const base = { firstName: 'A', lastName: 'B', bio: '', pageSlug: 'zone-test' };

  it('keeps a detected zone under its current IANA name', () => {
    expect(teacherProfileSchema.parse({ ...base, defaultTimezone: 'Asia/Calcutta' }).defaultTimezone)
      .toBe('Asia/Kolkata');
    expect(teacherProfileSchema.parse({ ...base, defaultTimezone: 'Pacific/Auckland' }).defaultTimezone)
      .toBe('Pacific/Auckland');
  });

  it('drops a detected zone the server cannot use, rather than refusing the signup', () => {
    expect(teacherProfileSchema.parse({ ...base, defaultTimezone: 'Not/AZone' }).defaultTimezone)
      .toBeUndefined();
  });
});

describe('updateStudentSchema.incomeTier', () => {
  it('accepts every tier in range', () => {
    for (const tier of [1, 2, 3, 4, 5]) {
      expect(updateStudentSchema.safeParse({ incomeTier: tier }).success).toBe(true);
    }
  });

  it('rejects out-of-range and non-integer tiers', () => {
    for (const bad of [0, 6, -1, 3.5]) {
      expect(updateStudentSchema.safeParse({ incomeTier: bad }).success).toBe(false);
    }
  });

  it('keeps a message that names the range', () => {
    // A literal union would say "invalid literal value" instead. The wire
    // type is narrowed with .refine precisely to keep this readable.
    const result = updateStudentSchema.safeParse({ incomeTier: 9 });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0]?.message).toContain('1-5');
    }
  });
});

describe('updateStudentSchema — contact fields (#714)', () => {
  it('omits absent keys, so an empty body stays empty', () => {
    const r = updateStudentSchema.safeParse({});
    expect(r.success).toBe(true);
    expect(Object.keys(r.success ? r.data : {})).toEqual([]);
  });

  it.each(['phone', 'address'] as const)('%s: trims, and stores "" / whitespace / null as null', (key) => {
    expect(updateStudentSchema.parse({ [key]: '  x  ' })[key]).toBe('x');
    expect(updateStudentSchema.parse({ [key]: '' })[key]).toBeNull();
    expect(updateStudentSchema.parse({ [key]: '   ' })[key]).toBeNull();
    expect(updateStudentSchema.parse({ [key]: null })[key]).toBeNull();
  });

  it('caps phone at 40 and address at 300', () => {
    expect(updateStudentSchema.safeParse({ phone: '1'.repeat(40) }).success).toBe(true);
    expect(updateStudentSchema.safeParse({ phone: '1'.repeat(41) }).success).toBe(false);
    expect(updateStudentSchema.safeParse({ address: 'a'.repeat(300) }).success).toBe(true);
    expect(updateStudentSchema.safeParse({ address: 'a'.repeat(301) }).success).toBe(false);
  });

  it('keeps newlines in an address', () => {
    expect(updateStudentSchema.parse({ address: 'Straat 1\n1011 AB Amsterdam' }).address)
      .toBe('Straat 1\n1011 AB Amsterdam');
  });

  it('birthday: date-only becomes UTC midnight; "" and null become null', () => {
    expect(updateStudentSchema.parse({ birthday: '1990-01-01' }).birthday)
      .toEqual(new Date('1990-01-01T00:00:00.000Z'));
    expect(updateStudentSchema.parse({ birthday: '' }).birthday).toBeNull();
    expect(updateStudentSchema.parse({ birthday: null }).birthday).toBeNull();
  });

  it.each(['not-a-date', '2023-02-30', '1990-01-01T00:00:00+02:00', '2999-01-01'])(
    'birthday: refuses %j with an issue on the birthday path',
    (birthday) => {
      const r = updateStudentSchema.safeParse({ birthday });
      expect(r.success).toBe(false);
      expect(r.success ? [] : r.error.issues.map((i) => i.path.join('.'))).toEqual(['birthday']);
    },
  );

  // The two refusals tell the student different things to fix.
  it.each([
    ['1880-05-01', /between 1900 and today/],
    ['2023-02-30', /real date/],
  ] as const)('birthday: %j gets the message for its own reason', (birthday, copy) => {
    const r = updateStudentSchema.safeParse({ birthday });
    expect(r.success ? '' : r.error.issues[0]?.message).toMatch(copy);
  });
});

describe('the character rule on the profile, contact and bank fields (#769)', () => {
  it('a bio keeps its line breaks and edge whitespace, and refuses a control character', () => {
    expect(fieldAt('teacherProfileSchema', 'bio').parse(' Line one\nLine two ')).toBe(' Line one\nLine two ');
    expect(fieldAt('updateTeacherSchema', 'bio').safeParse('a\u0000b').success).toBe(false);
  });

  it('phone refuses a line break; address keeps one; both refuse a bidi override', () => {
    expect(updateStudentSchema.safeParse({ phone: '06\n1234' }).success).toBe(false);
    expect(updateStudentSchema.safeParse({ phone: '06\u202E1234' }).success).toBe(false);
    expect(updateStudentSchema.safeParse({ address: 'Straat 1\u202E' }).success).toBe(false);
  });

  it('bank fields strip a pasted edge newline and refuse a hidden character mid-value', () => {
    const parsed = schemas.bankAccountSchema.parse({ holderName: ' A. Teacher\n', iban: 'NL91 ABNA 0417 1643 00\n' });
    expect(parsed).toEqual({ holderName: 'A. Teacher', iban: 'NL91 ABNA 0417 1643 00' });
    expect(schemas.bankAccountSchema.safeParse({ holderName: 'A.\u202ETeacher' }).success).toBe(false);
    expect(schemas.bankAccountSchema.safeParse({ holderName: 'A', iban: 'NL91\u200BABNA' }).success).toBe(false);
  });
});

describe('paymentLinkSchema', () => {
  it('trims a pasted trailing newline', () => {
    expect(schemas.paymentLinkSchema.parse({ paymentLink: 'https://revolut.me/anna\n' })).toEqual({
      paymentLink: 'https://revolut.me/anna',
    });
  });
  it('refuses a hidden character mid-value', () => {
    expect(schemas.paymentLinkSchema.safeParse({ paymentLink: 'https://revolut.me/a\u202Eb' }).success).toBe(false);
  });
  it('refuses an extra key', () => {
    expect(schemas.paymentLinkSchema.safeParse({ paymentLink: 'https://a.example/', extra: 1 }).success).toBe(false);
  });
  it('refuses a string past twice the stored bound and accepts one at it', () => {
    const at = 'a'.repeat(PAYMENT_LINK_MAX * 2);
    expect(schemas.paymentLinkSchema.safeParse({ paymentLink: at }).success).toBe(true);
    expect(schemas.paymentLinkSchema.safeParse({ paymentLink: `${at}a` }).success).toBe(false);
  });
});

describe('passkeyRevokeSchema', () => {
  it.each([
    ['accepts 256 characters', { token: 'a'.repeat(256) }, { token: 'a'.repeat(256) }],
    ['trims the token', { token: ' abc ' }, { token: 'abc' }],
  ])('%s', (_name, input, expected) => {
    expect(schemas.passkeyRevokeSchema.parse(input)).toEqual(expected);
  });

  it.each([
    ['257 characters', { token: 'a'.repeat(257) }],
    ['whitespace only', { token: '   ' }],
    ['empty', { token: '' }],
    ['a number', { token: 123 }],
  ])('rejects %s', (_name, input) => {
    expect(schemas.passkeyRevokeSchema.safeParse(input).success).toBe(false);
  });
});

describe('updateTeacherSchema.pageSlug', () => {
  it('rejects reserved slugs on update, not just on signup', () => {
    expect(updateTeacherSchema.safeParse({ pageSlug: 'settings' }).success).toBe(false);
    expect(updateTeacherSchema.safeParse({ pageSlug: 'api' }).success).toBe(false);
    expect(updateTeacherSchema.safeParse({ pageSlug: 'updates' }).success).toBe(false);
    expect(updateTeacherSchema.safeParse({ pageSlug: 'my-yoga' }).success).toBe(true);
  });
});

describe('pageSlugField', () => {
  it('accepts lowercase alphanumeric with hyphens', () => {
    expect(pageSlugField.parse('anna-devries')).toBe('anna-devries');
  });

  it('rejects uppercase and spaces', () => {
    expect(() => pageSlugField.parse('Anna DeVries')).toThrow();
  });

  // 'signup' is new here: a static /signup route shadows any teacher who
  // claimed it, because a static segment beats the [slug] dynamic one.
  it.each(['signup', 'login', 'schedule', 'api', 'start', 'payout-pause', 'passkey-revoke', 'embed', 'feed'])('rejects the reserved slug %s', (slug) => {
    expect(() => pageSlugField.parse(slug)).toThrow('That address is reserved.');
  });

  // Names no route holds yet: pages the site may grow, and names that would
  // make a teacher's page read as the platform's own.
  it.each(['home', 'about-us', 'contact-us', 'privacy', 'impressum', 'yoga', 'fair-yoga', 'official', 'dashboard', 'alternatives', 'www', 'icons'])(
    'rejects the reserved slug %s, which no route holds yet',
    (slug) => {
      expect(() => pageSlugField.parse(slug)).toThrow('That address is reserved.');
    },
  );

  it('reserves only the exact name, so a slug containing one stays available', () => {
    expect(pageSlugField.parse('anna-yoga')).toBe('anna-yoga');
  });

  // Every static first segment of the app, inside route groups at any depth,
  // beats `(public)/[slug]`, and so does every top-level entry of `public/`; a
  // slug equal to one would never reach its teacher's page.
  it('reserves every static top-level route segment and public/ name', () => {
    const app = path.resolve(__dirname, '../app');
    const entries = (dir: string) => readdirSync(dir, { withFileTypes: true });
    // A metadata image generated from code (`opengraph-image.tsx`, `icon.ts`, …)
    // serves at its bare name, with no extension, so it claims a segment the way
    // a folder does. A static one keeps its extension, which no slug can carry.
    const GENERATED_IMAGE = /^((?:opengraph|twitter)-image|icon|apple-icon)\d*\.[jt]sx?$/;
    const segments = (dir: string): string[] =>
      entries(dir).flatMap((d) => {
        if (d.isFile()) return GENERATED_IMAGE.test(d.name) ? [d.name.replace(/\.[jt]sx?$/, '')] : [];
        if (!d.isDirectory()) return [];
        return /^\(.+\)$/.test(d.name) ? segments(path.join(dir, d.name)) : [d.name];
      });
    const statics = segments(app).filter((name) => !name.startsWith('['));
    const publicNames = entries(path.resolve(__dirname, '../../public')).map((d) => d.name);
    expect(statics.length).toBeGreaterThan(0);
    expect(publicNames.length).toBeGreaterThan(0);
    expect([...statics, ...publicNames].filter((name) => pageSlugField.safeParse(name).success)).toEqual([]);
  });
});

describe('a request-sized value parses in linear time (#769)', () => {
  const FIELDS = {
    'a person name': fieldAt('createInvitationSchema', 'firstName'),
    'a class type': fieldAt('createClassSchema', 'classType'),
    'an email': fieldAt('createInvitationSchema', 'email'),
    'the page slug': pageSlugField,
    'a bank field': fieldAt('bankAccountSchema', 'iban'),
    'a payment link': fieldAt('paymentLinkSchema', 'paymentLink'),
    'a phone': fieldAt('updateStudentSchema', 'phone'),
    'an address': fieldAt('updateStudentSchema', 'address'),
  } as const;

  const cases = Object.entries(FIELDS).flatMap(([name, schema]) =>
    Object.entries(ADVERSARIAL_MEGABYTE).map(([shape, value]) => ({ name, schema, shape, value })),
  );

  it.each(cases)(
    '$name refuses $shape within the budget',
    ({ schema, value }) => {
      const { ms, success } = millisecondsToParse(schema, value);
      expect(success).toBe(false);
      expect(ms).toBeLessThan(PARSE_BUDGET_MS);
    },
    TIMING_TEST_TIMEOUT_MS,
  );

  it('an over-long email reports its length only: the format check does not read it', () => {
    // Not email-shaped, so a format check that ran would add an issue of its own.
    const result = fieldAt('createInvitationSchema', 'email').safeParse(`not an email ${'a'.repeat(EMAIL_MAX)}`);
    expect(result.error?.issues.map((issue) => issue.code)).toEqual(['too_big']);
  });

  it('an over-long page slug reports its length only: the pattern and reserved check do not read it', () => {
    const result = pageSlugField.safeParse(`Not A Slug ${'a'.repeat(PAGE_SLUG_MAX)}`);
    expect(result.error?.issues.map((issue) => issue.code)).toEqual(['too_big']);
  });
});

/**
 * Field names the server owns. A schema declaring one of these is saying a
 * client may set that column — which is occasionally right and usually a
 * defect, so every instance has to be named in EXPECTED below with a reason.
 *
 * This exists because the per-form pins in the two create wizards are opt-in: a
 * new route with a new form carries no protection until someone remembers to
 * write one. #146 and #148 were both server-set `templateId` reaching a Prisma
 * create from a request body — found 45 minutes apart by the same sweep, on two
 * routes that had no reason to be compared. This is the create-side counterpart
 * to `PlainUpdateForbiddenClassField` (`src/services/class-lifecycle.ts`).
 *
 * Scope: the guard below reads the top-level `.shape` keys of schemas exported
 * from `src/lib/schemas.ts` — every schema in this repo is declared there. A
 * server-owned name nested inside a sub-object (rather than a top-level key)
 * would not be seen by `Object.keys(shape)`.
 *
 * Curation: `SERVER_OWNED_FIELDS` below is hand-curated, not derived from the
 * Prisma schema. A newly added server-set column is not covered until someone
 * adds its name here — nothing pins this list against the full set of
 * server-set columns across the models it draws from.
 *
 * Out of scope entirely: client-supplied cross-tenant foreign keys such as
 * `classId`, `roomId` and `teacherRoomId`. Those are legitimately client-set on
 * eight schemas (createClassSchema, createClassTemplateSchema,
 * updateClassTemplateSchema, createTeacherRoomSchema, createRegistrationSchema,
 * createWaitlistSchema, claimWaitlistSchema, createAnnouncementSchema), so this
 * register doesn't — and shouldn't — name them. A new route that accepts one of
 * those with no ownership check would pass this guard.
 *
 * `isActive`, `createdAt` and `updatedAt` were added by #114. `isActive` is the
 * one with teeth: it exists on exactly two models (`ClassTemplate`,
 * `StudioClassTemplate`), and on both a plain `PUT` flipping it would bypass
 * the transaction-and-generate path `PATCH` owns. Both template families now
 * also refuse it at compile time, so this is the generalisation — it covers
 * every schema in the repo, including ones nobody has written yet. Measured
 * when added: no exported schema declared any of the three, so none needed an
 * EXPECTED entry.
 *
 * `createdAt` and `updatedAt` are a different kind of entry from every other
 * name here, and that is worth stating rather than leaving to be noticed.
 * The other twenty-two encode AUTHORIZATION — a client must not set this
 * column. These two encode PRISMA HYGIENE. They are also the two most widely
 * present columns in the schema and the two likeliest in this repo to arrive
 * later as a legitimate top-level request key: a keyset-pagination cursor, a
 * date-range filter, an optimistic-concurrency token. Each such arrival gets
 * repaired by an EXPECTED entry — which is the reflexive grant this register
 * is criticised for inviting, in the very docblock of
 * `PlainUpdateForbiddenStudioTemplateField`. Kept because nothing declares
 * them today and the cost of the first legitimate one is a reviewed EXPECTED
 * line, not a silent hole; recorded because that trade is real and runs the
 * other way from `isActive`'s.
 */
const SERVER_OWNED_FIELDS = [
  'accountId', 'archivedAt', 'cancelledAt', 'claimedAt', 'createdAt',
  'createdById', 'date', 'effectiveTeacherRate', 'id', 'isActive', 'isArchived',
  'isPublic', 'kind', 'paidAt', 'scheduleRuleId', 'settingsLocked',
  'status', 'studentId', 'teacherId', 'tierAtBooking',
  'tierSelectedAt', 'totalRevenue', 'totalStudents', 'updatedAt',
  'withdrawnCount',
] as const;

// Every name above must be a real column on one of the models in this union.
// Without this a typo would sit in the list protecting nothing while looking
// like protection. Fails naming the offender. A legitimate server-owned name
// that lives only on a model outside this union (e.g. TeacherStudent,
// Session) would fail this pin too — the fix there is to grow the union, not to
// delete the name.
//
// The union is deliberately wider than the names currently registered: a model
// missing here is an obstacle to *adding* a legitimate name later
// (WaitlistEntry.position, Notification.readAt), because the addition would
// fail this pin and read as a typo.
//
// `ScheduleRule` (issue 298) is what makes `isActive`/`isArchived`/
// `archivedAt`/`withdrawnCount`/`teacherId` still real columns here: all five
// left `ClassTemplate`/`StudioClassTemplate` for it.
type AnyModelKey =
  | keyof Prisma.ClassUncheckedUpdateManyInput
  | keyof Prisma.StudioClassUncheckedUpdateManyInput
  | keyof Prisma.StudentUncheckedUpdateManyInput
  | keyof Prisma.TeacherUncheckedUpdateManyInput
  | keyof Prisma.RoomUncheckedUpdateManyInput
  | keyof Prisma.RegistrationUncheckedUpdateManyInput
  | keyof Prisma.PaymentUncheckedUpdateManyInput
  | keyof Prisma.ClassTemplateUncheckedUpdateManyInput
  | keyof Prisma.WaitlistEntryUncheckedUpdateManyInput
  | keyof Prisma.NotificationUncheckedUpdateManyInput
  | keyof Prisma.AnnouncementUncheckedUpdateManyInput
  | keyof Prisma.StudentPrivacyUncheckedUpdateManyInput
  | keyof Prisma.StudioClassTemplateUncheckedUpdateManyInput
  | keyof Prisma.TeacherRoomUncheckedUpdateManyInput
  | keyof Prisma.ScheduleRuleUncheckedUpdateManyInput
  | keyof Prisma.CalendarEntryUncheckedUpdateManyInput;

const _serverOwnedNamesExist: NoneOf<
  Exclude<(typeof SERVER_OWNED_FIELDS)[number], AnyModelKey>
> = true;
void _serverOwnedNamesExist;

/**
 * Every schema that legitimately declares one, and why. Some are marked
 * KNOWN GAP rather than endorsements — they are recorded here, beside the
 * guard, so the next person to touch that schema reads the gap instead of
 * rediscovering it.
 */
const EXPECTED: Record<string, readonly string[]> = {
  // The client books the class onto a calendar day. `date` is `@db.Date`:
  // the schema validates the YYYY-MM-DD string, and the create handler passes
  // it through `new Date(...)` (UTC midnight) before Prisma sees it.
  createClassSchema: ['date'],
  // A teacher registers a student from their own roster; ownership is checked
  // in `src/app/api/registrations/route.ts`'s POST handler, where the acting
  // teacher's `TeacherStudent` link to the target student is looked up and a
  // missing link 403s before the registration is created.
  createRegistrationSchema: ['studentId'],
  // Whether a newly created room is shared is legitimately the creator's call.
  createRoomSchema: ['isPublic'],
  // A manual studio row is booked onto a calendar day, same shape as the
  // class family above: validated as a string, handed to Prisma as UTC
  // midnight by the create route.
  createStudioClassSchema: ['date'],
  // This schema *is* the state machine's input. 'completed' is deliberately
  // absent so completion must go through the route that runs pricing.
  transitionClassSchema: ['status'],
  // Admitted with #194's edit screen: moving a class to another day is the
  // point of the screen. Same transform as its create twin — the route turns
  // the validated string into a Date before the service write.
  updateClassSchema: ['date'],
  // The student chooses which teacher's settings to change. The TeacherStudent
  // link is checked in the route as of this branch.
  updatePrivacySchema: ['teacherId'],
  // Attendance status on the teacher's own class.
  updateRegistrationSchema: ['status'],
  // KNOWN GAP: a client can backdate or null a cancellation timestamp (forward-
  // dating is clamped to now by the route; issue 277). Ownership is checked, so
  // the blast radius is the teacher's own bookkeeping.
  //
  // Both names here are TRANSFORMED SERVER-SIDE: each arrives over HTTP as a
  // string and becomes a Date only inside the PUT route
  // (`cancelledAt ? new Date(Math.min(new Date(cancelledAt).getTime(), now.getTime())) : null`; `new Date(dateString)`),
  // which is why neither can be validated at rest against the column. `date`
  // joined under #276/D2, gated there to manual, not-yet-past rows.
  updateStudioClassSchema: ['cancelledAt', 'date'],
};

// Exports that are ZodType but not ZodObject — a single field's validator,
// shared so the client runs the same rule the server does. No top-level keys
// to hide a server-owned name behind, so the loop below skips them by name
// instead of by shape: a schema that starts here and gains an object shape
// later must be removed from this set for the loop to see it again.
const FIELD_VALIDATOR_EXPORTS = new Set(['pageSlugField']);

describe('server-owned fields', () => {
  // The register is only as good as the list it walks, and the exact-equality
  // assertion below cannot see a name that is gone: several of these appear in
  // no EXPECTED entry, so deleting one changes neither side of the comparison.
  // This pin is the only thing that makes shortening the list fail — and it
  // did its job in #327, which dropped `templateId` (the field #146 and #148
  // are about) from the register because the column left the schema with
  // `Class.templateId`/`StudioClass.templateId`. `scheduleRuleId` is what a
  // client must not set now, and it was already here.
  it('is the curated list, changed deliberately', () => {
    expect([...SERVER_OWNED_FIELDS].sort()).toEqual([
      'accountId',
      'archivedAt',
      'cancelledAt',
      'claimedAt',
      'createdAt',
      'createdById',
      'date',
      'effectiveTeacherRate',
      'id',
      'isActive',
      'isArchived',
      'isPublic',
      'kind',
      'paidAt',
      'scheduleRuleId',
      'settingsLocked',
      'status',
      'studentId',
      'teacherId',
      'tierAtBooking',
      'tierSelectedAt',
      'totalRevenue',
      'totalStudents',
      'updatedAt',
      'withdrawnCount',
    ]);
  });

  it('are declared only where EXPECTED says so, and everywhere it says so', () => {
    const actual: Record<string, string[]> = {};

    for (const [name, schema] of Object.entries(schemas)) {
      // Two different facts hide behind a missing `.shape`, and only one is
      // safe to skip: "this export is not a schema" (MAX_CLASS_SIZE,
      // isSafeRelativePath) versus "this export IS a schema whose top-level
      // keys I cannot read" (anything wrapped in .transform(), z.union or
      // z.array). Conflating them made this guard blind in exactly the way the
      // three guards this repo has shipped were blind — measured: three
      // exported schemas declaring teacherId, studentId and templateId behind
      // those wrappers left the suite fully green. (`templateId` is no longer
      // a column anywhere; the measurement is a record of what the blindness
      // cost, not a claim about today's register.)
      //
      // A `z.union` is read through `memberShapes`, member by member, and
      // every member must have a readable shape.
      if (!(schema instanceof z.ZodType)) continue;
      if (FIELD_VALIDATOR_EXPORTS.has(name)) continue;
      const hits = new Set<string>();
      for (const shape of memberShapes(schema)) {
        expect(
          shape,
          `${name} is a schema whose top-level keys this register cannot read — unwrap it or extend the register`,
        ).toBeDefined();
        // Unreachable — the assertion above throws first. Present so the
        // compiler can narrow `shape` away from `undefined`.
        if (!shape) continue;
        for (const k of Object.keys(shape)) {
          if ((SERVER_OWNED_FIELDS as readonly string[]).includes(k)) hits.add(k);
        }
      }
      if (hits.size > 0) actual[name] = [...hits].sort();
    }

    const expected = Object.fromEntries(
      Object.entries(EXPECTED).map(([k, v]) => [k, [...v].sort()]),
    );

    // Exact equality in both directions. A new declaration fails naming the
    // schema; deleting a legitimate one fails too, so an entry cannot be
    // silently dropped. That is all this pins: it compares key sets and field
    // arrays and never reads the `//` prose, so a reason can go stale — or a
    // pointer inside one can rot — with this test still green. Two of them did
    // exactly that on this branch, caught only by human review.
    expect(
      actual,
      'A schema declares a server-owned field. Either stop declaring it, or add it to EXPECTED with a reason. See the docblock above.',
    ).toEqual(expected);
  });
});

describe('email fields normalise', () => {
  // Exhaustive by construction: walks every export rather than a hand-kept
  // list, so a new schema with an `email` field is covered the moment it is
  // written. The roster assertion below is what makes adding one a deliberate
  // act rather than a silent opt-out.
  //
  // Asserts against `shape.email` — the field schema — not the parent object,
  // because parsing the parent would need valid values for every sibling
  // required field and would test those instead.
  //
  // A `z.union` is read through `memberShapes`: it carries an address when any
  // member does, and every member's `email` is asserted. A schema with a
  // member this walk cannot read fails below rather than being skipped.
  const emailBearing: string[] = [];
  const unreadable: string[] = [];

  for (const [name, schema] of Object.entries(schemas)) {
    if (!(schema instanceof z.ZodType)) continue;
    if (FIELD_VALIDATOR_EXPORTS.has(name)) continue;
    const shapes = memberShapes(schema);
    const readable = shapes.filter((s): s is Record<string, z.ZodType> => s !== undefined);
    if (readable.length !== shapes.length) {
      unreadable.push(name);
      continue;
    }
    if (readable.some((shape) => 'email' in shape)) emailBearing.push(name);
  }

  it('reads every schema it walks', () => {
    expect(unreadable).toEqual([]);
  });

  it('covers exactly the schemas that carry an address', () => {
    expect([...emailBearing].sort()).toEqual([
      'createInvitationSchema',
      'magicLinkSendSchema',
      'studentSignupSchema',
      'teacherSignupSchema',
      'updateInvitationSchema',
    ]);
  });

  it.each(emailBearing)('%s lowercases its email field', (name) => {
    const schema = (schemas as Record<string, unknown>)[name] as z.ZodType;
    for (const shape of memberShapes(schema)) {
      const field = shape?.email;
      if (field === undefined) continue;
      expect(field.parse('Mixed@Example.COM')).toBe('mixed@example.com');
    }
  });
});

describe('requireNormalised', () => {
  // The only guard on this branch nobody has broken (#170 whole-branch
  // review, item 6) — three test files (`invitations.pending.test.ts`,
  // `invitations.revive.test.ts`, `invitations.notify.test.ts`) pattern-match
  // on `/un-normalised/` in the thrown message, so that message is
  // load-bearing and was otherwise unpinned by a direct test of its own.
  it('returns a lowercase address unchanged', () => {
    expect(requireNormalised('already-lower@example.com')).toBe('already-lower@example.com');
  });

  it('throws on a mixed-case address, matching /un-normalised/', () => {
    expect(() => requireNormalised('Mixed@Example.com')).toThrow(/un-normalised/);
  });
});

// #73. The schema default and the column default (Task 1) are belt and
// braces, and they mask each other: with the column defaulting false,
// removing this default changes nothing observable through the API. So each
// is tested at its own level — this one here, the column in
// tests/integration/room-default-privacy.test.ts. A single end-to-end
// assertion would pass with either layer removed and certify neither.
describe('createRoomSchema isPublic default', () => {
  it('defaults a room to private when the field is omitted', () => {
    const parsed = createRoomSchema.parse({
      venueName: 'Somewhere',
      address: 'Street 1',
      city: 'Amsterdam',
      postcode: '1234AB',
      maxCapacity: 10,
    });
    expect(parsed.isPublic).toBe(false);
  });

  it('still honours an explicit true', () => {
    const parsed = createRoomSchema.parse({
      venueName: 'Somewhere',
      address: 'Street 1',
      city: 'Amsterdam',
      postcode: '1234AB',
      maxCapacity: 10,
      isPublic: true,
    });
    expect(parsed.isPublic).toBe(true);
  });
});

// #405. Blank is legal for both fields (no `.min(1)`), so the schema-wide
// sweep below exempts them from its whitespace check — this is the only
// place proving padding is actually stripped rather than merely accepted.
describe('createRoomSchema and updateRoomSchema trim floor and roomName', () => {
  it('strips padding from floor and roomName on create', () => {
    const parsed = createRoomSchema.parse({
      venueName: 'Somewhere',
      address: 'Street 1',
      city: 'Amsterdam',
      postcode: '1234AB',
      maxCapacity: 10,
      floor: '  3rd floor  ',
      roomName: '  Studio A  ',
    });
    expect(parsed.floor).toBe('3rd floor');
    expect(parsed.roomName).toBe('Studio A');
  });

  it('strips padding from floor and roomName on update', () => {
    const parsed = updateRoomSchema.parse({
      floor: '  3rd floor  ',
      roomName: '  Studio A  ',
    });
    expect(parsed.floor).toBe('3rd floor');
    expect(parsed.roomName).toBe('Studio A');
  });
});

describe('classType and location whitespace trimming and validation (#311)', () => {
  const classTypeSchemas = [
    'createClassSchema',
    'updateClassSchema',
    'createClassTemplateSchema',
    'updateClassTemplateSchema',
    'createStudioClassTemplateSchema',
    'updateStudioClassTemplateSchema',
    'createStudioClassSchema',
    'updateStudioClassSchema',
  ] as const;

  const locationSchemas = [
    'createStudioClassTemplateSchema',
    'updateStudioClassTemplateSchema',
    'createStudioClassSchema',
    'updateStudioClassSchema',
  ] as const;

  it('covers exactly the eight schemas carrying classType', () => {
    const discovered: string[] = [];
    for (const [name, schema] of Object.entries(schemas)) {
      if (!(schema instanceof z.ZodType)) continue;
      if (!memberShapes(schema).some((shape) => shape !== undefined && 'classType' in shape)) continue;
      discovered.push(name);
    }
    expect(discovered.sort()).toEqual([...classTypeSchemas].sort());
  });

  it('covers exactly the four schemas carrying studio location', () => {
    const discovered: string[] = [];
    for (const [name, schema] of Object.entries(schemas)) {
      if (!(schema instanceof z.ZodType)) continue;
      if (!memberShapes(schema).some((shape) => shape !== undefined && 'location' in shape)) continue;
      discovered.push(name);
    }
    expect(discovered.sort()).toEqual([...locationSchemas].sort());
  });

  // Whitespace rejection lives in the
  // 'a field that refuses blank refuses whitespace too (#405)' block below,
  // which walks every field of every exported schema — but exempts a field
  // entirely once it accepts `''`, so it would not notice `classType` or
  // `location` losing their own blank-rejection the way these deleted tests
  // would have. What these two tests still hold: which schemas carry these
  // fields at all, and that padding is stripped before storage rather than
  // merely rejected.

  it.each(classTypeSchemas)('%s trims padded classType before validation and storage', (name) => {
    const schema = (schemas as Record<string, unknown>)[name] as z.ZodType;
    const fields = memberShapes(schema).map((shape) => shape?.classType);
    expect(fields.length).toBeGreaterThan(0);
    for (const field of fields) {
      expect(field).toBeDefined();
        expect(field!.parse('  Vinyasa Flow  ')).toBe('Vinyasa Flow');
    }
  });

  it.each(locationSchemas)('%s trims padded location before validation and storage', (name) => {
    const schema = (schemas as Record<string, unknown>)[name] as z.ZodType;
    const fields = memberShapes(schema).map((shape) => shape?.location);
    expect(fields.length).toBeGreaterThan(0);
    for (const field of fields) {
      expect(field).toBeDefined();
        expect(field!.parse('  Studio Centrum  ')).toBe('Studio Centrum');
    }
  });
});

/**
 * A field that refuses a blank value must refuse one made of whitespace too.
 *
 * Derived from the module, never a roster: every exported schema is walked,
 * so one added tomorrow is covered the moment it is exported. That is the
 * whole reason this exists rather than another hand-written list of schema
 * names.
 *
 * The rule reads behaviour, not syntax. It never looks for `.min(1)`, so a
 * field guarded another way passes untouched — `pageSlugField` refuses
 * whitespace by another route. And a field that legitimately accepts a
 * blank value exempts itself by accepting `''` — which cuts both ways: a
 * field that STOPS refusing `''` drops out of this invariant's coverage
 * rather than failing it, so there is no allowlist to weaken, but blank
 * rejection itself has to be asserted somewhere else if it matters.
 *
 * Scope: top-level fields. An array field's element schema is not walked
 * (`z.array(z.string())` accepting `['   ']` is outside what this proves),
 * a `z.union` has each member's top-level fields walked, and
 * `.trim()` strips JS whitespace, not every visually-blank character — a
 * lone zero-width space (`'​'`) is not covered.
 */
describe('a field that refuses blank refuses whitespace too (#405)', () => {
  /**
   * The last entry is a non-breaking space — what a paste from a web page or
   * an Option+Space on a Mac actually produces. `String.prototype.trim()`
   * strips it, so a trimmed field rejects it; an untrimmed one stores it.
   */
  const BLANKS = ['   ', '\t\n  ', '\u00A0'] as const;

  function shapeOf(schema: unknown): Record<string, z.ZodType> | undefined {
    return (
      (schema as { shape?: Record<string, z.ZodType> }).shape ??
      (schema as { _def?: { schema?: { shape?: Record<string, z.ZodType> } } })._def?.schema
        ?.shape
    );
  }

  function sweep(): { offenders: string[]; checked: string[]; bare: string[] } {
    const offenders: string[] = [];
    const checked: string[] = [];
    const bare: string[] = [];
    const visit = (label: string, field: z.ZodType): void => {
      if (field.safeParse('').success) return; // blank is legal here — exempt
      if (!checked.includes(label)) checked.push(label);
      for (const blank of BLANKS) {
        if (field.safeParse(blank).success) {
          offenders.push(`${label} accepts ${JSON.stringify(blank)}`);
        }
      }
    };
    for (const [name, schema] of Object.entries(schemas)) {
      if (!(schema instanceof z.ZodType)) continue;
      const shapes = unionMembers(schema).map(shapeOf);
      const readable = shapes.filter((s): s is Record<string, z.ZodType> => s !== undefined);
      if (readable.length === shapes.length) {
        for (const shape of readable) {
          for (const [key, field] of Object.entries(shape)) visit(`${name}.${key}`, field);
        }
      } else {
        bare.push(name);
        visit(name, schema); // a bare field export, e.g. `pageSlugField`
      }
    }
    return { offenders, checked, bare };
  }

  it('holds for every field of every exported schema', () => {
    expect(sweep().offenders).toEqual([]);
  });

  /**
   * Two guards against a discovery loop that silently checks nothing, each
   * catching a failure mode the other cannot.
   *
   * A schema this PR fixed disappearing from discovery (its export removed,
   * or `Object.entries` stopping short) shrinks `checked` without touching
   * `bare` — caught by naming representative fields the loop must still
   * reach, one from each family #405 fixed.
   *
   * A schema `shapeOf` cannot read (a `.transform()`, or a union with a
   * member it cannot read) falls
   * through to being visited as a single bare field, which still increments
   * `checked` silently — that field "passes" only because it rejects an
   * object outright. Caught by pinning which exports take that fallback
   * path: today only `pageSlugField`, guarded by its own regex rather than
   * a walkable shape.
   */
  it('still reaches a representative field from every family this PR fixed', () => {
    expect(sweep().checked).toEqual(expect.arrayContaining([
      'updateStudentSchema.firstName',
      'createRoomSchema.city',
      'markPaidSchema.method',
      'createAnnouncementSchema.message',
    ]));
  });

  it('falls through to a bare visit for nothing but pageSlugField', () => {
    expect(sweep().bare).toEqual(['pageSlugField']);
  });
});

describe('archiveStudentBodySchema bounds (#265)', () => {
  const ids = (n: number, length = 36): string[] =>
    Array.from({ length: n }, (_, i) => String(i).padStart(length, 'p'));

  it('accepts an absent list and an empty object', () => {
    expect(archiveStudentBodySchema.safeParse({}).success).toBe(true);
  });

  it('accepts 500 ids and refuses 501', () => {
    expect(archiveStudentBodySchema.safeParse({ waivePaymentIds: ids(500) }).success).toBe(true);
    expect(archiveStudentBodySchema.safeParse({ waivePaymentIds: ids(501) }).success).toBe(false);
  });

  it('accepts a 64-character id and refuses 65', () => {
    expect(archiveStudentBodySchema.safeParse({ waivePaymentIds: ids(1, 64) }).success).toBe(true);
    expect(archiveStudentBodySchema.safeParse({ waivePaymentIds: ids(1, 65) }).success).toBe(false);
  });

  it('refuses an empty-string id', () => {
    expect(archiveStudentBodySchema.safeParse({ waivePaymentIds: [''] }).success).toBe(false);
  });

  it('refuses a key it does not know', () => {
    expect(archiveStudentBodySchema.safeParse({ waivePaymentIds: [], extra: true }).success).toBe(false);
  });
});

describe('createAnnouncementSchema audience (#48)', () => {
  const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

  it('accepts a class audience, a custom audience, and neither', () => {
    expect(createAnnouncementSchema.safeParse({ message: 'hi' }).success).toBe(true);
    expect(createAnnouncementSchema.safeParse({ message: 'hi', classId: id(1) }).success).toBe(true);
    expect(createAnnouncementSchema.safeParse({ message: 'hi', studentIds: [id(2)] }).success).toBe(true);
  });

  it('refuses a body naming two audiences', () => {
    const r = createAnnouncementSchema.safeParse({ message: 'hi', classId: id(1), studentIds: [id(2)] });
    expect(r.success).toBe(false);
  });

  it('refuses an empty list and a list past MAX_CUSTOM_AUDIENCE', () => {
    expect(createAnnouncementSchema.safeParse({ message: 'hi', studentIds: [] }).success).toBe(false);
    const over = Array.from({ length: MAX_CUSTOM_AUDIENCE + 1 }, (_, i) => id(i));
    expect(createAnnouncementSchema.safeParse({ message: 'hi', studentIds: over }).success).toBe(false);
    const atCap = over.slice(0, MAX_CUSTOM_AUDIENCE);
    expect(createAnnouncementSchema.safeParse({ message: 'hi', studentIds: atCap }).success).toBe(true);
  });

  it('refuses a non-uuid entry', () => {
    expect(createAnnouncementSchema.safeParse({ message: 'hi', studentIds: ['nope'] }).success).toBe(false);
  });
});

// ============================================================================
// #769: text caps and the membership walk
// ============================================================================

/**
 * The field schema at `path` inside an export: `.` steps into an object's
 * shape, `|n` into a union's nth member, `[*]` into an array's element.
 * Wrappers (optional, nullable, default) are stepped through.
 */
function fieldAt(schemaName: string, path: string): z.ZodType {
  let node = (schemas as Record<string, unknown>)[schemaName] as z.ZodType;
  for (const token of path.match(/\w+|\|\d+|\[\*\]/gu) ?? []) {
    const inner = unwrapWrappers(node);
    if (token === '[*]') node = (inner as z.ZodArray<z.ZodType>).element;
    else if (token.startsWith('|')) node = (inner as z.ZodUnion<z.ZodType[]>).options[Number(token.slice(1))] as z.ZodType;
    else if (inner instanceof z.ZodObject) node = inner.shape[token] as z.ZodType;
    else {
      // A format union (`classFormatUnion`): the field of its first arm that has one.
      const arms = unionArms(inner);
      const arm = arms.find((a) => a instanceof z.ZodObject && token in a.shape);
      if (!(arm instanceof z.ZodObject)) throw new Error(`${schemaName}: no object arm has ${token}`);
      node = arm.shape[token] as z.ZodType;
    }
  }
  return node;
}

/** The arms of a (possibly preprocessed) discriminated union; empty for any other schema. */
function unionArms(schema: z.ZodType): readonly z.ZodType[] {
  if (schema instanceof z.ZodPipe) return unionArms(schema.def.out as z.ZodType);
  if (schema instanceof z.ZodDiscriminatedUnion) return schema.options as z.ZodType[];
  return [];
}

function unwrapWrappers(schema: z.ZodType): z.ZodType {
  let node = schema;
  while (
    node instanceof z.ZodOptional ||
    node instanceof z.ZodNullable ||
    node instanceof z.ZodDefault
  ) {
    node = node._zod.def.innerType as z.ZodType;
  }
  return node;
}

describe('text caps (#769)', () => {
  const NAME_FIELDS = [
    ['teacherProfileSchema', 'firstName'],
    ['teacherProfileSchema', 'lastName'],
    ['updateTeacherSchema', 'firstName'],
    ['updateTeacherSchema', 'lastName'],
    ['studentProfileSchema', 'firstName'],
    ['studentProfileSchema', 'lastName'],
    ['updateStudentSchema', 'firstName'],
    ['updateStudentSchema', 'lastName'],
    ['createInvitationSchema', 'firstName'],
    ['createInvitationSchema', 'lastName'],
    ['updateInvitationSchema', 'firstName'],
    ['updateInvitationSchema', 'lastName'],
    ['createRegistrationSchema', '|2.newContact.firstName'],
    ['createRegistrationSchema', '|2.newContact.lastName'],
  ] as const;

  const CLASS_TYPE_SCHEMAS = [
    'createClassSchema',
    'updateClassSchema',
    'createClassTemplateSchema',
    'updateClassTemplateSchema',
    'createStudioClassTemplateSchema',
    'updateStudioClassTemplateSchema',
    'createStudioClassSchema',
    'updateStudioClassSchema',
  ] as const;

  const LOCATION_SCHEMAS = [
    'createStudioClassTemplateSchema',
    'updateStudioClassTemplateSchema',
    'createStudioClassSchema',
    'updateStudioClassSchema',
  ] as const;

  const ROOM_FIELDS = [
    ['venueName', VENUE_NAME_MAX],
    ['roomName', ROOM_NAME_MAX],
    ['address', ROOM_ADDRESS_MAX],
    ['city', CITY_MAX],
    ['postcode', POSTCODE_MAX],
    ['floor', FLOOR_MAX],
  ] as const;

  const LONG_TEXT_FIELDS = [
    ['createClassSchema', 'description'],
    ['updateClassSchema', 'description'],
    ['createClassTemplateSchema', 'description'],
    ['updateClassTemplateSchema', 'description'],
    ['createAnnouncementSchema', 'message'],
    ['createRoomSchema', 'notes'],
    ['updateRoomSchema', 'notes'],
    ['createTeacherRoomSchema', 'equipmentNotes'],
    ['updateTeacherRoomSchema', 'equipmentNotes'],
  ] as const;

  type Case = readonly [label: string, field: z.ZodType, max: number];
  const cases: Case[] = [
    ...NAME_FIELDS.map(([s, p]): Case => [`${s}.${p}`, fieldAt(s, p), NAME_MAX]),
    ...CLASS_TYPE_SCHEMAS.map((s): Case => [`${s}.classType`, fieldAt(s, 'classType'), CLASS_TYPE_MAX]),
    ...LOCATION_SCHEMAS.map((s): Case => [`${s}.location`, fieldAt(s, 'location'), LOCATION_MAX]),
    ...(['createRoomSchema', 'updateRoomSchema'] as const).flatMap((s) =>
      ROOM_FIELDS.map(([p, max]): Case => [`${s}.${p}`, fieldAt(s, p), max]),
    ),
    ...(['createRoomSchema', 'updateRoomSchema'] as const).map(
      (s): Case => [`${s}.equipment[*]`, fieldAt(s, 'equipment[*]'), EQUIPMENT_ITEM_MAX],
    ),
    ...LONG_TEXT_FIELDS.map(([s, p]): Case => [`${s}.${p}`, fieldAt(s, p), LONG_TEXT_MAX]),
    ['pageSlugField', pageSlugField, PAGE_SLUG_MAX],
    ['teacherProfileSchema.pageSlug', fieldAt('teacherProfileSchema', 'pageSlug'), PAGE_SLUG_MAX],
    ['updateTeacherSchema.pageSlug', fieldAt('updateTeacherSchema', 'pageSlug'), PAGE_SLUG_MAX],
  ];

  it.each(cases)('%s accepts its limit and refuses one past it', (_label, field, max) => {
    expect(field.safeParse('a'.repeat(max)).success).toBe(true);
    expect(field.safeParse('a'.repeat(max + 1)).success).toBe(false);
  });

  const EMAIL_FIELDS = [
    ['magicLinkSendSchema', 'email'],
    ['studentSignupSchema', 'email'],
    ['teacherSignupSchema', 'email'],
    ['createInvitationSchema', 'email'],
    ['updateInvitationSchema', 'email'],
    ['createRegistrationSchema', '|2.newContact.email'],
  ] as const;

  it.each(EMAIL_FIELDS)('%s.%s accepts an EMAIL_MAX-character address and refuses one longer', (s, p) => {
    const domain = '@example.com';
    const field = fieldAt(s, p);
    expect(field.safeParse('a'.repeat(EMAIL_MAX - domain.length) + domain).success).toBe(true);
    expect(field.safeParse('a'.repeat(EMAIL_MAX - domain.length + 1) + domain).success).toBe(false);
  });

  it.each(['createRoomSchema', 'updateRoomSchema'] as const)(
    '%s accepts EQUIPMENT_ITEMS_MAX equipment items and refuses one more',
    (s) => {
      const field = fieldAt(s, 'equipment');
      expect(field.safeParse(Array.from({ length: EQUIPMENT_ITEMS_MAX }, () => 'mat')).success).toBe(true);
      expect(field.safeParse(Array.from({ length: EQUIPMENT_ITEMS_MAX + 1 }, () => 'mat')).success).toBe(false);
    },
  );

  it.each(NAME_FIELDS)('%s.%s refuses link-shaped text', (s, p) => {
    expect(fieldAt(s, p).safeParse('evil.com').success).toBe(false);
  });

  it.each(CLASS_TYPE_SCHEMAS)('%s.classType refuses link-shaped text', (s) => {
    expect(fieldAt(s, 'classType').safeParse('Yoga at evil.com').success).toBe(false);
  });

  it.each(LOCATION_SCHEMAS)('%s.location keeps a dotted place name', (s) => {
    expect(fieldAt(s, 'location').safeParse('Studio.nl, Keizersgracht 1').success).toBe(true);
  });

  it.each(['createRoomSchema', 'updateRoomSchema'] as const)('%s.address refuses a line break', (s) => {
    expect(fieldAt(s, 'address').safeParse('Main\nStreet').success).toBe(false);
  });

  it.each(LONG_TEXT_FIELDS)('%s.%s keeps a line break', (s, p) => {
    expect(fieldAt(s, p).safeParse('Line one\nLine two').success).toBe(true);
  });

  it('trims the invitation lastName like every other name', () => {
    expect(fieldAt('createInvitationSchema', 'lastName').parse('  Smith  ')).toBe('Smith');
    expect(fieldAt('updateInvitationSchema', 'lastName').parse('  Smith  ')).toBe('Smith');
  });

  it('still accepts an empty or absent invitation lastName', () => {
    expect(fieldAt('createInvitationSchema', 'lastName').parse(undefined)).toBe('');
    expect(fieldAt('createInvitationSchema', 'lastName').parse('')).toBe('');
    expect(fieldAt('updateInvitationSchema', 'lastName').parse('')).toBe('');
  });
});

// ---------------------------------------------------------------------------
// Membership: no unbounded leaf.
// ---------------------------------------------------------------------------

/**
 * String leaves with no `.max()` that are still safe, each with why. A leaf
 * here that gains a `.max()`, or stops being walked, fails the test below, so
 * the list cannot outlive its entries.
 */
const UNBOUNDED_STRING_ALLOWED: Record<string, string> = {
  'magicLinkVerifySchema.token': 'never persisted: hashed and looked up',
  'passkeyAuthVerifySchema.challengeId': 'never persisted: a lookup key',
  'roomSearchQuerySchema.postcode': 'never persisted: a search query parameter',
  'roomSearchQuerySchema.street': 'never persisted: a search query parameter',
  'pushSubscriptionSchema.keys.p256dh': 'refine-bounded: an exact decoded byte length',
  'pushSubscriptionSchema.keys.auth': 'refine-bounded: an exact decoded byte length',
  'updateStudentSchema.birthday': 'refine-bounded: parseBirthday accepts only a calendar date',
  'teacherProfileSchema.defaultTimezone': 'refine-bounded: only a recognised IANA zone is kept',
  'updateTeacherSchema.defaultTimezone': 'refine-bounded: only a recognised IANA zone is accepted',
  'magicLinkSendSchema.timeZone': 'refine-bounded: only a recognised IANA zone is kept',
  'studentSignupSchema.timeZone': 'refine-bounded: only a recognised IANA zone is kept',
  'teacherSignupSchema.timeZone': 'refine-bounded: only a recognised IANA zone is kept',
};

/**
 * String leaves that accept a control or format character, each with why.
 * Same contract as `UNBOUNDED_STRING_ALLOWED`: an entry that starts refusing
 * the probes, or stops being walked, fails the test below.
 */
const HIDDEN_CHARACTERS_ALLOWED: Record<string, string> = {
  'magicLinkVerifySchema.token': 'never stored or shown: hashed and looked up',
  'passkeyAuthVerifySchema.challengeId': 'never stored or shown: a lookup key',
  'passkeyRevokeSchema.token': 'never stored or shown: hashed and looked up',
  'payoutPauseSchema.token': 'never stored or shown: hashed and looked up',
  'roomSearchQuerySchema.postcode': 'never stored or shown: a search query parameter',
  'roomSearchQuerySchema.street': 'never stored or shown: a search query parameter',
  'roomSearchQuerySchema.city': 'never stored or shown: a search query parameter',
  'roomSearchQuerySchema.q': 'never stored or shown: a search query parameter',
  'archiveStudentBodySchema.waivePaymentIds[*]': 'never stored or shown: matched against payment ids',
  'updateStudentSchema.birthday': 'transform-checked: parseBirthday accepts only a calendar date',
  'teacherProfileSchema.defaultTimezone': 'transform-checked: only a recognised IANA zone is kept',
  'magicLinkSendSchema.timeZone': 'transform-checked: only a recognised IANA zone is kept',
  'studentSignupSchema.timeZone': 'transform-checked: only a recognised IANA zone is kept',
  'teacherSignupSchema.timeZone': 'transform-checked: only a recognised IANA zone is kept',
};

const BOUNDED_FORMATS = new Set(['uuid', 'datetime']);

/**
 * A pattern that can only match a string of bounded length: anchored at both
 * ends, with no unbounded quantifier and no top-level alternation. Errs
 * toward "unbounded": a `+` inside a character class also counts against it.
 */
function isFixedShape(pattern: RegExp): boolean {
  // Under `m`, `^` and `$` match at line breaks, so they anchor nothing.
  if (pattern.multiline) return false;
  const src = pattern.source.replace(/\\./gu, 'x');
  if (!src.startsWith('^') || !src.endsWith('$')) return false;
  if (/[*+]|\{\d+,\}/u.test(src)) return false;
  let depth = 0;
  for (const ch of src) {
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    else if (ch === '|' && depth === 0) return false;
  }
  return true;
}

/**
 * Number leaves with a missing bound that are still safe, each with why. Same
 * contract as `UNBOUNDED_STRING_ALLOWED`: an entry that gains both bounds, or
 * stops being walked, fails the test below.
 */
const UNBOUNDED_NUMBER_ALLOWED: Record<string, string> = {
  'updateStudentSchema.incomeTier': 'refine-bounded: isIncomeTier accepts only 1 to 5',
  'updateTeacherSchema.defaultVatPercent': 'refine-bounded: vatPercentViolation accepts only a bounded percentage',
  'createClassSchema.vatPercent': 'refine-bounded: vatPercentViolation accepts only a bounded percentage',
  'updateClassSchema.vatPercent': 'refine-bounded: vatPercentViolation accepts only a bounded percentage',
  'createClassTemplateSchema.vatPercent': 'refine-bounded: vatPercentViolation accepts only a bounded percentage',
  'updateClassTemplateSchema.vatPercent': 'refine-bounded: vatPercentViolation accepts only a bounded percentage',
};

/** Zod 4's `.int()` seeds `.minValue`/`.maxValue` with the safe-integer range, which is not a bound the product chose. */
const SAFE_INT_LIMIT = Number.MAX_SAFE_INTEGER;

interface Walk {
  offenders: string[];
  unboundedStrings: string[];
  unboundedNumbers: string[];
  /** String leaves that accept a value carrying a control or format character. */
  acceptsHidden: string[];
}

function emptyWalk(): Walk {
  return { offenders: [], unboundedStrings: [], unboundedNumbers: [], acceptsHidden: [] };
}

/** One control and one format character, each mid-text so no trim removes it. */
const HIDDEN_PROBES = ['a\u0000b', 'a\u202Eb'] as const;

/**
 * Which bounds a number schema carries. `.minValue`/`.maxValue` fold `.gt`/`.lt`
 * in, so an exclusive bound reads like an inclusive one, and an absent bound
 * reads as ±Infinity rather than null, which the `SAFE_INT_LIMIT` comparison
 * is what rejects.
 */
function numberBounds(schema: z.ZodType): { upper: boolean; lower: boolean } {
  const { minValue, maxValue } = schema as unknown as Pick<z.ZodNumber, 'minValue' | 'maxValue'>;
  const upper = maxValue !== null && maxValue < SAFE_INT_LIMIT;
  const lower = minValue !== null && minValue > -SAFE_INT_LIMIT;
  return { upper, lower };
}

/**
 * The defs of the checks chained onto a schema: where an array's length cap and
 * a string's `.regex()` patterns live, since neither has a public accessor. A
 * top-level format (`z.email()`) is the schema itself, not one of its checks,
 * so its own pattern is not here.
 */
function checkDefs(schema: z.ZodType): Array<{ check: string; pattern?: RegExp }> {
  return (schema._zod.def.checks ?? []).map((c) => c._zod.def as { check: string; pattern?: RegExp });
}

function walkLeaves(path: string, schema: z.ZodType, out: Walk): void {
  if (schema instanceof z.ZodOptional || schema instanceof z.ZodNullable || schema instanceof z.ZodDefault) {
    walkLeaves(path, schema._zod.def.innerType as z.ZodType, out);
  } else if (schema instanceof z.ZodDiscriminatedUnion) {
    // Each arm under the same path, a field both carry listed once.
    for (const option of schema.options as z.ZodType[]) {
      const arm = emptyWalk();
      walkLeaves(path, option, arm);
      for (const key of ['offenders', 'unboundedStrings', 'unboundedNumbers', 'acceptsHidden'] as const) {
        for (const entry of arm[key]) if (!out[key].includes(entry)) out[key].push(entry);
      }
    }
  } else if (schema instanceof z.ZodPipe) {
    // A preprocess has a transform for its input; there is no leaf there.
    if (!(schema._zod.def.in instanceof z.ZodTransform)) walkLeaves(path, schema._zod.def.in as z.ZodType, out);
    if (!(schema._zod.def.out instanceof z.ZodTransform)) walkLeaves(path, schema._zod.def.out as z.ZodType, out);
  } else if (schema instanceof z.ZodObject) {
    for (const [k, v] of Object.entries(schema.shape)) walkLeaves(path ? `${path}.${k}` : k, v as z.ZodType, out);
  } else if (schema instanceof z.ZodUnion) {
    schema.options.forEach((o, i) => walkLeaves(`${path}|${i}`, o as z.ZodType, out));
  } else if (schema instanceof z.ZodArray) {
    const capped = checkDefs(schema).some((d) => d.check === 'max_length' || d.check === 'length_equals');
    if (!capped) out.offenders.push(`${path}: array with no max`);
    walkLeaves(`${path}[*]`, schema.element as z.ZodType, out);
  } else if (schema._zod.def.type === 'string') {
    // By def type, not `instanceof z.ZodString`: a top-level `z.uuid()` is a
    // string format whose class does not extend `ZodString`, though it carries
    // the same `.maxLength`/`.format` accessors read below.
    const { maxLength, format } = schema as unknown as Pick<z.ZodString, 'maxLength' | 'format'>;
    const patterns = checkDefs(schema).flatMap((d) => (d.check === 'string_format' && d.pattern ? [d.pattern] : []));
    const bounded =
      maxLength !== null ||
      (format !== null && BOUNDED_FORMATS.has(format)) ||
      (format === 'regex' && patterns.every(isFixedShape));
    if (!bounded) {
      out.unboundedStrings.push(path);
      if (!(path in UNBOUNDED_STRING_ALLOWED)) out.offenders.push(`${path}: string with no max`);
    }
    if (HIDDEN_PROBES.some((probe) => schema.safeParse(probe).success)) {
      out.acceptsHidden.push(path);
      if (!(path in HIDDEN_CHARACTERS_ALLOWED)) out.offenders.push(`${path}: accepts a control or format character`);
    }
  } else if (schema._zod.def.type === 'number') {
    const { upper, lower } = numberBounds(schema);
    if (!upper || !lower) {
      out.unboundedNumbers.push(path);
      if (!(path in UNBOUNDED_NUMBER_ALLOWED)) {
        out.offenders.push(`${path}: number with no ${!upper && !lower ? 'upper or lower' : upper ? 'lower' : 'upper'} bound`);
      }
    }
  } else if (
    schema instanceof z.ZodBoolean ||
    schema instanceof z.ZodUndefined ||
    schema instanceof z.ZodNull ||
    schema instanceof z.ZodEnum ||
    schema instanceof z.ZodLiteral
  ) {
    // Bounded by type.
  } else {
    out.offenders.push(`${path}: unknown def type ${schema._zod.def.type}`);
  }
}

function walkExports(): Walk {
  const out = emptyWalk();
  for (const [name, schema] of Object.entries(schemas)) {
    if (!(schema instanceof z.ZodType)) continue;
    if (FIELD_VALIDATOR_EXPORTS.has(name)) continue;
    walkLeaves(name, schema, out);
  }
  return out;
}

describe('every string, array and number leaf is bounded, and every text leaf refuses hidden characters (#769)', () => {
  it('finds no unbounded leaf, and no string leaf that takes a hidden character, in any exported schema', () => {
    expect(walkExports().offenders).toEqual([]);
  });

  it('allows exactly the listed strings to take a hidden character, each still taking one and still reached', () => {
    expect([...walkExports().acceptsHidden].sort()).toEqual(Object.keys(HIDDEN_CHARACTERS_ALLOWED).sort());
  });

  it('reads the character rule on every kind of text field, and fails a bounded string without it', () => {
    const out = emptyWalk();
    walkLeaves('probe', z.object({
      bare: z.string().max(5),
      single: singleLineText(5),
      multi: multiLineText(5),
      linkFree: linkFreeText(5),
      checked: singleLineCharacters(z.string().trim(), 5).max(5).nullable().optional(),
    }), out);
    expect(out.offenders).toEqual(['probe.bare: accepts a control or format character']);
  });

  it('allows exactly the listed unbounded strings, each still unbounded and still reached', () => {
    expect([...walkExports().unboundedStrings].sort()).toEqual(Object.keys(UNBOUNDED_STRING_ALLOWED).sort());
  });

  it('allows exactly the listed one-sided numbers, each still one-sided and still reached', () => {
    expect([...walkExports().unboundedNumbers].sort()).toEqual(Object.keys(UNBOUNDED_NUMBER_ALLOWED).sort());
  });

  it('reads a number in every shape it can be bounded, and fails one that is not', () => {
    const out = emptyWalk();
    walkLeaves('probe', z.object({
      both: z.number().min(0).max(5),
      intBoth: z.number().int().positive().max(5),
      exclusive: z.number().gt(0).lt(5),
      noUpper: z.number().nonnegative(),
      noLower: z.number().max(5),
      neither: z.number(),
      intNeither: z.number().int(),
      intPositiveOnly: z.number().int().positive(),
      wrapped: z.number().min(0).max(5).nullable().optional(),
      wrappedOpen: z.number().optional().default(1),
    }), out);
    expect([...out.offenders].sort()).toEqual([
      'probe.intNeither: number with no upper or lower bound',
      'probe.intPositiveOnly: number with no upper bound',
      'probe.neither: number with no upper or lower bound',
      'probe.noLower: number with no lower bound',
      'probe.noUpper: number with no upper bound',
      'probe.wrappedOpen: number with no upper or lower bound',
    ]);
  });

  it('reaches a nested, a union-member, a defaulted, a piped and an array-element leaf', () => {
    const out = emptyWalk();
    walkLeaves('probe', z.object({
      nested: z.object({ s: z.string() }),
      u: z.union([z.object({ s: z.string() }), z.object({ n: z.number() })]),
      a: z.array(z.string()).max(1),
      d: z.string().optional().default(''),
      p: z.string().transform((v) => v.length),
    }), out);
    expect([...out.offenders].sort()).toEqual([
      'probe.a[*]: accepts a control or format character',
      'probe.a[*]: string with no max',
      'probe.d: accepts a control or format character',
      'probe.d: string with no max',
      'probe.nested.s: accepts a control or format character',
      'probe.nested.s: string with no max',
      'probe.p: accepts a control or format character',
      'probe.p: string with no max',
      'probe.u|0.s: accepts a control or format character',
      'probe.u|0.s: string with no max',
      'probe.u|1.n: number with no upper or lower bound',
    ]);
  });

  it('fails an array with no max or only a floor, passes a fixed-length one, and fails a type it does not know', () => {
    const out = emptyWalk();
    walkLeaves('probe', z.object({
      a: z.array(z.uuid()),
      fixed: z.array(z.uuid()).length(2),
      floor: z.array(z.uuid()).min(1),
      r: z.record(z.string(), z.string()),
    }), out);
    expect(out.offenders).toEqual([
      'probe.a: array with no max',
      'probe.floor: array with no max',
      'probe.r: unknown def type record',
    ]);
  });

  it("reads a string's bound from its max, its length, a bounded format or every regex being fixed-shape", () => {
    const out = emptyWalk();
    walkLeaves('probe', z.object({
      max: singleLineText(5),
      len: singleLineCharacters(z.string(), 5).length(5),
      uuid: z.uuid(),
      fixed: singleLineCharacters(z.string(), 10).regex(/^\d{4}$/u).regex(/^[0-9]{4}$/u),
      open: singleLineCharacters(z.string(), 10).regex(/^\d{4}$/u).regex(/^\d+$/u),
      email: z.email(),
    }), out);
    expect([...out.unboundedStrings].sort()).toEqual(['probe.email', 'probe.open']);
    expect(out.acceptsHidden).toEqual([]);
  });

  it('treats an anchored fixed-length pattern as bounded and an open one as not', () => {
    expect(isFixedShape(/^\d{4}-\d{2}-\d{2}$/u)).toBe(true);
    expect(isFixedShape(/^([01]\d|2[0-3]):[0-5]\d$/u)).toBe(true);
    expect(isFixedShape(/^[a-z0-9-]+$/u)).toBe(false);
    expect(isFixedShape(/^a|b$/u)).toBe(false);
    expect(isFixedShape(/^\d{2,}$/u)).toBe(false);
    expect(isFixedShape(/\d{4}/u)).toBe(false);
    expect(isFixedShape(/^\d{4}$/mu)).toBe(false);
  });
});


// ---------------------------------------------------------------------------
// Number caps
// ---------------------------------------------------------------------------

describe('number caps (#769)', () => {
  /** [schema, field, lowest accepted, highest accepted] */
  const FIELDS: ReadonlyArray<readonly [string, string, number, number]> = [
    ...[
      'createClassSchema',
      'updateClassSchema',
      'createClassTemplateSchema',
      'updateClassTemplateSchema',
      'createStudioClassTemplateSchema',
      'updateStudioClassTemplateSchema',
      'createStudioClassSchema',
      'updateStudioClassSchema',
    ].map((name) => [name, 'durationMinutes', 1, DURATION_MAX_MINUTES] as const),
    ...[
      'createClassSchema',
      'updateClassSchema',
      'createClassTemplateSchema',
      'updateClassTemplateSchema',
    ].flatMap((name) => [
      [name, 'roomCost', 0, MONEY_MAX] as const,
      [name, 'minRate', -MONEY_MAX, MONEY_MAX] as const,
      [name, 'targetRate', -MONEY_MAX, MONEY_MAX] as const,
    ]),
    ...[
      'createStudioClassTemplateSchema',
      'updateStudioClassTemplateSchema',
      'createStudioClassSchema',
      'updateStudioClassSchema',
    ].map((name) => [name, 'hourlyRate', 0, MONEY_MAX] as const),
    ['createTeacherRoomSchema', 'rentalRate', 0, MONEY_MAX],
    ['updateTeacherRoomSchema', 'rentalRate', 0, MONEY_MAX],
    ['createRoomSchema', 'maxCapacity', 1, CAPACITY_MAX],
    ['updateRoomSchema', 'maxCapacity', 1, CAPACITY_MAX],
    ['createTeacherRoomSchema', 'capacityOverride', 1, CAPACITY_MAX],
    ['updateTeacherRoomSchema', 'capacityOverride', 1, CAPACITY_MAX],
    ['updateStudioClassSchema', 'studentCount', 0, CAPACITY_MAX],
  ];

  it.each(FIELDS)('%s.%s accepts %d and %d', (schema, field, lo, hi) => {
    expect(fieldAt(schema, field).safeParse(lo).success).toBe(true);
    expect(fieldAt(schema, field).safeParse(hi).success).toBe(true);
  });

  it.each(FIELDS)('%s.%s refuses one past either end of %d..%d', (schema, field, lo, hi) => {
    expect(fieldAt(schema, field).safeParse(hi + 1).success).toBe(false);
    expect(fieldAt(schema, field).safeParse(lo - 1).success).toBe(false);
  });

  it.each(FIELDS)('%s.%s refuses the value that overflowed its column', (schema, field) => {
    expect(fieldAt(schema, field).safeParse(2 ** 31).success).toBe(false);
    expect(fieldAt(schema, field).safeParse(1e12).success).toBe(false);
  });

  it.each(FIELDS)('%s.%s answers an over-cap value with a message that names the cap', (schema, field, _lo, hi) => {
    const r = fieldAt(schema, field).safeParse(hi + 1);
    expect(r.success).toBe(false);
    if (r.success) return;
    expect(r.error.issues[0]?.message).toContain(hi.toLocaleString('en-US'));
  });

  it.each(['createClassSchema', 'createClassTemplateSchema', 'updateClassSchema', 'updateClassTemplateSchema'])(
    '%s refuses a minRate below -MONEY_MAX on its own, with a message that names the floor',
    (name) => {
      const r = fieldAt(name, 'minRate').safeParse(-MONEY_MAX - 1);
      expect(r.success).toBe(false);
      if (r.success) return;
      expect(r.error.issues[0]?.message).toContain((-MONEY_MAX).toLocaleString('en-US'));
    },
  );

  it('refuses minRate -MONEY_MAX - 1 on the update schemas, where no superRefine runs', () => {
    expect(schemas.updateClassSchema.safeParse({ minRate: -MONEY_MAX - 1 }).success).toBe(false);
    expect(schemas.updateClassTemplateSchema.safeParse({ minRate: -MONEY_MAX - 1 }).success).toBe(false);
    expect(schemas.updateClassSchema.safeParse({ minRate: -MONEY_MAX }).success).toBe(true);
    expect(schemas.updateClassTemplateSchema.safeParse({ minRate: -MONEY_MAX }).success).toBe(true);
  });

  it('keeps the cross-field rules on create beside the caps', () => {
    const base = {
      teacherRoomId: '11111111-1111-4111-8111-111111111111',
      classType: 'Hatha',
      date: '2030-01-01',
      startTime: '10:00',
      durationMinutes: DURATION_MAX_MINUTES,
      roomCost: MONEY_MAX,
      minRate: -MONEY_MAX,
      targetRate: MONEY_MAX,
      minStudents: 1,
      maxStudents: 10,
    };
    expect(createClassSchema.safeParse(base).success).toBe(true);
    expect(createClassSchema.safeParse({ ...base, minRate: -MONEY_MAX - 1 }).success).toBe(false);
    expect(createClassSchema.safeParse({ ...base, roomCost: 5, minRate: -6 }).success).toBe(false);
  });

  it('keeps the cap on a studio student count nullable and optional', () => {
    expect(schemas.updateStudioClassSchema.safeParse({ studentCount: null }).success).toBe(true);
    expect(schemas.updateStudioClassSchema.safeParse({}).success).toBe(true);
    expect(schemas.updateStudioClassSchema.safeParse({ studentCount: CAPACITY_MAX + 1 }).success).toBe(false);
  });
});

describe('what the money cap is decided against (#769)', () => {
  /**
   * The largest value a `Decimal(10,2)` column stores: eight integer digits
   * and two decimals. A fact about the database column, so it lives here and
   * not in `input-bounds.ts`, which has no use for it.
   */
  const DECIMAL_10_2_MAX = 99_999_999.99;

  it('keeps a completed class total, roomCost + targetRate plus the most VAT a class can charge, inside Decimal(10,2)', () => {
    expect(2 * MONEY_MAX).toBeLessThanOrEqual(DECIMAL_10_2_MAX);
    expect(withVat(2 * MONEY_MAX, vatThousandths(VAT_PERCENT_MAX))).toBeLessThanOrEqual(DECIMAL_10_2_MAX);
  });

  it('pins the currencies MONEY_MAX was decided for, so a new one forces a re-decision', () => {
    expect(Object.values(Currency).sort()).toEqual([
      'AED', 'AUD', 'BRL', 'CAD', 'CHF', 'CZK', 'DKK', 'EUR', 'GBP', 'HKD',
      'ILS', 'INR', 'MXN', 'NOK', 'NZD', 'PLN', 'SEK', 'SGD', 'USD', 'ZAR',
    ]);
  });
});

describe('sign-in request timeZone (#825)', () => {
  const SIGN_IN_SCHEMAS = {
    magicLinkSendSchema: schemas.magicLinkSendSchema,
    teacherSignupSchema: schemas.teacherSignupSchema,
    studentSignupSchema: schemas.studentSignupSchema,
  } as const;
  const names = Object.keys(SIGN_IN_SCHEMAS) as (keyof typeof SIGN_IN_SCHEMAS)[];

  it.each(names)('%s keeps a zone the server knows', (name) => {
    const parsed = SIGN_IN_SCHEMAS[name].safeParse({ email: 'a@b.test', timeZone: 'Europe/Amsterdam' });
    expect(parsed.success && parsed.data.timeZone).toBe('Europe/Amsterdam');
  });

  it.each(names)('%s modernises a renamed zone', (name) => {
    const parsed = SIGN_IN_SCHEMAS[name].safeParse({ email: 'a@b.test', timeZone: 'Europe/Kiev' });
    expect(parsed.success && parsed.data.timeZone).toBe('Europe/Kyiv');
  });

  it.each(names)('%s drops an unknown zone instead of refusing', (name) => {
    const parsed = SIGN_IN_SCHEMAS[name].safeParse({ email: 'a@b.test', timeZone: 'Mars/Olympus_Mons' });
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.timeZone).toBeUndefined();
  });

  it.each(names)('%s accepts a body without a zone', (name) => {
    expect(SIGN_IN_SCHEMAS[name].safeParse({ email: 'a@b.test' }).success).toBe(true);
  });
});

describe('vatPercent on the four class and template schemas (#819)', () => {
  const room = '4f7c2a10-1111-4222-8333-444455556666';
  const createClass = {
    teacherRoomId: room,
    classType: 'Hatha',
    date: '2099-06-01',
    startTime: '09:00',
    durationMinutes: 60,
    roomCost: 20,
    minRate: 10,
    targetRate: 20,
    minStudents: 4,
    maxStudents: 8,
  };
  const createTemplate = {
    teacherRoomId: room,
    classType: 'Hatha',
    dayOfWeek: 1,
    startTime: '09:00',
    durationMinutes: 60,
    roomCost: 20,
    minRate: 10,
    targetRate: 20,
    minStudents: 4,
    maxStudents: 8,
  };
  const cases = [
    ['createClassSchema', createClassSchema, createClass],
    ['updateClassSchema', updateClassSchema, {}],
    ['createClassTemplateSchema', createClassTemplateSchema, createTemplate],
    ['updateClassTemplateSchema', updateClassTemplateSchema, {}],
  ] as const;

  describe.each(cases)('%s', (_name, schema, base) => {
    it.each([9, 14.975])('accepts %s', (v) => {
      expect(schema.safeParse({ ...base, vatPercent: v }).success).toBe(true);
    });
    it.each([
      [-1, "VAT can't be negative."],
      [100.001, 'Keep VAT to 100% or less.'],
      [8.1234, 'Use at most 3 decimals for VAT.'],
    ])('refuses %s with its copy', (v, message) => {
      const r = schema.safeParse({ ...base, vatPercent: v });
      expect(r.success).toBe(false);
      expect(r.error?.issues.map((i) => i.message)).toContain(message);
    });
    it('refuses a string', () => {
      expect(schema.safeParse({ ...base, vatPercent: '9' }).success).toBe(false);
    });
  });

  it.each([
    ['createClassSchema', createClassSchema, createClass],
    ['createClassTemplateSchema', createClassTemplateSchema, createTemplate],
  ] as const)('%s parses without vatPercent, leaving it undefined', (_name, schema, base) => {
    const r = schema.safeParse(base);
    expect(r.success).toBe(true);
    expect(r.data?.vatPercent).toBeUndefined();
  });
});

describe('processorAttemptSchema', () => {
  it.each(Object.keys(MOLLIE_METHODS))('accepts the allowlisted method %s', (method) => {
    expect(schemas.processorAttemptSchema.safeParse({ method }).success).toBe(true);
  });
});

describe('pricingMode body field', () => {
  it.each([
    ['updateClassSchema', schemas.updateClassSchema],
    ['updateClassTemplateSchema', schemas.updateClassTemplateSchema],
  ] as const)('(#912) %s accepts every PricingMode member and nothing else', (_name, schema) => {
    for (const mode of Object.values(PricingMode)) {
      expect(schema.safeParse({ pricingMode: mode }).success).toBe(true);
    }
    expect(schema.safeParse({ pricingMode: 'flat' }).success).toBe(false);
  });
});

describe('substituteNameField (#986)', () => {
  const field = substituteNameField();

  it('trims the name', () => {
    expect(field.parse('  Anna de Vries ')).toBe('Anna de Vries');
  });

  it.each(['', '   ', null])('reads %j as no substitute', (value) => {
    expect(field.parse(value)).toBeNull();
  });

  it('accepts 60 characters and refuses 61', () => {
    expect(field.parse('a'.repeat(60))).toHaveLength(60);
    expect(field.safeParse('a'.repeat(61)).success).toBe(false);
  });

  it.each(['An\nna', 'An\tna', 'An\u0000na'])('refuses %j rather than stripping it', (value) => {
    expect(field.safeParse(value).success).toBe(false);
  });

  it('refuses a value that is not a string', () => {
    expect(field.safeParse(42).success).toBe(false);
  });
});
