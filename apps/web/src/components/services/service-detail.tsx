'use client';

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import Link from 'next/link';
import {
  ArrowUpRight, Check, Copy, GitCommitHorizontal, Import, LoaderCircle,
  Pencil, Rocket, ScrollText, ShieldAlert, ShieldCheck, ShieldQuestion, Tag, Trash2, Unlink,
} from 'lucide-react';
import { cn } from 'cn';
import { effectiveTrafficMatches, serviceInvokers, serviceUrlEnvVarName, summarizeEffectiveTraffic } from '@soldeck/core';
import type {
  Deployment, GitDeploymentSourceSummary, OwnershipChange, ServiceAdoptionSummary, ServiceTrafficTarget,
  ExternalResourceObservation,
  ExternalResourceRevisionOrExecution,
  ObservedCondition,
  ObservedServiceAccessState,
  ObservedServiceOverview,
  ObservedServiceTrafficAllocation,
} from '@soldeck/core';
import { deploymentWasStaged, rolloutReasonLabel } from './deployment-outcome';
import { CandidateHealthCheck } from './candidate-health-check';
import { OwnershipChangeSheet, type AdoptionEnvironmentOption } from './ownership-change-sheet';
import { ServiceGitDeployment } from './service-git-deployment';
import { ServiceDomainsPanel } from './service-domains';
import {
  DetailEmptyState, DetailErrorState, DetailLoadingState,
} from '@/components/resource-detail/detail-states';
import { SERVICE_DEPLOYMENTS_TAB, resolveDetailTab } from '@/components/resource-detail/detail-tabs';
import {
  ResourceDetailLayout, type ResourceDetailMenuItem, type ResourceDetailPrimaryAction, type ResourceDetailTab,
} from '@/components/resource-detail/resource-detail-layout';
import {
  ResourceConfigurationSettings, ResourceDeleteAction, structuralActionReason, useStructuralMenuItems, useWorkspaceGate,
} from '@/components/resource-detail/resource-settings';
import { useProjectAccess } from '@/components/project-access';
import { useDetailResource, type DetailResourceSeed } from '@/components/resource-detail/resource-workspace';
import { ExternalDeleteAction, ExternalDeleteDialog, useExternalDeleteReason } from '@/components/workspace/external-delete-dialog';
import { RemoveResourceDialog } from '@/components/workspace/remove-resource-dialog';
import { ResourceFormSheet } from '@/components/workspace/resource-form-sheet';
import { Toaster } from '@/components/workspace/toaster';
import { useWorkspace } from '@/components/workspace/workspace-context';
import { RelativeTime } from '@/components/relative-time';
import { Sensitive, SensitiveGitHubRepo, SensitiveServiceAccount } from '@/components/sensitive';
import { StartedByText } from '@/components/started-by';
import { ORIGIN_LABELS } from '@/lib/ui-labels';
import { Button, buttonVariants } from '@/components/ui/button';
import { GatedButton } from '@/components/ui/gated-button';
import { Input } from '@/components/ui/input';
import { errorMessage, fetchJson, isAbortError, isOverrideCancelled, sendWithOverrides } from '@/lib/api';
import { plainMessage } from '@/lib/plain-messages';
import { deployHref, workspaceHref } from '@/lib/workspace-urls';
import { deleteActionLabel, humanizeStatus, type Tone } from '@/components/workspace/model';
import { ADOPTED_SERVICE_REASON, EXTERNAL_SERVICE_REASON } from './deploy-target';
import {
  InlineAlert, KindIcon, Panel, StatusBadge, StatusPill,
} from '@/components/workspace/primitives';
import { statusFromCloudRunConditions } from '@/components/workspace/resource-status';
import {
  RevisionConditionNotice,
  RevisionSendAllButton,
  ServiceTrafficStatusBanners,
  TrafficSplitEditor,
  type TrafficControlsPayload,
} from './service-traffic-controls';

import { ServiceLogs, ServiceMetrics } from './service-observability';
import { EXPOSURE_OPTIONS, EXPOSURE_REACH, exposureFromSpec, type ServiceExposure } from './service-exposure';

const EXPOSURE_OPTION_LABEL = Object.fromEntries(EXPOSURE_OPTIONS.map(option => [option.id, option.label])) as Record<ServiceExposure, string>;

const AUTO_REFRESH_MS = 10000;
const DEPLOYMENT_POLL_MS = 5000;
const ACTIVE_DEPLOYMENT_STATES = new Set(['queued', 'building', 'migrating', 'rolling_out']);
const REVISIONS_PAGE_SIZE = 20;

export interface ServiceDeploymentSummary {
  id: string;
  commitSha: string;
  actor: string;
  startedBy?: Deployment['startedBy'];
  status: string;
  revisionName: string | null;
  createdAt: string;
  completedAt: string | null;
  mode?: Deployment['mode'];
  rolloutOutcome?: Deployment['rolloutOutcome'];
  rolloutReason?: Deployment['rolloutReason'];
  baselineTraffic?: ServiceTrafficTarget[] | null;
  errorMessage?: string | null;
  rolloutSubmitted?: boolean;
  buildSubmitted?: boolean;
  migrationSubmitted?: boolean;
  migrationJobId?: string | null;
  image?: string | null;
  buildStrategy?: Deployment['buildStrategy'];
}

export interface ServiceDetailProps {
  origin: 'managed' | 'external';
  resourceId: string;
  serviceName: string;
  region: string;
  lastKnownStatus: string;
  consoleUrl: string;
  provisioned: boolean;
  disconnected: boolean;
  observeBaseUrl: string;
  target: {
    id: string;
    projectId: string;
    displayName: string;
  };
  environment?: {
    id: string;
    name: string;
    protectionTier: string;
    applicationName?: string;
  };
  managedSpec?: Record<string, unknown> | null;
  appliedSpec?: Record<string, unknown> | null;
  adoption?: ServiceAdoptionSummary | null;
  activeOwnershipChange?: OwnershipChange | null;
  targetDefaultRegion?: string;
  availableEnvironments?: AdoptionEnvironmentOption[];
  lastSyncedAt?: string | null;
  deployments?: ServiceDeploymentSummary[];
  githubSetup?: string;
  initialTab?: string | null;
  contextEnvironmentId?: string | null;
  /**
   * Set when the page mounted the workspace provider for this Managed Service. Settings then edit
   * and delete it in place, through the workspace resource form and removal dialog.
   */
  workspaceSeed?: DetailResourceSeed;
  /** `?action=` of the page URL. `edit` opens the configuration form on arrival. */
  initialAction?: string | null;
}

type ServiceObservation = Omit<ExternalResourceObservation, 'ownership'> & {
  ownership: 'managed' | 'external';
  serviceUrl?: string;
};

type ServiceTab = 'overview' | typeof SERVICE_DEPLOYMENTS_TAB | 'observability' | 'settings';

/**
 * The tab `?tab=` asks for. Old ids map (`revisions` → Deployments, `metrics` / `logs` → Logs &
 * Metrics). The GitHub App setup return opens Settings, where the Git source lives.
 */
export function resolveServiceTab(raw: string | null | undefined, githubSetup?: string): ServiceTab {
  const resolved = resolveDetailTab('service', raw);
  if (githubSetup && resolved.tab === 'overview' && raw?.trim() !== 'overview') return 'settings';
  return resolved.tab as ServiceTab;
}
function formatIngressLabel(ingress?: string): { label: string; description: string } {
  switch (ingress) {
    case 'INGRESS_TRAFFIC_ALL':
      return {
        label: 'All ingress (internet + internal)',
        description: 'Reachable over the public internet and internal GCP networks.',
      };
    case 'INGRESS_TRAFFIC_INTERNAL_ONLY':
      return {
        label: 'Internal only',
        description: 'Restricted to traffic originating inside your GCP VPC / project.',
      };
    case 'INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER':
      return {
        label: 'Internal + Cloud Load Balancing',
        description: 'Accepts internal traffic and requests routed through a GCP Load Balancer.',
      };
    default:
      return {
        label: ingress ? humanizeStatus(ingress) : 'Unknown',
        description: 'Ingress mode was not reported by Cloud Run.',
      };
  }
}

/** The Service's own policy has no public invoker grant; project- or organization-level access was not checked. */
const NOT_PUBLIC_ON_SERVICE = 'This Service’s own access settings do not let anyone call it without signing in. Access granted on the whole project or organization was not checked.';

function accessPresentation(state: ObservedServiceAccessState, evidence?: string): {
  label: string;
  tone: Tone;
  Icon: typeof ShieldCheck;
  /** Plain-language explanation that replaces the API detail, which moves behind "Technical details". */
  plain?: string;
} {
  if (state === 'unknown' && evidence === 'direct_service_policy') {
    return { label: 'Not public on this Service', tone: 'neutral', Icon: ShieldQuestion, plain: NOT_PUBLIC_ON_SERVICE };
  }
  switch (state) {
    case 'anonymous_allowed':
      return { label: 'Anonymous allowed', tone: 'warning', Icon: ShieldAlert };
    case 'authentication_required':
      return { label: 'Authentication required', tone: 'success', Icon: ShieldCheck };
    default:
      return { label: 'Access unknown', tone: 'neutral', Icon: ShieldQuestion };
  }
}

function mergeRevisionPages(
  fresh: readonly ExternalResourceRevisionOrExecution[],
  cached: readonly ExternalResourceRevisionOrExecution[],
) {
  const ids = new Set(fresh.map(revision => revision.id));
  return [...fresh, ...cached.filter(revision => !ids.has(revision.id))];
}

