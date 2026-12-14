'use client';

/**
 * Create and edit sheet for Managed Resources of every kind.
 *
 * Saving never touches GCP directly: it queues a structural plan, and the live
 * activity bar takes over from there. The sheet only collects a valid spec.
 */
import { useState } from 'react';
import { Sheet, SheetContent } from '@/components/ui/sheet';
import { useWorkspace } from './workspace-context';
import { useLastPresent } from './sheet-heading';
import { ResourceForm } from './resource-form';
export { useLastPresent, SheetHeading } from './sheet-heading';

/** Right-hand sheet that creates or edits one Managed Resource. Mounted once by the workspace shell. */
export function ResourceFormSheet() {
  const { form, closeForm } = useWorkspace();
  const shown = useLastPresent(form);
  const [submitting, setSubmitting] = useState(false);
  // A new `form` object means the sheet was opened again, so the form starts fresh.
  const [session, setSession] = useState({ form, id: 0 });
  if (form && form !== session.form) setSession({ form, id: session.id + 1 });

  return (
    <Sheet open={form !== null} onOpenChange={open => { if (!open && !submitting) closeForm(); }}>
      <SheetContent className="gap-0 p-0 data-[side=right]:w-full data-[side=right]:sm:max-w-lg">
        {shown && (
          <ResourceForm key={session.id} state={shown} submitting={submitting} setSubmitting={setSubmitting} />
        )}
      </SheetContent>
    </Sheet>
  );
}
