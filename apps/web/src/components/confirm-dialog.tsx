'use client';

import { useRef, useState, type ReactNode } from 'react';
import { LoaderCircle } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';

/**
 * Small confirmation dialog for one-step, non-typed confirmations such as
 * disconnecting a project. Cancel is the safe action
 * and receives focus when the dialog opens.
 *
 * `onConfirm` may return a promise. While it runs both buttons are disabled; if it
 * throws, the message is shown in the dialog and the dialog stays open.
 */
export function ConfirmDialog({
  open, onOpenChange, title, description, children, confirmLabel, pendingLabel, cancelLabel = 'Cancel',
  destructive = false, onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: ReactNode;
  description?: ReactNode;
  /** Extra content between the description and the buttons. */
  children?: ReactNode;
  confirmLabel: string;
  /** Label while `onConfirm` runs, for example "Disconnecting…". */
  pendingLabel?: string;
  cancelLabel?: string;
  destructive?: boolean;
  onConfirm: () => void | Promise<void>;
}) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');

  function handleOpenChange(next: boolean) {
    if (pending) return;
    if (!next) setError('');
    onOpenChange(next);
  }

  async function confirm() {
    if (pending) return;
    setPending(true);
    setError('');
    try {
      await onConfirm();
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : 'Something went wrong. Try again.');
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent initialFocus={cancelRef}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          {description && <DialogDescription render={<div />}>{description}</DialogDescription>}
        </DialogHeader>
        {children}
        {error && (
          <p role="alert" className="rounded-xl border border-destructive/25 bg-destructive/[0.06] px-3 py-2 text-[13px] text-destructive">
            {error}
          </p>
        )}
        <DialogFooter>
          <Button ref={cancelRef} type="button" variant="outline" disabled={pending} onClick={() => handleOpenChange(false)}>
            {cancelLabel}
          </Button>
          <Button
            type="button"
            variant={destructive ? 'destructive' : 'default'}
            disabled={pending}
            aria-busy={pending || undefined}
            onClick={() => void confirm()}
          >
            {pending && <LoaderCircle className="animate-spin" aria-hidden="true" />}
            {pending && pendingLabel ? pendingLabel : confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
