import type { SystemResource } from './system-resources';
export interface ArchitectureNode {
  id: string;
  kind: string;
  name: string;
  region?: string;
  networkId?: string;
  subnetId?: string;
  parentId?: string;
  details?: Record<string, string | number | boolean | string[]>;
  source?: string;
  observedAt?: string;
  stale?: boolean;
  /** Set at read time when the node is one of Soldeck's own resources. Never stored. */
  system?: SystemResource;
}

export interface ArchitectureEdge {
  from: string;
  to: string;
  label: string;
  evidence: string;
}

export interface ArchitectureCoverageIssue {
  scope?: string;
  status: 'denied' | 'unavailable' | 'failed' | 'policy_restricted';
  reason?: 'api_disabled' | 'access_denied' | 'endpoint_unavailable' | 'request_failed' | 'location_policy_restricted';
  message?: string;
  remedy?: string;
}

export interface ArchitectureCoverage {
  source: string;
  status: 'complete' | 'partial' | 'denied' | 'unavailable' | 'failed' | 'policy_restricted';
  count: number;
  message?: string;
  remedy?: string;
  reason?: ArchitectureCoverageIssue['reason'];
  issues?: ArchitectureCoverageIssue[];
}

/**
 * Policy-restricted scopes are closed by GCP organisation policy rather than unread due to a
 * permissions or request failure, so they do not make a source incomplete.
 */
export function isCompleteArchitectureCoverage(entry: Pick<ArchitectureCoverage, 'status'>): boolean {
  return entry.status === 'complete' || entry.status === 'policy_restricted';
}

/**
 * A source Soldeck could not read only because its API is not enabled in the project (for example
 * GKE or Cloud DNS in a project that does not use them). That is normal, not a sync problem: such a
 * project has none of those resources. Real read failures (denied, failed) are never this.
 */
export function isApiNotEnabledCoverage(entry: Pick<ArchitectureCoverage, 'status' | 'reason' | 'issues'>): boolean {
  if (isCompleteArchitectureCoverage(entry) || entry.reason !== 'api_disabled') return false;
  return (entry.issues ?? []).every(issue => issue.reason === 'api_disabled');
}

/** A source the last sync could not fully read for a reason that needs attention. */
export function isArchitectureCoverageGap(entry: Pick<ArchitectureCoverage, 'status' | 'reason' | 'issues'>): boolean {
  return !isCompleteArchitectureCoverage(entry) && !isApiNotEnabledCoverage(entry);
}

export interface ProjectArchitecture {
  projectId: string;
  discoveredAt: string;
  nodes: ArchitectureNode[];
  edges: ArchitectureEdge[];
  coverage: ArchitectureCoverage[];
}
