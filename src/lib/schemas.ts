import { z } from 'zod';
import { Currency, OnboardingStep, PricingMode, ReminderChannel, ReminderTiming, TeacherBookingNotifications } from '@/lib/prisma-enums';
import { isSafeRelativePath, REDIRECT_MAX_LENGTH, URL_STRIPPED_CHARS } from '@/lib/safe-path';
import { isIncomeTier } from '@/lib/tiers';
import { parseBirthday } from '@/lib/birthday';
import { PHONE_MAX, ADDRESS_MAX } from '@/lib/contact-details';
import { isValidTimeZone, modernTimeZone } from '@/lib/iana-timezone';
import { economicsViolations, type ClassEconomics } from '@/lib/class-economics';
import { vatPercentViolation } from '@/lib/vat';
import { parseHttpsLink, VIDEO_LINK_MESSAGES, BOOKING_LINK_MESSAGES } from '@/lib/payment-link';
import { FORMAT_SHAPE_MESSAGES } from '@/lib/class-location';
import { RESERVED_SLUGS } from '@/lib/reserved-slugs';
import {
  singleLineText,
  multiLineText,
  linkFreeText,
  singleLineCharacters,
  multiLineCharacters,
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
  BANK_FIELD_MAX,
  PAYMENT_LINK_MAX,
  VIDEO_URL_MAX,
  BOOKING_URL_MAX,
  HOLDER_NAME_MAX,
} from '@/lib/input-bounds';

// ---------------------------------------------------------------------------
// Shared field validators
// ---------------------------------------------------------------------------

/**
 * ISO calendar date (YYYY-MM-DD) that names a day that exists.
 *
 * Round-tripped, not `Number.isNaN`-checked. V8 rejects an out-of-range MONTH
 * (`2026-13-01` is `Invalid Date`) but silently NORMALISES an out-of-range
 * DAY: `new Date('2026-02-31')` is `2026-03-03`. So the NaN check validated
 * roughly the right shape and the wrong semantics — `PUT {"date":
 * "2026-02-31"}` answered 200 having moved the class to a day the caller
 * never sent, and reported that as success.
 *
 * This is `CalendarEntry.date` among others, the column
 * `waitlist-retention.ts` reads before it permanently deletes a class's
 * waitlist, so a silently rewritten value here is not a cosmetic wrong answer.
 */
const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Must be YYYY-MM-DD')
  .refine((s) => {
    const parsed = new Date(s);
    if (Number.isNaN(parsed.getTime())) return false;
    // The string is already known to be `YYYY-MM-DD`, and `new Date` on that
    // form parses as UTC midnight, so `toISOString()` returns the same
    // calendar day it was given — unless the day was rolled forward.
    return parsed.toISOString().slice(0, 10) === s;
  }, 'Invalid date');

/** Wall-clock time, 00:00-23:59. */
const timeHHmm = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Must be HH:mm (00:00-23:59)');

/**
 * Every email that enters over HTTP, lowercased once (#170).
 *
 * Postgres compares these columns case-sensitively under `en_US.utf8`, and the
 * unique keys on Account/Teacher/Student are plain btree over the raw column —
 * so without this, `Foo@x.com` and `foo@x.com` are two distinct keys. That cost
 * a person their sign-in (the lookup misses and the route still answers "if an
 * account exists, a magic link has been sent") and could hand them a second
 * Account with their bookings split across both.
 *
 * Field-level, deliberately: an object-level `.transform()` would remove the
 * schema's `.shape` and blind the server-owned-field walk in `schemas.test.ts`.
 * A field-level one does not — measured against Zod 4.4.3, `.shape` stays
 * readable and the walk still sees every key.
 *
 * This normalises HTTP ingress only. Writers that bypass Zod — `prisma/seed.ts`,
 * `gdpr.ts`'s anonymisation, raw SQL — are not normalised, they are rejected by
 * the `*_email_lowercase_check` constraints. That asymmetry is intentional: a
 * writer that skips the schema layer should fail loudly, not be quietly fixed.
 *
 * Module-private, like `isoDate`, `timeHHmm` and `relativePath` elsewhere in
 * this file. Exporting it fails the server-owned-field walk in
 * `schemas.test.ts`, which requires every exported `ZodType` to have a
 * readable `.shape` — a field primitive has none. That walk is right to
 * refuse to guess, and nothing outside this file validates an email, so the
 * export bought nothing.
 */
const emailField = z
  .string()
  // `abort` stops the format check reading an over-long value, as
  // `input-bounds.ts`'s `withinCap` does for the text builders.
  .max(EMAIL_MAX, { message: `Keep the address to ${EMAIL_MAX} characters or fewer.`, abort: true })
  .email()
  .transform((s) => s.toLowerCase());

/**
 * Assert what every caller already guarantees (#170).
 *
 * Never fires in production: an address reaches these services either through
 * `emailField` above (HTTP) or straight out of a `*_email_lowercase_check`
 * column (Account, Student). A census at the time of writing found 8 call sites
 * and no ninth source — there is deliberately no email-change flow
 * (`Account`'s own docblock, `prisma/schema.prisma`).
 *
 * It exists for the ninth caller. These functions compare addresses with
 * case-SENSITIVE `findUnique` lookups, so an un-normalised argument does not
 * throw — it silently matches nothing. `notifyInvitee` is the sharp case: a miss
 * on `TeacherBlock` sends an invitation to the exact person who blocked that
 * teacher. This turns that silence into a stack trace.
 *
 * It asserts the invariant; it does not re-implement it. Normalising here would
 * put the rule in three places, which is what #170 set out to end.
 */
