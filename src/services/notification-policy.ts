/**
 * Delivery policy for the email fallback (layer 3), and the unsubscribe kind
 * each type's email carries.
 *
 * Two independent axes:
 * - WHETHER: essential types are service messages about the student's
 *   own booking — they bypass Student.emailNotifications. The
 *   per-teacher receiveComms mute is not consulted here; it already
 *   filters announcements at creation time.
 * - WHEN: class-linked notifications become email-eligible immediately
 *   when the class starts within the urgent window, instead of waiting
 *   out the unread threshold. Urgency never overrides consent.
 *
 * Teacher recipients decide WHETHER through `TEACHER_EMAIL_POLICY` below,
 * keyed by `TeacherNotificationType`; WHEN is shared.
 */

import type {
  NotificationType,
  ReminderChannel,
  ReminderTiming,
  TeacherBookingNotifications,
} from '@/lib/prisma-client';

import type { UnsubscribeKind } from '@/lib/unsubscribe-kind';

export const ESSENTIAL_NOTIFICATION_TYPES: ReadonlySet<NotificationType> = new Set([
  'class_cancelled',
  // Someone else ended the booking, so the student may otherwise turn up to a
  // class they believe they are in — the same reason `class_cancelled` is
  // here. Its sibling `booking_cancelled` is deliberately absent: that one is
  // the student's own cancellation coming back to them, and a receipt should
  // not be louder than the `booking_confirmed` it undoes, which is also
  // absent.
  'booking_removed',
  // A booking someone else made for the student, which carries a price they
  // will owe.
  'walk_in_added',
  'waitlist_promoted',
  'spot_available',
  'spot_taken',
  'payment_request',
  // The student's own money, sent back by their teacher: a service message
  // about their payment, as `payment_request` is.
  'payment_refunded',
  // A link changed shortly before class is the only way in; the student has
  // no other cue to look for it.
  'video_link_updated',
  // Who the student meets in the room changed; they decide whether to come
  // on it, the way they would on a cancellation.
  'substitute_changed',
]);

export function isEssential(type: NotificationType): boolean {
  return ESSENTIAL_NOTIFICATION_TYPES.has(type);
}

export const URGENT_WINDOW_MINUTES = 120;

/**
 * Types emailed on the first fallback sweep after they are created, not after
 * the unread threshold. A waitlist promotion is a booking the student did not
 * make at that moment, so it should reach them without waiting on the
 * ordinary unread threshold below; a walk-in is a booking made for them at
 * the door, so the same reasoning applies.
 */
export const IMMEDIATE_EMAIL_TYPES: ReadonlySet<NotificationType> = new Set([
  'waitlist_promoted',
  'walk_in_added',
  // A link changed close to class start is useless by the time the unread
  // threshold has passed.
  'video_link_updated',
  // A substitute is usually arranged shortly before the class.
  'substitute_changed',
]);

/**
 * Types about a seat that can only be claimed before class start. Once the
 * class has started the queue is closed, so their email would arrive
 * mid-class about a choice that no longer exists — they are never emailed
 * from then on.
 */
export const CLOSES_AT_CLASS_START_TYPES: ReadonlySet<NotificationType> = new Set([
  'spot_available',
  'spot_taken',
]);

export function isEmailEligible(
  input: { type: NotificationType; createdAt: Date; classStart: Date | null },
  now: Date,
  thresholdMinutes: number,
): boolean {
  if (
    CLOSES_AT_CLASS_START_TYPES.has(input.type) &&
    input.classStart !== null &&
    now >= input.classStart
  ) {
    return false;
  }

  if (IMMEDIATE_EMAIL_TYPES.has(input.type)) return true;

  const oldEnough =
    input.createdAt.getTime() < now.getTime() - thresholdMinutes * 60 * 1000;
  if (oldEnough) return true;

  if (input.classStart === null) return false;
  const untilStartMs = input.classStart.getTime() - now.getTime();
  return untilStartMs > 0 && untilStartMs <= URGENT_WINDOW_MINUTES * 60 * 1000;
}

