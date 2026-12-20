import { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import {
  requireTeacher,
  parseBody,
  isErrorResponse,
  respondError,
  respondRefusal,
  respondTyped,
  respondUnchanged,
  withErrorHandler,
} from '@/lib/api-utils';
import type { CodedRefusal } from '@/lib/api-error-codes';
import { substitutePaidSchema } from '@/lib/schemas';
import { setSubstitutePaid, type SetSubstitutePaidResult } from '@/services/substitute';
import { CLASS_GONE, SUBSTITUTE_SHARE_REQUIRED } from '../shared';

type RefusalReason = Extract<SetSubstitutePaidResult, { ok: false }>['reason'];

/** Every coded refusal; `forbidden` is answered before this map. */
const REFUSALS = {
  not_found: CLASS_GONE,
  no_share: SUBSTITUTE_SHARE_REQUIRED,
} as const satisfies Record<Exclude<RefusalReason, 'forbidden'>, CodedRefusal>;

type PaidBody = { classId: string; substitutePaidAt: string | null };

/** Sets or clears the teacher's private tick that the substitute was paid (#986). */
export const PUT = withErrorHandler(async (
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) => {
  const session = await requireTeacher(request);
  if (isErrorResponse(session)) return session;

  const { id } = await params;
  const parsed = await parseBody(request, substitutePaidSchema);
  if ('error' in parsed) return parsed.error;

  const result = await setSubstitutePaid(prisma, session.teacherId, id, parsed.data.paid);
  if (!result.ok) {
    if (result.reason === 'forbidden') return respondError('Not your class', 403);
    return respondRefusal(REFUSALS[result.reason]);
  }
  const body: PaidBody = { classId: id, substitutePaidAt: result.substitutePaidAt?.toISOString() ?? null };
  return result.outcome === 'applied' ? respondTyped<PaidBody>(body) : respondUnchanged<PaidBody>(body);
});