export function requireNormalised(email: string): string {
  if (email !== email.toLowerCase()) {
    throw new Error(
      `email reached this service un-normalised. Callers source it from ` +
        `emailField (HTTP) or a *_email_lowercase_check column (DB); a new ` +
        `caller must do the same.`,
    );
  }
  return email;
}

/**
 * Upper bound for min/max students. Generous for any real class, and a hard
 * ceiling for the price-estimate tables the public booking page renders per
 * seat — unbounded values would let anyone allocate absurd arrays there.
 * Duplicated in the class economics CHECKs; see docs/data-model.md (Design Notes).
 */
export const MAX_CLASS_SIZE = 200;


// ============================================================================
// AUTH
// ============================================================================

export { isSafeRelativePath };

// redirect must be a relative path — a full URL here would be an open redirect.
const relativePath = z.string().max(REDIRECT_MAX_LENGTH).refine(isSafeRelativePath, 'Must be a relative path');

/**
 * The redirect `/login` (`src/app/(public)/login/page.tsx`) accepts, beyond
 * `isSafeRelativePath`'s shape check: capped at `REDIRECT_MAX_LENGTH` (matching
 * `relativePath`'s own cap) and refusing a target on `/login` or
 * `/verify`, which would loop the sign-in flow back on itself.
 *
 * Exported so a caller that BUILDS a `/login?redirect=` link can assert the
 * `redirect` value it emits against the identical rule `/login` enforces,
 * rather than the two agreeing only by coincidence through
 * `isSafeRelativePath` alone. Tighten this predicate and every such caller's
 * own test reddens instead of silently drifting.
 */
export function isLoginRedirectTarget(path: string): boolean {
  // The loop guard reads the STRIPPED copy, as the shape check does: a
  // browser drops the tab from `/<tab>login` and goes to `/login`, so reading
  // the raw string here would wave through exactly the loop this clause
  // exists to stop. The length cap reads the raw string on purpose — it
  // mirrors `relativePath`'s own cap, which measures what was sent.
  const stripped = path.replace(URL_STRIPPED_CHARS, '');
  return (
    isSafeRelativePath(path) &&
    path.length <= REDIRECT_MAX_LENGTH &&
    !stripped.startsWith('/login') &&
    !stripped.startsWith('/verify')
  );
}

/** Where a `teacher_signup` ticket always lands (`signupTicketFor`,
 *  `src/lib/auth/signup-ticket.ts`). Lives here rather than there so a
 *  client component can import it without pulling in that module's
 *  server-only dependencies (Prisma, `crypto`) — `verify/page.tsx`'s
 *  `newSignupHeadline` is exactly that caller, comparing a redirect against
 *  this constant instead of retyping the literal. */
export const TEACHER_PROFILE_PATH = '/signup/profile';

/**
 * The status `magic-link/verify` answers when it refuses a token, and the one
 * status `/verify`'s client treats as ordinary rather than a fault.
 *
 * Shared because the two ends drift apart silently and in opposite
 * directions: move the route off 400 and every spent link starts logging as a
 * backend fault; change only the client and real faults go quiet again, which
 * is #452. Same reason `TEACHER_PROFILE_PATH` lives here.
 */
export const MAGIC_LINK_REFUSED_STATUS = 400;

// The zone a browser detected (#258, #825) — a value the browser reported,
// not a preference the person chose. A zone `isValidTimeZone` refuses — one
// the server does not recognise (the browser's ICU is newer), or an offset
// identifier the server recognises but refuses — becomes `undefined`, the
// same as no zone at all, rather than 400ing the whole request with no retry
// path: this is passive detection, not a value the person typed and can
// correct. A zone it keeps passes through `modernTimeZone`, as
// `updateTeacherSchema`'s does.
const detectedTimezoneField = z
  .string()
  .transform((s) => (isValidTimeZone(s) ? modernTimeZone(s) : undefined));

export const magicLinkSendSchema = z.object({
  email: emailField,
  redirect: relativePath.optional(),
  timeZone: detectedTimezoneField.optional(),
});

// `.strict()` rejects the pre-#399 body shape (`firstName`/`lastName`
// alongside `email`) — this route no longer takes names at all, the ticket
// path collects them later.
export const studentSignupSchema = z.object({
  email: emailField,
  redirect: relativePath.optional(),
  timeZone: detectedTimezoneField.optional(),
}).strict();

export const magicLinkVerifySchema = z.object({
  token: z.string().trim().min(1),
});

/** The secret from a payout-change email's pause link (`mintPayoutPauseToken`). */
export const payoutPauseSchema = z.object({
  token: z.string().trim().min(1).max(256),
});

/** The secret from a passkey-added email's revoke link (`mintPasskeyRevokeToken`). */
export const passkeyRevokeSchema = z.object({
  token: z.string().trim().min(1).max(256),
});

