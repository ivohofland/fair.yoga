# Ethical Yoga App

A free, open-source toolkit for independent yoga teachers. Not a marketplace — a utility. Teachers bring their own students, manage their own classes, control their own business.

## Tech Stack

- **Framework:** Next.js 16 (App Router) — single process for frontend, SSR, and API
- **Language:** TypeScript with `strict: true` — no `any`, no implicit types, non-negotiable
- **Auth:** Magic link (`node:crypto`) + passkeys (@simplewebauthn/server). No passwords, no SMS. Sessions stored in DB.
- **Deployment:** Single VPS, Docker (Next.js + PostgreSQL), Nginx, Let's Encrypt

→ Full details: `docs/technical-architecture.md`

## Development Principles

**Test-first development.** Every feature starts with a failing test. Write test → see it fail → implement → see it pass → refactor. No PR merges without tests covering the change. This applies at all levels: unit tests for business logic, integration tests for API routes, e2e tests for user flows.

**TypeScript strict mode.** The compiler is the first line of defense. For an open-source project with volunteer contributors, strictness prevents entire categories of bugs.

**Services are framework-agnostic.** Business logic in `src/services/` takes typed inputs and returns typed outputs. No HTTP concerns, no framework imports. API routes are thin wrappers. This makes services independently testable and extractable if a separate API is ever needed.

