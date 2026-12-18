# Substitute teacher (#986)

A teacher can mark one class, of either family, as taught by someone else.
The class still takes place. It stops being something the teacher has to
teach, and everyone who looks at the schedule sees who teaches it.

## Intent

Today the only way to take a class off your own plate is to cancel it. A
cancelled class disappears from the teacher's page and the website widget,
tells every booked student the class is off, and never bills. None of that is
true of a class a colleague covers.

A substituted class is a third thing, beside "mine" and "cancelled": it is
live, it is on the public schedule, and it carries a name.

## Goals

- One action, beside Cancel, on a class and on a studio class: name the
  substitute.
- The teacher's own schedule shows clearly that the class is covered and by
  whom.
- Every public place that lists the class shows the substitute.
- For the teacher's own classes, nothing about students changes: bookings,
  waitlist, completion, prices and payment requests run as if the teacher
  taught.
- After an own class completes, the teacher sees what the substitute should
  get and can tick it off as paid. That amount is not counted in the teacher's
  own earnings.

## Non-goals

- Moving students, bookings or payments to another teacher's account. The
  substitute is a typed name, not a fair.yoga account. Nothing about the
  students is shared with them and they receive no message.
- Freeing the teacher's time slot. A substituted class keeps holding its slot
  (owner's decision: a covered class is not something to drop for another
  one). `CalendarEntry_teacher_slot_excl` is not touched.
- Substituting a whole recurring series. Templates carry no substitute and
  stamp none. It is set per class.
- A negotiated fee. The amount is not editable.
- Paying the substitute through the app, or a total of what is owed to
  substitutes anywhere outside the class itself.

## Anti-goals

- A substituted class must never read as cancelled, to students, on a public
  surface or in a subscribed calendar.
- The substitute must never owe the teacher money, and the teacher must never
  be worse off than if they had taught the class themselves.
- The name field must not become a notes field (Key Constraints, CLAUDE.md).

## Constraints found in the code

- **Three public surfaces, one query.** `listPublicSchedule`
  (`src/services/public-schedule.ts`) feeds `/[slug]`, the embed JSON
  (`/api/public/v1/schedule/[key]`, rendered by `public/embed/v1.js`) and the
  calendar feed (`/feed/[file]`). The page and the embed use `bookable` mode,
  which drops cancelled entries. The feed uses `calendar` mode, which keeps
  them marked. `/[slug]` never lists studio classes; the embed and the feed
  list them only when `Teacher.scheduleShareStudio` is on.
- **Cancelling does far more than hide.** `api/classes/[id]/cancel/route.ts`
  notifies registered and waiting students, closes the queue, and a cancelled
  class is skipped by completion, so no `Payment` is ever created.
- **Earnings are derived, not stored.** `classEarningsCents`
  (`src/lib/reporting.ts`) computes `total − room − VAT` through
  `teacherEarningsCents` from the completion snapshot (`Class.totalRevenue`,
  `vatTotal`, `roomCost`), or from `donationTotal` for a donation class.
