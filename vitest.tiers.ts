/**
 * Which test files cannot run in the parallel `unit` tier, and why.
 *
 * Beside `vitest.config.ts` rather than inside it because two things need
 * these lists: the config, which splices `SERIAL_TESTS` into the two projects,
 * and `src/lib/serial-tier-membership.test.ts`, which holds
 * `LOCK_CONTENTION_TESTS` against the markers in the files it names. A config
 * file cannot supply the second — adding a named export beside its default one
 * makes Rollup warn on every vitest invocation.
 */

// Files testing a service whose sweep writes rows it was never handed, with
// no scope parameter to pass. One list, spliced into `unit-sweeps`'s
// `include` and `unit`'s `exclude`, so the two cannot drift apart.
export const SWEEP_TESTS = [
  'src/lib/auth/magic-link.test.ts',
  'src/services/class-reminders.test.ts',
  'src/services/class-transitions.test.ts',
  'src/services/waitlist-reconciliation.test.ts',
  'src/services/waitlist-retention.test.ts',
  'src/services/notification-retention.test.ts',
  'src/services/push-subscription-retention.test.ts',
  'src/services/auth-cleanup.test.ts',
  'src/services/email-fallback.test.ts',
  'src/services/email-fallback.consent.test.ts',
  'src/services/notifications.test.ts',
  'src/services/payment-reminders.test.ts',
  'src/services/studio-class-generator.test.ts',
  'src/services/sweep-page-ceiling.test.ts',
  'src/services/push-dispatch.test.ts',
] as const;

