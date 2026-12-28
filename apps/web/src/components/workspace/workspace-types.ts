import type {
  AuditLogEntry, CloudAuditReport, CloudTarget, Deployment, DeploymentSourceConfig,
  Environment, EnvironmentTeardownRun, ExternalResource, ManagedResource,
  OperationRecord, OwnershipChange, StructuralChange, ProjectArchitecture, ProjectEnvironment,
} from '@soldeck/core';
import type { ReactNode } from 'react';
import type { ActivityCategory } from '@/lib/audit-labels';
import type { DatabaseDeletionBackup } from '../../../../../packages/core/src/database-deletion';
import type { ArchitectureSummary } from '@/lib/architecture-summary';
import type { InventoryCoverageSummary } from '../../../../../packages/db/src/external-resources';
import type { RecordsCopyStatus } from '../../../../../packages/db/src/environment-records';
import type {
  MapView,
  ResourceKindFilter,
  SettingsSection,
  WorkspaceScope,
  WorkspaceTabId,
} from '@/lib/workspace-urls';
import type { LiveItem, ManageableKind, ResourceKind, WorkspaceResource } from './model';

/** The workspace tabs. Defined with the URL scheme in `lib/workspace-urls.ts`. */
export type WorkspaceTab = WorkspaceTabId;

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

export interface SaveResourceResult {
  resource?: { id?: string };
  change?: { id?: string };
}

export interface ResourceFormOptions {
  /** Bound workload names to start unticked ("Remove binding" for Services or Jobs that are gone). */
  unbind?: string[];
  /** Initial settings for creating a new resource (for example from an AI agent proposal). */
  initialSpec?: Record<string, unknown>;
  /** Called after saving succeeds and returns a change id. */
  onSaved?: (changeId: string) => void | Promise<void>;
}

/** What a delete answers: the change that removes the resource, or `deleted` when it went at once. */
export interface RemoveResourceResult {
  deleted?: boolean;
  change?: { id?: string };
}

/** What may go with a delete confirmation (for example one opened from an AI agent proposal). */
export interface RemoveOptions {
  /** Shown under the dialog's title. */
  intro?: ReactNode;
  /** Called after the delete was accepted, with its answer. */
  onRemoved?: (result: RemoveResourceResult) => void | Promise<void>;
}

export interface ResourceFormState extends ResourceFormOptions {
  kind: ManageableKind;
  /** Present when editing an existing Managed Resource. */
  resource?: WorkspaceResource;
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
  /**
   * The Environment's "Records copy" line, from the poll: it follows the worker's writes while the
   * page stays open. Null until the first poll or when the server did not say. Optional only so
   * hand-built test values compile.
   */
  recordsCopy?: RecordsCopyStatus | null;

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
  saveResource: (kind: ManageableKind, spec: Record<string, unknown>) => Promise<SaveResourceResult | void>;
  /** Plans removal of a Managed Resource. Rejects with the API error. */
  /** `nameConfirmation` is the typed name (Bucket, Database); a Database also needs its backup choice. */
  removeResource: (resource: WorkspaceResource, nameConfirmation?: string, databaseBackup?: DatabaseDeletionBackup,
    turnOffDeletionProtection?: boolean) => Promise<RemoveResourceResult | void>;
  /** Tells a detail page its resource is gone, so it returns to the list. Does nothing in the workspace. */
  afterResourceRemoved: (resource: WorkspaceResource) => void;
  /** POSTs to /api/operations, tracks the Operation in the live bar. Rejects with the API error. */
  runOperation: (payload: Record<string, unknown>) => Promise<OperationRecord>;
  /** Confirms an item whose `confirmation` is set. Rejects with the API error. */
  confirmLiveItem: (item: LiveItem, confirmationText: string) => Promise<void>;
  /** Discards a structural change that waits for approval. Nothing reaches Google Cloud. Rejects with the API error. */
  discardLiveItem?: (item: LiveItem) => Promise<void>;
  /** Starts an Environment teardown. Rejects with the API error. */
  /** `turnOffDeletionProtection`: the databases with deletion protection on that the user confirmed deleting. */
  requestTeardown: (databaseBackup?: DatabaseDeletionBackup, turnOffDeletionProtection?: readonly string[]) => Promise<void>;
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
  openForm: (kind: ResourceKind, resource?: WorkspaceResource, options?: ResourceFormOptions) => void;
  closeForm: () => void;
  /** Secret shown in the Rotate sheet, or null. */
  rotating: WorkspaceResource | null;
  rotate: (resource: WorkspaceResource | null) => void;
  /** Managed Resource pending delete confirmation, or null. */
  removing: WorkspaceResource | null;
  /** What goes with the pending delete confirmation, or null. */
  removeOptions: RemoveOptions | null;
  askRemove: (resource: WorkspaceResource | null, options?: RemoveOptions) => void;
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
