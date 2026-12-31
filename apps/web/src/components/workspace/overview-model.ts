/**
 * Pure rules behind the Overview tab: what "needs attention", and the cost estimate summary.
 * Every item carries a target, so the Overview can send the user to the right place.
 */
import {
  type CloudAuditItem, type CloudAuditReport, type CloudTargetBilling, type Deployment, type OperationRecord,
} from '@soldeck/core';
import { billingOffDetail, billingOffTitle, type ProjectBillingOff } from '@/lib/billing-state';
import { parseTimestamp } from '@/lib/time';
import { hasResourceDetailPage, projectHref, resourceDetailHref, type MapView, type ResourceKindFilter } from '@/lib/workspace-urls';
import { coverageSourceLabel } from './coverage-labels';
import type { GcpProjectAccess } from '../../../../../packages/core/src/gcp-permissions';
import { RESOURCE_KINDS, isManageableKind, type LiveItem, type ManageableKind, type WorkspaceResource } from './model';
import { resourceDisplayStatus } from './resource-status';
import type { LiveDatabaseState } from './workspace-context';

/** Where an attention item sends the user. */
export type AttentionTarget =
  | { tab: 'deployments' }
  | { tab: 'activity'; itemId?: string; operationId?: string }
  | { tab: 'map'; view: MapView }
  | { tab: 'settings'; section: 'access' }
  | { tab: 'billing' }
  | { tab: 'resources'; kind: ResourceKindFilter }
  | { href: string };

export interface AttentionItem {
  id: string;
  tone: 'danger' | 'warning';
  title: string;
  detail?: string;
  /** Scope tag shown beside the title for project-wide or cross-environment items (e.g. `Project-wide`). */
  scopeLabel?: string;
  /** Text of the link, for example `View deployments`. */
  action: string;
  target: AttentionTarget;
}

/** Failed records older than this stay in Activity but no longer show on the Overview. */
export const FAILURE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** Failed actions listed one by one; the rest are summed up in one item. */
const MAX_FAILED_ACTIONS = 3;

const FAILABLE_SOURCES = new Set<LiveItem['source']>(['operation', 'change', 'ownership', 'teardown']);

/** Billing error codes that mean Soldeck cannot read billing data, as opposed to "not set up yet". */
const BILLING_ACCESS_CODES = new Set<string>([
  'forbidden', 'permission_denied', 'api_disabled', 'authentication_required', 'auth_unavailable',
]);

/** A short sentence when billing data cannot be read because of access, or null. */
export function billingAccessIssue(billing: CloudTargetBilling | null, loadError: string): string | null {
  if (loadError) return loadError;
  if (!billing) return null;
  for (const section of [billing.connection, billing.budgets]) {
    if (section?.error && BILLING_ACCESS_CODES.has(section.error.code)) return section.error.error;
  }
  return null;
}

function time(value: string | null | undefined): number {
  return parseTimestamp(value ?? '')?.getTime() ?? 0;
}

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

function names(values: readonly string[], max = 3): string {
  const unique = [...new Set(values)];
  const shown = unique.slice(0, max).join(', ');
  return unique.length > max ? `${shown} +${unique.length - max} more` : shown;
}

/** Services whose most recent deployment failed. Older failures fixed by a later deploy do not count. */
export function latestFailedDeployments(deployments: readonly Deployment[]): Deployment[] {
  const latest = new Map<string, Deployment>();
  for (const deployment of deployments) {
    const current = latest.get(deployment.managedResourceId);
    if (!current || time(deployment.createdAt) > time(current.createdAt)) latest.set(deployment.managedResourceId, deployment);
  }
  return [...latest.values()].filter(deployment => deployment.status === 'failed');
}

/**
 * Failed operations, structural changes, ownership changes and teardowns from the last week
 * that were not followed by a newer succeeded or in-flight run of the same thing.
 */
