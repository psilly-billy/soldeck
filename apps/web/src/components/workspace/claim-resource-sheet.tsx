'use client';

/**
 * "This is mine": claim an orphaned resource that is listed read-only as another Soldeck install's
 * (or as this install's, for an environment this install has no record of).
 *
 * You pick one of this project's environments (not one in install conflict) and type the
 * resource's exact name. The server records the claim and the worker checks for a live
 * install (the environment's install marker in the state bucket) before preparing the usual import
 * preview, and again right before importing. A claim only changes Soldeck's records, so it is never
 * gated on a Google permission.
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import Link from 'next/link';
import { CheckCircle2, LoaderCircle, ShieldAlert } from 'lucide-react';
import { WorkerProgress, WorkerWaitNoteWhenStopped } from '@/components/worker-status';
import {
  CLAIM_LABEL, CLAIM_RISK_EXPLANATION, CLAIM_UNSUPPORTED_TYPE_REFUSAL, shortInstallId,
  type ForeignInstallMarker, type InstallConflict, type OwnershipChange,
} from '@soldeck/core';
import { cn } from 'cn';
import { Sensitive } from '@/components/sensitive';
import { Button } from '@/components/ui/button';
import { GatedButton } from '@/components/ui/gated-button';
import { Input } from '@/components/ui/input';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { PreviewSummary } from '@/components/services/ownership-change-sheet';
import { errorMessage, fetchJson, isAbortError, isOverrideCancelled, sendJson, sendWithOverrides } from '@/lib/api';
import { plainMessage } from '@/lib/plain-messages';
import { resourceDetailHref } from '@/lib/workspace-urls';
import type { WorkspaceResource } from './model';
import { InlineAlert } from './primitives';

const POLL_MS = 1500;
/** A visible border and the page background, so a field you type into never reads as disabled. */
const EDITABLE_FIELD = 'rounded-lg border-input bg-background';
/** A claim in these states holds the environment's one ownership change until it is cancelled or expires. */
const PENDING_CLAIM = new Set<OwnershipChange['status']>(['planning', 'awaiting_confirmation']);

function cancelClaim(changeId: string): Promise<unknown> {
  return sendJson(`/api/ownership-changes/${encodeURIComponent(changeId)}/cancel`, {}).catch(() => undefined);
}

export interface ClaimEnvironment {
  id: string;
  name: string;
  protectionTier: string;
  installConflict?: InstallConflict;
}

/** What a list needs to offer the claim: which environments can receive it. */
export interface ClaimOptions {
  /** This project's environments (the claim target must be on the resource's project). */
  environments: readonly ClaimEnvironment[];
  disconnected?: boolean;
  /** Called when a claim settles (the list should reload its inventory). */
  onSettled?: () => void;
}

/** Environments a claim may target: this project's, none in install conflict. */
export function claimTargets(environments: readonly ClaimEnvironment[]): ClaimEnvironment[] {
  return environments.filter(environment => !environment.installConflict);
}

/** Why the claim button is disabled for this row, or null. */
export function claimGate(resource: Pick<WorkspaceResource, 'kind' | 'origin'>, options: ClaimOptions): string | null {
  if (resource.origin !== 'external' || resource.kind !== 'service') return CLAIM_UNSUPPORTED_TYPE_REFUSAL;
  if (options.disconnected) return 'Reconnect this GCP project from Projects to claim a resource.';
  if (!claimTargets(options.environments).length) {
    return 'No environment of this project can receive it: every one is from another install\'s database.';
  }
  return null;
}

function makeRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return '00000000-0000-4000-8000-' + Math.random().toString(16).slice(2, 14).padEnd(12, '0');
}

/** "Standard" / "Protected" for an environment's protection tier. */
export function tierLabel(tier: string): string {
  return tier === 'protected' ? 'Protected' : 'Standard';
}

/**
 * Who made the resource, in plain words. The environment is named when this install knows it;
 * label keys and raw ids never show (a short install id is the one secondary detail).
 */
