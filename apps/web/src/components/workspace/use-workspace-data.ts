'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AuditLogEntry,
  AuditLogPage,
  CloudAuditReport,
  CloudTarget,
  Deployment,
  EnvironmentTeardownRun,
  ExternalResource,
  ManagedResource,
  OperationRecord,
  OwnershipChange,
  StructuralChange,
  ProjectArchitecture,
} from '@soldeck/core';
import { errorMessage, fetchJson, isAbortError } from '@/lib/api';
import type { ArchitectureSummary } from '@/lib/architecture-summary';
import type { InventoryCoverageSummary } from '../../../../../packages/db/src/external-resources';
import { ConditionalJson, WorkspaceSnapshotPoller } from './workspace-snapshot';
import { isActiveChange, isActiveOwnershipChange, type ResourceKind } from './model';
import type { DeploymentSource } from './workspace-types';
import {
  type Inventory,
  keepIfEqual,
  IDLE_POLL_MS,
  MANAGED_ORDER,
  ACTIVE_TEARDOWN,
  SLOW_REFRESH_MS,
  HIDDEN_POLL_MS,
  FAST_POLL_MS,
} from './workspace-context-model';
import { ACTIVE_DEPLOYMENT_STATES, ACTIVE_OPERATION_STATES } from '@/lib/active-states';
import { useReportWorkerStatus, type WorkerStatus } from '../worker-status';
import type { RecordsCopyStatus } from '@soldeck/db';

/**
 * Everything the workspace reads, kept fresh by one poll loop: the snapshot of Managed Resources and
 * work in flight, and the slow sources (found resources, cost scans, Audit Log tail). The architecture
 * map is read only while `wantsArchitecture` is true.
 */
export function useWorkspaceData({ target, base, targetPath, initialExternalResources, initialAuditEntries, wantsArchitecture }: {
  target: CloudTarget;
  base: string;
  targetPath: string;
  initialExternalResources: ExternalResource[];
  initialAuditEntries: AuditLogEntry[];
  wantsArchitecture: boolean;
}) {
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
  const [workerStatus, setWorkerStatus] = useState<WorkerStatus>();
  const [recordsCopy, setRecordsCopy] = useState<RecordsCopyStatus | null>(null);
  // The poll carries the worker's status: the app shell then needs no health read of its own.
  // `unknown` leaves the shell's own read in charge.
  useReportWorkerStatus(workerStatus === 'unknown' ? undefined : workerStatus);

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
      // The order the workspace lists managed kinds: Services, Jobs, Databases, Secrets, Buckets, Topics, Alerts.
      const nextManaged = MANAGED_ORDER.flatMap(kind => snapshot.managed.filter(
        (resource): resource is ManagedResource & { resourceType: typeof kind } => resource.resourceType === kind));
      for (const resource of nextManaged) {
        seenResources.current.set(resource.id, { name: resource.name, kind: resource.resourceType });
      }
      keepIfEqual<ManagedResource[]>(setManaged, nextManaged);
      keepIfEqual(setChanges, nextChanges);
      keepIfEqual(setOwnershipChanges, nextOwnership);
      keepIfEqual(setDeployments, history.deployments);
      setDeploymentHistoryCursor(history.nextCursor);
      keepIfEqual(setDeploymentProtectionNames, history.protectionNames ?? {});
      keepIfEqual(setDeploymentSources, history.sources);
      keepIfEqual(setTeardowns, nextTeardowns);
      setWorkerStatus(snapshot.worker);
      keepIfEqual(setRecordsCopy, snapshot.recordsCopy);
      // The server sends this project's newest Operations; null when they could not be read (keep what is shown).
      const targetOperations = snapshot.operations
        ?.filter(operation => operation.cloudTargetId === target.id).slice(0, 40);
      if (targetOperations) {
        keepIfEqual(setOperations, targetOperations);
        operationsActiveRef.current = targetOperations.some(operation => ACTIVE_OPERATION_STATES.has(operation.status));
      }
      // Decide the next poll delay from fresh data, before React re-renders.
      liveWorkRef.current =
        nextChanges.some(isActiveChange) ||
        nextOwnership.some(isActiveOwnershipChange) ||
        nextTeardowns.some(run => ACTIVE_TEARDOWN.has(run.status)) ||
        history.deployments.some(deployment => ACTIVE_DEPLOYMENT_STATES.has(deployment.status)) ||
        operationsActiveRef.current;
      setLoadError('');
      setReady(true);
    } catch (error) {
      if (signal.aborted || isAbortError(error)) return;
      setLoadError(errorMessage(error, 'Could not load this workspace. Retrying…'));
      // A failed poll brings no worker status: the app shell reads it itself until a poll works again.
      setWorkerStatus(undefined);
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

  return {
    ready, loadError, managed, external, architecture, architectureSummary, inventoryCoverage, architectureReady,
    architectureError, inventoryReady, inventoryError, lastSyncedAt, changes, ownershipChanges, deployments,
    deploymentHistoryCursor, deploymentProtectionNames, deploymentSources, teardowns, operations, setOperations,
    audits, setAudits, auditsReady, auditsError, auditEntries, recordsCopy,
    refreshInventory, loadInventory, loadAudits, loadSlow, refresh,
    lifetime, liveWorkRef, auditsActiveRef, auditRequestRef, syncActiveRef, operationsActiveRef, seenResources,
  };
}
