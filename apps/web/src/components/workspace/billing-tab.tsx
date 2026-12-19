'use client';

import { useCallback, useEffect, useId, useRef, useState, type ComponentType, type ReactNode } from 'react';
import {
  ArrowUpRight, Check, ChevronDown, Copy, DollarSign, FileArchive, FileCode, Layers, LoaderCircle, Package, Power,
  RefreshCw, ScanSearch, type LucideProps,
} from 'lucide-react';
import { cn } from 'cn';
import {
  GOOGLE_CLOUD_FREE_TRIAL_DOCS_URL,
  type ApiMutationResult, type BillingApiError, type CloudAuditArtifactKind, type CloudAuditItem, type CloudAuditReport,
  type CloudTargetBilling, type OperationRecord,
} from '@soldeck/core';
import { FREE_TRIAL_CONDITIONAL_TEXT } from '@/lib/first-time-setup';
import { ElapsedTime, RelativeTime } from '@/components/relative-time';
import { Sensitive } from '@/components/sensitive';
import { Button } from '@/components/ui/button';
import { GatedButton } from '@/components/ui/gated-button';
import { errorMessage, isAbortError } from '@/lib/api';
import { plainMessage } from '@/lib/plain-messages';
import { parseTimestamp } from '@/lib/time';
import { ApiMutationDialog } from './api-mutation-dialog';
import { BillingConfigForm } from './billing-config-form';
import {
  BillingClientError, billingRequestJson, budgetFilterTags, budgetPeriodLabel, budgetScopeLabel,
  formatDecimalMoney, formatInvoiceMonth, googleBillingLinks, payPerUseNote, previousMonthDeltaPercent,
} from './billing-model';
import { useIam } from './iam-context';
import { RESOURCE_KINDS, type WorkspaceResource } from './model';
import { ConsoleLink, EmptyState, InlineAlert, KindIcon, OriginBadge, Panel, SectionHeader, StatusBadge, StatusPill } from './primitives';
import { resourceDisplayStatus, statusFromAuditItem } from './resource-status';
import { resourcesChangedSince, StaleScanNotice } from './scan-staleness';
import { SystemBadge } from './system-resources';
import { useProjectResources } from './use-project-resources';
import { useWorkspace, type LiveDatabaseState } from './workspace-context';
import { GoogleAccountNote, useConsoleHref } from '@/components/google-account';

/* ------------------------------------------------------------------ */
/* Estimated monthly cost (cost scans)                                 */
/* ------------------------------------------------------------------ */

const wholeDollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
const exactDollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2 });

function formatUsd(amount: number): string {
  return Number.isInteger(amount) ? wholeDollars.format(amount) : exactDollars.format(amount);
}

function monthlyTotal(items: readonly CloudAuditItem[]): number {
  return items.reduce((sum, item) => sum + (item.billable ? item.estimatedMonthlyUsd ?? 0 : 0), 0);
}

function byNewest(a: CloudAuditReport, b: CloudAuditReport): number {
  return (parseTimestamp(b.createdAt)?.getTime() ?? 0) - (parseTimestamp(a.createdAt)?.getTime() ?? 0);
}

/** Untracked or changed outside Soldeck first, then by cost, so what needs attention leads. */
function byAttention(a: CloudAuditItem, b: CloudAuditItem): number {
  return Number(b.driftOrOrphan) - Number(a.driftOrOrphan)
    || Number(b.billable) - Number(a.billable)
    || (b.estimatedMonthlyUsd ?? 0) - (a.estimatedMonthlyUsd ?? 0)
    || a.nativeName.localeCompare(b.nativeName);
}

const ARTIFACT_KIND_DISPLAY: Record<CloudAuditArtifactKind, { label: string; icon: ComponentType<LucideProps> }> = {
  image: { label: 'Image', icon: Layers },
  image_package: { label: 'Package', icon: Package },
  source_archive: { label: 'Source archive', icon: FileArchive },
  state_object: { label: 'Soldeck record file', icon: FileCode },
};

function matchAuditItemResource(
  item: CloudAuditItem,
  resources: readonly WorkspaceResource[],
): WorkspaceResource | undefined {
  if (item.artifactKind) return undefined;
  return resources.find(resource => {
    if (resource.kind !== item.resourceType) return false;
    const nativeName = resource.origin === 'managed'
      ? (resource.managed?.adoption?.identity.nativeName ?? resource.name)
      : (resource.external?.nativeName ?? resource.name);
    if (nativeName !== item.nativeName) return false;
    if ((item.resourceType === 'service' || item.resourceType === 'job' || item.resourceType === 'database') &&
      item.region && resource.region && resource.region !== item.region) {
      return false;
    }
    return true;
  });
}

/**
 * Plain words for a cost scan note. Older scans stored engine wording; the "outside Soldeck"
 * note on every existing resource is dropped (the origin badge already says it).
 */
