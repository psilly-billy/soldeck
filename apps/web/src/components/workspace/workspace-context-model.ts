import type { Dispatch, SetStateAction } from 'react';
import {
  isTeardownFinishing, type DiscoveryPhaseStatus, type DiscoveryRun, type EnvironmentTeardownRun, type ExternalResource,
} from '@soldeck/core';
import { fetchJson } from '@/lib/api';
import { parseTimestamp } from '@/lib/time';
import type { ArchitectureSummary } from '@/lib/architecture-summary';
import type { InventoryCoverageSummary } from '../../../../../packages/db/src/external-resources';
import type { LiveItem, WorkspaceResource } from './model';
import type { LiveDatabaseState, Toast } from './workspace-types';

/** Sent by the delete and teardown dialogs, which already asked: the server deletes nothing without it. */
export const DELETE_CONFIRMED = { confirmOverrides: ['permanent_delete'] } as const;
export const FAST_POLL_MS = 2000;
export const IDLE_POLL_MS = 12000;
export const HIDDEN_POLL_MS = 30000;
export const SLOW_REFRESH_MS = 60000;
export const WAIT_ATTEMPTS = 90;

export const ACTIVE_TEARDOWN = new Set<string>(['planning', 'awaiting_confirmation', 'destroying', 'auditing', 'recovery_required']);

/**
 * The environment's resources as its pages list them. While a teardown finishes by itself, every
 * Managed Resource is already deleted in Google Cloud (only the free network is left), so they are
 * not listed, counted or flagged; resources Soldeck does not manage stay.
 */
export function withoutTornDownResources(
  resources: WorkspaceResource[], teardowns: readonly Pick<EnvironmentTeardownRun, 'status' | 'recoveryReason'>[],
): WorkspaceResource[] {
  return teardowns.some(isTeardownFinishing) ? resources.filter(resource => resource.origin !== 'managed') : resources;
}
/** Managed Resources in the order the workspace lists them. */
export const MANAGED_ORDER = ['service', 'job', 'database', 'secret', 'bucket', 'topic', 'alert'] as const;
const TERMINAL_DISCOVERY_STATUS = new Set<DiscoveryPhaseStatus>(['succeeded', 'partial', 'failed', 'skipped']);

export function isTerminalDiscoveryStatus(status: DiscoveryPhaseStatus): boolean {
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

export interface Inventory {
  resources: ExternalResource[];
  cloudTargets: { id: string; lastDiscoveredAt?: string | null }[];
  architectureSummary?: ArchitectureSummary | null;
  inventoryCoverage?: InventoryCoverageSummary | null;
}

/** Keeps the previous reference when polled data is unchanged, so idle polls do not re-render. */
export function keepIfEqual<T>(set: Dispatch<SetStateAction<T>>, next: T) {
  set(previous => (JSON.stringify(previous) === JSON.stringify(next) ? previous : next));
}

export function delay(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(new DOMException('Aborted', 'AbortError'));
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(timer); reject(new DOMException('Aborted', 'AbortError')); };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export function byNewest(a: LiveItem, b: LiveItem) {
  return (parseTimestamp(b.startedAt)?.getTime() ?? 0) - (parseTimestamp(a.startedAt)?.getTime() ?? 0);
}
