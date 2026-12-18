# Substitute Teacher Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A teacher names a substitute on one class of either family. The class stays live, keeps its slot and its bookings, and shows the substitute on every surface that lists it. On a completed own class the substitute's share (`max(0, e)`) is shown with a private Mark as paid tick, and is left out of the teacher's earnings and counts.

**Architecture:** One nullable column on `CalendarEntry` (`substituteName`), exclusive with `cancelledAt` by a `CHECK`, and one on `Class` (`substitutePaidAt`). A pure split function next to `teacherEarningsCents` gives both shares from `classEarningsCents`. One framework-agnostic service (`src/services/substitute.ts`) sets, changes and clears the name on an own class and toggles the paid tick, under `Class`-then-entry locks. The studio family rides on the existing `PUT /api/studio-classes/[id]`. Public surfaces read the column through `listPublicSchedule`.

**Tech Stack:** Next.js 16 App Router, TypeScript strict, Prisma/PostgreSQL, Vitest (`unit`, `integration`, `components` projects), Playwright.

**Spec:** `docs/superpowers/specs/2026-12-16-substitute-teacher-design.md` (decisions cited as D1–D17). Issue #986.

## Global Constraints

- `substituteName` is trimmed, single-line, 1–60 characters (D17). `''` and whitespace-only mean clear. A newline or other control character is refused, not stripped.
- `CHECK ("cancelledAt" IS NULL OR "substituteName" IS NULL)` on `CalendarEntry` (D9). Every writer that sets `cancelledAt` sets `substituteName: null` in the same statement.
- Own class editability (D8): writable while `draft`, `open` or `in_progress` and not cancelled, and while `completed` with `classCompletedAt` no more than 7 days ago. Name the window once, `SUBSTITUTE_EDIT_DAYS = 7`, in the service module.
- Student notification (D10): only when the class's start instant is still ahead at the write, to students with an active registration and to waiting students, in the write's transaction. Essential type. Never after the start, never on a draft. The stored title and body carry no name; the email reads the entry's current `substituteName` at send time, as `videoLinkForEmail` does in `src/services/email-fallback.ts`.
- Teacher erasure clears `substituteName` on every entry of the teacher, both families, in its own pass (D17). Task 3's cancellation clears do not cover completed, in-progress or past studio entries.
- A write after completion clears `substitutePaidAt` (D8, D13). So does a `recordDonationTotal` that changes the share.
- No change to `ScheduleRule`, either template table, the generator, or either exclusion constraint (D6).
- No public channel carries `substitutePaidAt` or any amount. The substitute name is rendered with `textContent` in the widget and escaped in the feed.
- The student's payment breakdown (`src/components/student/payment-breakdown.tsx`, `resolvePaymentBreakdown`) does not change.
- Copy: `Substitute: <name>` where a label fits, `<name> is teaching this class` in sentences (D16). English only.
- Refusals carry a code registered in `src/lib/api-error-codes.ts`; tests assert the code with `expectRefusal`. A request whose goal already holds answers `respondUnchanged`, checked after ownership and after the refusals.
- Schema changes go through `pnpm exec prisma migrate dev --create-only --name <name>`, CHECK hand-appended, then `prisma migrate dev`. Prose about the migration goes in `docs/data-model.md`, not in the migration file.
- Stage exact paths; quote `(teacher)`, `(public)`, `(student)` paths.
- Every guard gets a break-it step: mutate, record the exact failure text in the commit body or ledger, restore, re-run green.
- No counts or member lists in comments (*Comment Discipline*, CLAUDE.md).

## Review Focus