export function recentFailedActions(liveItems: readonly LiveItem[], now: number): LiveItem[] {
  // Before the client clock is known (server render), list nothing rather than guess.
  if (now <= 0) return [];
  const key = (item: LiveItem) => `${item.source}|${item.title}|${item.subject ?? ''}`;
  const lastSuperseding = new Map<string, number>();
  for (const item of liveItems) {
    if (item.phase !== 'succeeded' && item.phase !== 'active' && item.phase !== 'needs_confirmation') continue;
    const at = Math.max(time(item.startedAt), time(item.completedAt));
    if (at > (lastSuperseding.get(key(item)) ?? 0)) lastSuperseding.set(key(item), at);
  }
  return liveItems.filter(item => {
    if (item.phase !== 'failed' || !FAILABLE_SOURCES.has(item.source)) return false;
    const at = time(item.completedAt ?? item.startedAt);
    if (now - at > FAILURE_WINDOW_MS) return false;
    return (lastSuperseding.get(key(item)) ?? 0) <= at;
  });
}

export interface AttentionInput {
  now: number;
  /** Soldeck project record id (`cloud_targets.id`), used to link project-level items to the project area. */
  projectRecordId?: string;
  environmentId?: string;
  deployments: readonly Deployment[];
  liveItems: readonly LiveItem[];
  /** Operations for the project, used to filter environment-scoped items to the current environment. */
  operations?: readonly OperationRecord[];
  /** Live Cloud SQL states keyed by resource id, used to check live failing databases consistently. */
  liveDatabaseStates?: Readonly<Record<string, LiveDatabaseState>>;
  resources: readonly WorkspaceResource[];
  /** Resolves a Managed Resource id to its name, for failed deployments. */
  resourceName?: (resourceId: string) => { name: string } | undefined;
  /** Open changes detected outside Soldeck; null while unknown. */
  openDriftCount: number | null;
  /** True when only part of the open list loaded, so the count is a lower bound. */
  openDriftPartial?: boolean;
  /**
   * The coverage `source` of each resource type the last sync could not fully read for a reason that
   * needs attention (`ArchitectureSummary.coverageGaps`, from the inventory; the map itself is not needed).
   */
  coverageGaps?: readonly string[];
  /** Skip setup and billing checks, for example while the project is disconnected. */
  disconnected?: boolean;
  /** What the signed-in Google account can do in the project (`useProjectAccess().access`); null while unknown. */
  accountAccess?: Pick<GcpProjectAccess, 'level' | 'error'> | null;
  billingIssue?: string | null;
  /** The project's billing account is missing or turned off (`projectBillingOff`). */
  billingOff?: ProjectBillingOff | null;
  /** AI agent proposals waiting in this environment (`GET /api/environments/{id}/agent-proposals`). */
  waitingProposals?: readonly WaitingProposal[];
}

/** What "Needs attention" needs to know of one waiting AI agent proposal. */
export interface WaitingProposal {
  agentName: string;
  serviceName: string;
  isNewService: boolean;
  /** Settings of a service (the default), a new image for one, or deleting one. */
  kind?: 'service' | 'image' | 'delete';
}

/** What one waiting proposal proposes, before the service's name. */
function proposes(proposal: WaitingProposal): string {
  if (proposal.kind === 'image') return 'a new image for service';
  if (proposal.kind === 'delete') return 'deleting service';
  return proposal.isNewService ? 'a new service' : 'a change to service';
}

/** The environment page shows waiting proposals above its tabs, in a section with this id. */
export const AGENT_PROPOSALS_ANCHOR = '#agent-proposals';

/**
 * Resolves whether a live item belongs in the current environment's Needs attention list,
 * and what scope tag (if any) it should display.
 */
function resolveLiveItemScope(
  item: LiveItem,
  environmentId: string | undefined,
  operationsById: ReadonlyMap<string, OperationRecord>,
): { include: boolean; scopeLabel?: string } {
  if (item.source === 'audit' || item.source === 'sync') {
    return { include: true, scopeLabel: 'Project' };
  }
  if (item.source === 'operation' && operationsById.size > 0) {
    const operation = operationsById.get(item.recordId);
    if (!operation) return { include: true };
    if (operation.environmentId) {
      if (environmentId && operation.environmentId !== environmentId) {
        return { include: false };
      }
      return { include: true };
    }
    return { include: true, scopeLabel: operation.targetEnvironmentName ?? 'Project' };
  }
  return { include: true };
}

