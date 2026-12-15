'use client';

import { useId, useMemo, useState } from 'react';
import Link from 'next/link';
import {
  ChevronDown, Info, KeyRound, LoaderCircle, Plus, RefreshCw, Search, ShieldAlert, Trash2,
} from 'lucide-react';
import { cn } from 'cn';
import type { ProjectServiceAccount } from '@soldeck/core';
import { useProjectAccess } from '@/components/project-access';
import { Sensitive, SensitivePrincipal, SensitiveServiceAccount, useSensitivePreferences, SensitiveText } from '@/components/sensitive';
import { Button, buttonVariants } from '@/components/ui/button';
import { GatedButton } from '@/components/ui/gated-button';
import { Input } from '@/components/ui/input';
import { AccountAccessStrip } from './account-access-strip';
import { AccessMembers } from './access-members';
import { IamBindingDialog } from './iam-binding-dialog';
import { useIam } from './iam-context';
import {
  CREATE_SERVICE_ACCOUNT_PERMISSION, SET_IAM_POLICY_PERMISSION, filterBindings, isBroadProjectRole, memberCaution,
  serviceAccountStatePermission, systemServiceAccount,
} from './iam-model';
import { IamCreateServiceAccountDialog, IamServiceAccountStateDialog } from './iam-service-account-dialog';
import { InlineAlert, Panel, SectionHeader, StatusPill } from './primitives';
import { SystemBadge } from './system-resources';
import { accessEscalationNote } from '../../../../../packages/core/src/iam-escalation-roles';

/** A cached read that is older than a day or was invalidated by a change: plain words, with when on hover. */
function OutOfDatePill({ observedAt }: { observedAt: string | null }) {
  return (
    <StatusPill tone="warning" title={observedAt ? `Last read ${new Date(observedAt).toLocaleString()}. Use Check access to refresh it.` : 'Use Check access to refresh it.'}>
      May be out of date
    </StatusPill>
  );
}

/**
 * The project's Access page: a front-end to Google Cloud IAM for the signed-in Google account.
 * Soldeck adds no rules of its own. A control is disabled only when the account lacks the GCP
 * permission (or the project is disconnected); everything else, including Owner and Editor, your
 * own access and Soldeck's service accounts, can be changed, with an "Are you sure?" from the
 * server where it matters.
 */