function includeServingRevisions(
  listed: readonly ExternalResourceRevisionOrExecution[],
  effectiveTraffic: readonly ObservedServiceTrafficAllocation[],
  latestReadyRevision?: string,
): ExternalResourceRevisionOrExecution[] {
  const revisions = new Map<string, ExternalResourceRevisionOrExecution>();
  for (const revision of listed) revisions.set(revision.id, { ...revision, trafficPercent: 0, tags: [] });
  const summary = summarizeEffectiveTraffic(effectiveTraffic, latestReadyRevision);
  if (!summary) return [...listed];
  const revisionIds = new Set([...summary.weights.keys(), ...summary.tags.values()]);
  for (const id of revisionIds) {
    const revision = revisions.get(id) ?? { id, label: id, status: 'unknown', createdAt: '' };
    const tags = Array.from(summary.tags).filter(([, binding]) => binding === id).map(([tag]) => tag);
    revisions.set(id, { ...revision, trafficPercent: summary.weights.get(id) ?? 0, tags });
  }
  return [...revisions.values()];
}

/**
 * Which revisions serve, and whether the newest revision (the latest settings) is among them. A
 * settings change gives a service a new revision, and it serves only once traffic reaches it.
 */
export function servingSettingsNote(overview: (Pick<ObservedServiceOverview,
  'effectiveTraffic' | 'latestReadyRevision' | 'latestCreatedRevision'> & Partial<Pick<ObservedServiceOverview, 'conditions' | 'reconciling'>>) | undefined,
): { current: boolean; text: string } | null {
  const latestReady = overview?.latestReadyRevision?.split('/').at(-1);
  const newest = overview?.latestCreatedRevision?.split('/').at(-1);
  const summary = overview ? summarizeEffectiveTraffic(overview.effectiveTraffic, latestReady) : null;
  if (!summary || !newest) return null;
  const serving = [...summary.weights].filter(([, weight]) => weight > 0);
  if (!serving.length) return null;
  const list = serving.map(([revision, weight]) => `${revision} (${weight}%)`).join(', ');
  const share = summary.weights.get(newest) ?? 0;
  if (share === 100) return { current: true, text: `Revision ${newest} serves all traffic and has the latest settings.` };
  // Only the newest revision is known to have the latest settings: an older one may have the same settings
  // (a deploy of a new image keeps them) or earlier ones, so the others are not said to differ.
  if (share > 0) return { current: true, text: `Serving: ${list}. Revision ${newest} has the latest settings; the others may have earlier ones.` };
  const earlier = 'The serving revisions may have earlier settings.';
  if (overview?.reconciling) {
    return { current: false, text: `Serving: ${list}. The newest revision, ${newest}, has the latest settings; Cloud Run is still preparing it, so it gets no traffic yet. ${earlier}` };
  }
  // The service's own conditions say whether its newest revision failed (ConfigurationsReady). Cloud
  // Run does not move latestReadyRevision to a ready revision that has 0% on a pinned service (a
  // staged one), so that field alone cannot tell a failed revision from a ready one.
  const failing = failingConditions(overview?.conditions);
  if (failing.length) {
    const reason = failing.find(condition => condition.message)?.message?.replace(/\.$/, '');
    return { current: false, text: `Serving: ${list}. The newest revision, ${newest}, has the latest settings but Cloud Run reports a failure, `
      + `so it gets no traffic${reason ? `: ${reason}` : ''}. ${earlier} Correct the settings and apply again, or deploy again.` };
  }
  return { current: false, text: `Serving: ${list}. The newest revision, ${newest}, is ready with the latest settings and gets no traffic yet. `
    + `${earlier} Send it traffic in Traffic controls when you are ready, or deploy again.` };
}

function failingConditions(conditions: readonly ObservedCondition[] | undefined): ObservedCondition[] {
  if (!conditions?.length) return [];
  return conditions.filter(condition => {
    const state = condition.state.toUpperCase();
    return state === 'CONDITION_FAILED' || state === 'FAILED' || state === 'FALSE';
  });
}

function computeDriftItems(
  managedSpec: Record<string, unknown> | null | undefined,
  overview: ObservedServiceOverview | undefined,
): Array<{ field: string; configured: string; observed: string }> {
  if (!managedSpec || !overview) return [];
  const diffs: Array<{ field: string; configured: string; observed: string }> = [];

  if (typeof managedSpec.cpuPreset === 'string' && overview.cpu && managedSpec.cpuPreset !== overview.cpu) {
    diffs.push({ field: 'CPU', configured: `${managedSpec.cpuPreset} vCPU`, observed: `${overview.cpu} vCPU` });
  }
  if (typeof managedSpec.memoryPreset === 'string' && overview.memory && managedSpec.memoryPreset !== overview.memory) {
    diffs.push({ field: 'Memory', configured: managedSpec.memoryPreset, observed: overview.memory });
  }
  if (typeof managedSpec.port === 'number' && typeof overview.port === 'number' && managedSpec.port !== overview.port) {
    diffs.push({ field: 'Port', configured: String(managedSpec.port), observed: String(overview.port) });
  }
  if (
    typeof managedSpec.minInstances === 'number' &&
    typeof overview.minInstances === 'number' &&
    managedSpec.minInstances !== overview.minInstances
  ) {
    diffs.push({ field: 'Min instances', configured: String(managedSpec.minInstances), observed: String(overview.minInstances) });
  }
  if (
    typeof managedSpec.maxInstances === 'number' &&
    typeof overview.maxInstances === 'number' &&
    managedSpec.maxInstances !== overview.maxInstances
  ) {
    diffs.push({ field: 'Max instances', configured: String(managedSpec.maxInstances), observed: String(overview.maxInstances) });
  }
  if (typeof managedSpec.maxConcurrency === 'number' && typeof overview.concurrency === 'number' &&
      managedSpec.maxConcurrency !== overview.concurrency) {
    diffs.push({ field: 'Maximum concurrency', configured: String(managedSpec.maxConcurrency), observed: String(overview.concurrency) });
  }
  if (typeof managedSpec.requestTimeoutSeconds === 'number' && overview.timeout &&
      Number.parseFloat(overview.timeout) !== managedSpec.requestTimeoutSeconds) {
    diffs.push({ field: 'Request timeout', configured: `${managedSpec.requestTimeoutSeconds}s`, observed: overview.timeout });
  }
  if (typeof managedSpec.ingress === 'string' && overview.ingress) {
    const expectedIngress = managedSpec.ingress === 'public' ? 'INGRESS_TRAFFIC_ALL' : 'INGRESS_TRAFFIC_INTERNAL_ONLY';
    if (expectedIngress !== overview.ingress) {
      diffs.push({
        field: 'Ingress',
        configured: formatIngressLabel(expectedIngress).label,
        observed: formatIngressLabel(overview.ingress).label,
      });
    }
  }
  // Public = Soldeck grants allUsers the invoker role. Compared only when the grant could be read.
  const allUsersInvoker = overview.authentication?.allUsersInvoker;
  if (typeof managedSpec.ingress === 'string' && typeof allUsersInvoker === 'boolean') {
    const configuredPublic = managedSpec.allowUnauthenticated === true;
    if (configuredPublic !== allUsersInvoker) {
      diffs.push({
        field: 'Public access',
        configured: configuredPublic ? 'Anyone on the internet (allUsers)' : 'Sign-in required',
        observed: allUsersInvoker ? 'Anyone on the internet (allUsers)' : 'Sign-in required',
      });
    }
  }
  return diffs;
}

function buildObserveUrl(
  baseUrl: string,
  params: { revisionsPageToken?: string; revisionsPageSize?: number },
): string {
  const url = new URL(baseUrl, 'http://localhost');
  if (params.revisionsPageSize) url.searchParams.set('revisionsPageSize', String(params.revisionsPageSize));
  if (params.revisionsPageToken) url.searchParams.set('revisionsPageToken', params.revisionsPageToken);
  url.searchParams.set('includeLogs', 'false');
  return `${url.pathname}${url.search}`;
}

function CopyButton({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  }

  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      className="shrink-0 text-muted-foreground"
      aria-label={copied ? `${label} copied` : `Copy ${label}`}
      title={copied ? 'Copied' : `Copy ${label}`}
      onClick={() => void copy()}
    >
      {copied ? <Check className="size-3.5 text-success" aria-hidden="true" /> : <Copy className="size-3.5" aria-hidden="true" />}
    </Button>
  );
}

