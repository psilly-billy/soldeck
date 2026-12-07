'use client';

/**
 * The one "Are you sure?" dialog for overridable warnings (round 17). Mounted once in the root
 * layout; `sendWithOverrides` (lib/api.ts) opens it whenever the server answers 409
 * `confirmation_required`, so call sites need no JSX of their own.
 *
 * Cancel is the safe action and receives focus. Escape and the close button also cancel.
 */
import { useEffect, useRef, useState } from 'react';
import { SensitiveText } from '@/components/sensitive';
import { TriangleAlert } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import { setOverrideConfirmHandler } from '@/lib/override-confirmation';
import type { OverridableWarning } from '../../../../packages/core/src/overrides';

interface PendingConfirmation {
  warnings: readonly OverridableWarning[];
  resolve: (accepted: boolean) => void;
}

export function OverrideDialogHost() {
  const [pending, setPending] = useState<PendingConfirmation | null>(null);
  const pendingRef = useRef<PendingConfirmation | null>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const unregister = setOverrideConfirmHandler(warnings => new Promise<boolean>(resolve => {
      // A second request while one is open cancels the first.
      pendingRef.current?.resolve(false);
      const next = { warnings, resolve };
      pendingRef.current = next;
      setPending(next);
    }));
    return () => {
      unregister();
      pendingRef.current?.resolve(false);
      pendingRef.current = null;
    };
  }, []);

  function finish(accepted: boolean) {
    const current = pendingRef.current;
    pendingRef.current = null;
    setPending(null);
    current?.resolve(accepted);
  }

  const warnings = pending?.warnings ?? [];
  const single = warnings.length === 1;

  return (
    <Dialog open={pending !== null} onOpenChange={open => { if (!open) finish(false); }}>
      <DialogContent initialFocus={cancelRef}>
        <DialogHeader>
          <DialogTitle>Are you sure?</DialogTitle>
          <DialogDescription render={<div />}>
            {single
              ? <p><SensitiveText text={warnings[0]!.message} /></p>
              : <p>Check {warnings.length} things before you continue.</p>}
          </DialogDescription>
        </DialogHeader>
        {!single && warnings.length > 0 && (
          <ul className="grid gap-2" aria-label="Warnings">
            {warnings.map(warning => (
              <li key={warning.code} className="flex items-start gap-2 rounded-xl border border-amber-500/30 bg-amber-500/[0.06] px-3 py-2 text-[13px] leading-relaxed">
                <TriangleAlert size={15} className="mt-0.5 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
                <span><SensitiveText text={warning.message} /></span>
              </li>
            ))}
          </ul>
        )}
        <DialogFooter>
          <Button ref={cancelRef} type="button" variant="outline" onClick={() => finish(false)}>
            Cancel
          </Button>
          <Button type="button" variant="destructive" onClick={() => finish(true)}>
            Continue anyway
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