function KnownLabels({ marker, environments }: { marker: ForeignInstallMarker; environments: readonly ClaimEnvironment[] }) {
  const unrecorded = marker.owner === 'this_install_unrecorded';
  const known = marker.environmentId ? environments.find(environment => environment.id === marker.environmentId) : undefined;
  return (
    <dl className="grid gap-1.5 rounded-xl border border-border bg-card p-3.5 text-xs" data-claim-labels="">
      <div className="flex flex-wrap justify-between gap-2">
        <dt className="text-muted-foreground">Made by</dt>
        <dd className="text-right text-foreground">
          {unrecorded ? 'This Soldeck install' : 'Another Soldeck install'}
          {!unrecorded && (
            <span className="block text-muted-foreground">
              {marker.installId ? (
                <>Install <Sensitive value={shortInstallId(marker.installId)} what="install ID" /></>
              ) : 'Made before Soldeck recorded install ids'}
            </span>
          )}
        </dd>
      </div>
      <div className="flex flex-wrap justify-between gap-2">
        <dt className="text-muted-foreground">Environment</dt>
        <dd className="text-right text-foreground">
          {known ? known.name : marker.environmentId ? 'An environment this install doesn\'t know' : 'Not recorded on the resource'}
        </dd>
      </div>
    </dl>
  );
}

