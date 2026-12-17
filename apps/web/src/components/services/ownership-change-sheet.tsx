'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import {
  AlertTriangle, ArrowUpRight, CheckCircle2, Database, KeyRound, LoaderCircle, RefreshCw, ShieldAlert, Unlink,
} from 'lucide-react';
import type {
  AdoptionDependency, OwnershipChange, OwnershipPreview,
} from '@soldeck/core';
import { RelativeTime } from '@/components/relative-time';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { InlineAlert, StatusPill } from '@/components/workspace/primitives';
import { WorkerProgress, WorkerWaitNoteWhenStopped } from '@/components/worker-status';
import { errorMessage, fetchJson, isAbortError, isOverrideCancelled, sendJson, sendWithOverrides } from '@/lib/api';
import { plainMessage } from '@/lib/plain-messages';
import { resourceDetailHref } from '@/lib/workspace-urls';
import { useConsoleHref } from '@/components/google-account';

const POLL_MS = 1500;
const ACTIVE_STATUS = new Set(['planning', 'executing']);

export interface AdoptionEnvironmentOption {
  id: string;
  name: string;
  protectionTier: 'standard' | 'protected' | string;
}

export interface OwnershipChangeSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  action: 'adopt' | 'release';
  resourceId: string;
  serviceName: string;
  region: string;
  environments: AdoptionEnvironmentOption[];
  defaultEnvironmentId?: string;
  existingChange?: OwnershipChange | null;
  onSettled?: (change: OwnershipChange) => void;
}

function makeRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return '00000000-0000-4000-8000-' + Math.random().toString(16).slice(2, 14).padEnd(12, '0');
}

function dependencyLabel(dep: AdoptionDependency): string {
  return dep.resolution === 'resolved' ? 'In inventory'
    : dep.resolution === 'unread' ? 'Scope unread'
      : 'Not in inventory';
}

function dependencyTone(dep: AdoptionDependency): 'success' | 'warning' | 'neutral' {
  return dep.resolution === 'resolved' ? 'success'
    : dep.resolution === 'unread' ? 'warning'
      : 'neutral';
}

