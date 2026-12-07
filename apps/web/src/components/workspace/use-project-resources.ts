'use client';

/**
 * Every resource in the project, across all of its environments, for project-wide views (Map >
 * List, the Cost list). The workspace context loads only the current environment's managed
 * resources; this adds the other environments' with one project-wide request, once per visit,
 * plus their live Cloud SQL state (one request for all of them) so a database shows the same
 * status everywhere. The number of requests does not grow with environments or resources.
 *
 * Soldeck's own system resources are kept (callers group them separately with `system-resources`).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ManagedResource } from '@soldeck/core';
import type { FailedEnvironment, ProjectManagedResources } from '@/project-resources-api';
import { fetchJson } from '@/lib/api';
import { unifyResources, type WorkspaceResource } from './model';
import { fetchDatabaseStates, useWorkspace, type LiveDatabaseState } from './workspace-context';

export interface ProjectResources {
  /** Managed resources of every environment, plus every discovered external resource. */
  rows: WorkspaceResource[];
  /** Managed resources of every environment (the current one's from the workspace, others fetched). */
  managed: ManagedResource[];
  /** Environment id → name, for tagging rows. */
  environmentNames: ReadonlyMap<string, string>;
  /** Live Cloud SQL state for every database row (the context's, plus other environments'). */
  liveDatabaseStates: Readonly<Record<string, LiveDatabaseState>>;
  /** False until other environments' resources have loaded (or failed to). */
  ready: boolean;
  /** The other environments' resources could not be read at all. */
  error: string | null;
  /** Other environments that could not be read while the rest loaded. */
  failedEnvironments: ReadonlyArray<FailedEnvironment & { name: string; retrying: boolean }>;
  /** Reads every other environment again (after `error`). */
  retry: () => void;
  /** True while `retry` runs. */
  retrying: boolean;
  /** Reads one failed environment again. */
  retryEnvironment: (environmentId: string) => void;
}

function managedResourcesUrl(targetId: string, environmentIds?: readonly string[]) {
  const base = `/api/cloud-targets/${encodeURIComponent(targetId)}/managed-resources`;
  return environmentIds ? `${base}?environments=${environmentIds.map(encodeURIComponent).join(',')}` : base;
}

/** Also reads the plain list this endpoint returned before it reported per-environment failures. */
function normalize(result: ProjectManagedResources | ManagedResource[] | null): ProjectManagedResources {
  if (Array.isArray(result)) return { resources: result, failedEnvironments: [] };
  return { resources: result?.resources ?? [], failedEnvironments: result?.failedEnvironments ?? [] };
}

interface OtherManaged {
  key: string;
  resources: ManagedResource[];
  failed: FailedEnvironment[];
}

/** The environment a row belongs to, or null for a resource in no environment. */
export function environmentIdOf(row: WorkspaceResource): string | null {
  return row.managed?.environmentId ?? null;
}

