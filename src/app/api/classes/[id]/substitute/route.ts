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
import { classSubstituteSchema } from '@/lib/schemas';
import { setClassSubstitute, type SetClassSubstituteResult } from '@/services/substitute';
import { CLASS_CANCELLED, CLASS_GONE, SUBSTITUTE_WINDOW_CLOSED } from '../shared';

type RefusalReason = Extract<SetClassSubstituteResult, { ok: false }>['reason'];

/** Every coded refusal; `forbidden` is answered before this map. */
const REFUSALS = {
  not_found: CLASS_GONE,
  cancelled: CLASS_CANCELLED,
  window_closed: SUBSTITUTE_WINDOW_CLOSED,
} as const satisfies Record<Exclude<RefusalReason, 'forbidden'>, CodedRefusal>;

/** `notified` is how many students the write told. */
export type SubstituteBody = { classId: string; substituteName: string | null; notified: number };

/** Sets, changes or removes (`name: null`) the class's substitute (#986). */
export const PUT = withErrorHandler(async (
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) => {
  const session = await requireTeacher(request);
  if (isErrorResponse(session)) return session;

  const { id } = await params;
  const parsed = await parseBody(request, classSubstituteSchema);
  if ('error' in parsed) return parsed.error;

  const result = await setClassSubstitute(prisma, session.teacherId, id, parsed.data.name, new Date());
  if (!result.ok) {
    if (result.reason === 'forbidden') return respondError('Not your class', 403);
    return respondRefusal(REFUSALS[result.reason]);
  }
  const body: SubstituteBody = { classId: id, substituteName: result.substituteName, notified: result.notified };
  return result.outcome === 'applied' ? respondTyped<SubstituteBody>(body) : respondUnchanged<SubstituteBody>(body);
});
