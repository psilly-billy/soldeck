'use client';

/**
 * Overview tab, the default. A read-only summary of the project and environment:
 * the project summary, setup status, what needs attention (each item links to where it is
 * fixed), the cost estimate, and recent activity.
 * Nothing here changes GCP; actions open the same sheets and pages as the rest of the workspace.
 */
import { useEffect, useMemo, useState } from 'react';
import { openInspector } from '@/components/activity/use-inspector';
import Link from 'next/link';
import { ArrowRight, CircleCheck, DollarSign, ScanSearch, TriangleAlert } from 'lucide-react';
import { cn } from 'cn';
import { RelativeTime, useNow } from '@/components/relative-time';
import { Button, buttonVariants } from '@/components/ui/button';
import { projectHref } from '@/lib/workspace-urls';
import { fetchJson } from '@/lib/api';
import { useProjectAccess } from '@/components/project-access';
import { openDriftCount, useOpenDrift } from './open-drift-context';
import {
  buildAttentionItems, formatUsd, summarizeCostScans, type AttentionItem, type AttentionTarget, type WaitingProposal,
} from './overview-model';
import { OnboardingCard } from './onboarding-card';
import { EmptyState, Panel, ScopeTag, SectionHeader, StatusPill } from './primitives';
import { RecentActivity } from './recent-activity';
import { useBillingAccessStatus } from './use-billing-status';
import { useWorkspace } from './workspace-context';
import { ForeignInstallNotice, foreignInstallCount } from './system-resources';
import { WorkspaceKpis } from './workspace-kpis';

/** Sends the user to where an attention item is handled. */
export function useOpenAttentionTarget(): (target: AttentionTarget) => void {
  const { setTab, openActivity, openMap, openSettings, openResources } = useWorkspace();
  return (target: AttentionTarget) => {
    if ('href' in target) return;
    switch (target.tab) {
      case 'deployments': setTab('deployments'); break;
      case 'billing': setTab('billing'); break;
      case 'activity': {
        // A finished Operation opens in the inspector right here; live work opens on the Activity tab.
        const { itemId, operationId } = target;
        if (operationId && !itemId) openInspector({ kind: 'operation', id: operationId });
        else openActivity(itemId ? { itemId } : undefined);
        break;
      }
      case 'map': openMap(target.view); break;
      case 'settings': openSettings(target.section); break;
      case 'resources': openResources(target.kind); break;
    }
  };
}

/**
 * AI agent proposals waiting in this environment, for "Needs attention". Read again every 15 seconds,
 * as the proposals section above the tabs does, so the two agree. A failed read keeps the last answer.
 */
function useWaitingProposals(environmentId: string): readonly WaitingProposal[] {
  const [proposals, setProposals] = useState<readonly WaitingProposal[]>([]);
  useEffect(() => {
    let stopped = false;
    const load = () => {
      fetchJson<{ proposals?: unknown } | null>(`/api/environments/${encodeURIComponent(environmentId)}/agent-proposals`)
        .then(data => {
          if (stopped || !data || !Array.isArray(data.proposals)) return;
          setProposals(data.proposals.flatMap((item: Partial<WaitingProposal> | null) => (
            item && typeof item.agentName === 'string' && typeof item.serviceName === 'string'
              ? [{
                agentName: item.agentName, serviceName: item.serviceName, isNewService: item.isNewService === true,
                ...(item.kind === 'image' || item.kind === 'delete' ? { kind: item.kind } : {}),
              }]
              : []
          )));
        })
        .catch(() => undefined);
    };
    load();
    const timer = setInterval(() => { if (!document.hidden) load(); }, 15_000);
    return () => { stopped = true; clearInterval(timer); };
  }, [environmentId]);
  return proposals;
}

