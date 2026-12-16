'use client';

import { useEffect, useState } from 'react';
import { desiredTrafficConfigurationsMatch, effectiveTrafficMatches, pinnedTrafficMapsMatch } from '@soldeck/core';
import {
  ArrowLeftRight, LoaderCircle, Lock, Play, RotateCcw, ShieldAlert, SlidersHorizontal, Unlock,
} from 'lucide-react';
import type {
  ExternalResourceRevisionOrExecution,
  ObservedCondition,
  ObservedServiceTrafficAllocation,
  OperationRecord,
  ServiceTrafficControlState,
  ServiceTrafficTarget,
} from '@soldeck/core';
import { RelativeTime } from '@/components/relative-time';
import { Sensitive } from '@/components/sensitive';
import { GatedButton, gateReason } from '@/components/ui/gated-button';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { errorMessage, isOverrideCancelled, sendWithOverrides } from '@/lib/api';
import { plainMessage } from '@/lib/plain-messages';
import { humanizeStatus, toneForStatus } from '@/components/workspace/model';
import { InlineAlert, Panel, StatusPill } from '@/components/workspace/primitives';

export interface TrafficControlsPayload {
  control: ServiceTrafficControlState;
  activeOperations: OperationRecord[];
  recentOperations: OperationRecord[];
  protectedEnvironmentName?: string | null;
}

function formatTrafficSummary(allocations: readonly ObservedServiceTrafficAllocation[], includeZero = false): string {
  const routing = allocations.filter(item => includeZero || item.percent > 0 || item.tag);
  if (routing.length === 0) return 'No active traffic';
  return routing
    .map(item => `${item.revision ?? (item.type === 'latest' ? 'LATEST' : 'unknown')} (${item.percent}%${item.tag ? `, tag ${item.tag}` : ''})`)
    .join(', ');
}

function isFailedConditionState(state: string): boolean {
  const normalized = state.toUpperCase();
  return normalized === 'CONDITION_FAILED' || normalized === 'FAILED' || normalized === 'FALSE';
}

/**
 * Cloud Run reports `Active=False` with reason Retired for every revision that has no traffic and no minimum
 * instances. That is normal, not a failed health check. Any other failed condition (Ready, ContainerHealthy, …),
 * or a retired revision that still has traffic, stays a failure.
 */
function isRetiredWithoutTraffic(condition: ObservedCondition, trafficPercent: number | undefined): boolean {
  return condition.type === 'Active' && isFailedConditionState(condition.state) && (trafficPercent ?? 0) === 0 &&
    (/^retired$/i.test(condition.reason ?? '') || /^revision retired\.?$/i.test((condition.message ?? '').trim()));
}

export function revisionConditionView(
  conditions: readonly ObservedCondition[] | undefined,
  trafficPercent: number | undefined,
): { failures: ObservedCondition[]; notServing: boolean } {
  const failed = (conditions ?? []).filter(condition => isFailedConditionState(condition.state));
  const failures = failed.filter(condition => !isRetiredWithoutTraffic(condition, trafficPercent));
  return { failures, notServing: failed.length > failures.length };
}

/** Condition summary for one revision row: real failures as an alert, a retired 0% revision as a neutral note. */
export function RevisionConditionNotice({
  conditions, trafficPercent,
}: {
  conditions: readonly ObservedCondition[] | undefined;
  trafficPercent: number | undefined;
}) {
  const { failures, notServing } = revisionConditionView(conditions, trafficPercent);
  return (
    <>
      {notServing && failures.length === 0 && <StatusPill tone="neutral">Not serving traffic</StatusPill>}
      {failures.length > 0 && (
        <InlineAlert tone="danger" title="Revision condition failed">
          {failures.map(item => `${item.type}${item.reason ? ` (${item.reason})` : ''}: ${item.message ?? item.state}`).join(' · ')}
        </InlineAlert>
      )}
    </>
  );
}

function isRevisionReady(revision: ExternalResourceRevisionOrExecution): boolean {
  const normalized = revision.status.trim().toLowerCase();
  return normalized === 'ready' || normalized === 'healthy' || normalized === 'succeeded';
}

interface ReviewedTraffic {
  expectedEtag: string;
  expectedTraffic: ObservedServiceTrafficAllocation[];
  expectedDesiredTraffic?: ObservedServiceTrafficAllocation[];
  beforeTraffic: ObservedServiceTrafficAllocation[];
}

