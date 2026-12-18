import Link from 'next/link';
import { prisma } from '@/lib/db';
import { requireTeacherSession } from '@/lib/session';
import { teacherVisibleName, studentNameSelect } from '@/lib/student-visibility';
import { redirect } from 'next/navigation';
import { PageHeader } from '@/components/layout/page-header';
import { ListRow } from '@/components/ui/list-row';
import { ClassInfo } from '@/components/class/class-info';
import { PricingPreview } from '@/components/class/pricing-preview';
import { DonationSummary } from '@/components/class/donation-summary';
import { DonationsReceivedCard } from '@/components/class/donations-received-card';
import { AttendanceList } from '@/components/class/attendance-list';
import { PricingBreakdown } from '@/components/class/pricing-breakdown';
import { PaymentChecklist } from '@/components/class/payment-checklist';
import { PublishClassButton } from '@/components/class/publish-class-button';
import { CompleteClassButton } from '@/components/class/complete-class-button';
import { RefreshAt } from '@/components/class/refresh-at';
import { CheckinGate } from '@/components/class/checkin-gate';
import type { AttendanceItem, AttendanceStatus } from '@/components/class/attendance-list';
import type { PaymentItem } from '@/components/class/payment-checklist';
import { classStartInstant } from '@/lib/timezone';
import { bookingPath, classShareState } from '@/lib/class-share';
import { classEndInstant, classPageClock, formatClockInZone } from '@/lib/finish-window';
import { CancelClassButton } from '@/components/class/cancel-class-button';
import { SubstituteControl, type SubstitutePreview } from '@/components/class/substitute-control';
import { substituteEditable } from '@/lib/substitute-window';
import { substituteLabel } from '@/lib/substitute-copy';
import { substitutePreviewCents } from '@/lib/substitute-preview';
import { substituteSplitCents } from '@/lib/teacher-earnings';
import { classEarningsCents } from '@/lib/reporting';
import { countSubstituteNoticeRecipients } from '@/services/substitute-notice';
import { ShareBookingLink } from '@/components/class/share-booking-link';
import { AddWalkIn } from '@/components/class/add-walk-in';
import { SendAnnouncement } from '@/components/class/send-announcement';
import { toIncomeTier } from '@/lib/tiers.server';
import { ACTIVE_REGISTRATION_STATUSES, DONATION_INVITED_STATUSES } from '@/lib/registration-status';
import { CLAIMABLE_WAITLIST_STATUSES } from '@/lib/waitlist-status';
import { CHARGED_STATUSES } from '@/services/class-lifecycle';
import { OfflineSnapshot } from '@/components/layout/offline-snapshot';
import { offlineSnapshotStamp } from '@/lib/offline-snapshot-props';
import { LatePublishNotice } from '@/components/class/late-publish-notice';
import { latePublishState, latePublishRefreshInstants, latePublishInstants } from '@/lib/late-publish';
import { inProgressFirst } from '@/lib/payment-claim';
import { claimDay } from '@/lib/payment-claim.server';
import { TEACHER_ATTEMPT_SELECT, toAttemptView } from '@/lib/processor-attempt-view';