/** A `payoutFingerprint` digest: lowercase hex SHA-256. */
export const paymentsResumeSchema = z.object({
  fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
});

export const magicLinkClaimSchema = z.object({
  code: z.string().regex(/^\d{6}$/, 'Enter the six-digit code'),
});

// WebAuthn caps a credential id at 1023 bytes; ⌈1023 × 4 / 3⌉ = 1364 unpadded base64url characters.
const passkeyCredentialId = z.string().regex(/^[A-Za-z0-9_-]+$/).max(1364);

export const passkeyRegisterVerifySchema = z.object({
  // Only `id` is checked; `looseObject` passes the rest of the response through unvalidated.
  response: z.looseObject({ id: passkeyCredentialId }),
});

export const passkeyAuthVerifySchema = z.object({
  // Only `id` is checked; `looseObject` passes the rest of the response through unvalidated.
  response: z.looseObject({ id: passkeyCredentialId }),
  challengeId: z.string().trim().min(1),
  redirect: relativePath.optional(),
});

// ============================================================================
// TEACHERS
// ============================================================================

/**
 * The public page address, `fair.yoga/<pageSlug>`.
 *
 * Exported because the signup form runs it in the browser: one definition
 * means the field cannot accept something the route then rejects.
 */
export const pageSlugField = z
  .string()
  .min(1)
  // `abort` stops the regex and the reserved-name lookup reading an over-long value.
  .max(PAGE_SLUG_MAX, { message: `Keep the page address to ${PAGE_SLUG_MAX} characters or fewer.`, abort: true })
  .regex(/^[a-z0-9-]+$/, 'Use lowercase letters, numbers and hyphens only.')
  .refine((s) => !RESERVED_SLUGS.has(s), 'That address is reserved.');

/** The refusal for a page address another teacher holds. */
export const PAGE_SLUG_TAKEN_MESSAGE = 'That page address is already taken.';

export const teacherSignupSchema = z.object({
  email: emailField,
  timeZone: detectedTimezoneField.optional(),
}).strict();

/**
 * Creates the teacher profile. No `email` field: it comes from the consumed
 * signup ticket or the live session, never from the body — the address must
 * be one the caller has proved they control.
 */
export const teacherProfileSchema = z.object({
  firstName: linkFreeText(NAME_MAX).min(1),
  lastName: linkFreeText(NAME_MAX).min(1),
  bio: multiLineText(250),
  pageSlug: pageSlugField,
  defaultTimezone: detectedTimezoneField.optional(),
}).strict();

/**
 * Creates the student profile on the ticket path. No `email` field, for the
 * same reason as `teacherProfileSchema`: the address comes from the
 * consumed signup ticket, never from the body.
 */
export const studentProfileSchema = z.object({
  firstName: linkFreeText(NAME_MAX).min(1),
  lastName: linkFreeText(NAME_MAX).min(1),
}).strict();

/** A VAT percentage on the wire: a number, then `vatPercentViolation`'s verdict on it. */
const vatPercentField = () =>
  z.number().superRefine((v, ctx) => {
    const message = vatPercentViolation(v);
    if (message) ctx.addIssue({ code: 'custom', message });
  });

export const updateTeacherSchema = z.object({
  firstName: linkFreeText(NAME_MAX).min(1).optional(),
  lastName: linkFreeText(NAME_MAX).min(1).optional(),
  bio: multiLineText(250).optional(),
  pageSlug: pageSlugField.optional(),
  currency: z.enum(Currency).optional(),
  defaultVatPercent: vatPercentField().optional(),
  defaultTimezone: z.string().refine(isValidTimeZone, 'Unknown timezone').transform(modernTimeZone).optional(),
  classReminder: z.enum(ReminderTiming).optional(),
  classReminderChannel: z.enum(ReminderChannel).optional(),
  bookingNotifications: z.enum(TeacherBookingNotifications).optional(),
  emailOnClassCompleted: z.boolean().optional(),
  emailOnInvitation: z.boolean().optional(),
  pushAutoCancelled: z.boolean().optional(),
  pushBookings: z.boolean().optional(),
  pushClassCompleted: z.boolean().optional(),
  pushClassReminders: z.boolean().optional(),
  pushInvitations: z.boolean().optional(),
}).strict();

// Trimmed before the character rule so a pasted value's edge newline or tab
// is stripped rather than refused.
const bankField = singleLineCharacters(z.string().trim(), BANK_FIELD_MAX).max(BANK_FIELD_MAX).nullable().optional();

/**
 * `PUT /api/teachers/[id]/bank-accounts/[currency]`'s wire shape: the shape
 * only. Which fields the currency's scheme takes, and their formats, are
 * `parseBankDetails`' to check.
 */
export const bankAccountSchema = z.object({
  holderName: singleLineText(HOLDER_NAME_MAX),
  iban: bankField,
  bic: bankField,
  sortCode: bankField,
  accountNumber: bankField,
  routingNumber: bankField,
  bankCode: bankField,
}).strict();

/**
 * `PUT /api/teachers/[id]/payment-link`'s wire shape: the shape only; what
 * makes a link acceptable is `parsePaymentLink`'s to check. The wire bound is
 * twice the stored one so an overlong link reaches the parser and answers with
 * its `too_long` copy rather than this schema's generic 400.
 */