/** Everything the Overview lists under "Needs attention", most urgent first. */
export function buildAttentionItems(input: AttentionInput): AttentionItem[] {
  const danger: AttentionItem[] = [];
  const warning: AttentionItem[] = [];
  const operationsById = new Map((input.operations ?? []).map(op => [op.id, op]));

  /* Waiting for the user, or stuck. */
  for (const item of input.liveItems) {
    if (item.phase !== 'needs_confirmation' && item.phase !== 'recovery_required') continue;
    const scope = resolveLiveItemScope(item, input.environmentId, operationsById);
    if (!scope.include) continue;
    if (item.phase === 'needs_confirmation') {
      warning.push({
        id: `confirm:${item.id}`,
        tone: 'warning',
        title: `Waiting for your confirmation: ${item.title}`,
        detail: item.confirmation?.prompt,
        ...(scope.scopeLabel ? { scopeLabel: scope.scopeLabel } : {}),
        action: 'Review in Activity',
        target: { tab: 'activity', itemId: item.id },
      });
    } else if (item.phase === 'recovery_required') {
      danger.push({
        id: `recovery:${item.id}`,
        tone: 'danger',
        title: `Needs your decision: ${item.title}`,
        // The raw provider error stays in the change panel, behind "Show full error".
        detail: 'This change stopped part-way. Open it to check again and continue, or to discard it.',
        ...(scope.scopeLabel ? { scopeLabel: scope.scopeLabel } : {}),
        action: 'Open in Activity',
        target: { tab: 'activity', itemId: item.id },
      });
    }
  }

  /* AI agent proposals: they change nothing until the person uses one. */
  const proposals = input.waitingProposals ?? [];
  if (proposals.length > 0) {
    const only = proposals.length === 1 ? proposals[0] : null;
    warning.push({
      id: 'agent-proposals',
      tone: 'warning',
      title: only
        ? `AI agent ${only.agentName} proposes ${proposes(only)} ${only.serviceName}`
        : `${proposals.length} AI agent proposals are waiting for you`,
      detail: only ? 'Waiting for you to use or dismiss it. It changes nothing by itself.' : names(proposals.map(item => item.serviceName)),
      action: only ? 'Review proposal' : 'Review proposals',
      target: { href: AGENT_PROPOSALS_ANCHOR },
    });
  }

  /* Failed deployments. */
  // A deployment whose resource can no longer be named belongs to a removed resource: nothing to act on.
  const scopedDeployments = input.environmentId
    ? input.deployments.filter(deployment => deployment.environmentId === input.environmentId)
    : input.deployments;
  const failedDeployments = latestFailedDeployments(scopedDeployments)
    .filter(deployment => !input.resourceName || input.resourceName(deployment.managedResourceId));
  if (failedDeployments.length > 0) {
    const serviceNames = failedDeployments.map(deployment =>
      input.resourceName?.(deployment.managedResourceId)?.name ?? deployment.managedResourceId);
    danger.push({
      id: 'deployments-failed',
      tone: 'danger',
      title: failedDeployments.length === 1
        ? `Latest deployment of ${serviceNames[0]} failed`
        : `${failedDeployments.length} services failed their latest deployment`,
      detail: failedDeployments.length === 1 ? failedDeployments[0].errorMessage ?? undefined : names(serviceNames),
      action: 'View deployments',
      target: { tab: 'deployments' },
    });
  }

  /* Failed operations and structural changes. */
  const failedActions = recentFailedActions(input.liveItems, input.now)
    .map(item => ({ item, scope: resolveLiveItemScope(item, input.environmentId, operationsById) }))
    .filter(entry => entry.scope.include);
  for (const { item, scope } of failedActions.slice(0, MAX_FAILED_ACTIONS)) {
    danger.push({
      id: `failed:${item.id}`,
      tone: 'danger',
      title: `Failed: ${item.title}`,
      detail: item.errorMessage ?? undefined,
      ...(scope.scopeLabel ? { scopeLabel: scope.scopeLabel } : {}),
      action: 'Open in Activity',
      target: item.source === 'operation' ? { tab: 'activity', operationId: item.recordId } : { tab: 'activity' },
    });
  }
  if (failedActions.length > MAX_FAILED_ACTIONS) {
    const rest = failedActions.length - MAX_FAILED_ACTIONS;
    danger.push({
      id: 'failed:more',
      tone: 'danger',
      title: `${plural(rest, 'more failed action')} this week`,
      action: 'View all activity',
      target: { tab: 'activity' },
    });
  }

  /* Failing resources, per kind. */
  const failing = new Map<ManageableKind, WorkspaceResource[]>();
  for (const resource of input.resources) {
    const displayStatus = resourceDisplayStatus(resource, input.operations ?? [], input.liveDatabaseStates ?? {});
    if (displayStatus.state !== 'failed') continue;
    // A schedule made outside Soldeck is only listed: it has no page to open from here.
    if (!isManageableKind(resource.kind)) continue;
    failing.set(resource.kind, [...(failing.get(resource.kind) ?? []), resource]);
  }
  for (const [kind, list] of failing) {
    const label = RESOURCE_KINDS[kind];
    const allExternal = list.every(resource => resource.origin === 'external');
    if (list.length === 1 && hasResourceDetailPage(kind)) {
      const only = list[0];
      danger.push({
        id: `failing:${kind}`,
        tone: 'danger',
        title: `${label.label} ${only.name} is failing`,
        ...(allExternal ? { scopeLabel: 'Project' } : {}),
        action: `Open ${label.label}`,
        target: { href: resourceDetailHref({ kind, origin: only.origin, id: only.id }, { environmentId: input.environmentId }) },
      });
    } else {
      danger.push({
        id: `failing:${kind}`,
        tone: 'danger',
        title: list.length === 1
          ? `${label.label} ${list[0].name} is failing`
          : `${list.length} ${label.plural.toLowerCase()} are failing`,
        ...(list.length > 1 ? { detail: names(list.map(resource => resource.name)) } : {}),
        ...(allExternal ? { scopeLabel: 'Project' } : {}),
        action: `View ${label.plural.toLowerCase()}`,
        target: { tab: 'resources', kind: kind as ResourceKindFilter },
      });
    }
  }

  /* Secrets without a value: nothing for Services and Jobs to use yet. */
  const needsValue = input.resources.filter(resource => resource.kind === 'secret' &&
    resourceDisplayStatus(resource, input.operations ?? [], input.liveDatabaseStates ?? {}).state === 'needs_value');
  if (needsValue.length === 1) {
    const only = needsValue[0];
    warning.push({
      id: 'secrets-needs-value',
      tone: 'warning',
      title: `Secret ${only.name} needs a value`,
      detail: 'Set a first value before Services and Jobs can use it.',
      action: 'Open Secret',
      target: { href: resourceDetailHref({ kind: 'secret', origin: only.origin, id: only.id }, { environmentId: input.environmentId }) },
    });
  } else if (needsValue.length > 1) {
    warning.push({
      id: 'secrets-needs-value',
      tone: 'warning',
      title: `${needsValue.length} secrets need a value`,
      detail: names(needsValue.map(resource => resource.name)),
      action: 'View secrets',
      target: { tab: 'resources', kind: 'secret' },
    });
  }

  /* Changes detected outside Soldeck. */
  if (input.openDriftCount && input.openDriftCount > 0) {
    const count = `${input.openDriftCount}${input.openDriftPartial ? '+' : ''}`;
    warning.push({
      id: 'drift',
      tone: 'warning',
      title: `${count} ${input.openDriftCount === 1 && !input.openDriftPartial ? 'change' : 'changes'} detected outside Soldeck`,
      detail: 'Resources were added, removed or changed in GCP without Soldeck.',
      scopeLabel: 'Project',
      action: 'Review changes',
      target: input.projectRecordId
        ? { href: projectHref(input.projectRecordId, { tab: 'map', view: 'attention', env: input.environmentId }) }
        : { tab: 'map', view: 'changes' },
    });
  }

  /* Resource types the last sync could not read. */
  // Types whose API is simply not enabled in the project are optional, not a sync problem.
  const gaps = input.coverageGaps ?? [];
  if (gaps.length > 0) {
    warning.push({
      id: 'coverage',
      tone: 'warning',
      title: `The last sync couldn't fully read ${plural(gaps.length, 'resource type')}`,
      detail: names(gaps.map(source => coverageSourceLabel(source))),
      scopeLabel: 'Project',
      action: 'View on the map',
      target: input.projectRecordId
        ? { href: projectHref(input.projectRecordId, { tab: 'map', view: 'diagram', env: input.environmentId }) }
        : { tab: 'map', view: 'diagram' },
    });
  }

  if (!input.disconnected) {
    /* What the signed-in Google account can do here (read from Google, never a Soldeck rule). */
    const access = input.accountAccess;
    if (access) {
      const accessTarget: AttentionTarget = input.projectRecordId
        ? { href: projectHref(input.projectRecordId, { tab: 'access', env: input.environmentId }) }
        : { tab: 'settings', section: 'access' };
      if (access.error) {
        warning.push({
          id: 'account-access',
          tone: 'warning',
          title: "Soldeck couldn't check what your Google account can do here",
          detail: access.error,
          scopeLabel: 'Project',
          action: 'Access & setup',
          target: accessTarget,
        });
      } else if (access.level === 'read_only' || access.level === 'none') {
        warning.push({
          id: 'account-access',
          tone: 'warning',
          title: access.level === 'none'
            ? "Your Google account can't use this project"
            : 'Your Google account can only view this project',
          detail: 'Changes stay turned off until someone gives your account more access in Google Cloud.',
          scopeLabel: 'Project',
          action: 'Access & setup',
          target: accessTarget,
        });
      }
    }

    const billingTarget: AttentionTarget = input.projectRecordId
      ? { href: projectHref(input.projectRecordId, { tab: 'billing', env: input.environmentId }) }
      : { tab: 'billing' };

    /* No billing account, or one that is turned off: most deploys fail. */
    if (input.billingOff) {
      danger.push({
        id: 'billing-off',
        tone: 'danger',
        title: billingOffTitle(input.billingOff),
        detail: billingOffDetail(input.billingOff),
        scopeLabel: 'Project',
        action: 'Open Cost & Billing',
        target: billingTarget,
      });
    }

    /* Billing data Soldeck cannot read. */
    if (input.billingIssue) {
      warning.push({
        id: 'billing',
        tone: 'warning',
        title: "Soldeck can't read billing data",
        detail: input.billingIssue,
        scopeLabel: 'Project',
        action: 'Open Cost & Billing',
        target: billingTarget,
      });
    }
  }

  return [...danger, ...warning];
}

