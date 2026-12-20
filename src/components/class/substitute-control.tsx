'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import type { Currency } from '@/lib/prisma-client';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Sheet } from '@/components/ui/sheet';
import { formatMoneyCents } from '@/lib/format';
import { NAME_MAX } from '@/lib/input-bounds';
import { substituteLabel } from '@/lib/substitute-copy';
import { logRequestFailure, readErrorMessage } from '@/lib/client-errors';

/** What the sheet says the substitute would get, before the teacher chooses. */
export type SubstitutePreview =
  | { kind: 'tiered'; currentCents: number; fullCents: number; bookedCount: number; currency: Currency }
  | { kind: 'donation' };

interface SubstituteEditorProps {
  substituteName: string | null;
  /** Students a save will tell. 0 saves in one step. */
  tellCount: number;
  preview: SubstitutePreview | null;
  /** Who sees the name, under the field. */
  hint: string;
  /** Sends the name (null removes it) and answers with the response. */
  save: (name: string | null) => Promise<Response>;
  logContext: Record<string, string>;
}

function students(n: number): string {
  return `${n} ${n === 1 ? 'student' : 'students'}`;
}

function PreviewBlock({ preview }: { preview: SubstitutePreview }) {
  if (preview.kind === 'donation') {
    return (
      <p className="type-caption">
        The substitute gets what students give, less the room and VAT.
      </p>
    );
  }
  const row = 'min-h-12 py-2 border-b border-border flex justify-between items-center gap-3';
  return (
    <div>
      <p className="type-caption mb-1">What the substitute gets: your earnings for this class, never below zero.</p>
      <div className={row}>
        <span className="type-body">With {students(preview.bookedCount)} booked now</span>
        <span className="type-number">{formatMoneyCents(preview.currentCents, preview.currency)}</span>
      </div>
      <div className={`${row} border-b-0`}>
        <span className="type-body">With a full class</span>
        <span className="type-number">{formatMoneyCents(preview.fullCents, preview.currency)}</span>
      </div>
    </div>
  );
}

/**
 * The substitute line with its Add, Change and Remove. A save that will tell
 * students goes through a second step whose button says how many; the count
 * comes with the page, and the service decides who is told at the write.
 */
export function SubstituteEditor({ substituteName, tellCount, preview, hint, save, logContext }: SubstituteEditorProps) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState('');
  const [confirming, setConfirming] = useState<'save' | 'remove' | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  const trimmed = draft.trim();
  const tells = tellCount > 0;

  async function send(name: string | null) {
    setSubmitting(true);
    setError('');
    try {
      const res = await save(name);
      if (res.ok) {
        setOpen(false);
        setConfirming(null);
        router.refresh();
      } else {
        setError(await readErrorMessage(res, 'Could not save. Try again.'));
      }
    } catch (err) {
      logRequestFailure('substitute-control', logContext, err);
      setError('Network error. Try again.');
    } finally {
      setSubmitting(false);
    }
  }

  function openSheet() {
    setDraft(substituteName ?? '');
    setConfirming(null);
    setError('');
    setOpen(true);
  }

  function close() {
    setOpen(false);
    setConfirming(null);
    setError('');
  }

  const errorLine = error && <p role="alert" className="text-sm text-danger">{error}</p>;

  return (
    <div className="flex flex-col gap-3">
      {substituteName === null ? (
        <button type="button" onClick={openSheet} className="type-label text-teal">
          Add substitute teacher
        </button>
      ) : confirming === 'remove' && !open ? (
        <>
          <p className="type-body">
            Remove {substituteName} as substitute? {students(tellCount)} will be told you are teaching again.
          </p>
          <div className="flex gap-3">
            <Button onClick={() => send(null)} disabled={submitting}>
              {submitting ? 'Removing…' : `Remove and tell ${students(tellCount)}`}
            </Button>
            <Button variant="secondary" onClick={() => setConfirming(null)} disabled={submitting}>
              Keep substitute
            </Button>
          </div>
          {errorLine}
        </>
      ) : (
        <>
          <p className="type-body text-ink">{substituteLabel(substituteName)}</p>
          <div className="flex gap-5">
            <button type="button" onClick={openSheet} className="type-label text-teal">
              Change
            </button>
            <button
              type="button"
              onClick={() => (tells ? setConfirming('remove') : send(null))}
              disabled={submitting}
              className="type-label text-teal disabled:opacity-50"
            >
              Remove
            </button>
          </div>
          {!open && errorLine}
        </>
      )}

      {open && (
        <Sheet title="Substitute" onClose={close} dismissible={!submitting}>
          {confirming === 'save' ? (
            <div className="flex flex-col gap-4">
              <p className="type-body">
                {students(tellCount)} who booked or {tellCount === 1 ? 'is' : 'are'} waiting will be told that{' '}
                {trimmed} is teaching this class.
              </p>
              <div className="flex gap-3">
                <Button onClick={() => send(trimmed)} disabled={submitting}>
                  {submitting ? 'Saving…' : `Save and tell ${students(tellCount)}`}
                </Button>
                <Button variant="secondary" onClick={() => setConfirming(null)} disabled={submitting}>
                  Back
                </Button>
              </div>
              {errorLine}
            </div>
          ) : (
            <form
              className="flex flex-col gap-4"
              onSubmit={(e) => {
                e.preventDefault();
                if (trimmed === '' || trimmed === substituteName) return;
                if (tells) setConfirming('save');
                else void send(trimmed);
              }}
            >
              <Input
                label="Substitute's name"
                hint={hint}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                maxLength={NAME_MAX}
                autoComplete="off"
                data-autofocus
              />
              {preview && <PreviewBlock preview={preview} />}
              <div className="flex gap-3">
                <Button type="submit" disabled={submitting || trimmed === '' || trimmed === substituteName}>
                  {submitting ? 'Saving…' : 'Save'}
                </Button>
                <Button type="button" variant="secondary" onClick={close} disabled={submitting}>
                  Cancel
                </Button>
              </div>
              {errorLine}
            </form>
          )}
        </Sheet>
      )}
    </div>
  );
}

interface SubstituteControlProps {
  classId: string;
  substituteName: string | null;
  tellCount: number;
  preview: SubstitutePreview | null;
}

/** The substitute of a teacher's own class. */
export function SubstituteControl({ classId, substituteName, tellCount, preview }: SubstituteControlProps) {
  return (
    <SubstituteEditor
      substituteName={substituteName}
      tellCount={tellCount}
      preview={preview}
      hint="Shown to your students and on your public schedule."
      logContext={{ classId }}
      save={(name) =>
        fetch(`/api/classes/${classId}/substitute`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name }),
        })
      }
    />
  );
}
