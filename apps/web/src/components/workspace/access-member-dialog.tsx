'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { LoaderCircle } from 'lucide-react';
import type { IamMutationResult, ProjectIamBinding } from '@soldeck/core';
import {
  ACCESS_PRESETS, ACCESS_PRESET_IDS,
} from '../../../../../packages/core/src/access-presets';
import { errorMessage, isOverrideCancelled, sendWithOverrides } from '@/lib/api';
import { maskServiceAccountEmail, Sensitive, SensitiveServiceAccount, useSensitivePreferences } from '@/components/sensitive';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { NativeSelect } from '@/components/ui/native-select';
import {
  ACCESS_INPUT_KINDS, ACCESS_INPUT_KIND_IDS, BASIC_ROLE_CHOICES, BASIC_ROLE_IDS, PUBLIC_MEMBER_CHOICES, accessChangeBody,
  accessChangePlan, accessMemberFromInput, accessMemberName, basicRoleChangePlan, basicRoleGrantBody, isBasicRoleChoice,
  principalNote, type AccessChoice, type AccessInputKind, type AccessMemberRow,
} from './access-members-model';
import { iamErrorDetails, memberCaution, newIamRequestId, type SystemServiceAccounts } from './iam-model';
import { InlineAlert } from './primitives';
import { accessEscalationNote } from '../../../../../packages/core/src/iam-escalation-roles';

export type AccessDialogMode =
  | { mode: 'add' }
  | { mode: 'change'; row: AccessMemberRow }
  | { mode: 'remove'; row: AccessMemberRow };

/**
 * Add a member with a preset, change a member's preset, or remove a member. One confirmation per
 * change; the server re-checks the policy etag and the exact role diff shown here, and asks
 * "Are you sure?" for changes to your own access, an Owner, Soldeck's own accounts, access for
 * everyone or a whole domain, access for a workload identity or another identity from outside
 * Google, or a project with a protected environment. Google decides whether
 * your account may change IAM at all, and which members a project may have.
 */
