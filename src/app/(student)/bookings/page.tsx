import Link from 'next/link';
import { ListRow } from '@/components/ui/list-row';
import { prisma } from '@/lib/db';
import { getSession } from '@/lib/session';
import { redirectNonStudent } from '@/lib/student-guard';
import { StatusBadge, deriveBadgeVariant } from '@/components/ui/status-badge';
import { RegistrationProgress } from '@/components/ui/registration-progress';
import { EmptyState } from '@/components/ui/empty-state';
import { CancelBookingButton } from '@/components/student/cancel-booking-button';
import { StudentPushCard } from '@/components/student/push-card';
import { readVapidConfig } from '@/lib/push/config';
import { UpdatesStrip } from '@/components/student/updates-strip';
import { WaitlistEntryActions } from '@/components/student/waitlist-entry-actions';
import { ClassPriceLine } from '@/components/booking/price-range';
import { formatDayHeader, formatMoney } from '@/lib/format';
import {
  classLocation,
  locationLabel,
  JOIN_CLASS_LABEL,
  VIDEO_LINK_PENDING_COPY,
  type ClassLocation,
} from '@/lib/class-location';
import { timeToHHmm } from '@/lib/time-of-day';
import { substituteLabel } from '@/lib/substitute-copy';
import { canClaimSpot, cancelDeadlineInstant } from '@/services/waitlist';
import { freeCancelUntilFor } from '@/lib/cancel-deadline';
import { formatInstantInZone } from '@/lib/timezone';
import { PAY_NOW_LABEL, payPagePath, studentNotificationHref } from '@/lib/notification-links';
import {
  PAYMENTS_PAUSED_COPY,
  payGuidanceForTeacher,
  teacherPaymentSelect,
  type PayGuidance,
} from '@/lib/payment-methods';
import { configuredMollieMode } from '@/services/mollie-deps';
import { ACTIVE_REGISTRATION_STATUSES } from '@/lib/registration-status';
import { isOutstanding } from '@/lib/payment-status';
import { isClaimStanding, studentPaymentStateText } from '@/lib/payment-claim';
import { resolvePriceLine, type PriceLineViewer } from '@/lib/price-line';
import { readIncomeTier } from '@/lib/tiers.server';
import { isUpcomingRegistration } from '@/lib/booking-ledger';
import { CHARGED_STATUSES, TERMINAL_CLASS_STATUSES } from '@/services/class-lifecycle';
import { log } from '@/lib/log';
import { lateCancelNoteFor } from '@/lib/charge-note';
import { PaymentBreakdown } from '@/components/student/payment-breakdown';
import { resolveReportedPaymentBreakdown } from '@/lib/payment-breakdown.server';
import { DonationPrompt } from '@/components/student/donation-prompt';
import { showsDonationPrompt } from '@/lib/donation-prompt';

export const dynamic = 'force-dynamic';