export function plainAuditNote(note: string | null | undefined): string | null {
  if (!note) return null;
  // The scan adds why a resource has no amount ("No amount: …") after any other note.
  const noAmount = note.indexOf('No amount: ');
  if (noAmount > 0) {
    const head = plainAuditNote(note.slice(0, noAmount).trim());
    return head ? `${head} ${note.slice(noAmount)}` : note.slice(noAmount);
  }
  if (note === 'Observed External Resource outside Soldeck structural management.') return null;
  if (note === 'Exists in GCP and is not managed by Soldeck.') return null;
  if (note.startsWith('Labeled managed-by=soldeck in GCP but not tracked')) {
    return "Labelled as Soldeck's in GCP, but Soldeck no longer tracks it. It may be left over from a removed resource.";
  }
  if (note === 'Managed Resource is in failed state and may have partial drift.') {
    return 'Its last change failed, so GCP may not match what Soldeck expects.';
  }
  return plainMessage(note);
}

/** The scan estimates a database by its machine size, as if it runs all month. Say so for a stopped one. */
export const STOPPED_DATABASE_ESTIMATE_NOTE = 'Estimate is for when it runs. While stopped, Google Cloud charges mainly for its storage.';

/** Always at the top: Google's billing report and budgets pages, and a nudge when no budget alert is set. */
function GoogleBillingLinks({ billing }: { billing: CloudTargetBilling | null }) {
  const consoleHref = useConsoleHref();
  const { report, budgets } = googleBillingLinks(billing?.connection.data?.billingAccountName);
  const noBudget = billing?.budgets.status === 'available' && billing.budgets.data?.length === 0;
  return (
    <nav aria-label="Google billing pages" className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[13px]">
      {([['Google billing report', report], ['Google budgets', budgets]] as const).map(([label, href]) => (
        <a key={label} href={consoleHref(href)} target="_blank" rel="noreferrer" className="inline-flex items-center gap-0.5 rounded font-medium text-primary underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
          {label}<ArrowUpRight className="size-3.5" aria-hidden="true" />
        </a>
      ))}
      {noBudget && <span className="text-xs text-muted-foreground">No budget alert is set. Google can email you when spending passes an amount.</span>}
    </nav>
  );
}

/** Compact, table-like rows for the resources a cost scan found. Re-exported from activity-tab for Danger Zone. */
export function AuditItemRows({
  items,
  resources = [],
  operations = [],
  liveDatabaseStates = {},
  className,
}: {
  items: readonly CloudAuditItem[];
  resources?: readonly WorkspaceResource[];
  operations?: readonly OperationRecord[];
  liveDatabaseStates?: Readonly<Record<string, LiveDatabaseState>>;
  className?: string;
}) {
  if (items.length === 0) {
    return <p className={cn('px-4 py-3 text-[13px] text-muted-foreground sm:px-5', className)}>This cost scan found no resources.</p>;
  }
  return (
    <ul className={cn('divide-y divide-border', className)}>
      {[...items].sort(byAttention).map(item => {
        const artifactDisplay = item.artifactKind ? ARTIFACT_KIND_DISPLAY[item.artifactKind] : undefined;
        const ArtifactIcon = artifactDisplay?.icon;
        const itemLabel = artifactDisplay?.label ?? RESOURCE_KINDS[item.resourceType].label;
        const matched = matchAuditItemResource(item, resources);
        const liveStatus = matched ? resourceDisplayStatus(matched, operations, liveDatabaseStates) : null;
        const itemStatus = statusFromAuditItem(item, liveStatus);
        const system = matched?.external?.system ?? null;
        const note = plainAuditNote(item.notes);
        const perUse = payPerUseNote(item);
        const stoppedNote = item.resourceType === 'database' && itemStatus.state === 'stopped' &&
          typeof item.estimatedMonthlyUsd === 'number' ? STOPPED_DATABASE_ESTIMATE_NOTE : null;
        return (
          <li
            key={`${item.resourceType}/${item.artifactKind ?? ''}/${item.region}/${item.nativeName}`}
            className="flex items-start gap-3 px-4 py-2.5 sm:px-5"
          >
            {ArtifactIcon ? (
              <ArtifactIcon size={15} strokeWidth={1.8} aria-hidden="true" className="mt-[3px] shrink-0 text-muted-foreground" />
            ) : (
              <KindIcon kind={item.resourceType} className="mt-[3px] shrink-0 text-muted-foreground" />
            )}
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <span className="min-w-0 break-all font-mono text-[13px] font-medium leading-5 text-foreground">{item.nativeName}</span>
                {system ? <SystemBadge reason={system.reason} label={system.label} /> : <OriginBadge origin={item.ownership} />}
                <StatusBadge status={itemStatus} />
              </div>
              <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
                {itemLabel}
                <span aria-hidden="true" className="mx-1.5 text-muted-foreground/50">·</span>
                <span className="font-mono text-[11px]">{item.region}</span>
                {note && (
                  <>
                    <span aria-hidden="true" className="mx-1.5 text-muted-foreground/50">·</span>
                    {note}
                  </>
                )}
                {stoppedNote && (
                  <>
                    <span aria-hidden="true" className="mx-1.5 text-muted-foreground/50">·</span>
                    <span data-testid="stopped-estimate-note">{stoppedNote}</span>
                  </>
                )}
              </p>
            </div>
            <div className="shrink-0 pt-0.5 text-right">
              {item.billable ? (
                typeof item.estimatedMonthlyUsd === 'number' ? (
                  <span className="font-mono text-xs font-medium tabular-nums text-foreground">
                    ~{formatUsd(item.estimatedMonthlyUsd)}
                    <span className="font-normal text-muted-foreground">/mo</span>
                  </span>
                ) : perUse ? (
                  <span className="grid text-xs"><span className="font-medium text-foreground">Pay per use</span><span className="text-muted-foreground">{perUse}</span></span>
                ) : (
                  <span className="text-xs font-medium text-foreground">No estimate</span>
                )
              ) : (
                <span className="text-xs text-muted-foreground">No cost</span>
              )}
            </div>
          </li>
        );
      })}
    </ul>
  );
}