**Work that must not be awaited returns `FireAndForget`, not `Promise<void>`.**
A function whose duration or failure would leak something its caller's
response withholds hands back no promise, so `.then()`/`.catch()` on it are
compile errors and the contract survives a caller who never read this file.
`deliverInvitation` (#166, #391) is the case that named it; the rule and how
to write a new one are in `docs/technical-architecture.md` (The Services
Layer → Work that must not be awaited).

**State the whole process must share lives on `globalThis`.** Next.js
evaluates a server module once per bundle layer, and `next dev` again after
an edit, so a module-level `Map` is several maps (#933, #935). A holder whose
readers and writers must agree uses `globalThis.__fairYoga… ??=`, and every
other one says why not in a `// per-instance:` line;
`src/lib/process-state-census.test.ts` fails on a holder that does neither.
The rule and the idiom are in `docs/technical-architecture.md` (The Services
Layer → Process-wide state).

**Refusals carry a registered code; "already done" answers 200.** Every 409
from `respondError` names a code from `src/lib/api-error-codes.ts`, which fixes
its status, and tests assert the code rather than the message. A request whose
goal already holds answers `respondUnchanged` instead of a red error, with the
check placed after ownership and after any refusal that makes the goal moot.
The rules and the copy register are in `docs/technical-architecture.md` (The
Services Layer → Error responses).

**Database changes require migrations.** When modifying `prisma/schema.prisma`, always create a migration with `pnpm exec prisma migrate dev --name <description>`. Never apply schema changes with raw SQL or `db push` alone — migrations must be tracked so other environments can reproduce the change. Once applied, a migration file is immutable — comments included; see *Comment Discipline*.

**Working a backlog issue?** Invoke the `solve-issue` skill (`.claude/skills/solve-issue/`) before anything else. It carries the whole arc — verify the issue's premise, brainstorm, spec (for difficult issues), plan, subagent build, multi-agent PR review, rebase-merge — plus the review gates and the failure modes this project keeps hitting. Written to run from an empty context, one issue per session. `.claude/skills/verify/` covers driving the running app.

## Comment Discipline

Comment drift cost PR #300 five review rounds. `generation.ts` and
`template-action-messages.ts` are more prose than code, and the paragraphs that
kept coming back wrong were the ones reaching past their own file.

- **A comment annotates the code it sits on.** Anything wider — counts,
  censuses, set membership, facts about another module — goes in `docs/` and the
  comment links to it. A claim reaching past its file has no owner: the person
  who invalidates it never sees it. `generation.ts`'s header docblock keeps an
  import census of its own importers, and #296 falsified it twice in one issue,
  both times by an edit made in another file.
- **Never write a count or a member list in prose — name the type.** "Every
  `SkipCounts` member" survives a fifth member; a prose roster does not.
  `countSkipReasons`'s docblock had its member counts refreshed and its
  call-site roster left stale, and so described a state this repo was never in.
- **Where membership matters, tether it to the compiler.**
  `satisfies Record<keyof T, true>` — `COUNT_KEYS`
  (`template-action-messages.ts`), `ROOM_SEARCH_SELECT` (`src/lib/room-projection.ts`)
  — or an exhaustive `switch` with a `never` default (`countSkipReasons`).
  `COUNT_KEYS` replaced an `&&` chain whose docblock promised a fourth member's
  check would land with it; #296 added the member, the promise did not, and the
  predicate asserted more than it checked. An untetherable membership claim is a
  `docs/` entry, not a comment.
- **Comments state what is true now.** What a comment used to say belongs in git
  and the PR body — not "this previously read X", and not `hasIntegerCounts`'s
  paragraph reconstructing how its own wording came to be wrong. If the risk is
  that someone reintroduces the error, add a test or a tether; if neither is
  possible, one line stating the constraint.
- **Prose about a migration goes in `docs/`.** A comment-only edit to an applied
  migration changes its checksum, and `prisma migrate status` compares names — so
  nothing catches it until the next `prisma migrate dev` demands a reset.
  Measured on `20260821120000_cross_family_slot_guard`, which is why that note
  sits in `docs/lock-order.md` instead.

Counts are legitimate in `docs/` and in this file — that is what having an owner
looks like — and they ship with the command that re-derives them, as
`docs/lock-order.md` does for `FOR UPDATE OF`. In a comment, never.

## Core Business Logic

### Pricing Engine

The heart of the app. Income-based pricing with compressed tier spread and scaling teacher rate.

- 5 income tiers with compressed 2× spread. Tier ratios: `[0.65, 0.80, 1.00, 1.20, 1.35]`
- Highest earner never pays more than ~2× the lowest
- Effective teacher rate is a per-class total (not per-student), scales linearly: min_rate (at min_students) → target_rate (at max_students)
- Setting min_rate = target_rate collapses to flat rate
- Negative min_rate allowed (teacher subsidizes room cost)
- Total class cost: `total = (room_cost + effective_teacher_rate) × (1 + VAT% / 100)`; room cost and rate are entered excl. VAT, each student's VAT is the VAT contained in their own price, and the teacher earns `total − room − VAT` (`Class.vatPercent`, 0 = no VAT; #819)
- Per-student price: `student_price = total / sum_of_tier_ratios × student_tier_ratio`
- Post-class billing based on registrations (not attendance)
- Prices are calculated after class ends, not during booking

→ Full algorithm: `docs/product-concept.md` (section: Income-Based Pricing Engine)

### Class Lifecycle

Classes move through states: `draft → open → in_progress → completed` (every member of the `ClassStatus` enum). `full` is a DERIVED display state, not a stored status — it means registrations have reached `max_students`. **Cancellation is not a status** (#327): it is `CalendarEntry.cancelledAt`, one column spelling liveness for both families, so a cancelled class keeps whatever status it held. `TerminalClassState` (`class-lifecycle.ts`) is the union that names the two terminal outcomes together

- A class completes 15 minutes after its end (`FINISH_GRACE_MINUTES`, `src/lib/finish-window.ts`), or earlier when the teacher finishes it, which they may from 15 minutes before the end but not before its start. Completion is when prices are calculated and payment requests go out (for a tiered class).
- `settings_locked` flips true on first registration — `LOCKED_FIELDS` (`src/lib/class-fields.ts`: the economic fields, `pricingMode`, then `date` and `startTime`) become immutable, so a booked class cannot be moved; `updateClass` answers 409 `SETTINGS_LOCKED`. Moving an unbooked open class re-decides auto-cancel (`redecideAfterMove`)
- **Format is fixed at creation on a class** (#911): an online `Class` cannot become in-person or the reverse, and `videoUrl` is not a `LOCKED_FIELDS` member, so the link may be set or replaced until the class is terminal. A template's format is editable and reaches only classes generated afterwards. `docs/superpowers/specs/2026-10-25-online-classes-design.md`
- A write may not newly place a class's start instant in the past — `updateClass` refuses a `date`/`startTime` edit that would (409), and `transitionClass` refuses a `draft → open` publish of a class whose start has passed. Service policy, not a constraint: the generator legitimately produces an `open` class whose start has already gone. Two doors, and since #194 they are all of them — `template-sync` was a third writer that rewrote `startTime` past no such guard, and deleting it leaves `updateClass` as the only statement that moves an existing class's schedule. Those three columns live on `CalendarEntry` since #327, so `updateClass` writes two rows and takes their locks in the order `docs/lock-order.md` fixes: `Class` first, then its entry
- Terminal (`completed` or cancelled) freezes the whole class — `updateClass` refuses every field, 409, except `donationTotal`, which only `recordDonationTotal` writes (see Donation classes). Two columns outside `updateClass` also move on a completed class: the entry's `substituteName`, for `SUBSTITUTE_EDIT_DAYS` (`src/lib/substitute-window.ts`) after completion, and `Class.substitutePaidAt` (see Substitute). The database freezes a narrower set on its own: `entry_frozen_schedule_guard` refuses a change to the entry's `date`, `startTime` or `durationMinutes`, which is what the retention sweep depends on, and `entry_terminal_liveness_guard` refuses a change to `cancelledAt` on a terminal REGULAR entry — a studio cancellation is reversible, so it is not frozen. The trigger reads a marker on its own row (`classCompletedAt`, written by `class_sync_entry_completed`), never `Class.status`, because a guard that reached back for the status would take the two rows in the opposite order
- Recurring classes: template generates instances on a rolling 4-week basis, runs indefinitely — **one class per week per template**, so a candidate date whose week already holds one of that template's classes (a cancelled one counts) is skipped rather than filled
- **A template is a stamp, not a live link** (#194, #284): editing one changes nothing that already exists — not the day, time, room, rates or capacity of any generated class, ever. The edit answers with the first week the new schedule can reach — or, for a paused or archived template, with that state instead, because the sweep skips those and no week could be named honestly; the hourly sweep is what lays a reachable one down. For a class template the edit also warns when that first class would start inside its cancellation deadline (#849). **One rule, and since #284 one generator**: `generateEntriesForRule` (`entry-generation.ts`) runs for either family under a `GeneratorFamily` descriptor, so the week key and the skip reasons are the same code on both sides — and `probeFirstEffectiveWeek`, in the same module, is likewise the one answer to which week an edit first reaches. A template moved Tuesday→Thursday therefore leaves its four Tuesdays standing and fills no week it already holds, whichever family it belongs to; the teacher cancels the Tuesdays they do not want, individually
- **Removal, and the two doors it is not** (#279): a studio class may be
  removed outright only where the hourly sweep cannot undo it — a manually
  logged one, or one whose **calendar date is strictly before the teacher's
  today**. A generated class dated today or later is refused with 409 and told
  to cancel instead, because removing it releases its entry's
  `(scheduleRuleId, date)` and the sweep recreates it within the hour.
  Deliberately *not* "one whose start has passed": the class's `startTime` is
  a stamp and the generator filters on the template's current one, so after a
  template time edit a started class can
  still be a candidate that same day — the date rule is immune, since no start
  time on a past date is still ahead. Removal is not undo, though, and since
  #284 it can ADD: a past generated class holds its template's **week**, so
  removing it frees that week and the sweep may fill a still-future candidate
  date in it — deleting an income record can put a new class on the schedule.
  A `StudioClassTemplate` is never removed
  at all: archiving withdraws its future window and records what it withdrew
  (`archivedAt`/`withdrawnCount`), and a delete would destroy that record. A
  cancelled studio class is **not** an income record — reporting excludes it —
  so nothing about keeping one is about money; a *generated* one survives
  because it holds its template's date (a cancelled **manual** class holds no
  template date and is freely removable).
- **Editing, and the date that moves only one way** (#276): a studio class
  whose **calendar date is strictly before the teacher's today** is an income
  record — only `studentCount`, `substituteName` and `cancelledAt` stay writable, and the PUT
  refuses the whole body rather than partially applying a count smuggled in
  beside a gated field. Today or later the whole schedule is editable,
  cancelled or not: a studio cancellation is recoverable, so it gates nothing.
  `date` is narrower still — it moves only on a **manual** row (a generated one
  holds its entry's `(scheduleRuleId, date)` against the sweep, which would
  otherwise recreate the class on the freed date within the hour) and only
  **forwards**, because a move landing before today freezes the row on arrival
  and the typo
  that caused it could not then be undone through the editor. Same shape as the
  `Class` family's #249 rule; logging a class that already happened stays open
  at `/studio-class/new`, which bounds its date field at neither end. The
  predicate is `studio-class-editability.ts`, sibling to the removal one, and
  it answers about the STORED row — the forward-only rule is the route's own
  third gate, because nothing reading the stored row can see a write that ends
  that row's editability
- **One teacher, one slot, across both families** (#296, #298, #327): a
  teacher holds at most one LIVE entry per overlapping time window counting
  `Class` and `StudioClass` together, and at most one live template per
  `(dayOfWeek, overlapping time window)` counting `ClassTemplate` and
  `StudioClassTemplate` together. Cancelled entries and archived rules do not
  participate — liveness is `cancelledAt IS NULL` on the entry and
  `isArchived = false` on the rule — and a PAUSED template still holds its
  slot. **Both halves are now one `EXCLUDE USING gist` constraint each**,
  `CalendarEntry_teacher_slot_excl` and `ScheduleRule_teacher_slot_excl`:
  index-backed and race-free by construction, the way within-family
  exclusivity always was, where each half used to be a per-table unique key
  plus a pair of triggers reading the sibling table with an unlocked `SELECT`.
  Both are RANGE-based, not exact-start — two windows that overlap conflict
  even when their start times differ, and an entry running past midnight
  conflicts with one on the following date. Two `Data Model` consequences
  follow: `ScheduleRule` holds the calendar identity both TEMPLATE families
  share (`teacherId`, `classType`, `dayOfWeek`, `startTime`,
  `durationMinutes`, `isActive`, `isArchived`, `archivedAt`,
  `withdrawnCount`) and `CalendarEntry` holds the one both ENTRY families
  share (`teacherId`, `classType`, `date`, `startTime`, `durationMinutes`,
  `cancelledAt`, `scheduleRuleId`), while the four children hold only their
  own economics and reach their teacher through their parent. The generator
  pre-checks and skips (`blocked_by_overlap`); ten write endpoints across eight
  route files answer 409 — the four entry-level ones naming the conflicting
  entry itself (family, time and date, via `probeConflictingEntry`), the six
  rule-level ones naming only which family holds the weekday slot, except
  their `heldBy: 'unknown'` case, which deliberately names neither
- Auto-cancel: system checks at configured time, cancels if below min_students
- Walk-ins can exceed max_students — teacher rate stays capped at target, extra students lower everyone's price
- After completion: pricing engine runs → payments created → notifications sent; a donation class (#912) runs no pricing and creates no payment — it invites everyone who came to give, once

### Waitlist (Hybrid Promotion)

- Until 1 hour before class: auto-promote the next in queue. An auto-promoted student can cancel free until the later of the cancel deadline and 15 minutes after promotion, unless that booking was late-cancelled before (`Registration.lateCancelledAt`, `keepsPromotionGrace`).
- Final hour before class: broadcast to everyone waiting, first to claim gets the seat. A claim is past the cancel deadline and charged.
- From class start: frozen.
- Retention: an entry that never became a registration is reaped once its class
  is terminal and *more than* 365 days past its date — a daily sweep, no migration of its own (the `date` half of that predicate is held by `entry_frozen_schedule_guard`, see Class Lifecycle)

### Payment Model

- **Level 1 (default):** Platform calculates prices. Student pays teacher directly (bank transfer, cash, etc) into the teacher's bank account in the payment's currency (`TeacherBankAccount`, one per currency), or through an open-ended payment link the teacher adds (`Teacher.paymentLink`), shown beside the bank methods. Teacher marks paid manually.
- **Level 2:** Teacher connects their own Mollie account by OAuth (`ProcessorConnection`; Stripe follows, #386). The methods that account has enabled and `MOLLIE_METHODS` (`src/lib/processor-methods.ts`) also holds appear as rows on the pay page; an allowlist, not a block-list, because the line is "no method whose product is deferred payment" (PayPal is on it by the owner's decision, and its own pay-later offers can show inside PayPal's checkout). A student's tap creates a `ProcessorPayment` with one method; a webhook or the student's return, each believed only through an authenticated fetch, marks the `Payment` paid. A teacher may refund a Mollie payment in full, choosing to waive or ask again. Teacher pays processor fees. Platform is never a financial intermediary. `docs/superpowers/specs/2026-10-18-mollie-connect-design.md`
- **Grace policy (#47):** `PaymentStatus` is `pending → paid / overdue / not_charged`, both paid and not_charged reopening to pending. `not_charged` is the teacher waiving a post-completion payment they choose not to collect — a genuine emergency, lenience — never a refund except Mollie's: `markPaymentNotCharged` still refuses a paid payment, and `paid → not_charged` is written only by the completion of a Mollie refund the teacher chose to waive on (and a Mollie-settled payment leaves `paid` only by refund, until a chargeback, a revoked grant, or dashboard refunds covering it in full, Decision 17) — and never available before completion, since `Payment` rows are created only by `completeClass`. For a tiered class, reporting (`/settings/reporting`) reads the completion snapshot (`Class.totalRevenue` and `vatTotal`), written once at completion; a donation class reads `donationTotal` instead (see Donation classes) — marking a payment not_charged afterward doesn't touch it, so a waived amount stays counted there exactly as it did before this policy existed. Reporting was never the lie the "charged" copy was about; the payments-overview's own outstanding total was the only number a mis-marked payment could inflate.
- **Donation classes (#912):** `Class.pricingMode = donation` shows no amount to students. Completion stamps `Registration.donationInvitedAt` on everyone who came (`DONATION_INVITED_STATUSES`) and sends an optional `donation_invitation` linking to `/bookings/{classId}/give`, which shows the teacher's Level 1 details live with no amount. The teacher records `Class.donationTotal` (null = not recorded; VAT derived on read). See `docs/superpowers/specs/2026-10-25-donation-classes-design.md`.
- **Substitute (#986):** `CalendarEntry.substituteName` is a name the teacher types for whoever teaches in their place, on either family; the entry stays live and holds its slot, and a `CHECK` keeps it exclusive with `cancelledAt` (every cancel clears it). On an own class students stay booked and pay as usual; the substitute's share is `max(0, e)` of the class's earnings and the teacher keeps `min(0, e)` (`substituteSplitCents`), never stored. `Class.substitutePaidAt` is the teacher's private tick. Setting, changing or clearing the name before an open class starts tells its booked and waiting students (`substitute_changed`, essential, no name in the stored row). Reporting leaves a covered own class out of its counts and keeps its money; a covered studio class earned the teacher nothing, so reporting leaves it out entirely. `docs/superpowers/specs/2026-12-16-substitute-teacher-design.md`
- **Payout-change alert (#786):** every bank-account or payment-link change emails the teacher a masked before/after with a *This wasn't me* link that pauses payments (students are told to hold off and are not chased) until a resume behind the passkey the pause froze — `docs/superpowers/specs/2026-10-08-payout-change-alert-design.md`, and `docs/technical-architecture.md` (Resuming paused payments).

### Communication (Four Layers)

1. In-app notification (real-time via SSE)
2. In-app inbox (kept for a year; waitlist spot alerts and donation invitations for 30 days — `src/lib/notification-retention.ts`)
3. Email fallback (unread after 30 min — sooner when the linked class starts within 2 h, and on the next sweep regardless of either for a type in `IMMEDIATE_EMAIL_TYPES` (`src/services/notification-policy.ts`); students can opt out of optional messages, essential booking messages always email; teachers choose per event in Settings → Notifications, and an auto-cancel is emailed if missed, whatever the settings)
4. Web push (best-effort, normally sent within seconds by the `push-dispatch` sweep to devices the person turned on; per-group preferences on the profile — never replaces or delays email, and a delivered push marks nothing read or emailed; tapping it opens the inbox at that row; money groups show a fixed line instead of the body; no badge)

Class reminders are not a fallback: the `class-reminders` sweep sends them at the recipient's chosen moment, in the app, by email or both, and each is sent at most once.

One-to-many only. No group chat. Teachers use external tools for community.

### Announcements

Teacher sends message to all students of a specific class, to all their students, or to a chosen subset of them. Creates one Notification per recipient; a student already told the same message in the last two minutes is skipped.

## Data Model

Key design decisions:
- `tier_at_booking` on Registration captures income tier at booking time — serves as income history, no separate tracking needed
- `StudentPrivacy` is per-teacher — students control what each teacher can see, default is maximum privacy
- `TeacherRoom` holds private rental rate per teacher — never shared between teachers
- `CalendarEntry` is the calendar (#327): when a teacher is teaching and for how long, one table for both entry families, keyed by `kind`. `Class` and `StudioClass` hang off it by the composite `(calendarEntryId, kind)` and hold only their own economics — a `CHECK` pins each child's own `kind` literal, which is what makes that key mean "this family's children hang off this family's entries" rather than merely "the pair agrees". `ScheduleRule` is the same arrangement one layer up for the two template families (#298)
- Currency (#758) is the `Currency` enum on `Teacher.currency`. A row carries its own `currency` snapshot, stamped by every writer, only if it can freeze while the teacher's currency moves; those rows are the models besides `Teacher` with a `currency` column (`grep -nE '^\s+currency\s' prisma/schema.prisma`, then the `model` each line sits in). Every other priced row reads the teacher's; `Registration.price` and `Payment.amount` read their class. A currency switch relabels only what is still editable, numbers unchanged (`docs/superpowers/specs/2026-10-06-multi-currency-design.md`); cross-row sums group per currency, and the EPC QR exists only for EUR payments
- `substituteName` on `CalendarEntry` (#986) is shown on every public listing, to booked students and on the teacher's cards; it is personal data about a third person, so it rides in the teacher's export and a teacher's erasure clears it on every entry (`clearTeacherClassSubstituteNames`, `clearTeacherStudioSubstituteNames`)
- `StudioClass` is disconnected from Room/Student — income tracking only; its calendar half is the entry above, and it has no registrations, no pricing engine and no `status`
- `Account` owns auth (email identity, sessions, passkeys); `Teacher`/`Student` are optionally-linked profiles — one login serves both hats, teacher pages require a teacher profile and student pages a student one. A teacher may not link a student unilaterally: adding a CRM contact creates only an `Invitation`, and the `TeacherStudent` link forms only once the invitee accepts it (or books a class). The exception is a walk-in, where the teacher registers someone standing at the door: presence is acceptance, so it links them and accepts their invitation, creating a `Student` when the address has none; it never lifts a `TeacherBlock` (`docs/data-model.md`, Invitation → Walk-ins). Unclaimed `Student` rows are created only by a walk-in and are claimed on first sign-in, or by an account at that address adding the student hat. A student who says no leaves a `TeacherBlock`, which keeps that teacher from re-adding them — written by `unlinkTeacher` after a link, by `declineInvitation` on a plain decline, and by `declineByToken` when the invitation email's unsubscribe link is followed (no session; why that is safe: `docs/data-model.md`, Invitation). The declined `Invitation` row is what makes a re-invite answer `DECLINED`, but it is not the refusal: a refusal is a row, never a key derived from an address the subject's own erasure rewrites (#522, stated with its check in `docs/data-model.md`)
- `isPrivate` on `Class` and `ClassTemplate` (#910) keeps a class off every public listing (`/[slug]`, the embed JSON, the calendar feed) — the one public listing query (re-derive: `grep -rn "export async function listPublicSchedule" src`; the query is in `src/services/public-schedule.ts`) — while its booking link works for anyone holding it. Not a `LOCKED_FIELDS` member; the template stamps it like any other field. `docs/superpowers/specs/2026-10-24-private-classes-design.md`
- `ClassFormat` (#911) on `Class` and `ClassTemplate`: an online row has no room, `roomCost = 0` and an optional `videoUrl`, tied by the `*_format_shape` CHECKs. The link is shown only to the teacher and to a student with a live registration — under `/bookings`, and as a Join button in their email — public types cannot hold it (`PublicClassLocation` types it as `never`), and it is never stored in a notification. `docs/superpowers/specs/2026-10-25-online-classes-design.md`
- Session/passkey tables managed by auth layer, keyed by account

→ Full schema with all fields and types: `docs/data-model.md`

## Information Architecture

**Bottom tab bar** — 64px, exactly 4 tabs with Lucide-style line icons:

**Schedule** (home, `/schedule`) · **Students** (CRM) · **Inbox** (notifications) · **Settings** (index page: recurring, studio classes, rooms, profile)

- The tab bar renders only on the four tab roots; active tab = teal icon + label in a teal-tint pill, gold dot on Inbox when unread.
- **Detail views are separate pages** — tapping a class, student, or notification opens a full page with a back link; the tab bar hides there.
- Class detail is one adaptive page that transforms based on lifecycle stage (draft → open → full → in_progress → completed, plus cancelled) — `full` here is the derived at-capacity view of `open`, and cancelled is the entry's `cancelledAt`; neither is a stored status
- Dashboard IS the schedule — the Schedule tab lives at `/schedule`, the teacher's home base once signed in. `/` is the public landing page
- Rooms are in Settings (set-up-once infrastructure)
- Studio classes are a quick entry in the schedule list (visually lighter dashed cards)

→ Full IA reference: `docs/information-architecture.md`
→ Navigation and component patterns: `docs/design-brief.md`

## Design Philosophy

Calm utility, warm minimalism — a thoughtful yoga teacher who happens to be good with numbers. The v2 design system lives in `docs/design_handoff_fairyoga/`; tokens are in `src/app/globals.css` (Tailwind v4 `@theme`, no tailwind.config).

- **Mobile-first** — teachers use this on their phone between and during classes; 640px content column, applied by each route group's layout (`ContentColumn`) — the marketing pages (`/`, `/sliding-scale`, `/donation-based`) sit outside every group and lay out their own 960px one
- **Essentially no motion** — no transitions or hover lift; hover/press are defined color steps
- **Depth without shadows** — sand-soft cards (radius 16) + 1px border on cream; the only shadow is reserved for sheets/modals
- **Cards for classes, rows for directories** — class cards carry the signature registration progress bar (danger→teal fill, ink tick at minimum); directories use ≥56px chevron rows
- **Status: fill encodes time** — outline badge = upcoming, tint = now, solid = done; payment states are text only (✓ Paid / ○ Unpaid), never badges
- **Icons narrowly** — Lucide-style line icons (stroke 1.75, inlined, no dependency) in the tab bar, chevrons, and checkmarks; words come first everywhere else
- **No gamification** — no streaks, no reward badges, no monthly summaries, no loyalty messaging
- **No attention economy patterns** — this is a tool, not an engagement platform
- **Cursor pointer on all interactive elements** — all `<a>`, `<button>` and `<summary>` elements get `cursor: pointer` globally via CSS. No need to add `cursor-pointer` class individually.
- Typography: six styles only (`type-display/title/subtitle/body/label/caption/number`) — Georgia bold headings (teal/ink), system sans body, tabular teal numbers
- Colors: teal (#1A5653) primary + success, cream (#F7F4EF) page bg, sand-soft (#F0E9DC) surfaces, brown (#6B5B4E) text, gold (#C4A96A) attention, danger (#B85C5C) outlines/text only — never pure white, no gradients

→ Working design brief: `docs/design-brief.md`
→ Vendored design system: `docs/design_handoff_fairyoga/`

## Key Constraints

- **Privacy first:** No health data. No experience levels. No notes field (GDPR Article 9 risk). Structured optional fields only: phone, birthday, address.
- **Per-class economics:** No pooling across classes. Teachers balance their own week through rate settings.
- **English first:** International from day one, i18n routing deferred.
- **Free platform:** Open source, volunteer development, funded by teacher donations. Transparent running costs page (Dana-inspired).
- **VPS budget:** Everything runs on a single 2GB VPS. No microservices, no separate backend process.

## Open Questions

- Level 2 failed payment retry policy (parked)
- Tier labels — the class-form pricing preview and the `/sliding-scale` calculator (`PricingPreviewResult`) show the number with its `TIER_INFO` label ("1 · Getting by") since #773; the class-detail price tables (`PricingPreview`, `PricingBreakdown`) still read "Tier N". Whether those follow, and the labels' wording, are still the UX copy phase's
- Tier adjustment framing — deferred to UX copy phase
- GDPR/legal review — parked for proper legal consultation

## Reference Documents

| Document | What it contains |
|---|---|
| `docs/product-concept.md` | Full product concept — all 39 product questions resolved |
| `docs/data-model.md` | Complete data model with all fields, types, relationships, and design notes |
| `docs/technical-architecture.md` | Tech stack, project structure, services layer, auth flow, deployment |
| `docs/supply-chain.md` | Where this repo installs dependencies and why every path is `pnpm install --frozen-lockfile`; what is enforced rather than merely correct; which advisories currently stand and why CI's advisory audit step does not block on them; and the supply-chain controls not yet in place (#531) |
| `docs/information-architecture.md` | 4-tab IA, adaptive class detail, 5 user flows |
| `docs/teacher-screens.md` | 36-screen teacher screen inventory by journey phase |
| `docs/design-brief.md` | Working design brief — v2 tokens, navigation, components, screen patterns |
| `docs/design_handoff_fairyoga/` | Vendored v2 design system — tokens, component reference, guidelines, UI kit |
| `docs/implementation-plan.md` | 8-phase implementation plan with task breakdowns |
| `docs/visual/teacher-journey.docx` | 8-phase teacher journey with user stories and acceptance criteria |
| `docs/visual/student-journey.docx` | 4-phase student journey with user stories and acceptance criteria |
| `docs/visual/pricing-simulator.html` | Interactive pricing simulator with editable tier ratios |
| `docs/visual/data-model.html` | Visual ERD with interactive domain filtering |
