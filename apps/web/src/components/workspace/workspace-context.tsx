'use client';

/**
 * Single source of truth for the Project Workspace.
 *
 * One poll loop feeds every tab, sheet, and the live activity bar, so a change
 * queued from any tab shows up everywhere at once and resource lists refresh the
 * moment that work settles. It polls every ~2s while anything is in flight and
 * backs off when the workspace is idle (12s) or the browser tab is hidden (30s).
 *
 * Each poll is ONE request, `GET /api/environments/{id}/workspace` (workspace-snapshot.ts): an
 * idle poll is answered `304` with no body, and a poll while work runs carries only the sections
 * that changed. The found resources are refreshed every minute with `If-None-Match` too, without
 * the architecture map, which is loaded only while the map diagram is open.
 */
import {
  createContext, useCallback, useContext, useEffect, useMemo, useRef, useState,
  type Dispatch, type ReactNode, type SetStateAction,
} from 'react';
import type {
  AuditLogEntry, AuditLogPage, CloudAuditReport, CloudTarget, Deployment, DeploymentSourceConfig,
  DiscoveryPhaseStatus, DiscoveryRun, Environment, EnvironmentTeardownRun, ExternalResource, ManagedResource,
  OperationRecord, OwnershipChange, StructuralChange, ProjectArchitecture, ProjectEnvironment,
} from '@soldeck/core';
import { errorMessage, fetchJson, isAbortError, sendJson, sendWithOverrides } from '@/lib/api';
import { ProjectAccessProvider } from '@/components/project-access';
import { useSensitivePreferences } from '@/components/sensitive';
import type { ActivityCategory } from '@/lib/audit-labels';
import type { DatabaseDeletionBackup } from '../../../../../packages/core/src/database-deletion';
import { formatDocumentTitle, formatProjectTitle, formatWorkspaceTitle } from '@/lib/page-titles';
import { parseTimestamp } from '@/lib/time';
import type { ArchitectureSummary } from '@/lib/architecture-summary';
import type { InventoryCoverageSummary } from '../../../../../packages/db/src/external-resources';
import { ConditionalJson, WorkspaceSnapshotPoller } from './workspace-snapshot';
import {
  DEFAULT_ENVIRONMENT_TAB, DEFAULT_PROJECT_TAB, applyProjectLocation, applyWorkspaceLocation,
  isLegacySettingsHash, isProjectOnlyTab, isProjectTab, projectHref, projectTabForSettingsSection, resolveProjectLocation,
  resolveWorkspaceLocation, workspaceHref,
  type MapView, type ProjectTabId, type ResourceKindFilter, type SettingsSection,
  type WorkspaceLocation, type WorkspaceScope, type WorkspaceTabId,
} from '@/lib/workspace-urls';
import {
  RESOURCE_KINDS, isActiveChange, isActiveOwnershipChange, isLiveActive, liveItemForSync, liveItemFromAudit,
  liveItemFromChange, liveItemFromDeployment, liveItemFromOperation, liveItemFromOwnershipChange, liveItemFromTeardown,
  resourceNamesFromAudit, splitResourcesByEnvironment,
  isManageableKind,
  type LiveItem, type LivePhase, type ManageableKind, type ResourceKind, type WorkspaceResource,
} from './model';

/** Sent by the delete and teardown dialogs, which already asked: the server deletes nothing without it. */
const DELETE_CONFIRMED = { confirmOverrides: ['permanent_delete'] } as const;
const FAST_POLL_MS = 2000;
const IDLE_POLL_MS = 12000;
const HIDDEN_POLL_MS = 30000;
const SLOW_REFRESH_MS = 60000;
const WAIT_ATTEMPTS = 90;

const ACTIVE_TEARDOWN = new Set<string>(['planning', 'awaiting_confirmation', 'destroying', 'auditing', 'recovery_required']);
const ACTIVE_DEPLOYMENT = new Set<string>(['queued', 'building', 'migrating', 'rolling_out']);
const ACTIVE_OPERATION = new Set<string>(['awaiting_confirmation', 'queued', 'running']);
/** Managed Resources in the order the workspace lists them. */
const MANAGED_ORDER = ['service', 'job', 'database', 'secret', 'bucket'] as const;
const TERMINAL_DISCOVERY_STATUS = new Set<DiscoveryPhaseStatus>(['succeeded', 'partial', 'failed', 'skipped']);

function isTerminalDiscoveryStatus(status: DiscoveryPhaseStatus): boolean {
  return TERMINAL_DISCOVERY_STATUS.has(status);
}

/** Databases per state request (`MAX_DATABASE_STATES` in project-resources-api). */
const DATABASE_STATES_PER_REQUEST = 100;

/**
 * Live Cloud SQL state of these databases (managed or existing) in one request per 100 databases,
 * instead of one per database. A database that could not be read is left out.
 */
export async function fetchDatabaseStates(targetId: string, ids: readonly string[], signal?: AbortSignal):
  Promise<Record<string, LiveDatabaseState>> {
  const chunks: string[][] = [];
  for (let index = 0; index < ids.length; index += DATABASE_STATES_PER_REQUEST) {
    chunks.push(ids.slice(index, index + DATABASE_STATES_PER_REQUEST));
  }
  const results = await Promise.all(chunks.map(chunk => fetchJson<{ states?: Record<string, LiveDatabaseState> }>(
    `/api/cloud-targets/${encodeURIComponent(targetId)}/database-states?ids=${chunk.map(encodeURIComponent).join(',')}`,
    { signal },
  ).then(result => result.states ?? {}).catch(() => ({}))));
  return Object.assign({}, ...results);
}

export function summarizeDiscoveryRun(run: DiscoveryRun, projectId: string): Omit<Toast, 'id'> {
  const inv = run.inventory.status;
  const arch = run.architecture.status;
  if (inv === 'succeeded' && (arch === 'succeeded' || arch === 'skipped')) {
    return { tone: 'success', title: 'Sync complete', description: `Synced resources from ${projectId}.` };
  }
  if (inv === 'failed' && arch === 'failed') {
    const detail = [
      run.inventory.errorMessage ? `Inventory: ${run.inventory.errorMessage}` : 'Operational inventory failed.',
      run.architecture.errorMessage ? `Architecture: ${run.architecture.errorMessage}` : 'Architecture map failed.',
    ].join(' ');
    return { tone: 'danger', title: 'Sync failed', description: detail };
  }
  if (inv === 'failed') {
    const invReason = run.inventory.errorMessage ?? 'Operational inventory could not be refreshed.';
    const archNote = arch === 'succeeded'
      ? 'Architecture map updated.'
      : arch === 'partial'
        ? 'Architecture map completed with partial coverage.'
        : '';
    return {
      tone: 'danger',
      title: 'Resource sync failed',
      description: [invReason, archNote].filter(Boolean).join(' '),
    };
  }
  if (arch === 'failed') {
    const archReason = run.architecture.errorMessage ?? 'Architecture map scan could not be completed.';
    const invNote = inv === 'succeeded'
      ? 'Operational inventory succeeded.'
      : inv === 'partial'
        ? 'Operational inventory completed with partial coverage.'
        : 'A newer sync already updated the resource list.';
    return {
      tone: 'danger',
      title: 'Architecture sync failed',
      description: [invNote, archReason].join(' '),
    };
  }
  if (inv === 'partial' && arch === 'partial') {
    return {
      tone: 'info',
      title: 'Sync completed with partial coverage',
      description: 'Both operational inventory and the architecture map had unread scopes. Existing rows for unread scopes were preserved.',
    };
  }
  if (inv === 'partial') {
    return {
      tone: 'info',
      title: 'Resource sync completed with partial coverage',
      description: 'Some operational inventory scopes could not be read; existing rows for unread scopes were preserved.',
    };
  }
  if (arch === 'partial') {
    const invNote = inv === 'skipped' ? 'A newer sync already updated the resource list.' : 'Operational inventory succeeded.';
    return {
      tone: 'info',
      title: 'Architecture sync completed with partial coverage',
      description: `${invNote} Review sync coverage on the project Map.`,
    };
  }
  return {
    tone: 'info',
    title: 'Sync superseded',
    description: `A newer sync already updated ${projectId}.`,
  };
}