1. **A cancellation writer that was missed.** The `CHECK` turns a missed writer into a 500 on a substituted class. Task 3 derives the writer set by grep, not from this plan, and each writer gets a test with a substituted entry.
2. **The 7-day boundary and the start-instant boundary.** Both are instants. Test just inside and just outside each, with a teacher outside UTC (Task 4).
3. **Lock order.** The service takes `lockClassRow` and then writes the entry, as `updateClass` does. A lock-order test like `class-lifecycle-lock-order.test.ts` covers it (Task 4).
4. **Money that moves after the tick.** A changed name after completion, and a re-recorded donation total that changes the share, both clear `substitutePaidAt`. A re-record that leaves the share equal does not (Tasks 4, 5).
5. **The report's empty state.** A teacher whose only completed class is substituted sees room costs, not "Nothing to report yet" (Task 9).
6. **The name in places that outlive it.** No stored notification carries it, and teacher erasure clears it on classes that erasure does not cancel (Tasks 4, 10).
7. **A name that looks like markup or a feed control sequence** (`<img src=x onerror=alert(1)>`, `a;b,c`). Literal text in the widget and on the page, escaped in the ICS summary (Task 7).

---

### Task 1: Data model

**Files:**
- Modify: `prisma/schema.prisma` (`CalendarEntry.substituteName String?`, `Class.substitutePaidAt DateTime?`, `NotificationType` gains `substitute_changed`)
- Create: `prisma/migrations/<timestamp>_substitute_teacher/migration.sql` (generated, plus hand-appended `CalendarEntry_not_cancelled_and_substituted` CHECK)
- Modify: `docs/data-model.md` (the two columns and the CHECK, one line each with why; the note on why the name sits on the entry, not the children)
- Test: `tests/integration/substitute-schema.test.ts`

Adding the enum member makes every `Record<NotificationType, …>` fail to compile until Task 4 registers it. Do Task 1 and Task 4's registration step in the same commit, or register a placeholder here and finish the copy in Task 4. The builder picks; say which in the ledger.

- [ ] **Step 1: Write failing tests.** Writing `cancelledAt` and `substituteName` together on one entry rejects with an error naming `CalendarEntry_not_cancelled_and_substituted`, for both kinds. Either alone succeeds. A fresh entry reads `substituteName === null`, a fresh class `substitutePaidAt === null`.
- [ ] **Step 2: Run, verify fail.** `pnpm exec vitest run --project integration tests/integration/substitute-schema.test.ts`
- [ ] **Step 3: Implement.** Schema, `--create-only` migration, append the CHECK, apply.
- [ ] **Step 4: Run, verify pass.**
- [ ] **Step 5: Break it.** Drop the constraint in `psql` on the dev DB, run the test, record the failure, restore with the migration's own `ADD CONSTRAINT`, confirm `pnpm run check-migrations` and `pnpm exec prisma migrate status` are clean.
- [ ] **Step 6: Commit.** `feat: substitute columns and cancelled/substituted CHECK (#986)`

### Task 2: The split and the name field

**Files:**
- Modify: `src/lib/teacher-earnings.ts` (add `substituteSplitCents`)
- Modify: `src/lib/schemas.ts` (add `substituteNameField`)
- Test: `src/lib/teacher-earnings.test.ts`, `src/lib/schemas.test.ts`

**Interfaces:**
- Produces: `substituteSplitCents(earnings: number | null): { substituteCents: number; teacherCents: number } | null`, giving `max(0, e)` and `min(0, e)` (D7). `substituteNameField(): ZodType<string | null>`.

- [ ] **Step 1: Write failing tests.** Split: positive, zero, negative, null. Field: trims, `''` and spaces become `null`, 60 characters accepted, 61 refused, a newline refused, a tab refused.
- [ ] **Step 2: Run, verify fail.** `pnpm exec vitest run --project unit src/lib/teacher-earnings.test.ts src/lib/schemas.test.ts`
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, verify pass.**
- [ ] **Step 5: Break it.** Replace `max` with the raw value; the negative case fails. Raise the length cap to 61; the 61 case fails. Record both, restore.
- [ ] **Step 6: Commit.**

### Task 3: Every cancellation clears the name

