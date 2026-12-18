'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import type { Currency } from '@/lib/prisma-client';
import { formatMoneyCents } from '@/lib/format';
import { logRequestFailure, readErrorMessage } from '@/lib/client-errors';

interface SubstituteShareProps {
  classId: string;
  name: string;
  /** The substitute's part of the class's earnings, in whole cents. */
  substituteCents: number;
  currency: Currency;
  /** Whether the teacher ticked the share off as paid. */
  paid: boolean;
}

/**
 * The `For <name>` row of a completed class. The paid tick is the teacher's
 * own bookkeeping, offered only when there is an amount to pay, and it tells
 * nobody. Payment states are text here as everywhere, never a badge.
 */
export function SubstituteShare({ classId, name, substituteCents, currency, paid }: SubstituteShareProps) {
  const router = useRouter();
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  async function mark(next: boolean) {
    setSubmitting(true);
    setError('');
    try {
      const res = await fetch(`/api/classes/${classId}/substitute-paid`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paid: next }),
      });
      if (res.ok) router.refresh();
      else setError(await readErrorMessage(res, 'Could not save. Try again.'));
    } catch (err) {
      logRequestFailure('substitute-share', { classId }, err);
      setError('Network error. Try again.');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="min-h-12 py-2 border-b border-border">
      <div className="flex justify-between items-center gap-3">
        <span className="type-body">For {name}</span>
        <span className="type-number">{formatMoneyCents(substituteCents, currency)}</span>
      </div>
      {substituteCents > 0 && (
        <div className="flex justify-between items-center gap-3 mt-1">
          <span className={`type-caption ${paid ? 'text-teal' : ''}`}>{paid ? '✓ Paid' : '○ Unpaid'}</span>
          <button
            type="button"
            onClick={() => mark(!paid)}
            disabled={submitting}
            className="type-label text-teal disabled:opacity-50"
          >
            {paid ? 'Mark as unpaid' : 'Mark as paid'}
          </button>
        </div>
      )}
      {error && <p role="alert" className="type-caption text-danger mt-1">{error}</p>}
    </div>
  );
}