/** The workspace tabs. Defined with the URL scheme in `lib/workspace-urls.ts`. */
export type WorkspaceTab = WorkspaceTabId;
export type { MapView, ResourceKindFilter, SettingsSection, WorkspaceLocation };

/** A request to open one section of the Settings tab. */
export interface SettingsFocus {
  section: SettingsSection;
  /** Changes on every request, so asking twice for the same section still scrolls to it. */
  nonce: number;
}

export interface DeploymentSource {
  managedResourceId: string;
  config: DeploymentSourceConfig; authorized?: boolean;
}

export interface Toast {
  id: number;
  tone: 'success' | 'danger' | 'info';
  title: string;
  description?: string;
}

export interface ResourceFormState {
  kind: ManageableKind;
  /** Present when editing an existing Managed Resource. */
  resource?: WorkspaceResource;
  /** Bound workload names to start unticked ("Remove binding" for Services or Jobs that are gone). */
  unbind?: string[];
}

export interface ActivityFocusOptions {
  /** `LiveItem.id` to expand, e.g. `operation:<uuid>`. */
  itemId?: string;
  operationId?: string;
  category?: ActivityCategory;
}

export interface ActivityFocus extends ActivityFocusOptions {
  /** Changes on every request, so asking twice for the same item still scrolls to it. */
  nonce: number;
}

export interface LiveDatabaseState {
  state: string;
  activationPolicy?: string;
  diskSizeGb?: number;
}

export interface WorkspaceValue {
  /** Which level this shell is rendering: an environment workspace or the project-level area. */
  scope?: WorkspaceScope;
  /** Validated `?env=` environment id carried across project-area tabs, or null. */
  contextEnvParam?: string | null;
  target: CloudTarget;
  environment: Environment;
  /**
   * Every environment of the project, default first, loaded by the page. The provider always
   * sets it (at least the current environment); it is optional only so hand-built test values compile.
   */
  environments?: ProjectEnvironment[];
  protectedEnvironment: boolean;

  /** False until the first live poll completes; show skeletons for Managed data until then. */
  ready: boolean;
  /** Non-empty when the latest poll failed. Stale data stays on screen. */
  loadError: string;

  /** Resources belonging to this Environment: Managed Resources plus External Resources explicitly linked to it. */
  resources: WorkspaceResource[];
  /** Discovered GCP resources belonging to no environment (shown at project level only). */
  unassignedResources?: WorkspaceResource[];
  /** Combined environment + unassigned resources, for project-wide views such as Map and Cost scans. */
  allResources?: WorkspaceResource[];
  managed: ManagedResource[];
  external: ExternalResource[];
  /**
   * The architecture map. Loaded only while the map diagram is open (it is most of the bytes of a
   * project's inventory); null before that, and before the first sync.
   */
  architecture: ProjectArchitecture | null;
  /** False while the map is being loaded for the diagram. Optional only so hand-built test values compile. */
  architectureReady?: boolean;
  /** Non-empty when the map could not be loaded. */
  architectureError?: string;
  /** When the map was read and which resource types the last sync could not fully read. Loaded with the inventory. */
  architectureSummary?: ArchitectureSummary | null;
  /**
   * What the last finished sync could not read in the project's inventory, and why (an API that is
   * off, a refusal, a region closed by a location policy). Loaded with the inventory; null before a sync.
   */
  inventoryCoverage?: InventoryCoverageSummary | null;
  inventoryReady: boolean;
  inventoryError: string;
  refreshInventory: () => Promise<void>;
  /** When GCP discovery last completed for this Cloud Target. */
  lastSyncedAt: string | null;

  changes: StructuralChange[];
  ownershipChanges: OwnershipChange[];
  deployments: Deployment[];
  deploymentHistoryCursor?: string;
  deploymentProtectionNames?: Record<string, string>;
  deploymentSources: DeploymentSource[];
  teardowns: EnvironmentTeardownRun[];
  /** Day-2 Operations for this Cloud Target, newest first. */
  operations: OperationRecord[];
  audits: CloudAuditReport[];
  /**
   * False until the cost scan list has loaded once. Never read "no cost scan yet" from an empty
   * `audits` while this is false. Optional only so hand-built test values compile.
   */
  auditsReady?: boolean;
  /** Non-empty when the cost scan list could not be loaded. */
  auditsError?: string;
  auditEntries: AuditLogEntry[];

  /** Everything that progresses over time, newest first, in one shape. */
  liveItems: LiveItem[];
  /** Subset of `liveItems` that is in flight or waiting for confirmation. */
  activeItems: LiveItem[];
  /** True while a structural change or teardown holds the Environment lock. */
  locked: boolean;
  /** Why structural edits are disabled, or null. */
  lockReason: string | null;

  syncing: boolean;
  auditing: boolean;

  /** Re-polls immediately and resolves once fresh data is on screen. */
  refresh: () => Promise<void>;
  /** Runs GCP discovery and waits for the refreshed inventory. Reports through toasts. */
  sync: () => Promise<void>;
  /** Runs a cost scan (billable resource audit) and waits for the report. Reports through toasts. */
  runAudit: () => Promise<void>;
  /*
   * The actions below send through `sendWithOverrides`: a server warning opens the shared
   * "Are you sure?" dialog. When the user cancels they reject with `OverrideCancelledError`
   * (`isOverrideCancelled`), which callers ignore.
   */
  /** Creates or updates a Managed Resource by queueing a structural plan. Rejects with the API error. */
  saveResource: (kind: ManageableKind, spec: Record<string, unknown>) => Promise<void>;
  /** Plans removal of a Managed Resource. Rejects with the API error. */
  /** `nameConfirmation` is the typed name (Bucket, Database); a Database also needs its backup choice. */
  removeResource: (resource: WorkspaceResource, nameConfirmation?: string, databaseBackup?: DatabaseDeletionBackup) => Promise<void>;
  /** Tells a detail page its resource is gone, so it returns to the list. Does nothing in the workspace. */
  afterResourceRemoved: (resource: WorkspaceResource) => void;
  /** POSTs to /api/operations, tracks the Operation in the live bar. Rejects with the API error. */
  runOperation: (payload: Record<string, unknown>) => Promise<OperationRecord>;
  /** Confirms an item whose `confirmation` is set. Rejects with the API error. */
  confirmLiveItem: (item: LiveItem, confirmationText: string) => Promise<void>;
  /** Discards a structural change that waits for approval. Nothing reaches Google Cloud. Rejects with the API error. */
  discardLiveItem?: (item: LiveItem) => Promise<void>;
  /** Starts an Environment teardown. Rejects with the API error. */
  requestTeardown: (databaseBackup?: DatabaseDeletionBackup) => Promise<void>;
  /** Name and kind for a Managed Resource id, including resources removed earlier. */
  resourceName: (resourceId: string) => { name: string; kind: ResourceKind | null } | undefined;

