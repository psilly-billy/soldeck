'use client';

import { useId, useRef, useState, type FormEvent } from 'react';
import type { StructuralChange, StructuralRecoveryRequest } from '@soldeck/core';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { errorMessage, isOverrideCancelled, sendWithOverrides } from '@/lib/api';

/** Editable fields get a visible border and the page background, so they never read as disabled. */
const FIELD = 'rounded-md border-input bg-background';

export interface StructuralRecoveryControlsProps {
  change: StructuralChange;
  environmentName: string;
  protectionTier: 'standard' | 'protected';
  onRecovered: () => Promise<void>;
}

export function StructuralRecoveryControls(props: StructuralRecoveryControlsProps) {
  if (props.change.status !== 'recovery_required') return null;
  // Recovery is Soldeck's own bookkeeping (Google checks what it touches when it runs): never gated.
  return <RecoveryForms key={props.change.id} {...props} />;
}

/**
 * The lock ID of OpenTofu's lock on the records when the change stopped on it: the message names
 * it ("… its lock ID is 1797311077271413."). Soldeck removes a stopped worker's lock by itself when
 * it can prove nothing of it still runs; any other lock the user can release here, by this ID only.
 */
export function heldLockId(message: string | null | undefined): string | null {
  if (!message || !/lock is held|records is still held/i.test(message)) return null;
  return /\block ID is (\d{1,30})\b/.exec(message)?.[1] ?? null;
}

/**
 * Whether the message says Soldeck's own record on this computer names a process of the stopped
 * worker's command that may still run (packages/gcp/src/tofu-state-lock.ts, `describeStateLock`).
 */
export function lockStillInUse(message: string | null | undefined): boolean {
  return !!message && /Soldeck's own record on this computer says/.test(message);
}

/**
 * What the "Release the lock and check again" box says, and what the user confirms with its tick.
 * When Soldeck's record says OpenTofu (or the worker) may still run, it says so first: releasing the
 * lock then lets that program and the next change write the same records.
 */
export function ReleaseLockExplanation({ lockId, message }: { lockId: string; message: string | null | undefined }) {
  const inUse = lockStillInUse(message);
  return (
    <>
      {inUse ? (
        <p className="text-sm text-warning">
          Soldeck&apos;s own record on this computer says that a program the stopped worker started may still be running and
          writing these records (see the message above). Wait until it has ended, or restart the computer, and then choose
          &quot;Check again and continue&quot;: Soldeck then removes the lock by itself. Release the lock here only if you have
          ended that program yourself.
        </p>
      ) : (
        <p className="text-sm text-muted-foreground">
          The lock on this environment&apos;s records (lock ID {lockId}) is still there, and Soldeck cannot prove
          that the program that took it has stopped. Release it only if nothing else is working on this environment:
          no other Soldeck worker and no OpenTofu you or a script started.
        </p>
      )}
      <p className="text-sm text-muted-foreground">
        Soldeck releases exactly this lock (lock ID {lockId}), and only if nobody has taken a new one meanwhile, then checks again.
      </p>
    </>
  );
}

/** The text of the tick the release needs. */
export function releaseLockConfirmation(message: string | null | undefined): string {
  return lockStillInUse(message)
    ? 'I have ended the program Soldeck names, and nothing else is working on this environment right now.'
    : 'Nothing else is working on this environment right now.';
}