**Files:** derived, not listed. Run
`grep -rn "cancelledAt" src --include=*.ts | grep -v '\.test\.'` and read each hit that writes,
including the studio PUT's computed `cancelledAt` write in `src/app/api/studio-classes/[id]/route.ts`. Each hit that writes `CalendarEntry` (not `Registration` or `WaitlistEntry`) is in scope. At planning time that was the manual cancel route, `autoCancelClasses` in `src/services/class-transitions.ts`, the two teacher-erasure writes in `src/services/gdpr.ts`, and the studio PUT. Reconcile against the grep, not against this sentence.

- [ ] **Step 1: Write failing tests,** one per writer, each starting from an entry with `substituteName = 'Anna'`. The write succeeds, `cancelledAt` is set, `substituteName` is null. For the manual cancel and auto-cancel, the ordinary `class_cancelled` notification still goes out once.
- [ ] **Step 2: Run, verify fail.** Each fails on the CHECK.
- [ ] **Step 3: Implement.** Add `substituteName: null` to each write's `data`.
- [ ] **Step 4: Run, verify pass.**
- [ ] **Step 5: Break it.** Remove the clear from one writer; record the CHECK violation text; restore.
- [ ] **Step 6: Commit.**

### Task 4: The own-class service, routes and notification

**Files:**
- Create: `src/services/substitute.ts`, `src/services/substitute.test.ts`, `src/services/substitute-lock-order.test.ts`
- Create: `src/services/substitute-notice.ts` (modelled on `video-link-notice.ts`; no name in the row)
- Modify: `src/services/email-fallback.ts` (the new type's email reads the current `substituteName`, beside `videoLinkForEmail`)
- Create: `src/app/api/classes/[id]/substitute/route.ts` (`PUT { name: string | null }`), `src/app/api/classes/[id]/substitute-paid/route.ts` (`PUT { paid: boolean }`). Route shapes are the builder's (spec, Left to the builder); these are the proposal.
- Modify: `src/lib/api-error-codes.ts` (one 409 code for "not editable": cancelled, or completed outside the window; a second for the paid tick on a class with no positive share. Names are the builder's.)
- Modify: the `NotificationType` registries the compiler points at after Task 1: `src/lib/notification-retention.ts`, `src/lib/notification-links.ts`, `src/lib/push-policy.ts`, `src/lib/email-templates.ts`, `src/services/notification-policy.ts` (essential; whether it is also immediate is the builder's, following `video_link_updated`)
- Test: `tests/integration/substitute-api.test.ts`

**Interfaces:**
- Produces: `setClassSubstitute(db, teacherId, classId, name: string | null, now: Date)` and `setSubstitutePaid(db, teacherId, classId, paid: boolean)`, each returning a discriminated result (`applied` / `unchanged` / refusal reason), as `recordDonationTotal` does.

- [ ] **Step 1: Write failing tests.**
  - Set, change and clear on an open class with a registered and a waiting student, before the start: each notifies both students once, essential type. Clearing reads as the teacher teaching again.
  - Draft class: applies, notifies nobody.
  - In-progress class, and an open class whose start has passed: applies, notifies nobody.
  - Completed class 6 days 23 h after `classCompletedAt`: applies, notifies nobody, clears `substitutePaidAt`. 7 days and 1 minute after: refused with the code.
  - Cancelled class: refused with the code.
  - Same name, and clearing an already-clear name: `respondUnchanged`, 200, no notification. Another teacher's class: 404 or 403 as the class routes already answer, before any refusal.
  - Paid tick: set and clear on a completed substituted class with a positive share; refused on a class with no substitute, on one whose share is 0, and on a donation class with no recorded total; set twice answers unchanged.
  - Lock order: the service takes `Class` before the entry (pattern: `class-lifecycle-lock-order.test.ts`).
  - Teacher in `Pacific/Auckland` for both boundaries.
  - The stored notification's title and body do not contain the name; the email built for it shows the name current at send time, including after a change.
  - Paid tick: clearing a tick that is not set, or `paid: false` on a class with no positive share, answers unchanged.
  - Note for the route-level window test: `classCompletedAt` is trigger-stamped and write-once (`entry_completion_marker_guard`), so it cannot be backdated after completion. Stamp the entry's `classCompletedAt` first, then set `status = 'completed'` (NULL to a value is allowed, and the sync trigger writes only where NULL). Unit tests use the injected `now`.
- [ ] **Step 2: Run, verify fail.**
- [ ] **Step 3: Implement.** `lockClassRow`, re-read under the lock, refusals, unchanged check, entry write and notices in one transaction.
- [ ] **Step 4: Run, verify pass.**
- [ ] **Step 5: Break it.** (a) Change the window to 8 days; the 7-days-and-a-minute case fails. (b) Drop the start-instant check; the in-progress case fails on notification count. (c) Swap the lock order; the lock-order test fails. Record each, restore.
- [ ] **Step 6: Update `docs/lock-order.md`** if the new write is a lock site the document enumerates (it lists `Class`-then-entry writers; re-derive with the command that document gives).
- [ ] **Step 7: Commit.**

### Task 5: A re-recorded donation total clears the tick

**Files:**
- Modify: `src/services/donations.ts` (`recordDonationTotal`)
- Test: `src/services/donations.test.ts`

- [ ] **Step 1: Write failing tests.** On a substituted, completed donation class with `substitutePaidAt` set: a new total that changes `max(0, e)` clears the tick in the same write; a new total that leaves it equal (both below the room cost, say) keeps it; an unsubstituted class is untouched.
- [ ] **Step 1b: Write a lock-order test** (pattern: `src/services/donation-correction-lock-order.test.ts`): `recordDonationTotal` takes `Class` before the entry, and a concurrent `setSubstitutePaid` waits on it.
- [ ] **Step 2–4:** fail; implement: run `recordDonationTotal` in a transaction under `lockClassRow`, re-read the class and its entry's `substituteName` there, compute the share before and after, write `substitutePaidAt: null` when they differ; pass. The current unlocked read plus CAS cannot do this, because the share depends on the stored total and on the name, and the CAS guards neither.
- [ ] **Step 5: Break it.** Clear the tick unconditionally; the "equal share" case fails. Record, restore.
- [ ] **Step 6: Commit.**

### Task 6: Studio classes

**Files:**
- Modify: `src/lib/schemas.ts` (`updateStudioClassSchema` gains `substituteName`; the create schema does not)
- Modify: `src/app/api/studio-classes/[id]/route.ts` (destructure `substituteName` beside `cancelledAt` and `studentCount`, so it stays writable on a past row (D14); refuse it on a cancelled row, including a body that cancels and names in one request)
- Modify: `src/services/studio-class-editability.ts` only if its predicate must name the field; otherwise leave it
- Modify: `src/services/studio-class-edit-refusals.ts` (the income-record copy names the name as still writable; a refusal for naming a cancelled row)
- Modify: `src/components/studio-class/studio-class-edit-form.tsx` (`OwnedElsewhere` pins every schema key, so the new key fails the build until it joins)
- The GET and PUT responses are built field by field; add `substituteName` to both
- Test: `tests/integration/studio-api.test.ts`

- [ ] **Step 1: Write failing tests.** Future row: set, change, clear. Past row: accepts a name, and still refuses the whole body when a gated field rides beside it. Cancelled row: refused with a code. One body that un-cancels and names (`{ cancelledAt: null, substituteName: 'Anna' }`): accepted, because the row ends live. One body that cancels and names: refused. A cancel racing a name write answers the coded refusal, not a 500: decide the refusal inside the transaction, with the write conditional on `cancelledAt IS NULL`, not from the pre-read. No notification on any studio write (a studio class has no students in the app).
- [ ] **Step 2–4:** fail, implement, pass.
- [ ] **Step 5: Break it.** Move `substituteName` into the gated rest-spread; the past-row case fails. Record, restore.
- [ ] **Step 6: Commit.**

### Task 7: Public surfaces

**Files:**
- Modify: `src/services/public-schedule.ts` (`PublicClassEntry` and `PublicStudioEntry` gain `substituteName: string | null`; select it in both families and both modes)
- Modify: `src/app/(public)/[slug]/page.tsx` and its class card, `src/app/(public)/[slug]/book/[classId]/page.tsx`
- Modify: `src/lib/public-schedule-json.ts` and its test (where the JSON shape is built), `src/embed/schedule-widget.ts` (render the line), then rebuild `public/embed/v1.js` the way `src/embed/build.test.ts` expects
- Modify: `src/app/feed/[file]/route.ts` (summary wording is the builder's; `STATUS` stays `CONFIRMED`), `src/lib/ics.ts` only if the summary needs a new input
- Modify: wherever v1 of the public API is documented (`grep -rln "api/public/v1" docs`)
- Test: `src/services/public-schedule.test.ts` (or its integration twin), `src/lib/ics.test.ts`, `src/embed/schedule-widget.test.tsx`, `src/app/(public)/[slug]/page.test.tsx`

- [ ] **Step 1: Write failing tests.** The listing carries the name in `bookable` and `calendar` modes for both families; a substituted class is still returned by `bookable`. The widget renders `Substitute: <img src=x onerror=alert(1)>` as text. The feed escapes `;` and `,` in the name and keeps `STATUS:CONFIRMED`. The slug page shows the line on the card and the class stays bookable. The booking page shows it before booking.
- [ ] **Step 2–4:** fail, implement, pass.
- [ ] **Step 5: Break it.** (a) Render the widget line with `innerHTML`; the markup test fails. (b) Bypass `escapeText` for the summary in `src/lib/ics.ts`; the escaping test fails. Record both, restore.
- [ ] **Step 6: Commit.**

### Task 8: Student and teacher screens

**Files:**
- Modify: `src/app/(student)/bookings/page.tsx` and the booking detail it links to (the substitute line)
- Modify: `src/components/schedule/class-card.tsx` (both families: the line, and the not-yours-to-teach treatment in text and outline only, no new colour, no badge fill)
- Modify: `src/app/(teacher)/class/[id]/(overview)/page.tsx`; create a substitute sheet component in `src/components/class/` (name field, the D12 preview, Change and Remove once set). Shown while the name is writable: `draft`, `open`, `in_progress`, and completed within 7 days of `classCompletedAt`. Cancel renders only for `draft`/`open`, so the control cannot live inside that branch.
- Modify: `src/components/class/pricing-breakdown.tsx` (completed tiered class: `For <name>` and `Your earnings` lines from `substituteSplitCents`, Mark as paid control; pass the name as a prop, since its `cls` type has none)
- Modify: `src/components/class/donations-received-card.tsx` (the same lines for a completed donation class once `donationTotal` is recorded)
- Modify: `src/components/class/pricing-preview.tsx` (open class: the estimate shows the split)
- Modify: `src/services/class-lifecycle.ts` (`completeClass`'s teacher notice states the teacher's own share) and `donationCompletionNotice` in `src/services/donations.ts`; neither carries the name
- Modify: `src/app/(teacher)/studio-class/[id]/page.tsx` (Substitute beside Cancel, name only)
- Test: component tests beside each file

**Interfaces:**
- Consumes: `substituteSplitCents` (Task 2); for the D12 preview, `billAtLeastMinimum(...).earningsCents` (`src/lib/tier-estimates.ts`) on the current charged tiers and on a full class, each floored at zero.

- [ ] **Step 1: Write failing tests.** Confirmation: on an open class with booked or waiting students before the start, Save, Change and Remove each go through a second step whose button names the count ("Save and tell 8 students"); with nobody to tell, or after the start, they save in one step. The control on an in-progress class and on a class completed 6 days ago, and its absence after 7 days. The completion notice on a substituted class with a positive share states the teacher's `min(0, e)`. The preview at current bookings and at full (empty seats filled with `DEFAULT_INCOME_TIER`, computed on the server and passed to the sheet) for a tiered class, including one below its minimum and one with a negative `minRate`; the donation sentence instead of figures. The completed breakdown with a positive, zero and negative `e`; Mark as paid offered only for a positive known share. Student breakdown snapshot unchanged with and without a substitute.
- [ ] **Step 2–4:** fail, implement, pass.
- [ ] **Step 5: Check the screens in the running app** with `.claude/skills/verify/`, phone width, against `docs/design-brief.md`.
- [ ] **Step 6: Commit.**

### Task 9: Reporting

**Files:**
- Modify: `src/lib/reporting.ts` (`ReportClass.calendarEntry` gains `substituteName`; `buildReport`), and the `reporting.test.ts` fixtures in the same commit
- Modify: `src/app/(teacher)/settings/reporting/page.tsx` (select `substituteName`; the studio query and the distinct-students query exclude substituted rows; the empty state reads whether any completed class or studio class exists, not `classCount`)
- Test: `src/lib/reporting.test.ts`, the page's component or integration test

- [ ] **Step 1: Write failing tests (D15).** A substituted own class adds `min(0, e)` to earnings and its room cost to room costs, and adds nothing to `classCount`, a month's `classes` or `students`. A substituted studio class adds nothing anywhere. A teacher whose only completed class is substituted sees the report, not the empty state; a teacher whose only rows are substituted studio classes sees the empty state, since those count nowhere. A month whose only class is substituted still shows its row with 0 classes and its money. A substituted donation class with no recorded total still counts in `unrecordedDonationCount`, because the teacher's share (`min(0, e)`) is unknown until it is recorded.
- [ ] **Step 2–4:** fail, implement, pass.
- [ ] **Step 5: Break it.** Count substituted classes again; the count test fails. Record, restore.
- [ ] **Step 6: Commit.**

### Task 10: Reminders, GDPR, documentation

**Files:**
- Modify: `src/services/class-reminders.ts` (decide whether a reminder mentions or skips a substituted class; say which in the PR)
- Modify: `src/services/gdpr.ts` (the teacher export carries `substituteName` where it walks entries; erasure gets a pass of its own that clears `substituteName` on every entry of the teacher, modelled on `clearTeacherClassLinks`. It writes entries, so the regular family goes through `lockClassRowsOrdered({ entries: true })` and the studio family writes entry-first as its PUT does. Add the site to `docs/lock-order.md`.)
- Modify: `CLAUDE.md` (Class Lifecycle, Payment Model, Data Model: short, linking the spec), `docs/data-model.md`
- Test: the GDPR export and erasure tests, the reminders test

- [ ] **Step 1–4:** tests, fail, implement, pass. The erasure test covers a completed class, an in-progress class, and a past and a today's studio entry, each named before the erasure.
- [ ] **Step 4b: Break it.** Drop the erasure pass; the completed-class case fails. Record, restore.
- [ ] **CLAUDE.md:** the sentences "Terminal freezes the whole class … except `donationTotal`" and "only `studentCount` and `cancelledAt` stay writable" name the new field.
- [ ] **Step 5: Commit.**

### Task 11: End to end

**Files:**
- Create: `tests/e2e/substitute.spec.ts`

- [ ] **Step 1:** Teacher substitutes an open class with one booking; the student sees the notice and the line on `/bookings`; the line shows on `/[slug]`; the class completes; the teacher sees `For <name>` and marks it paid; the report leaves it out of the counts. A second class completes unnamed; the teacher names it afterwards and marks it paid.
- [ ] **Step 2:** Run with `--trace off`; green.
- [ ] **Step 3: Commit.**

---

## Order

Tasks 1 and 2 first. Task 3 must land before any task that can put a name on a class that is later cancelled in a test (Tasks 4, 6), or those tests fail on the CHECK for the wrong reason. Task 7 needs 1 and 2. Task 8 needs 4, 5 and 6 (the donation tick and the studio detail). Task 9 needs 6. Task 10 needs 3. Task 11 comes last.
