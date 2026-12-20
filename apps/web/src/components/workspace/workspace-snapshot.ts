/**
 * The workspace's poll of `GET /api/environments/{id}/workspace` (apps/web/src/workspace-snapshot-api.ts),
 * and the conditional fetch for the other lists it refreshes.
 *
 * One request per poll instead of ten. The page keeps the last answer and sends `If-None-Match` and
 * the digests of the sections it holds, so an idle poll is answered `304` with no body, and a poll
 * while work runs carries only the sections that changed: usually the one change in flight
 * (lib/workspace-wire.ts).
 */
import type {
  Deployment, EnvironmentTeardownRun, ManagedResource, OperationRecord, OwnershipChange, StructuralChange,
} from '@soldeck/core';
import { ApiError } from '@/lib/api';
import { fetchWhenFree } from '@/lib/change-queue';
import type { DeploymentSourceConfig } from '@soldeck/core';
import type { RecordsCopyStatus } from '@soldeck/db';
import { KNOWN_SECTIONS_HEADER, WIRE_SECTIONS, joinInFlight, type WireSection, type WireWorker } from '@/lib/workspace-wire';


export interface WorkspaceDeploymentHistory {
  deployments: Deployment[];
  nextCursor?: string;
  protectionNames?: Record<string, string>;
  sources: { managedResourceId: string; config: DeploymentSourceConfig; authorized?: boolean }[];
}

export interface WorkspaceSnapshot {
  managed: ManagedResource[];
  changes: StructuralChange[];
  ownershipChanges: OwnershipChange[];
  deployments: WorkspaceDeploymentHistory;
  teardowns: EnvironmentTeardownRun[];
  /** Null when the Operations could not be read: keep what is on screen. */
  operations: OperationRecord[] | null;
  /** Whether the background worker reports in; `unknown` when the server did not say. */
  worker: WireWorker['status'];
  /** The Environment's "Records copy" line; null when the server did not say. */
  recordsCopy: RecordsCopyStatus | null;
}

const WORKER_STATUSES: readonly string[] = ['fresh', 'stale', 'missing', 'unknown'];

async function errorFrom(response: Response): Promise<ApiError> {
  const data: unknown = await response.json().catch(() => null);
  const message = data && typeof data === 'object' && typeof (data as { error?: unknown }).error === 'string'
    ? (data as { error: string }).error
    : `Request failed (${response.status}). Try again.`;
  return new ApiError(message, response.status, data);
}

/**
 * A JSON list fetched with `If-None-Match`: `304` answers the copy already held. Pass the same
 * instance for every poll of one address.
 */
export class ConditionalJson<T> {
  private etag: string | null = null;
  private value: T | undefined;

  constructor(private readonly url: string) {}

  async fetch(signal?: AbortSignal): Promise<T> {
    const headers = new Headers();
    if (this.etag && this.value !== undefined) headers.set('If-None-Match', this.etag);
    const response = await fetchWhenFree(this.url, { cache: 'no-store', headers, signal });
    if (response.status === 304 && this.value !== undefined) return this.value;
    if (!response.ok) throw await errorFrom(response);
    const data: unknown = await response.json().catch(() => null);
    if (data === null) throw new ApiError('The server returned an invalid JSON response. Try again.', response.status);
    this.etag = response.headers.get('ETag');
    this.value = data as T;
    return this.value;
  }
}

type Wire = Record<WireSection, unknown>;

/** The page's snapshot from the sections as they travel, or null when they do not fit together. */
export function snapshotFromWire(wire: Wire): WorkspaceSnapshot | null {
  type Listed = { id: string; status: string };
  const join = <T>(history: unknown, inFlight: unknown) => Array.isArray(history) && Array.isArray(inFlight)
    ? joinInFlight(history as Listed[], inFlight as Listed[]) as T[] | null : null;
  const changes = join<StructuralChange>(wire.changes, wire.changesInFlight);
  const deploymentSection = wire.deployments as Omit<WorkspaceDeploymentHistory, 'deployments'> & { deployments: unknown } | null;
  const deployments = deploymentSection ? join<Deployment>(deploymentSection.deployments, wire.deploymentsInFlight) : null;
  const operations = wire.operations === null ? null : join<OperationRecord>(wire.operations, wire.operationsInFlight);
  if (!changes || !deploymentSection || !deployments || (wire.operations !== null && !operations)) return null;
  if (!Array.isArray(wire.managed) || !Array.isArray(wire.ownershipChanges) || !Array.isArray(wire.teardowns)) return null;
  return {
    managed: wire.managed as ManagedResource[],
    changes,
    ownershipChanges: wire.ownershipChanges as OwnershipChange[],
    deployments: { ...deploymentSection, deployments },
    teardowns: wire.teardowns as EnvironmentTeardownRun[],
    operations,
    // Not required: a server from before this section, or a malformed one, means "not known".
    worker: WORKER_STATUSES.includes((wire.worker as Partial<WireWorker> | undefined)?.status ?? '')
      ? (wire.worker as WireWorker).status : 'unknown',
    // Not required either: a missing or malformed section shows no line.
    recordsCopy: wire.recordsCopy && typeof wire.recordsCopy === 'object' && typeof (wire.recordsCopy as { state?: unknown }).state === 'string'
      ? wire.recordsCopy as RecordsCopyStatus : null,
  };
}

/** Polls one Environment's workspace snapshot. Keep one per page (per Environment). */
export class WorkspaceSnapshotPoller {
  private etag: string | null = null;
  private digests: Partial<Record<WireSection, string>> = {};
  private wire: Wire | null = null;
  private snapshot: WorkspaceSnapshot | null = null;

  constructor(private readonly url: string) {}

  async poll(signal?: AbortSignal): Promise<WorkspaceSnapshot> {
    const headers = new Headers();
    if (this.snapshot) {
      if (this.etag) headers.set('If-None-Match', this.etag);
      const known = WIRE_SECTIONS.filter(section => this.digests[section])
        .map(section => `${section}=${this.digests[section]}`).join(',');
      if (known) headers.set(KNOWN_SECTIONS_HEADER, known);
    }
    const response = await fetchWhenFree(this.url, { cache: 'no-store', headers, signal });
    if (response.status === 304 && this.snapshot) return this.snapshot;
    if (!response.ok) throw await errorFrom(response);
    const data = await response.json().catch(() => null) as (Partial<Wire> & { digests?: unknown }) | null;
    if (!data || typeof data !== 'object') {
      throw new ApiError('The server returned an invalid JSON response. Try again.', response.status);
    }
    const previous = this.wire;
    const wire = Object.fromEntries(WIRE_SECTIONS.map(section => [
      section, section in data ? data[section] : previous ? previous[section] : undefined,
    ])) as Wire;
    const next = snapshotFromWire(wire);
    if (!next) {
      // A section left out that this page never had, or that does not fit: ask for everything next time.
      this.reset();
      throw new ApiError('The workspace answer was incomplete. Retrying…', response.status);
    }
    const digests = data.digests && typeof data.digests === 'object' ? data.digests as Record<string, unknown> : {};
    this.digests = Object.fromEntries(WIRE_SECTIONS
      .filter(section => typeof digests[section] === 'string')
      .map(section => [section, digests[section] as string]));
    this.etag = response.headers.get('ETag');
    this.wire = wire;
    this.snapshot = next;
    return next;
  }

  reset() {
    this.etag = null;
    this.digests = {};
    this.wire = null;
    this.snapshot = null;
  }
}