function NeedsAttention({ disconnected }: { disconnected: boolean }) {
  const {
    target, environment, deployments, liveItems, operations, liveDatabaseStates, resources, resourceName, architectureSummary, ready, inventoryReady,
  } = useWorkspace();
  const { access, loading: accessLoading } = useProjectAccess();
  const drift = useOpenDrift();
  const { issue: billingIssue, billingOff, loaded: billingLoaded } = useBillingAccessStatus(target.id, !disconnected);
  const now = useNow(60000);
  const openTarget = useOpenAttentionTarget();
  const waitingProposals = useWaitingProposals(environment.id);

  const items = useMemo(() => buildAttentionItems({
    now,
    projectRecordId: target.id,
    environmentId: environment.id,
    deployments,
    liveItems,
    operations,
    liveDatabaseStates,
    resources,
    resourceName,
    openDriftCount: openDriftCount(drift),
    openDriftPartial: drift?.status === 'partial',
    coverageGaps: architectureSummary?.coverageGaps,
    disconnected,
    accountAccess: access,
    billingIssue,
    billingOff,
    waitingProposals,
  }), [waitingProposals, access, architectureSummary, billingIssue, billingOff, deployments, disconnected, drift, environment.id, liveDatabaseStates, liveItems, now, operations, resourceName, resources, target.id]);

  // Every source the list is built from must have answered once, or rows would pop in one by one
  // after "Nothing needs attention" was already shown.
  const loaded = attentionSourcesLoaded({
    ready, inventoryReady, disconnected, accessLoaded: Boolean(access) || !accessLoading, driftStatus: drift?.status, billingLoaded,
  });

  return (
    <section className="grid content-start gap-3" aria-label="Needs attention">
      <SectionHeader
        title="Needs attention"
        count={loaded && items.length > 0 ? items.length : undefined}
        icon={<TriangleAlert size={15} className="text-muted-foreground" aria-hidden="true" />}
      />
      {!loaded ? (
        <Panel className="grid gap-2 p-4" aria-busy="true">
          {[0, 1].map(index => <span key={index} className="h-9 animate-pulse rounded-lg bg-muted/70" />)}
        </Panel>
      ) : items.length === 0 ? (
        <EmptyState
          className="py-6"
          icon={<CircleCheck size={18} aria-hidden="true" />}
          title="Nothing needs attention"
          description="Failed deployments, changes made outside Soldeck, and anything waiting for you will show up here."
        />
      ) : (
        <Panel className="overflow-hidden">
          <ul className="divide-y divide-border">
            {items.map(item => <AttentionRow key={item.id} item={item} onOpen={() => openTarget(item.target)} />)}
          </ul>
        </Panel>
      )}
    </section>
  );
}

function AttentionRow({ item, onOpen }: { item: AttentionItem; onOpen: () => void }) {
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-4 py-3 sm:px-5" data-attention-id={item.id}>
      <span
        className={cn('size-2 shrink-0 rounded-full', item.tone === 'danger' ? 'bg-destructive' : 'bg-warning')}
        aria-hidden="true"
      />
      <span className="min-w-0 flex-1">
        <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="text-[13px] font-medium text-foreground">{item.title}</span>
          {item.scopeLabel && <ScopeTag>{item.scopeLabel}</ScopeTag>}
        </span>
        {item.detail && <span className="mt-0.5 block break-words text-xs text-muted-foreground">{item.detail}</span>}
      </span>
      {'href' in item.target ? (
        <Link
          href={item.target.href}
          className={buttonVariants({ variant: 'outline', size: 'xs' })}
          aria-label={`${item.action}: ${item.title}`}
        >
          {item.action}
          <ArrowRight className="size-3" aria-hidden="true" />
        </Link>
      ) : (
        <Button type="button" variant="outline" size="xs" onClick={onOpen} aria-label={`${item.action}: ${item.title}`}>
          {item.action}
          <ArrowRight className="size-3" aria-hidden="true" />
        </Button>
      )}
    </li>
  );
}

/**
 * Whether every input of "Needs attention" has loaded once. Exported for tests.
 * `inventoryReady` undefined (hand-built test values) counts as loaded; the provider always sets it.
 */
