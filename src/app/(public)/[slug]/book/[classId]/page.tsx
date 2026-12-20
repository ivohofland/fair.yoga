import type { Metadata } from 'next';
import type { ComponentProps } from 'react';
import { notFound } from 'next/navigation';
import { cookies } from 'next/headers';
import Link from 'next/link';
import { prisma } from '@/lib/db';
import type { ClassStatus, PricingMode } from '@/lib/prisma-client';
import { NOINDEX } from '@/lib/seo';
import { getSession } from '@/lib/session';
import { Icon } from '@/components/ui/icon';
import { estimateTierPrices } from '@/lib/tier-estimates';
import { formatDayHeader } from '@/lib/format';
import { publicClassLocation, locationLabel, type PublicClassLocation } from '@/lib/class-location';
import { timeToHHmm } from '@/lib/time-of-day';
import { substituteSentence } from '@/lib/substitute-copy';
import { ClassPriceLine } from '@/components/booking/price-range';
import { resolvePriceLine } from '@/lib/price-line';
import { BookingFlow } from '@/components/booking/booking-flow';
import { BookingSignIn } from '@/components/booking/booking-sign-in';
import { BookingNameStep } from '@/components/booking/booking-name-step';
import { JoinAsStudent } from '@/components/booking/join-as-student';
import { peekSignupTicket, ticketTokenFrom } from '@/lib/auth';
import { readIncomeTier, toIncomeTier } from '@/lib/tiers.server';
import { countOutstandingPaymentsForStudent } from '@/services/payments';
import { CHARGED_STATUSES } from '@/services/class-lifecycle';
import { getWaitlistWindow } from '@/services/waitlist';

export const dynamic = 'force-dynamic';

/**
 * Whether this page shows `cls` under `slug`; anything else is a 404. The
 * body and its metadata both ask, so the head never names a class the body
 * hides. `deletedAt` is checked on its own, not left to the slug.
 * `cancelledAt` beside the status (#327): a cancelled class keeps its status,
 * `open` included, and this is the page that takes a booking.
 */
function isShownUnder(
  cls: {
    status: ClassStatus;
    calendarEntry: { cancelledAt: Date | null; teacher: { pageSlug: string; deletedAt: Date | null } };
  },
  slug: string,
): boolean {
  return cls.calendarEntry.teacher.pageSlug === slug
    && !cls.calendarEntry.teacher.deletedAt
    && cls.calendarEntry.cancelledAt === null
    && cls.status === 'open';
}

// A private class is booked by its link alone, so it stays out of search
// indexes, whether or not the page will show it. No openGraph of its own,
// which would replace the inherited preview image; the card takes this title
// and description.
export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string; classId: string }>;
}): Promise<Metadata> {
  const { slug, classId } = await params;
  const cls = await prisma.class.findUnique({
    where: { id: classId },
    select: {
      isPrivate: true,
      status: true,
      calendarEntry: {
        select: {
          classType: true,
          date: true,
          startTime: true,
          durationMinutes: true,
          cancelledAt: true,
          teacher: { select: { firstName: true, lastName: true, pageSlug: true, deletedAt: true } },
        },
      },
    },
  });
  if (!cls) return {};
  const robots = cls.isPrivate ? NOINDEX : {};
  if (!isShownUnder(cls, slug)) return robots;

  const entry = cls.calendarEntry;
  return {
    ...robots,
    title: `${entry.classType} with ${entry.teacher.firstName} ${entry.teacher.lastName}`,
    description: `${formatDayHeader(entry.date)} at ${timeToHHmm(entry.startTime)} · ${entry.durationMinutes} min.`,
    alternates: { canonical: `/${slug}/book/${classId}` },
  };
}

type BookingPricing = ComponentProps<typeof BookingFlow>['pricing'];

/** The estimates are computed only where the class shows them. */
function bookingPricingFor(cls: {
  pricingMode: PricingMode;
  roomCost: { toString(): string };
  minRate: { toString(): string };
  targetRate: { toString(): string };
  minStudents: number;
  maxStudents: number;
  vatPercent: { toString(): string };
  registrations: { id: string; tierAtBooking: number }[];
}): BookingPricing {
  switch (cls.pricingMode) {
    case 'tiered':
      return {
        mode: 'tiered',
        tierPrices: estimateTierPrices({
          roomCost: Number(cls.roomCost),
          minRate: Number(cls.minRate),
          targetRate: Number(cls.targetRate),
          minStudents: cls.minStudents,
          maxStudents: cls.maxStudents,
          vatPercent: Number(cls.vatPercent),
          registeredTiers: cls.registrations.map((r) =>
            toIncomeTier(r.tierAtBooking, { registrationId: r.id }),
          ),
        }),
      };
    case 'donation':
      return { mode: 'donation' };
    default: {
      const unhandled: never = cls.pricingMode;
      throw new Error(`Unhandled pricing mode: ${String(unhandled)}`);
    }
  }
}