export function shouldEmailStudent(
  type: NotificationType,
  emailNotifications: boolean,
): boolean {
  return isEssential(type) || emailNotifications;
}

/**
 * What a teacher recipient can be sent. Adding a member fails
 * `TEACHER_EMAIL_POLICY`'s `satisfies` until it is classified there.
 */
export type TeacherNotificationType =
  | 'booking_confirmed'
  | 'class_cancelled'
  | 'payment_request'
  | 'teacher_invitation'
  | 'class_reminder'
  | 'processor_disconnected'
  | 'payment_paid_twice'
  | 'payment_charged_back'
  | 'refund_failed';

/**
 * The teacher's notification settings. `TEACHER_EMAIL_POLICY` reads only those
 * that govern a fallback email; the class-reminder settings govern none.
 */
export interface TeacherNotificationPrefs {
  bookingNotifications: TeacherBookingNotifications;
  emailOnClassCompleted: boolean;
  emailOnInvitation: boolean;
  classReminder: ReminderTiming;
  classReminderChannel: ReminderChannel;
}

/**
 * The teacher's own counterpart to `ESSENTIAL_NOTIFICATION_TYPES`, kept apart
 * because whether an email is essential depends on the recipient (see
 * `ESSENTIAL_NOTIFICATION_TYPES`). A teacher's `class_cancelled` ignores every
 * preference, because the system ended the class without the teacher acting.
 */
const TEACHER_EMAIL_POLICY = {
  class_cancelled: () => true,
  booking_confirmed: (p: TeacherNotificationPrefs) => p.bookingNotifications === 'inbox_and_email',
  payment_request: (p: TeacherNotificationPrefs) => p.emailOnClassCompleted,
  teacher_invitation: (p: TeacherNotificationPrefs) => p.emailOnInvitation,
  // Never by fallback, whatever the preferences; why is in `docs/data-model.md`
  // (Notification, `email_sent`).
  class_reminder: () => false,
  // Money; always emailed, whatever the settings.
  processor_disconnected: () => true,
  payment_paid_twice: () => true,
  payment_charged_back: () => true,
  refund_failed: () => true,
} satisfies Record<TeacherNotificationType, (prefs: TeacherNotificationPrefs) => boolean>;

export function isTeacherNotificationType(type: NotificationType): type is TeacherNotificationType {
  return Object.hasOwn(TEACHER_EMAIL_POLICY, type);
}

export function shouldEmailTeacher(
  type: TeacherNotificationType,
  prefs: TeacherNotificationPrefs,
): boolean {
  return TEACHER_EMAIL_POLICY[type](prefs);
}

/** The student has one email switch, so every optional type unsubscribes through it. */
export function studentUnsubscribeKind(type: NotificationType): Exclude<UnsubscribeKind, 'invitation'> | null {
  return isEssential(type) ? null : 'student_notifications';
}

/**
 * Which preference a teacher's unsubscribe flips, per type; `null` where no
 * preference governs the email. Kept beside `TEACHER_EMAIL_POLICY` so a new
 * type is classified for both at once.
 */
const TEACHER_UNSUBSCRIBE = {
  class_cancelled: null,
  booking_confirmed: 'teacher_bookings',
  payment_request: 'teacher_class_completed',
  teacher_invitation: 'teacher_invitations',
  class_reminder: null,
  processor_disconnected: null,
  payment_paid_twice: null,
  payment_charged_back: null,
  refund_failed: null,
} as const satisfies Record<TeacherNotificationType, Exclude<UnsubscribeKind, 'invitation'> | null>;

export function teacherUnsubscribeKind(
  type: TeacherNotificationType,
): Exclude<UnsubscribeKind, 'invitation'> | null {
  return TEACHER_UNSUBSCRIBE[type];
}