function reviewTraffic(
  etag: string,
  traffic: readonly ObservedServiceTrafficAllocation[],
  desiredTraffic?: readonly ObservedServiceTrafficAllocation[],
  latest?: string,
): ReviewedTraffic {
  const expectedTraffic = traffic.map(entry => ({
    ...entry,
    revision: entry.revision ?? (entry.type === 'latest' ? latest : undefined),
  }));
  const expectedDesiredTraffic = desiredTraffic?.map(entry => ({ ...entry }));
  return {
    expectedEtag: etag,
    expectedTraffic,
    expectedDesiredTraffic,
    beforeTraffic: expectedDesiredTraffic?.length && effectiveTrafficMatches(expectedDesiredTraffic, expectedTraffic, latest)
      ? expectedDesiredTraffic : expectedTraffic,
  };
}

function useReviewInvalidation(review: ReviewedTraffic | null, changed: boolean) {
  const [invalidatedReview, setInvalidatedReview] = useState<ReviewedTraffic | null>(null);
  useEffect(() => {
    if (review && changed) setInvalidatedReview(review);
  }, [review, changed]);
  return changed || (review !== null && invalidatedReview === review);
}

function ReviewChanged() {
  return (
    <InlineAlert tone="warning" title="Traffic review is out of date">
      Open a new review to check the current routing before submitting.
    </InlineAlert>
  );
}

function operationLabel(operation: OperationRecord): string {
  return operation.operationType === 'service_traffic_update' ? 'Traffic split update' : 'Service rollback';
}