  toasts: Toast[];
  notify: (toast: Omit<Toast, 'id'>) => void;
  dismissToast: (id: number) => void;

  tab: WorkspaceTab;
  /** Switches tab and resets that tab's sub-state (kind filter, map view, settings section). */
  setTab: (tab: WorkspaceTab) => void;
  /** Kind filter of the Resources tab. Mirrored to `?kind=`. */
  resourceKind: ResourceKindFilter;
  setResourceKind: (kind: ResourceKindFilter) => void;
  /** View of the Map tab: diagram, list, or attention (drift review). Mirrored to `?view=`. */
  mapView: MapView;
  setMapView: (view: MapView) => void;
  /** The latest request to open a Settings section, for the Settings tab to scroll to. Mirrored to the URL hash. */
  settingsFocus: SettingsFocus | null;
  /** Opens the Resources tab, optionally with a kind filter preset. */
  openResources: (kind?: ResourceKindFilter) => void;
  /** Opens the Map tab on a view. `attention` is the drift review. */
  openMap: (view?: MapView) => void;
  /** Opens the Settings tab and scrolls to a section, for example `access` or `apis`. */
  openSettings: (section?: SettingsSection) => void;
  /** Create/edit sheet state, or null when closed. */
  form: ResourceFormState | null;
  /** Opens the create or edit sheet. A kind Soldeck does not create (a schedule) has none, so nothing opens. */
  openForm: (kind: ResourceKind, resource?: WorkspaceResource, options?: { unbind?: string[] }) => void;
  closeForm: () => void;
  /** Secret shown in the Rotate sheet, or null. */
  rotating: WorkspaceResource | null;
  rotate: (resource: WorkspaceResource | null) => void;
  /** Managed Resource pending delete confirmation, or null. */
  removing: WorkspaceResource | null;
  askRemove: (resource: WorkspaceResource | null) => void;
  /** External Cloud Run Service selected for adoption preview/confirmation, or null. */
  adopting: WorkspaceResource | null;
  openAdopt: (resource: WorkspaceResource | null) => void;
  /** Adopted Managed Service selected for ownership release, or null. */
  releasing: WorkspaceResource | null;
  openRelease: (resource: WorkspaceResource | null) => void;
  /**
   * Switches to the Activity tab and scrolls it into view. `itemId` expands a live item,
   * `operationId` opens the Operation inspector, `category` sets the category filter.
   */
  openActivity: (options?: ActivityFocusOptions) => void;
  /** The latest `openActivity` request, for the Activity tab to act on. */
  activityFocus: ActivityFocus | null;
  /** Live Cloud SQL runtime state keyed by resource id (managed or external). */
  liveDatabaseStates: Record<string, LiveDatabaseState>;
  reportDatabaseState: (resourceId: string, state: LiveDatabaseState) => void;
}

const WorkspaceContext = createContext<WorkspaceValue | null>(null);

export function useWorkspace(): WorkspaceValue {
  const value = useContext(WorkspaceContext);
  if (!value) throw new Error('useWorkspace must be used inside <WorkspaceProvider>.');
  return value;
}

interface Inventory {
  resources: ExternalResource[];
  cloudTargets: { id: string; lastDiscoveredAt?: string | null }[];
  architectureSummary?: ArchitectureSummary | null;
  inventoryCoverage?: InventoryCoverageSummary | null;
}

/** Keeps the previous reference when polled data is unchanged, so idle polls do not re-render. */
function keepIfEqual<T>(set: Dispatch<SetStateAction<T>>, next: T) {
  set(previous => (JSON.stringify(previous) === JSON.stringify(next) ? previous : next));
}

function delay(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(new DOMException('Aborted', 'AbortError'));
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(timer); reject(new DOMException('Aborted', 'AbortError')); };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function byNewest(a: LiveItem, b: LiveItem) {
  return (parseTimestamp(b.startedAt)?.getTime() ?? 0) - (parseTimestamp(a.startedAt)?.getTime() ?? 0);
}