- **A past studio class is an income record.** Only `studentCount` and
  `cancelledAt` stay writable on one (`studio-class-editability.ts`, #276).
- **Lock order** for a write touching a `Class` and its entry is `Class`
  first, then the entry (`docs/lock-order.md`).

## Approaches

1. **A substitute name on the live entry; the slot stays held.** *Chosen.*
   The class is not cancelled, so booking, the waitlist, completion and
   payments need no change, and the bookable listing passes it through
   untouched. The teacher cannot schedule something else in that window.
2. **The same, but a substituted entry frees the slot.** Lets the teacher
   teach elsewhere at that time. Needs the exclusion constraint replaced and a
   refusal path when a substitution is undone into a slot since taken.
   Rejected by the owner on principle, not on cost.
3. **Substitution as a flavour of cancellation.** Rejected: the page and embed
   drop cancelled classes, cancelling tells students the class is off, and
   completion skips it. Each would need an exception.

## Decisions

Numbered so the plan can cite them. 1–6 are the owner's. 7–17 were calls
made while writing this; the owner approved them on 2026-12-18, with the
changes to 8, 10 and 15 written in below. The no-name notification (in 10),
the locked donation write (in 13), the erasure pass (in 17) and 18 came out
of the design review that followed.

1. **Studio class:** a Substitute action beside Cancel. Shown on the teacher's
   overview, in the embed and in the feed.
2. **Own class:** students stay booked and payments run as if the teacher
   taught. Shown on the teacher's page, in the embed and in the feed.
3. **The substitute gets the teacher's full earnings for the class:** what was
   billed, less the room, less VAT. VAT and the room are settled by the
   original teacher exactly as on any other class.
4. **Never below zero.** Where earnings are negative (a negative `minRate`
   with few students), the substitute's amount is 0 and the shortfall stays
   the teacher's.
5. **Billed, not collected.** An unpaid, overdue or `not_charged` payment does
   not reduce the substitute's amount.
6. **The slot stays held** (approach 1).
7. **No stored amount.** With `e = classEarningsCents(class)`:
   substitute's share = `max(0, e)`, teacher's earnings = `e − max(0, e)`,
   which is `min(0, e)`. Both are null while `e` is null (an unrecorded
   donation class). One pure function next to `teacherEarningsCents` returns
   both, and every teacher screen and the report read it. For a tiered class
   `e` is fixed because its inputs are the completion snapshot; whether it
   is split follows the name, which decision 8 freezes 7 days after
   completion. For a donation class it moves whenever the teacher
   re-records `donationTotal`, as that class's earnings already do today.
   Because `e` is what completion actually billed, a class that ran below its
   minimum passes its shortfall (`billAtLeastMinimum`,
   `src/lib/tier-estimates.ts`) to the substitute, down to zero and no
   further: the substitute gets what the teacher would have earned, not the
   minimum rate. That path is narrow. Every class has an auto-cancel check
   (`AutoCancelCheck` has no "off"), a substituted class goes through it like
   any other, and late cancellations still count, so a class runs below its
   minimum only when someone leaves for free after the check: a promotion
   grace, or the teacher removing a student.
8. **On an own class the name may be set, changed or cleared while the class
   is `draft`, `open` or `in_progress` and not cancelled, and for 7 days after
   it completes (`CalendarEntry.classCompletedAt`). After that it is frozen.**
   A substitution is usually arranged at the last minute and a class
   auto-completes 15 minutes after its end, so a teacher who forgot needs a
   way to put it right. A week is the window: only that week can still shift
   in the report, and older months stay fixed. A change after completion
   tells no student (decision 10) and clears `substitutePaidAt` (decision 13),
   because the amount ticked off is no longer the amount owed to that name.
9. **Substituted and cancelled are mutually exclusive.** Setting a substitute
   on a cancelled entry is refused. Cancelling a substituted entry (by the
   teacher or by auto-cancel) clears the name in the same write, and the
   normal cancellation message goes out. A `CHECK` on `CalendarEntry` holds
   it.
10. **Students are told, before the class starts.** Setting, changing or
    clearing the substitute on a class whose start instant is still ahead
    notifies every registered and waiting student, in the same transaction as
    the write. It is an essential message (it emails like `class_cancelled`
    does), not an optional one. Clearing reads as the teacher teaching again.
    From the class's start on, the write tells nobody: during the class the
    students are in the room, and after it the message would be news about
    something already over. A draft class has nobody to tell. The stored
    notification carries no name: its title and body say that a substitute
    is teaching, or that the teacher is teaching again, and point to the
    booking. The email reads the entry's current `substituteName` when it is
    sent, the way `videoLinkForEmail` reads the current link. So a typo fixed
    a minute later never reaches a student's inbox, a student's data export
    holds no third person's name, and a year of retention keeps none.
11. **No new cancellation right.** A student who does not want the substitute
    cancels under the class's ordinary deadline rules, as is usual at
    studios. A free cancellation would also come out of the substitute's
    share.
12. **The preview before choosing.** For a tiered class the Substitute sheet
    shows what the substitute would get at the current number of bookings and
    at a full class, so a teacher who subsidises a class can tell the
    substitute before they agree. Both figures come from the maths completion
    uses, `billAtLeastMinimum(...).earningsCents` on the current charged
    tiers and on a full class, floored at zero, so a class below its minimum
    previews the shortfall it would really carry. For a donation class the
    sheet says in words that it is what is given, less room and VAT.
13. **Mark as paid is private bookkeeping.** `Class.substitutePaidAt`, set and
    cleared by the teacher, shown only on the completed class. No message to
    anyone. Offered only when the substitute's share is a known amount above
    zero. A `recordDonationTotal` write that changes the share clears the
    tick in the same transaction, because the amount ticked off is no longer
    the amount owed. To decide that from current values, `recordDonationTotal`
    moves under `lockClassRow` and re-reads there, as
    `claimCorrectionInvitation` in the same file does. The tick reads the
    share under the same lock. Clearing a tick that is not set, or a share
    with nothing to tick, answers unchanged.
14. **A substituted studio class leaves income like a cancelled one,** and its
    name stays writable on a past row, alongside `studentCount` and
    `cancelledAt`, because a teacher corrects it after the fact the same way.
15. **Counts in the report.** A substituted own class is not counted as a
    class the teacher taught: it is left out of the class count, the
    students-reached count and the month's class and student columns. Its
    money stays, because it still goes through the teacher: its earnings line
    is `min(0, e)` and its room cost counts as always. A substituted studio
    class counts nowhere. The report's empty state ("Nothing to report yet")
    is decided by whether any completed class exists, not by the class count,
    so a teacher whose only completed classes were covered still sees their
    room costs.
16. **Wording.** `Substitute: Anna` wherever a label fits, and
    `Anna is teaching this class` in sentences. English only, like the rest of
    the embed (#960 is still open).
17. **The name** is trimmed, single-line, 1–60 characters. It is personal data
    about a third person, typed by the teacher: it belongs in the teacher's
    export and goes with the teacher's erasure. Erasure cancels only the
    classes still ahead, so it clears the name on every entry of the teacher
    in a pass of its own, both families, the way `clearTeacherClassLinks`
    clears `videoUrl`. Two copies are outside the app's reach and follow from
    decisions 1 and 2: a calendar that subscribed to the feed keeps the events
    it has fetched, and the public schedule cache holds a name for up to its
    lifetime after a clear.
18. **Archive and move.** Archiving a template deletes its future unbooked
    classes, and a substituted one goes with its name. Moving an unbooked
    class keeps the name, because it is the same class and the substitute
    agreed to it; the teacher changes or removes it if the new time does not
    suit them.

## Design

### Data

- `CalendarEntry.substituteName String?`. On the entry, not the children,
  because both families and all three public surfaces already read the entry.
- `CHECK ("cancelledAt" IS NULL OR "substituteName" IS NULL)` on
  `CalendarEntry`, in the migration that adds the column. Prose about the
  migration goes in `docs/`, not in the migration file.
- `Class.substitutePaidAt DateTime?`.
- `NotificationType` gains one member for decision 10.
- No change to `ScheduleRule`, either template table, the generator or the
  exclusion constraints.

### Service

A framework-agnostic service holds set, change and clear for both families,
and the paid tick. Typed in, typed out, no HTTP.

- Own class: lock `Class`, then the entry. Re-read under the lock. Refuse a
  cancelled class, or one completed more than 7 days ago, with a registered code (a new member of
  `src/lib/api-error-codes.ts`; tests assert the code). A request whose goal
  already holds (same name, or clearing what is already clear) answers
  `respondUnchanged`, checked after ownership and after the refusal. Write the
  name and create the notifications in one transaction.
- Studio class: the existing `PUT /api/studio-classes/[id]` gates decide what
  a past row accepts. `substituteName` joins the fields a past row may still
  write. Refused on a cancelled row.
- Paid tick: only on a completed, substituted class with a share above zero.
  Setting an already-set tick answers `respondUnchanged`.
- Both cancel paths (the manual route and `autoCancelClasses`) clear
  `substituteName` in the write that sets `cancelledAt`.

Routes are thin wrappers. Their shape is the builder's.

### Public surfaces

`PublicClassEntry` and `PublicStudioEntry` gain `substituteName: string | null`.

| Surface | Change |
|---|---|
| `/[slug]` | The class card carries the substitute line. The class stays bookable. |
| `/[slug]/book/[classId]` | Shows the substitute before the student books. |
| Embed JSON v1 | Additive `substituteName` field on both entry kinds. `public/embed/v1.js` renders the line. |
| Calendar feed | The substitute goes into the event's summary. `STATUS` stays `CONFIRMED`. The entry's `updatedAt` already moves with the write. |

### Student surfaces

The substitute line appears wherever a student sees a class they booked or
are waiting for: `/bookings` and the booking detail. The notification of
decision 10 links to the class the way `video_link_updated` does.

The student's "Where your payment goes" breakdown
(`src/components/student/payment-breakdown.tsx`) does not change: it keeps
one undivided `Teacher` line. What the teacher and the substitute settle is
private to the teacher, so `resolvePaymentBreakdown` is out of scope.

### Teacher surfaces

- **Schedule list:** both card families carry the substitute line and read as
  not-yours-to-teach. Within the design system: text and outline only, no new
  colour, no badge fill that would collide with "fill encodes time".
- **Class detail:** a Substitute control while the name is writable
  (decision 8): `draft`, `open`, `in_progress`, and completed within 7 days.
  It sits beside Cancel where Cancel is shown, and on its own otherwise.
  Before completion it opens a sheet with the name field and the preview of
  decision 12 (the full-class figure fills the empty seats with
  `DEFAULT_INCOME_TIER`, as `estimateAttendanceSpread` does, and both figures
  are computed on the server). Once set, the page shows the line with Change
  and Remove. After the window, the line stays and the controls go.
- **Confirmation before students are told** (owner, 2026-12-18): a write
  that will notify anyone (decision 10) is confirmed first, in the two-step
  pattern `CancelClassButton` uses. The confirming button says how many
  students will be told, for example "Save and tell 8 students", and the
  same applies to Change and Remove. A write that tells nobody (a draft, a
  class already started or completed, a class with nobody booked or waiting)
  saves without the second step. The count shown comes from the server with
  the page; the service decides who is actually told at the write.
- **Before completion, earnings:** the open-class estimate
  (`pricing-preview.tsx`, "Estimated earnings") shows the split the same way
  the completed breakdown does.
- **Completion notice:** the teacher's "Class completed" inbox row and email
  (`completeClass`, and `donationCompletionNotice` for a donation class) state
  the teacher's own earnings from the split, with no name.
- **Class detail, completed:** the payment breakdown gains two lines.

  ```
  Billed to students          € 121.00
  VAT                         €  21.00
  Room                        €  25.00
  For Anna                    €  75.00      [ Mark as paid ]
  Your earnings               €   0.00
  ```

  A donation class shows the `For Anna` line once `donationTotal` is recorded,
  in `DonationsReceivedCard`, which is what a completed donation class
  renders in place of the payment breakdown.
- **Studio class detail:** Substitute beside Cancel, name only. No money.
- **Reporting (`/settings/reporting`):** per decisions 14 and 15. The studio
  query excludes substituted rows where it excludes cancelled ones.

### Documentation

`CLAUDE.md` (Class Lifecycle, Payment Model; two sentences become incomplete
and must name the new field: "Terminal freezes the whole class … except
`donationTotal`" and "only `studentCount` and `cancelledAt` stay writable"),
`docs/data-model.md`, and
`docs/lock-order.md` if the new write adds a lock site. The public API's
field list wherever v1 is documented.

## Testing

Test-first, as everywhere. The cases that carry the design:

- The share function: positive earnings, zero, negative, unrecorded donation.
- A not_charged payment after completion leaves the share unchanged.
- A class completed below its minimum: the share is the billed earnings, not
  `minRate`.
- Re-recording a donation total that changes the share clears the paid tick;
  one that leaves it equal does not.
- The student payment breakdown is identical with and without a substitute.
- Set, change and clear each notify registered and waiting students once;
  a draft class notifies nobody.
- Refusals by code: cancelled, completed more than 7 days ago. Unchanged
  answers 200. A completed class inside the week accepts a name, tells
  nobody, and clears the paid tick.
- Set before the start notifies; set after the start notifies nobody.
- Cancel and auto-cancel clear the name; the `CHECK` refuses the pair.
- `listPublicSchedule` carries the name in both modes and both families; a
  substituted class is still returned by `bookable`.
- Reporting: own substituted class adds `min(0, e)` and its room cost, and
  is left out of the class and student counts; studio substituted class is
  excluded; a report whose only completed class is substituted is not empty.
- A past studio row accepts a name and still refuses a gated field beside it.
- Teacher erasure leaves no name on a completed class, an in-progress class,
  or a past or today's studio entry.
- No stored notification of the new type contains the name; its email shows
  the name current at send time.
- The completion notice and the open-class estimate state the teacher's own
  share on a substituted class.
- e2e: substitute an open class with a booking, see it on `/[slug]`, complete
  it, mark the substitute paid.

## Left to the builder

- Route shapes and names, and the error code's name.
- The notification's exact copy, its push group and its retention, following
  how `video_link_updated` and `class_cancelled` are registered.
- Whether class reminders (to students and to the teacher) mention or skip a
  substituted class; pick what the reminder code makes natural and say so in
  the PR.
- How the feed words the summary.
- Card and sheet layout within `docs/design-brief.md`.
- Where the GDPR export and erasure already walk `CalendarEntry`, and that the
  new column rides along.

## Owner sign-off

Decisions 7–17 were approved on 2026-12-18. Of the four flagged for a second
look, 8 gained the 7-day window, 10 was narrowed to before the class starts,
15 now leaves covered classes out of the counts, and 11 and 16 stand as
written.