function CostStat({ label, value, detail, warn = false }: {
  label: string; value: ReactNode; detail: ReactNode; warn?: boolean;
}) {
  return (
    <div className="min-w-0 bg-card px-4 py-3 sm:px-5">
      <p className="text-xs font-medium text-muted-foreground">{label}</p>
      <p className={cn('mt-1 text-lg font-semibold leading-6 tracking-tight tabular-nums', warn ? 'text-warning' : 'text-foreground')}>
        {value}
      </p>
      <p className="mt-0.5 truncate text-xs text-muted-foreground">{detail}</p>
    </div>
  );
}

function LatestCostScan({
  report,
  resources,
  operations,
  liveDatabaseStates,
}: {
  report: CloudAuditReport;
  resources: readonly WorkspaceResource[];
  operations: readonly OperationRecord[];
  liveDatabaseStates: Readonly<Record<string, LiveDatabaseState>>;
}) {
  const items = report.items ?? [];
  const total = monthlyTotal(items);
  return (
    <Panel className="overflow-hidden">
      <div className="grid grid-cols-2 gap-px bg-border sm:grid-cols-4">
        <CostStat
          label="Estimated monthly"
          value={<>~{formatUsd(total)}</>}
          detail="Fixed charges. Use is extra."
        />
        <CostStat
          label="Billable"
          value={report.billableCount}
          detail={`of ${items.length} found`}
        />
        <CostStat
          label="Untracked or changed"
          value={report.orphanCount}
          detail={report.orphanCount > 0 ? 'Marked “Needs attention” below' : 'None found'}
          warn={report.orphanCount > 0}
        />
        <CostStat
          label="Last scan"
          value={<RelativeTime value={report.completedAt ?? report.createdAt} className="font-sans" />}
          detail={report.completedAt
            ? <>Took <ElapsedTime since={report.createdAt} until={report.completedAt} className="text-[11px]" /></>
            : 'Latest completed scan'}
        />
      </div>
      <AuditItemRows
        items={items}
        resources={resources}
        operations={operations}
        liveDatabaseStates={liveDatabaseStates}
        className="border-t border-border"
      />
    </Panel>
  );
}

function EarlierCostScan({
  report,
  resources,
  operations,
  liveDatabaseStates,
}: {
  report: CloudAuditReport;
  resources: readonly WorkspaceResource[];
  operations: readonly OperationRecord[];
  liveDatabaseStates: Readonly<Record<string, LiveDatabaseState>>;
}) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const failed = report.status === 'failed';
  const items = report.items ?? [];
  const total = monthlyTotal(items);
  return (
    <li>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => setOpen(value => !value)}
        className="flex w-full items-center gap-3 px-4 py-2.5 text-left transition-colors hover:bg-muted/40 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring sm:px-5"
      >
        <RelativeTime value={report.completedAt ?? report.createdAt} className="w-20 shrink-0 text-xs text-muted-foreground" />
        <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-foreground">
          {failed ? (
            // A cost scan is an event run, so it keeps the activity outcome word ("Failed"), not a resource status.
            <StatusPill tone="danger">Failed</StatusPill>
          ) : (
            <>
              <span>{report.billableCount} billable</span>
              <span aria-hidden="true" className="text-muted-foreground/50">·</span>
              <span className={cn(report.orphanCount > 0 ? 'text-warning' : 'text-muted-foreground')}>
                {report.orphanCount} untracked or changed
              </span>
              <span aria-hidden="true" className="text-muted-foreground/50">·</span>
              <span className="font-mono text-xs tabular-nums text-muted-foreground">~{formatUsd(total)}/mo</span>
            </>
          )}
        </span>
        <ChevronDown
          size={15}
          className={cn('shrink-0 text-muted-foreground transition-transform duration-150', open && 'rotate-180')}
          aria-hidden="true"
        />
      </button>
      {open && (
        <div id={panelId} className="border-t border-border bg-muted/25">
          {failed
            ? <div className="p-4 sm:px-5"><InlineAlert>{plainMessage(report.errorMessage) || 'This cost scan failed without an error message.'}</InlineAlert></div>
            : <AuditItemRows items={items} resources={resources} operations={operations} liveDatabaseStates={liveDatabaseStates} />}
        </div>
      )}
    </li>
  );
}