// Files that cannot run in `unit`'s parallel tier because of LOCK TIMING —
// either they create it or they measure it. Two kinds, one list, because both
// need the same thing:
//
//   - files that hold a real row lock for seconds at a time
//     (`room-archive-lock-order.test.ts`), and
//   - files whose assertion is destroyed by that noise
//     (`db-locks-lock-order.test.ts`; its `@serial-tier` header names the
//     assertion).
//
// The trigger is the tier's contention budget rather than any one call site:
// removing issue 272's new `setLockTimeout` and skipping the new cases still
// left the tier failing intermittently, while the branch before them did not.
// Issue 272's mirror foreign keys take row locks no application code asks for,
// which is that budget getting tighter.
//
// NOT a complete census of files that take locks, and it never was one.
// Taking one is not the trigger; being unable to share a tier is. A file whose
// locks are all on rows and keys it minted itself, whose parked transactions
// wait for a release rather than for a clock, and none of whose assertions is
// a bound or an elapsed time can hold real locks in `unit` — tier noise cannot
// make any assertion in it wrong. It can still make such a file SLOWER, and
// slowness runs into TWO clocks, not one. Vitest's per-test timeout (the 5s
// default where a file sets none) is the harmless one: it ends the run as a
// timeout, visibly. The dangerous one is the Prisma `{ timeout: N }` budget
// the parked transaction itself runs under — when that expires Prisma aborts
// the HOLDER, which frees the row, lets the queued verb commit, and returns
// the answer that reads as a missing guard. What rules both out is margin,
// measured per file in the verdict that kept it here.
//
// MEMBERSHIP IS HELD BY THE MARKER, NOT BY A COMMAND. Every file below carries
// `@serial-tier lock-contention` in its own header, with the reason that file
// cannot share a parallel tier, and `src/lib/serial-tier-membership.test.ts`
// fails if the markers and this array disagree in either direction, or if a
// listed path stops existing. That pair is the whole membership rule: no
// command decides it, and a file whose machinery no command can see joins the
// same way every other one does — #468 added `update-class-lock-order.test.ts`
// and `template-room-race.test.ts`, neither of which writes lock machinery in
// its own source text, so no lock-shaped search reaches either.
//
// #459 and #468 carry the written verdicts, each with its measurement — moved
// here, or measured and kept in the parallel tier. A roster here would be a
// second copy of them.
//
// For FINDING a file that belongs here, the command below reaches the
// SQLSTATE-shaped ones, asserted in either direction:
//
//   grep -rlE '(not\.)?toMatch\(/[^/]*(40P01|55P03|deadlock|lock timeout)' src --include='*.test.ts'
//
// Every hit needs a verdict; not every hit belongs. And it is a floor rather
// than a census — the same assertion is also written `toBe('returned')`,
// `toEqual({ ok: true, … })` and `expect(elapsedMs).toBeGreaterThan(5_000)`,
// which no regex reaches. #459 records both census attempts that failed and
// why the property is not recoverable from source text.
export const LOCK_CONTENTION_TESTS = [
  // Each file's own reason lives in its own header, beside the code that makes
  // it true, and the membership test keeps the two from parting company. Only
  // what is NOT visible from a single file is recorded here.
  'src/services/room-archive-lock-order.test.ts',
  'src/services/room-switch-lock-order.test.ts',
  'src/services/class-lifecycle-tier-guard.test.ts',
  'src/lib/db-locks-lock-order.test.ts',
  'src/services/invitations-lock-order.test.ts',
  // Split out of `gdpr.test.ts` rather than moving that file, which runs in
  // ~26s: moving all of it cost the serial tier +92% (37.8s -> 72.6s). The
  // same move `class-lifecycle-tier-guard.test.ts` made, for the same reason,
  // and the one made for the `*-lock-order.test.ts` siblings below — each
  // states its own reason in its own header. No test count here — the
  // argument is about time, and a count moves whenever someone adds a case.
  'src/services/gdpr-lock-order.test.ts',
  'src/services/roster-link.test.ts',
  // The first kind again: its room-deleted-mid-create race holds a
  // transaction open — via an external release signal, for ~1s — via an
  // uncommitted `DELETE FROM "TeacherRoom"`, while `POST /api/classes`'s own
  // transaction contends for the same row's `FOR KEY SHARE`, the same shape
  // as `roster-link.test.ts` (issue 339).
  'src/app/api/classes/route.test.ts',
  // The first kind again: each of its two cases holds a real row lock for
  // the length of a staged race (~1s), the same shape as
  // `room-archive-lock-order.test.ts` (issue 339).
  'src/services/class-room-race.test.ts',
  // #459: split out of `waitlist.test.ts` for the same reason.
  'src/services/waitlist-lock-order.test.ts',
  // #459: split out of `class-template-lifecycle.test.ts` for the same reason.
  'src/services/class-template-lifecycle-lock-order.test.ts',
  // #468: no extraction — the file was already the sibling, so it needed only
  // the marker and this entry.
  'src/services/transition-class-lock-order.test.ts',
  // #468: split out of `class-lifecycle.test.ts`, which already had a serial
  // sibling for a different mechanism — each file's header carries its own.
  'src/services/class-lifecycle-lock-order.test.ts',
  // #468: split out of `studio-class-template-lifecycle.test.ts` for the same
  // reason — the sibling's own header carries it, case by case.
  'src/services/studio-class-template-lifecycle-lock-order.test.ts',
  // #468: split out of `class-generator.test.ts`, which keeps every case that
  // stages nothing — the sibling's header gives the reason, shape by shape.
  'src/services/class-generator-lock-order.test.ts',
  // #468, and found by reading rather than by any command: neither writes lock
  // machinery in its own source text — one locks inside `completeClass`, the
  // other through a foreign-key cascade — so every text search for it walks
  // past them. No extraction — each is one test and the whole file is the
  // staged race.
  'src/services/update-class-lock-order.test.ts',
  'src/services/template-room-race.test.ts',
  // #183: drops and restores an index inside a transaction — the
  // `class-lifecycle-tier-guard.test.ts` shape; its header carries the reason.
  'src/services/waitlist-position-migration.test.ts',
  // #625: the `gdpr-lock-order.test.ts` shape, for the booking route; its
  // header carries the reason.
  'src/app/api/registrations/route-lock-order.test.ts',
  // #626: the same shape, for the privacy route.
  'src/app/api/students/[id]/privacy/route-lock-order.test.ts',
  // #197: the same shape, for the class completion route.
  'src/app/api/classes/[id]/complete/route-lock-order.test.ts',
  // #197: the same shape, for the studio class removal route.
  'src/app/api/studio-classes/[id]/route-lock-order.test.ts',
  // #197: the `classes/route.test.ts` shape, for the room and teacher-room
  // doors; each file's header carries its reason.
  'src/app/api/rooms/[id]/route-race.test.ts',
  'src/app/api/teacher-rooms/[id]/route-race.test.ts',
  // #197: the same shape, for the lost-race answers of the routes these files
  // sit beside. Each header carries its reason.
  'src/app/api/account/teacher-profile/route-lock-order.test.ts',
  'src/app/api/teachers/[id]/route-lock-order.test.ts',
  'src/app/api/students/route-lock-order.test.ts',
  'src/app/api/invitations/[id]/route-lock-order.test.ts',
  // #265: the `invitations-lock-order.test.ts` shape, for archiving; its
  // header carries the reason.
  'src/services/student-archive-lock-order.test.ts',
  // #46: the `privacy/route-lock-order.test.ts` shape, for the photo upload's
  // `Teacher` gate; its header carries the reason.
  'src/services/teacher-photo-lock-order.test.ts',
  // #721: the same shape, for the class reminder's student claim.
  'src/services/class-reminders-lock-order.test.ts',
  // #758: the `teachers/[id]/route-lock-order.test.ts` shape, for the
  // currency switch and the creators it serialises with.
  'src/services/currency-switch-lock-order.test.ts',
  // #758: the same shape, for the bank-account save's `Teacher` gate.
  'src/app/api/teachers/[id]/bank-accounts/[currency]/route-lock-order.test.ts',
  // #786: the pause waits out a held passkey row under the shared lock
  // bound; its header carries the reason.
  'src/services/payout-pause-lock-order.test.ts',
  // #786: the bank-account route's shape, for the resume's `Teacher` gate.
  'src/services/payout-resume-lock-order.test.ts',
  // #786: the same shape, for the passkey removal's `Teacher` gate.
  'src/services/passkey-credentials-lock-order.test.ts',
  // The pause's shape, for the passkey-added link's redemption: a held session
  // row times its sign-out delete out under the shared lock bound; its header
  // carries the reason.
  'src/services/passkey-revoke-lock-order.test.ts',
  // #811: the passkey removal's shape, for the `Account` row every
  // multi-session sign-out writer takes first; its header carries the reason.
  'src/services/account-sign-out-lock-order.test.ts',
  // #885: the `teacher-profile/route-lock-order.test.ts` shape, for named
  // unique collisions at `isUniqueConflictOn` call sites.
  'src/lib/pg-error-sites.test.ts',
  // #885: holds row locks and pool connections to produce each transient
  // kind; its header carries the reason.
  'src/lib/db-transient-shapes.test.ts',
  // #912: the class-lifecycle-lock-order.test.ts shape, for the correction's invitation claim.
  'src/services/donation-correction-lock-order.test.ts',
  'src/services/substitute-lock-order.test.ts',
] as const;

// The two lists above have different reasons and are kept apart so neither
// comment has to describe the other's membership. This is what `vitest.config.ts`
// splices into both projects, so a file added to either list moves tiers in one
// edit.
export const SERIAL_TESTS = [...SWEEP_TESTS, ...LOCK_CONTENTION_TESTS];