// Tier selection + confirmation — the most philosophically important screen.
export default async function BookClassPage({
  params,
}: {
  params: Promise<{ slug: string; classId: string }>;
}) {
  const { slug, classId } = await params;

  const cls = await prisma.class.findUnique({
    where: { id: classId },
    // Booked or not, this page shows only the public location: the video link
    // is not even read (#911).
    omit: { videoUrl: true },
    include: {
      calendarEntry: {
        include: {
          teacher: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              pageSlug: true,
              deletedAt: true,
              defaultTimezone: true,
            },
          },
        },
      },
      teacherRoom: { include: { room: true } },
      registrations: {
        where: { status: { in: [...CHARGED_STATUSES] } },
        select: { id: true, tierAtBooking: true, status: true, studentId: true },
      },
    },
  });

  if (!cls || !isShownUnder(cls, slug)) notFound();
  const entry = cls.calendarEntry;
  const location: PublicClassLocation = publicClassLocation(cls);

  const activeCount = cls.registrations.filter((r) => r.status !== 'late_cancel').length;
  const isFull = activeCount >= cls.maxStudents;
  const pricing = bookingPricingFor(cls);

  const session = await getSession();
  const student = session?.studentId
    ? await prisma.student.findUnique({
        where: { id: session.studentId },
        select: {
          id: true,
          firstName: true,
          incomeTier: true,
          tierSelectedAt: true,
        },
      })
    : null;
  // One conversion serves both the attendance-spread estimate and BookingFlow's
  // initial picker value — they read the same column. Carrying `student`
  // alongside its converted tier (rather than a standalone const) lets
  // narrowing `viewer` for truthiness also narrow `viewer.tier`, which
  // TypeScript could not do across two separate consts.
  //
  // readIncomeTier, not toIncomeTier: both consumers speak about this person —
  // the price quoted to them, the tier named back to them — so a value we had
  // to substitute must suppress the claim rather than fill it.
  const viewer = student
    ? { ...student, tier: readIncomeTier(student.incomeTier, { studentId: student.id }) }
    : null;
  // The viewer's own charged row, if any — feeds only `alreadyBooked` and
  // `openPaymentsCount` below (pool exclusion for the price line lives in
  // `resolvePriceLine`, price-line.ts).
  const ownRegistration = student
    ? (cls.registrations.find((r) => r.studentId === student.id) ?? null)
    : null;
  const alreadyBooked = ownRegistration !== null && ownRegistration.status !== 'late_cancel';
  // The viewer's own place in this class's queue. Only a `waiting` entry
  // counts: any other status is a queue they are no longer in.
  const ownWaitlistEntry =
    student && !alreadyBooked
      ? await prisma.waitlistEntry.findFirst({
          where: { classId: cls.id, studentId: student.id, status: 'waiting' },
          select: { position: true },
        })
      : null;
  // Scoped to this class's teacher (#389): a debt to a different teacher
  // isn't actionable from this screen. Skipped once already booked —
  // BookingFlow's confirmation view never reads this prop.
  const openPaymentsCount =
    viewer && !alreadyBooked
      ? await countOutstandingPaymentsForStudent(prisma, viewer.id, entry.teacher.id)
      : 0;
  // A signed-in teacher without a student side gets the join panel, not a
  // sign-in form they can't use.
  const guestTeacher =
    !student && session?.teacherId
      ? await prisma.teacher.findUnique({
          where: { id: session.teacherId },
          select: { firstName: true },
        })
      : null;

  // The shared precedence rule (`ticketTokenFrom`, profile-authorization.ts):
  // no ticket while a session cookie is present, valid or not. Calling it
  // rather than re-deriving it is the whole guarantee — `session` above is
  // falsy for both "no cookie" and "a cookie that failed to validate", and
  // the ticket must not fill that second gap with a prefilled address.
  const ticketToken = ticketTokenFrom(await cookies());
  const ticketEmail = ticketToken
    ? await peekSignupTicket(prisma, ticketToken, 'student')
    : null;

  return (
    <div>
      <Link
        href={`/${slug}`}
        className="inline-flex items-center gap-1.5 type-label text-teal no-underline mb-2"
      >
        <Icon name="arrow-left" size={18} />
        {entry.teacher.firstName} {entry.teacher.lastName}
      </Link>
      <h1 className="type-title">{entry.classType}</h1>
      <p className="type-body mt-1">
        {formatDayHeader(entry.date)} &middot; {timeToHHmm(entry.startTime)} &middot; {entry.durationMinutes} min
      </p>
      {cls.isPrivate && (
        <p className="type-caption mt-1">Shared by link — not on {entry.teacher.firstName}&apos;s public schedule.</p>
      )}
      <p className="type-caption mt-0.5">
        {locationLabel(location)}
      </p>
      {entry.substituteName !== null && (
        <p className="type-body mt-1">{substituteSentence(entry.substituteName)}</p>
      )}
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
          viewer: viewer ? { studentId: viewer.id, tier: viewer.tier, tierSelectedAt: viewer.tierSelectedAt } : null,
        })}
        currency={cls.currency}
        className="mt-2 mb-6"
      />

      {viewer ? (
        <BookingFlow
          classId={cls.id}
          isFull={isFull}
          alreadyBooked={alreadyBooked}
          currentTier={viewer.tier}
          studentId={viewer.id}
          pricing={pricing}
          currency={cls.currency}
          // The income-selection moment belongs to the student: the picker
          // shows until they have chosen a tier themselves, no matter what
          // registrations teachers created on their behalf.
          isFirstBooking={viewer.tierSelectedAt === null}
          openPaymentsCount={openPaymentsCount}
          waitlistPosition={ownWaitlistEntry?.position ?? null}
          inClaimWindow={
            getWaitlistWindow(entry, entry.teacher.defaultTimezone) === 'first_come_first_claimed'
          }
          location={location}
        />
      ) : guestTeacher ? (
        <JoinAsStudent firstName={guestTeacher.firstName} />
      ) : ticketEmail ? (
        <BookingNameStep email={ticketEmail} redirect={`/${slug}/book/${cls.id}`} />
      ) : (
        <BookingSignIn redirect={`/${slug}/book/${cls.id}`} />
      )}
    </div>
  );
}
