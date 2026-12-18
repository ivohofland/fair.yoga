'use client';

import { SubstituteEditor } from '@/components/class/substitute-control';

interface StudioSubstituteControlProps {
  studioClassId: string;
  substituteName: string | null;
}

/** The substitute of a studio class: a name only, with nobody to tell and no money. */
export function StudioSubstituteControl({ studioClassId, substituteName }: StudioSubstituteControlProps) {
  return (
    <SubstituteEditor
      substituteName={substituteName}
      tellCount={0}
      preview={null}
      hint="Shown on your public schedule and in your calendar feed, where you share those."
      logContext={{ studioClassId }}
      save={(name) =>
        fetch(`/api/studio-classes/${studioClassId}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ substituteName: name }),
        })
      }
    />
  );
}
