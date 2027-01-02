import type { ReactNode } from 'react';
import { ShieldAlert, ShieldCheck, ShieldQuestion } from 'lucide-react';
import { summarizeEffectiveTraffic } from '@soldeck/core';
import type {
  Deployment,
  OwnershipChange,
  ServiceAdoptionSummary,
  ServiceTrafficTarget,
  ExternalResourceObservation,
  ExternalResourceRevisionOrExecution,
  ObservedCondition,
  ObservedServiceAccessState,
  ObservedServiceOverview,
  ObservedServiceTrafficAllocation,
} from '@soldeck/core';
import type { AdoptionEnvironmentOption } from './ownership-change-sheet';
import { type SERVICE_DEPLOYMENTS_TAB, resolveDetailTab } from '@/components/resource-detail/detail-tabs';
import type { ResourceDetailMenuItem } from '@/components/resource-detail/resource-detail-layout';
import type { DetailResourceSeed } from '@/components/resource-detail/resource-workspace';
import { humanizeStatus, type Tone } from '@/components/workspace/model';
import { EXPOSURE_OPTIONS, type ServiceExposure } from './service-exposure';

export const EXPOSURE_OPTION_LABEL = Object.fromEntries(EXPOSURE_OPTIONS.map(option => [option.id, option.label])) as Record<ServiceExposure, string>;

export const AUTO_REFRESH_MS = 10000;
export const DEPLOYMENT_POLL_MS = 5000;
export const REVISIONS_PAGE_SIZE = 20;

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
  /** The image reference the user gave (a tag) when `image` is the digest it resolved to. Older deployments have none. */
  imageReference?: string | null;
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
  /**
   * What "Copy to another environment" needs to know before its dialog opens: whether the service
   * runs an image, and how many other environments its Application has. Without it the menu has no
   * such item (a page that could not read it).
   */
  copy?: { hasImage: boolean; otherEnvironments: number };
}

export type ServiceObservation = Omit<ExternalResourceObservation, 'ownership'> & {
  ownership: 'managed' | 'external';
  serviceUrl?: string;
};

export type ServiceTab = 'overview' | typeof SERVICE_DEPLOYMENTS_TAB | 'observability' | 'settings';

/**
 * The tab `?tab=` asks for. Old ids map (`revisions` → Deployments, `metrics` / `logs` → Logs &
 * Metrics). The GitHub App setup return opens Settings, where the Git source lives.
 */
export function resolveServiceTab(raw: string | null | undefined, githubSetup?: string): ServiceTab {
  const resolved = resolveDetailTab('service', raw);
  if (githubSetup && resolved.tab === 'overview' && raw?.trim() !== 'overview') return 'settings';
  return resolved.tab as ServiceTab;
}
export function formatIngressLabel(ingress?: string): { label: string; description: string } {
  switch (ingress) {
    case 'INGRESS_TRAFFIC_ALL':
      return {
        label: 'Internet and internal',
        description: "Reachable from the internet and from inside the project's network.",
      };
    case 'INGRESS_TRAFFIC_INTERNAL_ONLY':
      return {
        label: 'Internal',
        description: "Only from inside the project's network.",
      };
    case 'INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER':
      return {
        label: 'Internal and load balancer',
        description: "From inside the project's network and through a load balancer (such as your domains).",
      };
    default:
      return {
        label: ingress ? humanizeStatus(ingress) : 'Unknown',
        description: 'Cloud Run did not report who can reach this service.',
      };
  }
}

/** The Service's own policy has no public invoker grant; project- or organization-level access was not checked. */
const NOT_PUBLIC_ON_SERVICE = 'This Service’s own access settings do not let anyone call it without signing in. Access granted on the whole project or organization was not checked.';

export function accessPresentation(state: ObservedServiceAccessState, evidence?: string): {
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

export function mergeRevisionPages(
  fresh: readonly ExternalResourceRevisionOrExecution[],
  cached: readonly ExternalResourceRevisionOrExecution[],
) {
  const ids = new Set(fresh.map(revision => revision.id));
  return [...fresh, ...cached.filter(revision => !ids.has(revision.id))];
}

export function includeServingRevisions(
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

/**
 * True when the service answers only signed-in callers from the internet (Authenticated): a plain
 * browser visit gets 403 Forbidden, and `gcloud run services proxy` opens it as your Google account.
 * Reads what Cloud Run reports; before it has answered, Soldeck's own setting.
 */
export function isAuthenticatedService(
  configured: 'internal' | 'authenticated' | 'public' | null,
  overview: Pick<ObservedServiceOverview, 'ingress' | 'authentication'> | undefined,
): boolean {
  const state = overview?.authentication?.state;
  if (overview?.ingress && state && state !== 'unknown') {
    return overview.ingress === 'INGRESS_TRAFFIC_ALL' && state === 'authentication_required';
  }
  return configured === 'authenticated';
}

export function failingConditions(conditions: readonly ObservedCondition[] | undefined): ObservedCondition[] {
  if (!conditions?.length) return [];
  return conditions.filter(condition => {
    const state = condition.state.toUpperCase();
    return state === 'CONDITION_FAILED' || state === 'FAILED' || state === 'FALSE';
  });
}

export function computeDriftItems(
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
    const expectedIngress = managedSpec.ingress === 'public'
      ? (managedSpec.domainsOnly === true ? 'INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER' : 'INGRESS_TRAFFIC_ALL')
      : 'INGRESS_TRAFFIC_INTERNAL_ONLY';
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

export function buildObserveUrl(
  baseUrl: string,
  params: { revisionsPageToken?: string; revisionsPageSize?: number },
): string {
  const url = new URL(baseUrl, 'http://localhost');
  if (params.revisionsPageSize) url.searchParams.set('revisionsPageSize', String(params.revisionsPageSize));
  if (params.revisionsPageToken) url.searchParams.set('revisionsPageToken', params.revisionsPageToken);
  url.searchParams.set('includeLogs', 'false');
  return `${url.pathname}${url.search}`;
}

/** Edit and Delete of a Managed Service, either in place (workspace mounted) or as workspace links. */
export interface ServiceStructuralControls {
  menuItems: ResourceDetailMenuItem[];
  settings: ReactNode;
  dangerZone: ReactNode;
  /** Dialogs and toasts the in-place controls need. */
  dialogs?: ReactNode;
  /** Managed topics in this environment, when the workspace provider is mounted. */
  topicSpecs?: readonly { name: string; publishers?: unknown; pullers?: unknown }[];
  /** Alerts watching this service, when the workspace provider is mounted. */
  alertsPanel?: ReactNode;
}