// The student's home: upcoming bookings, waitlist spots, past classes with
// what to pay and where. No engagement tricks — a quiet ledger.
export default async function StudentBookingsPage() {
  const session = await getSession();
  if (!session?.studentId) redirectNonStudent(session);

  const [registrations, waitlistEntries, unreadNotifications, notificationCount, student] = await Promise.all([
    prisma.registration.findMany({
      where: { studentId: session.studentId, status: { not: 'cancelled' } },
      orderBy: { class: { calendarEntry: { date: 'desc' } } },
      include: {
        class: {
          include: {
            calendarEntry: {
              include: {
                teacher: {
                  select: {
                    firstName: true,
                    lastName: true,
                    pageSlug: true,
                    defaultTimezone: true,
                    // Includes every bank account; each class picks the one in its own currency below.
                    ...teacherPaymentSelect,
                  },
                },
              },
            },
            teacherRoom: { include: { room: true } },
            registrations: {
              where: { status: { in: [...CHARGED_STATUSES] } },
              select: { id: true, studentId: true, tierAtBooking: true, status: true },
            },
          },
        },
        payment: true,
        // Whether this booking's seat came from an auto-promotion, and when
        // — the input `freeCancelUntilFor` needs to grant the #236 grace.
        waitlistEntry: { select: { status: true, promotedAt: true } },
      },
    }),
    prisma.waitlistEntry.findMany({
      // #199. The entry's own status is not enough on its own: `closeQueueOnStart`
      // (#216) now closes the queue the moment a class leaves `open` by
      // starting, but this predicate still earns its place — it guards
      // pre-existing rows from before #216 shipped, and it is belt-and-braces
      // against any future path that moves a class out of `open` without
      // going through the three call sites #216 covers. Positive, not
      // `not: 'cancelled'` — `open` is the predicate `addToWaitlist`,
      // `promoteNext`, `claimSpot` and `handleSpotFreed` all already require,
      // and a negative predicate would need extending for every terminal
      // state added later.
      //
      // `open` covers a full class: CLAUDE.md describes the lifecycle as
      // `open → full → in_progress`, but `ClassStatus` has no `full` — a class
      // at `maxStudents` is still `open`, and fullness is derived from counts
      // (`status-badge.tsx`). This predicate therefore hides no legitimate
      // queue, which is the one thing it would be fatal to get wrong: a queue
      // only forms once a class fills.
      //
      // One guard deliberately does NOT require `open`, and hiding the row
      // here is now the second of two defences rather than the only one.
      // `removeFromWaitlist` scopes its write to `status: 'waiting'`, so a
      // DELETE sent from a stale render of this page — the class has since
      // started and `closeQueueOnStart` has already flipped the row to
      // `expired` — is refused as `NOT_WAITING` rather than overwriting it to
      // `removed`, which would turn "never got in" into "withdrew". This
      // predicate keeps the stale click from being offered; that guard is what
      // makes it harmless when it happens anyway. The route answers it with a
      // 409 `WAITLIST_ENTRY_INACTIVE` whose message asks the student to
      // refresh, rather than claiming the entry does not exist.
      //
      // `cancelledAt: null` beside the class's status (#327): a cancelled
      // class keeps its `open` status, and a queue on a cancelled class is
      // exactly what this predicate exists to hide.
      where: {
        studentId: session.studentId,
        status: 'waiting',
        class: { status: 'open', calendarEntry: { cancelledAt: null } },
      },
      // Soonest class first.
      orderBy: [
        { class: { calendarEntry: { date: 'asc' } } },
        { class: { calendarEntry: { startTime: 'asc' } } },
      ],
      include: {
        class: {
          // A waitlist entry is not a booking: its class's link is not read (#911).
          omit: { videoUrl: true },
          include: {
            calendarEntry: {
              include: {
                teacher: {
                  select: {
                    firstName: true,
                    lastName: true,
                    pageSlug: true,
                    defaultTimezone: true,
                  },
                },
              },
            },
            registrations: {
              where: { status: { in: [...CHARGED_STATUSES] } },
              select: { id: true, studentId: true, tierAtBooking: true, status: true },
            },
          },
        },
      },
    }),
    prisma.notification.findMany({
      where: { recipientType: 'student', recipientId: session.studentId, isRead: false },
      // Id tie-breaker: announcements are batch-inserted with identical
      // timestamps and would otherwise shuffle between refreshes (008acbc).
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: 5,
      include: {
        relatedClass: {
          select: {
            id: true,
            status: true,
            format: true,
            calendarEntry: {
              select: { cancelledAt: true, teacher: { select: { pageSlug: true } } },
            },
          },
        },
      },
    }),
    prisma.notification.count({
      where: { recipientType: 'student', recipientId: session.studentId },
    }),
    prisma.student.findUnique({
      where: { id: session.studentId },
      select: { incomeTier: true, tierSelectedAt: true, dismissedPushCard: true },
    }),
  ]);

  // A hard-delete racing this page's own session validation — same
  // "no student to show this page to" outcome as the guard above.
  if (!student) {
    log.warn(
      { studentId: session.studentId },
      'session.studentId has no matching Student row; redirecting',
    );
    redirectNonStudent(session);
  }

  const viewer: PriceLineViewer = {
    studentId: session.studentId,
    tier: readIncomeTier(student.incomeTier, { studentId: session.studentId }),
    tierSelectedAt: student.tierSelectedAt,
  };

  // Same targets /updates uses — see `studentNotificationHref`.
  const updates = unreadNotifications.map((n) => ({
    id: n.id,
    title: n.title,
    body: n.body,
    createdAt: n.createdAt.toISOString(),
    href: studentNotificationHref(n),
  }));

  const now = new Date();
  const upcoming = registrations.filter((r) => isUpcomingRegistration(r.class, now));
  const past = registrations.filter((r) => !isUpcomingRegistration(r.class, now));

  return (
    <div>
      <div className="flex items-baseline justify-between gap-3 mb-6">
        <h1 className="type-display">Your bookings</h1>
        <Link href="/account" className="type-label text-teal no-underline shrink-0">
          Settings
        </Link>
      </div>

      <StudentPushCard
        dismissed={student.dismissedPushCard}
        vapidPublicKey={readVapidConfig()?.publicKey ?? null}
      />

      <UpdatesStrip updates={updates} hasHistory={notificationCount > 0} />

      {upcoming.length === 0 && past.length === 0 && waitlistEntries.length === 0 && (
        <EmptyState
          title="No bookings yet"
          body="Book a class through your teacher's page and it appears here."
        />
      )}

      {waitlistEntries.length > 0 && (
        <section className="mb-8">
          <h2 className="type-subtitle mb-1">Waitlist</h2>
          {waitlistEntries.map((entry) => {
            const cls = entry.class;
            const activeCount = cls.registrations.filter((r) =>
              ACTIVE_REGISTRATION_STATUSES.includes(r.status),
            ).length;
            const canClaim = canClaimSpot({ ...cls, activeCount });
            return (
              <ListRow key={entry.id}>
                <p className="text-base text-ink">{cls.calendarEntry.classType}</p>
                <p className="type-caption">
                  {formatDayHeader(cls.calendarEntry.date)} · {timeToHHmm(cls.calendarEntry.startTime)} · position {entry.position} ·{' '}
                  with {cls.calendarEntry.teacher.firstName} {cls.calendarEntry.teacher.lastName}
                </p>
                {cls.calendarEntry.substituteName !== null && (
                  <p className="type-caption">{substituteLabel(cls.calendarEntry.substituteName)}</p>
                )}
                <RegistrationProgress
                  registered={activeCount}
                  min={cls.minStudents}
                  max={cls.maxStudents}
                  className="mt-2"
                />
                <ClassPriceLine
                  line={resolvePriceLine({
                    pricingMode: cls.pricingMode,
                    roomCost: Number(cls.roomCost),
                    minRate: Number(cls.minRate),
                    targetRate: Number(cls.targetRate),
                    minStudents: cls.minStudents,
                    maxStudents: cls.maxStudents,
                    vatPercent: Number(cls.vatPercent),
                    registrations: cls.registrations,
                    viewer,
                  })}
                  currency={cls.currency}
                  className="mt-1"
                />
                <Link
                  href={`/${cls.calendarEntry.teacher.pageSlug}/book/${cls.id}`}
                  className="type-label text-teal no-underline inline-block mt-1"
                >
                  View class &rarr;
                </Link>
                <WaitlistEntryActions
                  entryId={entry.id}
                  classId={cls.id}
                  classLabel={`${cls.calendarEntry.classType}, ${formatDayHeader(cls.calendarEntry.date)} ${timeToHHmm(cls.calendarEntry.startTime)}`}
                  canClaim={canClaim}
                  pricingMode={cls.pricingMode}
                />
              </ListRow>
            );
          })}
        </section>
      )}

      {upcoming.length > 0 && (
        <section className="mb-8">
          <h2 className="type-subtitle mb-2">Upcoming</h2>
          <div className="flex flex-col gap-3">
            {upcoming.map((reg) => {
              const cls = reg.class;
              const cancelled = cls.calendarEntry.cancelledAt !== null;
              // `late_cancel` is in `CHARGED_STATUSES` (it bills) but not in
              // `ACTIVE_REGISTRATION_STATUSES` (it frees the seat) — excluded
              // here so it can't inflate the badge/progress bar.
              const activeCount = cls.registrations.filter((r) =>
                ACTIVE_REGISTRATION_STATUSES.includes(r.status),
              ).length;
              const variant = deriveBadgeVariant(
                cls.status,
                cancelled,
                activeCount,
                cls.minStudents,
                cls.maxStudents,
              );
              const location = classLocation(cls);
              // Only a booking that holds its seat, on a class still to come
              // or under way, is shown the link (#911).
              const liveBooking =
                ACTIVE_REGISTRATION_STATUSES.includes(reg.status)
                && !cancelled
                && !TERMINAL_CLASS_STATUSES.includes(cls.status);
              const tz = cls.calendarEntry.teacher.defaultTimezone;
              // #236's free-cancel instant (`freeCancelUntilFor`, `cancel-deadline.ts`).
              const freeCancelUntil = freeCancelUntilFor(
                cancelDeadlineInstant(cls.calendarEntry, cls.cancelDeadline, tz),
                reg,
              );
              return (
                <div key={reg.id} className="bg-sand-soft border border-border rounded-card p-5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="type-label text-ink">
                      {formatDayHeader(cls.calendarEntry.date)} · {timeToHHmm(cls.calendarEntry.startTime)}
                    </span>
                    <StatusBadge variant={variant} />
                  </div>
                  <p className="type-subtitle mt-1">{cls.calendarEntry.classType}</p>
                  <p className="type-caption mt-0.5">
                    {locationLabel(location)}
                    {' · '}with {cls.calendarEntry.teacher.firstName} {cls.calendarEntry.teacher.lastName}
                  </p>
                  {cls.calendarEntry.substituteName !== null && (
                    <p className="type-caption mt-0.5">{substituteLabel(cls.calendarEntry.substituteName)}</p>
                  )}
                  {liveBooking && <VideoLinkAction location={location} />}
                  {cls.status === 'open' && !cancelled && (
                    <>
                      <RegistrationProgress
                        registered={activeCount}
                        min={cls.minStudents}
                        max={cls.maxStudents}
                        className="mt-3"
                      />
                      <ClassPriceLine
                        line={resolvePriceLine({
                          pricingMode: cls.pricingMode,
                          roomCost: Number(cls.roomCost),
                          minRate: Number(cls.minRate),
                          targetRate: Number(cls.targetRate),
                          minStudents: cls.minStudents,
                          maxStudents: cls.maxStudents,
                          vatPercent: Number(cls.vatPercent),
                          registrations: cls.registrations,
                          viewer,
                        })}
                        currency={cls.currency}
                        className="mt-2"
                      />
                      <Link
                        href={`/${cls.calendarEntry.teacher.pageSlug}/book/${cls.id}`}
                        className="type-label text-teal no-underline inline-block mt-2"
                      >
                        View class &rarr;
                      </Link>
                    </>
                  )}
                  {reg.status === 'late_cancel' ? (
                    <p className="type-caption mt-2">{lateCancelNoteFor(cls.pricingMode)}</p>
                  ) : (
                    cls.status === 'open' && !cancelled && (
                      <div className="mt-3">
                        <CancelBookingButton
                          registrationId={reg.id}
                          pricingMode={cls.pricingMode}
                          freeCancelUntilAt={freeCancelUntil.toISOString()}
                          freeCancelUntilLabel={formatInstantInZone(freeCancelUntil, tz)}
                        />
                      </div>
                    )
                  )}
                </div>
              );
            })}
          </div>
        </section>
      )}

      {past.length > 0 && (
        <section>
          <h2 className="type-subtitle mb-1">Past classes</h2>
          {past.map((reg) => {
            const cls = reg.class;
            const payment = reg.payment;
            const outstanding = payment ? isOutstanding(payment.status) : false;
            const guidance = payGuidanceForTeacher(cls.calendarEntry.teacher, cls.currency, configuredMollieMode());
            // While paused the pay page shows only the hold-off copy, so a
            // claim links there only when it can show the claim and its Undo.
            const claimLinked = payment ? isClaimStanding(payment) && guidance !== 'hold_off' : false;
            const cancelled = cls.calendarEntry.cancelledAt !== null;
            const breakdown = resolveReportedPaymentBreakdown(
              {
                classStatus: cls.status,
                pricingMode: cls.pricingMode,
                roomCost: cls.roomCost,
                totalRevenue: cls.totalRevenue,
                vatTotal: cls.vatTotal,
                vatPercent: Number(cls.vatPercent),
                totalStudents: cls.totalStudents,
                payment,
              },
              { classId: cls.id, registrationId: reg.id },
            );
            return (
              <ListRow key={reg.id} density="relaxed">
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-base text-ink">{cls.calendarEntry.classType}</p>
                    <p className="type-caption">
                      {formatDayHeader(cls.calendarEntry.date)} · with {cls.calendarEntry.teacher.firstName} {cls.calendarEntry.teacher.lastName}
                    </p>
                  </div>
                  {/* A cancelled class never has a payment (docs/lock-order.md —
                      `CalendarEntry_not_cancelled_and_completed`) — this branches
                      on `cancelled` instead of stacking a second independent `&&`
                      guard beside `payment`. */}
                  {cancelled ? (
                    <div className="text-right shrink-0">
                      <p className="type-caption text-brown">Cancelled</p>
                    </div>
                  ) : (
                    payment && (
                      <div className="text-right shrink-0">
                        <p className={`type-number ${outstanding ? 'text-brown' : ''}`}>
                          {formatMoney(payment.amount, cls.currency)}
                        </p>
                        {/* Payment state is text, never a badge */}
                        <p className={`type-caption ${studentPaymentStateText(payment).className}`}>
                          {studentPaymentStateText(payment).label}
                        </p>
                      </div>
                    )
                  )}
                </div>
                {showsDonationPrompt(
                  {
                    classStatus: cls.status,
                    classCancelledAt: cls.calendarEntry.cancelledAt,
                    pricingMode: cls.pricingMode,
                    registrationStatus: reg.status,
                    donationInvitedAt: reg.donationInvitedAt,
                    donationPromptHiddenAt: reg.donationPromptHiddenAt,
                  },
                  now,
                ) && (
                  <DonationPrompt
                    registrationId={reg.id}
                    classId={cls.id}
                    classType={cls.calendarEntry.classType}
                    date={cls.calendarEntry.date.toISOString()}
                  />
                )}
                {payment && claimLinked && (
                  <Link
                    href={payPagePath(cls.id)}
                    aria-label={`View payment — ${cls.calendarEntry.classType}, ${formatDayHeader(cls.calendarEntry.date)}`}
                    className="type-label text-teal no-underline inline-block mt-2"
                  >
                    View payment &rarr;
                  </Link>
                )}
                {payment && outstanding && !claimLinked && (
                  <OutstandingPayAction
                    guidance={guidance}
                    classId={cls.id}
                    classType={cls.calendarEntry.classType}
                    date={cls.calendarEntry.date}
                    teacherFirstName={cls.calendarEntry.teacher.firstName}
                  />
                )}
                {breakdown.kind === 'shown' && (
                  <PaymentBreakdown
                    lines={breakdown.lines}
                    format={cls.format}
                    classType={cls.calendarEntry.classType}
                    date={cls.calendarEntry.date}
                    currency={cls.currency}
                  />
                )}
              </ListRow>
            );
          })}
        </section>
      )}
    </div>
  );
}

