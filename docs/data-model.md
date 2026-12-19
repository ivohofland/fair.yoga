# Data Model — Ethical Yoga App

The source of truth for the application's data layer, across several domains.

---

## People

### Account (auth identity)

| Field | Type | Notes |
|---|---|---|
| **id** (PK) | uuid | |
| email | string, unique | The authenticated identity — sessions and passkeys key off this, not off Teacher/Student. Lowercased on write by `emailField` and pinned by `Account_email_lowercase_check` (#170) — Postgres compares this column case-sensitively, so without it a case variant is a second identity. |
| **Timestamps** | | |
| created_at | datetime | |

One Account per human. Teacher and Student are profiles optionally linked to it, each holding at most one LIVE profile of its kind per account — enforced by the partial unique indexes `Teacher_account_live_unique` and `Student_account_live_unique` (`ON ("accountId") WHERE "deletedAt" IS NULL`) rather than a plain `@unique` — a dual-role person (a teacher who also attends classes) has one Account with both profiles attached. See Design Notes below for the claim path that links an Account to an unclaimed Student.

### AdminGrant (an account's authority over the admin surface, #60)

| Field | Type | Notes |
|---|---|---|
| **id** (PK) | uuid | |
| account_id | uuid, FK → Account | The authority is keyed on the account, never on an address: an address is something erasure rewrites (#522). Indexed. |
| granted_at | datetime | |
| granted_by | string | Free text: the operator who ran the grant command. The first grant has no granting admin, and grants come from a shell, so the server's shell history is the real audit. |
| revoked_at | datetime, nullable | Null while the grant is active. |
| revoked_by | string, nullable | Set together with `revoked_at`. |

**Active** means `revokedAt IS NULL`. `AdminGrant_account_active_unique` (a partial unique index on `("accountId") WHERE "revokedAt" IS NULL`) allows at most one active grant per account; `AdminGrant_revoke_pair_check` keeps `revokedAt` and `revokedBy` null together or set together. Prisma expresses neither, so both live in the migration; re-derive them with `grep -n "AdminGrant_" prisma/migrations/*/migration.sql`. A test inserts a second active row directly, bypassing the service, so the index is what that test exercises.

**Rows are never deleted.** Revoking stamps the row; granting again inserts a new one, so the table is the history of who held admin and when. The foreign key is `ON DELETE RESTRICT` for the same reason: no cascade can remove a grant's history as a side effect. Nothing deletes an `Account` today (erasure acts on the profiles).

**Erasure does not revoke.** Erasing an admin's only profile leaves the grant active but unusable, because no session validates for an account without a live profile. `listAdmins` (`src/services/admin-grants.ts`) reports such a grant as *dormant*; dormancy is derived on read and never stored. Revocation is always its own act.

**An admin must hold a live teacher or student profile.** `SessionUser` (`src/lib/types.ts`) has no profile-less arm, and passkey registration needs a profile for the credential's display name. An admin registers their passkey where every user does, and a volunteer who is not a teacher signs up as a student. `grantAdmin` also refuses an account with no passkey, which could never pass the gate.

Grants are made only by the operator CLI (`scripts/admin-grant.ts`); no route creates, revokes or lists them. How the gate reads a grant: `docs/technical-architecture.md` (Admin surface).

### PushSubscription (one browser's push endpoint, #724)

| Field | Type | Notes |
|---|---|---|
| **id** (PK) | uuid | |
| account_id | string | Not a foreign key, deliberately: see below. |
| endpoint | string, unique | The push service's own subscription URL; identifies the device/browser pairing. |
| p256dh | string | The subscription's public key, base64url. |
| auth | string | The subscription's auth secret, base64url. |
| created_at | datetime | |
| last_used_at | datetime, nullable | Set on a successful send; never on a failed or skipped one. |

No `account_id` foreign key and no `onDelete: Cascade`: `Account` rows are
never deleted (erasure anonymises `Teacher`/`Student`, it never removes the
`Account`), so a cascade here would never fire. Instead this row is deleted
explicitly, by each of these:

- a 404/410 response from the push service (the endpoint is gone);
- stored keys the sender cannot encrypt against — the `invalid` outcome
  (`dispatchPushes`, `push-dispatch.ts`);
- eviction, when the account saves another endpoint while already holding
  `MAX_PUSH_SUBSCRIPTIONS_PER_ACCOUNT`: its least recently active row goes
  (`savePushSubscription`, `push-subscriptions.ts`);
- "Turn off for this phone" in the notification settings (`disablePush`,
  `DELETE /api/push/subscriptions`);
- the settings section finding this browser's subscription was made with a
  VAPID key the server no longer signs with, which runs the same
  `disablePush`;
- sign-out, which runs the same `disablePush` before ending the session;
- "Sign out everywhere" (`DELETE /api/auth/session/all`,
  `signOutEverywhere`, `account-sign-out.ts`), which deletes every row of the
  account in the same transaction as its sessions, and whose button runs
  `disablePush` on the device that performs it;
- the retention sweep (`reapStalePushSubscriptions`,
  `push-subscription-retention.ts`, run by the daily `daily-cleanup` job): a
  row whose `coalesce(last_used_at, created_at)` is older than
  `PUSH_SUBSCRIPTION_RETENTION_DAYS` goes (#744);
- GDPR erasure.

**The retention window** is `PUSH_SUBSCRIPTION_RETENTION_DAYS`
(`push-subscription-retention.ts`). A device whose owner uninstalled the app
and is never sent a push again — every group off, or nothing ever sent — would
otherwise keep a device-identifying URL for no purpose (GDPR Art. 5(1)(e)).
The window is long enough that someone who still has the device but has every
group off is not silently unsubscribed within a season. A row reaped while its
browser still holds the subscription is re-recorded by the device control the
next time that person opens the notification settings, which re-syncs a
subscription it finds on load (`PushDeviceControl`), or on their next sign-in
(`recordPushDeviceForSignIn`). That re-sync writes
nothing while the row exists unchanged (`savePushSubscription` answers
`'unchanged'`), so a visit does not postpone the reaper: only a successful
send moves `last_used_at`. Nor does a save that moves the endpoint to another
account or replaces its keys: it keeps both timestamps, so a long-idle row
re-recorded that way can be reaped by the next daily run and recorded again on
the visit after. Between a reap and that next visit the device
receives no push; email and the inbox are unaffected. A row exactly on the
cutoff is kept.

An erasure
(`deleteStudentAccount`/`deleteTeacherAccount`, `gdpr.ts`) deletes every
`PushSubscription` on the account only when the profile being erased leaves no
other live profile on it — a surviving profile still has notifications to
receive, so the device is kept. Either erasure also sets that profile's own
`push_*` columns (Teacher/Student, below) to `false`, and the matching export
(`exportStudentData`/`exportTeacherData`) carries their current values —
never a `PushSubscription` field, which identifies a device rather than
describing the subject. No user agent or device label is stored — privacy
first; one row per device is identity enough for dispatch and cleanup.

### HandoffAttemptBudget (handoff-code comparisons per address, #767)

| Field | Type | Notes |
|---|---|---|
| **email** (PK) | string | The address the codes were stamped for, as on `MagicLinkToken.email`. Pinned lowercase by `HandoffAttemptBudget_email_lowercase_check`. |
| window_starts_at | datetime | When the current window began. |
| attempts | int | Comparisons granted in the current window. |

A sign-in code typed on another device (`claimWithCode`, `src/lib/auth/handoff.ts`)
is compared against the stamped tokens for an address only after this row has
granted the comparisons. The unit is **one code compared**, not one claim: a
claim compares the submitted code against each live stamped token for the
address, and is granted one unit per token, newest first. The cap is
`HANDOFF_EMAIL_MAX_ATTEMPTS` per `HANDOFF_EMAIL_WINDOW_MS`, a fixed window that
restarts at the first reservation after it ends. It exists because the
per-token limit (`HANDOFF_MAX_ATTEMPTS`) could be multiplied by minting more
tokens and by concurrent guesses; one row per address, reserved under a row
lock before any code is read, bounds every token and every nonce for that
address together. The design and its availability trade-off are in
`docs/superpowers/specs/2026-10-07-sign-in-oracles-design.md` §2.2. Opening a
link on the browser that asked for it never touches this row.

- **Retention:** the daily `cleanupExpiredAuth` sweep (`src/services/auth-cleanup.ts`)
  deletes rows whose window has ended, so a row lives at most 48 hours after its
  window started: the 24-hour window plus up to one sweep interval.
- **Erasure:** `deleteStudentAccount` and `deleteTeacherAccount` (`src/services/gdpr.ts`)
  delete the row for the erased address, beside its `MagicLinkToken` rows.
- **Export:** not part of either GDPR export, on the same basis as
  `MagicLinkToken`: it is short-lived security state about sign-in attempts,
  not data the person provided. The address is stored plain, as on
  `MagicLinkToken`, and erasure deletes the row rather than relying on a hash.
- **Locks:** no `docs/lock-order.md` node; the spec section above says why.
  A reservation waits on the row under the standard lock timeout
  (`setLockTimeout`).

### Teacher (core)

| Field | Type | Notes |
|---|---|---|
| **id** (PK) | uuid | |
| first_name | string | |
| last_name | string | |
| email | string, unique | Denormalized copy of the account email. Lowercase by `Teacher_email_lowercase_check` (#170). |
| bio | string(250) | |
| page_slug | string, unique | Public booking page URL |
| custom_domain | string, nullable | |
| schedule_share_key | string, unique, nullable | The secret in the public schedule links (website embed and calendar feed, #916). Null means sharing is off, so one nullable column is both the switch and the secret; erasure clears it |
| schedule_share_weeks | int, default 4 | How many weeks ahead the shared schedule shows, 1 to 4 by `Teacher_schedule_share_weeks_range` — the generator only lays down four weeks, so more would show nothing |
| schedule_share_studio | boolean, default false | Whether studio classes appear in the shared schedule; off unless the teacher opts in, because a studio class is the teacher's income record |
| **Defaults** | | |
| currency | enum `Currency`, default EUR | The teacher's live currency: what every priced row without a `currency` column of its own, and any new class, is priced in. A row with its own snapshot ("Currency lives where it can be frozen", below) keeps it once frozen, so changing this relabels only what is still editable. `PUT /api/teachers/[id]` runs `switchTeacherCurrency` (`src/services/currency-switch.ts`) through `updateTeacherProfile` (`src/services/teacher-profile.ts`); the lock order is in `docs/lock-order.md` |
| defaultVatPercent | decimal(6,3), default 0 | The VAT percentage the teacher usually charges (9 means 9%), 0 to 100 with at most 3 decimals: `vatPercentViolation` (`src/lib/vat.ts`) on the wire, `Teacher_default_vat_percent_range_check` in the database. Saved by `PUT /api/teachers/[id]`. Pre-fills each new class and class template's `vat_percent`. |
| default_timezone | string | IANA identifier, e.g. 'Europe/Amsterdam'; V8's old spellings are stored renamed — see Design Notes |
| **Notifications** | | |
| class_reminder | enum: evening_before, morning_of, one_hour_before, off, default morning_of | When the teacher is reminded of each regular class they teach (studio classes get none) |
| class_reminder_channel | enum: inbox, email, inbox_and_email, default inbox_and_email | How that reminder arrives |
| booking_notifications | enum: inbox_and_email, inbox_only, off, default inbox_and_email | New-booking notification: inbox and fallback email, inbox only, or none |
| email_on_class_completed | boolean, default true | Fallback email for the class-completed summary |
| email_on_invitation | boolean, default true | Fallback email for an invitation from another teacher |
| push_auto_cancelled | boolean, default true | Push for an auto-cancelled class |
| push_bookings | boolean, default false | Push for a new booking |
| push_class_completed | boolean, default false | Push for the class-completed summary |
| push_class_reminders | boolean, default false | Push for the teacher's own class reminder |
| push_invitations | boolean, default false | Push for an invitation from another teacher |
| **Payment settings** | | |
| *bank accounts* | → TeacherBankAccount, one per currency | Not tied to the payment level: the teacher's bank details live in `TeacherBankAccount` (below), not on this row. Students see bank methods only from the account in the payment's own currency |
| payment_link | string, nullable | An open-ended `https:` link (a Tikkie, PayPal.me or Revolut link, no fixed amount) the teacher adds, shown to students as the `payment_link` method beside the bank ones. Bounded by `PAYMENT_LINK_MAX`; a `CHECK` on the column repeats that bound and the `https://` prefix, and `parsePaymentLink` (`src/lib/payment-link.ts`) is the one parser, which also refuses a link carrying a user name or password before the host. Not tied to the payment level or to a currency. Set to null by GDPR erasure (`deleteTeacherAccount`); the teacher export includes it |
| *processor connection* | → ProcessorConnection, at most one | A connected Mollie account lives in its own table (`ProcessorConnection`, below), never on this row, so no teacher read can carry its tokens |
| **Timestamps** | | |
| created_at | datetime | |
| updated_at | datetime | |

Which `NotificationType`s each `push_*` group covers is owned by
`src/lib/push-policy.ts` — not restated here.

### TeacherPhoto (avatar, #46)

| Field | Type | Notes |
|---|---|---|
| **id** (PK) | uuid | Regenerated on every upload — nothing else references it, so a new one per upload is free. It IS the photo's URL (`GET /api/teacher-photos/[id]`): a replaced or erased photo's old URL then answers 404 rather than serving a stale image. |
| *teacher_id* (FK), unique | → Teacher, `onDelete: Cascade` | 1:1 — at most one photo per teacher. Cascade because tests hard-delete `Teacher` rows; production erasure never deletes the row, it anonymises and deletes this row itself (`deleteTeacherAccount`). |
| bytes | bytea | Always 400×400 WebP — downscaled and re-encoded on upload by `src/services/teacher-photo.ts`; there is no `content_type` column because the format never varies. |
| created_at | datetime | |

Deleted by GDPR erasure (`deleteTeacherAccount`'s closing transaction), after the `Teacher` row's own `updateMany` — see `docs/lock-order.md`, "The `Teacher` row is the photo upload's gate (#46)" for the race this ordering closes.

### Payout-change alert (#786)

`Teacher` carries nullable instants for the payments pause: `paymentsPausedAt` (set by a pause, cleared by a resume; a second pause keeps the earlier instant), `paymentsResumedAt` (set by a resume), `pausePasskeyCutoff` (cleared by a resume; a re-pause while paused keeps it) and `pauseWindowStart` (the pause's window start, kept because the resume screen may be read after the floor has moved; cleared by a resume, kept by a re-pause). `Session.passkeyCredentialId` names the passkey a session signed in with: only passkey sign-in writes it, so every other session (a magic-link one among them) holds null. It is `onDelete: SetNull` against `PasskeyCredential`, and a resume reads it (`docs/technical-architecture.md`, "Resuming paused payments"). A resume clears `paymentsPausedAt`, `pauseWindowStart` and `pausePasskeyCutoff`, sets `paymentsResumedAt`, deletes the teacher's `PayoutPauseToken` rows and stamps `Payment.reminderSentAt` on each outstanding payment whose student it reminds; that is the column the overdue-reminder sweep dedupes on (`src/services/payment-reminders.ts`), so it does not repeat the reminder within its interval.

`PayoutChangeEvent` (its kinds: `enum PayoutChangeKind` in `prisma/schema.prisma`) records one change to where a teacher's students pay: `teacher_id` (FK, `onDelete: Cascade`), `kind`, `account_currency` (nullable; names which bank account, not a frozen price, so it is not a `currency` column in the sense above), `before` and `after` (nullable masked strings, never the stored value), `identifier_changed` (nullable; set on the two `_changed` kinds only, by the writer from the full values: for a bank account whether any identifier column differs (`IDENTIFIER_COLUMNS` in `src/services/bank-accounts.ts`), for a link whether the URL does, since two different values can mask alike) and `created_at`; indexed on `(teacher_id, created_at)`.

`RemovedPasskey` records a passkey its owner removed: `account_id` (no FK, like `PasskeyCredential`'s), `credential_created_at` (the removed credential's `createdAt`) and `removed_at`; indexed on `account_id`. Written by `removePasskeyLocked` (`src/services/passkey-credentials.ts`) in the removal's own transaction, which has two callers: `deletePasskey` (`DELETE /api/auth/passkey/[id]`) and `revokePasskeyByLink` (the passkey-added email's link). The pause's own removals and erasure write none. A pause reads it so that removing the passkeys before pausing does not lift the passkey requirement (`docs/technical-architecture.md`, "Resuming paused payments"). Erasure deletes the account's rows wherever it deletes its passkeys; the export does not list passkeys, so it does not list these.

`PayoutPauseToken` holds the hash of the secret in the alert email's "This wasn't me" link: `token_hash` (unique), `teacher_id` (FK, `onDelete: Cascade`), `event_id` (FK to `PayoutChangeEvent`, `onDelete: Cascade`), `expires_at`, `created_at`. Both tables cascade because tests hard-delete `Teacher` rows; production erasure never deletes the teacher row, so `deleteTeacherAccount` deletes the tokens and then the events itself. The teacher export lists the events (kind, account currency, before, after, created at). The daily auth cleanup (`cleanupExpiredAuth`) deletes expired tokens.

`PasskeyRevokeToken` holds the hash of the secret in the passkey-added email's "This wasn't me" link: `token_hash` (unique), `account_id`, `credential_id`, `expires_at` (`PASSKEY_REVOKE_TOKEN_TTL_DAYS` after minting), `created_at`. It is keyed by account because the email goes to students too. Neither id is a foreign key: the credential may already be gone when the link is used, and `PasskeyCredential` has no relation to `Account`, so `account_id` has nothing to point at either; erasure deletes the account's rows itself (both halves in `src/services/gdpr.ts`), like `RemovedPasskey`'s. The daily auth cleanup (`cleanupExpiredAuth`) deletes the expired ones.

### TeacherBankAccount (Level 1 payout details, one per currency, #758)

| Field | Type | Notes |
|---|---|---|
| **id** (PK) | uuid | |
| *teacher_id* (FK) | → Teacher, `onDelete: Cascade` | Unique with `currency`: at most one account per teacher and currency. Cascade because tests hard-delete `Teacher` rows; production erasure never deletes the teacher row, it anonymises it and deletes these rows itself (`deleteTeacherAccount`). |
| currency | enum Currency | Which currency's payments this account receives. The scheme follows from it (`SCHEME_FOR_CURRENCY`, `src/lib/bank-details.ts`). |
| holder_name | string | Never blank, whatever the scheme: the service refuses any all-whitespace name, tabs and newlines included, and `TeacherBankAccount_scheme_check` refuses a spaces-only one (`btrim`, which strips spaces only). The payer's bank checks it against the account (Verification of Payee), so it is also the beneficiary a student is shown. |
| iban | string, nullable | SEPA and the IBAN-scheme currencies. Stored without spaces, uppercase. |
| bic | string, nullable | Required for a SEPA account whose IBAN country is outside the EEA, optional elsewhere. A service rule (`EEA_COUNTRIES`), not a CHECK: the list is policy and a constraint naming it would need a migration per change. |
| sort_code | string, nullable | UK scheme (GBP) only. |
| account_number | string, nullable | UK, US and `local` schemes: the account number, or the CLABE for MXN. |
| routing_number | string, nullable | US scheme (USD) only. |
| bank_code | string, nullable | The `local` scheme's bank, branch or routing code (a BSB, IFSC, institution & transit, …), required for the currencies whose `CURRENCY_INFO` entry names a `bankCodeLabel` and null everywhere else. Stored with spaces and dashes stripped, uppercased; no checksum. |
| created_at, updated_at | datetime | |

`TeacherBankAccount_scheme_check` pins which columns each currency's scheme requires and which it leaves null; the latest migration that replaces it states the exact column set per currency, and a currency it does not name is refused. Its blank checks use `btrim`, which strips spaces only, so a tab-only value passes the CHECK; the service and the row parser both treat any all-whitespace value as absent. `bankDetailsFromRow` (`src/lib/bank-details.ts`) is the one parser from a row to the typed scheme union, and `parseBankDetails` validates input for the path's currency (IBAN checksum and per-country length, BIC shape, sort code, ABA routing checksum; for the `local` scheme only character set, at least one digit, and length once spaces and dashes are stripped). The row parser checks only what the CHECK holds — required columns present and non-blank, the rest null — and runs no checksum, length table or BIC policy, since those rules change while stored rows do not; a row it cannot parse is one the CHECK should have made impossible, and `paymentMethodsFor` logs it with the teacher and row ids and offers no method.

Students are shown bank methods from the account in the **payment's class currency** (`paymentMethodsFor`, `src/lib/payment-methods.ts`): a bank transfer for every scheme, plus an EPC QR for a SEPA account in euros, because an EPC QR can only carry euros (`EPC_QR_CURRENCY`). No account in that currency means no bank method; with no payment link either, there are no methods and the pay page tells the student to pay the teacher directly, "cash or transfer, whatever you two agreed", and that the teacher will mark it received. Saving or removing an account is `PUT`/`DELETE /api/teachers/[id]/bank-accounts/[currency]` (`src/services/bank-accounts.ts`), gated by `lockTeacherForShare` (`docs/lock-order.md`, "The `Teacher` row is the first lock (#758)"). Onboarding's payment step ("Add how students pay you") is done when an account exists in the teacher's current currency or a payment link is set (`hasPayoutDetails`). GDPR erasure deletes the rows; the teacher export lists them.

The teacher's payment link (`Teacher.paymentLink`) is offered beside the bank methods, after them, as a `payment_link` method (`PaymentMethod`, `src/lib/payment-methods.ts`) on every payment of that teacher whatever its currency, and a teacher with a link and no bank account still offers it. A stored link that does not parse is not offered. Saving or removing it is `PUT`/`DELETE /api/teachers/[id]/payment-link` (`src/services/payment-link.ts`): `PUT` takes `{ paymentLink }` and answers 200 with the stored link, 200 unchanged when it already is, or 400 `paymentLink: <message>` (`PAYMENT_LINK_MESSAGES`); `DELETE` answers `{ paymentLink: null }`, 200 unchanged when none is stored. Both are scoped to the live teacher row, so a write that waited behind an erasure writes nothing and answers 404 (`docs/lock-order.md`, "The `Teacher` row is the first lock (#758)"). Like the bank-account `PUT`, neither requires recent authentication; #786 tracks that.

### Student (core)

| Field | Type | Notes |
|---|---|---|
| **id** (PK) | uuid | |
| first_name | string | Required |
| last_name | string | Required |
| email | string, unique | Required. Contact email; copies the account email once claimed. Lowercase by `Student_email_lowercase_check` (#170). |
| income_tier | int (1-5) | Global tier, can change anytime |
| tier_selected_at | datetime, nullable | Marks that the student has chosen a tier themselves: set by their own first booking or waitlist join, and on every tier change they make. While null, booking asks for a tier first and class cards show the anonymous price range rather than a personal one (`src/lib/price-line.ts`). A walk-in never sets it (Invitation → Walk-ins). |
| *account_id* (FK), nullable | → Account | Null on an unclaimed row, which only a walk-in creates (Invitation → Walk-ins; the claim is in Design Notes). Bound to `claimed_at` by `Student_claim_link_check`. |
| claimed_at | datetime, nullable | Set together with `account_id`, never independently — see `Student_claim_link_check` below. |
| **Optional fields** | | |
| phone | string, nullable | |
| birthday | date, nullable | Year collected for the age; no response to a teacher carries it — the projection returns day and month and, separately, the age. A teacher given both can work the year out at once, and one given only the age can over time, from the day it goes up; the privacy card says so under the Age toggle |
| address | string, nullable | e.g. for teacher sending holiday cards |
| **Preferences** | | |
| class_reminder | enum: evening_before, morning_of, one_hour_before, off, default morning_of | When the student is reminded of each class they booked |
| class_reminder_channel | enum: inbox, email, inbox_and_email, default inbox_and_email | How that reminder arrives |
| email_notifications | boolean, default true | Fallback email on/off |
| push_waitlist | boolean, default true | Push for a waitlist spot |
| push_class_changes | boolean, default true | Push for cancellations, a booking the teacher removed, or being added as a walk-in |
| push_payments | boolean, default false | Push for a payment request or reminder |
| push_class_reminders | boolean, default false | Push for the student's own class reminder |
| push_announcements | boolean, default false | Push for a teacher announcement |
| push_invitations | boolean, default false | Push for an invitation from a teacher |
| dismissed_push_card | boolean, default false | Set once when the student dismisses the push card on `/bookings` (#818); only that card reads it. Neither exported nor reset on erasure: it is a UI answer, not data about the person. |
| **Timestamps** | | |
| created_at | datetime | |
| updated_at | datetime | |
| deleted_at | datetime, nullable | GDPR erasure marker (#623). Set by `deleteStudentAccount`; `account_id` and `claimed_at` are both RETAINED, not cleared. |
| **Constraints** | | |
| check | `Student_claim_link_check`: `(claimed_at IS NULL) = (account_id IS NULL)` | |
| unique (partial) | `Student_account_live_unique` on `(account_id)` `WHERE deleted_at IS NULL` | At most one LIVE student profile per account (#623) |

Which `NotificationType`s each `push_*` group covers is owned by
`src/lib/push-policy.ts` — not restated here.

Nothing in the database requires an erased row to keep its `account_id`. A future erasure that nulled it would, via `Student_claim_link_check`, be forced to null `claimed_at` too — producing a row `resolveOrClaimAccount`'s claim probe (`db.student.findFirst({ where: { email, claimedAt: null } })`) would treat as claimable. Today the tombstoned email is what keeps that unreachable: the erased row's `email` no longer matches the address anyone signs in with.

### StudentPrivacy (per-teacher privacy layer)

| Field | Type | Notes |
|---|---|---|
| **id** (PK) | uuid | |
| *student_id* (FK) | → Student | |
| *teacher_id* (FK) | → Teacher | |
| share_full_name | boolean, default false | Surname; when false a teacher sees a last initial |
| share_email | boolean, default false | |
| share_phone | boolean, default false | |
| share_birthday | boolean, default false | |
| share_age | boolean, default false | |
| share_address | boolean, default false | |
| receive_comms | boolean, default true | Opt-out from teacher announcements |
| **Timestamps** | | |
| created_at | datetime | |
| updated_at | datetime | |

Not created by an ordinary booking. Three sites write it. The student's own
`PUT /api/students/[id]/privacy`, where the student opts in to each field.
`DELETE /api/teacher-links/[teacherId]` (`unlinkTeacher`), which force-sets
every flag, including `receive_comms`, to `false` when a student severs a
teacher link. And `completeWalkIn` (`src/services/walk-ins.ts`), on a walk-in
that created the `Student` row: it seeds `share_full_name` and `share_email`
true for the walk-in's teacher and leaves every other flag at its default.
The teacher typed that name and that address at the door, so sharing them
back discloses nothing the teacher did not supply; they have no claim on the
phone, birthday or home address. A walk-in that found an existing `Student`
seeds nothing — that person's own settings, or the absence of a row, govern.
Neither the second write nor the third is an opt-in: the second is the system
silencing every share on the student's behalf because deleting the link alone
does not stop the teacher reaching them, and the third is the teacher's own
input handed back to them. Until one of those sites has run there is no row,
and every read treats absence as maximum privacy (`privacy?.shareX ??
false`). One projection reads these flags for nearly every teacher-facing
surface: `src/lib/student-visibility.ts`. The one exception is
`rosterLinkState` (`src/services/invitations.ts`), which decides what
`POST /api/students` may tell a teacher about a guessed address (#412)
outside that projection, and answers "may this teacher see this address"
the way the projection does: this teacher's `StudentPrivacy.shareEmail`,
absence reading `false`. Neither consults `claimedAt` (#419's drift was the
two answering that differently): an unclaimed student is projected through
its `StudentPrivacy` row exactly like a claimed one, and a walk-in-created
student is visible to its teacher by name and email address because of the seed
above, not because it is unclaimed.

Re-derive the writer set — one line per site, three today:

```sh
grep -rnE "studentPrivacy\.(create|createMany|upsert|update|updateMany)\(" \
  --include="*.ts" --include="*.tsx" src | grep -v '\.test\.ts'
```

The match is syntactic: a nested write inside a `Student` write would escape
it, which is what this second command, printing nothing today, checks:

```sh
grep -rnE "studentPrivacy: *\{ *(create|upsert|update|connectOrCreate)" \
  --include="*.ts" --include="*.tsx" src | grep -v '\.test\.ts'
```

No server-side predicate may filter
(`where`) or order (`orderBy`) on a privacy-gated `Student` column —
each column a `VisibilityFlags` member (that file) gates; `shareBirthday`
and `shareAge` both gate `birthday` — because a match, or a sort position,
against a column the projection redacts is an enumeration oracle regardless
of what the response body shows: a teacher can learn a withheld value from a
hit/miss, a count, or its rank among other rows even when it is never
rendered. Which flag gates which `Student` column is decided in
`projectStudentForTeacher`, not in the type; re-derive the gated columns
from its return. `_visibilityFlagsAreExhaustive` (same file) only pins that
every `StudentPrivacy` column is classified as a flag or excluded. `firstName` is exempt: `formatStudentName`
(`src/lib/format.ts`) always discloses it in full via `displayName`
regardless of privacy settings, which is also why the list route's own
`orderBy: { firstName: 'asc' }` is safe. Found and fixed in #176, which
replaced server-side student search with client-side filtering over the
already-redacted response.

One carve-out to the `where`/`orderBy` rule above: `listPendingInvitations`
(`src/services/invitations.ts`) filters on `teacherStudents: { none: {
student: { email } } }` — a match against `email`, a privacy-gated column.
It is safe because the query runs for the signed-in student against their
OWN address only; no teacher's request can reach this predicate, so there is
no party for it to disclose the match to. The general rule still holds for
every teacher-facing route.

### TeacherStudent (a teacher's roster link, #265)

| Field | Type | Notes |
|---|---|---|
| **id** (PK) | uuid | |
| *teacher_id* (FK) | → Teacher | Cascades on delete |
| *student_id* (FK) | → Student | Cascades on delete |
| is_archived | boolean, default false | The teacher's filing: "no longer an active student of mine". Never restricts the student |
| **Timestamps** | | |
| created_at | datetime | |
| **Constraints** | | |
| unique | (teacher_id, student_id) | One link per pair; `linkTeacherStudent`'s `ON CONFLICT DO NOTHING` relies on it |

**Who creates a link.** Never the teacher alone. The rule, and its one exception, are stated under Invitation (below) — "A teacher may not link themselves to a student unilaterally" and Walk-ins — and nothing in this section adds a writer. Every application insert goes through `linkTeacherStudent` (`src/services/roster-link.ts`); `activateTeacherStudentLink` beside it never inserts, so a path that must not create a link (the teacher's own roster add) calls that one instead. A `linkTeacherStudent` call whose link is deleted between its insert and its row lock throws `RosterLinkVanishedError` and its act rolls back rather than re-inserting over the unlink (`docs/lock-order.md`, "The gap before the lock").

**The invariant: an archived link has nothing live.** For the pair `(teacher, student)`, nothing is live when neither of these exists:

- a **live registration** — `status` in `CHARGED_STATUSES` (`src/lib/registration-status.ts`), on a class whose `status` is not `completed` and whose `CalendarEntry` has `cancelled_at IS NULL` and belongs to this teacher. The charged set, not `ACTIVE_REGISTRATION_STATUSES`: the question is "will completion still bill this?", and a `late_cancel` frees its seat but is still billed;
- an **open payment** — `status` in `OUTSTANDING_STATUSES` (`src/lib/payment-status.ts`), on a registration of this student, on a class of this teacher. The same predicate as `countOutstandingPaymentsForStudent` (`src/services/payments.ts`).

Waitlist entries are not live: they carry no money, and every way from a waitlist onto a roster links, and so un-archives. A debt to a different teacher is outside the pair and does not block.

**Archiving refuses rather than breaks it.** `PATCH /api/students/[id]?state=archived` (`archiveStudent`, `src/services/student-archive.ts`) answers 409 `STUDENT_HAS_UNBILLED_CLASSES` while a live registration exists — checked first, since waiving cannot resolve it — and 409 `STUDENT_HAS_OUTSTANDING_PAYMENTS` while an open payment exists. The teacher clears the second by confirming a waive: the body names the open payments they were shown (`waivePaymentIds`), and the archive marks them `not_charged` (the grace-policy waiver, Payment below) in the same transaction only when those ids are exactly the pair's open set. Any difference — a payment added by a completion, one paid since, one of another pair — refuses with the same code and writes nothing. The set equality is the waive's ownership check as well as its staleness check: no id from the body reaches a write except as a member of that set. An already archived link answers `unchanged`, whatever the body carries.

**Every act that makes something live un-archives.** Each takes the link's row lock and clears `is_archived` in the same transaction as the act:

- every `linkTeacherStudent` call — a student's own booking, joining a waitlist, a promotion or claim off one, accepting an invitation, and a walk-in;
- the teacher's roster add (`POST /api/registrations`), through `activateTeacherStudentLink`, refusing if the link is gone;
- reopening a payment (`reopenPayment`), which makes it outstanding again. A missing link there does not refuse the reopen, and no link is created: money can be owed without one.

The teacher can also un-archive directly, `PATCH ?state=unarchived`. `completeClass` needs no call: under the invariant it never bills an archived pair. Why every one of these takes the row lock, and where it sits in the lock order, is `docs/lock-order.md` ("The `TeacherStudent` row is the archive's gate").

The student still sees an archived link on their own privacy page ("Archived by {teacher} in their records") and keeps every control over it (StudentPrivacy, above).

### Invitation (teacher → student contact, #166)

| Field | Type | Notes |
|---|---|---|
| **id** (PK) | uuid | |
| *teacher_id* (FK) | → Teacher | |
| email | string | Lowercased on write — the one place a teacher types another person's address, so a case slip must not hide the invitation from them |
| first_name | string, default '' | As the teacher typed it; independent of the invitee's own Student row, if one exists |
| last_name | string, default '' | |
| status | enum: pending, accepted, declined | |
| is_archived | boolean, default false | Teacher's own filing action; never hides the row from the invitee |
| responded_at | datetime, nullable | Set when status leaves pending, cleared when an accepted row is returned to pending (see re-inviting, below) |
| last_notified_at | datetime, nullable | When a notify was last attempted — written unconditionally by both `POST /api/students` and `POST /api/invitations/[id]/resend`, decoupled from whether `TeacherBlock` withholds delivery, so a teacher can never tell "blocked" from "not yet (re)sent" by watching this column (#173) |
| last_notified_email | string, nullable | The address a notify was last attempted against — compared to `email` to tell the teacher whether an edit since then has gone unsent |
| last_notify_failed_at | datetime, nullable | Set only when the fire-and-forget dispatch (`deliverInvitation`) genuinely throws — never on a `notifyInvitee` early return (blocked, already linked) — and behind two further guards a PR review found this column needs (#392, #583). `recordDispatchFailure` (`src/lib/notify-health.ts`) suppresses the write while recent failures look systemic: only the stranger path (`sendInvitationEmail`, an HTTPS call) can throw under normal operation, the in-app path (`createNotification`, a local insert, for a student or a teacher-only account) essentially never does, so an unguarded write during an email-provider outage or a lapsed API token would read "failed" for every unregistered invitee and "sent" for every registered one — a proxy for "does this address have a fair.yoga account," reopening #166. The write is also scoped to the row still holding the `lastNotifiedAt` value the dispatching request wrote, so a superseded attempt's late failure cannot overwrite a newer attempt's state. Cleared to null on every fresh dispatch attempt's own unconditional pre-write and on `PUT /api/invitations/[id]`'s `readdressed` branch — re-derive the current writer set with `grep -rn lastNotifyFailedAt src/`. No paired `last_notify_failed_email` column — clearing on every fresh attempt keeps this always describing the most recent attempt against the row's current address without one |
| teacher_inbox_notified_at | datetime, nullable | Set by `notifyInvitee`'s teacher branch on delivery, capping that branch at one notification per invitation (#622); cleared by `deliverInvitation`'s failure-path `.catch`, by a genuine readdress in `PUT /api/invitations/[id]`, and by `revivePendingInvitation` — full writer census and re-derivation command in "Who an invitation reaches," below. The claim that sets it and the `Notification` insert it stands for commit in one transaction, so this column can never read "told" over a notification that does not exist. Never read outside those writers: no teacher- or student-facing route selects it, because which of `notifyInvitee`'s branches an address takes is exactly the fact #172's routing exists to keep off every surface — `TeacherFacingInvitationSelect` (`src/lib/contacts.ts`) makes that a build failure rather than a review note for every select that renders a contact — re-derivation command in that type's own docblock. The `.catch`'s clear is scoped to the marker value that same dispatch's own claim wrote, not to `lastNotifiedAt` — see "Who an invitation reaches" for what that distinction buys. Like `delivered`, this column is left alone by `deleteStudentAccount` (`gdpr.ts`), the other writer of `Invitation.email`. Benign, but **not** because of the `.invalid` TLD: `gdpr.ts` writes `deleted-<accountId>@deleted.invalid` onto `Account.email` too, so an address under that TLD can perfectly well hold an account. What makes it benign is that the local part this function writes onto `Invitation.email` is a fresh `crypto.randomUUID()` rather than anything derived from an id, so it matches no `Account.email` and the teacher branch is unreachable for that row. Worth naming so the next writer of `Invitation.email` checks this column too — and worth naming precisely, since an erased *teacher's* account still holds that `Teacher` row in `account.teachers` (the erasure is a soft delete); it is `notifyInvitee`'s `deletedAt: null` filter, not the row's absence, that keeps the teacher branch from reading it as live |
| delivered | boolean, default true | Whether this teacher's current address for this invitee was safe to disclose to them the last time one of its writers touched this column — not every write to this row does. Three producers of `delivered: false`: `inviteContact`'s create and revive paths compute `blocked === null && !link.linked` fresh each time (never fixed at the row's first write), which is false for either of two separate reasons — a `TeacherBlock` on the address (an ordinary re-invite of someone who has blocked this teacher, nothing decoy-shaped about it) or an already-linked-but-unshared pair (the #417/#418 gate's decoy) — and `PUT /api/invitations/[id]`, which resets it to `false` when the incoming `email` differs from the row's own stored value, a genuine re-address rather than mere field presence (`contact-form.tsx`, the route's only client, sends `email` on every save whether or not it changed). Every other writer of this row leaves it as it stood, including `deleteStudentAccount` (`gdpr.ts`) — a second, pre-existing writer of `Invitation.email` that never touches this column; currently benign, since the anonymised address it writes lives under the reserved `.invalid` TLD and can never match `unlinkTeacher`'s `where`, but worth naming so the next writer of `Invitation.email` checks this column too. The marker exists so a later writer (`unlinkTeacher`'s tombstone) can scope a mutation to rows that were actually delivered, without re-deriving delivery status from current `TeacherBlock`/roster state — and it must never be selected on any teacher- or student-facing route: it is literally `!blocked && !linked`, so exposing it would hand a teacher both the #173 and #417/#418 secrets at once. A walk-in (Walk-ins, below) produces no `false` and changes none: the row `completeWalkIn` inserts for an address this teacher had none for takes the default `true`, so a later unlink of the walked-in person tombstones it `declined` with a block, as for any accepted invitation; a `pending` row with `delivered: false` that is walked in becomes `accepted` and keeps its `false`, so a later unlink leaves it `accepted` beside the block — invisible in Contacts, the less-disclosing direction #502 already chose for a `delivered: false` row. Every row that existed before this shipped backfilled to `true` regardless of its actual delivery history, as did every row the previous code inserted after the migration and before the new code started (DEPLOYMENT.md §6 keeps the previous commit serving through that interval), so a decoy planted before that stays indistinguishable from a genuine delivery until one of the writers above next touches its row |
| **Timestamps** | | |
| created_at | datetime | |
| **Constraints** | | |
| unique | (teacher_id, email) | One contact per address per teacher |
| check | `email = lower(email)` | The lowercasing is relied on by every reader that matches an account or student address against this column |
| check | `(responded_at IS NULL) = (status = 'pending')` | A pending invitation has no response time; an answered one has one |
| check | `last_notified_email IS NULL OR last_notified_email = lower(last_notified_email)` | Same lowercase reasoning as `email` |
| check | `(last_notified_at IS NULL) = (last_notified_email IS NULL)` | Both written together, in one statement, or neither |

A teacher may not link themselves to a student unilaterally. `POST /api/students` creates an `Invitation`, never a `Student` row — the `TeacherStudent` link (above) forms only once the invitee accepts it, or books one of the teacher's classes. The one exception is a walk-in, where the teacher's act links the person at the door (Walk-ins, below). A declined row is not deleted: it is the tombstone that stops the same address being re-invited, so `PUT`/`DELETE` on a declined invitation both refuse. This is a separate table from `TeacherStudent` on purpose — `POST /api/students` must behave identically whether or not the address is already on the platform, which it cannot if it writes to a table with a unique `email` column.

`accepted` is not a second tombstone. Whether the teacher may invite that address again turns on whether a `TeacherStudent` link actually exists, never on the status alone — erasing a student deletes their links and leaves this row `accepted`, and reading the status there would tell the teacher "already one of your students" forever about someone off their roster, with `unique (teacher_id, email)` blocking any second row. `inviteContact` therefore returns such a row to `pending` (clearing `responded_at`) rather than creating one, and a `TeacherBlock` on the address still withholds delivery exactly as it does for a first invitation.

Since #412, a live link is no longer sufficient on its own to refuse the invite: `inviteContact` refuses (`ALREADY_LINKED`) only when the link exists AND the teacher could already have had that address anyway — which is two disjuncts: the student's `StudentPrivacy.shareEmail` for this teacher is true (claimed or not — see the StudentPrivacy section above), or this same `accepted` status holds. See `rosterLinkState`, `src/services/invitations.ts`. A linked student who has not shared their email gets a real, silent pending invitation instead of a refusal that would confirm the address belongs to one of this teacher's own students.

An unclaimed linked student needs no disjunct of its own. The only creator of one is a walk-in, and a walk-in leaves this teacher's invitation for the address `accepted` on either branch — the second disjunct — and on the create branch seeds `shareEmail` too, the first. Without either, such a contact would fall through to an invitation that could never arrive: `notifyInvitee` returns early on a live link, so the row would sit in Contacts under a name the teacher typed, undeliverable and unexplained.

**What a student's own act resolves (#418).** The rule spans `resolveInvitationOnLink` (`src/services/link-consent.ts`), `linkTeacherStudent` (`src/services/roster-link.ts`) and the two callers that create a roster link on the student's behalf — `POST /api/registrations` (their own booking) and `addToWaitlist` (`src/services/waitlist.ts`) — so it is stated here rather than in any one of them. A booking or a waitlist join returns a **`pending`** invitation to `accepted` only when that same act created the `TeacherStudent` link; someone already on the roster has nothing left to consent to, so a `pending` row standing beside a link that already existed is left where it is. A **`declined`** row is returned to `accepted` either way, and the `TeacherBlock` is deleted either way. `promoteNext` and `claimSpot` (`waitlist.ts`) resolve nothing at all, and not for the same reason. A promotion is never the promoted student's own act: `handleSpotFreed` runs from a cancelled registration (`DELETE /api/registrations/[id]`, which the class teacher and the registered student can each call), from another student's erasure (`deleteStudentAccount`, `src/services/gdpr.ts`) and from the scheduler's reconciliation sweep (`src/services/waitlist-reconciliation.ts`). Whichever door it comes through, the request being acted on is one the student made earlier and nothing rechecks their intent in between. A claim *is* the student's own act at that instant (`POST /api/waitlist/claim` is `requireSession` and self-only), so it clears that bar and abstains on the other one: its link write is a backstop, not the act's own link. It can insert only where the join's own write is missing — a `waiting` row no `addToWaitlist` ever wrote (pre-#166, or hand-written, which is what `promoteNext`'s docblock names), or one whose link a later unlink deleted (`withdrawWaitingEntriesForTeacher`'s docblock names that race). Both are repairs, and a repair is not a fresh act of consent; in the unlink case a resolution taken off one would clear the tombstone the student had just written. Where the join did write the link, the claim inserts nothing anyway. A new caller has to clear both bars: the act must be the student's own at this instant, and it must be the act that put them on the roster.

That roster — which sites create a roster link, which of them resolve, which
abstain — is re-derived rather than trusted from this prose:

```sh
grep -rnE 'linkTeacherStudent\(|resolveInvitationOnLink\(' --include="*.ts" src/ \
  | grep -v '\.test\.ts'
```

**Ten lines today**: the two function definitions, plus every production site
that creates a roster link or resolves an invitation on one. Four link
creators call no `resolveInvitationOnLink` in the same function, and they are
not one kind. `promoteNext` and `claimSpot` abstain, each for the reason above.
`acceptInvitation` (`src/services/invitations.ts`) is not an abstainer at all:
it resolves the row itself, with its own compare-and-set on `status:
'pending'`, because the accept IS the answer. `completeWalkIn`
(`src/services/walk-ins.ts`) resolves by its own hand too, with its own
compare-and-set on `status: 'pending'`, like `acceptInvitation` — the walk-in
is the answer (Walk-ins, below) — and never through `resolveInvitationOnLink`,
which would lift a block on a teacher's act. So a link creator turning up here
has to be placed in one of those two categories — abstains, with its reason
recorded above, or resolves by its own hand — and neither is the default. The
match is syntactic — a call made through an alias would escape it — the same
limit `docs/lock-order.md`'s `FOR UPDATE OF` check runs under.

Each half is load-bearing against a different failure, and neither follows from the other:

- The **`pending`** narrowing is a security property. A teacher who guesses the address of a student already on their roster who has not shared it gets an ordinary success and a real, undelivered `pending` row (the paragraph above) rather than the `ALREADY_LINKED` refusal that would confirm the address. Resolving that row on the student's next ordinary booking handed the same answer back one probe later, because an `accepted` row on a linked pair *is* refused `ALREADY_LINKED` — the second disjunct above. A row that never becomes `accepted` has no second probe to leak into.
- The **`declined`** half stays unconditional because narrowing it could only strand students, and because it is not an address a teacher can write to. Three functions write `declined`: `unlinkTeacher`, which deletes the link in the same transaction, `declineInvitation`, which writes the tombstone and a `TeacherBlock` and touches no link at all, and `declineByToken` (`src/services/unsubscribe.ts`, the invitation email's unsubscribe link), which does the same through `declinePending` — so a `declined` row standing beside a live link is a state the app itself produces, and "declined implies unlinked" is not available as a premise. What is available is that the first two are reached only through the invitee's own session (`DELETE /api/teacher-links/[teacherId]` and `POST /api/invitations/[id]/respond`, both `requireStudent`, both taking the student from the session), and the third carries no session but is bound to the address the email was sent to: the token's subject holds a tag of that address and the conditional write matches it, so a link only the invitee received can decline only a row still addressed to them. A teacher cannot manufacture a `declined` row at an address they guessed. That is what would be needed to turn this half into the oracle the `pending` half closes, and no path reaches it. Narrowing it, meanwhile, would leave every student whose decline stands beside a link they did not create — a promotion re-linking around a raced unlink, or any decline written while linked — permanently linked, still blocked and un-re-invitable behind a tombstone `DELETE /api/invitations/[id]` refuses to remove. Reversing a decline is the escape hatch the whole decline design rests on: permanent from the teacher's side, always reversible from the student's, and reversible by their own act alone — a booking or a waitlist join clears the block and the tombstone together.

The fact that tells the two apart is read off the roster link's own write, not from a column on this table. `linkTeacherStudent`'s insert is an `INSERT … ON CONFLICT DO NOTHING`, and it returns a `LinkOutcome` saying which of the two that statement did — so the reading cannot race a concurrent writer the way a `findUnique` on either side of it could — and the two names travel as a union rather than a `boolean`, so an unrelated flag cannot be handed to `resolveInvitationOnLink` in their place. A stored origin marker would also answer a subtly different question — where a row came *from*, when what matters at resolution time is what the pair is *now* — and `PUT /api/invitations/[id]` can move a row's `email` onto a linked pair, which is exactly where those two come apart.

**Who an invitation reaches (#172).** `notifyInvitee` (`src/services/invitations.ts`) delivers an unblocked invitation through the first of these that holds for its address:

- **A `Student` row** gets a student-inbox `teacher_invitation`, or nothing if that student is already on this teacher's roster.
- **Otherwise, an `Account` with a LIVE teacher profile** gets a teacher-inbox `teacher_invitation`, which opens `/inbox/invitations`. The teacher branch delivers at most once per invitation (#622).

  **The claim is the check, and it commits with what it stands for.** The branch does not read the marker and then write it; it issues a conditional `UPDATE` whose `where` requires the marker null — plus the invitation's id, its teacher, and the address this dispatch actually resolved an account for — and treats a matched row as permission to notify. That claim and the `Notification` insert run in one transaction, so the marker cannot be committed over a notification that was never created: a refused insert takes the claim down with it, and a process killed between the two commits neither. The address clause is what keeps a `PUT` readdress landing mid-dispatch from capping the *new* address behind a notification the *old* one received — a state nothing fails on, and so a state nothing would re-open.

  **`lastNotifyFailedAt` cannot serve as the release valve for that cap.** Every dispatching route clears it before dispatching, unconditionally, so by the time `notifyInvitee` could read it there is normally nothing left to read; re-deriving that set is the `grep -rn lastNotifyFailedAt src/` in the `last_notify_failed_at` row above. (Normally, not always: a second dispatch clearing and then failing fast can write the column while an older one is still in flight — which changes nothing here, because the clause is not there. The reason it is not there is that the column is written to destroy a correlation, and cannot then be read as evidence of one.) So a failed dispatch re-opens the cap on the failure path itself, in `deliverInvitation`'s `.catch`.

  **Writers.** Set by the teacher branch's claim; cleared by that `.catch`, by a genuine readdress in `PUT /api/invitations/[id]`, and by `revivePendingInvitation`. No reader selects this column outside those writers — it reaches no teacher- or student-facing surface, which is why the `.catch`'s clear is not gated by the same burst suppression that guards `lastNotifyFailedAt` from becoming an account-existence proxy (see `notify-health.ts`'s own docblock): there is no surface for a burst to leak through here.

  **What the clear's CAS is on, and what it now costs.** It is scoped to the marker value the same dispatch's own claim wrote, not to `lastNotifiedAt`, because the claim is what this column correlates with. Under the transaction the clear has become a backstop rather than the guarantee: the case it can still act on is the commit a process never heard the answer to, where clearing re-opens a cap over a notification that did land and the next resend notifies twice. That is the direction this design fails in on purpose. The CAS's load-bearing half is the other one — a dispatch that exited before the claim wrote that value nowhere, so a marker some other attempt set is left alone. The exception is arithmetic rather than logical: `claimedAt` is a `TIMESTAMP(3)`, so two dispatches starting in the same millisecond share it and one can clear the other's marker, which again costs one extra notification.

  Re-derive the writer set with `grep -rn teacherInboxNotifiedAt --include="*.ts" --include="*.tsx" src/ | grep -v '\.test\.ts'`, and read the hits down rather than counting them — the command matches prose in comments as readily as code. Every hit should be one of: `invitations.ts`'s claim, its `.catch` clear, `revivePendingInvitation`'s reset, the `PUT` route's readdress reset, the miss-path diagnostic `count` inside `notifyInvitee`'s teacher branch (it tells `already-capped` from `no-matching-row` for the log line, and reads no further than that), or the `TeacherFacingInvitationSelect` exclusion in `src/lib/contacts.ts`, which names the column precisely so that no select may. A hit anywhere else — and in particular the column appearing inside a `select` — is what falsifies this.
- **Otherwise,** the address gets the sign-in email.

An account holding both LIVE profiles therefore always takes the student branch — the `Student` lookup runs first and does not consult the teacher side at all. An account holding a LIVE teacher beside an ERASED student takes the teacher branch instead: erasure tombstones `Student.email` (see `deleteStudentAccount`, `services/gdpr.ts`), so the lookup above misses and falls through.

**The teacher branch reads the teacher's own email preferences, never the student's.** `processEmailFallback` (`src/services/email-fallback.ts`) selects the teacher's `TeacherNotificationPrefs` columns (`src/services/notification-policy.ts`) for a teacher recipient — the class-reminder members are there because `shouldEmailTeacher` takes the whole `TeacherNotificationPrefs`; no fallback policy arm reads them — and decides through `shouldEmailTeacher` (`src/services/notification-policy.ts`), at sweep time, so a preference changed after a row was created applies to that row. The policy table is keyed by `TeacherNotificationType`, which the teacher variant of `CreateNotificationInput` enforces at creation. `class_cancelled` (an auto-cancel) ignores every preference. A teacher row whose type is outside `TeacherNotificationType` was written around the type: directly, or by a cast, mutation or `Object.assign` that defeats it; it is emailed rather than dropped, and logged at `error`. `Student.emailNotifications` is the student arm's alone: an account holding both profiles is governed by each profile's own setting for the notifications addressed to it. `Teacher.classReminder` and `classReminderChannel` decide when and how the teacher's class reminder is sent, and that email is sent by the class-reminder sweep, never by this fallback. `StudentPrivacy.receiveComms` is student-side per-teacher announcement muting and is not an email preference.

`teacher_invitation` stays out of `ESSENTIAL_NOTIFICATION_TYPES` (`src/services/notification-policy.ts`), which is what lets a *student* invitee opt out of its email; a teacher invitee's email is governed by `Teacher.emailOnInvitation`, and the one-notification cap above bounds how many such notifications a single invitation can produce.

The teacher branch filters on teacher liveness: `notifyInvitee` selects `account.teachers` with `where: { deletedAt: null }` and takes the result through `liveProfile` (`src/lib/live-profile.ts`), so a row's existence in `account.teachers` never stands in for a live teacher. This is load-bearing since #623: an account can hold erased `Teacher` rows beside a live one, so nothing about a row's mere presence tells the branch whether there is a teacher there to read the notification — the filter is what keeps it from addressing a notification to a tombstone.

Re-derive the filter with `grep -n "teachers: { where: { deletedAt: null }" src/services/invitations.ts`.

A teacher-only account is offered no decline: leaving the invitation unanswered is its answer. So no `TeacherBlock` is written from one, and the student export's boundary in the TeacherBlock section below stays true.

#### Walk-ins

A teacher running a class can register someone standing at the door who is not on their roster (#255): a `pending` invitee of theirs (an `invitationId` body) or a person typed in there and then (a `newContact` body), through `POST /api/registrations` and `src/services/walk-ins.ts`. The picker lists only this teacher's unarchived `pending` invitations that are not erasure placeholders (`GET /api/invitations?status=pending`); the API also accepts an archived one, since archiving is filing, not consent state.

**Presence is acceptance.** This is the one exception to "a teacher may not link a student unilaterally" (top of this section). The walk-in links the person (`linkTeacherStudent`) and moves this teacher's invitation for the address to `accepted` — inserting one first, with the typed name and no invitation email, where the teacher had none; an existing row keeps its name. Where the address has no `Student`, the walk-in creates one. That row is unclaimed unless an `Account` already holds the address with no live student profile, in which case it is created attached to that account and claimed in the same statement (`Student_claim_link_check`; one live profile per account, #623). The person is told by a `walk_in_added` notification, which is essential and emailed on the fallback's next sweep (`IMMEDIATE_EMAIL_TYPES`, `src/services/notification-policy.ts`) and is the only message a walk-in sends. The registration is booked at the student's current `income_tier` — the column default for a row the walk-in created — and a walk-in never sets `tier_selected_at`, so the person is still asked for their tier on their first own booking (or can set it at `/account/tier`); the walked-in registration keeps the tier it was booked at. A created row gets the privacy seed described under StudentPrivacy; a found row gets none.

**It never lifts a refusal.** `resolveInvitationOnLink` is never called on this path: it deletes the `TeacherBlock`, and #418's first bar — the act must be the student's own at this instant — is one a teacher's act cannot clear. So the walk-in resolves by its own hand (the roster census above), and only the `pending` → `accepted` half: a `declined` invitation refuses, and a block refuses.

**The window bounds the exception.** The walk-in window is a fact about the clock, not the status: it opens 15 minutes before the class's start (`WALK_IN_WINDOW_MINUTES`, `src/lib/finish-window.ts`, which the registrations route and a manual start both read: `transitionClass` refuses `in_progress` before that instant, 409 `CLASS_NOT_STARTED`) and has no end. A class that was started and then moved to a later date is `in_progress` and outside the window until the clock reaches its new start. An invitee or new-contact walk-in outside it is refused with 409 `WALK_IN_WINDOW_CLOSED`. Without the person at the door there is no presence to stand for acceptance. A roster student may still be added ahead of time; that is an ordinary registration and links nobody new.

**Refusal order, and why.** `POST /api/registrations` answers a walk-in in this order, and every refusal after the first step rolls back the whole transaction, including a `Student` the resolve step created:

1. Before the transaction, a new contact spends the teacher's student-write rate limit (`checkStudentWriteLimit`, 429), so it cannot become the way around the CRM's spam brake. An invitation spent it when it was created.
2. `resolveWalkInStudent`, before any lock, on plain reads: an invitation that is not this teacher's → 404 `NOT_FOUND`; an erasure placeholder address → `INVITATION_ERASED` (the teacher already reads "Deleted Student" on that row); this teacher's invitation `declined` → `DECLINED`; a `TeacherBlock` on `(teacher, address)` → `WALK_IN_REFUSED`, which names no cause. Declined comes before blocked because every decline also writes a block (#522): block-first would answer a decline with the generic code, while the teacher already reads `declined` on their own Contacts row. Then the `Student` is found by address or created. This step runs before any lock because the create branch INSERTs `Student`, which heads the lock order (`docs/lock-order.md`), so a contact refusal is answered before anything about the class.
3. The class, under its locks: `lockLiveStudent` (409 `STUDENT_ERASED`), then `lockClassRow`; a missing class 404; another teacher's class 403; a cancelled one `CLASS_CANCELLED`; a class not bookable by this caller `CLASS_NOT_BOOKABLE` (not `open` or `in_progress` for a teacher; for a student, not `open` or already started); outside the window `WALK_IN_WINDOW_CLOSED`; then the already-registered answer, `200 unchanged`. Capacity never refuses a walk-in. The status and window refusals precede the unchanged answer because each makes the goal moot — a class that has completed takes no one at the door, and outside the window the request is not a walk-in at all — so an address already booked in the class is refused there like any other and answers nothing about who it is. The window has no end once the clock has passed a class's start, so without the status refusal first every past class would answer that question.
4. After `Registration`, `completeWalkIn`: the privacy seed (create branch), the roster link, the invitation insert and its compare-and-set on `status: 'pending'` — a miss is re-read: `accepted` is what was asked for, `declined` (a decline that landed after step 2) → `DECLINED`, gone → `NOT_FOUND`, `pending` again (the row moved away and back between the two statements) → `CONCURRENT_MODIFICATION` — then a `TeacherBlock` re-read, then the notification. The re-read comes after the roster link and the compare-and-set, which is what lets it see a block committed after step 2's read (an unlink of an undelivered row leaves its invitation `pending` beside the block) → `WALK_IN_REFUSED`; and before the notification, because `createBulkNotifications` hands the payload to the live-update bus before the transaction commits.

**Accepted residuals.**

1. **Account existence is readable after a walk-in.** `claimedAt`, the projected name, the seeded flags and the tier distinguish an address that had a `Student` from one that did not. Accepted because every probe is loud: it registers the address holder in a real class, emails them naming the teacher and the class, creates a payment obligation they will see, only works inside a live class window, and — on the new-contact path — spends the teacher's student-write budget. #166 closed a *silent* oracle; this one announces itself to its subject.
2. **A block refusal is observable.** An invite to a blocked address answers identically to any other; a walk-in refuses. The alternative is re-linking the person who unlinked to get away from that teacher. The copy names no cause.
3. **A #412 decoy is walkable.** A pending invitation a teacher created for a guessed address of an already-linked student (`delivered: false`) is listed and walkable; walking it in registers that roster student and so confirms the guess. The picker cannot omit it without revealing `delivered`, which is the same oracle. Loud, as in 1.
4. **The attach guard is defensive.** A created row is attached only to an `Account` with no live student profile (`account.students` has no live row, `src/services/walk-ins.ts`; one live profile per account, #623). The state it defends against — an `Account` at the walk-in's address holding a live `Student` at a different address — is unreachable while a live `Student`'s email mirrors its account's address: every write that links a `Student` to an `Account` (`resolveOrClaimAccount`, `api/account/student-profile`, the walk-in's own attach) links one at the account's own address, a live `Student`'s email is never edited (it is not in `updateStudentSchema`; erasure rewrites it only in the write that ends the row's liveness), and `Account.email` changes only to an erasure placeholder (`src/services/gdpr.ts`), written once no live profile remains on the account. If that ever changes, the row the walk-in leaves there is unclaimed and sign-in would not claim it: `resolveOrClaimAccount` (`src/lib/auth/account.ts`) returns early when an `Account` exists.
5. **In a bookable class, in the window, an already-booked address answers silently.** A correct guess of the address of a student already registered in the class answers `200 unchanged` and writes nothing; a wrong guess is loud, since it registers and emails the address holder. That silent answer exists only while the class is `open` or `in_progress` and inside the window. Outside that, every walk-in refusal precedes the unchanged check (step 3), so no silent answer exists there.

### TeacherBlock (a student's standing refusal of one teacher, #166)

| Field | Type | Notes |
|---|---|---|
| **id** (PK) | uuid | |
| *teacher_id* (FK) | → Teacher | |
| email | string | Lowercased on write, same reasoning as `Invitation.email` |
| **Timestamps** | | |
| created_at | datetime | |
| **Constraints** | | |
| unique | (teacher_id, email) | |
| check | `email = lower(email)` | Same reasoning as `Invitation.email` — the block is looked up by an address someone else typed |

Written whenever a student refuses a teacher, by any route: `unlinkTeacher` when they walk away from a link they already had, `declineInvitation` when they turn an invitation down (#522), and `declineByToken` when they follow the unsubscribe link in an invitation email (#801). Held in its own table rather than as a flag on `Invitation` so a blocked address behaves identically to a fresh one everywhere an `Invitation` is read, edited, archived or re-created — the only place the distinction is allowed to surface on the teacher's side is whether an invite email is actually sent.

**A refusal is a row, never a derived key.** What stands between a student and a teacher they refused is a stored row, not a fact re-derived from a column somebody else can move. `deleteStudentAccount` (`src/services/gdpr.ts`) rewrites the identity columns a predicate could be keyed on — `Student.email`, `Account.email`, `Invitation.email`, `Invitation.lastNotifiedEmail` — so a refusal keyed on one of them is a refusal the subject's own erasure lifts, silently and in the direction that hurts them. Re-derive that list with:

```sh
grep -nE 'tx\.[a-zA-Z]+\.update|anonymizedEmail|@deleted\.invalid' src/services/gdpr.ts
```

Read down the hits inside `deleteStudentAccount`: each anonymised write is a `tx.<model>.update…` accessor hit — which is why the accessor alternative is in the pattern — with the column it rewrites named on a later hit, before the next accessor. An accessor under which no hit names a column rewrites no identity, and hits past the end of that function belong to `deleteTeacherAccount`. Matching the address literal alone is **not** enough: both `Invitation` columns are written through the `anonymizedEmail` variable and never carry the literal, so a grep for `@deleted.invalid` finds `Student.email` and `Account.email` and silently drops the two that #522 was actually about — the same grep-reads-syntax hazard the *Hash the address* bullet below hits with the `teacherBlocks` relation filter. The scope of the check is these columns, not every mutable-key-derived predicate in the repo.

#522 was that defect on the decline path, and the same shape had already been found twice from other directions: `PUT` and `DELETE /api/invitations/[id]` each refuse a `declined` row precisely because moving or deleting it would free the `(teacher_id, email)` an answer hung on. Three doors, found one at a time, each with its own guard. The rule is what catches the fourth: a refusal that needs a guard on every door that can touch its key is stored wrong.

**Decided (#171): erasing a student leaves this row exactly as it stands.** `deleteStudentAccount` (`src/services/gdpr.ts`) keeps the row — the erased person's plaintext address included — as a suppression entry, so it can go on honouring a refusal that person made. It is **one** decision: both routes above write this row, so it covers every refusal whichever way the student said no. It was made as a product call, not on legal advice, and the GDPR/legal review `CLAUDE.md` parks can reopen it; if it does, this paragraph is where the new answer lands.

- **The same person stands on both sides.** Every option trades one of the subject's interests against another — the erasure they asked for, and the refusal they made. The refusal is the more specific instruction, about one teacher, and asking to be forgotten does not withdraw it. The erased person's real mailbox still exists in the world: while it is still theirs, if the teacher re-types that address, this row is what makes `inviteContact` compute `delivered: false`, so no invitation email is sent.
- **The row is small, and no teacher reads it.** It holds the teacher, the address a refusal is matched on, and when it was written. No teacher-facing route reads this table, and a new reader is what would change that — re-check with the two commands in the *Hash the address* bullet below. The one reader that hands rows back out is the student's own export (`exportStudentData`, `src/services/gdpr.ts`), and it lists only refusals made since the current student profile was created: both routes that write a block (`POST /api/invitations/[id]/respond`, `DELETE /api/teacher-links/[teacherId]`) require a signed-in student, so an older block on the same address was written by an erased profile, and narrating it to whoever holds the address now is the disclosure `listDeclinedTeachers` already refuses.
- **The subject is told before they commit.** The student delete confirmation (`src/components/account/data-and-deletion.tsx`) says the address behind a refusal is kept, and why. A dual-role account deleting from teacher settings is shown the teacher copy instead, which carries none of the student copy's sentences, this one included — although `DELETE /api/account` erases every profile the account holds.

The accepted costs are a retained plaintext address belonging to someone who asked to be forgotten, and a refusal that can outlive their hold on the address. The row is keyed on the address, not the person, so if the address later passes to someone else — a reassigned work address, a lapsed domain — that one teacher's invitations silently never reach its new holder, and nothing on their settings page says why, until they book one of that teacher's classes. Declined:

- **Scrub the address**, the way `Invitation.email` is scrubbed. Honours the erasure literally, but every lookup matches the exact `email`, so a scrubbed row matches nothing and the block silently stops blocking — a row that still exists but no longer does its job, with nothing reporting that it lapsed.
- **Hash the address.** Only equality is ever needed, so a hash would keep every lookup working without plaintext. But a plain hash of an email is reversible by dictionary — the teacher's own contact list is the dictionary — so it would need a keyed hash with a secret pepper. A keyed hash is pseudonymisation (GDPR Art. 4(5)), and pseudonymised data stays personal data for the controller holding the key (Recital 26): hashing would strengthen the row's security without taking it outside the erasure right, so it does not dissolve the question this decision answers. That reading is this project's own, not legal advice. It would also swap one silent failure for another — a lost or rotated pepper un-refuses every student at once — and on this deployment the pepper would sit in the same `.env` as the database password. `docs/superpowers/specs/2026-09-09-decline-suppression-entry-design.md` costs it on those deployment grounds and still called hashing the right shape for the question while it was open; #171 declines it on the legal point above, which that spec did not weigh. If it is ever reopened, the sites that would have to hash first take two commands, not one — a Prisma relation filter names the relation field rather than the model accessor, so `listPendingInvitations`'s `teacherBlocks: { none: { email } }` is invisible to the obvious grep:

  ```sh
  grep -rn "teacherBlock\." src/ | grep -v '\.test\.'
  grep -rn "teacherBlocks" src/ | grep -v '\.test\.'
  ```
- **Expire the row after some period.** The refusal's purpose lasts as long as the teacher can type the address, so an expiry is the scrub's silent lapse on a timer.

`Invitation` rows are handled differently from this one, and that asymmetry is intentional: `deleteStudentAccount` anonymises `Invitation.email` / `first_name` / `last_name` in place (to `deleted-<random-uuid>@deleted.invalid` — one `crypto.randomUUID()` token generated per erasure call and reused across every row it touches, not derived from the subject's id, so a teacher who plants a guessed-address decoy invitation cannot read the anonymised `email` back via `GET /api/invitations` and recover which student it was; the token satisfies the lowercase CHECK the same way the id it replaced did) on every row whose current `email` is the subject's, while leaving `status` and `responded_at` alone, so a teacher's own filing state is not rewritten by someone else's erasure. `last_notified_email` is scrubbed separately and more broadly: wherever it still holds the subject's address, independent of what the row's current `email` is — a teacher's `PUT /api/invitations/[id]` edit can move `email` on without touching the marker, so the marker's own scrub has to key on itself rather than on the row's current identity. `deleteTeacherAccount` deletes that teacher's `Invitation` rows outright — they hold other people's addresses and, with the teacher erased, guard a door nobody can open.

**A refusal survives that anonymisation, because it does not live on the scrubbed row (#522).** The scrub frees `(teacher_id, email)` exactly as a delete would, so `inviteContact` stops answering `DECLINED` for that address and the teacher's next attempt creates an ordinary-looking row — but `TeacherBlock` is retained, `delivered` computes `false` from it, and `deliverInvitation` sends nothing. What the scrub costs the subject is the teacher-facing *narrative* of their refusal, not the refusal — which is why the #171 decision above weighed a retained plaintext address, not a standing no going quiet. This is the rule at the top of this section doing its work: had the refusal stayed a key on the `Invitation` row, this paragraph would be describing a defect instead.

**That anonymisation is itself observable, and #520 accepts the signal rather than closing it.** The columns a teacher reads are the ones it rewrites — `GET /api/invitations` and the contacts detail page both select `email`, `first_name` and `last_name` — so a teacher who typed a *guessed* address into their CRM watches that row turn into "Deleted Student" and learns the address belonged to a real account which has just erased. (`last_notified_email` is rewritten too, but reaches no screen: the contacts page hands it to `invitationDeliveryStatus`, which collapses it to a sent/not-sent flag and a date.) #502's Fix #1 removed the subject's `Student.id` from the anonymised address; nothing can remove the fact that the row changed.

The sharpest form is the #417/#418 decoy, and it discloses an identity rather than merely an existence. `inviteContact` derives that row's `delivered: false` from `link.linked`, which `rosterLinkState` computes from the guessed address itself — so the decoy sits on the subject's real address only when the teacher guessed right. `deleteStudentAccount` deletes the roster link in the same transaction as the rename, so the student leaving the directory and the guessed-address row renaming happen together, and the pair binds a named student on that teacher's roster to an address that student declined to share. That is the #417/#418 secret, arriving late.

The one candidate close — leave a never-delivered row alone, i.e. scope the anonymisation to `delivered = true` — is refused, and each of the counts below is sufficient alone:

- **`delivered` is not a decoy predicate** — see its row above for who writes it and when. A `false` there means neither "never delivered" nor "decoy": a teacher correcting a typo through `PUT /api/invitations/[id]` stamps it on an ordinary contact's row, so scoping erasure on that column would strand erased people's plaintext addresses on rows that were never decoys at all.
- **It aims the retention at the worst party.** In the blocked-re-invite case the address would stay readable forever by exactly the teacher that person refused, on a row only that teacher can act on: an `Invitation` is a teacher's CRM record, and while the subject can read it in their Art. 15 export, nothing gives them a way to clear it.
- **It closes only part of the oracle.** The three erasure statements carry no delivery scope, so a genuinely *delivered* pending row renames identically and confirms existence just as well. The scoping would pay a permanent, certain privacy cost for a partial fix.

The narrower variants of the same idea go the same way. Deleting the row rather than anonymising it buys nothing: a row vanishing is as visible as a row renaming, and it frees `(teacher_id, email)` exactly as the scrub already does — which is the #522 paragraph above, said from the other side. What a delete additionally destroys is the teacher's own filing state, and that, not the refusal, is the whole remaining reason this erasure anonymises. Scrubbing `email` while keeping the teacher's typed names changes nothing, the address being the loudest column. Deferring or batching the scrub to decorrelate its timing fails on the same fact that makes the residual tolerable at all: erasures are rare, so no practical delay window mixes enough of them to break the pairing channel above.

Sharpening the threat that way does not soften the verdict; it hardens it. The decoy's identity is confirmed only in the case where the teacher guessed *right* — which is exactly the case where option A would hand them permanent, on-demand read access to a confirmed-correct address, in place of a one-time correlation they have to be watching for. The sharper the leak, the worse the alternative to accepting it.

So the anonymisation stays unscoped, deliberately. What is left needs the subject to erase, which no teacher can trigger or provoke, and it is irreducible for a structural reason worth naming: the teacher holds standing read access to the row, so any durable mark an erasure leaves on it is a mark they can see. Splitting the teacher's display from the system's matching only relocates that — a display column holding what the teacher typed retains the address, and a scrubbed one changes under their eyes exactly as `email` does. `gdpr.test.ts` ("erasing a student anonymises the invitations that name them") pins the unscoped behaviour against rows shaped like both the `link.linked` decoy and the blocked re-invite, and pins that the erasure leaves `delivered` itself alone rather than laundering a decoy into a delivered-looking row.

Why the two resolve in opposite directions, given #520 filed them as the same shape: the retained `TeacherBlock` address is never read by a teacher-facing route, while the `Invitation` row option A would have spared is read by `GET /api/invitations` and the contacts page. Retained-and-unread-by-the-teacher is a different bargain from retained-and-readable: this section refuses the second, and #171 above accepts the first.

---

## Spaces

### Room (shared library)

| Field | Type | Notes |
|---|---|---|
| **id** (PK) | uuid | |
| venue_name | string | e.g. "De Yogaschool", "Community Center West" |
| address | string | |
| city | string | |
| postcode | string | |
| floor | string | |
| room_name | string | |
| max_capacity | int | Venue's stated capacity |
| equipment | json[] | e.g. ["mats", "blocks", "straps"] |
| notes | text, nullable | Private to the teacher who created the room. API reads of a room return its shared projection (`src/lib/room-projection.ts`) or the narrower search result, neither of which carries it, so another teacher never receives it (#768) |
| is_public | boolean | Visible to other teachers or private |
| *created_by* (FK) | → Teacher | |
| **Timestamps** | | |
| created_at | datetime | |
| updated_at | datetime | |

Base properties are read-only after creation. Changes via admin only. Duplicate detection covers `(address, floor, room_name)` normalized across case and whitespace via `lower(trim(...))` expression indexes: `Room_public_identity_unique` globally for shared rooms (`is_public = true`), and `Room_private_identity_unique` per teacher for private rooms (`created_by`, `is_public = false`) (#196, #260). Enforced at room creation and room publish time.

### TeacherRoom (per-teacher override)

| Field | Type | Notes |
|---|---|---|
| **id** (PK) | uuid | |
| *teacher_id* (FK) | → Teacher | |
| *room_id* (FK) | → Room | |
| capacity_override | int | Teacher's own cap (may be lower than venue max) |
| rental_rate | decimal | Private to each teacher, never shared. In the teacher's current currency (`Teacher.currency`); the row has no currency of its own |
| equipment_notes | text, nullable | |
| **Timestamps** | | |
| created_at | datetime | |
| updated_at | datetime | |

Each teacher sets their own capacity and rental rate for a room. Rental rate is private — never shown to other teachers using the same room.

---

## Classes

### ScheduleRule (shared calendar identity, #298)

| Field | Type | Notes |
|---|---|---|
| **id** (PK) | uuid | |
| *teacher_id* (FK) | → Teacher | |
| kind | enum: regular, studio | Pins which template family this rule belongs to. `ClassTemplate`/`StudioClassTemplate` attach by the composite `(schedule_rule_id, kind)`, so a `CHECK` on each child pins its own literal and the pair can only ever mean "regular child ↔ regular rule" |
| class_type | string | e.g. "Vinyasa", "Yin", "Hatha" |
| day_of_week | int (0-6) | 0 = Monday |
| start_time | time | |
| duration_minutes | int | |
| is_active | boolean | Teacher can pause/stop a recurring class |
| is_archived | boolean | |
| archived_at | datetime, nullable | When this rule was last archived |
| withdrawn_count | int, nullable | How many future unbooked instances that archive withdrew |
| **Timestamps** | | |
| created_at | datetime | |
| updated_at | datetime | |

One teacher, one slot, across both template families (#296, #298): an
`EXCLUDE USING gist` constraint over `(teacher_id, day_of_week, slot)` —
`slot` a generated range covering `[start_time, start_time +
duration_minutes)` — partial on `is_archived = false`, refuses two live rules
of either kind whose windows overlap for one teacher on one weekday. Range,
not exact-start: two templates a minute apart are no longer both legal, where
they were before #298. `ClassTemplate` and `StudioClassTemplate` below hold
only their own economics now — they reach their teacher, and everything
calendar-shaped, through this row.

### ClassTemplate (recurring class economics)

| Field | Type | Notes |
|---|---|---|
| **id** (PK) | uuid | |
| *schedule_rule_id* (FK) | → ScheduleRule, unique | The calendar identity — teacher, day/time, active/archived state — moved to the rule (#298); this row reaches Teacher through it, not directly |
| format | enum `ClassFormat`: in_person, online; default in_person | Stamped onto each generated Class (#911). `ClassTemplate_format_shape` ties it to the two columns below and to `room_cost` — see Design Notes. Editable, unlike a Class's: a switch reaches only classes generated afterwards, and `updateClassTemplate` checks the merged row against the shape (`formatShapeViolations`, `src/lib/class-location.ts`) before the write, answering a 400 field error rather than the CHECK's 500 |
| *teacher_room_id* (FK) | → TeacherRoom, nullable | Set exactly when `format = in_person` |
| video_url | text, nullable | An online template's video link, stamped onto each generated Class; null for `in_person`. Editing it changes no existing class (#194, #911) |
| description | text, nullable | |
| **Economics** | | Copied to each instance at generation time — a later template edit does not re-copy (#194) |
| room_cost | decimal | From TeacherRoom.rental_rate; 0 for an online template (#911, pinned by `ClassTemplate_format_shape`). This and the two rates below are in the teacher's current currency; each generated class stamps that currency on itself |
| min_rate | decimal | Minimum teacher earns per student |
| target_rate | decimal | Ideal teacher earns per student |
| min_students | int | Below this, class auto-cancels |
| max_students | int | Registration cap |
| vat_percent | decimal(6,3), default 0 | The VAT % the teacher charges, pre-filled from `Teacher.default_vat_percent`; 0 means no VAT. `ClassTemplate_vat_percent_range_check`: `0 <= vat_percent <= 100` |
| **Policies** | | |
| cancel_deadline | enum: 48h, 24h, 12h, 6h | Student cancellation window |
| auto_cancel_check | enum: 4h, 2h, 1h | When to check min_students threshold |
| is_private | boolean, default false | Stamped onto each generated Class; changing it touches no existing class (#194, #910) |
| pricing_mode | enum `PricingMode`: tiered, donation; default tiered | Stamped onto each generated Class; changing it touches no existing class (#194, #912) |
| **Timestamps** | | |
| created_at | datetime | |
| updated_at | datetime | |

Class instances are generated on a rolling 4-week basis. Runs indefinitely
until the rule is paused or archived — see ScheduleRule above for day/time,
active/archived state, and the cross-family slot rule.

The money and capacity columns above carry six `CHECK` constraints —
`20260924190000_class_economics_checks` — the same six as `Class` below. See
Design Notes for what they enforce and why. `vat_percent` carries its own, in
`20261013133630_class_vat`.

### CalendarEntry (shared calendar identity, #327)

| Field | Type | Notes |
|---|---|---|
| **id** (PK) | uuid | |
| *teacher_id* (FK) | → Teacher | |
| kind | enum: regular, studio | Pins which entry family this row belongs to. `Class`/`StudioClass` attach by the composite `(calendar_entry_id, kind)`, so a `CHECK` on each child pins its own literal and the pair can only ever mean "regular child ↔ regular entry" |
| class_type | string | |
| date | date | |
| start_time | time | |
| duration_minutes | int | |
| cancelled_at | datetime, nullable | Liveness, for both families — one column where `Class.status = 'cancelled'` and `StudioClass.cancelled_at` used to be two spellings |
| substitute_name | string, nullable | Who teaches this entry in the teacher's place (#986); null when the teacher does. A typed name (trimmed, single line, 1–60 characters, `substituteNameField`), not an account. `CalendarEntry_not_cancelled_and_substituted` (`CHECK (cancelled_at IS NULL OR substitute_name IS NULL)`) keeps a covered entry live: every writer of `cancelled_at` clears the name in the same statement. See *Substitute* below |
| class_completed_at | datetime, nullable | The owning class completed. Written only by the `class_sync_entry_completed` triggers, and write-once: `entry_completion_marker_guard` refuses every departure from a value it has set, because the schedule freeze reads this column and clearing it in one statement unfroze `date` in the next |
| *schedule_rule_id* (FK) | → ScheduleRule, nullable | Null for one-off entries. Unique with `date` |
| **Timestamps** | | |
| created_at | datetime | |
| updated_at | datetime | |

One teacher, one slot, across both entry families (#296, #327): an
`EXCLUDE USING gist` constraint over `(teacher_id, span)` — `span` a generated
`tsrange` covering `[date + start_time, date + start_time + duration_minutes)`
— partial on `cancelled_at IS NULL`, refusing two live entries of either kind
whose windows overlap for one teacher. Range, not exact-start: two entries a
minute apart are no longer both legal, and an entry running past midnight
conflicts with one on the following date.

A cancelled entry releases its SLOT but keeps its DATE: `(schedule_rule_id,
date)` is unique regardless of `cancelled_at`, so the hourly sweep does not
refill a date the teacher deliberately cancelled.

`Class` and `StudioClass` below hold only their own economics now — they reach
their teacher, and everything calendar-shaped, through this row.

**Substitute (#986).** `substitute_name` sits on the entry, not on either
child, because both families can be covered and every public surface
(`listPublicSchedule`) already reads the entry. A substituted entry is live:
it keeps its slot in `CalendarEntry_teacher_slot_excl`, its bookings and its
completion. The `CHECK` was added by `20261218210308_substitute_teacher`; the
`substitute_changed` notification type by `20261218210300_substitute_type`, a
migration of its own because PostgreSQL cannot use an enum value in the
transaction that adds it. The rules for who may write the name and when are
in `docs/superpowers/specs/2026-12-16-substitute-teacher-design.md`.
The name is personal data about a third person: the teacher's export carries
it, and a teacher's erasure clears it on every entry of both families after
it commits (`clearTeacherClassSubstituteNames` and
`clearTeacherStudioSubstituteNames`, `services/gdpr.ts`), since the
entries an erasure does not cancel outlive it. A class reminder for a covered
class tells the student a substitute is teaching, without a name, and the
teacher gets none.

**An entry with no child holds a slot nobody can see, and nothing in the schema
forbids one.** Every entry is meant to have exactly one child. There is no
totality constraint and that is deliberate (stage B design §8): what makes the
pair total is a property of the WRITERS — every creator writes parent and child
in one transaction, nested — not of the schema, and PostgreSQL has no way to
say "this row must be referenced" without a deferred constraint trigger per
child table. So the invariant is real, unenforced, and its violation is silent:
an orphan is visible on no page, reachable by no route and removed by no sweep,
while its live `span` goes on occupying
`CalendarEntry_teacher_slot_excl` for its teacher. The symptom is a
teacher — or a fixture — being refused a time that looks free.

Cheap to detect, expensive to diagnose from the symptom. Expect **zero rows**:

```sql
SELECT e.id, e.kind, e."teacherId", e.date, e."startTime", e."cancelledAt"
  FROM "CalendarEntry" e
 WHERE NOT EXISTS (SELECT 1 FROM "Class" c        WHERE c."calendarEntryId" = e.id)
   AND NOT EXISTS (SELECT 1 FROM "StudioClass" s  WHERE s."calendarEntryId" = e.id);
```

Both local databases held some when #327's whole-branch review ran — 8 of 37 in
`ethical_yoga`, 46 of 155 in `ethical_yoga_test`. All were test residue from a
teardown that deleted the CHILD and left the parent standing, the shape
`ca3418aa` fixed across ~25 suites; none appeared after it. If this query ever
returns rows again, look for a `class.deleteMany`/`studioClass.deleteMany`
where a `calendarEntry.deleteMany` belongs — deleting the entry cascades to the
child, and the reverse does not.

### Class (single class instance)

| Field | Type | Notes |
|---|---|---|
| **id** (PK) | uuid | |
| *calendar_entry_id* (FK) | → CalendarEntry, unique | The calendar identity — teacher, date/time, cancellation — moved to the entry (#327); this row reaches Teacher through it, not directly, and a generated class reaches its ClassTemplate through the entry's ScheduleRule |
| kind | enum: regular, studio | Always `regular` here, pinned by a `CHECK`; half of the composite FK above |
| format | enum `ClassFormat`: in_person, online; default in_person | Copied from the template for a generated class (#911). `Class_format_shape` ties it to the two columns below and to `room_cost` — see Design Notes |
| *teacher_room_id* (FK) | → TeacherRoom, nullable | Set exactly when `format = in_person` |
| video_url | text, nullable | An online class's video link; null for `in_person`. Never one of `LOCKED_FIELDS`; shown only to the teacher and to students with a live registration |
| description | text, nullable | |
| **Economics** | | Locked after first registration |
| currency | enum `Currency`, not null | Snapshot of the teacher's currency, stamped by every writer of a class. `room_cost`, `min_rate`, `target_rate`, and every derived amount (`Registration.price`, `Payment.amount`, `total_revenue`) are denominated in it. Frozen — `class_currency_frozen_guard` refuses a change — once `settings_locked`, `completed`, or the entry is cancelled; before that a currency switch relabels it with the numbers unchanged |
| room_cost | decimal | 0 for an online class (#911, pinned by `Class_format_shape`) |
| min_rate | decimal | |
| target_rate | decimal | |
| min_students | int | |
| max_students | int | |
| vat_percent | decimal(6,3), default 0 | The VAT % this class charges, copied from its template or pre-filled from `Teacher.default_vat_percent`; 0 means no VAT. Room cost is entered excl. VAT when it is above 0. `Class_vat_percent_range_check`: `0 <= vat_percent <= 100` |
| **Policies** | | |
| cancel_deadline | enum: 48h, 24h, 12h, 6h | |
| auto_cancel_check | enum: 4h, 2h, 1h | |
| is_private | boolean, default false | Left off the teacher's public page (/[slug]); bookable by direct link. Never locked: not one of `LOCKED_FIELDS` (#910) |
| pricing_mode | enum `PricingMode`: tiered, donation; default tiered | Locked with the economics: a `PRICING_LOCKED_FIELDS` member (#912) |
| **State** | | |
| status | enum | draft → open → in_progress → completed. `full` is derived, not stored; cancellation is the entry's `cancelled_at`, not a member |
| settings_locked | boolean | Flips to true on first registration; freezes `LOCKED_FIELDS` (`src/lib/class-fields.ts`) |
| spot_broadcast_at | datetime, nullable | When the first-come-first-claimed broadcast last went out for the seat that is currently free (#220) |
| auto_cancel_decided_at | datetime, nullable | When the auto-cancel decision was made; set means never judged again |
| teacher_reminder_sent_at | datetime, nullable | Set when the teacher's reminder for this class is claimed, before it is delivered; a failed email leaves it set (at most once) |
| **Calculated** | | Populated after class ends |
| effective_teacher_rate | decimal, nullable | What the teacher actually earned for the class: `total_revenue − room_cost − vat_total`, written at completion (`teacherEarningsCents`). Below the minimum it is less than `min_rate`, and can be negative (#836) |
| total_students | int, nullable | Number of charged registrations at completion |
| total_revenue | decimal, nullable | Sum of the payments created at completion. A class below its minimum is priced on a pool padded to the minimum, and the padding seats bill no one, so this is less than `(room_cost + min_rate) × (1 + vat_percent / 100)` there (#836) |
| vat_total | decimal(10,2), nullable | The VAT contained in `total_revenue`: the sum of the class's payments' `vat_amount`, written at completion. A snapshot, like `total_revenue`: `Class_vat_total_snapshot_check` makes it null exactly when `total_revenue` is, and `Class_vat_total_nonnegative_check` keeps it `>= 0` |
| donation_total | decimal(10,2), nullable | What the teacher recorded for a donation class. NULL is not recorded, distinct from 0. Written only by `recordDonationTotal` (re-derive: `git grep -n donationTotal -- src ':!*.test.*'`); VAT is derived on read, never stored (#912) |
| substitute_paid_at | datetime, nullable | The teacher's private tick that the substitute's share of this class was settled (#986). Shown to nobody else. Cleared by a name write after completion (`setClassSubstitute`) and by a `recordDonationTotal` that changes the share, because the amount ticked off is then no longer the amount owed. A teacher's erasure clears the name and leaves the tick |
| **Timestamps** | | |
| created_at | datetime | |
| updated_at | datetime | |

The money and capacity columns above carry six `CHECK` constraints —
`20260924190000_class_economics_checks` — the same six as `ClassTemplate`
above. See Design Notes for what they enforce and why. `vat_percent` and
`vat_total` carry their own, in `20261013133630_class_vat`.

### StudioClass (simple tracking)

| Field | Type | Notes |
|---|---|---|
| **id** (PK) | uuid | |
| *calendar_entry_id* (FK) | → CalendarEntry, unique | Same arrangement as `Class` above (#327): the calendar identity, cancellation included, lives on the entry |
| kind | enum: regular, studio | Always `studio` here, pinned by a `CHECK`; half of the composite FK above |
| location | string | Free text (not linked to Room) |
| booking_url | string, nullable | Where a visitor books this studio class, shown in the shared schedule (#916). `StudioClassTemplate.booking_url` is the same column on the template, stamped onto generated classes |
| student_count | int, nullable | |
| currency | enum `Currency`, not null | Snapshot of the teacher's currency, stamped by every writer; `hourly_rate` is denominated in it. Frozen once the entry's date is before the teacher's today (the income-record rule) — `studio_class_currency_frozen_guard` is the database's coarser version, with a one-day margin because a trigger cannot read the teacher's timezone; a currency switch relabels today-or-later rows |
| hourly_rate | decimal | Teacher's rate at this studio |
| **Timestamps** | | |
| created_at | datetime | |
| updated_at | datetime | |

No pricing engine. No individual registration. No link to Room or Student. No `status`. This is income tracking for classes the teacher gives at someone else's studio; the calendar half is the entry above.

`StudioClassTemplate` holds the economics a generated studio class is stamped from: `location`, `hourly_rate` and `booking_url` (#916). `booking_url` is copied onto each class when the generator creates it, so editing it on the template reaches only classes generated afterwards, like every other template field (Class Lifecycle, "A template is a stamp, not a live link").

---

## Bookings

### Registration (student ↔ class)

| Field | Type | Notes |
|---|---|---|
| **id** (PK) | uuid | |
| *class_id* (FK) | → Class | |
| *student_id* (FK) | → Student | |
| status | enum | `registered` → `attended` / `no_show` / `cancelled` (or `late_cancel`, written by the student's own late cancel); `late_cancel` is reachable by a teacher's write only as a return from `attended` / `no_show` (see Attendance writes below) |
| is_walk_in | boolean, default false | Added by teacher during class |
| tier_at_booking | int (1-5) | Snapshot of student's tier at booking time. Used for pricing. Also serves as income history. |
| **Calculated** | | Populated after class ends |
| price | decimal, nullable | Actual amount this student pays |
| tier_ratio | decimal, nullable | Multiplier applied to this tier |
| **Timestamps** | | |
| registered_at | datetime | When the current booking was made. Reset when an earlier booking's row is reused for a new booking, so a rebooked student sorts as booked then |
| cancelled_at | datetime, nullable | |
| late_cancelled_at | datetime, nullable | Set by a student's late cancel and never cleared. A booking that carries it gets no auto-promotion free-cancel grace, so rejoining the waitlist after a late cancel is a change of mind, not a way out of the charge (`freeCancelUntilFor`, `src/lib/cancel-deadline.ts`). The teacher's attendance edit (`PUT /api/registrations/[id]`) may return a booking to `late_cancel` only when it carries this stamp |
| class_reminder_sent_at | datetime, nullable | Set when this booking's reminder is claimed, before it is delivered; a failed email leaves it set (at most once). Cleared when an earlier booking's row is reused for a new booking |
| donation_invited_at | datetime, nullable | When this booking was invited to give. Set once, never cleared (#912) |
| donation_prompt_hidden_at | datetime, nullable | When the student hid the giving prompt. Records only that it was hidden; deliberately not "I gave". `Registration_donation_hidden_requires_invited_check` refuses a hide without an invitation (#912) |
| updated_at | datetime | |

**Attendance writes (#766).** `PUT /api/registrations/[id]` records `attended`,
`no_show` or `late_cancel` under three time and origin rules, each tested in
`src/app/api/registrations/[id]/route.test.ts`:

- *Clock gate.* Before `checkinOpensAt(start)` (`CHECKIN_OPENS_MINUTES` before
  the class starts, `src/lib/finish-window.ts`) every attendance write answers
  409 `CLASS_NOT_STARTED`, whatever the row holds. The gate is the first answer,
  so a cancelled class and a row already holding the requested status answer it
  too until the window opens. An unreadable start refuses as well. The class page
  shows check-in from the same instant (`classPageClock`), so it offers what the
  server accepts.
- *`late_cancel` is a restoration.* It is accepted only on a booking that was
  once late-cancelled (`cancelled_at` set, status not `cancelled`), so a teacher
  cannot turn a live booking into a charged cancellation. A write that violates
  it answers 409 `ILLEGAL_TRANSITION`. Re-booking clears `cancelled_at`.
- *Self-booking cutoff.* A student can book only until the class starts; a
  teacher's roster add after the start is a walk-in.

**A booking that meets its student's erasure at the `Student` row is refused
if the erasure took the row first (#625).** `POST /api/registrations` and
`deleteStudentAccount` serialise on that row, for the student's own booking
and the teacher's roster add alike.

A booking that finds the profile erased writes nothing and answers 409
`STUDENT_ERASED`. A teacher sees `This student's account no longer exists.` A
student sees `This account has been deleted.` only when their request raced
the erasure. A self-booking made after the erasure committed never gets that
far: the erasure removed its session, so the request is answered 401 —
unless the account's live teacher profile kept the session, in which case it
survives but no longer resolves a student, and the request is answered 403
`Student access required`.

A booking that takes the row first commits, and the erasure then handles what
it wrote. If the class is still open and not cancelled, the erasure cancels
the registration and hands the freed seat to the waitlist hook, which promotes
the next student or broadcasts the seat unless the waitlist is frozen. A
teacher's walk-in into an `in_progress` class stays `registered`, as the
erasure keeps every in-progress registration. The erasure also deletes the
roster link and any waitlist entry the booking resolved. Among what it does
not undo is `resolveInvitationOnLink`'s work: a `TeacherBlock` it cleared stays
cleared, and an `Invitation` it resolved keeps its status, with its identity
anonymised.

The mechanism is `docs/lock-order.md`, "The `Student` row is the erasure's
gate".

### WaitlistEntry (overflow)

| Field | Type | Notes |
|---|---|---|
| **id** (PK) | uuid | |
| *class_id* (FK) | → Class | |
| *student_id* (FK) | → Student | |
| position | int | Queue order |
| status | enum | waiting → promoted / claimed / expired / removed |
| promoted_at | datetime, nullable | |
| *registration_id* (FK) | → Registration, nullable | Created when student is promoted or claimed |
| **Timestamps** | | |
| created_at | datetime | |
| updated_at | datetime | |

Hybrid waitlist promotion, anchored on class start (#236): until 1 hour before start, students are auto-promoted in queue order; in the final hour before start, it switches to first-come-first-claimed for any remaining spots; from start, the queue is frozen. An auto-promoted student can cancel free until the later of the cancel deadline and 15 minutes after promotion (`freeCancelUntil`, `src/lib/cancel-deadline.ts`), unless that booking was late-cancelled before: it then stays charged (`Registration.lateCancelledAt`, `keepsPromotionGrace`) — a claimed spot gets no grace: the claim is the student's own act, and it always lands past the cancel deadline, so it is charged.

**Retention (#238):** an entry that never became a registration is deleted once
its class is terminal (`completed`/`cancelled`) and more than 365 days past its
`date`. "Never became a registration" is TWO clauses the sweep treats as
co-equal: `registration_id IS NULL` **and** a status outside
`FULFILLED_WAITLIST_STATUSES` (`promoted`, `claimed`). No writer can make the
two disagree, but deleting is irreversible, so their intersection is taken —
if they ever disagree, the row survives.

An entry that did become a registration is kept because the FK to
`Registration` makes it bookkeeping. That argument stands on the FK alone: a
`Payment` is created only by `completeClass`, so a fulfilled entry on a
**cancelled** class has a `Registration` and no `Payment`.
Swept daily by `reapClosedWaitlistEntries` (`services/waitlist-retention.ts`).

**`WaitlistEntry_waiting_position_key` (#183):** a hand-authored partial unique
index on `(classId, position) WHERE status = 'waiting'` — Prisma cannot express
the predicate, so the migration is raw SQL and the model carries a `///`
docblock naming it instead of a schema attribute. Immediate, not deferred:
every writer that touches a class's waiting positions does so under that
class's row lock, and each either renumbers downward (`reorderWaitingEntries`,
ascending by current position — read as `1..n`, the i-th of the class's
distinct positive positions is already ≥ i, so overwriting it with `i` in
ascending order never collides with a row the loop has not reached yet) or
appends at `max(position) + 1` (`addToWaitlist`). No writer ever produces a
transient duplicate, so nothing needs deferring to end-of-transaction. A
deferrable alternative exists — Postgres 16 accepts a partial `EXCLUDE USING
btree (...) WHERE (...) DEFERRABLE` — but a partial *unique index* cannot be
promoted to a constraint and so can never be made deferrable; that `EXCLUDE`
form would have been the only way to defer, and the immediate case above is
why reaching for it was unnecessary. Gaps are legal: a gap in the waiting
sequence still preserves promotion order, and gap-freedom is a cross-row
property no single-row constraint can express. The migration renumbers
existing `waiting` rows to `1..n` per class, ordered by `(position, createdAt,
id)`, before creating the index, and announces the affected count via `RAISE
NOTICE` so a repair on production data does not pass silently. It first takes
`SHARE ROW EXCLUSIVE` on the table, because the deploy keeps the old app
running while `migrate` runs, and an old-app queue write landing between the
renumber and the index build could fail the index with `23505` or deadlock
against the renumber — a failed deploy either way. Spiked before being
written (measured 2026-09-16 for #183): with an equivalent index applied by
hand, the unit tier (2095 tests) and the integration tier (711) passed with
zero violations, and a mutation forcing `addToWaitlist`'s `nextPosition` to
always be `1` failed 5 tests with `P2002` on `['classId', 'position']`.

**A join that races its own student's erasure is refused (#183).** The erasure
wins: `addToWaitlist` and `deleteStudentAccount` serialise on the `Student`
row, and a join that finds the profile erased — whether it waited for the
erasure or arrived after it — writes nothing and throws `WaitlistJoinError`
with reason `student_erased`, which `POST /api/waitlist` answers with 409. A
join that takes the row first commits, and the erasure then deletes the entry
and the roster link it wrote. It does not undo the rest of the join:
`resolveInvitationOnLink` may have cleared a `TeacherBlock` and resolved an
`Invitation`, and the erasure recreates no block and anonymises that
invitation's identity without reverting its status.
Refusal was chosen over the two alternatives. Deleting and re-scanning at the
end of the erasure would take class locks after the erasure's own writes —
`Class` after the rows below it in `docs/lock-order.md`'s order — and still
could not see a join that had not committed yet.
Accepting the join would leave an entry and a roster link for an erased
profile, and `promoteNext` could later turn that entry into a registration.
The mechanism — lock modes, order, and which writers are not gated yet — is
`docs/lock-order.md`, "The `Student` row is the erasure's gate".

---

## Payments

### Payment (per registration)

| Field | Type | Notes |
|---|---|---|
| **id** (PK) | uuid | |
| *registration_id* (FK) | → Registration | |
| amount | decimal | In the currency of the registration's class (`Class.currency`); the row carries no currency of its own, because `completeClass` writes it after that class is already frozen. Includes the VAT |
| vat_amount | decimal(10,2), default 0 | The VAT contained in `amount`, written at completion; `Payment_vat_amount_range_check`: `0 <= vat_amount <= amount` |
| status | enum | pending → paid / overdue / not_charged; paid and not_charged both reopen to pending |
| method | string, nullable | What settled it, typed in code as `PaidMethod` (`manual` or `mollie`) when written. `manual` is the teacher's mark; `mollie` is a settled Mollie attempt, whose specific method (`ideal`, `creditcard`, …) is on the `ProcessorPayment`. A repeated webhook for the same attempt is `unchanged` in `decideSync`; `markPaymentPaid`'s same-method `unchanged` is the second line of defence |
| reminder_sent_at | datetime, nullable | Stamped by every reminder, automatic or manual, and by the teacher's "Not received" notice; the overdue-reminder sweep dedupes on it |
| student_reported_at | datetime, nullable | The student's "I've sent it" claim on a Level 1 payment (#898). Set by `reportPaymentSent`, cleared by the student (`withdrawPaymentReport`), by the teacher's "Not received" (`rejectPaymentReport`), and by waiving the payment (`markPaymentNotCharged`, the student-archive waive). It displays as a standing claim only while the payment is outstanding; a paid row keeps it as the student's half of the record. See the note below |
| **Timestamps** | | |
| created_at | datetime | |
| paid_at | datetime, nullable | |
| not_charged_at | datetime, nullable | Set when the teacher waives the payment (grace policy) |
| updated_at | datetime | |

Level 1: teacher marks payment as received manually (cash, bank transfer). Level 2: a Mollie attempt (`ProcessorPayment`, below) settles it, through a webhook or the student's return from Mollie, and a refund can send it back. Failed payment retry policy is an open question for Level 2.

`student_reported_at` is a claim, not a status: it never makes a payment `paid`, only the teacher's confirmation does, and a row with a standing claim stays `pending` or `overdue` (`OUTSTANDING_STATUSES`). `POST` and `DELETE /api/payments/[id]/sent` set and clear it for the student who owns the registration (`reportPaymentSent`, `withdrawPaymentReport`), answering with the student's view of the row (`StudentPaymentView`, `src/app/api/payments/[id]/shared.ts`), never the reminder stamp; no pause check, since a claim moves no money. `POST /api/payments/[id]/not-received` is the teacher's door (`rejectPaymentReport`): in one transaction it clears the claim, stamps `reminder_sent_at` and sends the student one `reminder` notification ("Payment not seen yet"); a paused teacher is refused `PAYMENTS_PAUSED` and the write rolls back. `markPaymentNotCharged` and the student-archive waive clear the claim; `markPaymentPaid` and `reopenPayment` leave it. A standing claim silences the automatic overdue reminder (`readDuePayments` and its stamp swap in `sendPaymentReminders`) and `resumePayments`'s reminder; a manual reminder is still the teacher's to send. `markOverduePayments` ignores the claim, so a claimed payment still goes overdue. Erasure keeps the column with the payment.

`not_charged` is the grace-policy waiver (`docs/product-concept.md` §3): the teacher marks a post-completion payment as not collected, for the same class of case this app has no other exception mechanism for (a genuine emergency, lenience). It is post-completion only — early cancellation already produces no `Payment` row at all, since `completeClass` is the only place one is created.

**A refund is the one way `paid` becomes `not_charged` (#896, spec Decisions 8 and 9).** `markPaymentNotCharged` still refuses a paid payment. `completeRefund` (`src/services/processor-attempts.ts`) writes the transition, in the transaction that records a Mollie refund as `refunded`, when the teacher chose *refund and waive*; *refund and ask again* writes `paid → pending` through `reopenInTransaction` instead. The choice is stored on the refund (`ProcessorRefund.outcome`) and applies only once Mollie reports the refund `refunded`, so the payment stays `paid` while it is queued, pending or processing. A refund of a duplicate attempt (a second payment of an already-settled `Payment`) has no outcome and changes no `Payment`.

**A payment Mollie settled cannot be reopened by hand while it can be refunded (Decision 17).** While an attempt with `settledPayment` exists that fair.yoga can still refund through — its connection exists and its grant is not revoked (`canRefundThroughGrant`, `src/lib/processor-liveness.ts`, which both `reopenPayment` and the teacher's payment rows read) — `reopenPayment` answers 409 `PAYMENT_SETTLED_BY_PROCESSOR`: the webhook proved the money arrived, so "Mark unpaid" would make the record say unpaid while the money sits in the teacher's balance and chase a student who paid. A refund is how it leaves `paid`; a completing "ask again" refund leaves out only the attempt it refunded from that check. Once the settling attempt's grant is revoked, or its connection is gone with an erased teacher, "Mark unpaid" returns and a refund answers 409 `PROCESSOR_NOT_CONNECTED`. Two events release the settling attempt while its grant holds: a chargeback (once Mollie reports `amountChargedBack > 0` on it, the attempt records `chargedBackAt` and stops settling the payment; a charged-back attempt cannot be refunded), and refunds made in Mollie's own dashboard that together cover the attempt's amount (the payment stays `paid`, the release is logged at info). Either way "Mark unpaid" returns.

### ProcessorConnection (a teacher's Mollie account, #896)

| Field | Type | Notes |
|---|---|---|
| **id** (PK) | uuid | |
| *teacher_id* (FK) | → Teacher, unique, `onDelete: Cascade` | One connection per teacher. Reconnecting after a disconnect rewrites the row |
| processor | enum `ProcessorType` (`mollie`, `stripe`) | Only `mollie` is written today |
| organization_id | string | Mollie's `org_…` id from `/v2/organizations/me`; the token response carries no ids |
| profile_id | string, nullable | The Mollie profile payments are created under; null while the teacher still has to choose one |
| access_token, refresh_token | bytes, nullable | Ciphertexts (`sealToken`; `docs/technical-architecture.md`, Processor token cipher). Both present exactly when `revoked_at IS NULL` (a `CHECK`) |
| access_token_expires_at | datetime, nullable | Mollie access tokens live 60 minutes; a read refreshes before use |
| scopes | string[] | What the grant holds; every scope the feature uses is requested at connect |
| testmode | boolean | Whether the grant is a test-mode one |
| connected_at | datetime | |
| disconnected_at | datetime, nullable | Set by a teacher's disconnect, or by a refresh answered `invalid_grant` (only while the row still holds the refresh token that was refused) |
| revoke_after | datetime, nullable | When the tokens of a disconnected row may next be revoked at Mollie: set by the disconnect to the latest expiry among its unexpired `open`, `pending` or `authorized` attempts (or then), and moved a day on each time the revoke finds an attempt still `open`, `pending` or `authorized` or a refund still live, since their webhooks need the token; from 30 days after the disconnect the grant is revoked regardless (`revokeDueConnection`) |
| revoked_at | datetime, nullable | Set when the tokens were revoked and nulled. `revoked_at` and `revoke_after` are set only on a disconnected row (a `CHECK`) |

**Live** is `disconnected_at IS NULL AND profile_id IS NOT NULL` (`livePayoutIdentity`, `src/lib/processor-liveness.ts`); a row with no profile is mid-connect and offers nothing. A live connection takes payments only while its grant also holds every requested scope (`takesMolliePayments`, same module), and only on a server running in the mode it was made in (`takesMolliePaymentsIn`, same module): a test-mode connection takes none once the server runs live, and the reverse, until a reconnect. The payout identity is the live connection's (organization, profile) pair, and each time it becomes a new pair a `PayoutChangeEvent` of kind `processor_connected` or `processor_changed` is written (`processor_disconnected` on a disconnect of a row that had a live identity, and on a refresh answered `invalid_grant` that newly disconnects a row that had one), with the masked organization id and the profile's name as before and after.

### OAuthState (a connect in flight, #896)

| Field | Type | Notes |
|---|---|---|
| **id** (PK) | uuid | |
| state_hash | string, unique | `hashToken` of 32 random bytes; the raw value travels only in the OAuth `state` parameter |
| *teacher_id* (FK) | → Teacher, `onDelete: Cascade` | |
| *session_id* (FK) | → Session, `onDelete: Cascade` | The callback must arrive on the session that started the connect |
| expires_at | datetime | 10 minutes after creation |
| created_at | datetime | |

Single use: the callback deletes the row as it consumes it, and the daily auth cleanup (`src/services/auth-cleanup.ts`) deletes expired ones.

### ProcessorPayment (one attempt to pay through Mollie, #896)

| Field | Type | Notes |
|---|---|---|
| **id** (PK) | uuid | |
| *payment_id* (FK) | → Payment, `onDelete: Cascade`, indexed | A payment may have several attempts: one per tap the student makes, reused while an open one still fits |
| *connection_id* (FK) | → ProcessorConnection, nullable, `onDelete: SetNull`, indexed | Null once the connection is deleted (teacher erasure deletes it last); the attempt then cannot be fetched and a webhook for it answers 200 |
| processor_payment_id | string, unique | Mollie's `tr_…` id |
| profile_id | string | The profile the payment was created under; a reuse requires the connection's current profile |
| testmode | boolean | |
| method | string | The Mollie method id. A string rather than the allowlist type, so a stored row stays readable after its method leaves the allowlist |
| status | enum `ProcessorPaymentStatus` | Mollie's own set: `open`, `pending`, `authorized`, `paid`, `canceled`, `expired`, `failed` |
| amount, currency | decimal(10,2), enum `Currency` | A snapshot of what Mollie was asked to charge, so no later currency switch relabels it |
| checkout_url | string, nullable | |
| expires_at, paid_at | datetime, nullable | |
| settled_payment | boolean, default false | True on at most one attempt per `Payment` (partial unique index `WHERE settled_payment`): the one whose webhook or student's return moved the `Payment` to `paid`. Cleared by a refund's outcome, by a chargeback, and by dashboard refunds that cover the attempt |
| charged_back_at | datetime, nullable | Stamped when Mollie reports `amountChargedBack > 0` on the attempt |
| created_at, updated_at | datetime | |

### ProcessorRefund (a full refund of one attempt, #896)

| Field | Type | Notes |
|---|---|---|
| **id** (PK) | uuid | |
| *attempt_id* (FK) | → ProcessorPayment, `onDelete: Cascade`, indexed | |
| processor_refund_id | string, nullable, unique | Mollie's `re_…` id; null while the intent is recorded but Mollie has not answered. An intent older than `ADOPT_AFTER_MS` (`src/services/refund-adoption.ts`) is resolved by adoption: the matching refund Mollie lists takes the id, and with none the intent is withdrawn (spec §6) |
| amount | decimal(10,2) | The attempt's full amount: no partial refunds |
| status | enum `ProcessorRefundStatus` | Mollie's: `queued`, `pending`, `processing`, `refunded`, `failed`, `canceled` |
| outcome | enum `RefundOutcome`, nullable | `waived` or `reopened` for a refund of the settling attempt (the teacher's choice, applied when the refund reaches `refunded`); null for a duplicate |
| requested_at, updated_at | datetime | |

At most one live refund exists per attempt — neither `failed` nor `canceled` (`ProcessorRefund_one_live_per_attempt`, the statuses `refundEndedAtMollie` names in `src/lib/processor-refund-status.ts`) — so a second click cannot refund twice. A student's export carries each payment's attempts with their refunds' amounts and statuses; a teacher's carries their connection without its tokens (`src/services/gdpr.ts`).

---

## Communication

### Notification (inbox item)

| Field | Type | Notes |
|---|---|---|
| **id** (PK) | uuid | |
| recipient_type | enum: teacher, student | Polymorphic — both share inbox infrastructure |
| *recipient_id* (FK) | → Teacher or Student | |
| type | string | See types below |
| title | string | |
| body | text | |
| *related_class_id* (FK) | → Class, nullable | |
| is_read | boolean, default false | |
| email_sent | boolean, default false | True once no fallback email may be sent for this row: set by the fallback when it claims the row for a send (cleared again if the send fails) or marks it without sending (an opted-out or missing recipient). A dry run claims the row, and `sendEmail` dry-runs it. It is written true at creation for every `class_reminder` row, whose email (if its channel has one) the class-reminder sweep sends directly |
| push_handled_at | datetime, nullable, indexed with `created_at` (#724) | Stamped by the `push-dispatch` sweep before any send: by its retire step, for a row already past the 15-minute push cutoff, or by the claim that takes the row for sending. Never cleared, so a push is never retried, whatever the send's outcome. Independent of `email_sent`: the two channels are claimed and decided separately, and neither reads the other. Never read by email or the inbox. |
| created_at | datetime | |
| updated_at | datetime | |

Notification types: the members of the `NotificationType` enum (`prisma/schema.prisma`).

`video_link_updated` (#911) is sent to students with a live registration when a class's `video_url` becomes a new non-null value, from null or from another link; clearing it sends nothing; the inbox row never carries the link, the email renders the current one at send time — `docs/superpowers/specs/2026-10-25-online-classes-design.md`.

`substitute_changed` (#986) is sent to students with a live registration or a waiting place when a class's `substitute_name` is set, changed or cleared before the class starts. It is essential and emailed on the first sweep; its push group is `classChanges` and it links to `/bookings`. The row never carries the name: the email reads the entry's current one when it is sent (`substituteNameForEmail`).

`donation_invitation` (#912) is student-only and optional (not in `ESSENTIAL_NOTIFICATION_TYPES`, so a student who opted out of optional messages is not emailed it). Retention is 30 days, its push group is `payments` (the lock screen shows the fixed line, never the body), and it links to `/bookings/{classId}/give`. Its body carries no amount, IBAN, QR or payment link. The teacher's completion notice for a donation class is a `payment_request`.

Rows are deleted by the daily `daily-cleanup` job once older than their type's retention period; the periods live in `NOTIFICATION_RETENTION_DAYS` (`src/lib/notification-retention.ts`) — `spot_available`, `spot_taken` and `donation_invitation` keep 30 days, every other type keeps 365, and read state has no bearing on when a row is reaped. Deleting is safe because a notification row is the message about an event, never that event's record: the domain row the notification is about holds the record (for example `Payment`, `Registration`, `Invitation`, or the class's calendar entry), and no code reads a notification once it has aged out. There is no index on `createdAt`: the sweep's batch read filters on `(type, createdAt)`, which no index covers, so each daily run reads the table in full once for each retention period (the last, short batch of each period is a full scan), accepted because it runs once a day and the table stays bounded to about a year of rows, against an index maintained on every insert into the app's highest-write table.

The inbox pages (`/inbox`, `/updates`) and `GET /api/notifications` read through one service, `listNotificationPage` (`src/services/notifications.ts`): newest first, `createdAt desc, id desc`, in keyset pages of `NOTIFICATION_PAGE_SIZE` (`src/lib/notification-paging.ts`). The id breaks ties between rows created in the same instant, which lets a page boundary fall inside a batch insert without repeating or dropping a row; a cursor is the last row's `(createdAt, id)`, so rows arriving at the head while a reader scrolls never shift what comes next. The read filters on `(recipientType, recipientId)`, the prefix of the existing `(recipientType, recipientId, isRead)` index, and sorts within the rows of the recipients it names (the pages name one; `GET /api/notifications`, absent `recipientType`, names the account's whole set); there is no index on `createdAt`, for the write-cost reason above.

Delivery: in-app notification (real-time), in-app inbox (retained per type), email (fallback for unread) and web push (to devices the person turned on, decided independently of email) — the layers are set out in CLAUDE.md, Communication.

### Announcement (teacher → students)

| Field | Type | Notes |
|---|---|---|
| **id** (PK) | uuid | |
| *teacher_id* (FK) | → Teacher | |
| *class_id* (FK) | → Class, nullable, `ON DELETE SET NULL` | Whether the send was scoped to a class: set = that class's registrants; null = not class-scoped (teacher-wide or a custom selection), or the class has since been deleted. Who was notified is `audience_student_ids`, not this column |
| message | text | |
| recipient_count | int | Snapshot of how many this send notified; not changed by a later erasure |
| sent_at | datetime | |
| audience_student_ids | text[], default {} | The students this send notified (sorted). What per-recipient dedupe reads; `deleteStudentAccount` removes an erased student's id from the rows that exist when it runs; a send in flight can still write one back (`docs/lock-order.md`, "`Announcement` rows: the audience scrub (#48)") |

When sent, creates one Notification per recipient not already told the same message by this teacher inside the dedupe window. Three audiences: class-scoped (that class's non-cancelled registrants), teacher-wide (every student with a non-cancelled registration in one of this teacher's classes, skipping any student this teacher has archived — TeacherStudent), or a custom selection. All three skip erased students and students who set `receive_comms` false for this teacher. An erased profile keeps its past registrations, so the audience reads exclude `Student.deletedAt` explicitly.

A custom audience is a selection from the teacher-wide audience, never wider.

### DegradationEvent (operator-facing fallbacks, #157)

| Field | Type | Notes |
|---|---|---|
| **code** (PK) | text | A key of `DEGRADATION_CODES` (`src/lib/degradation-codes.ts`). One row per code, not per occurrence; a code retired from the registry keeps its row |
| occurrences | int, default 1 | Approximate: occurrences held in memory when the process exits are lost. `CHECK (occurrences > 0)` |
| first_seen_at | datetime | |
| last_seen_at | datetime | When the latest recorded occurrence happened |
| last_notified_at | datetime, nullable | Null until the operator has been emailed. Takes the `last_seen_at` value the digest read, never the clock; a row is due while it is null or older than `last_seen_at` |
| sample | json | The latest occurrence's context, filtered to the code's allowlisted keys: ids, enums, numbers and IANA zone strings |

No foreign keys, and no personal data by construction: the allowlist admits ids and enums, never a value a person typed. Not a node in `docs/lock-order.md`: the only writes are a single-statement `upsert` and the digest's single-row conditional `updateMany`, and no transaction holds this row together with another. The mechanism is `docs/technical-architecture.md` (Cron Jobs → Degradation events).

---

## Relationships

- Account → has one Teacher (optional)
- Account → has one Student (optional)
- Teacher → has many TeacherRooms
- Teacher → has many TeacherBankAccounts (at most one per currency)
- Teacher → has at most one ProcessorConnection; ProcessorConnection → has many ProcessorPayments
- Teacher → has many OAuthStates
- Payment → has many ProcessorPayments (Mollie attempts); ProcessorPayment → has many ProcessorRefunds
- Teacher → has many PayoutChangeEvents; each event has many PayoutPauseTokens
- Teacher → has many ScheduleRules
- ScheduleRule → has one ClassTemplate (kind: regular) or one StudioClassTemplate (kind: studio)
- Teacher → has many CalendarEntries
- CalendarEntry → has one Class (kind: regular) or one StudioClass (kind: studio)
- ScheduleRule → has many CalendarEntries (generated instances), unique per date
- Teacher → has many Announcements
- Room → has many TeacherRooms
- TeacherRoom → has many Classes
- Class → has many Registrations
- Class → has many WaitlistEntries
- Student → has many Registrations
- Student → has many StudentPrivacy records (one per teacher)
- Teacher ↔ Student → at most one TeacherStudent link per pair
- Teacher → has many Invitations
- Teacher → has many TeacherBlocks
- Registration → has one Payment
- WaitlistEntry → has one Registration (when promoted)
- Announcement → creates many Notifications

---

## Design Notes

- **A `Teacher` hard-delete cascades through `ScheduleRule`, not directly to `ClassTemplate`/`StudioClassTemplate`** (#298) — one hop further out than `TeacherRoom`, whose `ClassTemplate_teacherRoomId_roomArchived_fkey` is `ON DELETE RESTRICT`. Measured in a rolled-back transaction against the real constraints: a single `DELETE FROM "Teacher"` still succeeds cleanly and every dependent row goes, because PostgreSQL defers a `NOT DEFERRABLE` foreign-key check to the end of the enclosing statement, and by then the sibling `ON DELETE CASCADE` from `Teacher` through `ScheduleRule` has already removed the `ClassTemplate`/`StudioClassTemplate` row the RESTRICT check would otherwise block on. That deferral is a property of one statement, not of the transaction: nothing in `src/` issues a hard `teacher.delete` today (erasure soft-deletes, per `deleteTeacherAccount`), but wherever tests tear a teacher down by hand across separate `deleteMany` calls, `scheduleRule.deleteMany` must run before `teacherRoom.deleteMany` — reversed, the `teacherRoom.deleteMany` hits the still-live `ClassTemplate`/`StudioClassTemplate` row and fails on `ClassTemplate_teacherRoomId_roomArchived_fkey`, measured the same way.
- **No production path deletes a `ClassTemplate` or `StudioClassTemplate` row** — archiving withdraws a template's future window and records what it withdrew (`archivedAt`/`withdrawnCount` on the rule), and a delete would destroy that record; `deleteTeacherAccount` archives rather than deletes for the same reason. The consequence lives one model out: `ScheduleRule` carries no foreign key back to either child, so a child deleted out from under an open transaction would leave an orphaned rule row that either shared compare-and-swap would still match — the archive's and the pause/resume's, `archiveOrUnarchiveRule` and `pauseOrResumeRule` (`rule-lifecycle.ts`), each serving both template families. That is why each of those takes the child row `FOR UPDATE` first and checks the returned row count rather than discarding it, and why `claimTemplateForGeneration` (`class-generator.ts`) may follow its lock with `findUniqueOrThrow`. Re-derive rather than trusting this sentence — `grep -rnE '(classTemplate|studioClassTemplate)\.(delete|deleteMany)\(' src --include='*.ts' | grep -v '\.test\.'` — no hits today; a first hit is the signal to revisit every site named here.
- **tier_at_booking** on Registration captures the student's income tier at the moment they booked. The student's global tier on the Student table can change anytime, but pricing uses the tier at booking time. This also serves as income history — no separate tracking table needed.
- **Currency lives where it can be frozen** (#758). A row carries its own `currency` only if it can be frozen while the teacher's currency moves. Those rows are the models besides `Teacher` with a `currency` column — on 2026-10-06 `Class` and `StudioClass`; re-derive with `grep -nE '^\s+currency\s' prisma/schema.prisma` and the `model` each line sits in. A priced row that is always editable (a room's rental rate, a template's rates) would be relabelled by every switch anyway, so it reads `Teacher.currency`; `Registration.price` and `Payment.amount` read their `Class`. A sum across rows in different currencies is meaningless, so every cross-row total is grouped per currency (`src/lib/money-totals.ts`). The decision and the switch's steps: `docs/superpowers/specs/2026-10-06-multi-currency-design.md`.
- **settings_locked** on Class flips to true when the first Registration is created. After that, the economic fields (`ECONOMIC_FIELDS` in `src/lib/class-fields.ts`) and the entry's date and start_time are immutable — `LOCKED_FIELDS` in `src/lib/class-fields.ts` (#836). Duration, class type and description stay editable.
- **Terminal status is the second, wider freeze** (#247). Once a Class is `completed` or `cancelled`, `updateClass` refuses every field edit — the class, not a column list — and `PUT /api/classes/[id]` answers 409. It never lifts. The entry's schedule is additionally frozen in the database by `entry_frozen_schedule_guard`, because the waitlist retention sweep above deletes on a terminality-plus-date predicate and reads that column before it does; since #327 it covers `date`, `start_time` and `duration_minutes`, all three of which moved to `CalendarEntry` together. `entry_terminal_liveness_guard` freezes `cancelled_at` beside it, for regular entries only — a studio cancellation is reversible — and `entry_completion_marker_guard` makes `class_completed_at` write-once, which is what stops the freeze being walked around in two statements: every one of these is `BEFORE UPDATE OF <columns>` and `UPDATE OF` fires on a column's presence in the SET list, so a guard reading `OLD` is only as immovable as the columns its `OLD` depends on. All three are narrower than the service on purpose, so the two layers are not the same rule twice, and all three decide from the entry's own columns (`cancelled_at`, `class_completed_at`) rather than reaching back for `Class.status` — see `docs/lock-order.md` for why that direction matters.
- **WaitlistEntry** is a separate entity from Registration to cleanly model the hybrid promotion rules. When promoted, a new Registration is created and linked via registration_id.
- **StudioClass** is intentionally disconnected from Room and Student entities. It's a simple log entry for the teacher's calendar and income reporting.
- **Notification** uses a polymorphic recipient (teacher or student) so both user types share the same inbox infrastructure.
- **rental_rate** on TeacherRoom is private to each teacher — never exposed to other teachers using the same room.
- **Teacher timezones are stored under their current IANA name** (#258). V8 enumerates CLDR's identifiers, which never change once published; IANA renames. So `Intl.supportedValuesOf('timeZone')` and a browser's detected zone can spell one zone two ways (`Europe/Kiev`, `Europe/Kyiv`). Every schema that accepts the column — signup's detected zone (`POST /api/account/teacher-profile`) and the Settings save (`PUT /api/teachers/[id]`); re-derive with `grep -n "defaultTimezone:" src/lib/schemas.ts` — passes the value through `modernTimeZone` (`src/lib/iana-timezone.ts`), so the column and the Settings picker agree on one spelling for every zone the picker lists. A valid alias outside those renames (`CET`, `US/Eastern`) is stored as given and shown as its own option. The pairs are the renames, **not** tzdata's link targets: IANA also links a zone to another country's when their clocks have agreed since 1970, and following those would file Asmara under Nairobi, Pohnpei under Guadalcanal, Chuuk under Port Moresby and Atikokan under Panama. Measured 2026-09-26, Node v22.22.2 against tzdata `2026c`: V8's 418 zones and `zone.tab`'s 418 differ in 19 names each way, one-for-one, and those 19 are `MODERN_ZONE_NAMES`. The command below re-derives both name sets; that each pair names one zone is pinned by `src/lib/iana-timezone.test.ts`, which asserts `Intl` resolves both sides alike. Re-derive:

  ```sh
  node -e "
  const fs=require('fs');
  const tab=new Set(fs.readFileSync('/usr/share/zoneinfo/zone.tab','utf8').split('\n')
    .filter(l=>l&&!l.startsWith('#')).map(l=>l.split('\t')[2]));
  const v8=Intl.supportedValuesOf('timeZone');
  console.log(v8.filter(z=>!tab.has(z)));             // old spellings (the keys)
  console.log([...tab].filter(z=>!v8.includes(z)));   // current names (the values)
  "
  ```
- **Authentication** hangs off the Account entity: one Account per human owns the authenticated email, sessions, and passkeys. Teacher and Student are profiles optionally linked to it, each holding at most one LIVE profile per account — enforced by the partial unique indexes `Teacher_account_live_unique` and `Student_account_live_unique` (`ON ("accountId") WHERE "deletedAt" IS NULL`) — a dual-role person (a teacher who attends classes) has one account with both profiles. Student.account_id is nullable for an unclaimed Student, which only a walk-in creates (Invitation → Walk-ins); otherwise a CRM contact is an Invitation until accepted (#166), and accepting requires an already-signed-in account. An unclaimed row is claimed on first sign-in by `resolveOrClaimAccount` (`src/lib/auth/account.ts`) when no Account holds its address yet, or by an account adding the student hat (`api/account/student-profile`); the case neither reaches is unreachable today (Walk-ins, residual 4). Profile email fields are denormalized copies set at link time.
- **The `20260916165852_live_profile_unique_per_account` migration's own header cites `20260811202634_teacher_slot_unique_indexes` as its precedent for `prisma migrate diff` not seeing a partial index** — correction recorded here because the migration file is immutable. That precedent no longer holds as stated: `20260811202634` declared six partial indexes, and the four SLOT ones among them are gone — folded into `ScheduleRule_teacher_slot_excl` (#298) and `CalendarEntry_teacher_slot_excl` (#327), see `docs/lock-order.md`. The live precedent is `Room_private_identity_unique` (#196, updated in #260 to `lower(trim(...))` expression keys) — one of the two `Room` identity indexes that migration also created, neither of which has since been dropped or folded into anything else.
- **Both `accountId` columns lost their plain btree index when `Teacher_accountId_key`/`Student_accountId_key` were dropped for the partial indexes above.** `Teacher_account_live_unique`/`Student_account_live_unique` cover only `WHERE "deletedAt" IS NULL`, so a predicate on `accountId` without that clause seq-scans — including Postgres's own referential-integrity check when an `Account` row is hard-deleted. Production never hard-deletes an `Account`, and both `gdpr.ts` liveness reads carry the `deletedAt` filter, so the affected callers today are test teardowns and `prisma/seed.ts`.
- **Status indexes are plain, never partial** (#224). `WaitlistEntry_status_idx` and `Class_status_idx` are ordinary btree indexes on `status`, for the every-minute sweeps. Measured on `reconcileWaitlists`'s opening `groupBy` (`services/waitlist-reconciliation.ts`) and `autoCompleteClasses` (`services/class-transitions.ts`); `autoTransitionToInProgress` and `autoCancelClasses` also filter `Class.status` and were not measured against the new index. A partial index (`WHERE status = 'waiting'`) looks like the better shape and serves no Prisma query: Prisma binds every enum value as `CAST($1::text AS "WaitlistStatus")`, Postgres never folds that cast to a constant, and so the planner cannot prove a partial predicate — even with `enable_seqscan = off` and a forced custom plan, where the same query written with a literal uses the index. Only raw SQL that writes the literal (`withdrawWaitingEntriesForTeacher`'s `w.status = 'waiting'`, say) can reach a partial status index such as `WaitlistEntry_waiting_position_key`. Measured 2026-09-24 as the median of five `EXPLAIN (ANALYZE, BUFFERS)` runs of the SQL Prisma emitted, on synthetic data (6 classes/week/teacher, 4-week open horizon, 5% draft, 3% cancelled; full shape, the S/M/L table and the partial candidates in PR #675): at 500 teachers × 3 years the reconciliation `groupBy` went from 25.3 ms to 14.0 ms with the `WaitlistEntry` index alone and to 25.5 ms with both (the `Class` index tempts the planner into a hash join over every open row), while `autoCompleteClasses` went from 40.5 ms to 0.03 ms — both kept for the net saving. What the reconciliation join still costs, and no status index removes, is its `Class`/`CalendarEntry` side (at 5,000 teachers, one key probe of each per waiting entry). `src/services/status-indexes.test.ts` pins both definitions exactly. A fixture-tie hazard this index introduced for forced-plan probes is in `docs/lock-order.md` (equal keys).
- **Email is lowercase everywhere** (#170). Every email column carries a
  lowercase `CHECK` whose name ends in `_email_lowercase_check`. Re-derive the
  columns and the constraints rather than trusting a list:
  `grep -nE '^\s+[a-zA-Z]*[eE]mail\s+String' prisma/schema.prisma` and
  `grep -rhoE '"[A-Za-z]+_[a-zA-Z_]*email_lowercase_check"' prisma/migrations | sort -u`.
  `emailField` in `src/lib/schemas.ts`
  normalises everything arriving over HTTP; anything else (seed, GDPR
  anonymisation, psql) is rejected rather than rewritten. Before this, the plain
  btree unique keys under `en_US.utf8` made `Foo@x.com` and `foo@x.com` two
  distinct identities: sign-in silently missed, and signup could create a second
  Account for one human.
- **Invitation and TeacherBlock** (#166) exist because a teacher may not link a student unilaterally. `POST /api/students` creates only an Invitation; the TeacherStudent link forms when the invitee accepts it or books a class, or — the one exception — when the teacher walks them in at the door (Invitation → Walk-ins). Declining leaves the Invitation row itself as a tombstone against re-inviting, and both ways of saying no — declining, and unlinking after being linked — write a TeacherBlock as well, so the two "no" states are uniform. The two rows do different jobs: the Invitation row is what makes a re-invite answer DECLINED, the TeacherBlock is what makes one undeliverable, and only the block survives the subject's own erasure (#522 — see the TeacherBlock section above).
- **Room identity is case- and whitespace-insensitive** (#260). PostgreSQL expression indexes `Room_public_identity_unique` (on `(lower(trim(address)), lower(trim(floor)), lower(trim(roomName))) WHERE isPublic = true`) and `Room_private_identity_unique` (on `(createdById, lower(trim(address)), lower(trim(floor)), lower(trim(roomName))) WHERE isPublic = false`) enforce uniqueness without modifying teacher-entered text in the database. Client-side predicate `sameRoomIdentity` (`src/lib/room-identity.ts`) mirrors this normalization using `normalizeRoomField`, and route handlers recognise a collision on either by the index name (`isUniqueConflictOn`, `src/lib/unique-conflict.ts`), the one identity Postgres reports whole for an expression key.
- **`Class` and `ClassTemplate` each carry six economic `CHECK` constraints** (#221, `20260924190000_class_economics_checks`) — `_room_cost_check` (`roomCost >= 0`), `_min_students_range_check` (`minStudents BETWEEN 0 AND 200`), `_max_students_range_check` (`maxStudents BETWEEN 1 AND 200`), `_students_order_check` (`minStudents <= maxStudents`), `_rate_order_check` (`minRate <= targetRate`), `_room_subsidy_check` (`minRate >= -roomCost`). Re-derive rather than trusting this list: `grep -n "CHECK" prisma/migrations/*_class_economics_checks/migration.sql`.
  - **The `minStudents` floor is 0 in the database, 1 in Zod.** Zero breaks no arithmetic — `calculateEffectiveTeacherRate`'s clamps return early whenever `minStudents == maxStudents` and for every count once `minStudents > maxStudents`, so a zero minimum is never a divide-by-zero. "At least one student" is a product rule, not a data-integrity one, and Zod (`src/lib/schemas.ts`) keeps enforcing it on every request body; the database only rules out rows that are impossible outright. The gap between the two floors is not incidental: test fixtures that start inside the live auto-cancel sweep's window are created with `autoCancelDecidedAt` set, the state production gives a class opened past its check time, so the sweep never selects or locks them (`AutoCancelCheck` has no "never" value). They also write `minStudents: 0`, so an active count that dips to zero never reads as below minimum — a database floor of 1 would have broken every one of them. Re-derive the roster rather than trusting a name list:
    ```bash
    grep -rn "minStudents: 0" --include="*.test.ts" src tests \
      | grep -v 'class-economics-constraints.test.ts' \
      | grep -vE '^[^:]*:[0-9]+:[[:space:]]*(//|\*)' \
      | cut -d: -f1 | sort -u
    ```
  - **200 is duplicated from `MAX_CLASS_SIZE`** (`src/lib/schemas.ts`) into both range constraints' upper bound. The two must move together — `MAX_CLASS_SIZE`'s own docblock points back here.
  - **`economicsViolations`** (`src/lib/class-economics.ts`) and the three cross-field constraints (`_students_order_check`, `_rate_order_check`, `_room_subsidy_check`) state the same three rules — the function is what the update services check before writing, the database is the backstop for any writer that skips it (decision 3, `docs/superpowers/specs/2026-09-24-class-economic-invariants-design.md`).

- **`Class_format_shape` and `ClassTemplate_format_shape`** (#911, `20261025120932_online_class_format`) tie `format` to the columns it decides: `in_person` has a `teacher_room_id` and no `video_url`; `online` has no `teacher_room_id`, `room_cost = 0` and `room_archived = false`. An online row may have no `video_url` — a missing link is timing, nagged about in the UI, not shape. The two room foreign keys (`Class_teacherRoomId_roomArchived_fkey`, `ClassTemplate_teacherRoomId_roomArchived_fkey`) needed no change to allow a roomless row: both are `MATCH SIMPLE` (re-derive: `SELECT conname, confmatchtype FROM pg_constraint WHERE conname LIKE '%teacherRoomId_roomArchived_fkey'`, expect `s`), so a row with a NULL `teacher_room_id` is not checked against `TeacherRoom` at all. That leaves `room_archived` unconstrained by the key on such a row, which is why the shape CHECK pins it to `false`: `*_live_needs_open_room` then holds for every online row, whether live or not, without being rewritten. The room services (archive, delete, switch) find rows by `teacher_room_id` and so never see an online row; `src/lib/class-location.ts` holds the projections that turn a row into a location (`classLocation`, `publicClassLocation`); re-derive their callers: `grep -rn 'classLocation(\|publicClassLocation(' src | grep -v test`.

## Open Questions

- How to handle failed payments in Level 2? Retry policy? (parked for later)
