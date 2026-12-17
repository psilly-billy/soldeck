'use client';

import { useState, type FormEvent } from 'react';
import { ExternalLink } from 'lucide-react';
import type { AdminMutationRecord } from '../../../../../packages/core/src/database-admin';
import { Sensitive } from '@/components/sensitive';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { databaseRecoveryConsoleLinks, type describeAdminMutation } from './database-manage-model';
import { Field } from './primitives';
import { useConsoleHref } from '@/components/google-account';

type RecoveryPanelMode =
  | null
  | 'attach'
  | 'release'
  | 'adopt'
  | 'password'
  | 'confirm_cutover'
  | 'complete_manual';

function ConsoleLink({ href, label }: { href: string; label: string }) {
  const consoleHref = useConsoleHref();
  return (
    <a
      href={consoleHref(href)}
      target="_blank"
      rel="noreferrer"
      className="inline-flex items-center gap-1 font-medium text-primary underline underline-offset-2"
    >
      {label}
      <ExternalLink className="size-3" aria-hidden="true" />
    </a>
  );
}

export function MutationRecoveryControls({
  item,
  display,
  projectId,
  instanceName,
  environmentName,
  protectionTier,
  reconciling,
  onReconcile,
}: {
  item: AdminMutationRecord;
  display: ReturnType<typeof describeAdminMutation>;
  projectId?: string;
  instanceName?: string;
  environmentName?: string;
  protectionTier?: 'standard' | 'protected' | null;
  reconciling: boolean;
  onReconcile: (mutationId: string, body?: Record<string, unknown>) => void;
}) {
  const [mode, setMode] = useState<RecoveryPanelMode>(null);
  const [operationName, setOperationName] = useState('');
  const [auditLogEntryId, setAuditLogEntryId] = useState('');
  const [auditSummary, setAuditSummary] = useState('');
  const [secretVersion, setSecretVersion] = useState('');
  const [password, setPassword] = useState('');
  const [mutationConfirmation, setMutationConfirmation] = useState('');
  const [evidenceRef, setEvidenceRef] = useState('');
  const [explanation, setExplanation] = useState('');
  const [auditCoverageVerified, setAuditCoverageVerified] = useState(false);
  const [executorStoppedVerified, setExecutorStoppedVerified] = useState(false);
  const [confirmation, setConfirmation] = useState('');
  const [verificationNote, setVerificationNote] = useState('');
  const [localError, setLocalError] = useState('');

  const requiresProtectedConfirmation = protectionTier === 'protected';
  const needsAuditForAttach = item.kind === 'rotate_password';
  const consoleLinks = databaseRecoveryConsoleLinks({ projectId, instanceName, secretId: item.secretId });

  function submitAttach(event: FormEvent) {
    event.preventDefault();
    const op = operationName.trim();
    const pid = projectId?.trim() ?? '';
    if (!op || !/^[a-zA-Z0-9._-]{1,256}$/.test(op)) {
      setLocalError('Enter a valid Cloud SQL operation ID.');
      return;
    }
    if (!pid) {
      setLocalError('Project ID is unavailable for this database.');
      return;
    }
    const logId = auditLogEntryId.trim();
    const summary = auditSummary.trim();
    if (needsAuditForAttach && (!logId || !summary)) {
      setLocalError('Linking a password change requires both the audit log entry ID and a short note of what it shows.');
      return;
    }
    if ((logId && !summary) || (!logId && summary)) {
      setLocalError('Enter both the audit log entry ID and what it shows, or leave both blank.');
      return;
    }
    setLocalError('');
    onReconcile(item.id, {
      action: 'attach_provider_operation',
      providerOperation: { projectId: pid, operationName: op },
      ...(logId && summary ? { auditEvidence: { logEntryId: logId, summary } } : {}),
    });
  }

  function submitRelease(event: FormEvent) {
    event.preventDefault();
    if (mutationConfirmation.trim() !== item.id) {
      setLocalError(`Type this change's ID (${item.id}) to confirm.`);
      return;
    }
    if (!evidenceRef.trim()) {
      setLocalError('Enter where you checked in Google Cloud (saved in Activity).');
      return;
    }
    if (explanation.trim().length < 10) {
      setLocalError('Enter a short explanation (at least 10 characters) of why Cloud SQL never received this change.');
      return;
    }
    if (!auditCoverageVerified || !executorStoppedVerified) {
      setLocalError('Tick both checks confirming you checked Google Cloud and that the earlier Soldeck worker has stopped.');
      return;
    }
    if (requiresProtectedConfirmation && (!environmentName || confirmation !== environmentName)) {
      setLocalError(`Type "${environmentName ?? ''}" to confirm unblocking this Protected Environment.`);
      return;
    }
    setLocalError('');
    onReconcile(item.id, {
      action: 'release_unsubmitted',
      mutationConfirmation: mutationConfirmation.trim(),
      evidenceRef: evidenceRef.trim(),
      explanation: explanation.trim(),
      auditCoverageVerified: true,
      executorStoppedVerified: true,
      ...(requiresProtectedConfirmation ? { confirmation } : {}),
    });
  }

  function submitAdopt(event: FormEvent) {
    event.preventDefault();
    const ver = secretVersion.trim();
    if (!/^[1-9][0-9]*$/.test(ver)) {
      setLocalError('Enter a positive whole number for the Secret Manager version (for example 2).');
      return;
    }
    setLocalError('');
    onReconcile(item.id, { action: 'adopt_destination_version', secretVersion: ver });
  }

  function submitRetryPassword(event: FormEvent) {
    event.preventDefault();
    if (password.length < 8 || password.length > 1024) {
      setLocalError('Enter a password between 8 and 1024 characters.');
      return;
    }
    const submitted = password;
    setPassword('');
    setLocalError('');
    onReconcile(item.id, { action: 'retry_with_password', password: submitted });
  }

  function submitConfirmCutover(event: FormEvent) {
    event.preventDefault();
    if (!item.cutoverPlanDigest) {
      setLocalError('The switch-over preview is missing. Refresh the page and use "Check again" before you approve.');
      return;
    }
    const needsManualPassword = item.cutoverStrategy === 'manual_maintenance' && !item.secretId;
    if (needsManualPassword && (password.length < 8 || password.length > 1024)) {
      setLocalError('Enter the new password (8 to 1024 characters) to do the manual switch-over.');
      return;
    }
    if (requiresProtectedConfirmation && (!environmentName || confirmation !== environmentName)) {
      setLocalError(`Type "${environmentName ?? ''}" to confirm the switch-over in this Protected Environment.`);
      return;
    }
    const submittedPassword = password;
    setPassword('');
    setLocalError('');
    onReconcile(item.id, {
      action: 'confirm_cutover',
      planDigest: item.cutoverPlanDigest,
      ...(needsManualPassword ? { password: submittedPassword } : {}),
      ...(requiresProtectedConfirmation ? { confirmation } : {}),
    });
  }

  function submitCompleteManual(event: FormEvent) {
    event.preventDefault();
    if (verificationNote.trim().length < 8) {
      setLocalError('Provide a verification note of at least 8 characters.');
      return;
    }
    if (requiresProtectedConfirmation && (!environmentName || confirmation !== environmentName)) {
      setLocalError(`Type "${environmentName ?? ''}" to confirm Protected Environment completion.`);
      return;
    }
    setLocalError('');
    onReconcile(item.id, {
      action: 'complete_manual_cutover',
      verificationNote: verificationNote.trim(),
      ...(requiresProtectedConfirmation ? { confirmation } : {}),
    });
  }

  return (
    <div className="grid gap-2">
      {item.cutoverPlanDigest && item.secretVersion && (
        <p className="text-[11px] text-muted-foreground">
          The new password is saved as secret version{' '}
          {item.secretVersion.includes('projects/')
            ? <Sensitive value={item.secretVersion} what="secret version path" className="break-all" />
            : item.secretVersion}.
        </p>
      )}
      {item.cutoverPlanDiff && (
        <p className="text-[11px] text-muted-foreground">
          Change preview: {item.cutoverPlanDiff.toAdd} to add, {item.cutoverPlanDiff.toChange} to change, {item.cutoverPlanDiff.toDestroy} to remove.
        </p>
      )}
      {item.cutoverConsumers && item.cutoverConsumers.length > 0 && (
        <p className="text-[11px] text-muted-foreground">
          Apps that use this password: {item.cutoverConsumers.map(c => `${c.name} (${c.resourceType})`).join(', ')}
        </p>
      )}
      {item.cutoverPlanOutput && (
        <details className="text-[11px] text-muted-foreground">
          <summary className="cursor-pointer select-none">Show the full change preview</summary>
          <pre className="mt-1 max-h-36 overflow-auto rounded-md border border-border bg-background/80 p-2 font-mono text-[11px] whitespace-pre-wrap text-foreground">
            {item.cutoverPlanOutput}
          </pre>
        </details>
      )}
      {consoleLinks && (display.canAttachProviderOperation || display.canReleaseUnsubmitted || display.canAdoptDestinationVersion) && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
          <span>Check in Google Cloud:</span>
          {(display.canAttachProviderOperation || display.canReleaseUnsubmitted) && (
            <>
              <ConsoleLink href={consoleLinks.sqlOperations} label="Open Cloud SQL operations" />
              <ConsoleLink href={consoleLinks.sqlAuditLogs} label="Open Cloud SQL audit logs" />
            </>
          )}
          {display.canAdoptDestinationVersion && (
            <ConsoleLink href={consoleLinks.secretVersions} label="Open Secret Manager" />
          )}
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        {display.canConfirmCutover && (
          <Button
            type="button"
            size="xs"
            variant={mode === 'confirm_cutover' ? 'secondary' : 'default'}
            disabled={reconciling}
            onClick={() => { setLocalError(''); setMode(current => current === 'confirm_cutover' ? null : 'confirm_cutover'); }}
          >
            Approve switch-over
          </Button>
        )}
        {display.canRetryRollout && (
          <Button
            type="button"
            size="xs"
            variant="default"
            disabled={reconciling}
            onClick={() => onReconcile(item.id, { action: 'retry_rollout' })}
          >
            {reconciling ? 'Retrying rollout…' : 'Retry rollout'}
          </Button>
        )}
        {display.canCompleteManualCutover && (
          <Button
            type="button"
            size="xs"
            variant={mode === 'complete_manual' ? 'secondary' : 'default'}
            disabled={reconciling}
            onClick={() => { setLocalError(''); setMode(current => current === 'complete_manual' ? null : 'complete_manual'); }}
          >
            Complete manual switch-over
          </Button>
        )}
        {display.canAttachProviderOperation && (
          <Button
            type="button"
            size="xs"
            variant={mode === 'attach' ? 'secondary' : 'outline'}
            disabled={reconciling}
            onClick={() => { setLocalError(''); setMode(current => current === 'attach' ? null : 'attach'); }}
          >
            Link Cloud SQL operation
          </Button>
        )}
        {display.canReleaseUnsubmitted && (
          <Button
            type="button"
            size="xs"
            variant={mode === 'release' ? 'secondary' : 'destructive'}
            disabled={reconciling}
            onClick={() => { setLocalError(''); setMode(current => current === 'release' ? null : 'release'); }}
          >
            Unblock without sending
          </Button>
        )}
        {display.canAdoptDestinationVersion && (
          <Button
            type="button"
            size="xs"
            variant={mode === 'adopt' ? 'secondary' : 'outline'}
            disabled={reconciling}
            onClick={() => { setLocalError(''); setMode(current => current === 'adopt' ? null : 'adopt'); }}
          >
            Use saved secret version
          </Button>
        )}
        {display.canRetryWithPassword && (
          <Button
            type="button"
            size="xs"
            variant={mode === 'password' ? 'secondary' : 'outline'}
            disabled={reconciling}
            onClick={() => { setLocalError(''); setMode(current => current === 'password' ? null : 'password'); }}
          >
            Retry with password
          </Button>
        )}
        {display.canCancelPreSubmission && (
          <Button
            type="button"
            size="xs"
            variant="destructive"
            disabled={reconciling}
            onClick={() => onReconcile(item.id, { action: 'cancel' })}
          >
            {reconciling ? 'Stopping…' : 'Stop this change and unblock the database'}
          </Button>
        )}
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={reconciling}
          onClick={() => onReconcile(item.id)}
        >
          {reconciling ? 'Checking…' : 'Check again'}
        </Button>
      </div>

      {localError && <p role="alert" className="text-xs font-medium text-destructive">{localError}</p>}

      {mode === 'attach' && (
        <form className="grid gap-2 rounded-md border border-border bg-background/80 p-2.5" onSubmit={submitAttach}>
          <p className="text-[11px] text-muted-foreground">
            Use this if Cloud SQL already ran the change. Paste its operation ID so Soldeck can finish tracking it.
          </p>
          <Field
            label="Cloud SQL operation ID"
            hint="Find this in the Operations tab of the Cloud SQL instance in Google Cloud."
          >
            <Input
              aria-label="Cloud SQL operation ID"
              value={operationName}
              onChange={e => setOperationName(e.target.value)}
              placeholder="operation-12345"
              autoComplete="off"
            />
          </Field>
          <Field
            label="Audit log entry ID"
            optional={!needsAuditForAttach}
            hint={needsAuditForAttach
              ? 'Required for password changes: copy insertId from the matching Cloud SQL audit log entry.'
              : 'Only needed if more than one Cloud SQL operation ran around the same time.'}
          >
            <Input
              aria-label="Audit log entry ID"
              value={auditLogEntryId}
              onChange={e => setAuditLogEntryId(e.target.value)}
              placeholder="audit-entry-id"
              autoComplete="off"
            />
          </Field>
          <Field label="What the log entry shows" optional={!needsAuditForAttach}>
            <Input
              aria-label="What the log entry shows"
              value={auditSummary}
              onChange={e => setAuditSummary(e.target.value)}
              placeholder="Confirmed password update for app_user"
              autoComplete="off"
            />
          </Field>
          <div className="flex gap-2">
            <Button type="submit" size="xs" disabled={reconciling}>Link operation and check</Button>
            <Button type="button" size="xs" variant="ghost" onClick={() => setMode(null)}>Close</Button>
          </div>
        </form>
      )}

      {mode === 'release' && (
        <form className="grid gap-2 rounded-md border border-destructive/30 bg-background/80 p-2.5" onSubmit={submitRelease}>
          <p className="text-[11px] text-muted-foreground">
            Only unblock this database after checking Google Cloud to be sure Cloud SQL never received the change. Otherwise a second change could run alongside it.
          </p>
          <Field label={`Type this change's ID to confirm (${item.id})`}>
            <Input
              aria-label="Change ID confirmation"
              value={mutationConfirmation}
              onChange={e => setMutationConfirmation(e.target.value)}
              placeholder={item.id}
              autoComplete="off"
            />
          </Field>
          <Field
            label="Where you checked (for your Activity log)"
            hint="A short note of what you looked at in Google Cloud, such as the time window or query."
          >
            <Input
              aria-label="Where you checked (for your Activity log)"
              value={evidenceRef}
              onChange={e => setEvidenceRef(e.target.value)}
              placeholder="Checked Cloud SQL operations and logs at 14:20 UTC"
              autoComplete="off"
            />
          </Field>
          <Field
            label="Why you are sure Cloud SQL never got it"
            hint="At least 10 characters, saved in Activity."
          >
            <Input
              aria-label="Why you are sure Cloud SQL never got it"
              value={explanation}
              onChange={e => setExplanation(e.target.value)}
              placeholder="Soldeck stopped before sending; Cloud SQL shows no operation at that time."
              autoComplete="off"
            />
          </Field>
          <label className="flex items-center gap-2 text-xs">
            <input type="checkbox" checked={auditCoverageVerified} onChange={e => setAuditCoverageVerified(e.target.checked)} />
            I checked Cloud SQL operations and audit logs for this time window and saw no matching change
          </label>
          <label className="flex items-center gap-2 text-xs">
            <input type="checkbox" checked={executorStoppedVerified} onChange={e => setExecutorStoppedVerified(e.target.checked)} />
            I confirmed the earlier Soldeck worker stopped and the time it could still have sent this change has passed
          </label>
          {requiresProtectedConfirmation && environmentName && (
            <Field label={`Type ${environmentName} to confirm`}>
              <Input
                aria-label="Protected environment confirmation"
                value={confirmation}
                onChange={e => setConfirmation(e.target.value)}
                autoComplete="off"
              />
            </Field>
          )}
          <div className="flex gap-2">
            <Button type="submit" size="xs" variant="destructive" disabled={reconciling}>Confirm and unblock database</Button>
            <Button type="button" size="xs" variant="ghost" onClick={() => setMode(null)}>Close</Button>
          </div>
        </form>
      )}

      {mode === 'adopt' && (
        <form className="grid gap-2 rounded-md border border-border bg-background/80 p-2.5" onSubmit={submitAdopt}>
          <p className="text-[11px] text-muted-foreground">
            Enter the numbered version Secret Manager created for this password. Soldeck checks that its value matches before continuing.
          </p>
          <Field
            label="Secret version number"
            hint='Enter the number shown in Secret Manager (for example 2), not "latest".'
          >
            <Input
              aria-label="Secret version number"
              value={secretVersion}
              onChange={e => setSecretVersion(e.target.value)}
              placeholder="2"
              autoComplete="off"
            />
          </Field>
          <div className="flex gap-2">
            <Button type="submit" size="xs" disabled={reconciling}>Check and use version</Button>
            <Button type="button" size="xs" variant="ghost" onClick={() => setMode(null)}>Close</Button>
          </div>
        </form>
      )}

      {mode === 'password' && (
        <form className="grid gap-2 rounded-md border border-border bg-background/80 p-2.5" onSubmit={submitRetryPassword}>
          <Field label="Re-enter password">
            <Input
              aria-label="Retry password"
              type="password"
              autoComplete="new-password"
              value={password}
              onChange={e => setPassword(e.target.value)}
            />
          </Field>
          <div className="flex gap-2">
            <Button type="submit" size="xs" disabled={reconciling}>Try again with this password</Button>
            <Button type="button" size="xs" variant="ghost" onClick={() => { setPassword(''); setMode(null); }}>Close</Button>
          </div>
        </form>
      )}

      {mode === 'confirm_cutover' && (
        <form className="grid gap-2 rounded-md border border-border bg-background/80 p-2.5" onSubmit={submitConfirmCutover}>
          <p className="text-xs text-muted-foreground">
            Approving changes the password in Cloud SQL, then updates the listed apps straight away. There is no second confirmation.
          </p>
          {item.cutoverStrategy === 'manual_maintenance' && !item.secretId && (
            <Field label="Rotation password">
              <Input
                aria-label="Manual switch-over password"
                type="password"
                autoComplete="new-password"
                value={password}
                onChange={e => setPassword(e.target.value)}
              />
            </Field>
          )}
          {requiresProtectedConfirmation && environmentName && (
            <Field label={`Type ${environmentName} to confirm the switch-over`}>
              <Input
                aria-label="Protected switch-over confirmation"
                value={confirmation}
                onChange={e => setConfirmation(e.target.value)}
                autoComplete="off"
              />
            </Field>
          )}
          <div className="flex gap-2">
            <Button type="submit" size="xs" disabled={reconciling || !item.cutoverPlanDigest}>Approve and switch over</Button>
            <Button type="button" size="xs" variant="ghost" onClick={() => { setPassword(''); setMode(null); }}>Close</Button>
          </div>
        </form>
      )}

      {mode === 'complete_manual' && (
        <form className="grid gap-2 rounded-md border border-border bg-background/80 p-2.5" onSubmit={submitCompleteManual}>
          <Field label="How you checked the switch-over">
            <Input
              aria-label="Manual switch-over verification note"
              value={verificationNote}
              onChange={e => setVerificationNote(e.target.value)}
              placeholder="Updated application credentials and verified healthy DB connections."
              autoComplete="off"
            />
          </Field>
          {requiresProtectedConfirmation && environmentName && (
            <Field label={`Type ${environmentName} to confirm completion`}>
              <Input
                aria-label="Protected manual completion confirmation"
                value={confirmation}
                onChange={e => setConfirmation(e.target.value)}
                autoComplete="off"
              />
            </Field>
          )}
          <div className="flex gap-2">
            <Button type="submit" size="xs" disabled={reconciling}>Record switch-over as complete</Button>
            <Button type="button" size="xs" variant="ghost" onClick={() => setMode(null)}>Close</Button>
          </div>
        </form>
      )}
    </div>
  );
}
