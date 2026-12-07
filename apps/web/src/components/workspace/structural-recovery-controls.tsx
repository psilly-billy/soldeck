'use client';

import React, { useId, useRef, useState, type FormEvent } from 'react';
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

function RecoveryForms({ change, environmentName, protectionTier, onRecovered }: StructuralRecoveryControlsProps) {
  const helpId = useId();
  const [pending, setPending] = useState(false);
  const [accepted, setAccepted] = useState(false);
  const [error, setError] = useState('');
  const submitting = useRef(false);
  const protectedEnvironment = protectionTier === 'protected';

  async function submit(event: FormEvent<HTMLFormElement>, action: StructuralRecoveryRequest['action']) {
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
            needed is in place, it finishes the change. If not, nothing is changed and you can choose again.
          </p>
          {confirmation('continuing')}
          <Button type="submit" size="sm" className="justify-self-start">Check again and continue</Button>
        </fieldset>
      </form>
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
