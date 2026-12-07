'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { LoaderCircle } from 'lucide-react';
import type { IamMutationResult, ProjectServiceAccount } from '@soldeck/core';
import { errorMessage, isOverrideCancelled, sendWithOverrides } from '@/lib/api';
import { SensitiveServiceAccount } from '@/components/sensitive';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { InlineAlert } from './primitives';
import { iamErrorDetails, newIamRequestId } from './iam-model';

export function IamCreateServiceAccountDialog({
  open,
  onOpenChange,
  targetId,
  onSuccess,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  targetId: string;
  onSuccess: (result: IamMutationResult) => void;
}) {
  const [requestId, setRequestId] = useState('');
  const [accountId, setAccountId] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [confirmAccountId, setConfirmAccountId] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [unknownCorrelationId, setUnknownCorrelationId] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setRequestId(newIamRequestId());
    setAccountId('');
    setDisplayName('');
    setConfirmAccountId('');
    setError('');
    setUnknownCorrelationId(null);
  }, [open]);

  const canSubmit =
    !submitting &&
    accountId.trim().length >= 6 &&
    displayName.trim().length > 0 &&
    confirmAccountId === accountId.trim();

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSubmit) return;
    setSubmitting(true);
    setError('');
    setUnknownCorrelationId(null);
    try {
      const result = await sendWithOverrides<IamMutationResult>(
        `/api/cloud-targets/${encodeURIComponent(targetId)}/iam/service-accounts`,
        {
          requestId,
          accountId: accountId.trim(),
          displayName: displayName.trim(),
          confirmation: { accountId: confirmAccountId },
        },
      );
      onSuccess(result);
      onOpenChange(false);
    } catch (err) {
      if (isOverrideCancelled(err)) return;
      const details = iamErrorDetails(err);
      if (details.code === 'mutation_outcome_unknown' || details.status === 502) setUnknownCorrelationId(details.correlationId);
      setError(errorMessage(err, 'Could not create the service account.'));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={next => { if (!submitting) onOpenChange(next); }}>
      <DialogContent className="max-w-md">
        <form onSubmit={event => void handleSubmit(event)} className="grid gap-4">
          <DialogHeader>
            <DialogTitle>Create GCP Service Account</DialogTitle>
            <DialogDescription>Creates a project Service Account without generating JSON keys.</DialogDescription>
          </DialogHeader>

          <div className="grid gap-3 text-xs">
            <label className="grid gap-1 font-medium text-foreground">
              <span>Account ID (6–30 lowercase letters, digits, hyphens)</span>
              <Input aria-label="Service account ID" value={accountId} disabled={submitting} className="font-mono text-xs"
                onChange={event => { setAccountId(event.target.value); setRequestId(newIamRequestId()); }} />
            </label>
            <label className="grid gap-1 font-medium text-foreground">
              <span>Display name</span>
              <Input aria-label="Service account display name" value={displayName} disabled={submitting}
                onChange={event => { setDisplayName(event.target.value); setRequestId(newIamRequestId()); }} />
            </label>
            <label className="grid gap-1 font-medium text-foreground">
              <span>Type <code className="font-mono">{accountId.trim() || 'account-id'}</code> to confirm</span>
              <Input aria-label="Confirm service account ID" value={confirmAccountId} disabled={submitting} className="font-mono text-xs"
                onChange={event => setConfirmAccountId(event.target.value)} />
            </label>
          </div>

          {error && (
            <InlineAlert tone={unknownCorrelationId ? 'warning' : 'danger'}>
              {error}
              {unknownCorrelationId && <span className="block font-mono text-[11px]">Correlation ID: {unknownCorrelationId}</span>}
            </InlineAlert>
          )}

          <DialogFooter>
            <Button type="button" variant="outline" disabled={submitting} onClick={() => onOpenChange(false)}>Cancel</Button>
            <Button type="submit" disabled={!canSubmit}>
              {submitting && <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />}
              Create service account
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function IamServiceAccountStateDialog({
  account,
  onOpenChange,
  targetId,
  onSuccess,
}: {
  account: ProjectServiceAccount | null;
  onOpenChange: (open: boolean) => void;
  targetId: string;
  onSuccess: (result: IamMutationResult) => void;
}) {
  const [requestId, setRequestId] = useState('');
  const [confirmEmail, setConfirmEmail] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [unknownCorrelationId, setUnknownCorrelationId] = useState<string | null>(null);

  useEffect(() => {
    if (!account) return;
    setRequestId(newIamRequestId());
    setConfirmEmail('');
    setError('');
    setUnknownCorrelationId(null);
  }, [account]);

  const action: 'enable' | 'disable' = account?.disabled ? 'enable' : 'disable';
  const canSubmit = !submitting && account !== null && confirmEmail === account.email;

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSubmit || !account) return;
    setSubmitting(true);
    setError('');
    setUnknownCorrelationId(null);
    try {
      const result = await sendWithOverrides<IamMutationResult>(
        `/api/cloud-targets/${encodeURIComponent(targetId)}/iam/service-accounts/${encodeURIComponent(account.email)}/state`,
        {
          requestId,
          action,
          expectedUniqueId: account.uniqueId,
          confirmation: { email: confirmEmail },
        },
      );
      onSuccess(result);
      onOpenChange(false);
    } catch (err) {
      if (isOverrideCancelled(err)) return;
      const details = iamErrorDetails(err);
      if (details.code === 'mutation_outcome_unknown' || details.status === 502) setUnknownCorrelationId(details.correlationId);
      setError(errorMessage(err, `Could not ${action} the service account.`));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog open={account !== null} onOpenChange={next => { if (!submitting) onOpenChange(next); }}>
      <DialogContent className="max-w-md">
        {account && (
          <form onSubmit={event => void handleSubmit(event)} className="grid gap-4">
            <DialogHeader>
              <DialogTitle>{action === 'disable' ? 'Disable' : 'Enable'} Service Account</DialogTitle>
              <DialogDescription>
                {action === 'disable'
                  ? <>Disabling <SensitiveServiceAccount email={account.email} /> stops workloads using it from authenticating to GCP.</>
                  : <>Re-enables <SensitiveServiceAccount email={account.email} /> for GCP authentication.</>}
              </DialogDescription>
            </DialogHeader>

            <div className="grid gap-3 text-xs">
              <label className="grid gap-1 font-medium text-foreground">
                <span>Type <code className="font-mono"><SensitiveServiceAccount email={account.email} /></code> to confirm</span>
                <Input aria-label="Confirm service account email" value={confirmEmail} disabled={submitting} className="font-mono text-xs"
                  onChange={event => setConfirmEmail(event.target.value)} />
              </label>
            </div>

            {error && (
              <InlineAlert tone={unknownCorrelationId ? 'warning' : 'danger'}>
                {error}
                {unknownCorrelationId && <span className="block font-mono text-[11px]">Correlation ID: {unknownCorrelationId}</span>}
              </InlineAlert>
            )}

            <DialogFooter>
              <Button type="button" variant="outline" disabled={submitting} onClick={() => onOpenChange(false)}>Cancel</Button>
              <Button type="submit" variant={action === 'disable' ? 'destructive' : 'default'} disabled={!canSubmit}>
                {submitting && <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />}
                Confirm {action}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