function CostScanSection({ disconnected }: { disconnected: boolean }) {
  const { audits, auditing, runAudit, changes, operations } = useWorkspace();
  // Match scan rows against every environment's resources (not only the one you came from), with
  // the same live status the Resources tab shows.
  const project = useProjectResources();
  const liveResources = project.rows;
  const liveOps = operations ?? [];
  const liveDbs = project.liveDatabaseStates;
  const sorted = [...audits].sort(byNewest);
  const head = sorted[0];
  const running = sorted.find(scan => scan.status === 'queued' || scan.status === 'running');
  const latest = sorted.find(scan => scan.status === 'succeeded');
  const busy = Boolean(auditing) || running !== undefined;
  // A failure only leads when it is the latest scan and no newer scan is in flight.
  const headFailure = !busy && head?.status === 'failed' ? head : undefined;
  const earlier = sorted.filter(scan => scan !== latest && scan !== running && scan !== headFailure);

  const runButton = (
    <Button
      type="button"
      variant="outline"
      size="sm"
      disabled={busy || disconnected}
      aria-busy={busy || undefined}
      onClick={() => void runAudit()}
    >
      {busy
        ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
        : <ScanSearch className="size-3.5" aria-hidden="true" />}
      {busy ? 'Scanning…' : 'Run cost scan'}
    </Button>
  );

  return (
    <section className="grid content-start gap-3" aria-label="Estimated monthly cost">
      <SectionHeader
        title="Estimated monthly cost"
        description="Scans this GCP project for billable resources, estimates monthly spend, and flags anything Soldeck does not track or that was changed outside Soldeck."
        icon={<ScanSearch size={15} className="text-muted-foreground" aria-hidden="true" />}
        actions={sorted.length > 0 || busy ? runButton : undefined}
      />

      {busy && (
        <Panel className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-4 py-3 sm:px-5" role="status">
          {/* A cost scan is an event run: it keeps the activity progress words, not a resource status. */}
          <StatusPill tone="progress">{running?.status === 'queued' ? 'Queued' : 'Scanning'}</StatusPill>
          <span className="min-w-0 flex-1 text-[13px] text-muted-foreground">Looking for billable resources in this GCP project.</span>
          {running && <ElapsedTime since={running.createdAt} className="text-xs text-muted-foreground" />}
        </Panel>
      )}

      {headFailure && (
        <InlineAlert title="The latest cost scan failed">
          {plainMessage(headFailure.errorMessage) || 'The cost scan failed without an error message. Try running it again.'}
          <span className="mt-1 block text-xs text-muted-foreground">
            <RelativeTime value={headFailure.completedAt ?? headFailure.createdAt} />
          </span>
        </InlineAlert>
      )}

      {latest && !busy && (
        <StaleScanNotice
          count={resourcesChangedSince(latest.completedAt ?? latest.createdAt, changes ?? [])}
          snapshot="scan"
          actionLabel="Rescan"
          busyLabel="Scanning…"
          busy={busy}
          disabled={disconnected}
          onAction={() => void runAudit()}
        />
      )}

      {latest ? (
        <LatestCostScan report={latest} resources={liveResources} operations={liveOps} liveDatabaseStates={liveDbs} />
      ) : !busy && sorted.length === 0 ? (
        <EmptyState
          icon={<ScanSearch size={18} aria-hidden="true" />}
          title="No cost scan yet"
          description="Run a cost scan to see which resources in this GCP project are billable and what they cost each month."
          action={runButton}
        />
      ) : null}

      {earlier.length > 0 && (
        <div className="grid gap-2">
          <h3 className="text-xs font-medium text-muted-foreground">Earlier reports</h3>
          <Panel className="overflow-hidden">
            <ul className="divide-y divide-border">
              {earlier.map(report => (
                <EarlierCostScan
                  key={report.id}
                  report={report}
                  resources={liveResources}
                  operations={liveOps}
                  liveDatabaseStates={liveDbs}
                />
              ))}
            </ul>
          </Panel>
        </div>
      )}
    </section>
  );
}