export const paymentLinkSchema = z.object({
  paymentLink: singleLineCharacters(z.string().trim(), PAYMENT_LINK_MAX * 2).max(PAYMENT_LINK_MAX * 2),
}).strict();

/** The Mollie profile a teacher picks: an id as Mollie writes it. */
export const processorProfileSchema = z.object({
  profileId: z.string().regex(/^pfl_[A-Za-z0-9]+$/).max(64),
}).strict();

/** The method a student starts a Mollie payment with, an id as Mollie writes it. */
export const processorAttemptSchema = z.object({ method: z.string().min(1).max(32).regex(/^[a-z0-9]+$/) }).strict();

/**
 * `POST /api/account/onboarding`'s wire shape. `z.enum(OnboardingStep)`
 * derives the accepted values from the Prisma enum itself — a hand-copied
 * literal list here would not fail to compile if `OnboardingStep` grew a
 * member this route never learned to validate.
 */
export const onboardingSkipSchema = z.object({ step: z.enum(OnboardingStep) }).strict();

// ============================================================================
// STUDENTS
// ============================================================================

/**
 * The teacher's CRM contact form. `.strict()`, unlike the create schema it
 * replaces: an unknown key here should be a 400, not silently stripped —
 * this body is the only thing standing between a teacher and a row keyed
 * on someone else's email address.
 */
export const createInvitationSchema = z.object({
  firstName: linkFreeText(NAME_MAX).min(1),
  lastName: linkFreeText(NAME_MAX).optional().default(''),
  email: emailField,
}).strict();

/**
 * `PUT /api/invitations/[id]` (#166). All fields optional — a teacher may
 * fix just a typo'd last name — and `.strict()` for the same reason as the
 * create schema above: an unknown key here is a 400, not a silent drop.
 */
export const updateInvitationSchema = z.object({
  firstName: linkFreeText(NAME_MAX).min(1).optional(),
  lastName: linkFreeText(NAME_MAX).optional(),
  email: emailField.optional(),
}).strict();

/**
 * `POST /api/invitations/[id]/respond` (#166). The student's only two
 * moves. `.strict()` for the same reason as the invitation schemas above:
 * an unknown key is a 400, not a silent drop.
 */
export const respondToInvitationSchema = z.object({
  response: z.enum(['accept', 'decline']),
}).strict();

/**
 * Optional free text: trimmed, checked by the character rule for its kind of
 * line, and "" stores null so a cleared input clears the column. The
 * transform must leave an absent key absent (never map `undefined` to a
 * value): `{}` parses to `{}`, pinned by "omits absent keys".
 */
function optionalText(label: string, max: number, lines: 'single' | 'multi') {
  const characters = lines === 'single' ? singleLineCharacters : multiLineCharacters;
  return characters(z.string().trim(), max)
    .max(max, `${label} must be ${max} characters or fewer`)
    .transform((v) => (v === '' ? null : v))
    .nullable()
    .optional();
}

const birthdayField = z
  .string()
  .transform((s, ctx) => {
    if (s === '') return null;
    const parsed = parseBirthday(s);
    if (parsed.ok) return parsed.date;
    ctx.addIssue({
      code: 'custom',
      message: parsed.reason === 'range'
        ? 'Birthday must be between 1900 and today'
        : 'Birthday must be a real date (YYYY-MM-DD)',
    });
    return z.NEVER;
  })
  .nullable()
  .optional();

export const updateStudentSchema = z.object({
  firstName: linkFreeText(NAME_MAX).min(1).optional(),
  lastName: linkFreeText(NAME_MAX).min(1).optional(),
  phone: optionalText('Phone', PHONE_MAX, 'single'),
  birthday: birthdayField,
  address: optionalText('Address', ADDRESS_MAX, 'multi'),
  // `.refine` with a type predicate narrows the inferred type to IncomeTier
  // (verified by compiling both directions), so the wire type carries the
  // same constraint as the column and the engine. A literal union would
  // narrow too, but would replace this message with "invalid literal value".
  incomeTier: z.number().int().refine(isIncomeTier, {
    message: 'Income tier must be 1-5',
  }).optional(),
  classReminder: z.enum(ReminderTiming).optional(),
  classReminderChannel: z.enum(ReminderChannel).optional(),
  emailNotifications: z.boolean().optional(),
  pushWaitlist: z.boolean().optional(),
  pushClassChanges: z.boolean().optional(),
  pushPayments: z.boolean().optional(),
  pushClassReminders: z.boolean().optional(),
  pushAnnouncements: z.boolean().optional(),
  pushInvitations: z.boolean().optional(),
}).strict();

export const updatePrivacySchema = z.object({
  teacherId: z.string().uuid(),
  shareFullName: z.boolean().optional(),
  shareEmail: z.boolean().optional(),
  sharePhone: z.boolean().optional(),
  shareBirthday: z.boolean().optional(),
  shareAge: z.boolean().optional(),
  shareAddress: z.boolean().optional(),
  receiveComms: z.boolean().optional(),
}).strict();

// ---------------------------------------------------------------------------
// Number fields. Each carries both bounds itself, so no cross-field refine is
// needed to keep a stored value inside its column.
// ---------------------------------------------------------------------------