function TrafficAllocationList({
  title,
  allocations,
  emptyCopy,
  serving = false,
  latestReadyRevision,
}: {
  title: string;
  allocations: readonly ObservedServiceTrafficAllocation[];
  emptyCopy: string;
  serving?: boolean;
  latestReadyRevision?: string;
}) {
  const groups = new Map<string, { label: string; percent: number; latest: boolean; tags: Map<string, string | undefined> }>();
  for (const [index, entry] of allocations.entries()) {
    if (entry.percent === 0 && !entry.tag) continue;
    const revision = entry.revision ?? (entry.type === 'latest' && serving ? latestReadyRevision : undefined);
    const label = revision ?? (entry.type === 'latest' ? 'Latest ready revision' : 'Unresolved target');
    const key = serving ? revision ?? entry.type : String(index);
    const target = groups.get(key) ?? { label, percent: 0, latest: false, tags: new Map() };
    target.percent += entry.percent;
    target.latest ||= entry.type === 'latest';
    if (entry.tag) target.tags.set(entry.tag, entry.uri);
    groups.set(key, target);
  }
  const sorted = [...groups].sort(([, a], [, b]) => b.percent - a.percent);
  return (
    <div className="grid gap-2">
      <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">{title}</p>
      {sorted.length === 0 ? (
        <p className="text-[13px] text-muted-foreground">{emptyCopy}</p>
      ) : (
        <ul className="grid gap-2.5">
          {sorted.map(([key, entry], index) => {
            const percent = Math.min(100, Math.max(0, entry.percent));
            return (
              <li key={key} className="grid gap-1">
                <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <span className="min-w-0 break-all font-mono text-xs text-foreground">{entry.label}</span>
                    {entry.latest && (
                      <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">LATEST</span>
                    )}
                    {[...entry.tags].map(([tag, uri]) => (
                      <span key={tag} className="inline-flex items-center gap-1 rounded border border-border bg-muted/60 px-1.5 py-0.5 font-mono text-[10px] text-foreground/85">
                        <Tag size={10} aria-hidden="true" />
                        {uri
                          ? <a href={uri} target="_blank" rel="noreferrer" title={uri} className="text-primary hover:underline">{tag}</a>
                          : tag}
                      </span>
                    ))}
                  </div>
                  <span className="shrink-0 font-mono text-xs font-medium tabular-nums text-foreground">{percent}%</span>
                </div>
                <div
                  role="meter"
                  aria-label={`${title} to ${entry.label}`}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={percent}
                  className="h-1.5 overflow-hidden rounded-full bg-muted"
                >
                  <div
                    className={cn('h-full rounded-full transition-[width] duration-300', index === 0 && percent > 0 ? 'bg-primary' : 'bg-primary/50')}
                    style={{ width: `${percent}%` }}
                  />
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

/** Edit and Delete of a Managed Service, either in place (workspace mounted) or as workspace links. */
interface ServiceStructuralControls {
  menuItems: ResourceDetailMenuItem[];
  settings: ReactNode;
  dangerZone: ReactNode;
  /** Dialogs and toasts the in-place controls need. */
  dialogs?: ReactNode;
}

/**
 * The Service detail page. A Managed Service that Soldeck created runs inside the workspace
 * provider (the page mounts it), so its Settings edit it in place with the workspace resource form
 * and remove it with the workspace removal dialog: the same validation, submit path, typed
 * confirmation, permission and lock rules as the Resources tab.
 */
export function ServiceDetail(props: ServiceDetailProps) {
  if (props.workspaceSeed && props.origin === 'managed' && !props.adoption) {
    return <ManagedServiceDetail {...props} workspaceSeed={props.workspaceSeed} />;
  }
  if (props.origin === 'external') return <ExternalServiceDetail {...props} />;
  return <ServiceDetailBody {...props} structural={linkedStructuralControls(props)} />;
}

function ManagedServiceDetail(props: ServiceDetailProps & { workspaceSeed: DetailResourceSeed }) {
  const resource = useDetailResource(props.workspaceSeed);
  const { locked, lockReason, openForm, target } = useWorkspace();
  const gate = useWorkspaceGate();
  const { loading: accessLoading } = useProjectAccess({ cloudTargetId: target.id, project: target.displayName || target.projectId });
  const disconnected = props.disconnected;
  const structuralItems = useStructuralMenuItems(resource ?? EMPTY_RESOURCE, disconnected);

  // `?action=edit` opens the configuration form once, on arrival, when editing is allowed.
  const actionHandled = useRef(false);
  useEffect(() => {
    // Wait for the access check: the form opens only when the Google account may change the service.
    if (actionHandled.current || !resource || (props.initialAction === 'edit' && accessLoading)) return;
    actionHandled.current = true;
    if (props.initialAction !== 'edit') return;
    if (structuralActionReason(resource, disconnected, locked, lockReason, gate, 'edit') === null) openForm('service', resource);
    try {
      const url = new URL(window.location.href);
      url.searchParams.delete('action');
      window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
    } catch {
      // Ignore synthetic test URLs that cannot be updated via replaceState.
    }
  }, [accessLoading, disconnected, gate, lockReason, locked, openForm, props.initialAction, resource]);

  if (!resource) return <ServiceDetailBody {...props} structural={linkedStructuralControls(props)} />;
  return (
    <ServiceDetailBody
      {...props}
      structural={{
        menuItems: structuralItems,
        settings: (
          <ResourceConfigurationSettings
            resource={resource}
            disconnected={disconnected}
            description="Image, CPU and memory, scaling, port, ingress, environment variables, and the Secrets and Databases it is bound to. Variables set outside Soldeck are kept. Changes are previewed before they are applied."
          />
        ),
        dangerZone: <ResourceDeleteAction resource={resource} disconnected={disconnected} />,
        dialogs: (
          <>
            <ResourceFormSheet />
            <RemoveResourceDialog />
            <Toaster />
          </>
        ),
      }}
    />
  );
}

/** A Service Soldeck did not create: "Delete service…" in the header menu opens the same deletion dialog as its Danger zone. */
function ExternalServiceDetail(props: ServiceDetailProps) {
  const { target, resourceId, serviceName, disconnected, environment, contextEnvironmentId } = props;
  const [deleteOpen, setDeleteOpen] = useState(false);
  const reason = useExternalDeleteReason('service', { cloudTargetId: target.id, project: target.displayName || target.projectId }, disconnected);
  const deleteTarget = { id: resourceId, kind: 'service' as const, name: serviceName, projectId: target.projectId };
  return (
    <ServiceDetailBody
      {...props}
      structural={{
        ...linkedStructuralControls(props),
        menuItems: [{
          key: 'delete', label: deleteActionLabel('service'), icon: Trash2, destructive: true,
          disabled: reason !== null, reason, onSelect: () => setDeleteOpen(true),
        }],
        dialogs: (
          <ExternalDeleteDialog
            target={deleteOpen ? deleteTarget : null}
            onClose={() => setDeleteOpen(false)}
            doneHref={workspaceHref(target.id, environment?.id ?? contextEnvironmentId ?? null, { tab: 'resources', kind: 'service' })}
          />
        ),
      }}
    />
  );
}

/** Placeholder for the hook while the resource is gone; `useStructuralMenuItems` returns no items for it. */
const EMPTY_RESOURCE = { origin: 'external', adopted: false, kind: 'service' } as unknown as Parameters<typeof useStructuralMenuItems>[0];

/**
 * Without the workspace provider (an adopted or external Service, or a load that failed): Edit
 * and Delete open the workspace Resources tab, where the same form and removal dialog run.
 */
function linkedStructuralControls({
  origin, adoption, environment, target, resourceId, serviceName, disconnected, contextEnvironmentId,
}: ServiceDetailProps): ServiceStructuralControls {
  // A Service Soldeck did not create: it can be deleted in Google Cloud from here (an adopted one is released first).
  if (origin === 'external') {
    return {
      menuItems: [], settings: null,
      dangerZone: (
        <ExternalDeleteAction
          target={{ id: resourceId, kind: 'service', name: serviceName, projectId: target.projectId }}
          access={{ cloudTargetId: target.id, project: target.displayName || target.projectId }}
          disconnected={disconnected}
          doneHref={workspaceHref(target.id, environment?.id ?? contextEnvironmentId ?? null, { tab: 'resources', kind: 'service' })}
        />
      ),
    };
  }
  if (origin !== 'managed' || adoption || !environment) return { menuItems: [], settings: null, dangerZone: null };
  const editHref = workspaceHref(target.id, environment.id, {
    tab: 'resources', kind: 'service', query: { resource: resourceId, action: 'edit' },
  });
  const deleteHref = workspaceHref(target.id, environment.id, {
    tab: 'resources', kind: 'service', query: { resource: resourceId, action: 'delete' },
  });
  return {
    menuItems: [
      { key: 'edit', label: 'Edit configuration', icon: Pencil, href: editHref },
      { key: 'delete', label: deleteActionLabel('service'), icon: Trash2, href: deleteHref, destructive: true },
    ],
    settings: (
      <Panel className="flex flex-wrap items-center justify-between gap-4 p-5">
        <div className="grid gap-1">
          <h2 className="text-sm font-semibold text-foreground">Configuration</h2>
          <p className="text-xs text-muted-foreground">
            Edit this Managed Service&apos;s settings in the <span className="font-mono text-foreground">{environment.name}</span> workspace.
          </p>
        </div>
        <Link href={editHref} className={buttonVariants({ variant: 'outline', size: 'sm' })}>
          <Pencil className="size-3.5" aria-hidden="true" />
          Edit configuration
        </Link>
      </Panel>
    ),
    dangerZone: (
      <Panel className="flex flex-wrap items-center justify-between gap-4 border-destructive/30 p-5">
        <div className="grid gap-1">
          <h3 className="text-sm font-semibold text-foreground">Delete service</h3>
          <p className="text-xs text-muted-foreground">
            Remove this Managed Service from the <span className="font-mono text-foreground">{environment.name}</span> workspace.
          </p>
        </div>
        <Link href={deleteHref} className={buttonVariants({ variant: 'destructive', size: 'sm' })}>
          <Trash2 className="size-3.5" aria-hidden="true" />
          {deleteActionLabel('service')}
        </Link>
      </Panel>
    ),
  };
}

function ServiceDetailBody({
  structural,
  origin,
  resourceId,
  serviceName,
  region,
  lastKnownStatus,
  consoleUrl: initialConsoleUrl,
  provisioned,
  disconnected,
  observeBaseUrl,
  target,
  environment,
  managedSpec,
  appliedSpec,
  adoption,
  activeOwnershipChange = null,
  targetDefaultRegion,
  availableEnvironments = [],
  lastSyncedAt,
  deployments = [],
  githubSetup,
  initialTab,
  contextEnvironmentId,
}: ServiceDetailProps & { structural: ServiceStructuralControls }) {
  const [tab, setTab] = useState<ServiceTab>(() => resolveServiceTab(initialTab, githubSetup));
  const [ownershipSheetOpen, setOwnershipSheetOpen] = useState(false);
  const { gate } = useProjectAccess({ cloudTargetId: target.id, project: target.displayName || target.projectId });
  // Deploying, staging and changing traffic all update the Cloud Run service.
  const updateReason = gate('run.services.update');
  const isAdopted = origin === 'managed' && Boolean(adoption);
  const canAdoptExternal = origin === 'external' && !disconnected &&
    (!targetDefaultRegion || region === targetDefaultRegion) && availableEnvironments.length > 0;
  const [data, setData] = useState<ServiceObservation | null>(null);
  const [earlierRevisions, setEarlierRevisions] = useState<ExternalResourceRevisionOrExecution[]>([]);
  const [nextPageToken, setNextPageToken] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(provisioned && !disconnected);
  const [loadingMore, setLoadingMore] = useState(false);
  const [paginationError, setPaginationError] = useState('');
  const loadedExtraPagesRef = useRef(false);
  const [error, setError] = useState('');
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [logRevisionFilter, setLogRevisionFilter] = useState<string>('');
  const [trafficControls, setTrafficControls] = useState<TrafficControlsPayload | null>(null);
  const [controlsError, setControlsError] = useState('');
  const [controlsLoading, setControlsLoading] = useState(provisioned);
  const controllerRef = useRef<AbortController | null>(null);
  const paginationControllerRef = useRef<AbortController | null>(null);
  const controlsControllerRef = useRef<AbortController | null>(null);
  const requestGenerationRef = useRef(0);

  const [liveDeployments, setLiveDeployments] = useState<ServiceDeploymentSummary[] | null>(null);
  const [gitSource, setGitSource] = useState<GitDeploymentSourceSummary>();
  const [deploymentSettings, setDeploymentSettings] = useState<{
    protectionNames?: Record<string, string>;
    migrationJobs?: { id: string; name: string }[];
    webhookUrl?: string;
    webhookUrlRestricted?: boolean;
    githubAppAvailable?: boolean;
  }>();
  const [deploymentError, setDeploymentError] = useState('');
  const [deploymentLoading, setDeploymentLoading] = useState(false);
  const [deploymentRefresh, setDeploymentRefresh] = useState(0);
  const activeDeploymentRef = useRef(deployments.some(item => ACTIVE_DEPLOYMENT_STATES.has(item.status)));
  const deploymentUrl = origin === 'managed' && !isAdopted && environment && provisioned && !disconnected
    ? `/api/environments/${encodeURIComponent(environment.id)}/deployments?managedResourceId=${encodeURIComponent(resourceId)}`
    : null;
  const showDeploymentHistory = tab === 'overview' || tab === SERVICE_DEPLOYMENTS_TAB || tab === 'settings';
  const refreshDeployments = () => setDeploymentRefresh(value => value + 1);

  useEffect(() => {
    if (!deploymentUrl || !showDeploymentHistory) return;
    let controller: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout>;
    let configured = false;

    const refresh = async () => {
      if (document.visibilityState === 'hidden' || controller) return;
      const request = new AbortController();
      controller = request;
      setDeploymentLoading(true);
      try {
        const history = await fetchJson<NonNullable<typeof deploymentSettings> & { deployments: Deployment[]; sources: GitDeploymentSourceSummary[] }>(
          deploymentUrl, { signal: request.signal },
        );
        if (request.signal.aborted) return;
        activeDeploymentRef.current = history.deployments.some(item => ACTIVE_DEPLOYMENT_STATES.has(item.status));
        setLiveDeployments(history.deployments);
        setGitSource(history.sources[0]);
        configured = Boolean(history.sources[0]);
        setDeploymentSettings({ protectionNames: history.protectionNames, migrationJobs: history.migrationJobs,
          webhookUrl: history.webhookUrl, webhookUrlRestricted: history.webhookUrlRestricted,
          githubAppAvailable: history.githubAppAvailable });
        setDeploymentError('');
      } catch (failure) {
        if (!request.signal.aborted) setDeploymentError(errorMessage(failure, 'Could not load deployments.'));
      } finally {
        if (!request.signal.aborted) {
          controller = undefined;
          setDeploymentLoading(false);
          if (autoRefresh && (activeDeploymentRef.current || configured)) {
            timer = setTimeout(() => void refresh(), activeDeploymentRef.current ? DEPLOYMENT_POLL_MS : AUTO_REFRESH_MS);
          }
        }
      }
    };
    const visibilityChanged = () => {
      clearTimeout(timer);
      if (document.visibilityState === 'hidden') {
        controller?.abort();
        controller = undefined;
        setDeploymentLoading(false);
      } else {
        void refresh();
      }
    };

    void refresh();
    document.addEventListener('visibilitychange', visibilityChanged);
    return () => {
      controller?.abort();
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', visibilityChanged);
    };
  }, [autoRefresh, deploymentRefresh, deploymentUrl, showDeploymentHistory]);

  const deploymentHistory = liveDeployments ?? deployments;
  const runningDeployment = deploymentHistory.find(item => ACTIVE_DEPLOYMENT_STATES.has(item.status));
  const deploymentsByRevision = useMemo(() => {
    const map = new Map<string, ServiceDeploymentSummary>();
    for (const deployment of deploymentHistory) {
      if (deployment.revisionName && !map.has(deployment.revisionName)) {
        map.set(deployment.revisionName, deployment);
      }
    }
    return map;
  }, [deploymentHistory]);

  const load = useCallback(async () => {
    if (!provisioned || disconnected) return;
    const generation = ++requestGenerationRef.current;
    controllerRef.current?.abort();
    paginationControllerRef.current?.abort();
    paginationControllerRef.current = null;
    setLoadingMore(false);
    const request = new AbortController();
    controllerRef.current = request;
    setLoading(true);
    try {
      const url = buildObserveUrl(observeBaseUrl, {
        revisionsPageSize: REVISIONS_PAGE_SIZE,
      });
      const next = await fetchJson<ServiceObservation>(url, { signal: request.signal });
      if (request.signal.aborted || generation !== requestGenerationRef.current) return;
      setData(next);
      if (loadedExtraPagesRef.current) {
        setEarlierRevisions(current => mergeRevisionPages(next.revisionsOrExecutions, current));
      } else {
        setNextPageToken(next.revisionsNextPageToken);
      }
      setError('');
    } catch (failure) {
      if (request.signal.aborted || isAbortError(failure) || generation !== requestGenerationRef.current) return;
      setError(errorMessage(failure, 'Could not read this Service from GCP. Try again.'));
    } finally {
      if (controllerRef.current === request) setLoading(false);
    }
  }, [disconnected, observeBaseUrl, provisioned]);

  const loadTrafficControls = useCallback(async () => {
    if (!provisioned) return;
    controlsControllerRef.current?.abort();
    const request = new AbortController();
    controlsControllerRef.current = request;
    setControlsLoading(true);
    try {
      const payload = await fetchJson<TrafficControlsPayload>(
        `/api/services/${origin}/${encodeURIComponent(resourceId)}/traffic-controls`,
        { signal: request.signal },
      );
      if (request.signal.aborted) return;
      if (!payload?.control || !Array.isArray(payload.activeOperations)) {
        throw new Error('Soldeck returned an invalid traffic control response.');
      }
      setTrafficControls(payload);
      setControlsError('');
    } catch (failure) {
      if (!request.signal.aborted) setControlsError(errorMessage(failure, 'Could not load Service traffic controls.'));
    } finally {
      if (controlsControllerRef.current === request) setControlsLoading(false);
    }
  }, [origin, provisioned, resourceId]);

  useEffect(() => {
    void load();
    void loadTrafficControls();
    return () => {
      controllerRef.current?.abort();
      paginationControllerRef.current?.abort();
      controlsControllerRef.current?.abort();
    };
  }, [load, loadTrafficControls]);

  const hasData = data !== null;
  const hasActiveTrafficOp = (trafficControls?.activeOperations.length ?? 0) > 0;
  useEffect(() => {
    if (!autoRefresh || !provisioned || disconnected || !hasData || loading || loadingMore) return;
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') {
        void load();
        void loadTrafficControls();
      }
    }, hasActiveTrafficOp ? 3000 : AUTO_REFRESH_MS);
    return () => clearInterval(timer);
  }, [autoRefresh, disconnected, hasActiveTrafficOp, hasData, load, loadTrafficControls, loading, loadingMore, provisioned]);

  async function loadMoreRevisions() {
    if (!nextPageToken || loadingMore) return;
    const generation = requestGenerationRef.current;
    paginationControllerRef.current?.abort();
    const pageRequest = new AbortController();
    paginationControllerRef.current = pageRequest;
    setLoadingMore(true);
    setPaginationError('');
    try {
      const url = buildObserveUrl(observeBaseUrl, {
        revisionsPageSize: REVISIONS_PAGE_SIZE,
        revisionsPageToken: nextPageToken,
      });
      const page = await fetchJson<ServiceObservation>(url, { signal: pageRequest.signal });
      if (pageRequest.signal.aborted || generation !== requestGenerationRef.current) return;
      loadedExtraPagesRef.current = true;
      setEarlierRevisions(current => {
        const loaded = mergeRevisionPages(data?.revisionsOrExecutions ?? [], current);
        return mergeRevisionPages(loaded, page.revisionsOrExecutions);
      });
      setNextPageToken(page.revisionsNextPageToken);
    } catch (failure) {
      if (pageRequest.signal.aborted || isAbortError(failure) || generation !== requestGenerationRef.current) return;
      setPaginationError(errorMessage(failure, 'Could not load additional revisions from GCP.'));
    } finally {
      if (paginationControllerRef.current === pageRequest) {
        paginationControllerRef.current = null;
        setLoadingMore(false);
      }
    }
  }

  /** The header Refresh: live Cloud Run state, traffic controls and deployment history. Panels follow the layout's refresh key. */
  function refreshAll() {
    void load();
    void loadTrafficControls();
    refreshDeployments();
  }

  function viewRevisionLogs(revisionId: string) {
    setLogRevisionFilter(revisionId);
    setTab('observability');
  }

  const overview = data?.serviceOverview;
  const serviceUrl = data?.serviceUrl || overview?.uri;
  const consoleUrl = data?.consoleUrl || initialConsoleUrl;
  const serviceStatus = statusFromCloudRunConditions({
    conditions: overview?.conditions,
    reconciling: overview?.reconciling,
    fallbackStatus: data?.liveStatus ?? lastKnownStatus,
    provisioned,
  });
  const ingress = formatIngressLabel(overview?.ingress);
  // Soldeck's own setting; an adopted Service keeps its access configuration in GCP.
  const configuredExposure = origin === 'managed' && !isAdopted ? exposureFromSpec(managedSpec) : null;
  // Services of the same environment allowed to call this one (Soldeck setting).
  // A caller may call the service once its grant is applied; one only in the saved settings is pending.
  const chosenCallers = configuredExposure ? serviceInvokers(managedSpec) : [];
  const appliedCallers = configuredExposure ? serviceInvokers(appliedSpec) : [];
  const callers = appliedCallers.filter(name => chosenCallers.includes(name));
  const pendingCallers = chosenCallers.filter(name => !appliedCallers.includes(name));
  const leavingCallers = appliedCallers.filter(name => !chosenCallers.includes(name));
  const authInfo = overview?.authentication;
  const authStyle = accessPresentation(authInfo?.state ?? 'unknown', authInfo?.evidence);
  const AuthIcon = authStyle.Icon;

  const desiredTraffic = overview?.desiredTraffic ?? [];
  const effectiveTraffic = overview?.effectiveTraffic ?? [];
  const latestReadyRevision = overview?.latestReadyRevision?.split('/').at(-1);
  const trafficDiverged = Boolean(overview && !effectiveTrafficMatches(desiredTraffic, effectiveTraffic, latestReadyRevision));
  const servingNote = servingSettingsNote(overview);
  const revisions = useMemo(() => {
    const firstPage = data?.revisionsOrExecutions ?? [];
    const listed = mergeRevisionPages(firstPage, earlierRevisions);
    return overview ? includeServingRevisions(listed, overview.effectiveTraffic, latestReadyRevision) : listed;
  }, [data, earlierRevisions, latestReadyRevision, overview]);
  const controlsCurrent = Boolean(trafficControls) && !controlsLoading && !controlsError;
  const trafficDisabledReason = updateReason
    ? updateReason
    : controlsError ? 'Refresh the Service to update traffic controls.'
    : !controlsCurrent ? 'Checking traffic controls.'
    : loading ? 'Refreshing live Cloud Run traffic.'
    : error ? 'Refresh the Service to verify live traffic.'
    : !overview?.etag ? 'Cloud Run did not return a traffic version. Refresh before changing traffic.'
    : overview.reconciling ? 'Cloud Run is still updating the Service.'
    : effectiveTraffic.some(entry => (entry.percent > 0 || entry.tag) && !entry.revision && !(entry.type === 'latest' && latestReadyRevision))
      ? 'Cloud Run has an unresolved live traffic target.'
    : runningDeployment ? 'A deployment is in progress.'
    : hasActiveTrafficOp ? 'A traffic operation is already active for this Service.'
    : null;
  const serviceFailures = failingConditions(overview?.conditions);
  const driftItems = useMemo(
    () => (origin === 'managed' ? computeDriftItems(appliedSpec ?? managedSpec, overview) : []),
    [appliedSpec, managedSpec, origin, overview],
  );

  const telemetryEndpoint = `/api/services/${origin}/${encodeURIComponent(resourceId)}/observability`;
  const revisionOptions = useMemo(() => {
    const ids = new Set<string>(revisions.map(rev => rev.id));
    if (logRevisionFilter) ids.add(logRevisionFilter);
    return [...ids];
  }, [logRevisionFilter, revisions]);

  const runtimeFacts: Array<[string, string]> = overview ? [
    ['Full resource name', overview.nativeResourceName ?? `projects/${target.projectId}/locations/${region}/services/${serviceName}`],
    ['Service account', overview.serviceAccount ?? 'Default Compute Engine SA'],
    ['Latest ready revision', overview.latestReadyRevision ?? 'None'],
    ['Latest created revision', overview.latestCreatedRevision ?? 'None'],
    ['Container image', overview.image ?? 'Not reported'],
    ['CPU / Memory', `${overview.cpu ?? '—'} vCPU · ${overview.memory ?? '—'}`],
    ['Container port', typeof overview.port === 'number' ? String(overview.port) : '—'],
    ['Concurrency', typeof overview.concurrency === 'number' ? `${overview.concurrency} req/instance` : '—'],
    ['Request timeout', overview.timeout ?? '—'],
    ['Scaling', `${overview.minInstances ?? 0} – ${overview.maxInstances ?? 'auto'} instances`],
  ] : [];

  const showExternalOwnership = canAdoptExternal || (origin === 'external' && Boolean(activeOwnershipChange));
  const showAdoptedOwnership = isAdopted && !disconnected;
  const showInFlightOwnershipNotice = Boolean(activeOwnershipChange) && (origin === 'external' || (isAdopted && !disconnected));

  const externalOwnershipLabel = activeOwnershipChange?.status === 'recovery_required'
    ? 'Recover ownership change'
    : activeOwnershipChange
      ? 'Review ownership change'
      : 'Adopt into Soldeck';

  const adoptedOwnershipLabel = activeOwnershipChange?.status === 'recovery_required'
    ? 'Recover ownership change'
    : activeOwnershipChange
      ? 'Review ownership change'
      : 'Release ownership';

  // Header "Deploy": opens the Deploy flow with this Service preselected as the target. Same gates
  // as the Deploy page: disconnected, provisioned, the account's run.services.update permission.
  // A Protected environment is not a block: the deploy asks "Are you sure?".
  const deployReason = origin !== 'managed' || !environment
    ? EXTERNAL_SERVICE_REASON
    : isAdopted
      ? ADOPTED_SERVICE_REASON
      : disconnected
        ? 'Reconnect this GCP project from Projects to deploy a Service.'
        : !provisioned
          ? 'Available once this Service is provisioned in GCP.'
          : updateReason
            ?? (!deploymentUrl ? 'Deploy is not available for this Service.' : null);

  const deployAction: ResourceDetailPrimaryAction = {
    key: 'deploy',
    label: 'Deploy',
    icon: Rocket,
    disabled: Boolean(deployReason) || !environment,
    reason: deployReason,
    href: !deployReason && environment
      ? deployHref(target.id, environment.id, { source: 'image', query: { service: resourceId } })
      : undefined,
  };

  const menuItems: ResourceDetailMenuItem[] = [];
  if (showExternalOwnership) {
    menuItems.push({
      key: 'ownership-external',
      label: externalOwnershipLabel,
      icon: Import,
      onSelect: () => setOwnershipSheetOpen(true),
    });
  }
  if (showAdoptedOwnership) {
    menuItems.push({
      key: 'ownership-adopted',
      label: adoptedOwnershipLabel,
      icon: Unlink,
      onSelect: () => setOwnershipSheetOpen(true),
    });
  }
  menuItems.push(...structural.menuItems);

  // Refreshing is the header's job; a failed history read gets the shared error state and a retry.
  const deploymentErrorState = deploymentUrl && showDeploymentHistory && deploymentError ? (
    <DetailErrorState
      title="Deployments could not be loaded"
      cause={deploymentError}
      onRetry={refreshDeployments}
      retrying={deploymentLoading}
    />
  ) : null;

  const unavailable = disconnected ? (
    <InlineAlert tone="warning" title="Project disconnected">
      Reconnect <span className="font-mono"><Sensitive value={target.projectId} what="project ID" kind="project-id" /></span> before observing live Cloud Run state.
    </InlineAlert>
  ) : !provisioned ? (
    <DetailEmptyState
      icon={<KindIcon kind="service" size={18} />}
      title="Not provisioned in GCP yet"
      cause="Open the workspace to follow the change and approve it if needed."
      action={environment ? (
        <Link
          href={workspaceHref(target.id, environment.id, { tab: 'resources', kind: 'service' })}
          className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-card px-3 text-xs font-medium text-foreground hover:bg-muted"
        >
          Return to workspace
        </Link>
      ) : undefined}
    />
  ) : !data && error ? (
    <DetailErrorState
      title="Could not read live Service state from GCP"
      cause={error}
      onRetry={() => { void load(); void loadTrafficControls(); }}
      retrying={loading}
    />
  ) : !data ? (
    <DetailLoadingState>Reading live Cloud Run status, revisions, traffic, and logs from GCP…</DetailLoadingState>
  ) : undefined;

  const notices = (
    <div className="grid gap-3">
      {showInFlightOwnershipNotice && activeOwnershipChange && (
        <InlineAlert
          tone={activeOwnershipChange.status === 'recovery_required' ? 'danger' : 'warning'}
          title={activeOwnershipChange.status === 'recovery_required' ? 'Ownership change needs checking' : 'Ownership change in progress'}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs">
              {activeOwnershipChange.status === 'recovery_required'
                ? 'Soldeck could not confirm whether an ownership change for this Cloud Run service finished. Review it to check what happened.'
                : 'An ownership change is active for this Cloud Run service.'}
            </p>
            <Button type="button" variant="outline" size="sm" onClick={() => setOwnershipSheetOpen(true)}>
              {isAdopted ? <Unlink className="size-3.5" aria-hidden="true" /> : <Import className="size-3.5" aria-hidden="true" />}
              {isAdopted ? adoptedOwnershipLabel : externalOwnershipLabel}
            </Button>
          </div>
        </InlineAlert>
      )}

      {isAdopted && adoption && (
        <InlineAlert tone="info" title="Adopted · configuration remains external">
          <p className="text-xs">
            Soldeck tracks ownership, live observation, and traffic operations for this Cloud Run service without modifying its external configuration.
            Structural editing, Git deployment, and destroy are disabled; use <strong>Release ownership</strong> to return it to external-only visibility without deleting the service in GCP.
          </p>
        </InlineAlert>
      )}

      {provisioned && (
        <>
          {controlsError && (
            <InlineAlert title={trafficControls ? 'Traffic controls are stale' : 'Traffic controls unavailable'}>
              {controlsError}
              <Button type="button" size="sm" variant="outline" className="ml-2" disabled={controlsLoading}
                onClick={() => void loadTrafficControls()}>Retry traffic controls</Button>
            </InlineAlert>
          )}
          <ServiceTrafficStatusBanners
            origin={origin}
            resourceId={resourceId}
            environmentName={environment?.name}
            protectedEnvironment={environment?.protectionTier === 'protected'}
            protectedEnvironmentName={trafficControls?.protectedEnvironmentName ?? null}
            disconnected={disconnected}
            control={trafficControls?.control ?? null}
            activeOperations={trafficControls?.activeOperations ?? []}
            recentOperations={trafficControls?.recentOperations ?? []}
            permissionReason={updateReason}
            controlsCurrent={controlsCurrent}
            onMutated={() => { void loadTrafficControls(); void load(); }}
          />
        </>
      )}

      {data && error && (
        <InlineAlert tone="warning" title="Could not refresh live state">
          {error} Showing what GCP returned <RelativeTime value={data.observedAt} />.
        </InlineAlert>
      )}

      {data && origin === 'external' && (
        <InlineAlert tone="info" title={`${ORIGIN_LABELS.external}: Cloud Run Service`}>
          Found in <span className="font-mono"><Sensitive value={target.projectId} what="project ID" kind="project-id" /></span> and not managed by Soldeck. Soldeck can't change its configuration; it shows the live GCP state and links to the GCP Console.
        </InlineAlert>
      )}

      {data && serviceFailures.length > 0 && (
        <InlineAlert tone="danger" title="Cloud Run reported a failing condition">
          <ul className="mt-1 grid gap-1">
            {serviceFailures.map((condition, index) => (
              <li key={`${condition.type}-${index}`}>
                <span className="font-mono font-medium">{condition.type}</span>
                {condition.reason ? ` (${condition.reason})` : ''}: {condition.message ?? condition.state}
              </li>
            ))}
          </ul>
        </InlineAlert>
      )}

      {data && driftItems.length > 0 && (
        <InlineAlert tone="warning" title="Configuration differs from live GCP state">
          <p>Changes may have been made in GCP Console since Soldeck last applied this Service.</p>
          <ul className="mt-1.5 grid gap-1 font-mono text-xs">
            {driftItems.map(item => (
              <li key={item.field}>
                {item.field}: Soldeck expects <strong>{item.configured}</strong>, GCP is running <strong>{item.observed}</strong>
              </li>
            ))}
          </ul>
        </InlineAlert>
      )}
    </div>
  );

  const overviewContent = (
    <>
      {deploymentErrorState}

      {serviceUrl && (
        <Panel className="p-4">
          <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Service URL</p>
          <div className="mt-2 flex items-center gap-2 rounded-xl border border-border bg-muted/40 py-1.5 pl-3 pr-1.5">
            <a
              href={serviceUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex min-w-0 flex-1 items-center gap-1 break-all font-mono text-xs text-primary hover:underline"
            >
              {serviceUrl}
              <ArrowUpRight size={12} className="shrink-0" aria-hidden="true" />
            </a>
            <CopyButton value={serviceUrl} label="Service URL" />
          </div>
        </Panel>
      )}

      <div className="grid gap-5 lg:grid-cols-2">
        <Panel className="grid content-start gap-4 p-5">
          <h2 className="text-sm font-semibold tracking-tight text-foreground">Access &amp; networking</h2>
          <div className="grid gap-3.5">
            {configuredExposure && (
              <div className="rounded-xl border border-border bg-muted/30 p-3.5" data-testid="configured-exposure">
                <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Who can reach it (Soldeck setting)</p>
                <p className="mt-1 text-sm font-medium text-foreground">{EXPOSURE_OPTION_LABEL[configuredExposure]}</p>
                <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
                  {EXPOSURE_REACH[configuredExposure][0].toUpperCase() + EXPOSURE_REACH[configuredExposure].slice(1)}. Change it in Settings.
                </p>
              </div>
            )}
            {configuredExposure && (configuredExposure !== 'internal' || appliedCallers.length > 0) && (
              <div className="rounded-xl border border-border bg-muted/30 p-3.5" data-testid="service-callers">
                <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Services that may call it (Soldeck setting)</p>
                {callers.length > 0 && (
                  <>
                    <p className="mt-1 break-all font-mono text-sm font-medium text-foreground">{callers.join(', ')}</p>
                    <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
                      Each one&apos;s service account has the Cloud Run invoker role on this service only. They find its address in{' '}
                      <span className="font-mono">{serviceUrlEnvVarName(serviceName)}</span> and send a Google ID token for that address.
                      Change it in Settings.
                    </p>
                  </>
                )}
                {pendingCallers.length > 0 && (
                  <p className="mt-1 text-xs leading-relaxed text-muted-foreground" data-testid="service-callers-pending">
                    Pending: <span className="break-all font-mono text-foreground">{pendingCallers.join(', ')}</span>{' '}
                    {pendingCallers.length === 1 ? 'is' : 'are'} chosen but may not call it yet. The permission is granted when the change is applied.
                  </p>
                )}
                {leavingCallers.length > 0 && (
                  <p className="mt-1 text-xs leading-relaxed text-muted-foreground" data-testid="service-callers-leaving">
                    Pending removal: <span className="break-all font-mono text-foreground">{leavingCallers.join(', ')}</span>{' '}
                    may still call it until the change is applied.
                  </p>
                )}
                {!chosenCallers.length && !appliedCallers.length && (
                  <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                    None. Choose services of this environment that may call it in Settings.
                  </p>
                )}
              </div>
            )}
            <div className="rounded-xl border border-border bg-muted/30 p-3.5">
              <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Network ingress</p>
              <p className="mt-1 text-sm font-medium text-foreground">{ingress.label}</p>
              <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">{ingress.description}</p>
            </div>
            <div className="rounded-xl border border-border bg-muted/30 p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Invocation authentication</p>
                <StatusPill tone={authStyle.tone}>
                  <AuthIcon size={11} aria-hidden="true" />
                  {authStyle.label}
                </StatusPill>
              </div>
              <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
                {authStyle.plain ?? authInfo?.detail ?? 'Cloud Run did not return who may call this Service.'}
              </p>
              {authStyle.plain && authInfo?.detail && (
                <details className="mt-1.5 text-xs text-muted-foreground">
                  <summary className="cursor-pointer select-none">Technical details</summary>
                  <p className="mt-1 leading-relaxed">{authInfo.detail}</p>
                </details>
              )}
            </div>
          </div>
        </Panel>

        <Panel className="grid content-start gap-4 p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold tracking-tight text-foreground">Traffic routing</h2>
            {trafficDiverged && <StatusPill tone="progress">Desired differs from effective</StatusPill>}
          </div>
          {servingNote && (
            <p data-testid="serving-settings" className={cn('text-sm', servingNote.current ? 'text-muted-foreground' : 'text-foreground')}>
              {servingNote.text}
            </p>
          )}
          <TrafficAllocationList
            title="Effective traffic (serving now)"
            allocations={effectiveTraffic}
            serving
            latestReadyRevision={latestReadyRevision}
            emptyCopy="No revision is currently receiving traffic."
          />
          {trafficDiverged && (
            <div className="border-t border-border pt-3.5">
              <TrafficAllocationList
                title="Desired traffic (target configuration)"
                allocations={desiredTraffic}
                emptyCopy="No desired traffic targets declared."
              />
            </div>
          )}
          <TrafficSplitEditor
            origin={origin}
            resourceId={resourceId}
            revisions={revisions}
            effectiveTraffic={effectiveTraffic}
            desiredTraffic={desiredTraffic}
            latestReadyRevision={latestReadyRevision}
            etag={overview?.etag}
            control={trafficControls?.control ?? null}
            disabledReason={trafficDisabledReason}
            onSubmitted={() => { void loadTrafficControls(); void load(); }}
          />
        </Panel>
      </div>

      {deploymentUrl && (
        <StageServiceRevision
          url={deploymentUrl}
          resourceId={resourceId}
          serviceName={serviceName}
          gitSource={gitSource}
          historyHref={workspaceHref(target.id, environment?.id, { tab: 'deployments' })}
          runningDeployment={runningDeployment}
          latestDeployment={deploymentHistory[0]}
          protectedName={deploymentSettings?.protectionNames?.[resourceId] ?? trafficControls?.protectedEnvironmentName ??
            (environment?.protectionTier === 'protected' ? environment.name : null)}
          permissionReason={updateReason}
          disabled={!controlsCurrent || hasActiveTrafficOp}
          onSubmitted={() => { refreshDeployments(); void load(); }}
        />
      )}

      {overview && (
        <Panel className="grid gap-4 p-5">
          <h2 className="text-sm font-semibold tracking-tight text-foreground">Runtime configuration (checked in GCP)</h2>
          <dl className="grid grid-cols-1 gap-x-6 gap-y-3 sm:grid-cols-2 lg:grid-cols-3">
            {runtimeFacts.map(([label, value]) => {
              let rendered: ReactNode = value;
              if (label === 'Service account' && overview.serviceAccount) {
                rendered = <SensitiveServiceAccount email={overview.serviceAccount} className="break-all" />;
              } else if (label === 'Full resource name' && value.includes(target.projectId)) {
                const idx = value.indexOf(target.projectId);
                rendered = (
                  <>
                    {value.slice(0, idx)}
                    <Sensitive value={target.projectId} what="project ID" kind="project-id" />
                    {value.slice(idx + target.projectId.length)}
                  </>
                );
              }
              return (
                <div key={label} className="min-w-0">
                  <dt className="text-[11px] text-muted-foreground">{label}</dt>
                  <dd className="mt-0.5 break-all font-mono text-xs text-foreground">{rendered}</dd>
                </div>
              );
            })}
          </dl>

          {(overview.envVarNames?.length || overview.secretRefs?.length) ? (
            <div className="grid gap-3 border-t border-border pt-4 sm:grid-cols-2">
              <div>
                <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                  Plain env vars (names only)
                </p>
                {overview.envVarNames?.length ? (
                  <div className="mt-1.5 flex flex-wrap gap-1.5">
                    {overview.envVarNames.map(name => (
                      <code key={name} className="rounded-md border border-border bg-muted/60 px-1.5 py-0.5 font-mono text-[11px] text-foreground">
                        {name}
                      </code>
                    ))}
                  </div>
                ) : (
                  <p className="mt-1 text-xs text-muted-foreground">None configured.</p>
                )}
              </div>
              <div>
                <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                  Secret Manager bindings
                </p>
                {overview.secretRefs?.length ? (
                  <ul className="mt-1.5 grid gap-1 font-mono text-[11px] text-foreground">
                    {overview.secretRefs.map(ref => (
                      <li key={`${ref.envName}-${ref.secret}`} className="break-all">
                        {ref.envName} <span className="text-muted-foreground">← {ref.secret}@{ref.version}</span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="mt-1 text-xs text-muted-foreground">None bound.</p>
                )}
              </div>
            </div>
          ) : null}
        </Panel>
      )}
    </>
  );

  const tabs: ResourceDetailTab[] = [
    {
      id: SERVICE_DEPLOYMENTS_TAB,
      badge: data ? `${revisions.length}${nextPageToken ? '+' : ''}` : undefined,
      content: (
        <>
          {deploymentErrorState}
          <p className="text-xs text-muted-foreground">
            Each deployment creates a Cloud Run revision. Send traffic to a revision or open its logs from here.
          </p>
          {revisions.length === 0 ? (
            <DetailEmptyState
              icon={<KindIcon kind="service" size={18} />}
              title="No deployments yet"
              cause="GCP returned no Cloud Run revisions for this Service."
            />
          ) : (
            <Panel className="overflow-hidden">
              <ul className="divide-y divide-border">
                {revisions.map(revision => {
                  const deployment = deploymentsByRevision.get(revision.id);
                  return (
                    <li key={revision.id} className="grid gap-2 px-4 py-3.5 sm:px-5">
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="break-all font-mono text-[13px] font-semibold text-foreground">{revision.id}</span>
                            <StatusBadge
                              status={statusFromCloudRunConditions({
                                conditions: revision.conditions,
                                reconciling: revision.reconciling,
                                fallbackStatus: revision.status,
                              })}
                            />
                            {typeof revision.trafficPercent === 'number' && revision.trafficPercent > 0 && (
                              <span className="rounded-full border border-primary/25 bg-primary/10 px-2 py-0.5 font-mono text-[11px] font-medium text-primary">
                                {revision.trafficPercent}% traffic
                              </span>
                            )}
                            {revision.tags?.map(tag => (
                              <span key={tag} className="inline-flex items-center gap-1 rounded border border-border bg-muted/60 px-1.5 py-0.5 font-mono text-[10px] text-foreground/85">
                                <Tag size={10} aria-hidden="true" />
                                {tag}
                              </span>
                            ))}
                          </div>
                          <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
                            {revision.createdAt && <RelativeTime value={revision.createdAt} prefix="Created" />}
                            {deployment && (
                              <>
                                <span aria-hidden="true">·</span>
                                {environment ? (
                                  <Link
                                    href={workspaceHref(target.id, environment.id, { tab: 'deployments' })}
                                    className="inline-flex items-center gap-1 font-mono text-primary underline-offset-2 hover:underline"
                                  >
                                    <GitCommitHorizontal size={12} aria-hidden="true" />
                                    {deployment.commitSha.slice(0, 7) || 'Image digest'}
                                    <ArrowUpRight size={11} aria-hidden="true" />
                                  </Link>
                                ) : (
                                  <span className="inline-flex items-center gap-1 font-mono text-foreground/85">
                                    <GitCommitHorizontal size={12} aria-hidden="true" />
                                    {deployment.commitSha.slice(0, 7) || 'Image digest'}
                                  </span>
                                )}
                                {deployment.startedBy
                                  ? <StartedByText startedBy={deployment.startedBy} />
                                  : <span>by {deployment.actor.includes('@') ? <Sensitive value={deployment.actor} what="email address" /> : deployment.actor}</span>}
                              </>
                            )}
                          </p>
                          {revision.image && (
                            <p className="mt-1 break-all font-mono text-[11px] text-muted-foreground" title={revision.image}>
                              {revision.image}
                            </p>
                          )}
                        </div>

                        <div className="flex flex-wrap items-center gap-2">
                          <RevisionSendAllButton
                            origin={origin}
                            resourceId={resourceId}
                            revision={revision}
                            deployment={deployment?.baselineTraffic?.length && deployment.status === 'succeeded' ? deployment : undefined}
                            effectiveTraffic={effectiveTraffic}
                            desiredTraffic={desiredTraffic}
                            latestReadyRevision={latestReadyRevision}
                            etag={overview?.etag}
                            disabledReason={trafficDisabledReason}
                            onSubmitted={() => { void loadTrafficControls(); void load(); }}
                          />
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() => viewRevisionLogs(revision.id)}
                          >
                            <ScrollText className="size-3.5" aria-hidden="true" />
                            Logs
                          </Button>
                        </div>
                      </div>

                      {deployment && deploymentWasStaged(deployment) && deployment.mode === 'automatic' && !revision.trafficPercent && (
                        <p className="text-xs text-muted-foreground">
                          Revision staged with 0% traffic. {deployment.rolloutReason ? rolloutReasonLabel[deployment.rolloutReason] : 'Automatic promotion did not run.'}
                        </p>
                      )}
                      {deploymentUrl && deployment && deploymentWasStaged(deployment) && (
                          <CandidateHealthCheck
                            url={deploymentUrl}
                            resourceId={resourceId}
                            deploymentId={deployment.id}
                            revision={revision.id}
                            traffic={effectiveTraffic}
                            desiredTraffic={desiredTraffic}
                            etag={overview?.etag}
                            disabledReason={trafficDisabledReason}
                            onTrafficRequested={() => { void loadTrafficControls(); void load(); }}
                          />
                        )}
                      <RevisionConditionNotice conditions={revision.conditions} trafficPercent={revision.trafficPercent} />
                    </li>
                  );
                })}
              </ul>
            </Panel>
          )}

          {paginationError && (
            <DetailErrorState
              title="Could not load more revisions"
              cause={paginationError}
              onRetry={() => void loadMoreRevisions()}
              retrying={loadingMore}
            />
          )}
          {nextPageToken && (
            <div className="flex justify-center">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={loadingMore}
                aria-busy={loadingMore || undefined}
                onClick={() => void loadMoreRevisions()}
              >
                {loadingMore && <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />}
                {loadingMore ? 'Loading more revisions…' : 'Load more revisions'}
              </Button>
            </div>
          )}
        </>
      ),
    },
  ];

  const observabilityContent = (
    <div className="grid gap-6">
      <section className="grid gap-3" aria-labelledby="service-metrics-heading">
        <h2 id="service-metrics-heading" className="text-sm font-semibold tracking-tight text-foreground">Metrics</h2>
        <ServiceMetrics endpoint={telemetryEndpoint} revisionOptions={revisionOptions} />
      </section>
      <section className="grid gap-3 border-t border-border pt-6" aria-labelledby="service-logs-heading">
        <h2 id="service-logs-heading" className="text-sm font-semibold tracking-tight text-foreground">Logs</h2>
        <ServiceLogs
          endpoint={telemetryEndpoint}
          revision={logRevisionFilter}
          revisionOptions={revisionOptions}
          onRevisionChange={setLogRevisionFilter}
        />
      </section>
    </div>
  );

  const settingsContent = (
    <div className="grid gap-5">
      <ServiceDomainsPanel
        origin={origin}
        resourceId={resourceId}
        projectId={target.projectId}
        provisioned={provisioned}
        disconnected={disconnected}
      />

      {deploymentUrl && deploymentSettings && (
        <ServiceGitDeployment
          url={deploymentUrl}
          resourceId={resourceId}
          source={gitSource}
          webhookUrl={deploymentSettings.webhookUrl}
          webhookUrlRestricted={deploymentSettings.webhookUrlRestricted}
          githubAppAvailable={deploymentSettings.githubAppAvailable}
          githubSetup={githubSetup}
          migrationJobs={deploymentSettings.migrationJobs ?? []}
          deployment={gitSource?.config?.pushDetection === 'poll'
            ? deploymentHistory.find(item => item.actor === 'github-branch-poller' &&
              item.commitSha === gitSource.lastBranchPoll?.commitSha)
            : deploymentHistory.find(item => item.id === gitSource?.lastWebhookDelivery?.deploymentId)}
          protectedName={deploymentSettings.protectionNames?.[resourceId] ?? trafficControls?.protectedEnvironmentName ??
            (environment?.protectionTier === 'protected' ? environment.name : null)}
          promotionPaused={trafficControls?.control.autoPromotePaused ?? false}
          trafficPercent={revision => overview ? effectiveTraffic.reduce((total, item) =>
            (item.revision ?? (item.type === 'latest' ? latestReadyRevision : null)) === revision ? total + item.percent : total, 0) : undefined}
          permissionReason={updateReason}
          onSaved={refreshDeployments}
          onRevisions={() => setTab(SERVICE_DEPLOYMENTS_TAB)}
        />
      )}

      {(showExternalOwnership || showAdoptedOwnership) && (
        <Panel className="flex flex-wrap items-center justify-between gap-4 p-5">
          <div className="grid gap-1">
            <h2 className="text-sm font-semibold text-foreground">Ownership</h2>
            <p className="text-xs text-muted-foreground">
              {showAdoptedOwnership
                ? 'Return this adopted Service to external-only visibility without deleting it in GCP.'
                : 'Adopt this existing Cloud Run Service into a Soldeck Environment.'}
            </p>
          </div>
          {showExternalOwnership && (
            <Button type="button" variant="outline" size="sm" onClick={() => setOwnershipSheetOpen(true)}>
              <Import className="size-3.5" aria-hidden="true" />
              {externalOwnershipLabel}
            </Button>
          )}
          {showAdoptedOwnership && (
            <Button type="button" variant="outline" size="sm" onClick={() => setOwnershipSheetOpen(true)}>
              <Unlink className="size-3.5" aria-hidden="true" />
              {adoptedOwnershipLabel}
            </Button>
          )}
        </Panel>
      )}

      {structural.settings}
    </div>
  );

  const dangerZone = structural.dangerZone ?? undefined;

  return (
    <ResourceDetailLayout
      kind="service"
      name={serviceName}
      origin={origin}
      adopted={isAdopted}
      project={{ id: target.id, projectId: target.projectId }}
      environment={environment ? { id: environment.id, name: environment.name } : null}
      contextEnvironmentId={environment ? null : contextEnvironmentId}
      status={serviceStatus}
      meta={(
        <>
          <span className="font-mono"><Sensitive value={target.projectId} what="project ID" kind="project-id" /></span>
          <span aria-hidden="true">·</span>
          <span className="font-mono">{region}</span>
          <span aria-hidden="true">·</span>
          {data ? (
            <RelativeTime value={data.observedAt} prefix="Observed" />
          ) : lastSyncedAt ? (
            <RelativeTime value={lastSyncedAt} prefix="Synced" />
          ) : (
            <span>{loading ? 'Reading live state from GCP…' : 'Not observed yet'}</span>
          )}
        </>
      )}
      consoleUrl={consoleUrl}
      primaryAction={deployAction}
      onRefresh={refreshAll}
      refreshing={loading}
      refreshDisabledReason={disconnected
        ? 'Reconnect this GCP project to read live Cloud Run state.'
        : !provisioned ? 'Available once this Service is provisioned in GCP.' : null}
      autoRefresh={provisioned && !disconnected ? {
        on: autoRefresh,
        onChange: setAutoRefresh,
        seconds: AUTO_REFRESH_MS / 1000,
      } : undefined}
      menuItems={menuItems}
      notices={notices}
      unavailable={unavailable}
      overview={overviewContent}
      tabs={tabs}
      observability={observabilityContent}
      settings={settingsContent}
      dangerZone={dangerZone}
      tab={tab}
      onTabChange={next => setTab(next as ServiceTab)}
      initialTab={initialTab}
    >
      {structural.dialogs}
      {(canAdoptExternal || isAdopted || activeOwnershipChange) && (
        <OwnershipChangeSheet
          open={ownershipSheetOpen}
          onOpenChange={setOwnershipSheetOpen}
          action={activeOwnershipChange?.action ?? (isAdopted ? 'release' : 'adopt')}
          resourceId={resourceId}
          serviceName={serviceName}
          region={region}
          environments={isAdopted && environment
            ? [{ id: environment.id, name: environment.name, protectionTier: environment.protectionTier }]
            : availableEnvironments}
          defaultEnvironmentId={activeOwnershipChange?.environmentId ?? (isAdopted ? environment?.id : availableEnvironments[0]?.id)}
          existingChange={activeOwnershipChange}
          onSettled={() => { void load(); void loadTrafficControls(); }}
        />
      )}
    </ResourceDetailLayout>
  );
}

function StageServiceRevision({
  url, resourceId, serviceName, gitSource, historyHref, runningDeployment, latestDeployment, protectedName, permissionReason, disabled, onSubmitted,
}: {
  url: string;
  resourceId: string;
  serviceName: string;
  gitSource?: GitDeploymentSourceSummary;
  historyHref: string;
  runningDeployment?: ServiceDeploymentSummary;
  latestDeployment?: ServiceDeploymentSummary;
  protectedName: string | null;
  /** Why the signed-in Google account cannot update this Service, or null. */
  permissionReason: string | null;
  disabled: boolean;
  onSubmitted(): void;
}) {
  const [action, setAction] = useState<'stage_image' | 'stage_git' | 'mark_failed' | null>(null);
  const [image, setImage] = useState('');
  const [confirmationText, setConfirmationText] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [message, setMessage] = useState('');
  const confirmationName = protectedName ?? (action === 'mark_failed' ? serviceName : image.trim());

  async function submit(body: object) {
    setSubmitting(true);
    setMessage('');
    try {
      await sendWithOverrides(url, { managedResourceId: resourceId, ...body });
      setAction(null);
      setConfirmationText('');
      onSubmitted();
    } catch (error) {
      if (isOverrideCancelled(error)) return;
      setMessage(errorMessage(error, 'The deployment request could not be completed.'));
    } finally {
      setSubmitting(false);
    }
  }

  const recover = (resolution: 'recheck' | 'mark_failed') =>
    submit({ action: 'recover_rollout', deploymentId: runningDeployment?.id, resolution, confirmationText });
  return (
    <Panel className="grid gap-3 p-5">
      <h2 className="text-sm font-semibold text-foreground">Stage a revision</h2>
      <p className="text-xs text-muted-foreground">Create a candidate with 0% traffic. When it is ready, use the traffic split or promote it from Deployments.</p>
      {runningDeployment ? (
        <div className="grid gap-2 text-xs">
          <p>Deployment {humanizeStatus(runningDeployment.status).toLowerCase()}.</p>
          {runningDeployment.status === 'migrating' && runningDeployment.migrationSubmitted && runningDeployment.errorMessage && (
            <InlineAlert title="Migration awaiting recovery">
              {plainMessage(runningDeployment.errorMessage)}{' '}
              <Link href={historyHref} className="underline">Open Deployment history</Link>
            </InlineAlert>
          )}
          {runningDeployment.status === 'building' && runningDeployment.errorMessage && (
            <InlineAlert title="Cloud Build awaiting recovery">
              {plainMessage(runningDeployment.errorMessage)}{' '}
              <Link href={historyHref} className="underline">Open Deployment history</Link>
            </InlineAlert>
          )}
          {runningDeployment.status === 'rolling_out' && runningDeployment.errorMessage && (
            <>
              <InlineAlert title="Rollout awaiting recovery">{plainMessage(runningDeployment.errorMessage)}</InlineAlert>
              {/* Shown to everyone; disabled with the reason when the Google account cannot update the Service. */}
              <div className="flex flex-wrap gap-2">
                <GatedButton type="button" size="sm" reason={permissionReason} disabled={submitting} onClick={() => void recover('recheck')}>Resume rollout recovery</GatedButton>
                <GatedButton type="button" size="sm" variant="outline" reason={permissionReason} disabled={submitting} onClick={() => { setAction('mark_failed'); setConfirmationText(''); }}>
                  Mark rollout failed
                </GatedButton>
              </div>
              {permissionReason && <p className="text-xs text-muted-foreground">{permissionReason}</p>}
            </>
          )}
        </div>
      ) : (
        <>
          {latestDeployment?.status === 'failed' && latestDeployment.errorMessage && (
            <InlineAlert title="Last deployment failed">{plainMessage(latestDeployment.errorMessage)}</InlineAlert>
          )}
          {latestDeployment?.status === 'succeeded' && latestDeployment.baselineTraffic && (
            <p className="break-all font-mono text-xs text-foreground">Deployment revision {latestDeployment.revisionName}</p>
          )}
          {/* Shown to everyone; disabled with the reason when the Google account cannot update the Service. */}
          <div className="flex flex-wrap gap-2">
            {gitSource && (
              <Button type="button" size="sm" title={permissionReason ?? undefined}
                disabled={submitting || disabled || Boolean(permissionReason) || Boolean(protectedName && !gitSource.authorized)}
                onClick={() => {
                  if (protectedName) { setAction('stage_git'); setConfirmationText(''); }
                  else void submit({ action: 'deploy', mode: 'candidate' });
                }}>
                Stage from Git
              </Button>
            )}
            <Button type="button" size="sm" variant="outline" title={permissionReason ?? undefined}
              disabled={submitting || disabled || Boolean(permissionReason)} onClick={() => { setAction('stage_image'); setConfirmationText(''); }}>
              Stage image digest
            </Button>
          </div>
          {permissionReason && <p className="text-xs text-muted-foreground">{permissionReason}</p>}
        </>
      )}
      {action && (action === 'mark_failed' ? runningDeployment : !runningDeployment) && (
        <form className="grid gap-2 rounded-lg border border-border p-3 text-xs" onSubmit={event => {
          event.preventDefault();
          if (action === 'mark_failed') void recover('mark_failed');
          else if (action === 'stage_git') void submit({ action: 'deploy', mode: 'candidate', reviewedSource: gitSource?.config, confirmationText });
          else void submit({ action: 'stage_image', image: image.trim(), confirmationText });
        }}>
          {action === 'stage_image' ? (
            <label className="grid gap-1">Artifact Registry image digest
              <Input value={image} onChange={event => setImage(event.target.value)} required />
            </label>
          ) : action === 'stage_git' && gitSource ? (
            <p>Stage the current branch tip of <SensitiveGitHubRepo repository={gitSource.config.repo} /> @ {gitSource.config.branch} with 0% traffic.
              {gitSource.config.preDeployMigrationJobId
                ? ` The pre-deploy migration Job ${gitSource.migrationJobName ?? gitSource.config.preDeployMigrationJobId} will run before staging.`
                : ' Pre-deploy migration Job is disabled.'}
            </p>
          ) : <p>Check that the Cloud Run update has settled before releasing the rollout lock.</p>}
          <label className="grid gap-1 break-all">
            {protectedName ? `Enter the exact Environment name, ${protectedName}` : action === 'mark_failed'
              ? `Enter the exact Service name, ${serviceName}` : 'Confirm the exact image digest reference'}
            <Input value={confirmationText} onChange={event => setConfirmationText(event.target.value)} required />
          </label>
          <div className="flex gap-2">
            <Button type="submit" size="sm" disabled={submitting || !confirmationName || confirmationText !== confirmationName}>
              {action === 'mark_failed' ? 'Confirm failure' : 'Confirm staging'}
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => setAction(null)}>Cancel</Button>
          </div>
        </form>
      )}
      {message && <InlineAlert title="Deployment request failed">{message}</InlineAlert>}
    </Panel>
  );
}
