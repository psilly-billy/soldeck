'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { LoaderCircle } from 'lucide-react';
import type { IamMutationResult } from '@soldeck/core';
import { errorMessage, isOverrideCancelled, sendWithOverrides } from '@/lib/api';
import { SensitivePrincipal } from '@/components/sensitive';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { accessEscalationNote, iamMemberKind } from '../../../../../packages/core/src/iam';
import { principalNote } from './access-members-model';
import { InlineAlert } from './primitives';
import { iamErrorDetails, isBroadProjectRole, memberCaution, newIamRequestId, type SystemServiceAccounts } from './iam-model';

/** One-click role picks for Grant role. Basic roles are allowed: the server asks "Are you sure?" first. */
export const QUICK_ROLES: ReadonlyArray<{ role: string; label: string }> = [
  { role: 'roles/viewer', label: 'Viewer' },
  { role: 'roles/editor', label: 'Editor' },
  { role: 'roles/owner', label: 'Owner' },
];

/**
 * Grant or revoke one project role, exactly as Google Cloud IAM does it. Nothing is locked: your
 * own account, Soldeck's service accounts, Google-managed agents, a domain, everyone and workload
 * identities can be changed too. The server
 * asks "Are you sure?" for the risky ones and Google decides whether your account may do it.
 */