const MONEY_MAX_TEXT = MONEY_MAX.toLocaleString('en-US');
const DURATION_MAX_TEXT = DURATION_MAX_MINUTES.toLocaleString('en-US');
const CAPACITY_MAX_TEXT = CAPACITY_MAX.toLocaleString('en-US');
const CAPACITY_MESSAGE = `Keep this to ${CAPACITY_MAX_TEXT} or fewer.`;

/** A class length in whole minutes. */
const durationMinutesField = () =>
  z
    .number()
    .int()
    .positive()
    .max(DURATION_MAX_MINUTES, `A class can last at most ${DURATION_MAX_MINUTES / 60} hours (${DURATION_MAX_TEXT} minutes).`);

/** An amount that cannot be negative: a room cost, a rental rate, an hourly rate. */
const moneyField = () =>
  z.number().nonnegative().max(MONEY_MAX, `Keep this to ${MONEY_MAX_TEXT} or less.`);

/** An amount that may be negative, as a teacher who subsidises the room has it. */
const signedMoneyField = () =>
  z
    .number()
    .min(-MONEY_MAX, `Keep this to -${MONEY_MAX_TEXT} or more.`)
    .max(MONEY_MAX, `Keep this to ${MONEY_MAX_TEXT} or less.`);

/** A seat count for a room or a room override. */
const capacityField = () =>
  z.number().int().positive().max(CAPACITY_MAX, CAPACITY_MESSAGE);

/** What a donation class took in (#912); `null` clears the recorded total. */
/**
 * A substitute's name (#986): one line, trimmed, at most `NAME_MAX`. An empty
 * or blank value, like `null`, means no substitute.
 */
export function substituteNameField(): z.ZodType<string | null> {
  return z.union([z.null(), singleLineText(NAME_MAX).transform((name) => (name === '' ? null : name))]);
}

/** `PUT /api/classes/[id]/substitute`'s wire shape. */
export const classSubstituteSchema = z.object({ name: substituteNameField() }).strict();

/** `PUT /api/classes/[id]/substitute-paid`'s wire shape. */
export const substitutePaidSchema = z.object({ paid: z.boolean() }).strict();

export const donationTotalSchema = z.object({ amount: moneyField().nullable() }).strict();

/** What a teacher changes about their shared schedule (#916). */
export const updateScheduleShareSchema = z
  .object({
    weeks: z.number().int().min(1).max(4).optional(),
    includeStudio: z.boolean().optional(),
  })
  .strict();

// ============================================================================
// ROOMS
// ============================================================================

export const createRoomSchema = z.object({
  venueName: singleLineText(VENUE_NAME_MAX).min(1),
  address: singleLineText(ROOM_ADDRESS_MAX).min(1),
  city: singleLineText(CITY_MAX).min(1),
  postcode: singleLineText(POSTCODE_MAX).min(1),
  floor: singleLineText(FLOOR_MAX).optional().default(''),
  roomName: singleLineText(ROOM_NAME_MAX).optional().default(''),
  maxCapacity: capacityField(),
  equipment: z.array(singleLineText(EQUIPMENT_ITEM_MAX)).max(EQUIPMENT_ITEMS_MAX).optional().default([]),
  notes: multiLineText(LONG_TEXT_MAX).nullable().optional(),
  isPublic: z.boolean().optional().default(false),
});

export const updateRoomSchema = z.object({
  venueName: singleLineText(VENUE_NAME_MAX).min(1).optional(),
  address: singleLineText(ROOM_ADDRESS_MAX).min(1).optional(),
  city: singleLineText(CITY_MAX).min(1).optional(),
  postcode: singleLineText(POSTCODE_MAX).min(1).optional(),
  floor: singleLineText(FLOOR_MAX).optional(),
  roomName: singleLineText(ROOM_NAME_MAX).optional(),
  maxCapacity: capacityField().optional(),
  equipment: z.array(singleLineText(EQUIPMENT_ITEM_MAX)).max(EQUIPMENT_ITEMS_MAX).optional(),
  notes: multiLineText(LONG_TEXT_MAX).nullable().optional(),
}).strict();

export const roomSearchQuerySchema = z.object({
  postcode: z.string().optional(),
  street: z.string().optional(),
  city: z.string().max(CITY_MAX).optional(),
  q: z.string().max(ROOM_ADDRESS_MAX).optional(),
});

// ============================================================================
// TEACHER ROOMS
// ============================================================================

export const createTeacherRoomSchema = z.object({
  roomId: z.string().uuid(),
  capacityOverride: capacityField(),
  rentalRate: moneyField(),
  equipmentNotes: multiLineText(LONG_TEXT_MAX).nullable().optional(),
});

export const updateTeacherRoomSchema = z.object({
  capacityOverride: capacityField().optional(),
  rentalRate: moneyField().optional(),
  equipmentNotes: multiLineText(LONG_TEXT_MAX).nullable().optional(),
}).strict();

export const switchRoomSchema = z.object({
  roomId: z.string().uuid(),
}).strict();

// ============================================================================
// CLASSES
// ============================================================================

/** The `PricingMode` enum as an optional body field: every member parses, nothing else does. */
const pricingModeField = z.enum(PricingMode).optional();