/* ------------------------------------------------------------------ */
/* Cost estimate                                                       */
/* ------------------------------------------------------------------ */

const wholeDollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
const exactDollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2 });

/** Same format as the Cost & Billing tab: whole dollars when exact, cents otherwise. */
export function formatUsd(amount: number): string {
  return Number.isInteger(amount) ? wholeDollars.format(amount) : exactDollars.format(amount);
}

/** Estimated monthly spend of the billable resources a cost scan found. */
export function monthlyTotal(items: readonly CloudAuditItem[]): number {
  return items.reduce((sum, item) => sum + (item.billable ? item.estimatedMonthlyUsd ?? 0 : 0), 0);
}

export interface CostSummary {
  /** Latest succeeded scan. */
  latest: CloudAuditReport | null;
  /** True while a scan is queued or running. */
  scanning: boolean;
  /** True when the most recent finished scan failed. */
  lastFailed: boolean;
  total: number;
}

/** The numbers the Cost & Billing tab leads with, from the workspace's cost scans. */
export function summarizeCostScans(audits: readonly CloudAuditReport[], auditing = false): CostSummary {
  const sorted = [...audits].sort((a, b) => time(b.createdAt) - time(a.createdAt));
  const latest = sorted.find(scan => scan.status === 'succeeded') ?? null;
  const scanning = auditing || sorted.some(scan => scan.status === 'queued' || scan.status === 'running');
  return {
    latest,
    scanning,
    lastFailed: !scanning && sorted[0]?.status === 'failed',
    total: latest ? monthlyTotal(latest.items ?? []) : 0,
  };
}