export function WorkspaceProvider({
  target, environment, environments: projectEnvironments, initialExternalResources, initialAuditEntries, initialTab, initialLocation,
  scope = 'environment', contextEnvParam = null, onNavigateExternal, onReplaceExternal,
  standalone = false, onResourceRemoved, children,
}: {
  target: CloudTarget;
  environment: Environment;
  /** Every environment of the project. Defaults to just the current one. */
  environments?: ProjectEnvironment[];
  initialExternalResources: ExternalResource[];
  initialAuditEntries: AuditLogEntry[];
  /** Whether this shell is rendering an environment workspace or the project-level area. */
  scope?: WorkspaceScope;
  /** Validated `?env=` query param on the project area, kept across project tabs. */
  contextEnvParam?: string | null;
  /** Cross-scope navigation callback (e.g. `router.push`), used when switching between project and environment routes. */
  onNavigateExternal?: (href: string) => void;
  /** Cross-scope replacement callback (e.g. `router.replace`), used for legacy `#access`/`#apis`/`#project` hash redirects. */
  onReplaceExternal?: (href: string) => void;
  /** Tab to open. Ignored when `initialLocation` is given. Defaults to Overview (env) or Map (project). */
  initialTab?: WorkspaceTab;
  /** Tab plus its sub-state, as the page resolved it from the URL (legacy tab ids already mapped). */
  initialLocation?: WorkspaceLocation;
  /**
   * Set when the provider backs a page other than the workspace, such as a resource detail page.
   * The page owns the URL there, so workspace tab navigation stays in memory and never writes
   * `?tab=` or the hash, and `openActivity` only records `activityFocus` for the page to show
   * instead of switching to the Activity tab. Leave it unset for the workspace itself.
   */
  standalone?: boolean;
  /** Called after a removal was accepted (its destroy plan is queued), for example to leave a detail page. */
  onResourceRemoved?: (resource: WorkspaceResource) => void;
  children: ReactNode;
}) {
  const base = `/api/environments/${encodeURIComponent(environment.id)}`;
  const targetPath = `/api/cloud-targets/${encodeURIComponent(target.id)}`;
  const protectedEnvironment = environment.protectionTier === 'protected';
  const environments = useMemo<ProjectEnvironment[]>(() => {
    const list = projectEnvironments ?? [];
    return list.some(item => item.id === environment.id)
      ? list
      : [...list, { ...environment, applicationName: '', isDefault: list.length === 0 }];
  }, [projectEnvironments, environment]);

  const [ready, setReady] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [managed, setManaged] = useState<ManagedResource[]>([]);
  const [external, setExternal] = useState<ExternalResource[]>(initialExternalResources);
  const [architecture, setArchitecture] = useState<ProjectArchitecture | null>(null);
  const [architectureSummary, setArchitectureSummary] = useState<ArchitectureSummary | null>(null);
  const [inventoryCoverage, setInventoryCoverage] = useState<InventoryCoverageSummary | null>(null);
  const [architectureReady, setArchitectureReady] = useState(false);
  const [architectureError, setArchitectureError] = useState('');
  const [inventoryReady, setInventoryReady] = useState(false);
  const [inventoryError, setInventoryError] = useState('');
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null);
  const [changes, setChanges] = useState<StructuralChange[]>([]);
  const [ownershipChanges, setOwnershipChanges] = useState<OwnershipChange[]>([]);
  const [deployments, setDeployments] = useState<Deployment[]>([]);
  const [deploymentHistoryCursor, setDeploymentHistoryCursor] = useState<string>();
  const [deploymentProtectionNames, setDeploymentProtectionNames] = useState<Record<string, string>>({});
  const [deploymentSources, setDeploymentSources] = useState<DeploymentSource[]>([]);
  const [teardowns, setTeardowns] = useState<EnvironmentTeardownRun[]>([]);
  const [operations, setOperations] = useState<OperationRecord[]>([]);
  const [audits, setAudits] = useState<CloudAuditReport[]>([]);
  const [auditsReady, setAuditsReady] = useState(false);
  const [auditsError, setAuditsError] = useState('');
  const [auditEntries, setAuditEntries] = useState<AuditLogEntry[]>(initialAuditEntries);
  const [liveDatabaseStates, setLiveDatabaseStates] = useState<Record<string, LiveDatabaseState>>({});
  const [syncStartedAt, setSyncStartedAt] = useState<string | null>(null);
  const [auditing, setAuditing] = useState(false);
  const [toasts, setToasts] = useState<Toast[]>([]);

  const defaultTab: WorkspaceTab = scope === 'project' ? DEFAULT_PROJECT_TAB : DEFAULT_ENVIRONMENT_TAB;
  const startLocation = useRef<WorkspaceLocation>(initialLocation ?? { tab: initialTab ?? defaultTab }).current;
  const [tab, setTabState] = useState<WorkspaceTab>(startLocation.tab);
  const [resourceKind, setResourceKindState] = useState<ResourceKindFilter>(startLocation.kind ?? 'all');
  const [mapView, setMapViewState] = useState<MapView>(startLocation.view ?? 'diagram');
  const [settingsFocus, setSettingsFocus] = useState<SettingsFocus | null>(
    startLocation.section ? { section: startLocation.section, nonce: 0 } : null,
  );
  const settingsNonce = useRef(0);
  const onNavigateExternalRef = useRef(onNavigateExternal);
  onNavigateExternalRef.current = onNavigateExternal;
  const onReplaceExternalRef = useRef(onReplaceExternal);
  onReplaceExternalRef.current = onReplaceExternal;

  /** Applies a location to state and mirrors it to the URL (`?tab=`, `?kind=`, `?view=`, `#section`). */
  const navigate = useCallback((location: WorkspaceLocation) => {
    if (!standalone && onNavigateExternalRef.current) {
      if (scope === 'environment') {
        if (isProjectOnlyTab(location.tab)) {
          onNavigateExternalRef.current(projectHref(target.id, {
            tab: location.tab,
            view: location.view,
            env: environment.id,
          }));
          return;
        }
        if (location.tab === 'settings') {
          const mappedProjectTab = projectTabForSettingsSection(location.section);
          if (mappedProjectTab) {
            onNavigateExternalRef.current(projectHref(target.id, {
              tab: mappedProjectTab,
              section: mappedProjectTab === 'settings' ? location.section : undefined,
              env: environment.id,
            }));
            return;
          }
        }
      } else if (scope === 'project' && !isProjectTab(location.tab)) {
        onNavigateExternalRef.current(workspaceHref(target.id, environment.id, location));
        return;
      }
    }
    setTabState(location.tab);
    setResourceKindState(location.tab === 'resources' ? location.kind ?? 'all' : 'all');
    setMapViewState(location.tab === 'map' ? location.view ?? 'diagram' : 'diagram');
    setSettingsFocus(location.tab === 'settings' && location.section
      ? { section: location.section, nonce: ++settingsNonce.current }
      : null);
    // A standalone page owns its URL; workspace tabs never write to it.
    if (standalone) return;
    if (typeof window === 'undefined' || !window.history?.replaceState) return;
    try {
      const url = new URL(window.location.href);
      const hash = scope === 'project' && isProjectTab(location.tab)
        ? applyProjectLocation(url.searchParams, {
            tab: location.tab as ProjectTabId,
            view: location.view,
            section: location.section,
          }, contextEnvParam)
        : applyWorkspaceLocation(url.searchParams, location);
      window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${hash ? `#${hash}` : ''}`);
    } catch {
      // Ignore synthetic test URLs that cannot be updated via replaceState.
    }
  }, [contextEnvParam, environment.id, scope, standalone, target.id]);
  const setTab = useCallback((next: WorkspaceTab) => navigate({ tab: next }), [navigate]);
  const setResourceKind = useCallback((kind: ResourceKindFilter) => navigate({ tab: 'resources', kind }), [navigate]);
  const setMapView = useCallback((view: MapView) => navigate({ tab: 'map', view }), [navigate]);
  const openResources = setResourceKind as (kind?: ResourceKindFilter) => void;
  const openMap = setMapView as (view?: MapView) => void;
  const openSettings = useCallback((section?: SettingsSection) => navigate({ tab: 'settings', section }), [navigate]);

  // On first load, pick up the Settings section from the URL hash (the server never sees it),
  // redirect legacy environment Settings hashes (#access, #apis, #project) to the project area,
  // and rewrite a legacy `?tab=` value to the current scheme.
  useEffect(() => {
    if (standalone) return;
    const url = new URL(window.location.href);
    if (scope === 'project') {
      const fromProject = resolveProjectLocation({
        tab: url.searchParams.get('tab'),
        view: url.searchParams.get('view'),
        section: url.searchParams.get('section'),
        hash: url.hash,
      });
      if (!fromProject) return;
      const before = `${url.search}${url.hash}`;
      const hash = applyProjectLocation(url.searchParams, fromProject, contextEnvParam);
      const after = `${url.search}${hash ? `#${hash}` : ''}`;
      if (before !== after || fromProject.section !== startLocation.section) {
        navigate(fromProject);
      }
      return;
    }
    const fromUrl = resolveWorkspaceLocation({
      tab: url.searchParams.get('tab'), kind: url.searchParams.get('kind'), view: url.searchParams.get('view'),
      section: url.searchParams.get('section'), hash: url.hash,
    });
    if (!fromUrl) return;
    if (fromUrl.tab === 'settings') {
      const mappedProjectTab = projectTabForSettingsSection(fromUrl.section);
      if (mappedProjectTab) {
        const dest = projectHref(target.id, {
          tab: mappedProjectTab, section: mappedProjectTab === 'settings' ? fromUrl.section : undefined, env: environment.id,
        });
        if (onReplaceExternalRef.current) {
          onReplaceExternalRef.current(dest);
        } else if (typeof window !== 'undefined' && window.history?.replaceState) {
          window.history.replaceState(window.history.state, '', dest);
        }
        return;
      }
    }
    const before = `${url.search}${url.hash}`;
    const hash = applyWorkspaceLocation(url.searchParams, fromUrl);
    const after = `${url.search}${hash ? `#${hash}` : ''}`;
    if (before !== after || fromUrl.section !== startLocation.section) navigate(fromUrl);
  }, [contextEnvParam, environment.id, navigate, scope, standalone, startLocation, target.id]);

  // An old Settings hash followed or typed after load (`#danger`, `#access`, …) opens the same
  // place it opens on load; `navigate` rewrites the URL to `?section=`.
  useEffect(() => {
    if (standalone || typeof window === 'undefined') return;
    const onHashChange = () => {
      const hash = window.location.hash;
      if (!isLegacySettingsHash(hash)) return;
      const location = scope === 'project'
        ? resolveProjectLocation({ tab: 'settings', hash })
        : resolveWorkspaceLocation({ tab: 'settings', hash });
      if (location) navigate(location);
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, [navigate, scope, standalone]);

  // Keep the browser tab title synchronized on client-side tab switches using the same formatters as server metadata.
  const { hideProjectIds } = useSensitivePreferences();
  useEffect(() => {
    if (standalone || typeof document === 'undefined') return;
    const pageTitle = scope === 'project'
      ? formatProjectTitle({
          tab: isProjectTab(tab) ? tab : DEFAULT_PROJECT_TAB,
          projectId: target.projectId,
          hideProjectId: hideProjectIds,
        })
      : formatWorkspaceTitle({
          tab,
          environmentName: environment.name,
          projectId: target.projectId,
          hideProjectId: hideProjectIds,
        });
    document.title = formatDocumentTitle(pageTitle);
  }, [environment.name, hideProjectIds, scope, standalone, tab, target.projectId]);
  const [form, setForm] = useState<ResourceFormState | null>(null);
  const [rotating, rotate] = useState<WorkspaceResource | null>(null);
  const [removing, askRemove] = useState<WorkspaceResource | null>(null);
  const [adopting, openAdopt] = useState<WorkspaceResource | null>(null);
  const [releasing, openRelease] = useState<WorkspaceResource | null>(null);
  const [activityFocus, setActivityFocus] = useState<ActivityFocus | null>(null);
  const focusNonce = useRef(0);
  const openActivity = useCallback((options: ActivityFocusOptions = {}) => {
    // A standalone page has no Activity tab; it shows the focused item itself.
    if (!standalone) setTab('activity');
    setActivityFocus({ ...options, nonce: ++focusNonce.current });
  }, [setTab, standalone]);

  /* ---------------------------------------------------------------- */
  /* Toasts                                                            */
  /* ---------------------------------------------------------------- */
  const toastId = useRef(0);
  const notify = useCallback((toast: Omit<Toast, 'id'>) => {
    const id = ++toastId.current;
    setToasts(current => [...current.slice(-3), { ...toast, id }]);
  }, []);
  const dismissToast = useCallback((id: number) => {
    setToasts(current => current.filter(toast => toast.id !== id));
  }, []);

  /* ---------------------------------------------------------------- */
  /* Loading                                                           */
  /* ---------------------------------------------------------------- */
  const lifetime = useRef<AbortController | null>(null);
  /** True while the last poll saw in-flight work; drives the fast poll interval. */
  const liveWorkRef = useRef(false);
  const auditsActiveRef = useRef(false);
  const auditRequestRef = useRef(false);
  const syncActiveRef = useRef(false);
  const operationsActiveRef = useRef(false);
  const lastSlowAt = useRef(0);
  /** Names of every Managed Resource seen this session, so removed ones keep a readable title. */
  const seenResources = useRef(new Map<string, { name: string; kind: ResourceKind }>());

  // One conditional fetcher per address, kept for the page's life: a repeated poll answers 304.
  const inventorySource = useMemo(
    () => new ConditionalJson<Inventory>(`/api/external-resources?cloudTargetId=${encodeURIComponent(target.id)}`), [target.id]);
  const architectureSource = useMemo(
    () => new ConditionalJson<{ architecture: ProjectArchitecture | null }>(
      `${targetPath}/architecture`), [targetPath]);
  const snapshotSource = useMemo(() => new WorkspaceSnapshotPoller(`${base}/workspace`), [base]);

  const loadInventory = useCallback(async (signal?: AbortSignal) => {
    try {
      const data = await inventorySource.fetch(signal);
      const discoveredAt = data.cloudTargets.find(item => item.id === target.id)?.lastDiscoveredAt ?? null;
      const summary = data.architectureSummary?.projectId === target.projectId ? data.architectureSummary : null;
      if (!signal?.aborted) {
        keepIfEqual(setExternal, data.resources);
        keepIfEqual(setArchitectureSummary, summary);
        keepIfEqual(setInventoryCoverage, data.inventoryCoverage ?? null);
        setLastSyncedAt(discoveredAt);
        setInventoryError('');
      }
      return { discoveredAt, summary };
    } catch (error) {
      if (!signal?.aborted && !isAbortError(error)) {
        setInventoryError(errorMessage(error, 'Could not load the resources found in GCP.'));
      }
      throw error;
    } finally {
      if (!signal?.aborted) setInventoryReady(true);
    }
  }, [inventorySource, target.id, target.projectId]);

  /** The map, for the diagram only. */
  const loadArchitecture = useCallback(async (signal?: AbortSignal) => {
    try {
      const data = await architectureSource.fetch(signal);
      if (signal?.aborted) return;
      keepIfEqual(setArchitecture, data.architecture?.projectId === target.projectId ? data.architecture : null);
      setArchitectureError('');
    } catch (error) {
      if (!signal?.aborted && !isAbortError(error)) {
        setArchitectureError(errorMessage(error, 'Could not load the architecture map.'));
      }
    } finally {
      if (!signal?.aborted) setArchitectureReady(true);
    }
  }, [architectureSource, target.projectId]);

  // The map is loaded while the diagram is open, again after every sync that read a new one.
  const wantsArchitecture = tab === 'map' && mapView === 'diagram';
  const wantsArchitectureRef = useRef(wantsArchitecture);
  wantsArchitectureRef.current = wantsArchitecture;
  const architectureKey = `${architectureSummary?.discoveredAt ?? ''}|${lastSyncedAt ?? ''}`;
  useEffect(() => {
    if (!wantsArchitecture) return;
    const controller = new AbortController();
    void loadArchitecture(controller.signal);
    // While the diagram stays open the map is asked again at the idle rhythm (a 304 when nothing
    // changed): marks read at request time, such as Soldeck's own buckets, can change without a sync.
    const timer = setInterval(() => {
      if (document.visibilityState !== 'hidden') void loadArchitecture(controller.signal);
    }, IDLE_POLL_MS);
    return () => { clearInterval(timer); controller.abort(); };
  }, [architectureKey, loadArchitecture, wantsArchitecture]);

  const refreshInventory = useCallback(async () => {
    await loadInventory(lifetime.current?.signal).catch(() => undefined);
    if (wantsArchitectureRef.current) await loadArchitecture(lifetime.current?.signal);
  }, [loadArchitecture, loadInventory]);

  const loadAudits = useCallback(async (signal?: AbortSignal) => {
    const list = await fetchJson<CloudAuditReport[]>(`${targetPath}/audit`, { signal });
    if (signal?.aborted) return list;
    auditsActiveRef.current = list.some(audit => audit.status === 'queued' || audit.status === 'running');
    keepIfEqual(setAudits, list);
    setAuditsReady(true);
    setAuditsError('');
    return list;
  }, [targetPath]);

  /** Slow-moving data: discovery inventory, audit reports, and the Audit Log tail. */
  const loadSlow = useCallback(async (signal?: AbortSignal) => {
    lastSlowAt.current = Date.now();
    // Each source is independent: a disconnected Cloud Target must not hide the Audit Log.
    await Promise.all([
      loadInventory(signal).catch(() => undefined),
      // A failed first load still ends the placeholder: the Cost card then says it could not tell.
      loadAudits(signal).catch(error => {
        if (signal?.aborted || isAbortError(error)) return;
        setAuditsError(errorMessage(error, 'Could not load cost scans.'));
        setAuditsReady(true);
      }),
      fetchJson<AuditLogPage>(`/api/audit-log?cloudTargetId=${encodeURIComponent(target.id)}&limit=50`, { signal })
        .then(page => keepIfEqual(setAuditEntries, page.entries))
        .catch(() => undefined),
    ]);
  }, [loadAudits, loadInventory, target.id]);

  /** Fast-moving data: Managed Resources and everything in flight, in one request (workspace-snapshot.ts). */
  const loadLive = useCallback(async (signal: AbortSignal) => {
    try {
      const snapshot = await snapshotSource.poll(signal);
      if (signal.aborted) return;
      const { changes: nextChanges, ownershipChanges: nextOwnership, deployments: history, teardowns: nextTeardowns } = snapshot;
      // The order the five lists of one kind gave: Services, Jobs, Databases, Secrets, Buckets.
      const nextManaged = MANAGED_ORDER.flatMap(kind => snapshot.managed.filter(resource => resource.resourceType === kind));
      for (const resource of nextManaged) {
        seenResources.current.set(resource.id, { name: resource.name, kind: resource.resourceType });
      }
      keepIfEqual(setManaged, nextManaged);
      keepIfEqual(setChanges, nextChanges);
      keepIfEqual(setOwnershipChanges, nextOwnership);
      keepIfEqual(setDeployments, history.deployments);
      setDeploymentHistoryCursor(history.nextCursor);
      keepIfEqual(setDeploymentProtectionNames, history.protectionNames ?? {});
      keepIfEqual(setDeploymentSources, history.sources);
      keepIfEqual(setTeardowns, nextTeardowns);
      // The server sends this project's newest Operations; null when they could not be read (keep what is shown).
      const targetOperations = snapshot.operations
        ?.filter(operation => operation.cloudTargetId === target.id).slice(0, 40);
      if (targetOperations) {
        keepIfEqual(setOperations, targetOperations);
        operationsActiveRef.current = targetOperations.some(operation => ACTIVE_OPERATION.has(operation.status));
      }
      // Decide the next poll delay from fresh data, before React re-renders.
      liveWorkRef.current =
        nextChanges.some(isActiveChange) ||
        nextOwnership.some(isActiveOwnershipChange) ||
        nextTeardowns.some(run => ACTIVE_TEARDOWN.has(run.status)) ||
        history.deployments.some(deployment => ACTIVE_DEPLOYMENT.has(deployment.status)) ||
        operationsActiveRef.current;
      setLoadError('');
      setReady(true);
    } catch (error) {
      if (signal.aborted || isAbortError(error)) return;
      setLoadError(errorMessage(error, 'Could not load this workspace. Retrying…'));
      setReady(true);
    }
    if (auditsActiveRef.current) await loadAudits(signal).catch(() => undefined);
    if (Date.now() - lastSlowAt.current > SLOW_REFRESH_MS) await loadSlow(signal).catch(() => undefined);
  }, [loadAudits, loadSlow, snapshotSource, target.id]);

  const loadLiveRef = useRef(loadLive);
  useEffect(() => { loadLiveRef.current = loadLive; }, [loadLive]);

  const kick = useRef<() => Promise<void>>(async () => undefined);
  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let inFlight: Promise<void> | null = null;
    let again = false;

    const run = (): Promise<void> => {
      if (controller.signal.aborted) return Promise.resolve();
      if (inFlight) {
        again = true;
        return inFlight;
      }
      clearTimeout(timer);
      inFlight = (async () => {
        do {
          again = false;
          await loadLiveRef.current(controller.signal);
        } while (again && !controller.signal.aborted);
      })().finally(() => {
        inFlight = null;
        if (controller.signal.aborted) return;
        const hidden = document.visibilityState === 'hidden';
        const busy = liveWorkRef.current || auditsActiveRef.current || auditRequestRef.current || syncActiveRef.current;
        timer = setTimeout(() => void run(), hidden ? HIDDEN_POLL_MS : busy ? FAST_POLL_MS : IDLE_POLL_MS);
      });
      return inFlight;
    };

    kick.current = run;
    void run();
    const onVisible = () => { if (document.visibilityState === 'visible') void run(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      controller.abort();
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
      kick.current = async () => undefined;
    };
  }, []);

  const refresh = useCallback(() => kick.current(), []);

  /* ---------------------------------------------------------------- */
  /* Derived view models                                               */
  /* ---------------------------------------------------------------- */
  const auditNames = useMemo(() => resourceNamesFromAudit(auditEntries), [auditEntries]);

  const resourceName = useCallback((resourceId: string) => {
    const live = managed.find(resource => resource.id === resourceId);
    if (live) return { name: live.name, kind: live.resourceType as ResourceKind };
    const seen = seenResources.current.get(resourceId);
    if (seen) return seen;
    const name = auditNames.get(resourceId);
    return name ? { name, kind: null } : undefined;
  }, [auditNames, managed]);

  const {
    environment: resources,
    unassigned: unassignedResources,
    all: allResources,
  } = useMemo(
    () => splitResourcesByEnvironment(managed, external, changes, target.defaultRegion, environment.id, ownershipChanges),
    [changes, environment.id, external, managed, ownershipChanges, target.defaultRegion],
  );

  const liveItems = useMemo(() => {
    const scope = { name: environment.name, protectionTier: environment.protectionTier, reviewChanges: environment.reviewChanges };
    const sourceFor = (resourceId: string) =>
      deploymentSources.find(source => source.managedResourceId === resourceId)?.config;
    const items: LiveItem[] = [
      ...changes.map(change => liveItemFromChange(change, resourceName, scope)),
      ...ownershipChanges.map(change => liveItemFromOwnershipChange(change, scope)),
      ...deployments.map(deployment => liveItemFromDeployment(deployment, resourceName, sourceFor(deployment.managedResourceId))),
      ...operations.map(operation => liveItemFromOperation(operation, environment.name)),
      ...teardowns.map(run => liveItemFromTeardown(run, scope)),
      ...audits.map(liveItemFromAudit),
      ...(syncStartedAt ? [liveItemForSync(syncStartedAt)] : []),
    ];
    return items.sort(byNewest);
  }, [audits, changes, deploymentSources, deployments, environment.name, environment.protectionTier, environment.reviewChanges, operations, ownershipChanges, resourceName, syncStartedAt, teardowns]);

  const activeItems = useMemo(() => liveItems.filter(isLiveActive), [liveItems]);

  // An environment from a copy of another install's database is not locked here: the
  // server asks "Are you sure?" (`copied_database`) when a change is sent.
  const lockReason = useMemo(() => {
    if (teardowns.some(run => ACTIVE_TEARDOWN.has(run.status))) {
      return 'An Environment teardown is in progress.';
    }
    const activeOwnership = ownershipChanges.find(isActiveOwnershipChange);
    if (activeOwnership) {
      if (activeOwnership.status === 'recovery_required') {
        return 'An ownership change needs to be checked before new changes can run.';
      }
      return activeOwnership.status === 'awaiting_confirmation'
        ? `A Service ${activeOwnership.action} preview is awaiting confirmation.`
        : `A Service ${activeOwnership.action} is in progress.`;
    }
    const active = changes.find(isActiveChange);
    if (!active) return null;
    if (active.status === 'recovery_required') {
      return 'A change to your GCP resources needs recovery before new changes can run.';
    }
    if (active.status === 'awaiting_confirmation' && active.heldForDatabaseCutover) {
      return 'A prepared database password cutover rollout is awaiting approval in Database Manage.';
    }
    return active.status === 'awaiting_confirmation'
      ? 'A change to your GCP resources is waiting for your approval.'
      : 'A change to your GCP resources is in progress. Only one runs at a time.';
  }, [changes, ownershipChanges, teardowns]);

  /* Announce work that settles or starts needing approval, then refresh slow data. */
  const phases = useRef<Map<string, LivePhase> | null>(null);
  useEffect(() => {
    if (!ready) return;
    const previous = phases.current;
    phases.current = new Map(liveItems.map(item => [item.id, item.phase]));
    if (!previous) return;
    let settled = false;
    for (const item of liveItems) {
      const before = previous.get(item.id);
      const wasActive = before === 'active' || before === 'needs_confirmation';
      if (wasActive && item.phase === 'succeeded') {
        settled = true;
        if (item.source !== 'sync' && item.source !== 'audit') {
          notify({ tone: 'success', title: item.title, description: `${item.statusLabel}.` });
        }
      } else if (wasActive && item.phase === 'failed') {
        settled = true;
        if (item.source !== 'audit') {
          notify({ tone: 'danger', title: `${item.title} failed`, description: item.errorMessage ?? undefined });
        }
      } else if (before !== 'needs_confirmation' && item.phase === 'needs_confirmation') {
        notify({ tone: 'info', title: `${item.title} needs your approval`, description: 'Review and confirm it on the Activity tab.' });
      }
    }
    if (settled) void loadSlow(lifetime.current?.signal).catch(() => undefined);
  }, [liveItems, loadSlow, notify, ready]);

  /* ---------------------------------------------------------------- */
  /* Actions                                                           */
  /* ---------------------------------------------------------------- */
  const sync = useCallback(async () => {
    const signal = lifetime.current?.signal;
    if (!signal || signal.aborted || syncActiveRef.current) return;
    syncActiveRef.current = true;
    void refresh();
    setSyncStartedAt(new Date().toISOString());
    try {
      const started = await fetchJson<{ discoveryId?: string }>(`${targetPath}/discover`, { method: 'POST', signal });
      const discoveryId = started.discoveryId?.trim();
      if (!discoveryId) {
        throw new Error('Sync did not return a run ID.');
      }
      const statusPath = `${targetPath}/discover/${encodeURIComponent(discoveryId)}`;
      for (let attempt = 0; attempt < WAIT_ATTEMPTS; attempt++) {
        await delay(FAST_POLL_MS, signal);
        const run = await fetchJson<DiscoveryRun>(statusPath, { signal });
        if (run.discoveryId !== discoveryId) continue;
        if (!isTerminalDiscoveryStatus(run.inventory.status) || !isTerminalDiscoveryStatus(run.architecture.status)) {
          continue;
        }
        await loadInventory(signal).catch(() => undefined);
        void loadSlow(signal).catch(() => undefined);
        notify(summarizeDiscoveryRun(run, target.projectId));
        return;
      }
      notify({
        tone: 'info',
        title: 'Sync is still running',
        description: `Sync for ${target.projectId} has not finished after three minutes. It may still be running in the background; check again shortly.`,
      });
    } catch (error) {
      if (!isAbortError(error)) {
        notify({ tone: 'danger', title: 'Sync failed', description: errorMessage(error, 'Could not sync resources.') });
      }
    } finally {
      syncActiveRef.current = false;
      if (!signal.aborted) {
        setSyncStartedAt(null);
        void refresh();
      }
    }
  }, [loadInventory, loadSlow, notify, refresh, target.projectId, targetPath]);

  const runAudit = useCallback(async () => {
    const signal = lifetime.current?.signal;
    if (!signal || signal.aborted || auditRequestRef.current) return;
    auditRequestRef.current = true;
    void refresh();
    setAuditing(true);
    try {
      const created = await sendJson<CloudAuditReport>(`${targetPath}/audit`, {}, { signal });
      if (signal.aborted) return;
      auditsActiveRef.current = created.status === 'queued' || created.status === 'running';
      setAudits(current => [created, ...current.filter(audit => audit.id !== created.id)]);
      for (let attempt = 0; attempt < WAIT_ATTEMPTS; attempt++) {
        const report = (await loadAudits(signal)).find(audit => audit.id === created.id);
        if (report?.status === 'failed') {
          throw new Error(report.errorMessage || 'The cost scan failed. Try running it again.');
        }
        if (report?.status === 'succeeded') {
          notify({
            tone: 'success',
            title: 'Cost scan complete',
            description: `${report.billableCount} billable resource${report.billableCount === 1 ? '' : 's'}, ${report.orphanCount} untracked or changed outside Soldeck.`,
          });
          return;
        }
        await delay(FAST_POLL_MS, signal);
      }
      throw new Error('The cost scan has not finished after three minutes. It may still be running; check Activity for its status.');
    } catch (error) {
      if (!isAbortError(error)) {
        notify({ tone: 'danger', title: 'Cost scan failed', description: errorMessage(error, 'Could not run the cost scan.') });
      }
    } finally {
      if (!signal.aborted) {
        auditRequestRef.current = false;
        setAuditing(false);
        void refresh();
        void loadSlow(signal).catch(() => undefined);
      }
    }
  }, [loadAudits, loadSlow, notify, refresh, targetPath]);

  const saveResource = useCallback(async (kind: ManageableKind, spec: Record<string, unknown>) => {
    await sendWithOverrides(`${base}/${RESOURCE_KINDS[kind].path}`, spec);
    await refresh();
  }, [base, refresh]);

  const removeResource = useCallback(async (resource: WorkspaceResource, nameConfirmation?: string,
    databaseBackup?: DatabaseDeletionBackup) => {
    const result = resource.kind === 'service'
      ? await sendWithOverrides<{ deleted?: boolean }>(`${base}/services`, { serviceId: resource.id, ...DELETE_CONFIRMED }, { method: 'DELETE' })
      : resource.kind === 'bucket'
        ? await sendWithOverrides<{ deleted?: boolean }>(
          `${base}/buckets?resourceId=${encodeURIComponent(resource.id)}`,
          { bucketNameConfirmation: nameConfirmation ?? '' },
          { method: 'DELETE' },
        )
        : resource.kind === 'database'
          ? await sendWithOverrides<{ deleted?: boolean }>(
            `${base}/databases?resourceId=${encodeURIComponent(resource.id)}`,
            { databaseNameConfirmation: nameConfirmation ?? '', ...(databaseBackup ? { backup: databaseBackup } : {}) },
            { method: 'DELETE' },
          )
        : await sendWithOverrides<{ deleted?: boolean }>(
          `${base}/${RESOURCE_KINDS[resource.kind].path}?resourceId=${encodeURIComponent(resource.id)}`, DELETE_CONFIRMED, { method: 'DELETE' },
        );
    if (result && result.deleted) {
      notify({ tone: 'success', title: `Deleted ${RESOURCE_KINDS[resource.kind].label} ${resource.name}` });
    }
    await refresh();
    onResourceRemoved?.(resource);
  }, [base, notify, onResourceRemoved, refresh]);

  const afterResourceRemoved = useCallback((resource: WorkspaceResource) => {
    onResourceRemoved?.(resource);
  }, [onResourceRemoved]);

  const runOperation = useCallback(async (payload: Record<string, unknown>) => {
    const operation = await sendWithOverrides<OperationRecord>('/api/operations', payload);
    setOperations(current => [operation, ...current.filter(item => item.id !== operation.id)]);
    if (ACTIVE_OPERATION.has(operation.status)) {
      operationsActiveRef.current = true;
      liveWorkRef.current = true;
    }
    if (operation.status === 'failed') {
      throw new Error(operation.errorMessage || 'The Operation failed.');
    }
    if (operation.status === 'succeeded') {
      notify({ tone: 'success', title: liveItemFromOperation(operation, environment.name).title, description: 'Done.' });
    }
    void refresh();
    return operation;
  }, [environment.name, notify, refresh]);

  const confirmLiveItem = useCallback(async (item: LiveItem, confirmationText: string) => {
    if (item.source === 'ownership') {
      const targetChange = ownershipChanges.find(change => change.id === item.recordId);
      if (!targetChange?.previewDigest) throw new Error('Refresh the ownership preview before confirming.');
      await sendWithOverrides(`/api/ownership-changes/${encodeURIComponent(item.recordId)}/confirm`, {
        previewDigest: targetChange.previewDigest,
        ...(confirmationText ? { confirmationText } : {}),
      });
      await refresh();
      return;
    }
    if (item.source === 'teardown') {
      const targetTeardown = teardowns.find(run => run.id === item.recordId);
      await sendWithOverrides(`/api/teardowns/${encodeURIComponent(item.recordId)}/confirm`, {
        confirmationText,
        ...(targetTeardown?.planDigest ? { planDigest: targetTeardown.planDigest } : {}),
      });
      await refresh();
      return;
    }
    if (item.source === 'change') {
      // The step this page shows and its token: a stale page or a second tab is refused.
      const approval = item.confirmation?.approval;
      if (!approval?.previewToken) throw new Error('Refresh the page and review the change again.');
      await sendWithOverrides(`/api/changes/${encodeURIComponent(item.recordId)}/confirm`, {
        step: approval.step, previewToken: approval.previewToken, ...(confirmationText ? { confirmationText } : {}),
      });
      await refresh();
      return;
    }
    if (item.source !== 'operation') throw new Error('This item does not need confirmation.');
    await sendWithOverrides(`/api/operations/${item.recordId}/confirm`, { confirmationText });
    await refresh();
  }, [ownershipChanges, teardowns, refresh]);

  const discardLiveItem = useCallback(async (item: LiveItem) => {
    if (item.source === 'teardown') {
      const planDigest = item.confirmation?.planDigest;
      if (!planDigest) throw new Error('Refresh the page and review the teardown again.');
      await sendWithOverrides(`/api/teardowns/${encodeURIComponent(item.recordId)}/discard`, { planDigest });
      notify({ tone: 'success', title: `Discarded: ${item.title}`, description: 'Nothing was destroyed.' });
      await refresh();
      return;
    }
    const approval = item.confirmation?.approval;
    if (item.source !== 'change' || !approval?.previewToken) throw new Error('Refresh the page and review the change again.');
    await sendWithOverrides(`/api/changes/${encodeURIComponent(item.recordId)}/discard`, {
      step: approval.step, previewToken: approval.previewToken,
    });
    notify({ tone: 'success', title: `Discarded: ${item.title}`, description: 'Nothing was changed in Google Cloud.' });
    await refresh();
  }, [notify, refresh]);

  const requestTeardown = useCallback(async (databaseBackup?: DatabaseDeletionBackup) => {
    // An environment with databases needs the backup choice; the server refuses the teardown without it.
    await sendWithOverrides(`${base}/teardown`, { ...(databaseBackup ? { databaseBackup } : {}), ...DELETE_CONFIRMED });
    await refresh();
  }, [base, refresh]);

  const openForm = useCallback((kind: ResourceKind, resource?: WorkspaceResource, options?: { unbind?: string[] }) => {
    if (!isManageableKind(kind)) return;
    setForm({ kind, resource, ...(options?.unbind?.length ? { unbind: options.unbind } : {}) });
  }, []);
  const closeForm = useCallback(() => setForm(null), []);
  const reportDatabaseState = useCallback((resourceId: string, next: LiveDatabaseState) => {
    setLiveDatabaseStates(current => {
      const existing = current[resourceId];
      if (existing?.state === next.state && existing?.activationPolicy === next.activationPolicy && existing?.diskSizeGb === next.diskSizeGb) return current;
      return { ...current, [resourceId]: next };
    });
  }, []);

  // Keep database rows synchronized with live Cloud SQL runtime state across Resources, Map, Overview, and Cost & Billing.
  const watchesDbLiveState = tab === 'resources' || tab === 'map' || tab === 'billing' || tab === 'overview';
  const dbWatchKey = useMemo(() => {
    const dbResources = allResources.filter(item => item.kind === 'database' && item.provisioned);
    const dbOps = operations.filter(op =>
      ['db_start', 'db_stop', 'db_restart', 'db_failover'].includes(op.operationType),
    );
    return `${watchesDbLiveState}|${dbResources.map(d => `${d.id}:${d.origin}`).join(',')}|${dbOps[0]?.id ?? ''}:${dbOps[0]?.status ?? ''}`;
  }, [allResources, operations, watchesDbLiveState]);

  useEffect(() => {
    if (!watchesDbLiveState) return;
    const dbResources = allResources.filter(item => item.kind === 'database' && item.provisioned);
    if (dbResources.length === 0) return;
    const controller = new AbortController();
    // One request for every database; one that could not be read falls back to its structural status.
    void fetchDatabaseStates(target.id, dbResources.map(db => db.id), controller.signal).then(states => {
      if (controller.signal.aborted) return;
      for (const [id, state] of Object.entries(states)) reportDatabaseState(id, state);
    });
    return () => controller.abort();
  }, [allResources, dbWatchKey, reportDatabaseState, target.id, watchesDbLiveState]);

  const value = useMemo<WorkspaceValue>(() => ({
    scope, contextEnvParam,
    target, environment, environments, protectedEnvironment,
    ready, loadError,
    resources, unassignedResources, allResources, managed, external, architecture, architectureReady, architectureError, architectureSummary,
    inventoryCoverage, inventoryReady, inventoryError, refreshInventory, lastSyncedAt,
    changes, ownershipChanges, deployments, deploymentHistoryCursor, deploymentProtectionNames, deploymentSources, teardowns, operations, audits, auditsReady, auditsError, auditEntries,
    liveItems, activeItems, locked: lockReason !== null, lockReason,
    syncing: syncStartedAt !== null, auditing,
    refresh, sync, runAudit, saveResource, removeResource, afterResourceRemoved, runOperation, confirmLiveItem, discardLiveItem, requestTeardown, resourceName,
    toasts, notify, dismissToast,
    tab, setTab, resourceKind, setResourceKind, mapView, setMapView, settingsFocus, openResources, openMap, openSettings,
    form, openForm, closeForm, rotating, rotate, removing, askRemove,
    adopting, openAdopt, releasing, openRelease,
    openActivity, activityFocus, liveDatabaseStates, reportDatabaseState,
  }), [
    scope, contextEnvParam,
    target, environment, environments, protectedEnvironment, ready, loadError, resources, unassignedResources, allResources, managed, external, architecture,
    architectureReady, architectureError, architectureSummary, inventoryCoverage,
    inventoryReady, inventoryError, refreshInventory, lastSyncedAt,
    changes, ownershipChanges, deployments, deploymentHistoryCursor, deploymentProtectionNames, deploymentSources, teardowns, operations, audits, auditsReady, auditsError, auditEntries, liveItems, activeItems,
    lockReason, syncStartedAt, auditing, refresh, sync, runAudit, saveResource, removeResource, afterResourceRemoved, runOperation,
    confirmLiveItem, discardLiveItem, requestTeardown, resourceName, toasts, notify, dismissToast, tab, setTab, resourceKind, setResourceKind, mapView, setMapView, settingsFocus,
    openResources, openMap, openSettings, form, openForm,
    closeForm, rotating, removing, adopting, releasing, openActivity, activityFocus, liveDatabaseStates, reportDatabaseState,
  ]);

  return (
    <ProjectAccessProvider cloudTargetId={target.id} project={target.displayName || target.projectId}>
      <WorkspaceContext.Provider value={value}>{children}</WorkspaceContext.Provider>
    </ProjectAccessProvider>
  );
}