export function AccessMemberDialog({
  state,
  onClose,
  targetId,
  bindings,
  etag,
  systemAccounts,
  onSuccess,
  onEtagConflict,
}: {
  state: AccessDialogMode | null;
  onClose: () => void;
  targetId: string;
  bindings: readonly ProjectIamBinding[];
  etag: string;
  /** Soldeck's own service accounts: shown with a caution, never blocked. */
  systemAccounts?: SystemServiceAccounts;
  onSuccess: (result: IamMutationResult, summary: string) => void;
  onEtagConflict: () => Promise<boolean>;
}) {
  const open = state !== null;
  const { hideSensitive } = useSensitivePreferences();
  const [requestId, setRequestId] = useState('');
  const [email, setEmail] = useState('');
  const [kind, setKind] = useState<AccessInputKind>('user');
  const [choice, setChoice] = useState<AccessChoice>('viewer');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [unknownCorrelationId, setUnknownCorrelationId] = useState<string | null>(null);

  useEffect(() => {
    if (!state) return;
    setRequestId(newIamRequestId());
    setEmail('');
    setKind('user');
    setChoice(state.mode === 'change' && state.row.preset !== 'custom' && state.row.preset !== 'none' ? state.row.preset : 'viewer');
    setError('');
    setUnknownCorrelationId(null);
  }, [state]);

  const member = state?.mode === 'add' ? accessMemberFromInput(kind, email) : state?.row.member ?? null;
  const basicRole = state?.mode !== 'remove' && isBasicRoleChoice(choice) ? choice : null;
  const change = state?.mode === 'remove'
    ? { action: 'remove' as const }
    : { action: 'set_preset' as const, preset: isBasicRoleChoice(choice) ? 'viewer' as const : choice };
  const diff = !member ? { grant: [], revoke: [] }
    : basicRole ? basicRoleChangePlan(bindings, member, basicRole)
      : accessChangePlan(bindings, member, change);
  const caution = member ? memberCaution(member, systemAccounts) ?? principalNote(member) : null;
  const input = ACCESS_INPUT_KINDS[kind];
  const escalationNotes = diff.grant.flatMap(role => accessEscalationNote(role) ?? []);
  const nothingToDo = Boolean(member) && diff.grant.length === 0 && diff.revoke.length === 0;
  const canSubmit = !submitting && Boolean(member) && Boolean(etag) && !nothingToDo;
  const displayName = member ? accessMemberName(member) : '';
  const isPublicMember = member === 'allUsers' || member === 'allAuthenticatedUsers';
  const isServiceAccountMember = Boolean(member && (member.startsWith('serviceAccount:') || member.startsWith('deleted:serviceAccount:')));
  const renderedDisplayName = !displayName || isPublicMember
    ? displayName
    : isServiceAccountMember
      ? <SensitiveServiceAccount email={displayName} />
      : <Sensitive value={displayName} what="member identifier" />;
  const summaryDisplayName = !hideSensitive || isPublicMember
    ? displayName
    : isServiceAccountMember
      ? maskServiceAccountEmail(displayName)
      : 'Member';

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSubmit || !member) return;
    setSubmitting(true);
    setError('');
    setUnknownCorrelationId(null);
    try {
      // A basic role (Owner, Editor) is one role binding; presets go through the members endpoint.
      const result = basicRole
        ? await sendWithOverrides<IamMutationResult>(
          `/api/cloud-targets/${encodeURIComponent(targetId)}/iam/bindings`,
          basicRoleGrantBody({ requestId, member, choice: basicRole, expectedEtag: etag }),
        )
        : await sendWithOverrides<IamMutationResult>(
          `/api/cloud-targets/${encodeURIComponent(targetId)}/iam/members`,
          accessChangeBody({ requestId, member, change, diff, expectedEtag: etag }),
        );
      const summary = basicRole
        ? `${summaryDisplayName} now has GCP access: ${BASIC_ROLE_CHOICES[basicRole].label}`
        : change.action === 'remove'
          ? `Removed ${summaryDisplayName}'s project access`
          : `${summaryDisplayName} now has GCP access: ${ACCESS_PRESETS[change.preset].label}`;
      onSuccess(result, summary);
      onClose();
    } catch (err) {
      setRequestId(newIamRequestId());
      if (isOverrideCancelled(err)) return;
      const details = iamErrorDetails(err);
      if (details.code === 'etag_conflict' || details.code === 'confirmation_mismatch') {
        const refreshed = await onEtagConflict();
        setError(refreshed
          ? 'Access changed in Google Cloud since this page loaded. The list was reloaded; review the change below and confirm again.'
          : 'Access changed in Google Cloud since this page loaded, and the list could not be reloaded right now. Use Check access when it is available, then try again.');
      } else if (details.code === 'mutation_outcome_unknown' || details.status === 502) {
        setError(errorMessage(err, 'Soldeck could not tell whether the change was made.'));
        setUnknownCorrelationId(details.correlationId);
      } else {
        setError(errorMessage(err, 'The access change failed.'));
      }
    } finally {
      setSubmitting(false);
    }
  }

  const title = state?.mode === 'add' ? 'Add member'
    : state?.mode === 'change' ? <>Change access for {renderedDisplayName}</>
      : state?.mode === 'remove' ? <>Remove {renderedDisplayName}</> : '';
  const confirmLabel = state?.mode === 'add' ? 'Add member' : state?.mode === 'change' ? 'Change access' : 'Remove member';

  return (
    <Dialog open={open} onOpenChange={next => { if (!next && !submitting) onClose(); }}>
      <DialogContent className="max-w-lg">
        <form onSubmit={event => void handleSubmit(event)} className="grid gap-4">
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>
              GCP access applies to the whole Google Cloud project, so it covers every environment in it. Access with conditions is left as it is.
            </DialogDescription>
          </DialogHeader>

          <div className="grid gap-3 text-xs">
            {state?.mode === 'add' && (
              <div className="grid gap-2 sm:grid-cols-[1fr_auto]">
                <label className="grid min-w-0 gap-1 font-medium text-foreground">
                  <span>{input.field}</span>
                  {kind === 'public' ? (
                    <NativeSelect
                      aria-label="Who gets access"
                      value={email}
                      disabled={submitting}
                      onChange={event => { setEmail(event.target.value); setRequestId(newIamRequestId()); }}
                    >
                      {PUBLIC_MEMBER_CHOICES.map(item => <option key={item.member} value={item.member}>{item.label}</option>)}
                    </NativeSelect>
                  ) : (
                    <Input
                      aria-label={`Member ${input.field.toLowerCase()}`}
                      placeholder={input.placeholder}
                      value={email}
                      disabled={submitting}
                      autoComplete="off"
                      spellCheck={false}
                      onChange={event => { setEmail(event.target.value); setRequestId(newIamRequestId()); }}
                    />
                  )}
                </label>
                <label className="grid gap-1 font-medium text-foreground">
                  <span>Type</span>
                  <NativeSelect
                    aria-label="Member type"
                    value={kind}
                    disabled={submitting}
                    onChange={event => {
                      const next = event.target.value as AccessInputKind;
                      setKind(next);
                      // "Everyone" is a choice of two, not typed text; every other kind starts empty.
                      setEmail(next === 'public' ? PUBLIC_MEMBER_CHOICES[0].member : '');
                      setRequestId(newIamRequestId());
                    }}
                  >
                    {ACCESS_INPUT_KIND_IDS.map(id => <option key={id} value={id}>{ACCESS_INPUT_KINDS[id].label}</option>)}
                  </NativeSelect>
                </label>
              </div>
            )}

            {state?.mode !== 'remove' && (
              <fieldset className="grid gap-2">
                <legend className="mb-1 font-medium text-foreground">GCP access</legend>
                {ACCESS_PRESET_IDS.map(id => (
                  <label key={id} className="flex items-start gap-2 rounded-lg border border-border p-2.5 has-[:checked]:border-primary has-[:checked]:bg-primary/5">
                    <input
                      type="radio"
                      name="access-preset"
                      value={id}
                      checked={choice === id}
                      disabled={submitting}
                      className="mt-0.5 accent-primary"
                      onChange={() => { setChoice(id); setRequestId(newIamRequestId()); }}
                    />
                    <span className="grid gap-0.5">
                      <span className="font-medium text-foreground">GCP access: {ACCESS_PRESETS[id].label}</span>
                      <span className="text-muted-foreground">{ACCESS_PRESETS[id].description}</span>
                    </span>
                  </label>
                ))}
                {BASIC_ROLE_IDS.map(id => (
                  <label key={id} className="flex items-start gap-2 rounded-lg border border-border p-2.5 has-[:checked]:border-primary has-[:checked]:bg-primary/5">
                    <input
                      type="radio"
                      name="access-preset"
                      value={id}
                      checked={choice === id}
                      disabled={submitting}
                      className="mt-0.5 accent-primary"
                      onChange={() => { setChoice(id); setRequestId(newIamRequestId()); }}
                    />
                    <span className="grid gap-0.5">
                      <span className="font-medium text-foreground">Basic role: {BASIC_ROLE_CHOICES[id].label}</span>
                      <span className="text-muted-foreground">{BASIC_ROLE_CHOICES[id].description}</span>
                    </span>
                  </label>
                ))}
              </fieldset>
            )}

            {member && (
              <div className="grid gap-1.5 rounded-lg border border-border bg-muted/20 p-3" data-testid="access-change-summary">
                {nothingToDo ? (
                  <p className="text-muted-foreground">
                    {state?.mode === 'remove' ? 'This member has no roles that can be removed here.' : <>{renderedDisplayName} already has exactly this access.</>}
                  </p>
                ) : (
                  <>
                    {diff.grant.length > 0 && (
                      <div className="grid gap-1">
                        <span className="font-medium text-foreground">Roles added</span>
                        <ul className="flex flex-wrap gap-1">
                          {diff.grant.map(role => <li key={role} className="rounded bg-card px-1.5 py-0.5 font-mono text-[11px]">{role}</li>)}
                        </ul>
                      </div>
                    )}
                    {diff.revoke.length > 0 && (
                      <div className="grid gap-1">
                        <span className="font-medium text-foreground">Roles removed</span>
                        <ul className="flex flex-wrap gap-1">
                          {diff.revoke.map(role => <li key={role} className="rounded bg-card px-1.5 py-0.5 font-mono text-[11px]">{role}</li>)}
                        </ul>
                      </div>
                    )}
                    {state?.mode !== 'remove' && (
                      <p className="text-muted-foreground">
                        {basicRole ? 'Every other role this member has is kept.' : 'Roles that are not part of any preset are kept.'}
                      </p>
                    )}
                  </>
                )}
              </div>
            )}
          </div>

          {state?.mode === 'add' && email.trim() !== '' && !member && (
            <p className="text-xs text-muted-foreground">{input.hint}</p>
          )}
          {caution && <InlineAlert tone="warning" title="Before you change this">{caution}</InlineAlert>}
          {escalationNotes.length > 0 && (
            <InlineAlert tone="warning" title="This member can raise their own access">
              <ul className="grid gap-1" data-testid="escalation-role-notes">
                {escalationNotes.map(note => <li key={note}>{note}</li>)}
              </ul>
            </InlineAlert>
          )}

          {error && (
            <InlineAlert tone={unknownCorrelationId ? 'warning' : 'danger'} title={unknownCorrelationId ? 'Outcome unknown' : 'Access not changed'}>
              <div className="grid gap-1">
                <span>{error}</span>
                {unknownCorrelationId && <span className="font-mono text-[11px]">Correlation ID: {unknownCorrelationId}</span>}
              </div>
            </InlineAlert>
          )}

          <DialogFooter>
            <Button type="button" variant="outline" disabled={submitting} onClick={onClose}>Cancel</Button>
            <Button type="submit" variant={state?.mode === 'remove' ? 'destructive' : 'default'} disabled={!canSubmit}>
              {submitting && <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />}
              {confirmLabel}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
