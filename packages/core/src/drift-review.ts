import type { ManageableResourceType, InventoryCoverage } from './external-resources';

export type DriftReviewStatus = 'open' | 'acknowledged' | 'investigating' | 'resolved';
export type DriftKind = 'added' | 'removed' | 'changed';
export type DriftClassification = 'out_of_band' | 'soldeck_change_possible';
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export interface DiscoverySchedule {
  cloudTargetId: string;
  enabled: boolean;
  intervalMinutes: number;
  nextRunAt: string | null;
  lastEnqueuedAt: string | null;
  lastDiscoveryId: string | null;
  updatedAt: string;
  /**
   * While paused: when the schedule was last changed (paused, or its interval set while paused)
   * and by whom. Null when it was never set up.
   */
  pausedAt?: string | null;
  pausedBy?: string | null;
}

export interface UpdateDiscoveryScheduleRequest {
  enabled?: boolean;
  intervalMinutes?: number;
}

export interface DriftResourceIdentity {
  projectId: string;
  resourceType: ManageableResourceType;
  region: string;
  nativeName: string;
}

export interface DriftResourceSnapshot {
  identity: DriftResourceIdentity;
  configuration: Record<string, JsonValue>;
  evidence: Record<string, JsonValue>;
}

export interface DriftCorrelation {
  kind: 'ownership' | 'structural' | 'deployment' | 'teardown' | 'operation';
  id: string;
  resource: DriftResourceIdentity;
  status: string;
  startedAt: string;
  completedAt: string | null;
}

export interface DiscoverySnapshot {
  cloudTargetId: string;
  discoveryId: string;
  projectId: string;
  requestedAt: string;
  startedAt: string | null;
  completedAt: string;
  inventoryStatus: 'succeeded' | 'partial' | 'failed' | 'skipped';
  normalizationVersion: number;
  coverage: InventoryCoverage[];
  resources: DriftResourceSnapshot[];
  correlations: DriftCorrelation[];
}

export interface DriftScopeResult {
  resourceType: ManageableResourceType;
  scope: string;
  status: 'baseline' | 'compared' | 'unknown';
}

export interface DriftChange {
  changeKey: string;
  identity: DriftResourceIdentity;
  scope: string;
  kind: DriftKind;
  classification: DriftClassification;
  before: DriftResourceSnapshot | null;
  after: DriftResourceSnapshot | null;
  correlations: DriftCorrelation[];
}

export interface DiscoveryComparison {
  cloudTargetId: string;
  discoveryId: string;
  previousDiscoveryId: string | null;
  createdAt: string;
  scopeResults: DriftScopeResult[];
  changes: DriftChange[];
}

export interface DriftReviewItem extends DriftChange {
  id: string;
  cloudTargetId: string;
  discoveryId: string;
  observedAt: string;
  status: DriftReviewStatus;
  version: number;
  updatedAt: string;
  updatedBy: string;
  resolutionNote: string | null;
  /**
   * True when a Soldeck change that finished successfully explains this item (for example a
   * removal Soldeck applied). The sync resolves such items itself (`updatedBy` is
   * `DRIFT_AUTO_RESOLVE_ACTOR`); this flag is also computed at read time for display.
   */
  doneBySoldeck?: boolean;
  links: { consoleUrl: string; inspectHref: string | null; remediationHref: string | null };
}

/** Correlation statuses that mean the Soldeck change finished as intended. */
export const SOLDECK_CHANGE_DONE_STATUSES: readonly string[] = ['succeeded', 'completed', 'destroyed', 'adopted', 'released'];

/** See `DriftReviewItem.doneBySoldeck`. */
export function isDoneBySoldeck(change: Pick<DriftChange, 'classification' | 'correlations'>): boolean {
  return change.classification === 'soldeck_change_possible' &&
    change.correlations.some(correlation => SOLDECK_CHANGE_DONE_STATUSES.includes(correlation.status));
}

/** The actor the sync records when it resolves an item Soldeck made itself ("Soldeck (automatic sync)"). */
export const DRIFT_AUTO_RESOLVE_ACTOR = 'discovery worker';

/** Resolution note for an item Soldeck made itself. Shared by the sync and the UI. */
export const DONE_BY_SOLDECK_NOTE = 'Done by Soldeck: this was Soldeck\'s own change.';

const DONE_CORRELATION_WORDS: Record<DriftCorrelation['kind'], string> = {
  ownership: 'an ownership change',
  structural: 'a resource change',
  deployment: 'a deployment',
  teardown: 'an environment teardown',
  operation: 'an operation',
};

/** "Done by Soldeck: a deployment finished." The finished Soldeck changes that explain the item. */
export function doneBySoldeckNote(change: Pick<DriftChange, 'correlations'>): string {
  const done = change.correlations.filter(correlation => SOLDECK_CHANGE_DONE_STATUSES.includes(correlation.status));
  const words = [...new Set(done.map(correlation => DONE_CORRELATION_WORDS[correlation.kind] ?? 'a Soldeck change'))];
  if (!words.length) return DONE_BY_SOLDECK_NOTE;
  const list = words.length === 1 ? words[0] : `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`;
  return `Done by Soldeck: ${list} finished.`;
}

/** True when the sync resolved this item itself. */
export function isAutoResolvedBySoldeck(item: Pick<DriftReviewItem, 'status' | 'updatedBy'>): boolean {
  return item.status === 'resolved' && item.updatedBy === DRIFT_AUTO_RESOLVE_ACTOR;
}

export interface DriftReviewPage {
  items: DriftReviewItem[];
  nextCursor: string | null;
  latestComparison: DiscoveryComparison | null;
}

export interface DriftReviewTransitionRequest {
  expectedVersion: number;
  note?: string;
}