export default async function ClassDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const session = await requireTeacherSession();
  const { id } = await params;
  // eslint-disable-next-line react-hooks/purity -- server component, Date.now() is fine
  const now = Date.now();

  const cls = await prisma.class.findUnique({
    where: { id },
    include: {
      calendarEntry: {
        include: { teacher: { select: { defaultTimezone: true, pageSlug: true } } },
      },
      teacherRoom: { include: { room: true } },
      registrations: {
        include: {
          student: { select: studentNameSelect(session.teacherId) },
          payment: { include: { processorAttempts: { select: TEACHER_ATTEMPT_SELECT } } },
        },
        orderBy: { registeredAt: 'asc' },
      },
      // #199. Unfiltered, this counted every `WaitlistStatus` value.
      // `promoted` and `claimed` rows carry a `Registration` written in the
      // same transaction that closed the entry — `promoteNext` (`waitlist.ts`,
      // via `activateRegistration`, linked at the entry update), `claimSpot`,
      // and a student booking directly while queued
      // (`api/registrations/route.ts`) — so for as long as that registration
      // stays active those students are in the registrations list on this page
      // too, counted twice. `removed` keeps counting everyone who left,
      // including every queue #195 closed.
      //
      // The class side of the same defect is handled in `class-info.tsx`,
      // which stops rendering the count once the class can no longer consume
      // its queue. Filtering here cannot do that: a relation `_count` filters
      // the related rows, not the parent's status.
      //
      // Stays `waiting`-only: this is the count for a LIVE queue, and folding
      // `expired` in here would inflate an open class's. The `in_progress` case
      // needs a different set and is read separately below, because a relation
      // `_count` cannot vary with the parent's own status.
      _count: { select: { waitlistEntries: { where: { status: 'waiting' } } } },
    },
  });

  if (!cls || cls.calendarEntry.teacherId !== session.teacherId) {
    redirect('/schedule');
  }

  // Read once, beside the status, because since #327 the two together are what
  // liveness is: a cancelled class keeps whatever status it had, so every
  // `status === 'open'` branch below would otherwise render a cancelled class
  // as bookable.
  const cancelled = cls.calendarEntry.cancelledAt !== null;

  // Two different questions, so two different reads.
  //
  // While `open`, the number that matters is who is still queuing. While
  // `in_progress`, it is who the teacher can still walk in at the door —
  // `CLAIMABLE_WAITLIST_STATUSES`, because `closeQueueOnStart` (#216) has
  // already flipped every `waiting` row to `expired` by then. Get that wrong and
  // this reads 0 beside the **Add walk-in** button that consumes exactly those
  // entries; this page and `api/registrations/route.ts` are the two sites that
  // must agree on that set, which is why it has a name rather than being
  // spelled out at each.
  //
  // REPLACES the `_count` rather than adding to it, so there is no double-count
  // to reason about: `addToWaitlist` requires `status === 'open'`, so an
  // `in_progress` class has no `waiting` rows this would miss.
  const waitlistCount =
    !cancelled && cls.status === 'in_progress'
      ? await prisma.waitlistEntry.count({
          where: { classId: cls.id, status: { in: [...CLAIMABLE_WAITLIST_STATUSES] } },
        })
      : cls._count.waitlistEntries;

  const activeRegistrations = cls.registrations.filter(
    (r): r is typeof r & { status: AttendanceStatus } => r.status !== 'cancelled',
  );

  // Seat occupancy excludes late_cancel: those students are still charged
  // (they stay in activeRegistrations for attendance/payments) but their
  // seat is free — the booking page sells it, so the count here must agree.
  const seatCount = cls.registrations.filter((r) =>
    ACTIVE_REGISTRATION_STATUSES.includes(r.status),
  ).length;

  // The charged count: registrations in `CHARGED_STATUSES`.
  const chargedCount = cls.registrations.filter((r) =>
    CHARGED_STATUSES.includes(r.status),
  ).length;

  // Who completion will invite to give: the bookings that came.
  const invitedCount = cls.registrations.filter((r) =>
    DONATION_INVITED_STATUSES.includes(r.status),
  ).length;

  // Serialize registrations for client components (Prisma Dates/Decimals are not serializable)
  const attendanceItems: AttendanceItem[] = activeRegistrations
    .map((r) => ({
      registrationId: r.id,
      studentName: teacherVisibleName(r.student, session.teacherId),
      status: r.status,
    }));

  const tz = cls.calendarEntry.teacher.defaultTimezone;
  const paymentItems: PaymentItem[] = inProgressFirst(
    cls.registrations.filter((r) => r.status !== 'cancelled' && r.payment),
    (r) => r.payment!,
  ).map((r) => ({
    paymentId: r.payment!.id,
    studentId: r.studentId,
    studentName: teacherVisibleName(r.student, session.teacherId),
    amount: Number(r.payment!.amount),
    status: r.payment!.status,
    reminderSentAt: r.payment!.reminderSentAt,
    studentReportedOn: claimDay(r.payment!.studentReportedAt, tz),
    processorAttempts: r.payment!.processorAttempts.map(toAttemptView),
  }));

  // Actual tier prices for completed class pricing breakdown
  const tierPrices = activeRegistrations
    .filter((r) => r.price !== null)
    .map((r) => ({
      tier: toIncomeTier(r.tierAtBooking, { registrationId: r.id }),
      price: Number(r.price),
    }));

  // Check-in, the finish button, its caption and the instants at which any of
  // them can change, all read from this render's `now`.
  const start = classStartInstant(cls.calendarEntry, tz);
  const { live, showCheckin, canFinish, autoFinishing, autoAt, checkinAt, refreshInstants } = classPageClock({
    now: new Date(now),
    start,
    end: classEndInstant(cls.calendarEntry, tz),
    status: cls.status,
    cancelled,
  });
  const share = classShareState({ status: cls.status, cancelled, start }, new Date(now));

  // A draft warns when publishing now would land inside its cancellation
  // window, and refreshes at the instants that warning can change.
  const draft = !cancelled && cls.status === 'draft';
  const lateInstants = draft
    ? latePublishInstants({
        start,
        cancelDeadline: cls.cancelDeadline,
        autoCancelCheck: cls.autoCancelCheck,
      })
    : null;
  // An open class offers its link until the start, so the page reloads then.
  const pageRefreshInstants = lateInstants
    ? latePublishRefreshInstants(lateInstants)
    : [...refreshInstants, ...(share === 'share' ? [start] : [])];

  const stamp = offlineSnapshotStamp(session, new Date(now));

  // Registered students, the list an open class shows until check-in.
  const registeredList = activeRegistrations.length > 0 ? (
    <div className="py-6">
      <h2 className="type-subtitle mb-1">Registered students</h2>
      <div>
        {activeRegistrations.map((r) => (
          <ListRow
            key={r.id}
            href={`/students/${r.studentId}`}
            className="flex items-center no-underline"
          >
            <span className="text-base text-ink">{teacherVisibleName(r.student, session.teacherId)}</span>
          </ListRow>
        ))}
      </div>
    </div>
  ) : null;

  // The attendance region, the snapshot's `queueable` slot. On a live class it
  // always renders through the gate, which shows it once the server or the
  // device clock reaches the check-in instant.
  const queueable = live ? (
    <CheckinGate
      serverShowCheckin={showCheckin}
      checkinAt={checkinAt.getTime()}
      attendance={<AttendanceList items={attendanceItems} classId={cls.id} renderedAt={now} />}
      registered={registeredList}
    />
  ) : !cancelled && cls.status === 'completed' ? (
    // Completed: attendance (read-only; Edit attendance to correct)
    <AttendanceList items={attendanceItems} classId={cls.id} renderedAt={now} locked />
  ) : undefined;

  // What the automatic finish will send: invitations for a donation class,
  // payment requests for a tiered one; either says only when it finishes if
  // there is no one to send to.
  const autoAtClock = formatClockInZone(autoAt, tz);
  const finishCaption = (() => {
    switch (cls.pricingMode) {
      case 'tiered':
        return chargedCount > 0
          ? `Payment requests go out automatically at ${autoAtClock}.`
          : `This class finishes automatically at ${autoAtClock}.`;
      case 'donation':
        return invitedCount > 0
          ? `Invitations to give go out at ${autoAtClock}.`
          : `This class finishes automatically at ${autoAtClock}.`;
      default: {
        const unhandled: never = cls.pricingMode;
        throw new Error(`class detail: unhandled pricing mode ${String(unhandled)}`);
      }
    }
  })();

  // The substitute (#986): the line, its control while the name is writable,
  // and what the sheet previews. A write tells students only while the class
  // is open and its start is ahead, so only then does the count matter.
  const substituteName = cls.calendarEntry.substituteName;
  const canEditSubstitute = substituteEditable(
    { status: cls.status, cancelledAt: cls.calendarEntry.cancelledAt, classCompletedAt: cls.calendarEntry.classCompletedAt },
    new Date(now),
  );
  const substituteTellCount =
    canEditSubstitute && cls.status === 'open' && start.getTime() > now
      ? await countSubstituteNoticeRecipients(prisma, cls.id)
      : 0;
  const substitutePreview: SubstitutePreview | null = (() => {
    if (cls.status === 'completed') return null;
    switch (cls.pricingMode) {
      case 'tiered': {
        const charged = cls.registrations.filter((r) => CHARGED_STATUSES.includes(r.status));
        return {
          kind: 'tiered',
          ...substitutePreviewCents(
            {
              roomCost: Number(cls.roomCost),
              minRate: Number(cls.minRate),
              targetRate: Number(cls.targetRate),
              minStudents: cls.minStudents,
              maxStudents: cls.maxStudents,
              vatPercent: Number(cls.vatPercent),
            },
            charged.map((r) => toIncomeTier(r.tierAtBooking, { registrationId: r.id })),
          ),
          bookedCount: charged.length,
          currency: cls.currency,
        };
      }
      case 'donation':
        return { kind: 'donation' };
      default: {
        const unhandled: never = cls.pricingMode;
        throw new Error(`class detail: unhandled pricing mode ${String(unhandled)}`);
      }
    }
  })();
  const donationSplit = substituteSplitCents(classEarningsCents(cls));

  // The pricing section a class shows before it is completed, by mode.
  const pricingSection = (() => {
    switch (cls.pricingMode) {
      case 'tiered':
        return <PricingPreview cls={cls} substituteName={substituteName} />;
      case 'donation':
        return (
          <DonationSummary
            format={cls.format}
            roomCost={Number(cls.roomCost)}
            vatPercent={Number(cls.vatPercent)}
            currency={cls.currency}
          />
        );
      default: {
        const unhandled: never = cls.pricingMode;
        throw new Error(`class detail: unhandled pricing mode ${String(unhandled)}`);
      }
    }
  })();

  // What a completed class shows about money, by mode.
  const completedSection = (() => {
    switch (cls.pricingMode) {
      case 'tiered':
        return (
          <>
            <PricingBreakdown cls={cls} tierPrices={tierPrices} substituteName={substituteName} />
            <PaymentChecklist items={paymentItems} currency={cls.currency} />
          </>
        );
      case 'donation':
        return (
          <DonationsReceivedCard
            classId={cls.id}
            donationTotal={cls.donationTotal === null ? null : Number(cls.donationTotal)}
            vatPercent={Number(cls.vatPercent)}
            currency={cls.currency}
            substitute={
              substituteName !== null && donationSplit !== null
                ? { name: substituteName, ...donationSplit, paid: cls.substitutePaidAt !== null }
                : null
            }
          />
        );
      default: {
        const unhandled: never = cls.pricingMode;
        throw new Error(`class detail: unhandled pricing mode ${String(unhandled)}`);
      }
    }
  })();

  return (
    <OfflineSnapshot
      {...stamp}
      queueable={queueable}
      after={
        <>
          {/* Check-in mode: walk-ins + pricing estimate */}
          {showCheckin && (
            <>
              <div className="py-2">
                <AddWalkIn
                  classId={cls.id}
                  registeredStudentIds={activeRegistrations.map((r) => r.studentId)}
                />
              </div>
              {pricingSection}
            </>
          )}

          {/* Draft: pricing preview */}
          {!cancelled && cls.status === 'draft' && pricingSection}

          {/* Open (not check-in): pricing preview */}
          {!cancelled && cls.status === 'open' && !showCheckin && pricingSection}

          {/* Completed: pricing breakdown and payment checklist, or the donations received */}
          {!cancelled && cls.status === 'completed' && completedSection}

          {/* Cancelled */}
          {cancelled && (
            <div className="py-8 text-center type-body">
              This class was cancelled.
            </div>
          )}

          {/* Actions: share the booking link until the class starts, announce while it has students, cancel while upcoming */}
          {!cancelled && (
            <div className="mt-8 pt-6 border-t border-border flex flex-col items-start gap-5">
              {share === 'share' && (
                <ShareBookingLink
                  path={bookingPath(cls.calendarEntry.teacher.pageSlug, cls.id)}
                  title={`Book ${cls.calendarEntry.classType}`}
                />
              )}
              {share === 'publish_first' && <p className="type-caption">Publish to share the link</p>}
              {activeRegistrations.length > 0 && (
                <SendAnnouncement classId={cls.id} recipientHint="everyone in this class" />
              )}
              {canEditSubstitute ? (
                <SubstituteControl
                  classId={cls.id}
                  substituteName={substituteName}
                  tellCount={substituteTellCount}
                  preview={substitutePreview}
                />
              ) : (
                substituteName !== null && <p className="type-body text-ink">{substituteLabel(substituteName)}</p>
              )}
              {(cls.status === 'draft' || cls.status === 'open') && (
                <>
                  <Link
                    href={`/class/${cls.id}/edit`}
                    className="type-label text-teal no-underline"
                  >
                    Edit class
                  </Link>
                  <CancelClassButton classId={cls.id} registrationCount={activeRegistrations.length} />
                </>
              )}
            </div>
          )}
        </>
      }
    >
      <PageHeader
        title={cls.calendarEntry.classType}
        backHref="/schedule" backLabel="Schedule"
        action={
          !cancelled && cls.status === 'draft'
            ? <PublishClassButton classId={cls.id} />
            : canFinish
              ? <CompleteClassButton
                classId={cls.id}
                chargedCount={chargedCount}
                pricingMode={cls.pricingMode}
                invitedCount={invitedCount}
                ownerId={session.accountId}
              />
              : undefined
        }
      />
      {lateInstants && (
        <LatePublishNotice
          action="publish"
          state={latePublishState({ now: new Date(now), ...lateInstants })}
          minStudents={cls.minStudents}
        />
      )}
      {(live || lateInstants) && (
        <RefreshAt instants={pageRefreshInstants.map((d) => d.toISOString())} serverNow={now} />
      )}
      <ClassInfo
        cls={cls}
        registrationCount={seatCount}
        waitlistCount={waitlistCount}
      />

      {canFinish && (
        <p className="type-caption py-2">
          {autoFinishing
            ? 'This class is finishing automatically.'
            : finishCaption}
        </p>
      )}
    </OfflineSnapshot>
  );
}