/**
 * A live booking's video link, as a button opening it off-site, or the line
 * saying it is still to come; nothing for a class in a room.
 */
function VideoLinkAction({ location }: { location: ClassLocation }) {
  if (location.format !== 'online') return null;
  if (location.videoUrl === null) return <p className="type-caption mt-2">{VIDEO_LINK_PENDING_COPY}</p>;
  return (
    <div className="mt-3">
      <a
        href={location.videoUrl}
        target="_blank"
        rel="noopener noreferrer"
        className="inline-flex items-center h-9 px-4 rounded-pill text-[13px] font-medium border-[1.5px] border-transparent bg-teal text-cream hover:bg-teal-hover active:bg-teal-pressed no-underline"
      >
        {JOIN_CLASS_LABEL}
      </a>
    </div>
  );
}

/** What an outstanding payment's row offers: Pay now beside a method, otherwise a line saying what to do. */
function OutstandingPayAction({
  guidance,
  classId,
  classType,
  date,
  teacherFirstName,
}: {
  guidance: PayGuidance;
  classId: string;
  classType: string;
  date: Date;
  teacherFirstName: string;
}) {
  switch (guidance) {
    case 'methods':
      return (
        <div className="mt-3">
          <Link
            href={payPagePath(classId)}
            aria-label={`${PAY_NOW_LABEL} — ${classType}, ${formatDayHeader(date)}`}
            className="inline-flex items-center h-9 px-4 rounded-pill text-[13px] font-medium border-[1.5px] border-teal text-teal hover:bg-teal-tint no-underline"
          >
            {PAY_NOW_LABEL}
          </Link>
        </div>
      );
    case 'directly':
      return <p className="type-caption mt-2">{`Pay ${teacherFirstName} directly`}</p>;
    case 'hold_off':
      return <p className="type-caption mt-2">{PAYMENTS_PAUSED_COPY}</p>;
    default: {
      const unhandled: never = guidance;
      log.error({ guidance: String(unhandled) }, 'bookings: unhandled pay guidance');
      return null;
    }
  }
}