export function ServiceTrafficStatusBanners({
  origin,
  resourceId,
  environmentName,
  protectedEnvironment,
  protectedEnvironmentName,
  disconnected = false,
  control,
  activeOperations,
  recentOperations,
  permissionReason,
  controlsCurrent,
  onMutated,
}: {
  origin: 'managed' | 'external';
  resourceId: string;
  environmentName?: string;
  protectedEnvironment: boolean;
  protectedEnvironmentName?: string | null;
  disconnected?: boolean;
  control: ServiceTrafficControlState | null;
  activeOperations: readonly OperationRecord[];
  recentOperations: readonly OperationRecord[];
  /** Why the signed-in Google account cannot change this Service's traffic (`gate('run.services.update')`), or null. */
  permissionReason: string | null;
  controlsCurrent: boolean;
  onMutated: () => void;
}) {
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [actionError, setActionError] = useState('');
  const [confirmation, setConfirmation] = useState<{ operationId: string; value: string } | null>(null);
  // Blocked controls stay on screen, disabled, with the reason. Only a disconnected project or a
  // missing GCP permission blocks; Soldeck's own bookkeeping (the "ask first" choice, cancelling a
  // request that never reached Cloud Run, resolving an uncertain one) is never gated by permission.
  const manageReason = gateReason({ action: 'change traffic', disconnected }) ?? permissionReason;
  const settingReason = gateReason({ action: 'change this setting', disconnected });
  const confirmReason = gateReason({ action: 'confirm this traffic change', disconnected }) ?? permissionReason;
  const resolveReason = gateReason({ action: 'resolve this traffic change', disconnected });

  const confirmationFor = (operation: OperationRecord) =>
    confirmation?.operationId === operation.id ? confirmation.value : '';

  async function resumeAutoPromotion() {
    setBusyAction('resume');
    setActionError('');
    try {
      await sendWithOverrides(`/api/services/${origin}/${encodeURIComponent(resourceId)}/traffic-controls`, {
        action: 'resume_auto_promotion',
      });
      onMutated();
    } catch (error) {
      if (isOverrideCancelled(error)) return;
      setActionError(errorMessage(error, 'Could not resume automatic promotion.'));
    } finally {
      setBusyAction(null);
    }
  }

  async function toggleExternalWrites(enabled: boolean) {
    setBusyAction('external');
    setActionError('');
    try {
      await sendWithOverrides(`/api/services/${origin}/${encodeURIComponent(resourceId)}/traffic-controls`, {
        action: 'set_external_writes',
        enabled,
      });
      onMutated();
    } catch (error) {
      if (isOverrideCancelled(error)) return;
      setActionError(errorMessage(error, 'Could not save this choice. Try again.'));
    } finally {
      setBusyAction(null);
    }
  }

  async function confirmPending(operation: OperationRecord) {
    setBusyAction(`confirm:${operation.id}`);
    setActionError('');
    try {
      await sendWithOverrides(`/api/operations/${encodeURIComponent(operation.id)}/confirm`, {
        confirmationText: confirmationFor(operation).trim(),
      });
      setConfirmation(null);
      onMutated();
    } catch (error) {
      if (isOverrideCancelled(error)) return;
      setActionError(errorMessage(error, 'Could not confirm this traffic operation.'));
    } finally {
      setBusyAction(null);
    }
  }

  async function cancelPending(operation: OperationRecord) {
    setBusyAction(`cancel:${operation.id}`);
    setActionError('');
    try {
      await sendWithOverrides(`/api/services/${origin}/${encodeURIComponent(resourceId)}/traffic-controls`, {
        action: 'cancel_pending_operation',
        operationId: operation.id,
      });
      setConfirmation(null);
      onMutated();
    } catch (error) {
      if (isOverrideCancelled(error)) return;
      setActionError(errorMessage(error, 'Could not cancel this traffic request.'));
    } finally {
      setBusyAction(null);
    }
  }

  async function resolveUnknown(operation: OperationRecord, mode: 'recheck' | 'mark_failed' | 'release_missing_handle') {
    setBusyAction(`resolve:${mode}:${operation.id}`);
    setActionError('');
    try {
      await sendWithOverrides(`/api/services/${origin}/${encodeURIComponent(resourceId)}/traffic-controls`, {
        action: 'resolve_unknown_operation',
        operationId: operation.id,
        mode,
        ...(mode !== 'recheck' ? { confirmationText: confirmationFor(operation).trim() } : {}),
      });
      setConfirmation(null);
      onMutated();
    } catch (error) {
      if (isOverrideCancelled(error)) return;
      setActionError(errorMessage(error, 'Could not resolve this uncertain traffic operation.'));
    } finally {
      setBusyAction(null);
    }
  }

  return (
    <div className="grid gap-3">
      {actionError && <InlineAlert title="Traffic control action failed">{actionError}</InlineAlert>}

      {control?.autoPromotePaused && (
        <InlineAlert tone="warning" title="Automatic promotion paused after rollback">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0 flex-1">
              <p>
                {control.pausedReason ?? 'Queued and new deployments will not shift live traffic until automatic promotion is resumed.'}
              </p>
              {control.pausedAt && (
                <p className="mt-1 text-xs text-muted-foreground">
                  <RelativeTime value={control.pausedAt} prefix="Paused" />
                </p>
              )}
            </div>
            <GatedButton
              type="button"
              size="sm"
              variant="outline"
              reason={manageReason}
              disabled={!controlsCurrent || busyAction !== null}
              onClick={() => void resumeAutoPromotion()}
            >
              {busyAction === 'resume' ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" /> : <Play className="size-3.5" aria-hidden="true" />}
              Resume auto-promotion
            </GatedButton>
          </div>
        </InlineAlert>
      )}

      {origin === 'external' && control && (
        <Panel className="flex flex-wrap items-center justify-between gap-3 p-4">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-xs font-semibold text-foreground">Changes to this service</p>
              <StatusPill tone={control.externalWritesEnabled ? 'warning' : 'neutral'}>
                {control.externalWritesEnabled ? 'Changes without asking' : 'Asks first'}
              </StatusPill>
            </div>
            <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
              {control.externalWritesEnabled
                ? 'Soldeck did not create this service. You chose not to be asked before its traffic or domains change. Your own deploy pipeline can still override those changes.'
                : 'Soldeck did not create this service, so it asks you before each change to its traffic or domains. Your own deploy pipeline can still override those changes.'}
            </p>
            {control.externalWritesUpdatedBy && control.externalWritesUpdatedAt && (
              <p className="mt-1 text-[11px] text-muted-foreground">
                Updated by <Sensitive value={control.externalWritesUpdatedBy} what="email address" className="font-mono" /> · <RelativeTime value={control.externalWritesUpdatedAt} />
              </p>
            )}
          </div>
          <GatedButton
            type="button"
            size="sm"
            variant={control.externalWritesEnabled ? 'outline' : 'default'}
            reason={settingReason}
            disabled={!controlsCurrent || busyAction !== null}
            onClick={() => void toggleExternalWrites(!control.externalWritesEnabled)}
          >
            {busyAction === 'external'
              ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
              : control.externalWritesEnabled
                ? <Lock className="size-3.5" aria-hidden="true" />
                : <Unlock className="size-3.5" aria-hidden="true" />}
            {control.externalWritesEnabled ? 'Ask before each change' : 'Change without asking'}
          </GatedButton>
        </Panel>
      )}

      {activeOperations.map(operation => {
        const isUnknown = operation.reconciliation?.state === 'submission_unknown';
        const recordedApprovalName = typeof operation.parameters.confirmationEnvironmentName === 'string'
          ? operation.parameters.confirmationEnvironmentName : null;
        const requiredEnvName =
          protectedEnvironmentName ||
          (protectedEnvironment ? environmentName : null) ||
          recordedApprovalName ||
          operation.targetEnvironmentName ||
          null;
        const requiresEnvConfirmation = Boolean(requiredEnvName) && (
          Boolean(protectedEnvironmentName) ||
          protectedEnvironment ||
          Boolean(recordedApprovalName) ||
          operation.status === 'awaiting_confirmation'
        );
        const confirmationText = confirmationFor(operation);
        const mayReleaseMissingHandle = !!operation.reconciliation?.providerOperation &&
          (operation.reconciliation.trafficHandleNotFoundCount ?? 0) >= 5;
        const releaseConfirmationName = requiresEnvConfirmation ? requiredEnvName : operation.resourceName;
        return (
          <Panel key={operation.id} className="grid gap-3 border-primary/30 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <ArrowLeftRight size={14} className="text-primary" aria-hidden="true" />
                <span className="text-xs font-semibold text-foreground">
                  {operationLabel(operation)}
                </span>
                <StatusPill tone={toneForStatus(operation.status)}>{humanizeStatus(operation.status)}</StatusPill>
              </div>
              <RelativeTime value={operation.createdAt} prefix="Requested" className="text-[11px] text-muted-foreground" />
            </div>

            {operation.previewSummary && (
              <p className="text-xs leading-relaxed text-muted-foreground">{operation.previewSummary}</p>
            )}

            {isUnknown && (
              <div className="grid gap-2.5">
                <InlineAlert tone="warning" title={operation.reconciliation?.providerOperation
                  ? 'Cloud Run operation outcome unknown' : 'Traffic submission outcome unknown'}>
                  {plainMessage(operation.reconciliation?.message) ?? 'Check live Cloud Run traffic to recover this operation.'}
                  {operation.reconciliation?.providerOperation && (
                    <code className="mt-1 block break-all text-xs">
                      {operation.reconciliation.providerOperation.operationName}
                    </code>
                  )}
                </InlineAlert>
                {operation.ownership === origin && operation.resourceId === resourceId && <div className="flex flex-wrap items-center gap-2">
                  <GatedButton
                    type="button"
                    size="sm"
                    variant="outline"
                    reason={resolveReason}
                    disabled={!controlsCurrent || busyAction !== null}
                    onClick={() => void resolveUnknown(operation, 'recheck')}
                  >
                    {busyAction === `resolve:recheck:${operation.id}` && <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />}
                    Re-check live traffic
                  </GatedButton>
                  {!resolveReason && (requiresEnvConfirmation || mayReleaseMissingHandle) && releaseConfirmationName && (
                    <Input
                      aria-label={requiresEnvConfirmation ? 'Abandon confirmation environment name' : 'Release confirmation service name'}
                      value={confirmationText}
                      onChange={event => setConfirmation({ operationId: operation.id, value: event.target.value })}
                      placeholder={releaseConfirmationName}
                      className="h-8 w-44 font-mono text-xs"
                    />
                  )}
                  <GatedButton
                    type="button"
                    size="sm"
                    variant="destructive"
                    reason={resolveReason}
                    disabled={!controlsCurrent || busyAction !== null || (requiresEnvConfirmation && !!requiredEnvName && confirmationText.trim() !== requiredEnvName)}
                    onClick={() => void resolveUnknown(operation, 'mark_failed')}
                  >
                    {busyAction === `resolve:mark_failed:${operation.id}` && <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />}
                    Mark failed after GCP check
                  </GatedButton>
                  {mayReleaseMissingHandle && (
                    <Button type="button" size="sm" variant="destructive"
                      disabled={!controlsCurrent || busyAction !== null || confirmationText.trim() !== releaseConfirmationName}
                      onClick={() => void resolveUnknown(operation, 'release_missing_handle')}>
                      Release missing operation
                    </Button>
                  )}
                </div>}
              </div>
            )}

            {operation.status === 'awaiting_confirmation' && (
              <div className="grid gap-2.5 rounded-xl border border-warning/30 bg-warning/[0.07] p-3">
                <p className="text-xs text-foreground">
                  {requiredEnvName
                    ? <>Enter <code className="rounded bg-muted px-1 py-0.5 font-mono">{requiredEnvName}</code> to confirm this protected traffic change.</>
                    : 'Confirm this traffic change to submit it to Cloud Run.'}
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  {requiredEnvName && (
                    <Input
                      aria-label="Confirmation environment name"
                      value={confirmationText}
                      onChange={event => setConfirmation({ operationId: operation.id, value: event.target.value })}
                      placeholder={requiredEnvName}
                      className="h-8 w-52 font-mono text-xs"
                    />
                  )}
                  <GatedButton
                    type="button"
                    size="sm"
                    reason={confirmReason}
                    disabled={!controlsCurrent || disconnected ||
                      busyAction !== null || (!!requiredEnvName && confirmationText.trim() !== requiredEnvName)}
                    onClick={() => void confirmPending(operation)}
                  >
                    {busyAction === `confirm:${operation.id}` && <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />}
                    Confirm traffic change
                  </GatedButton>
                  <GatedButton
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={!controlsCurrent || busyAction !== null}
                    onClick={() => void cancelPending(operation)}
                  >
                    {busyAction === `cancel:${operation.id}` && <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />}
                    Cancel traffic request
                  </GatedButton>
                </div>
              </div>
            )}
          </Panel>
        );
      })}
      {recentOperations.length > 0 && (
        <Panel className="grid gap-3 p-4">
          <h2 className="text-sm font-semibold text-foreground">Recent traffic operations</h2>
          <ul className="grid gap-3">
            {recentOperations.map(operation => (
              <li key={operation.id} className="grid gap-1 text-xs">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium text-foreground">{operationLabel(operation)}</span>
                  {operation.result?.cancelled === true ? (
                    <StatusPill tone="neutral">Cancelled</StatusPill>
                  ) : (
                    <StatusPill tone={toneForStatus(operation.status)}>{humanizeStatus(operation.status)}</StatusPill>
                  )}
                  <RelativeTime value={operation.completedAt ?? operation.createdAt} className="text-muted-foreground" />
                </div>
                {operation.previewSummary && <p className="text-muted-foreground">{operation.previewSummary}</p>}
                {operation.errorMessage && <p className="text-foreground">{plainMessage(operation.errorMessage)}</p>}
              </li>
            ))}
          </ul>
        </Panel>
      )}
    </div>
  );
}

type TrafficReview =
  | (ReviewedTraffic & { mode: 'split'; revisionIds: string[] })
  | (ReviewedTraffic & { mode: 'restore'; previousTraffic: ServiceTrafficTarget[] });

function reviewBaselineChanged(
  review: ReviewedTraffic,
  etag: string | undefined,
  effectiveTraffic: readonly ObservedServiceTrafficAllocation[],
  desiredTraffic: readonly ObservedServiceTrafficAllocation[] | undefined,
  latestReadyRevision: string | undefined,
) {
  return review.expectedEtag !== etag ||
    !effectiveTrafficMatches(review.expectedTraffic, effectiveTraffic, latestReadyRevision) ||
    Boolean(review.expectedDesiredTraffic && desiredTraffic &&
      !desiredTrafficConfigurationsMatch(review.expectedDesiredTraffic, desiredTraffic));
}

export function TrafficSplitEditor({
  origin,
  resourceId,
  revisions,
  effectiveTraffic,
  desiredTraffic,
  latestReadyRevision,
  etag,
  control,
  disabledReason,
  onSubmitted,
}: {
  origin: 'managed' | 'external';
  resourceId: string;
  revisions: readonly ExternalResourceRevisionOrExecution[];
  effectiveTraffic: readonly ObservedServiceTrafficAllocation[];
  desiredTraffic?: readonly ObservedServiceTrafficAllocation[];
  latestReadyRevision?: string;
  etag?: string;
  control: ServiceTrafficControlState | null;
  disabledReason: string | null;
  onSubmitted: () => void;
}) {
  const eligibleRevisions = revisions.filter(revision =>
    isRevisionReady(revision) || (revision.status === 'unknown' && (revision.trafficPercent ?? 0) > 0)
  );
  const [review, setReview] = useState<TrafficReview | null>(null);
  const [weights, setWeights] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  const recordedPreviousTraffic = control?.previousTraffic;
  const previousTraffic = recordedPreviousTraffic?.every((entry): entry is ServiceTrafficTarget =>
    entry.type === 'revision' && Boolean(entry.revision)
  ) ? recordedPreviousTraffic : null;
  const eligibleIds = new Set(eligibleRevisions.map(revision => revision.id));
  const reviewingSplit = review?.mode === 'split';
  const reviewingRestore = review?.mode === 'restore';
  const invalidated = useReviewInvalidation(review, Boolean(review && (
    reviewBaselineChanged(review, etag, effectiveTraffic, desiredTraffic, latestReadyRevision) ||
    (review.mode === 'restore' && (!previousTraffic || !pinnedTrafficMapsMatch(review.previousTraffic, previousTraffic))) ||
    (review.mode === 'split' && review.revisionIds.some(id => !eligibleIds.has(id)))
  )));
  const blocked = Boolean(disabledReason || invalidated || submitting);

  function openEditor() {
    if (!etag || disabledReason) return;
    setWeights(Object.fromEntries(eligibleRevisions.map(revision => [revision.id, String(revision.trafficPercent ?? 0)])));
    setError('');
    setReview({
      ...reviewTraffic(etag, effectiveTraffic, desiredTraffic, latestReadyRevision),
      mode: 'split',
      revisionIds: eligibleRevisions.map(revision => revision.id),
    });
  }

  function openRestore() {
    if (!etag || disabledReason || !previousTraffic?.length) return;
    setError('');
    setReview({
      ...reviewTraffic(etag, effectiveTraffic, desiredTraffic, latestReadyRevision),
      mode: 'restore',
      previousTraffic: previousTraffic.map(entry => ({ ...entry })),
    });
  }

  const parsedEntries: ServiceTrafficTarget[] = (reviewingSplit ? review.revisionIds : [])
    .map(revision => ({
      type: 'revision' as const,
      revision,
      percent: weights[revision]?.trim() === '' ? 0 : Number(weights[revision]),
    }));
  const validWeights = parsedEntries.every(entry => Number.isInteger(entry.percent) && entry.percent >= 0 && entry.percent <= 100);
  const targets = parsedEntries.filter(entry => entry.percent > 0);
  const totalPercent = targets.reduce((sum, item) => sum + item.percent, 0);
  const validSplit = validWeights && totalPercent === 100 && targets.length <= 10;

  async function submitReview() {
    if (!review || blocked || (review.mode === 'split' && !validSplit)) return;
    setSubmitting(true);
    setError('');
    try {
      await sendWithOverrides('/api/operations', {
        ...(review.mode === 'split' ? {
          operationType: 'service_traffic_update',
          desiredTraffic: targets,
        } : {
          operationType: 'service_rollback',
          mode: 'restore_previous',
          expectedPreviousTraffic: review.previousTraffic,
        }),
        ownership: origin,
        resourceId,
        expectedTraffic: review.expectedTraffic,
        expectedDesiredTraffic: review.expectedDesiredTraffic,
        expectedEtag: review.expectedEtag,
      });
      setReview(null);
    } catch (failure) {
      if (isOverrideCancelled(failure)) return;
      setError(errorMessage(failure, 'Could not start the traffic change.'));
    } finally {
      setSubmitting(false);
      onSubmitted();
    }
  }

  return (
    <div className="grid gap-3 border-t border-border pt-3.5">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={disabledReason !== null || !etag || submitting || eligibleRevisions.length === 0}
          title={disabledReason ?? (eligibleRevisions.length === 0 ? 'No ready revisions available.' : undefined)}
          onClick={openEditor}
        >
          <SlidersHorizontal className="size-3.5" aria-hidden="true" />
          Edit traffic split
        </Button>

        {previousTraffic && previousTraffic.length > 0 && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={disabledReason !== null || !etag || submitting}
            title={disabledReason ?? undefined}
            onClick={openRestore}
          >
            <RotateCcw className="size-3.5" aria-hidden="true" />
            Restore previous split
          </Button>
        )}
      </div>

      {disabledReason && (
        <p className="text-[11px] text-muted-foreground">{disabledReason}</p>
      )}

      {error && <InlineAlert title="Traffic update rejected">{error}</InlineAlert>}

      {invalidated && <ReviewChanged />}

      {reviewingRestore && (
        <div className="grid gap-2.5 rounded-xl border border-warning/30 bg-warning/[0.07] p-3.5">
          <div className="flex items-start gap-2">
            <ShieldAlert size={15} className="mt-0.5 shrink-0 text-warning" aria-hidden="true" />
            <div className="grid gap-1 text-xs">
              <p className="font-medium text-foreground">Restore previous pinned traffic allocation?</p>
              <p className="text-muted-foreground">
                Current: <span className="font-mono text-foreground">{formatTrafficSummary(review.beforeTraffic)}</span>
              </p>
              <p className="text-muted-foreground">
                Restores: <span className="font-mono text-foreground">{formatTrafficSummary(review.previousTraffic, true)}</span>
              </p>
              <p className="text-muted-foreground">
                Rolling back traffic pauses automatic promotion and does not reverse database schema migrations.
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" size="sm" disabled={blocked} onClick={() => void submitReview()}>
              {submitting && <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />}
              Confirm restore
            </Button>
            <Button type="button" size="sm" variant="ghost" disabled={submitting} onClick={() => setReview(null)}>
              Cancel
            </Button>
          </div>
        </div>
      )}

      {reviewingSplit && (
        <div className="grid gap-3 rounded-xl border border-border bg-muted/30 p-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs font-medium text-foreground">Explicit traffic allocation (must total 100%)</p>
            <span className={`font-mono text-xs font-semibold ${totalPercent === 100 ? 'text-success' : 'text-warning'}`}>
              Total: {totalPercent}%
            </span>
          </div>
          <p className="text-xs text-muted-foreground">Current routing <span className="font-mono text-foreground">{formatTrafficSummary(review.beforeTraffic)}</span></p>
          <ul className="grid gap-2">
            {review.revisionIds.map(revision => (
              <li key={revision} className="flex items-center justify-between gap-3">
                <span className="min-w-0 truncate font-mono text-xs text-foreground" title={revision}>{revision}</span>
                <div className="flex items-center gap-1.5">
                  <Input
                    type="number"
                    min={0}
                    max={100}
                    step={1}
                    aria-label={`Traffic percentage for ${revision}`}
                    value={weights[revision] ?? '0'}
                    disabled={blocked}
                    onChange={event => setWeights(current => ({ ...current, [revision]: event.target.value }))}
                    className="h-7 w-20 text-right font-mono text-xs"
                  />
                  <span className="text-xs text-muted-foreground">%</span>
                </div>
              </li>
            ))}
          </ul>
          {targets.length > 10 && <p className="text-xs text-warning">Choose at most 10 revisions with traffic.</p>}
          <p className="text-[11px] text-muted-foreground">
            Existing revision tags on GCP are preserved automatically. Current routing is verified against GCP before applying.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              disabled={blocked || !validSplit}
              onClick={() => void submitReview()}
            >
              {submitting && <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />}
              Apply traffic split
            </Button>
            <Button type="button" size="sm" variant="ghost" disabled={submitting} onClick={() => setReview(null)}>
              Cancel
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

type RevisionReview = ReviewedTraffic & (
  | { mode: 'promote' | 'rollback'; revision: string }
  | { mode: 'restore'; deploymentId: string; baselineTraffic: ServiceTrafficTarget[] }
);

export function RevisionSendAllButton({
  origin,
  resourceId,
  revision,
  deployment,
  effectiveTraffic,
  desiredTraffic,
  latestReadyRevision,
  etag,
  disabledReason,
  onSubmitted,
}: {
  origin: 'managed' | 'external';
  resourceId: string;
  revision: ExternalResourceRevisionOrExecution;
  deployment?: { id: string; baselineTraffic?: ServiceTrafficTarget[] | null };
  effectiveTraffic: readonly ObservedServiceTrafficAllocation[];
  desiredTraffic?: readonly ObservedServiceTrafficAllocation[];
  latestReadyRevision?: string;
  etag?: string;
  disabledReason: string | null;
  onSubmitted: () => void;
}) {
  const [review, setReview] = useState<RevisionReview | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const ready = isRevisionReady(revision);
  const invalidated = useReviewInvalidation(review, Boolean(review && (
    reviewBaselineChanged(review, etag, effectiveTraffic, desiredTraffic, latestReadyRevision) || !ready ||
    (review.mode === 'restore'
      ? review.deploymentId !== deployment?.id ||
        !deployment.baselineTraffic ||
        !pinnedTrafficMapsMatch(review.baselineTraffic, deployment.baselineTraffic)
      : revision.id !== review.revision || (review.mode === 'promote') !== Boolean(deployment))
  )));
  const unavailable = Boolean(disabledReason || !etag || submitting);

  function openReview(mode: 'send' | 'restore') {
    if (unavailable || !etag) return;
    const baseline = reviewTraffic(etag, effectiveTraffic, desiredTraffic, latestReadyRevision);
    if (mode === 'restore') {
      if (!deployment?.baselineTraffic?.length) return;
      setReview({
        ...baseline,
        mode: 'restore',
        deploymentId: deployment.id,
        baselineTraffic: deployment.baselineTraffic.map(entry => ({ ...entry })),
      });
    } else {
      setReview({ ...baseline, mode: deployment ? 'promote' : 'rollback', revision: revision.id });
    }
    setError('');
  }

  async function submitReview() {
    if (!review || unavailable || invalidated) return;
    setSubmitting(true);
    setError('');
    try {
      await sendWithOverrides('/api/operations', {
        ...(review.mode === 'restore' ? {
          operationType: 'service_rollback', mode: 'restore_deployment_baseline', deploymentId: review.deploymentId,
        } : review.mode === 'promote' ? {
          operationType: 'service_traffic_update', desiredTraffic: [{ type: 'revision', revision: review.revision, percent: 100 }],
        } : {
          operationType: 'service_rollback', mode: 'single_revision', revisionName: review.revision,
        }),
        ownership: origin,
        resourceId,
        expectedTraffic: review.expectedTraffic,
        expectedDesiredTraffic: review.expectedDesiredTraffic,
        expectedEtag: review.expectedEtag,
      });
      setReview(null);
    } catch (failure) {
      if (isOverrideCancelled(failure)) return;
      setError(errorMessage(failure, 'Could not change revision traffic.'));
    } finally {
      setSubmitting(false);
      onSubmitted();
    }
  }

  if (!ready && !review) return null;

  return (
    <>
      {ready && revision.trafficPercent !== 100 && <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={unavailable}
        title={disabledReason ?? `Send 100% traffic to ${revision.id}`}
        onClick={() => openReview('send')}
      >
        <RotateCcw className="size-3.5" aria-hidden="true" />
        {deployment ? 'Promote to 100%' : 'Send 100% here'}
      </Button>}
      {ready && deployment?.baselineTraffic?.length ? (
        <Button type="button" variant="outline" size="sm" disabled={unavailable} title={disabledReason ?? undefined}
          onClick={() => openReview('restore')}>
          Restore deployment baseline
        </Button>
      ) : null}

      {review && (
        <div className="col-span-full mt-2 grid w-full gap-2 rounded-lg border border-warning/30 bg-warning/[0.07] p-3">
          <p className="text-xs text-foreground">
            {review.mode === 'restore'
              ? `Restore ${formatTrafficSummary(review.baselineTraffic, true)}?`
              : <>Send <strong>100%</strong> of traffic to <code className="font-mono">{review.revision}</code>?</>}
            {review.mode !== 'promote' && ' This pauses automatic promotion. Database migrations stay applied.'}
          </p>
          <p className="text-xs text-muted-foreground">Current routing <span className="font-mono text-foreground">{formatTrafficSummary(review.beforeTraffic)}</span></p>
          {invalidated && <ReviewChanged />}
          {disabledReason && <p className="text-xs text-muted-foreground">{disabledReason}</p>}
          {error && <InlineAlert title="Traffic change could not start">{error}</InlineAlert>}
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" size="sm" disabled={unavailable || invalidated} onClick={() => void submitReview()}>
              {submitting && <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />}
              {review.mode === 'restore' ? 'Confirm restore' : review.mode === 'promote' ? 'Confirm promotion' : 'Confirm 100% rollback'}
            </Button>
            <Button type="button" size="sm" variant="ghost" disabled={submitting} onClick={() => setReview(null)}>
              Cancel
            </Button>
          </div>
        </div>
      )}
    </>
  );
}