/**
 * A video link as a request carries it: trimmed, normalised to the href
 * `parseHttpsLink` returns, null (or a blank string) for none. The wire bound
 * is twice the stored one so an overlong link reaches the parser and answers
 * with its own `too_long` copy.
 */
const videoUrlField = () =>
  singleLineCharacters(z.string().trim(), VIDEO_URL_MAX * 2)
    .max(VIDEO_URL_MAX * 2)
    .transform((raw, ctx) => {
      if (raw === '') return null;
      const parsed = parseHttpsLink(raw, VIDEO_URL_MAX);
      if (parsed.ok) return parsed.url;
      ctx.addIssue({ code: 'custom', message: VIDEO_LINK_MESSAGES[parsed.error] });
      return z.NEVER;
    })
    .nullable()
    .optional();

/**
 * The rate and capacity fields of a body the schema has already validated.
 * `classFormatUnion` is generic over its schedule fields, which leaves the
 * refinement's argument opaque to the compiler; the shape is read back here.
 * The guard cannot fail for a validated body; if it ever did, it throws
 * rather than checking a guessed value.
 */
function economicsOf(d: object, onlineRoomCost?: 0): ClassEconomics {
  const roomCost = onlineRoomCost ?? ('roomCost' in d && typeof d.roomCost === 'number' ? d.roomCost : null);
  if (
    roomCost !== null &&
    'minRate' in d && typeof d.minRate === 'number' &&
    'targetRate' in d && typeof d.targetRate === 'number' &&
    'minStudents' in d && typeof d.minStudents === 'number' &&
    'maxStudents' in d && typeof d.maxStudents === 'number'
  ) {
    return { roomCost, minRate: d.minRate, targetRate: d.targetRate, minStudents: d.minStudents, maxStudents: d.maxStudents };
  }
  throw new Error('A validated class body lacks its economic fields.');
}

/**
 * A class or template body that is either in a room or online (#911).
 * `schedule` holds the one field set the two callers differ in (a class has a
 * `date`, a template a `dayOfWeek`); everything else is shared. The
 * format-specific fields are added here so a body contradicting its format (a
 * room on an online class, a link on an in-person one, a room cost online) is
 * refused by the schema. A body with no `format` key is in person.
 * `economicsViolations` runs on both arms.
 */
export function classFormatUnion<S extends z.ZodRawShape>(schedule: S) {
  const shared = {
    classType: linkFreeText(CLASS_TYPE_MAX).min(1),
    description: multiLineText(LONG_TEXT_MAX).nullable().optional(),
    startTime: timeHHmm,
    durationMinutes: durationMinutesField(),
    minRate: signedMoneyField(), // can be negative (teacher subsidizes)
    targetRate: signedMoneyField(),
    minStudents: z.number().int().positive().max(MAX_CLASS_SIZE),
    maxStudents: z.number().int().positive().max(MAX_CLASS_SIZE),
    vatPercent: vatPercentField().optional(),
    cancelDeadline: z.enum(['HOURS_48', 'HOURS_24', 'HOURS_12', 'HOURS_6']).optional(),
    autoCancelCheck: z.enum(['HOURS_4', 'HOURS_2', 'HOURS_1']).optional(),
    isPrivate: z.boolean().optional(),
    pricingMode: pricingModeField,
  };
  const inPerson = z
    .object({
      format: z.literal('in_person'),
      teacherRoomId: z.string().uuid(),
      roomCost: moneyField(),
      videoUrl: z.null(FORMAT_SHAPE_MESSAGES.videoUrlInPerson).optional(),
      ...shared,
    })
    .extend(schedule)
    .superRefine((d, ctx) => {
      for (const v of economicsViolations(economicsOf(d))) {
        ctx.addIssue({ code: 'custom', message: v.message, path: [v.path] });
      }
    });
  const online = z
    .object({
      format: z.literal('online'),
      teacherRoomId: z.undefined(FORMAT_SHAPE_MESSAGES.roomOnline).optional(),
      roomCost: z.literal(0, FORMAT_SHAPE_MESSAGES.roomCostOnline).optional(),
      videoUrl: videoUrlField(),
      ...shared,
    })
    .extend(schedule)
    .superRefine((d, ctx) => {
      for (const v of economicsViolations(economicsOf(d, 0))) {
        ctx.addIssue({ code: 'custom', message: v.message, path: [v.path] });
      }
    });
  return z.preprocess(
    (raw) =>
      typeof raw === 'object' && raw !== null && !Array.isArray(raw) && !('format' in raw)
        ? { ...raw, format: 'in_person' }
        : raw,
    z.discriminatedUnion('format', [inPerson, online]),
  );
}

export const createClassSchema = classFormatUnion({ date: isoDate });