export function useProjectResources(): ProjectResources {
  const {
    target, environment, environments, managed = [], external = [], changes = [], ownershipChanges, liveDatabaseStates,
    ready: contextReady,
  } = useWorkspace();
  const environmentId = environment?.id ?? null;
  const others = useMemo(
    () => (environments ?? []).filter(item => item.id !== environmentId),
    [environmentId, environments],
  );
  const othersKey = others.map(item => item.id).join(',');
  const [otherManaged, setOtherManaged] = useState<OtherManaged | null>(null);
  const [loadError, setLoadError] = useState<{ key: string; message: string } | null>(null);
  const [reload, setReload] = useState(0);
  const [retryingIds, setRetryingIds] = useState<ReadonlySet<string>>(new Set());
  const [otherDbStates, setOtherDbStates] = useState<Record<string, LiveDatabaseState>>({});

  const targetId = target?.id;
  // In environment order, as the per-environment lists were concatenated.
  const keepOthers = useCallback((resources: ManagedResource[], wanted: ReadonlySet<string>) => {
    const order = others.map(item => item.id);
    return resources.filter(resource => wanted.has(resource.environmentId))
      .sort((a, b) => order.indexOf(a.environmentId) - order.indexOf(b.environmentId));
  }, [others]);

  useEffect(() => {
    if (!others.length || !targetId) return;
    const controller = new AbortController();
    const wanted = new Set(others.map(item => item.id));
    void fetchJson<ProjectManagedResources | ManagedResource[]>(managedResourcesUrl(targetId), { signal: controller.signal }).then(raw => {
      if (controller.signal.aborted) return;
      const result = normalize(raw);
      setOtherManaged({
        key: othersKey,
        resources: keepOthers(result.resources, wanted),
        failed: result.failedEnvironments.filter(item => wanted.has(item.environmentId)),
      });
      setLoadError(null);
    }, (error: unknown) => {
      if (controller.signal.aborted) return;
      setLoadError({
        key: othersKey,
        message: error instanceof Error && error.message ? error.message : "Soldeck couldn't load this project's resources. Try again.",
      });
    });
    return () => controller.abort();
  }, [keepOthers, others, othersKey, reload, targetId]);

  const retry = useCallback(() => {
    setLoadError(null);
    setOtherManaged(null);
    setReload(value => value + 1);
  }, []);

  const retryEnvironment = useCallback((failedId: string) => {
    if (!targetId) return;
    setRetryingIds(current => new Set(current).add(failedId));
    const done = () => setRetryingIds(current => {
      const next = new Set(current);
      next.delete(failedId);
      return next;
    });
    void fetchJson<ProjectManagedResources | ManagedResource[]>(managedResourcesUrl(targetId, [failedId])).then(raw => {
      const result = normalize(raw);
      const stillFailed = result.failedEnvironments.find(item => item.environmentId === failedId);
      setOtherManaged(current => {
        if (!current || current.key !== othersKey) return current;
        const failed = current.failed.filter(item => item.environmentId !== failedId);
        if (stillFailed) return { ...current, failed: [...failed, stillFailed] };
        const loaded = keepOthers(result.resources, new Set([failedId]));
        const wanted = new Set(others.map(item => item.id));
        return { ...current, failed, resources: keepOthers([...current.resources, ...loaded], wanted) };
      });
    }, (error: unknown) => {
      const message = error instanceof Error && error.message ? error.message : "Soldeck couldn't read this environment's resources. Try again.";
      setOtherManaged(current => current && current.key === othersKey
        ? { ...current, failed: current.failed.map(item => item.environmentId === failedId ? { ...item, error: message } : item) }
        : current);
    }).finally(done);
  }, [keepOthers, others, othersKey, targetId]);

  const extraManaged = useMemo(
    () => (otherManaged?.key === othersKey ? otherManaged.resources : []),
    [otherManaged, othersKey],
  );

  const allManaged = useMemo(() => [...managed, ...extraManaged], [extraManaged, managed]);
  const rows = useMemo(
    () => unifyResources(allManaged, external, changes, target?.defaultRegion, ownershipChanges),
    [allManaged, changes, external, ownershipChanges, target?.defaultRegion],
  );

  // Live state of databases the context does not watch (other environments).
  const extraDatabases = useMemo(
    () => rows.filter(row => row.kind === 'database' && row.provisioned && row.origin === 'managed' &&
      environmentIdOf(row) !== environmentId),
    [environmentId, rows],
  );
  const extraDbKey = extraDatabases.map(row => row.id).join(',');
  const extraDatabasesRef = useRef(extraDatabases);
  extraDatabasesRef.current = extraDatabases;
  useEffect(() => {
    // Keyed by the database ids so a routine poll does not re-read every database.
    const databases = extraDatabasesRef.current;
    if (!extraDbKey || !databases.length || !targetId) return;
    const controller = new AbortController();
    void fetchDatabaseStates(targetId, databases.map(db => db.id), controller.signal).then(states => {
      if (!controller.signal.aborted && Object.keys(states).length) setOtherDbStates(current => ({ ...current, ...states }));
    });
    return () => controller.abort();
  }, [extraDbKey, targetId]);

  const environmentNames = useMemo(() => {
    const names = new Map<string, string>();
    if (environment) names.set(environment.id, environment.name);
    for (const item of environments ?? []) names.set(item.id, item.name);
    return names;
  }, [environment, environments]);

  const mergedDbStates = useMemo(() => ({ ...otherDbStates, ...(liveDatabaseStates ?? {}) }), [liveDatabaseStates, otherDbStates]);

  const error = others.length && loadError?.key === othersKey ? loadError.message : null;
  const failedEnvironments = useMemo(
    () => (otherManaged?.key === othersKey ? otherManaged.failed : []).map(item => ({
      ...item, name: environmentNames.get(item.environmentId) ?? item.environmentId, retrying: retryingIds.has(item.environmentId),
    })),
    [environmentNames, otherManaged, othersKey, retryingIds],
  );

  return {
    rows,
    managed: allManaged,
    environmentNames,
    liveDatabaseStates: mergedDbStates,
    ready: contextReady !== false && (!others.length || otherManaged?.key === othersKey || error !== null),
    error,
    failedEnvironments,
    retry,
    retrying: others.length > 0 && !error && otherManaged?.key !== othersKey && reload > 0,
    retryEnvironment,
  };
}