export function IamTab({
  googleEmail = null,
  disconnected = false,
  onReconnect,
  embedded = false,
  collapsibleAdvanced = false,
  advancedOpen: controlledAdvancedOpen,
  onAdvancedOpenChange,
}: {
  googleEmail?: string | null;
  disconnected?: boolean;
  /** Opens the workspace Reconnect dialog when the project is disconnected. */
  onReconnect?: () => void;
  /** True when rendered inside Settings → Access & setup (uses the parent section heading). */
  embedded?: boolean;
  /** Collapses raw IAM bindings and service accounts under an "Advanced" heading. */
  collapsibleAdvanced?: boolean;
  advancedOpen?: boolean;
  onAdvancedOpenChange?: (open: boolean) => void;
}) {
  const { iam, loading, checking, loadError, checkError, reload, runCheck } = useIam();
  const { gate } = useProjectAccess();
  const { hideSensitive } = useSensitivePreferences();
  const [query, setQuery] = useState('');
  const [notice, setNotice] = useState('');
  // The request's correlation id stays out of the visible notice: it is offered as a hover reference only.
  const [noticeRef, setNoticeRef] = useState('');
  const showNotice = (text: string, correlationId?: string) => { setNotice(text); setNoticeRef(correlationId ?? ''); };
  const [uncontrolledAdvancedOpen, setUncontrolledAdvancedOpen] = useState(!collapsibleAdvanced);
  const advancedPanelId = useId();
  const advancedOpen = collapsibleAdvanced
    ? (controlledAdvancedOpen ?? uncontrolledAdvancedOpen)
    : true;
  const setAdvancedOpen = (next: boolean) => {
    if (onAdvancedOpenChange) onAdvancedOpenChange(next);
    else setUncontrolledAdvancedOpen(next);
  };

  const [bindingDialog, setBindingDialog] = useState<{
    action: 'grant' | 'revoke';
    member?: string;
    role?: string;
  } | null>(null);
  const [createSaOpen, setCreateSaOpen] = useState(false);
  const [stateSaTarget, setStateSaTarget] = useState<ProjectServiceAccount | null>(null);

  const disconnectedReason = disconnected ? 'Reconnect this project before changing access.' : null;
  /** Why IAM changes are blocked, or null. Controls stay visible, disabled with this reason. */
  const mutateReason = disconnectedReason ?? gate(SET_IAM_POLICY_PERMISSION);
  const createSaReason = disconnectedReason ?? gate(CREATE_SERVICE_ACCOUNT_PERMISSION);
  const checkDisabledReason = disconnected
    ? 'This project is disconnected. Reconnect it before checking access.'
    : undefined;

  /** After an etag conflict, re-read the policy; true only when a fresh policy with an etag came back. */
  async function refreshAfterConflict() {
    const updated = await runCheck();
    return Boolean(
      updated &&
      updated.policy.status === 'available' &&
      !updated.policy.stale &&
      updated.policy.data?.etag,
    );
  }

  const policyBindings = useMemo(() => iam?.policy.data?.bindings ?? [], [iam]);
  const filteredBindings = useMemo(() => filterBindings(policyBindings, query), [policyBindings, query]);

  const advancedContent = iam ? (
    <div className="grid gap-4">
      {/* Project IAM bindings */}
      <Panel className="grid gap-4 p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-semibold text-foreground">Project IAM bindings</h3>
            {iam.policy.stale && <OutOfDatePill observedAt={iam.policy.observedAt} />}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-2 size-3.5 text-muted-foreground" aria-hidden="true" />
              <Input
                type="search"
                aria-label="Filter IAM bindings"
                placeholder="Filter role, principal, condition…"
                value={query}
                className="h-8 pl-8 text-xs"
                onChange={event => setQuery(event.target.value)}
              />
            </div>
            <GatedButton
              type="button" size="sm"
              reason={mutateReason ?? (iam.policy.data?.etag ? null : 'Check access first so Soldeck has the current access policy.')}
              onClick={() => setBindingDialog({ action: 'grant' })}
            >
              <Plus className="size-3.5" aria-hidden="true" />
              Grant role
            </GatedButton>
          </div>
        </div>

        {iam.policy.error && (
          <InlineAlert tone="warning" title={iam.policy.error.message}>
            Seeing project roles needs <code className="font-mono">resourcemanager.projects.getIamPolicy</code> for your Google account.
          </InlineAlert>
        )}

        {iam.policy.data && filteredBindings.length === 0 ? (
          <p className="text-xs text-muted-foreground">No IAM bindings match the current filter.</p>
        ) : iam.policy.data && (
          <ul className="grid gap-2">
            {filteredBindings.map((binding, idx) => (
              <li key={`${binding.role}-${idx}`} className="grid gap-2 rounded-lg border border-border bg-muted/20 p-3 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono font-semibold text-foreground">{binding.role}</span>
                    {isBroadProjectRole(binding.role) && <StatusPill tone="warning">Broad role</StatusPill>}
                    {accessEscalationNote(binding.role) && (
                      <StatusPill tone="warning" title={accessEscalationNote(binding.role) ?? undefined}>Can raise its own access</StatusPill>
                    )}
                    {binding.condition && <StatusPill tone="neutral">Conditional (read-only)</StatusPill>}
                  </div>
                </div>
                {binding.condition && (
                  <p className="rounded bg-card px-2 py-1 font-mono text-[11px] text-muted-foreground">
                    {binding.condition.title}: {binding.condition.expression}
                  </p>
                )}
                <ul className="grid gap-1">
                  {binding.members.map(member => {
                    // Google-managed agents and Soldeck's own accounts get a caution, never a lock.
                    const caution = memberCaution(member, iam.systemServiceAccounts);
                    const system = systemServiceAccount(member, iam.systemServiceAccounts);
                    return (
                      <li key={member} className="flex flex-wrap items-center justify-between gap-2 font-mono text-[11px] text-foreground">
                        <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                          <span className="break-all"><SensitivePrincipal principal={member} /></span>
                          {system && <SystemBadge reason={system.reason} className="font-sans" />}
                        </span>
                        {!binding.condition && (
                          <div className="flex flex-wrap items-center gap-2 font-sans">
                            {caution && (
                              <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
                                <Info className="size-3" aria-hidden="true" />
                                {caution}
                              </span>
                            )}
                            <GatedButton
                              type="button"
                              size="xs"
                              variant="ghost"
                              reason={mutateReason}
                              aria-label={hideSensitive && member !== 'allUsers' && member !== 'allAuthenticatedUsers'
                                ? `Revoke ${binding.role}`
                                : `Revoke ${binding.role} from ${member}`}
                              onClick={() => setBindingDialog({ action: 'revoke', member, role: binding.role })}
                            >
                              <Trash2 className="size-3" aria-hidden="true" />
                              Revoke
                            </GatedButton>
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </li>
            ))}
          </ul>
        )}
      </Panel>

      {/* Service accounts */}
      <Panel className="grid gap-4 p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-semibold text-foreground">Service accounts in this project</h3>
            {iam.serviceAccounts.stale && <OutOfDatePill observedAt={iam.serviceAccounts.observedAt} />}
          </div>
          <GatedButton type="button" size="sm" variant="outline" reason={createSaReason} onClick={() => setCreateSaOpen(true)}>
            <Plus className="size-3.5" aria-hidden="true" />
            Create service account
          </GatedButton>
        </div>
        <p className="text-xs text-muted-foreground">
          Every service account created in this project, with or without project roles. Members lists only accounts that have project roles.
        </p>

        {iam.warnings.length > 0 && (
          <InlineAlert tone="warning" title="Broad service account roles detected">
            <ul className="grid gap-1">
              {iam.warnings.map((w, idx) => (
                <li key={`${w.code}-${idx}`} className="flex items-center gap-1.5">
                  <ShieldAlert className="size-3.5 shrink-0" aria-hidden="true" />
                  <SensitiveText text={w.message} />
                </li>
              ))}
            </ul>
          </InlineAlert>
        )}

        {iam.serviceAccounts.error && (
          <InlineAlert tone="warning" title={iam.serviceAccounts.error.message}>
            Listing service accounts needs <code className="font-mono">iam.serviceAccounts.list</code> for your Google account.
          </InlineAlert>
        )}

        {iam.serviceAccounts.data && iam.serviceAccounts.data.length === 0 ? (
          <p className="text-xs text-muted-foreground">No service accounts found in this project.</p>
        ) : iam.serviceAccounts.data && (
          <ul className="grid gap-2">
            {iam.serviceAccounts.data.map(sa => {
              const system = systemServiceAccount(sa.email, iam.systemServiceAccounts);
              return (
                <li key={sa.email} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/20 p-3 text-xs" data-testid="project-service-account">
                  <div className="grid min-w-0 gap-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="break-all font-mono font-semibold text-foreground"><SensitiveServiceAccount email={sa.email} /></span>
                      <StatusPill tone={sa.disabled ? 'warning' : 'success'}>
                        {sa.disabled ? 'Disabled' : 'Enabled'}
                      </StatusPill>
                      {system && <SystemBadge reason={system.reason} />}
                    </div>
                    {sa.displayName && <span className="text-muted-foreground">{sa.displayName}</span>}
                    {system && <span className="text-muted-foreground">{system.reason}</span>}
                  </div>
                  <GatedButton
                    type="button"
                    size="xs"
                    variant="outline"
                    reason={disconnectedReason ?? gate(serviceAccountStatePermission(Boolean(sa.disabled)))}
                    aria-label={hideSensitive
                      ? `${sa.disabled ? 'Enable' : 'Disable'} service account`
                      : `${sa.disabled ? 'Enable' : 'Disable'} ${sa.email}`}
                    onClick={() => setStateSaTarget(sa)}
                  >
                    {sa.disabled ? 'Enable' : 'Disable'}
                  </GatedButton>
                </li>
              );
            })}
          </ul>
        )}
      </Panel>
    </div>
  ) : null;

  return (
    <div className={cn('grid gap-5', !embedded && 'max-w-5xl gap-6')}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        {/* Embedded: the section above already says what this is; no second intro line. */}
        {embedded ? <span aria-hidden="true" /> : (
          <SectionHeader
            title="Access & IAM"
            description="What your Google account can do here, who else has access to this project, and its service accounts."
          />
        )}
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={disconnected || checking || loading}
            title={checkDisabledReason}
            onClick={() => void runCheck()}
          >
            {checking ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" /> : <RefreshCw className="size-3.5" aria-hidden="true" />}
            {checking ? 'Checking access…' : 'Check access'}
          </Button>
        </div>
      </div>

      {disconnected && (
        <InlineAlert tone="warning" title="Project disconnected">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="min-w-0 flex-1">
              This project is disconnected. Reconnect it first to see and change its access.
            </p>
            {onReconnect ? (
              <Button type="button" size="xs" variant="outline" onClick={onReconnect}>
                <RefreshCw className="size-3" aria-hidden="true" />
                Reconnect
              </Button>
            ) : (
              <Link href="/" className={buttonVariants({ variant: 'outline', size: 'xs' })}>
                Reconnect from Projects
              </Link>
            )}
          </div>
        </InlineAlert>
      )}
      {loadError && <InlineAlert tone="danger" title="Could not load project access">{loadError}</InlineAlert>}
      {checkError && <InlineAlert tone="warning" title="Access check notice">{checkError}</InlineAlert>}
      {notice && (
        <InlineAlert tone="success">
          <span title={noticeRef ? `Reference for support: ${noticeRef}` : undefined} data-correlation-id={noticeRef || undefined}>{notice}</span>
        </InlineAlert>
      )}

      {/* My access: what the signed-in Google account can do, read from Google. */}
      <Panel className="grid gap-3 p-5">
        <h3 className="flex items-center gap-2 text-sm font-semibold text-foreground">
          <KeyRound className="size-4 text-muted-foreground" aria-hidden="true" />
          My access
        </h3>
        <p className="text-xs text-muted-foreground">
          {googleEmail
            ? <>Signed in with Google as <span className="font-mono text-foreground"><Sensitive value={googleEmail} what="email address" /></span>. Soldeck uses your own Google login and nothing more.</>
            : 'Soldeck uses your own Google login and nothing more.'}
        </p>
        <AccountAccessStrip disconnected={disconnected} />
        {iam && (
          <>
            <p className="text-xs text-muted-foreground">{iam.viewer.caveat}</p>
            {iam.policy.status !== 'available' ? (
              <p className="text-xs text-muted-foreground">Your direct roles show once the project&apos;s access list can be read.</p>
            ) : iam.viewer.directBindings.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                No direct roles for your account in this project. Roles from the organization, a folder or a group may still apply.
              </p>
            ) : (
              <ul className="flex flex-wrap gap-1.5" aria-label="Your direct roles">
                {iam.viewer.directBindings.map((binding, idx) => (
                  <li key={`${binding.role}-${idx}`} className="rounded-md border border-border bg-muted/30 px-2.5 py-1 font-mono text-[11px] text-foreground">
                    {binding.role}
                    {binding.condition && <span className="ml-1.5 text-warning">({binding.condition.title})</span>}
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </Panel>

      {loading && !iam ? (
        <Panel className="p-5 text-xs text-muted-foreground">Loading project access…</Panel>
      ) : iam && (
        <>
          <AccessMembers
            iam={iam}
            disconnected={disconnected}
            onChanged={(result, summary) => {
              showNotice(result.status === 'no_change'
                ? 'Access already up to date.'
                : `${summary}. Google Cloud can take a minute to apply it.`, result.correlationId);
              void reload();
            }}
            onEtagConflict={refreshAfterConflict}
          />

          {/* Raw IAM bindings and service accounts */}
          {collapsibleAdvanced ? (
            <Panel className="overflow-hidden">
              <button
                type="button"
                aria-expanded={advancedOpen}
                aria-controls={advancedPanelId}
                onClick={() => setAdvancedOpen(!advancedOpen)}
                className="flex w-full items-center justify-between gap-3 px-5 py-3.5 text-left transition-colors hover:bg-muted/40 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
              >
                <span className="grid min-w-0 gap-0.5">
                  <span className="flex flex-wrap items-center gap-2 text-sm font-semibold text-foreground">
                    Advanced: IAM bindings &amp; service accounts
                    {iam.policy.data && (
                      <span className="rounded-md bg-muted px-1.5 py-0.5 font-mono text-[11px] font-medium tabular-nums text-muted-foreground">
                        {policyBindings.length} {policyBindings.length === 1 ? 'role' : 'roles'}
                      </span>
                    )}
                    {iam.serviceAccounts.data && (
                      <span className="rounded-md bg-muted px-1.5 py-0.5 font-mono text-[11px] font-medium tabular-nums text-muted-foreground">
                        {iam.serviceAccounts.data.length} service {iam.serviceAccounts.data.length === 1 ? 'account' : 'accounts'} in project
                      </span>
                    )}
                    {iam.warnings.length > 0 && (
                      <StatusPill tone="warning">{iam.warnings.length} warning{iam.warnings.length === 1 ? '' : 's'}</StatusPill>
                    )}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    Single project roles (grant or revoke one at a time, roles with conditions) and every service account in the project.
                  </span>
                </span>
                <ChevronDown
                  size={16}
                  className={cn('shrink-0 text-muted-foreground transition-transform duration-150', advancedOpen && 'rotate-180')}
                  aria-hidden="true"
                />
              </button>
              {advancedOpen && (
                <div id={advancedPanelId} className="border-t border-border bg-muted/15 p-4">
                  {advancedContent}
                </div>
              )}
            </Panel>
          ) : (
            advancedContent
          )}

          <IamBindingDialog
            open={bindingDialog !== null}
            onOpenChange={open => { if (!open) setBindingDialog(null); }}
            targetId={iam.cloudTargetId}
            action={bindingDialog?.action ?? 'grant'}
            initialMember={bindingDialog?.member ?? ''}
            initialRole={bindingDialog?.role ?? ''}
            etag={iam.policy.data?.etag ?? ''}
            systemAccounts={iam.systemServiceAccounts}
            onSuccess={result => {
              showNotice(`IAM binding ${result.status === 'no_change' ? 'already up to date' : 'updated'}.`, result.correlationId);
              void reload();
            }}
            onEtagConflict={refreshAfterConflict}
          />

          <IamCreateServiceAccountDialog
            open={createSaOpen}
            onOpenChange={setCreateSaOpen}
            targetId={iam.cloudTargetId}
            onSuccess={result => {
              showNotice('Service account created.', result.correlationId);
              void reload();
            }}
          />

          <IamServiceAccountStateDialog
            account={stateSaTarget}
            onOpenChange={open => { if (!open) setStateSaTarget(null); }}
            targetId={iam.cloudTargetId}
            onSuccess={result => {
              showNotice(stateSaTarget ? `Service account ${stateSaTarget.disabled ? 'enabled' : 'disabled'}.` : 'Service account updated.', result.correlationId);
              void reload();
            }}
          />
        </>
      )}
    </div>
  );
}