function RecoveryForms({ change, environmentName, protectionTier, onRecovered }: StructuralRecoveryControlsProps) {
  const helpId = useId();
  const [pending, setPending] = useState(false);
  const [accepted, setAccepted] = useState(false);
  const [error, setError] = useState('');
  const submitting = useRef(false);
  const protectedEnvironment = protectionTier === 'protected';
  const lockId = heldLockId(change.errorMessage);

  async function submit(event: FormEvent<HTMLFormElement>, action: StructuralRecoveryRequest['action'] | 'release_lock') {
    event.preventDefault();
    if (submitting.current) return;
    setError('');
    setAccepted(false);
    const form = new FormData(event.currentTarget);
    const confirmationText = protectedEnvironment ? String(form.get('confirmationText') ?? '') : undefined;
    if (protectedEnvironment && confirmationText !== environmentName) {
      setError('Enter the exact Environment name to confirm recovery.');
      return;
    }

    let request: StructuralRecoveryRequest = { action: 'reverify_and_resume', confirmationText };
    if (action === 'release_lock') {
      if (!lockId || !form.has('nothingElseWorking')) {
        setError('Tick the box first: release the lock only when nothing else is working on this environment.');
        return;
      }
      request = { action: 'reverify_and_resume', confirmationText, releaseLockId: lockId };
    }
    if (action === 'abandon_for_replan') {
      const evidenceRef = String(form.get('evidenceRef') ?? '');
      const explanation = String(form.get('explanation') ?? '');
      if (!evidenceRef.trim() || evidenceRef.length > 256 || explanation.trim().length < 10 || explanation.length > 1000) {
        setError('Say what you checked (up to 256 characters) and why you are discarding the change (10 to 1000 characters).');
        return;
      }
      if (!form.has('backendLockConfirmedFree') || !form.has('acceptsReplanResponsibility')) {
        setError('Tick both boxes: no other run is changing this environment, and you will make a new change if one is still needed.');
        return;
      }
      request = { action, confirmationText, evidenceRef, explanation, backendLockConfirmedFree: true, acceptsReplanResponsibility: true };
    }

    submitting.current = true;
    setPending(true);
    let queued = false;
    try {
      await sendWithOverrides(`/api/changes/${encodeURIComponent(change.id)}/reconcile`, request);
      queued = true;
      setAccepted(true);
      await onRecovered();
    } catch (failure) {
      if (isOverrideCancelled(failure)) return;
      setError(queued ? 'Your choice was sent. Refresh to see the result.' :
        errorMessage(failure, 'Could not send your choice. Try again.'));
    } finally {
      submitting.current = false;
      setPending(false);
    }
  }

  const confirmation = (action: string) => protectedEnvironment && (
    <label className="grid gap-1 text-sm">
      Type {environmentName} to confirm {action}
      <Input name="confirmationText" className={FIELD} autoComplete="off" autoCapitalize="none" spellCheck={false} required />
    </label>
  );

  return (
    <div className="grid gap-3 lg:grid-cols-2">
      <form onSubmit={event => void submit(event, 'reverify_and_resume')} className="rounded-md border border-border p-3">
        <fieldset disabled={pending} className="grid gap-3">
          <legend className="text-sm font-medium">Check again and continue</legend>
          <p className="text-sm text-muted-foreground">
            Use this once the cause is fixed. Soldeck checks what is in Google Cloud now. If everything this change
            needed is in place, it finishes the change. If part of it is not done and nothing is working on this
            environment any more, the change ends and says what is left, so you can make it again. Otherwise nothing
            is changed and you can choose again.
          </p>
          {confirmation('continuing')}
          <Button type="submit" size="sm" className="justify-self-start">Check again and continue</Button>
        </fieldset>
      </form>
      {lockId && (
        <form onSubmit={event => void submit(event, 'release_lock')} className="rounded-md border border-warning/30 p-3 lg:col-span-2">
          <fieldset disabled={pending} className="grid gap-3">
            <legend className="text-sm font-medium">Release the lock and check again</legend>
            <ReleaseLockExplanation lockId={lockId} message={change.errorMessage} />
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" name="nothingElseWorking" required className="mt-0.5" />
              {releaseLockConfirmation(change.errorMessage)}
            </label>
            {confirmation('releasing the lock')}
            <Button type="submit" variant="outline" size="sm" className="justify-self-start">Release the lock and check again</Button>
          </fieldset>
        </form>
      )}
      <form onSubmit={event => void submit(event, 'abandon_for_replan')} className="rounded-md border border-warning/30 p-3">
        <fieldset disabled={pending} className="grid gap-3">
          <legend className="text-sm font-medium">Discard this change and start over</legend>
          <p className="text-sm text-muted-foreground">
            Soldeck stops trying to finish this change and unlocks the environment. Anything Google Cloud already did
            stays as it is. Your next change is planned from what is really there.
          </p>
          <div className="grid gap-1 text-sm">
            <label htmlFor={`${helpId}-evidence-field`}>What you checked</label>
            <Input id={`${helpId}-evidence-field`} name="evidenceRef" className={FIELD} maxLength={256} required aria-describedby={`${helpId}-evidence`}
              placeholder="For example: checked the bucket in the Google Cloud console" />
            <span id={`${helpId}-evidence`} className="text-xs text-muted-foreground">A short note for the activity log.</span>
          </div>
          <div className="grid gap-1 text-sm">
            <label htmlFor={`${helpId}-explanation-field`}>Why you are discarding it</label>
            <textarea id={`${helpId}-explanation-field`} name="explanation" minLength={10} maxLength={1000} required
              aria-describedby={`${helpId}-explanation`}
              className="min-h-20 w-full rounded-md border border-input bg-background px-3 py-2 text-sm" />
            <span id={`${helpId}-explanation`} className="text-xs text-muted-foreground">At least 10 characters. Saved in the activity log.</span>
          </div>
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" name="backendLockConfirmedFree" required className="mt-0.5" />
            No other Soldeck run is changing this environment right now.
          </label>
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" name="acceptsReplanResponsibility" required className="mt-0.5" />
            I understand this change will not be finished, and I will make a new change if one is still needed.
          </label>
          {confirmation('discarding this change')}
          <Button type="submit" variant="outline" size="sm" className="justify-self-start">Discard this change</Button>
        </fieldset>
      </form>
      {accepted && <p role="status" className="text-sm text-muted-foreground lg:col-span-2">Your choice was sent. Soldeck is working on it.</p>}
      {error && <p role="alert" className="text-sm text-destructive lg:col-span-2">{error}</p>}
    </div>
  );
}