export function IamBindingDialog({
  open,
  onOpenChange,
  targetId,
  action,
  initialMember = '',
  initialRole = '',
  etag,
  systemAccounts,
  onSuccess,
  onEtagConflict,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  targetId: string;
  action: 'grant' | 'revoke';
  initialMember?: string;
  initialRole?: string;
  etag: string;
  /** Soldeck's own service accounts: shown with a caution, never blocked. */
  systemAccounts?: SystemServiceAccounts;
  onSuccess: (result: IamMutationResult) => void;
  onEtagConflict: () => Promise<boolean>;
}) {
  const [requestId, setRequestId] = useState('');
  const [member, setMember] = useState(initialMember);
  const [role, setRole] = useState(initialRole);
  const [confirmMember, setConfirmMember] = useState('');
  const [confirmRole, setConfirmRole] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [unknownCorrelationId, setUnknownCorrelationId] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setRequestId(newIamRequestId());
    setMember(initialMember);
    setRole(initialRole);
    setConfirmMember('');
    setConfirmRole('');
    setError('');
    setUnknownCorrelationId(null);
  }, [open, action, initialMember, initialRole]);

  const caution = action === 'revoke' ? memberCaution(member, systemAccounts) : null;
  const escalationNote = accessEscalationNote(role.trim());
  const publicNote = action === 'grant' && iamMemberKind(member.trim()) !== 'deleted' ? principalNote(member.trim()) : null;
  const canSubmit =
    !submitting &&
    Boolean(etag) &&
    member.trim().length > 0 &&
    role.trim().length > 0 &&
    confirmMember === member.trim() &&
    confirmRole === role.trim();

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSubmit) return;
    setSubmitting(true);
    setError('');
    setUnknownCorrelationId(null);
    try {
      const result = await sendWithOverrides<IamMutationResult>(
        `/api/cloud-targets/${encodeURIComponent(targetId)}/iam/bindings`,
        {
          requestId,
          action,
          member: member.trim(),
          role: role.trim(),
          expectedEtag: etag,
          confirmation: { member: confirmMember, role: confirmRole },
        },
      );
      onSuccess(result);
      onOpenChange(false);
    } catch (err) {
      if (isOverrideCancelled(err)) return;
      const details = iamErrorDetails(err);
      if (details.code === 'etag_conflict') {
        setConfirmMember('');
        setConfirmRole('');
        setRequestId(newIamRequestId());
        const refreshed = await onEtagConflict();
        setError(
          refreshed
            ? 'Project access changed in GCP since you opened this. Soldeck loaded the new version: confirm again, then retry.'
            : 'The project IAM policy changed in GCP, but could not be refreshed right now (cooldown or error). Refresh capabilities once available before retrying.',
        );
      } else if (details.code === 'mutation_outcome_unknown' || details.status === 502) {
        setError(errorMessage(err, 'Soldeck could not tell whether the change was made.'));
        setUnknownCorrelationId(details.correlationId);
      } else {
        setError(errorMessage(err, 'IAM binding update failed.'));
      }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={next => { if (!submitting) onOpenChange(next); }}>
      <DialogContent className="max-w-lg">
        <form onSubmit={event => void handleSubmit(event)} className="grid gap-4">
          <DialogHeader>
            <DialogTitle>{action === 'grant' ? 'Grant project IAM role' : 'Revoke project IAM role'}</DialogTitle>
            <DialogDescription>
              {action === 'grant' ? 'Gives' : 'Removes'} a role on the whole GCP project, so it applies to every environment in it. Access rules with conditions are left as they are.
            </DialogDescription>
          </DialogHeader>
          <details className="text-xs text-muted-foreground">
            <summary className="cursor-pointer select-none">Technical details</summary>
            <p className="mt-1 leading-relaxed">
              Updates unconditional project IAM bindings with an ETag-checked read-modify-write. Conditional bindings and audit configs are preserved.
            </p>
          </details>

          <div className="grid gap-3 text-xs">
            <label className="grid gap-1 font-medium text-foreground">
              <span>Principal</span>
              <Input
                aria-label="Principal member"
                placeholder="user:engineer@example.com"
                value={member}
                disabled={submitting || action === 'revoke'}
                className="font-mono text-xs"
                onChange={event => { setMember(event.target.value); setRequestId(newIamRequestId()); }}
              />
              {action === 'grant' && (
                <span className="font-normal text-muted-foreground">
                  Any member Google Cloud takes: user:, group:, serviceAccount:, domain:, allUsers, allAuthenticatedUsers, principal:// or principalSet://.
                </span>
              )}
            </label>
            <label className="grid gap-1 font-medium text-foreground">
              <span>Role</span>
              <Input
                aria-label="IAM role"
                placeholder="roles/viewer"
                value={role}
                disabled={submitting || action === 'revoke'}
                className="font-mono text-xs"
                onChange={event => { setRole(event.target.value); setRequestId(newIamRequestId()); }}
              />
            </label>
            {action === 'grant' && (
              <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Common roles">
                <span className="text-muted-foreground">Common roles:</span>
                {QUICK_ROLES.map(item => (
                  <Button key={item.role} type="button" size="xs" variant={role.trim() === item.role ? 'default' : 'outline'}
                    disabled={submitting}
                    onClick={() => { setRole(item.role); setRequestId(newIamRequestId()); }}>
                    {item.label}
                  </Button>
                ))}
              </div>
            )}
            {action === 'grant' && isBroadProjectRole(role.trim()) && (
              <p className="text-muted-foreground" data-testid="basic-role-note">
                {role.trim() === 'roles/owner'
                  ? 'Owner can do everything in this project, including deleting it and changing who has access.'
                  : 'Editor can change almost everything in this project, but not who has access.'}
              </p>
            )}

            {action === 'grant' && escalationNote && (
              <p className="text-muted-foreground" data-testid="escalation-role-note">
                {escalationNote} Soldeck asks you to confirm before it grants this.
              </p>
            )}

            <div className="grid gap-2.5 rounded-lg border border-border bg-muted/20 p-3">
              <label className="grid gap-1 font-medium text-foreground">
                <span>Type <code className="font-mono">{member.trim() ? <SensitivePrincipal principal={member.trim()} /> : 'principal'}</code> to confirm principal</span>
                <Input
                  aria-label="Confirm principal"
                  value={confirmMember}
                  disabled={submitting}
                  className="font-mono text-xs"
                  onChange={event => setConfirmMember(event.target.value)}
                />
              </label>
              <label className="grid gap-1 font-medium text-foreground">
                <span>Type <code className="font-mono">{role.trim() || 'role'}</code> to confirm role</span>
                <Input
                  aria-label="Confirm role"
                  value={confirmRole}
                  disabled={submitting}
                  className="font-mono text-xs"
                  onChange={event => setConfirmRole(event.target.value)}
                />
              </label>
            </div>
          </div>

          {caution && <InlineAlert tone="warning" title="Before you revoke this">{caution}</InlineAlert>}
          {publicNote && <InlineAlert tone="warning" title="Before you grant this">{publicNote}</InlineAlert>}

          {error && (
            <InlineAlert tone={unknownCorrelationId ? 'warning' : 'danger'} title={unknownCorrelationId ? 'Outcome unknown' : 'IAM change rejected'}>
              <div className="grid gap-1">
                <span>{error}</span>
                {unknownCorrelationId && <span className="font-mono text-[11px]">Correlation ID: {unknownCorrelationId}</span>}
              </div>
            </InlineAlert>
          )}

          <DialogFooter>
            <Button type="button" variant="outline" disabled={submitting} onClick={() => onOpenChange(false)}>Cancel</Button>
            <Button type="submit" variant={action === 'revoke' ? 'destructive' : 'default'} disabled={!canSubmit}>
              {submitting && <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />}
              {action === 'grant' ? 'Confirm grant' : 'Confirm revoke'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