export const updateClassSchema = z.object({
  classType: linkFreeText(CLASS_TYPE_MAX).min(1).optional(),
  description: multiLineText(LONG_TEXT_MAX).nullable().optional(),
  date: isoDate.optional(),
  startTime: timeHHmm.optional(),
  durationMinutes: durationMinutesField().optional(),
  // Not economic and never locked (#910); see LOCKED_FIELDS in src/lib/class-fields.ts.
  isPrivate: z.boolean().optional(),
  // Never locked either: a link is added when the teacher has one, booked or not.
  // The format and the room are fixed at creation, so they are not accepted.
  videoUrl: videoUrlField(),
  // Locked with the economics (#912); see PRICING_LOCKED_FIELDS in src/lib/class-fields.ts.
  pricingMode: pricingModeField,
  // Economic fields — only accepted when settings not locked (enforced by
  // updateClass in src/services/class-lifecycle.ts)
  roomCost: moneyField().optional(),
  minRate: signedMoneyField().optional(),
  targetRate: signedMoneyField().optional(),
  minStudents: z.number().int().positive().max(MAX_CLASS_SIZE).optional(),
  maxStudents: z.number().int().positive().max(MAX_CLASS_SIZE).optional(),
  vatPercent: vatPercentField().optional(),
}).strict();
// Cross-field economics and the format shape are checked on the merged row by
// the update service (economicsViolations, formatShapeViolations).

// 'completed' is deliberately absent: completion must go through
// POST /api/classes/[id]/complete so the pricing engine runs and
// payments + notifications are created. A bare status flip would
// silently skip billing.
//
// 'cancelled' is absent for a different reason (#327): it is not a
// `ClassStatus` at all any more. Cancellation writes
// `CalendarEntry.cancelledAt`, and the regular family reaches it through
// POST /api/classes/[id]/cancel — its own door, because it carries a duty of
// care the studio family's does not.
export const transitionClassSchema = z.object({
  status: z.enum(['draft', 'open', 'in_progress']),
});

// ============================================================================
// CLASS TEMPLATES
// ============================================================================

export const createClassTemplateSchema = classFormatUnion({ dayOfWeek: z.number().int().min(0).max(6) });

export const updateClassTemplateSchema = z.object({
  classType: linkFreeText(CLASS_TYPE_MAX).min(1).optional(),
  description: multiLineText(LONG_TEXT_MAX).nullable().optional(),
  // Editable, unlike a class's: a template's format reaches only the classes
  // generated after the edit. The room, the room cost and the link must agree with the format
  // the row ends up with; the update service checks that on the merged row.
  format: z.enum(['in_person', 'online']).optional(),
  // null: no room, for an online template.
  teacherRoomId: z.string().uuid().nullable().optional(),
  videoUrl: videoUrlField(),
  dayOfWeek: z.number().int().min(0).max(6).optional(),
  startTime: timeHHmm.optional(),
  durationMinutes: durationMinutesField().optional(),
  roomCost: moneyField().optional(),
  minRate: signedMoneyField().optional(),
  targetRate: signedMoneyField().optional(),
  minStudents: z.number().int().positive().max(MAX_CLASS_SIZE).optional(),
  maxStudents: z.number().int().positive().max(MAX_CLASS_SIZE).optional(),
  vatPercent: vatPercentField().optional(),
  cancelDeadline: z.enum(['HOURS_48', 'HOURS_24', 'HOURS_12', 'HOURS_6']).optional(),
  autoCancelCheck: z.enum(['HOURS_4', 'HOURS_2', 'HOURS_1']).optional(),
  isPrivate: z.boolean().optional(),
  pricingMode: pricingModeField,
}).strict();
// Cross-field economics and the format shape are checked on the merged row by
// the update service (economicsViolations, formatShapeViolations).

/**
 * A studio's booking page link as a request carries it: the same shape as
 * `videoUrlField` (trimmed, normalised to the parsed href, null or blank for
 * none), worded by `BOOKING_LINK_MESSAGES`.
 */
const bookingUrlField = () =>
  singleLineCharacters(z.string().trim(), BOOKING_URL_MAX * 2)
    .max(BOOKING_URL_MAX * 2)
    .transform((raw, ctx) => {
      if (raw === '') return null;
      const parsed = parseHttpsLink(raw, BOOKING_URL_MAX);
      if (parsed.ok) return parsed.url;
      ctx.addIssue({ code: 'custom', message: BOOKING_LINK_MESSAGES[parsed.error] });
      return z.NEVER;
    })
    .nullable()
    .optional();

// ============================================================================
// STUDIO CLASS TEMPLATES
// ============================================================================

export const createStudioClassTemplateSchema = z.object({
  classType: linkFreeText(CLASS_TYPE_MAX).min(1),
  dayOfWeek: z.number().int().min(0).max(6),
  startTime: timeHHmm,
  durationMinutes: durationMinutesField(),
  location: singleLineText(LOCATION_MAX).min(1),
  hourlyRate: moneyField(),
  bookingUrl: bookingUrlField(),
});

export const updateStudioClassTemplateSchema = z.object({
  classType: linkFreeText(CLASS_TYPE_MAX).min(1).optional(),
  dayOfWeek: z.number().int().min(0).max(6).optional(),
  startTime: timeHHmm.optional(),
  durationMinutes: durationMinutesField().optional(),
  location: singleLineText(LOCATION_MAX).min(1).optional(),
  hourlyRate: moneyField().optional(),
  bookingUrl: bookingUrlField(),
}).strict();

// ============================================================================
// STUDIO CLASSES
// ============================================================================

export const createStudioClassSchema = z.object({
  classType: linkFreeText(CLASS_TYPE_MAX).min(1),
  date: isoDate,
  startTime: timeHHmm,
  durationMinutes: durationMinutesField(),
  location: singleLineText(LOCATION_MAX).min(1),
  hourlyRate: moneyField(),
  bookingUrl: bookingUrlField(),
});