export function attentionSourcesLoaded({ ready, inventoryReady, disconnected, accessLoaded, driftStatus, billingLoaded }: {
  ready: boolean;
  inventoryReady?: boolean;
  disconnected: boolean;
  /** The account's access check has answered (or failed). */
  accessLoaded: boolean;
  driftStatus?: string;
  billingLoaded: boolean;
}): boolean {
  if (!ready || inventoryReady === false) return false;
  if (disconnected) return true;
  return accessLoaded && driftStatus !== 'loading' && billingLoaded;
}

function CostSummaryPanel() {
  const { target, environment, audits, auditing, auditsReady, auditsError } = useWorkspace();
  const summary = summarizeCostScans(audits, Boolean(auditing));
  const latest = summary.latest;
  // Until the scan list has loaded once we cannot say whether a scan exists.
  const loading = auditsReady === false && !latest;
  return (
    <section className="grid content-start gap-3" aria-label="Estimated monthly cost">
      <SectionHeader
        title="Estimated monthly cost"
        tag={<ScopeTag>Project</ScopeTag>}
        description="For the whole GCP project, not only this environment."
        icon={<DollarSign size={15} className="text-muted-foreground" aria-hidden="true" />}
        actions={(
          <Link
            href={projectHref(target.id, { tab: 'billing', env: environment.id })}
            className={buttonVariants({ variant: 'ghost', size: 'xs' })}
          >
            Open Cost &amp; Billing
          </Link>
        )}
      />
      <Panel className="px-4 py-3.5 sm:px-5" aria-busy={loading || undefined}>
        {loading ? (
          <span className="grid gap-2" data-cost-loading="">
            <span className="sr-only" role="status">Loading the cost estimate</span>
            <span className="h-6 w-28 animate-pulse rounded-md bg-muted" />
            <span className="h-3 w-48 animate-pulse rounded bg-muted" />
          </span>
        ) : latest ? (
          <>
            <p className="text-[1.375rem] font-semibold leading-none tracking-tight tabular-nums text-foreground">
              ~{formatUsd(summary.total)}<span className="ml-1 text-xs font-normal text-muted-foreground">/ month for the project</span>
            </p>
            <p className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
              <span>{latest.billableCount} billable</span>
              <span aria-hidden="true">·</span>
              <span className={cn(latest.orphanCount > 0 && 'text-warning')}>{latest.orphanCount} untracked or changed</span>
              <span aria-hidden="true">·</span>
              <RelativeTime value={latest.completedAt ?? latest.createdAt} prefix="Scanned" />
            </p>
          </>
        ) : (
          <p className="flex items-center gap-2 text-[13px] text-muted-foreground">
            <ScanSearch className="size-4 shrink-0" aria-hidden="true" />
            {summary.scanning
              ? 'A cost scan is running.'
              : auditsError
                ? 'Could not load cost scans. Open Cost & Billing to try again.'
                : 'No cost scan yet. Run one from Cost & Billing.'}
          </p>
        )}
        {/* A cost scan is an event run: it keeps the activity progress word, not a resource status. */}
        {latest && summary.scanning && <StatusPill tone="progress" className="mt-2">Scanning</StatusPill>}
        {summary.lastFailed && (
          <p className="mt-2 text-xs text-destructive">The latest cost scan failed. Open Cost &amp; Billing to try again.</p>
        )}
      </Panel>
    </section>
  );
}

export function OverviewTab({ disconnected = false }: { disconnected?: boolean }) {
  const { target, environment, external } = useWorkspace();
  return (
    <div className="grid min-w-0 gap-6">
      <WorkspaceKpis />
      <ForeignInstallNotice count={foreignInstallCount(external)} />
      <OnboardingCard
        disconnected={disconnected}
        accessHref={projectHref(target.id, { tab: 'access', env: environment.id })}
      />
      <NeedsAttention disconnected={disconnected} />
      <div className="grid min-w-0 gap-6 lg:grid-cols-2">
        <CostSummaryPanel />
        <RecentActivity />
      </div>
    </div>
  );
}