export function ClaimResourceSheet({ open, onOpenChange, resource, options }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  resource: WorkspaceResource;
  options: ClaimOptions;
}) {
  const marker = resource.external?.foreignInstall ?? null;
  const targets = claimTargets(options.environments);
  const [environmentId, setEnvironmentId] = useState(targets[0]?.id ?? '');
  const [typed, setTyped] = useState('');
  const [environmentTyped, setEnvironmentTyped] = useState('');
  const [change, setChange] = useState<OwnershipChange | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const inputId = useId();
  const { onSettled } = options;
  // The latest claim and whether the sheet is still open, for close and unmount handling.
  const changeRef = useRef<OwnershipChange | null>(null);
  changeRef.current = change;
  const openRef = useRef(open);
  openRef.current = open;

  // Leaving the page with a claim still prepared or waiting: cancel it, as closing the sheet does.
  useEffect(() => () => {
    const pending = changeRef.current;
    if (pending && PENDING_CLAIM.has(pending.status)) void cancelClaim(pending.id);
  }, []);

  useEffect(() => {
    if (open) return;
    setChange(null);
    setTyped('');
    setEnvironmentTyped('');
    setError('');
  }, [open]);

  useEffect(() => {
    if (!open || !change || (change.status !== 'planning' && change.status !== 'executing')) return;
    const controller = new AbortController();
    // Catches its own errors and shows them.
    const poll = async () => {
      try {
        const next = await fetchJson<OwnershipChange>(`/api/ownership-changes/${encodeURIComponent(change.id)}`,
          { signal: controller.signal });
        if (controller.signal.aborted) return;
        setChange(next);
        if (next.status === 'succeeded' || next.status === 'failed') onSettled?.();
      } catch (pollError) {
        if (!controller.signal.aborted && !isAbortError(pollError)) setError(errorMessage(pollError, 'Could not read the claim status.'));
      }
    };
    const timer = setTimeout(() => void poll(), POLL_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [change, onSettled, open]);

  const target = targets.find(item => item.id === (change?.environmentId ?? environmentId));
  const isProtected = target?.protectionTier === 'protected';
  const nameMatches = typed === resource.name;

  const start = useCallback(async () => {
    if (submitting || !nameMatches || !environmentId) return;
    setSubmitting(true);
    setError('');
    try {
      const started = await sendWithOverrides<OwnershipChange>(`/api/external-resources/${encodeURIComponent(resource.id)}/claim`,
        { requestId: makeRequestId(), environmentId, confirmationName: typed });
      // Closed while the request was on its way: nobody will confirm it, so cancel it at once.
      if (!openRef.current) {
        if (PENDING_CLAIM.has(started.status)) void cancelClaim(started.id);
        return;
      }
      setChange(started);
    } catch (requestError) {
      if (isOverrideCancelled(requestError)) return;
      setError(errorMessage(requestError, 'Could not start the claim.'));
    } finally {
      setSubmitting(false);
    }
  }, [environmentId, nameMatches, resource.id, submitting, typed]);

  const confirm = useCallback(async () => {
    if (submitting || !change?.previewDigest) return;
    setSubmitting(true);
    setError('');
    try {
      setChange(await sendWithOverrides<OwnershipChange>(`/api/ownership-changes/${encodeURIComponent(change.id)}/confirm`, {
        previewDigest: change.previewDigest, ...(isProtected ? { confirmationText: environmentTyped } : {}),
      }));
    } catch (confirmError) {
      if (isOverrideCancelled(confirmError)) return;
      setError(errorMessage(confirmError, 'Could not confirm the claim.'));
    } finally {
      setSubmitting(false);
    }
  }, [change, environmentTyped, isProtected, submitting]);

  const cancel = useCallback(async () => {
    if (!change) return onOpenChange(false);
    setSubmitting(true);
    try {
      await sendJson(`/api/ownership-changes/${encodeURIComponent(change.id)}/cancel`, {});
      changeRef.current = null;
      onOpenChange(false);
    } catch (cancelError) {
      setError(errorMessage(cancelError, 'Could not cancel the claim.'));
    } finally {
      setSubmitting(false);
    }
  }, [change, onOpenChange]);

  // Closing the sheet (X, Escape, click outside) abandons a claim that is still being prepared or is
  // waiting for confirmation: cancel it, so it does not keep the environment busy until it expires.
  const handleOpenChange = useCallback((next: boolean) => {
    if (!next && change && PENDING_CLAIM.has(change.status)) {
      // Cleared first, so the unmount clean-up does not cancel it a second time.
      changeRef.current = null;
      void cancelClaim(change.id);
    }
    openRef.current = next;
    onOpenChange(next);
  }, [change, onOpenChange]);

  const liveCheck = change?.preview?.claim?.liveCheck;

  return (
    <Sheet open={open} onOpenChange={handleOpenChange}>
      <SheetContent className="flex w-full flex-col gap-5 overflow-y-auto sm:max-w-xl" data-claim-sheet="">
        <SheetHeader>
          <SheetTitle className="flex items-center gap-2 break-words">
            <ShieldAlert className="size-4 text-destructive" aria-hidden="true" />
            <span>Claim <span className="font-mono">{resource.name}</span>?</span>
          </SheetTitle>
          <SheetDescription>
            {CLAIM_LABEL}: adds this Cloud Run service to one of this install&apos;s environments, the same way Adopt does.
          </SheetDescription>
        </SheetHeader>

        <InlineAlert tone="danger" title="Claim only an orphan">{CLAIM_RISK_EXPLANATION}</InlineAlert>
        {marker && <KnownLabels marker={marker} environments={options.environments} />}
        {error && <InlineAlert title={`${resource.name} was not claimed`}>{error}</InlineAlert>}

        {!change && (
          <form className="grid gap-4" onSubmit={event => { event.preventDefault(); void start(); }}>
            <ul className="grid gap-1.5 text-[13px] leading-relaxed text-muted-foreground">
              <li>Before anything changes, Soldeck checks its records bucket in this project to see whether another Soldeck install
                still manages this environment. If one does, the claim is refused. If the bucket cannot be read, it is refused too.</li>
              <li>Claiming only adds the service to Soldeck&apos;s records. Nothing changes in GCP: its configuration and labels stay as they are.</li>
            </ul>
            <label className="grid gap-1.5 text-[13px] font-medium text-foreground">
              Environment
              <NativeSelect aria-label="Environment" value={environmentId} onChange={event => setEnvironmentId(event.target.value)}>
                {targets.map(environment => (
                  <NativeSelectOption key={environment.id} value={environment.id}>
                    {environment.name} ({tierLabel(environment.protectionTier)})
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </label>
            <div className="grid gap-1.5">
              <label htmlFor={inputId} className="block text-[13px] font-medium text-foreground">
                Type <span className="select-all break-words font-mono font-semibold">{resource.name}</span> to confirm
              </label>
              <Input id={inputId} value={typed} onChange={event => setTyped(event.target.value)} disabled={submitting}
                autoComplete="off" autoCapitalize="none" spellCheck={false}
                className={cn('font-mono text-[13px] md:text-[13px]', EDITABLE_FIELD)} />
            </div>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" disabled={submitting} onClick={() => onOpenChange(false)}>Cancel</Button>
              {/* Only a preview: nothing changes yet, so it is not styled as the destructive step. */}
              <Button type="submit" disabled={submitting || !nameMatches || !environmentId}>
                {submitting && <LoaderCircle className="animate-spin" aria-hidden="true" />}
                Check and preview claim
              </Button>
            </div>
          </form>
        )}

        {change && (change.status === 'planning' || change.status === 'executing') && (
          <div className="grid gap-2 rounded-xl border border-border bg-card p-4" aria-busy="true">
            <div className="flex items-center gap-2.5 text-sm font-medium text-foreground">
              <WorkerProgress label={change.status === 'planning'
                ? 'Checking for a live install and preparing the import preview…'
                : 'Checking again for a live install and importing…'} />
            </div>
            <WorkerWaitNoteWhenStopped />
          </div>
        )}

        {change?.status === 'awaiting_confirmation' && change.preview && (
          <div className="grid gap-4">
            {liveCheck && (
              <InlineAlert tone={liveCheck.outcome === 'cannot_tell' ? 'warning' : 'info'} title="Live install check">
                <span data-claim-live-check="">{plainMessage(liveCheck.message)}</span>
              </InlineAlert>
            )}
            <PreviewSummary preview={change.preview} action="adopt" />
            {change.preview.canConfirm && isProtected && (
              <label className="grid gap-1.5 text-[13px] font-medium text-foreground">
                Type <code className="font-mono">{target?.name}</code> to confirm in this Protected Environment
                <Input aria-label={`Type ${target?.name} to confirm`} value={environmentTyped} className={EDITABLE_FIELD}
                  onChange={event => setEnvironmentTyped(event.target.value)} />
              </label>
            )}
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" disabled={submitting} onClick={() => void cancel()}>Cancel claim</Button>
              <Button type="button" variant="destructive"
                disabled={submitting || !change.preview.canConfirm || (isProtected && environmentTyped !== target?.name)}
                onClick={() => void confirm()}>
                {submitting && <LoaderCircle className="animate-spin" aria-hidden="true" />}
                Confirm claim
              </Button>
            </div>
          </div>
        )}

        {change?.status === 'succeeded' && (
          <div className="grid gap-4">
            <InlineAlert tone="success" title="Claimed">
              {resource.name} is now an adopted service of {target?.name ?? 'the chosen environment'}. Its configuration stays external.
            </InlineAlert>
            <div className="flex justify-end gap-2">
              <Link href={resourceDetailHref({ kind: 'service', origin: 'managed', id: change.managedResourceId })}
                className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-primary px-3.5 text-xs font-medium text-primary-foreground hover:bg-primary/90">
                <CheckCircle2 className="size-3.5" aria-hidden="true" />
                Open service
              </Link>
              <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Done</Button>
            </div>
          </div>
        )}

        {change && ['failed', 'cancelled', 'expired', 'recovery_required'].includes(change.status) && (
          <div className="grid gap-4">
            <InlineAlert tone={change.status === 'failed' || change.status === 'recovery_required' ? 'danger' : 'warning'}
              title={change.status === 'failed' ? 'Not claimed' : change.status === 'recovery_required' ? 'Needs recovery' : 'Claim stopped'}>
              <span data-claim-error="">{plainMessage(change.errorMessage) ?? 'The claim did not complete.'}</span>
            </InlineAlert>
            <div className="flex justify-end">
              <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Close</Button>
            </div>
          </div>
        )}
      </SheetContent>
    </Sheet>
  );
}

/** The row action. Visible on every row; disabled, with the reason, when it cannot be used. */
export function ClaimResourceButton({ resource, options }: { resource: WorkspaceResource; options: ClaimOptions }) {
  const [open, setOpen] = useState(false);
  const reason = claimGate(resource, options);
  return (
    <>
      <GatedButton type="button" size="sm" variant="outline" reason={reason} onClick={() => setOpen(true)}
        wrapperClassName="ml-auto" className={reason ? undefined : 'ml-auto'} data-claim-button="">
        {CLAIM_LABEL}
      </GatedButton>
      {!reason && open && <ClaimResourceSheet open={open} onOpenChange={setOpen} resource={resource} options={options} />}
    </>
  );
}