export const updateStudioClassSchema = z.object({
  studentCount: z.number().int().nonnegative().max(CAPACITY_MAX, CAPACITY_MESSAGE).nullable().optional(),
  classType: linkFreeText(CLASS_TYPE_MAX).min(1).optional(),
  location: singleLineText(LOCATION_MAX).min(1).optional(),
  date: isoDate.optional(),
  startTime: timeHHmm.optional(),
  durationMinutes: durationMinutesField().optional(),
  hourlyRate: moneyField().optional(),
  bookingUrl: bookingUrlField(),
  cancelledAt: z.string().datetime().nullable().optional(),
  substituteName: substituteNameField().optional(),
}).strict();

// ============================================================================
// REGISTRATIONS
// ============================================================================

const registrationClassId = { classId: z.string().uuid() };

/**
 * `POST /api/registrations`. At most one subject: a roster student
 * (`studentId`), a pending invitee (`invitationId`) or a new person
 * (`newContact`, with the CRM contact form's field rules); none means the
 * caller books themselves. Each member is `.strict()`, so a body naming two
 * subjects matches none and is a 400.
 */
export const createRegistrationSchema = z.union([
  z.object({ ...registrationClassId, studentId: z.string().uuid() }).strict(),
  z.object({ ...registrationClassId, invitationId: z.string().uuid() }).strict(),
  z.object({ ...registrationClassId, newContact: createInvitationSchema }).strict(),
  z.object(registrationClassId).strict(),
]);
export type CreateRegistrationBody = z.infer<typeof createRegistrationSchema>;

export const updateRegistrationSchema = z.object({
  status: z.enum(['attended', 'no_show', 'late_cancel']),
});

// ============================================================================
// WAITLIST
// ============================================================================

export const createWaitlistSchema = z.object({
  classId: z.string().uuid(),
});

export const claimWaitlistSchema = z.object({
  classId: z.string().uuid(),
});

// ============================================================================
// PAYMENTS
// ============================================================================

/** `POST /api/payments/[id]/paid`: the teacher's own mark, so the only method it records is `'manual'`. */
export const markPaidSchema = z.object({
  method: z.literal('manual'),
});

/**
 * `POST /api/payments/[id]/refund`: the attempt to refund in full, and what
 * becomes of the payment it settled. `choice` is null for an attempt that
 * did not settle the payment; the service decides which applies.
 */
export const refundSchema = z
  .object({ attemptId: z.string().uuid(), choice: z.enum(['waive', 'ask_again']).nullable() })
  .strict();

// ============================================================================
// NOTIFICATIONS & ANNOUNCEMENTS
// ============================================================================

/** One request's fan-out ceiling for a hand-picked audience. */
export const MAX_CUSTOM_AUDIENCE = 500;

export const createAnnouncementSchema = z
  .object({
    classId: z.string().uuid().optional(),
    studentIds: z.array(z.string().uuid()).min(1).max(MAX_CUSTOM_AUDIENCE).optional(),
    message: multiLineText(LONG_TEXT_MAX).trim().min(1),
  })
  .refine((body) => !(body.classId !== undefined && body.studentIds !== undefined), {
    message: 'Name one audience: a class or a list of students, not both.',
    path: ['studentIds'],
  });

// ============================================================================
// TOGGLE STATE (PATCH query params)
// ============================================================================

/**
 * The state a PATCH toggle should reach. Required, and deliberately not
 * defaulted: a request that omits it is a 400, not a toggle. Falling back to
 * toggling would leave the #98 behaviour reachable for any caller that forgets
 * the parameter — which is how one defect came to exist in six places.
 *
 * `state`, not `to`: `to` is already a date-range bound on `GET /api/classes`.
 */
export const templateStateQuerySchema = z.object({
  state: z.enum(['active', 'paused', 'archived', 'unarchived']),
});

/** The archive-only subset, for routes with no active/paused axis. */
export const archiveStateQuerySchema = z.object({
  state: z.enum(['archived', 'unarchived']),
});

/**
 * `PATCH /api/students/[id]?state=archived`'s optional body: the payment ids
 * the teacher confirmed waiving. Bounds only how many ids a request may send
 * and how long each may be; which ids a waive accepts is the rule in
 * `docs/data-model.md` (TeacherStudent).
 */
export const archiveStudentBodySchema = z.object({
  waivePaymentIds: z.array(z.string().min(1).max(64)).max(500).optional(),
}).strict();

// ============================================================================
// WEB PUSH
// ============================================================================

function base64urlOfLength(bytes: number, name: string) {
  return z.string().refine((v) => /^[A-Za-z0-9_-]+$/.test(v) && Buffer.from(v, 'base64url').length === bytes, `${name} is malformed`);
}

export const pushSubscriptionSchema = z.object({
  endpoint: z.string().url().max(2048).refine((v) => v.startsWith('https://'), 'Push endpoint must be https'),
  keys: z.object({ p256dh: base64urlOfLength(65, 'p256dh'), auth: base64urlOfLength(16, 'auth') }).strict(),
}).strict();

export const pushUnsubscribeSchema = z.object({
  endpoint: z.string().url().max(2048),
}).strict();