export function BillingTab({ disconnected = false }: { disconnected?: boolean }) {
  const consoleHref = useConsoleHref();
  const { target } = useWorkspace();
  const { reload: reloadIam } = useIam();
  const [billing, setBilling] = useState<CloudTargetBilling | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [refreshError, setRefreshError] = useState('');
  const [apiNotice, setApiNotice] = useState<{ tone: 'success' | 'warning'; text: string } | null>(null);
  const [copiedCmdKey, setCopiedCmdKey] = useState<string | null>(null);
  const [enableDialog, setEnableDialog] = useState<{
    targetId: string;
    projectId: string;
    serviceName: string;
  } | null>(null);

  const controllerRef = useRef<AbortController | null>(null);
  const generationRef = useRef(0);
  const refreshControllerRef = useRef<AbortController | null>(null);
  const refreshGenRef = useRef(0);

  // Refreshing reads costs and the export settings live only in Soldeck: nothing here is gated by
  // GCP permissions. Google decides what the account can read.
  const disconnectedReason = disconnected ? 'Reconnect this GCP project from Projects to refresh actual costs.' : null;

  const loadBilling = useCallback(async () => {
    const gen = ++generationRef.current;
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    setLoading(true);
    setLoadError('');
    try {
      const data = await billingRequestJson<CloudTargetBilling>(
        `/api/cloud-targets/${encodeURIComponent(target.id)}/billing`,
        { signal: controller.signal },
      );
      if (controller.signal.aborted || gen !== generationRef.current) return;
      setBilling(data);
    } catch (err) {
      if (!controller.signal.aborted && !isAbortError(err) && gen === generationRef.current) {
        setLoadError(err instanceof Error ? err.message : 'Could not load billing information.');
      }
    } finally {
      if (!controller.signal.aborted && gen === generationRef.current) {
        setLoading(false);
      }
    }
  }, [target.id]);

  useEffect(() => {
    refreshGenRef.current += 1;
    refreshControllerRef.current?.abort();
    setRefreshing(false);
    setBilling(null);
    setRefreshError('');
    setApiNotice(null);
    setEnableDialog(null);
    void loadBilling();
    return () => {
      controllerRef.current?.abort();
      refreshControllerRef.current?.abort();
    };
  }, [loadBilling]);

  async function handleRefresh() {
    if (disconnected || refreshing) return;
    const gen = ++refreshGenRef.current;
    refreshControllerRef.current?.abort();
    const controller = new AbortController();
    refreshControllerRef.current = controller;
    setRefreshing(true);
    setRefreshError('');
    try {
      const updated = await billingRequestJson<CloudTargetBilling>(
        `/api/cloud-targets/${encodeURIComponent(target.id)}/billing/refresh`,
        { method: 'POST', signal: controller.signal },
      );
      if (controller.signal.aborted || gen !== refreshGenRef.current) return;
      setBilling(updated);
    } catch (err) {
      if (controller.signal.aborted || isAbortError(err) || gen !== refreshGenRef.current) return;
      if (err instanceof BillingClientError && err.code === 'refresh_rate_limited' && err.retryAfterSeconds) {
        setRefreshError(`Billing refresh is on cooldown. Try again in ${err.retryAfterSeconds}s.`);
      } else {
        setRefreshError(errorMessage(err, 'Could not refresh billing data.'));
      }
    } finally {
      if (!controller.signal.aborted && gen === refreshGenRef.current) {
        setRefreshing(false);
      }
    }
  }

  function openEnableApiDialog(enableApi: NonNullable<NonNullable<BillingApiError['guidance']>['enableApi']>) {
    if (disconnected || !enableApi.cloudTargetId) return;
    setApiNotice(null);
    setEnableDialog({
      targetId: enableApi.cloudTargetId,
      projectId: enableApi.projectId,
      serviceName: enableApi.serviceName,
    });
  }

  function handleApiEnabled(result: ApiMutationResult) {
    if (result.status === 'succeeded') {
      setApiNotice({
        tone: 'success',
        text: `Enabled ${result.serviceName} (correlation ${result.correlationId}). Refreshing billing data…`,
      });
      void handleRefresh();
      void reloadIam();
    } else if (result.status === 'pending') {
      setApiNotice({
        tone: 'warning',
        text: `Google Cloud accepted activation for ${result.serviceName} (${result.operationName ?? 'in progress'}). Click Refresh actual costs once enabled.`,
      });
      void reloadIam();
    } else {
      setApiNotice({
        tone: 'warning',
        text: `Activation for ${result.serviceName} did not return confirmation (correlation ${result.correlationId}). Refresh billing or check Settings → Access & setup before retrying.`,
      });
      void reloadIam();
    }
  }

  async function copyGcloudCommand(key: string, command: string) {
    try {
      await navigator.clipboard.writeText(command);
      setCopiedCmdKey(key);
      setTimeout(() => setCopiedCmdKey(cur => (cur === key ? null : cur)), 2000);
    } catch {
      setCopiedCmdKey(null);
    }
  }

  function renderSectionError(sectionKey: string, sectionError: BillingApiError, fallbackMessage: string) {
    const enableApi = sectionError.guidance?.enableApi;
    const gcloudCommand = enableApi
      ? `gcloud services enable ${enableApi.serviceName} --project=${enableApi.projectId}`
      : null;
    const canAutoEnable = Boolean(!disconnected && enableApi?.cloudTargetId);
    return (
      <InlineAlert tone="warning" title={sectionError.error}>
        <div className="grid gap-2 text-xs">
          <p>{sectionError.guidance?.message ?? fallbackMessage}</p>
          {gcloudCommand && enableApi && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-background/80 px-2.5 py-1.5 font-mono text-[11px]">
              <span className="break-all">
                gcloud services enable {enableApi.serviceName} --project=
                <Sensitive value={enableApi.projectId} what="project ID" kind="project-id" />
              </span>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                aria-label={`Copy command to enable ${enableApi!.serviceName}`}
                onClick={() => void copyGcloudCommand(sectionKey, gcloudCommand)}
              >
                {copiedCmdKey === sectionKey ? <Check className="size-3" /> : <Copy className="size-3" />}
              </Button>
            </div>
          )}
          {enableApi && canAutoEnable && (
            <div className="flex flex-wrap items-center gap-2 pt-0.5">
              <Button
                type="button"
                size="xs"
                disabled={refreshing}
                onClick={() => openEnableApiDialog(enableApi)}
              >
                <Power className="size-3" aria-hidden="true" />
                Enable {enableApi.serviceName} automatically
              </Button>
            </div>
          )}
        </div>
      </InlineAlert>
    );
  }

  const conn = billing?.connection ?? null;
  const budgets = billing?.budgets ?? null;
  const costs = billing?.costs ?? null;

  return (
    <div className="grid max-w-5xl gap-8">
      <GoogleBillingLinks billing={billing} />
      {/* 1. Lead with estimated monthly cost & billable resource breakdown */}
      <CostScanSection disconnected={disconnected} />

      {/* 2. Secondary: Cloud Billing linkage, budgets, and BigQuery Billing Export */}
      <section className="grid gap-5 border-t border-border pt-6" aria-label="Billing export">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <SectionHeader
            title="Billing export"
            description="Cloud Billing linkage, configured budgets, and optional BigQuery Billing Export actual spend."
          />
          <GatedButton
            type="button"
            size="sm"
            variant="outline"
            reason={disconnectedReason}
            disabled={refreshing || loading}
            onClick={() => void handleRefresh()}
          >
            {refreshing ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" /> : <RefreshCw className="size-3.5" aria-hidden="true" />}
            Refresh actual costs
          </GatedButton>
        </div>

        <InlineAlert tone="info" title="GCP billing export lag">
          Billing exports update throughout the day and commonly lag usage by hours. Credits and adjustments can change totals after month-end.
        </InlineAlert>

        {loadError && <InlineAlert tone="danger" title="Could not load billing">{loadError}</InlineAlert>}
        {refreshError && <InlineAlert tone="warning" title="Refresh notice">{refreshError}</InlineAlert>}
        {apiNotice && <InlineAlert tone={apiNotice.tone}>{apiNotice.text}</InlineAlert>}

        {loading && !billing ? (
          <Panel className="p-5 text-xs text-muted-foreground">Loading billing status and cached costs…</Panel>
        ) : billing && (
          <>
            {/* Billing Connection */}
            <Panel className="grid gap-3 p-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-sm font-semibold text-foreground">Billing connection</h3>
                  <StatusPill
                    tone={
                      conn?.status === 'available' && conn.data?.billingEnabled ? 'success'
                        : conn?.status === 'unlinked' ? 'warning'
                          : 'danger'
                    }
                  >
                    {conn?.status === 'available'
                      ? conn.data?.billingEnabled ? 'Billing enabled' : 'Billing disabled'
                      : conn?.status === 'unlinked'
                        ? 'Unlinked'
                        : 'Unavailable'}
                  </StatusPill>
                  {conn?.stale && <StatusPill tone="warning" title="Soldeck could not refresh this. It shows the last answer it got.">May be out of date</StatusPill>}
                </div>
                {conn?.data?.consoleUrl && (
                  <ConsoleLink href={conn.data.consoleUrl} label="GCP Billing" className="h-8 border border-border bg-card px-2.5" />
                )}
              </div>
              {conn?.data?.consoleUrl && <GoogleAccountNote />}

              {conn?.data && (
                <p className="text-xs text-muted-foreground">
                  Billing account:{' '}
                  <code className="font-mono text-foreground">
                    {conn.data.billingAccountName
                      ? <Sensitive value={conn.data.billingAccountName} what="billing account" />
                      : 'None linked'}
                  </code>
                  {conn.observedAt && <> · Observed by Soldeck <RelativeTime value={conn.observedAt} /></>}
                </p>
              )}

              <p className="text-xs text-muted-foreground" data-testid="free-trial-note">
                {FREE_TRIAL_CONDITIONAL_TEXT}{' '}
                <a href={GOOGLE_CLOUD_FREE_TRIAL_DOCS_URL} target="_blank" rel="noopener noreferrer" className="font-medium text-primary underline">
                  Google&apos;s free trial details
                </a>
                .
              </p>

              {conn?.error && renderSectionError(
                'connection',
                conn.error,
                'Check that your Google account can read the Cloud Billing API for this project.',
              )}
            </Panel>

            {/* Actual Costs (BigQuery Export) or Setup Guide */}
            <Panel className="grid gap-4 p-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="flex items-center gap-1.5 text-sm font-semibold text-foreground">
                    <DollarSign className="size-4 text-muted-foreground" aria-hidden="true" />
                    Actual spend (BigQuery Billing Export)
                  </h3>
                  {costs?.stale && <StatusPill tone="warning" title="Soldeck could not refresh this. It shows the last answer it got.">May be out of date</StatusPill>}
                </div>
                {costs?.observedAt && (
                  <span className="text-[11px] text-muted-foreground">
                    Observed by Soldeck <RelativeTime value={costs.observedAt} />
                  </span>
                )}
              </div>

              {costs?.error && renderSectionError(
                'costs',
                costs.error,
                'BigQuery billing export query did not complete.',
              )}

              {!billing.config ? (
                <div className="grid gap-2 rounded-xl border border-border bg-muted/20 p-4 text-xs">
                  <p className="font-semibold text-foreground">BigQuery Billing Export is not configured</p>
                  <ol className="grid list-decimal gap-1 pl-4 text-muted-foreground">
                    <li>Enable Standard Cloud Billing export to BigQuery in GCP Billing Console.</li>
                    <li>Note the export project ID, dataset ID, and table name (<code className="font-mono">gcp_billing_export_v1_*</code>).</li>
                    <li>Make sure your Google account has <code className="font-mono">roles/bigquery.jobUser</code> on the export project and <code className="font-mono">roles/bigquery.dataViewer</code> on the export dataset.</li>
                    <li>Enter those three fields below, save, and click <strong>Refresh actual costs</strong>.</li>
                  </ol>
                </div>
              ) : !costs?.data ? (
                <p className="text-xs text-muted-foreground">
                  Export table configured (
                  <code className="font-mono text-foreground">
                    <Sensitive value={billing.config.billingProjectId} what="billing export project ID" kind="project-id" />
                    .{billing.config.datasetId}.
                    <Sensitive value={billing.config.tableName} what="billing export table name" />
                  </code>
                  ). Click <strong>Refresh actual costs</strong> to run the bounded BigQuery cost query.
                </p>
              ) : costs.data.currencies.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  No exported charges found for invoice month <code className="font-mono">{formatInvoiceMonth(costs.data.invoiceMonth)}</code>.
                  This does not guarantee a zero bill if export data is still lagging.
                </p>
              ) : (
                <div className="grid gap-6">
                  {costs.data.currencies.map(bucket => {
                    const delta = previousMonthDeltaPercent(bucket.current, bucket.previous);
                    return (
                      <div key={bucket.currency} className="grid gap-4 border-t border-border pt-4 first:border-t-0 first:pt-0">
                        <div className="grid gap-3 sm:grid-cols-3">
                          <div className="rounded-xl border border-border bg-card p-3.5">
                            <span className="text-xs text-muted-foreground">
                              MTD net spend ({formatInvoiceMonth(costs.data!.invoiceMonth)})
                            </span>
                            <p className="mt-1 font-mono text-lg font-semibold text-foreground">
                              {bucket.current ? formatDecimalMoney(bucket.current.net, bucket.currency) : 'No exported charges'}
                            </p>
                            {bucket.current && (
                              <p className="mt-1 text-[11px] text-muted-foreground">
                                Gross {formatDecimalMoney(bucket.current.gross, bucket.currency)} · Credits {formatDecimalMoney(bucket.current.credits, bucket.currency)}
                              </p>
                            )}
                          </div>
                          <div className="rounded-xl border border-border bg-card p-3.5">
                            <span className="text-xs text-muted-foreground">
                              Previous invoice month total ({formatInvoiceMonth(costs.data!.previousInvoiceMonth)})
                            </span>
                            <p className="mt-1 font-mono text-lg font-semibold text-foreground">
                              {bucket.previous ? formatDecimalMoney(bucket.previous.net, bucket.currency) : 'No exported charges'}
                            </p>
                            {delta && <p className="mt-1 text-[11px] text-muted-foreground">{delta}</p>}
                          </div>
                          <div className="rounded-xl border border-border bg-card p-3.5">
                            <span className="text-xs text-muted-foreground">Latest export timestamp</span>
                            <p className="mt-1 text-xs font-medium text-foreground">
                              {bucket.current?.latestExportTime
                                ? <RelativeTime value={bucket.current.latestExportTime} />
                                : 'Not reported'}
                            </p>
                          </div>
                        </div>

                        {bucket.daily.length > 0 && (
                          <div className="grid gap-2">
                            <h4 className="text-xs font-semibold text-foreground">Daily exported spend (last 30 UTC days · {bucket.currency})</h4>
                            <div className="max-h-56 overflow-auto rounded-lg border border-border">
                              <table className="w-full text-left text-xs">
                                <thead>
                                  <tr className="border-b border-border bg-muted/30 text-muted-foreground">
                                    <th className="px-3 py-1.5 font-medium">UTC date</th>
                                    <th className="px-3 py-1.5 font-medium">Gross</th>
                                    <th className="px-3 py-1.5 font-medium">Credits</th>
                                    <th className="px-3 py-1.5 font-medium">Net</th>
                                  </tr>
                                </thead>
                                <tbody className="divide-y divide-border font-mono">
                                  {bucket.daily.map(day => (
                                    <tr key={day.date}>
                                      <td className="px-3 py-1.5 text-foreground">{day.date}</td>
                                      <td className="px-3 py-1.5 text-muted-foreground">{formatDecimalMoney(day.gross, bucket.currency)}</td>
                                      <td className="px-3 py-1.5 text-muted-foreground">{formatDecimalMoney(day.credits, bucket.currency)}</td>
                                      <td className="px-3 py-1.5 text-foreground">{formatDecimalMoney(day.net, bucket.currency)}</td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            </div>
                          </div>
                        )}

                        {bucket.services.length > 0 && (
                          <div className="grid gap-2">
                            <h4 className="text-xs font-semibold text-foreground">Top services ({formatInvoiceMonth(costs.data!.invoiceMonth)} · {bucket.currency})</h4>
                            <div className="overflow-x-auto rounded-lg border border-border">
                              <table className="w-full text-left text-xs">
                                <thead>
                                  <tr className="border-b border-border bg-muted/30 text-muted-foreground">
                                    <th className="px-3 py-1.5 font-medium">Service</th>
                                    <th className="px-3 py-1.5 font-medium">Gross</th>
                                    <th className="px-3 py-1.5 font-medium">Credits</th>
                                    <th className="px-3 py-1.5 font-medium">Net</th>
                                  </tr>
                                </thead>
                                <tbody className="divide-y divide-border">
                                  {bucket.services.map(svc => (
                                    <tr key={svc.id}>
                                      <td className="px-3 py-1.5 text-foreground">{svc.name}</td>
                                      <td className="px-3 py-1.5 font-mono text-muted-foreground">{formatDecimalMoney(svc.gross, bucket.currency)}</td>
                                      <td className="px-3 py-1.5 font-mono text-muted-foreground">{formatDecimalMoney(svc.credits, bucket.currency)}</td>
                                      <td className="px-3 py-1.5 font-mono text-foreground">{formatDecimalMoney(svc.net, bucket.currency)}</td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            </div>
                          </div>
                        )}

                        {bucket.skus.length > 0 && (
                          <div className="grid gap-2">
                            <h4 className="text-xs font-semibold text-foreground">Top SKUs ({formatInvoiceMonth(costs.data!.invoiceMonth)} · {bucket.currency})</h4>
                            <div className="overflow-x-auto rounded-lg border border-border">
                              <table className="w-full text-left text-xs">
                                <thead>
                                  <tr className="border-b border-border bg-muted/30 text-muted-foreground">
                                    <th className="px-3 py-1.5 font-medium">SKU</th>
                                    <th className="px-3 py-1.5 font-medium">Net</th>
                                  </tr>
                                </thead>
                                <tbody className="divide-y divide-border">
                                  {bucket.skus.map(sku => (
                                    <tr key={sku.id}>
                                      <td className="px-3 py-1.5 text-foreground">{sku.name}</td>
                                      <td className="px-3 py-1.5 font-mono text-foreground">{formatDecimalMoney(sku.net, bucket.currency)}</td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </Panel>

            {/* Configured Budgets */}
            <Panel className="grid gap-3 p-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-sm font-semibold text-foreground">Configured budgets</h3>
                  {budgets?.stale && <StatusPill tone="warning" title="Soldeck could not refresh this. It shows the last answer it got.">May be out of date</StatusPill>}
                </div>
                {budgets?.observedAt && (
                  <span className="text-[11px] text-muted-foreground">
                    Observed by Soldeck <RelativeTime value={budgets.observedAt} />
                  </span>
                )}
              </div>

              {budgets?.error && renderSectionError(
                'budgets',
                budgets.error,
                'Could not list Cloud Billing Budgets.',
              )}

              {budgets?.data && budgets.data.length === 0 ? (
                <p className="text-xs text-muted-foreground">No Cloud Billing budgets apply to this project.</p>
              ) : budgets?.data && budgets.data.length > 0 ? (
                <ul className="grid gap-2.5">
                  {budgets.data.map(budget => {
                    const tags = budgetFilterTags(budget);
                    return (
                      <li key={budget.name} className="grid gap-1.5 rounded-lg border border-border bg-muted/20 p-3 text-xs">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-semibold text-foreground">{budget.displayName}</span>
                            <StatusPill tone="neutral">{budgetScopeLabel(budget.scope)}</StatusPill>
                          </div>
                          <a
                            href={consoleHref(budget.consoleUrl)}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-1 text-[11px] font-medium text-muted-foreground hover:text-foreground"
                          >
                            Budgets Console
                            <ArrowUpRight className="size-3" aria-hidden="true" />
                          </a>
                        </div>
                        <p className="text-muted-foreground">
                          Amount:{' '}
                          <strong className="font-mono text-foreground">
                            {budget.amount.type === 'specified'
                              ? formatDecimalMoney(budget.amount.money.amount, budget.amount.money.currency)
                              : 'Last period spend'}
                          </strong>
                          {' · '}
                          {budgetPeriodLabel(budget.period)}
                        </p>
                        {budget.thresholds.length > 0 && (
                          <p className="text-muted-foreground">
                            Alert thresholds:{' '}
                            {budget.thresholds.map(t => `${Math.round(t.thresholdPercent * 100)}% (${t.spendBasis.toLowerCase().replaceAll('_', ' ')})`).join(', ')}
                          </p>
                        )}
                        {tags.length > 0 && (
                          <p className="text-[11px] text-muted-foreground">Filters: {tags.join(' · ')}</p>
                        )}
                      </li>
                    );
                  })}
                  <li className="list-none"><GoogleAccountNote className="text-[11px] text-muted-foreground" /></li>
                </ul>
              ) : null}
            </Panel>

            {/* BigQuery export settings: stored in Soldeck only, never gated by GCP permissions. */}
            <BillingConfigForm
              targetId={target.id}
              config={billing.config}
              disconnected={disconnected}
              onUpdated={setBilling}
              onSuggestRefresh={() => void handleRefresh()}
            />
          </>
        )}
      </section>

      {enableDialog && (
        <ApiMutationDialog
          open={true}
          onOpenChange={open => { if (!open) setEnableDialog(null); }}
          action="enable"
          targetId={enableDialog.targetId}
          projectId={enableDialog.projectId}
          serviceName={enableDialog.serviceName}
          onCompleted={handleApiEnabled}
        />
      )}
    </div>
  );
}