export function PreviewSummary({ preview, action }: { preview: OwnershipPreview; action: 'adopt' | 'release' }) {
  const consoleHref = useConsoleHref();
  const blockers = preview.limitations.filter(item => item.severity === 'blocking');
  const preserved = preview.limitations.filter(item => item.severity === 'preserved');
  const isRelease = action === 'release';

  return (
    <div className="grid gap-4">
      <div className="rounded-xl border border-border bg-card p-3.5 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-semibold text-foreground">
            {isRelease
              ? `Forget ${preview.forgets} · Destroy 0`
              : `Import ${preview.imports} · Create ${preview.diff.toCreate} · Update ${preview.diff.toUpdate} · Destroy ${preview.diff.toDestroy}`}
          </span>
        </div>
        <p className="mt-1.5 text-muted-foreground">
          {isRelease
            ? "Removes only Soldeck's record of this service. Your live Cloud Run service stays running untouched in GCP."
            : 'Adopted · configuration remains external. Soldeck imports ownership without modifying live image, traffic, IAM, secrets, or networking.'}
        </p>
      </div>

      {preview.setupOnConfirm && (
        <InlineAlert tone="warning" title="Setup when you confirm">
          <p className="text-xs" data-testid="adoption-setup-on-confirm">{preview.setupOnConfirm}</p>
        </InlineAlert>
      )}

      {blockers.length > 0 && (
        <InlineAlert tone="danger" title="Adoption blocked">
          <ul className="mt-1 grid gap-1.5 text-xs">
            {blockers.map((item, idx) => (
              <li key={`${item.field}-${idx}`}>
                <span className="font-mono font-medium">{item.field}</span>: {item.explanation}
              </li>
            ))}
          </ul>
        </InlineAlert>
      )}

      {preview.spec && !isRelease && (
        <section className="grid gap-1.5" aria-label="Mapped Cloud Run configuration">
          <h3 className="text-xs font-medium text-muted-foreground">Mapped runtime presets</h3>
          <dl className="grid grid-cols-2 gap-2 rounded-xl border border-border bg-card p-3 text-xs">
            <div><dt className="text-muted-foreground">CPU / Memory</dt><dd className="font-mono text-foreground">{preview.spec.cpuPreset} vCPU · {preview.spec.memoryPreset}</dd></div>
            <div><dt className="text-muted-foreground">Port / Ingress</dt><dd className="font-mono text-foreground">{preview.spec.port} · {preview.spec.ingress}</dd></div>
            <div><dt className="text-muted-foreground">Instances</dt><dd className="font-mono text-foreground">{preview.spec.minInstances ?? 0}–{preview.spec.maxInstances ?? 'auto'}</dd></div>
            <div><dt className="text-muted-foreground">Concurrency</dt><dd className="font-mono text-foreground">{preview.spec.maxConcurrency ?? 'default'}</dd></div>
          </dl>
        </section>
      )}

      {preview.dependencies.length > 0 && (
        <section className="grid gap-1.5" aria-label="Referenced GCP dependencies">
          <h3 className="text-xs font-medium text-muted-foreground">Referenced dependencies (read-only)</h3>
          <ul className="grid gap-1.5 rounded-xl border border-border bg-card p-3 text-xs">
            {preview.dependencies.map(dep => (
              <li key={`${dep.resourceType}:${dep.nativeName}`} className="flex flex-wrap items-center justify-between gap-2">
                <span className="inline-flex min-w-0 items-center gap-1.5">
                  {dep.resourceType === 'database'
                    ? <Database className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                    : <KeyRound className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />}
                  <span className="truncate font-mono text-foreground">{dep.nativeName}</span>
                </span>
                <span className="inline-flex items-center gap-2">
                  <StatusPill tone={dependencyTone(dep)}>{dependencyLabel(dep)}</StatusPill>
                  <a
                    href={consoleHref(dep.consoleUrl)}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-0.5 text-primary hover:underline"
                  >
                    Console<ArrowUpRight className="size-3" aria-hidden="true" />
                  </a>
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {preserved.length > 0 && (
        <section className="grid gap-1.5" aria-label="Preserved external settings">
          <h3 className="text-xs font-medium text-muted-foreground">Preserved external configuration</h3>
          <ul className="grid gap-1 rounded-xl border border-border bg-muted/30 p-3 text-xs text-muted-foreground">
            {preserved.map((item, idx) => (
              <li key={`${item.field}-${idx}`}>
                <span className="font-mono text-foreground">{item.field}</span>: {item.explanation}
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

export function OwnershipChangeSheet({
  open, onOpenChange, action, resourceId, serviceName, region, environments, defaultEnvironmentId,
  existingChange, onSettled,
}: OwnershipChangeSheetProps) {
  const isRelease = action === 'release';
  // The default only when it is one of the listed Environments, so what is shown is what is sent.
  const listedDefault = environments.some(env => env.id === defaultEnvironmentId) ? defaultEnvironmentId : undefined;
  const [selectedEnvId, setSelectedEnvId] = useState(listedDefault ?? environments[0]?.id ?? '');
  const [change, setChange] = useState<OwnershipChange | null>(existingChange ?? null);
  const [confirmationText, setConfirmationText] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [stalePreview, setStalePreview] = useState(false);
  const notifiedId = useRef<string | null>(null);
  const initKeyRef = useRef<string | null>(null);
  const initialEnvId = listedDefault ?? environments[0]?.id ?? '';

  useEffect(() => {
    if (!open) {
      initKeyRef.current = null;
      return;
    }
    const nextKey = `${action}:${resourceId}`;
    if (initKeyRef.current !== nextKey) {
      initKeyRef.current = nextKey;
      setSelectedEnvId(initialEnvId);
      setChange(existingChange ?? null);
      setConfirmationText('');
      setError('');
      setStalePreview(false);
      notifiedId.current = null;
    }
  }, [action, existingChange, initialEnvId, open, resourceId]);

  useEffect(() => {
    if (!open || !existingChange) return;
    setChange(current => {
      if (!current) return existingChange;
      if (current.id !== existingChange.id) return current;
      if (current.status === existingChange.status && current.completedAt === existingChange.completedAt && current.errorMessage === existingChange.errorMessage) {
        return current;
      }
      return existingChange;
    });
  }, [existingChange, open]);

  const activeEnv = environments.find(env => env.id === (change?.environmentId ?? selectedEnvId));
  const isProtected = activeEnv?.protectionTier === 'protected';
  const canConfirmProtected = !isProtected || confirmationText === activeEnv?.name;

  // Poll while planning or executing.
  useEffect(() => {
    if (!open || !change || !ACTIVE_STATUS.has(change.status)) return;
    const controller = new AbortController();
    // Catches its own errors and shows them.
    const poll = async () => {
      try {
        const next = await fetchJson<OwnershipChange>(
          `/api/ownership-changes/${encodeURIComponent(change.id)}`,
          { signal: controller.signal },
        );
        if (!controller.signal.aborted) {
          setChange(next);
          if ((next.status === 'succeeded' || next.status === 'failed' || next.status === 'expired') && notifiedId.current !== next.id + ':' + next.status) {
            notifiedId.current = next.id + ':' + next.status;
            if (next.status === 'expired') setStalePreview(true);
            onSettled?.(next);
          }
        }
      } catch (pollError) {
        if (!controller.signal.aborted && !isAbortError(pollError)) {
          setError(errorMessage(pollError, 'Could not read ownership change status.'));
        }
      }
    };
    const timer = setTimeout(() => void poll(), POLL_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [change, onSettled, open]);

  const startPreview = useCallback(async () => {
    if (submitting) return;
    if (!isRelease && !selectedEnvId) {
      setError('Choose a target Environment first.');
      return;
    }
    setSubmitting(true);
    setError('');
    setStalePreview(false);
    setConfirmationText('');
    try {
      if (change && change.status === 'awaiting_confirmation') {
        await sendJson<OwnershipChange>(
          `/api/ownership-changes/${encodeURIComponent(change.id)}/cancel`,
          {},
        ).catch(() => undefined);
      }
      const requestId = makeRequestId();
      const created = isRelease
        ? await sendWithOverrides<OwnershipChange>(
          `/api/managed-resources/${encodeURIComponent(resourceId)}/release-preview`,
          { requestId },
        )
        : await sendWithOverrides<OwnershipChange>(
          `/api/external-resources/${encodeURIComponent(resourceId)}/adoption-preview`,
          { environmentId: selectedEnvId, requestId },
        );
      setChange(created);
    } catch (requestError) {
      if (isOverrideCancelled(requestError)) return;
      setError(errorMessage(requestError, `Could not start ${isRelease ? 'release' : 'adoption'} preview.`));
    } finally {
      setSubmitting(false);
    }
  }, [change, isRelease, resourceId, selectedEnvId, submitting]);

  const confirmChange = useCallback(async () => {
    if (submitting || !change?.previewDigest || !change.preview?.canConfirm) return;
    setSubmitting(true);
    setError('');
    try {
      const confirmed = await sendWithOverrides<OwnershipChange>(
        `/api/ownership-changes/${encodeURIComponent(change.id)}/confirm`,
        {
          previewDigest: change.previewDigest,
          ...(isProtected ? { confirmationText } : {}),
        },
      );
      setChange(confirmed);
    } catch (confirmError) {
      if (isOverrideCancelled(confirmError)) return;
      const msg = errorMessage(confirmError, 'Could not confirm ownership change.');
      if (/expired|stale|changed|preview|409/i.test(msg)) {
        setStalePreview(true);
      }
      setError(msg);
    } finally {
      setSubmitting(false);
    }
  }, [change, confirmationText, isProtected, submitting]);

  const cancelChange = useCallback(async () => {
    if (submitting || !change) return;
    setSubmitting(true);
    setError('');
    try {
      const cancelled = await sendJson<OwnershipChange>(
        `/api/ownership-changes/${encodeURIComponent(change.id)}/cancel`,
        {},
      );
      setChange(cancelled);
      onSettled?.(cancelled);
    } catch (cancelError) {
      setError(errorMessage(cancelError, 'Could not cancel ownership change.'));
    } finally {
      setSubmitting(false);
    }
  }, [change, onSettled, submitting]);

  const reconcileChange = useCallback(async () => {
    if (submitting || !change) return;
    setSubmitting(true);
    setError('');
    try {
      const reconciled = await sendWithOverrides<OwnershipChange>(
        `/api/ownership-changes/${encodeURIComponent(change.id)}/reconcile`,
        {},
      );
      setChange(reconciled);
    } catch (reconcileError) {
      if (isOverrideCancelled(reconcileError)) return;
      setError(errorMessage(reconcileError, 'Could not start the check. Try again.'));
    } finally {
      setSubmitting(false);
    }
  }, [change, submitting]);

  const isBusy = Boolean(change && ACTIVE_STATUS.has(change.status));
  const isRecovery = change?.status === 'recovery_required';
  const isAwaiting = change?.status === 'awaiting_confirmation';
  const isExpiredOrStale = stalePreview || change?.status === 'expired';

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent className="flex w-full flex-col gap-5 overflow-y-auto sm:max-w-xl">
        <SheetHeader>
          <SheetTitle className="flex items-center gap-2">
            {isRelease && <Unlink className="size-4 text-muted-foreground" aria-hidden="true" />}
            {isRelease ? `Release ownership of ${serviceName}` : `Adopt ${serviceName}`}
          </SheetTitle>
          <SheetDescription>
            {isRelease
              ? `Remove ${serviceName} (${region}) from Soldeck's records without deleting or modifying the live Cloud Run service in GCP.`
              : `Import ${serviceName} (${region}) into Soldeck ownership without changing its live GCP configuration.`}
          </SheetDescription>
        </SheetHeader>

        {error && <InlineAlert tone="danger" title="Ownership action needs attention">{error}</InlineAlert>}

        {!change && (
          <div className="grid gap-4">
            {/* With one Environment there is nothing to choose, but the user still sees where the service goes. */}
            {/* The Environment the request names (`activeEnv`), so the two cannot differ. */}
            {!isRelease && environments.length === 1 && activeEnv && (
              <div className="grid gap-1.5 text-xs" data-testid="adoption-target-environment">
                <span className="font-medium text-foreground">Target Environment</span>
                <span className="text-muted-foreground">
                  <span className="font-mono text-foreground">{activeEnv.name}</span> ({activeEnv.protectionTier}),
                  the only Environment of this project.
                </span>
              </div>
            )}
            {!isRelease && environments.length > 1 && (
              <label className="grid gap-1.5 text-xs font-medium text-foreground">
                Target Environment
                <NativeSelect
                  aria-label="Target Environment"
                  value={selectedEnvId}
                  onChange={event => setSelectedEnvId(event.target.value)}
                >
                  {environments.map(env => (
                    <NativeSelectOption key={env.id} value={env.id}>
                      {env.name} ({env.protectionTier})
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </label>
            )}

            <div className="rounded-xl border border-border bg-muted/30 p-3.5 text-xs text-muted-foreground">
              {isRelease ? (
                <p>
                  This is <strong>Release ownership</strong>, not Delete. Soldeck will preview removing its record of{' '}
                  <strong className="text-foreground">{serviceName}</strong>. The service then shows as Existing in GCP, and Soldeck
                  no longer changes it.
                </p>
              ) : (
                <p>
                  Soldeck will inspect the live Cloud Run service, check referenced Cloud SQL and Secret Manager dependencies,
                  and generate a zero-mutation import preview (<code className="font-mono text-foreground">Import 1 · Create 0 · Update 0 · Destroy 0</code>).
                  Nothing changes until you explicitly confirm.
                </p>
              )}
            </div>

            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Close</Button>
              <Button type="button" disabled={submitting || (!isRelease && !selectedEnvId)} onClick={() => void startPreview()}>
                {submitting && <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />}
                {isRelease ? 'Preview release' : 'Preview adoption'}
              </Button>
            </div>
          </div>
        )}

        {change && isBusy && (
          <div className="grid gap-3 rounded-xl border border-border bg-card p-4" aria-busy="true">
            <div className="flex items-center gap-2.5 text-sm font-medium text-foreground">
              <WorkerProgress label={change.status === 'planning'
                ? (isRelease ? 'Preparing release preview…' : 'Inspecting live service and preparing import preview…')
                : (isRelease ? "Removing Soldeck's record of this service…" : 'Importing the approved service…')} />
            </div>
            <WorkerWaitNoteWhenStopped />
            <p className="text-xs text-muted-foreground">
              Other changes to <span className="font-mono text-foreground">{change.identity.nativeName}</span> wait until this finishes.
            </p>
          </div>
        )}

        {change && isRecovery && (
          <div className="grid gap-3" aria-busy="true">
            <InlineAlert tone="warning" title="Check needed">
              <p className="text-xs">
                {plainMessage(change.errorMessage) ?? 'Soldeck could not confirm whether its record of this service changed. Other changes to it wait until you check it.'}
              </p>
            </InlineAlert>
            <div className="flex justify-end gap-2">
              <Button
                type="button"
                disabled={submitting}
                onClick={() => void reconcileChange()}
              >
                {submitting ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" /> : <ShieldAlert className="size-3.5" aria-hidden="true" />}
                Check again and continue
              </Button>
            </div>
          </div>
        )}

        {change && isAwaiting && change.preview && (
          <div className="grid gap-4">
            <PreviewSummary preview={change.preview} action={action} />

            {change.expiresAt && !isExpiredOrStale && (
              <p className="text-xs text-muted-foreground">
                Preview expires <RelativeTime value={change.expiresAt} />.
              </p>
            )}

            {isExpiredOrStale ? (
              <InlineAlert tone="warning" title="Preview is stale or expired">
                <p className="text-xs">Start a fresh preview before confirming so Soldeck verifies the current live service state.</p>
                <div className="mt-2">
                  <Button type="button" size="sm" variant="outline" disabled={submitting} onClick={() => void startPreview()}>
                    <RefreshCw className="size-3.5" aria-hidden="true" />
                    Start new preview
                  </Button>
                </div>
              </InlineAlert>
            ) : change.preview.canConfirm ? (
              <div className="grid gap-3 rounded-xl border border-border bg-card p-3.5">
                {isProtected && (
                  <label className="grid gap-1.5 text-xs font-medium text-foreground">
                    Type <code className="font-mono">{activeEnv?.name}</code> to confirm in this Protected Environment
                    <Input
                      aria-label={`Type ${activeEnv?.name} to confirm`}
                      value={confirmationText}
                      onChange={event => setConfirmationText(event.target.value)}
                      placeholder={activeEnv?.name}
                    />
                  </label>
                )}

                <div className="flex flex-wrap justify-end gap-2">
                  <Button type="button" variant="outline" disabled={submitting} onClick={() => void cancelChange()}>
                    Cancel preview
                  </Button>
                  <Button
                    type="button"
                    disabled={submitting || !canConfirmProtected}
                    onClick={() => void confirmChange()}
                  >
                    {submitting && <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />}
                    {isRelease ? 'Confirm release' : 'Confirm adoption'}
                  </Button>
                </div>
              </div>
            ) : (
              <div className="flex justify-end gap-2">
                <Button type="button" variant="outline" disabled={submitting} onClick={() => void cancelChange()}>
                  Dismiss blocked preview
                </Button>
              </div>
            )}
          </div>
        )}

        {change && change.status === 'succeeded' && (
          <div className="grid gap-4">
            <InlineAlert tone="success" title={isRelease ? 'Ownership released' : 'Service adopted'}>
              <p className="text-xs">
                {isRelease
                  ? `${serviceName} has been released from Soldeck and keeps running in GCP. It is now listed as “Existing in GCP”.`
                  : `${serviceName} is now tracked as an Adopted Managed Service. Configuration remains external.`}
              </p>
            </InlineAlert>
            <div className="flex justify-end gap-2">
              {!isRelease && (
                <Link
                  href={resourceDetailHref({ kind: 'service', origin: 'managed', id: change.managedResourceId })}
                  className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-primary px-3.5 text-xs font-medium text-primary-foreground hover:bg-primary/90"
                  onClick={() => onOpenChange(false)}
                >
                  <CheckCircle2 className="size-3.5" aria-hidden="true" />
                  Open Adopted Service
                </Link>
              )}
              <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Done</Button>
            </div>
          </div>
        )}

        {change && (change.status === 'failed' || change.status === 'cancelled' || change.status === 'expired') && (
          <div className="grid gap-4">
            <InlineAlert
              tone={change.status === 'failed' ? 'danger' : 'warning'}
              title={
                change.status === 'expired' ? 'Preview expired'
                  : change.status === 'cancelled' ? 'Ownership change cancelled'
                    : 'Ownership change failed'
              }
            >
              <p className="text-xs">
                {plainMessage(change.errorMessage) ?? (change.status === 'expired'
                  ? 'This preview expired before confirmation. Start a new preview to continue.'
                  : 'The ownership change did not complete.')}
              </p>
            </InlineAlert>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Close</Button>
              <Button type="button" disabled={submitting} onClick={() => void startPreview()}>
                <AlertTriangle className="size-3.5" aria-hidden="true" />
                Start new preview
              </Button>
            </div>
          </div>
        )}
      </SheetContent>
    </Sheet>
  );
}
