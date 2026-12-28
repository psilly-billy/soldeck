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
  type ReactNode,
} from 'react';
import type {
  AuditLogEntry,
  CloudAuditReport,
  CloudTarget,
  DiscoveryRun,
  Environment,
  ExternalResource,
  OperationRecord,
  ProjectEnvironment,
} from '@soldeck/core';
import { errorMessage, fetchJson, isAbortError, sendJson, sendWithOverrides } from '@/lib/api';
import { ProjectAccessProvider } from '@/components/project-access';
import type { DatabaseDeletionBackup } from '../../../../../packages/core/src/database-deletion';
import type { MapView, ResourceKindFilter, SettingsSection, WorkspaceLocation, WorkspaceScope } from '@/lib/workspace-urls';
import {
  RESOURCE_KINDS, isActiveChange, isActiveOwnershipChange, isLiveActive, liveItemForSync, liveItemFromAudit,
  liveItemFromChange, liveItemFromDeployment, liveItemFromOperation, liveItemFromOwnershipChange, liveItemFromTeardown,
  resourceNamesFromAudit, splitResourcesByEnvironment,
  isManageableKind,
  type LiveItem, type LivePhase, type ManageableKind, type ResourceKind, type WorkspaceResource,
} from './model';
import type {
  WorkspaceValue, WorkspaceTab, LiveDatabaseState, Toast, ResourceFormOptions, ResourceFormState, SaveResourceResult,
  ActivityFocus, ActivityFocusOptions, RemoveOptions, RemoveResourceResult,
} from './workspace-types';
import {
  ACTIVE_TEARDOWN,
  withoutTornDownResources,
  FAST_POLL_MS,
  byNewest,
  WAIT_ATTEMPTS,
  delay,
  isTerminalDiscoveryStatus,
  summarizeDiscoveryRun,
  DELETE_CONFIRMED,
  fetchDatabaseStates,
} from './workspace-context-model';
export { fetchDatabaseStates, summarizeDiscoveryRun } from './workspace-context-model';
export type {
  WorkspaceTab, SettingsFocus, DeploymentSource, Toast, ResourceFormOptions, ResourceFormState, SaveResourceResult,
  ActivityFocusOptions, ActivityFocus, LiveDatabaseState, WorkspaceValue, RemoveOptions, RemoveResourceResult,
} from './workspace-types';
import { useWorkspaceNavigation } from './use-workspace-navigation';
import { useWorkspaceData } from './use-workspace-data';
import { ACTIVE_OPERATION_STATES } from '@/lib/active-states';
import { ShownInFullProvider } from './shown-in-full';
export type { MapView, ResourceKindFilter, SettingsSection, WorkspaceLocation };

const WorkspaceContext = createContext<WorkspaceValue | null>(null);

export function useWorkspace(): WorkspaceValue {
  const value = useContext(WorkspaceContext);
  if (!value) throw new Error('useWorkspace must be used inside <WorkspaceProvider>.');
  return value;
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

  const [liveDatabaseStates, setLiveDatabaseStates] = useState<Record<string, LiveDatabaseState>>({});
  const [syncStartedAt, setSyncStartedAt] = useState<string | null>(null);
  const [auditing, setAuditing] = useState(false);
  const [toasts, setToasts] = useState<Toast[]>([]);

  const {
    tab, resourceKind, mapView, settingsFocus, setTab, setResourceKind, setMapView, openResources, openMap, openSettings,
  } = useWorkspaceNavigation({
    target, environment, scope, contextEnvParam, standalone, initialTab, initialLocation, onNavigateExternal, onReplaceExternal,
  });
  const [form, setForm] = useState<ResourceFormState | null>(null);
  const [rotating, rotate] = useState<WorkspaceResource | null>(null);
  const [removal, setRemoval] = useState<{ resource: WorkspaceResource; options: RemoveOptions | null } | null>(null);
  const removing = removal?.resource ?? null;
  const removeOptions = removal?.options ?? null;
  const askRemove = useCallback((resource: WorkspaceResource | null, options?: RemoveOptions) => {
    setRemoval(resource ? { resource, options: options ?? null } : null);
  }, []);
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

  const wantsArchitecture = tab === 'map' && mapView === 'diagram';
  const {
    ready, loadError, managed, external, architecture, architectureSummary, inventoryCoverage, architectureReady,
    architectureError, inventoryReady, inventoryError, lastSyncedAt, changes, ownershipChanges, deployments,
    deploymentHistoryCursor, deploymentProtectionNames, deploymentSources, teardowns, operations, setOperations,
    audits, setAudits, auditsReady, auditsError, auditEntries, recordsCopy,
    refreshInventory, loadInventory, loadAudits, loadSlow, refresh,
    lifetime, liveWorkRef, auditsActiveRef, auditRequestRef, syncActiveRef, operationsActiveRef, seenResources,
  } = useWorkspaceData({ target, base, targetPath, initialExternalResources, initialAuditEntries, wantsArchitecture });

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
  }, [auditNames, managed, seenResources]);

  const {
    environment: resources,
    unassigned: unassignedResources,
    all: allResources,
  } = useMemo(() => {
    const split = splitResourcesByEnvironment(managed, external, changes, target.defaultRegion, environment.id, ownershipChanges);
    return { ...split, environment: withoutTornDownResources(split.environment, teardowns) };
  }, [changes, environment.id, external, managed, ownershipChanges, target.defaultRegion, teardowns]);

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
  }, [lifetime, liveItems, loadSlow, notify, ready]);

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
  }, [lifetime, loadInventory, loadSlow, notify, refresh, syncActiveRef, target.projectId, targetPath]);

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
  }, [auditRequestRef, auditsActiveRef, lifetime, loadAudits, loadSlow, notify, refresh, setAudits, targetPath]);

  const saveResource = useCallback(async (kind: ManageableKind, spec: Record<string, unknown>) => {
    const result = await sendWithOverrides<SaveResourceResult>(`${base}/${RESOURCE_KINDS[kind].path}`, spec);
    await refresh();
    return result;
  }, [base, refresh]);

  const removeResource = useCallback(async (resource: WorkspaceResource, nameConfirmation?: string,
    databaseBackup?: DatabaseDeletionBackup, turnOffDeletionProtection = false) => {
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
            {
              databaseNameConfirmation: nameConfirmation ?? '', ...(databaseBackup ? { backup: databaseBackup } : {}),
              ...(turnOffDeletionProtection ? { turnOffDeletionProtection: true } : {}),
            },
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
    return result as RemoveResourceResult | undefined;
  }, [base, notify, onResourceRemoved, refresh]);

  const afterResourceRemoved = useCallback((resource: WorkspaceResource) => {
    onResourceRemoved?.(resource);
  }, [onResourceRemoved]);

  const runOperation = useCallback(async (payload: Record<string, unknown>) => {
    const operation = await sendWithOverrides<OperationRecord>('/api/operations', payload);
    setOperations(current => [operation, ...current.filter(item => item.id !== operation.id)]);
    if (ACTIVE_OPERATION_STATES.has(operation.status)) {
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
  }, [environment.name, liveWorkRef, notify, operationsActiveRef, refresh, setOperations]);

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

  const requestTeardown = useCallback(async (databaseBackup?: DatabaseDeletionBackup, turnOffDeletionProtection: readonly string[] = []) => {
    // An environment with databases needs the backup choice, and each database with deletion protection
    // on its own confirmation; the server refuses the teardown without them.
    await sendWithOverrides(`${base}/teardown`, {
      ...(databaseBackup ? { databaseBackup } : {}),
      ...(turnOffDeletionProtection.length ? { turnOffDeletionProtection } : {}),
      ...DELETE_CONFIRMED,
    });
    await refresh();
  }, [base, refresh]);

  const openForm = useCallback((kind: ResourceKind, resource?: WorkspaceResource, options?: ResourceFormOptions) => {
    if (!isManageableKind(kind)) return;
    setForm({
      kind,
      resource,
      ...(options?.unbind?.length ? { unbind: options.unbind } : {}),
      ...(options?.initialSpec ? { initialSpec: options.initialSpec } : {}),
      ...(options?.onSaved ? { onSaved: options.onSaved } : {}),
    });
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
    changes, ownershipChanges, deployments, deploymentHistoryCursor, deploymentProtectionNames, deploymentSources, teardowns, operations, audits, auditsReady, auditsError, auditEntries, recordsCopy,
    liveItems, activeItems, locked: lockReason !== null, lockReason,
    syncing: syncStartedAt !== null, auditing,
    refresh, sync, runAudit, saveResource, removeResource, afterResourceRemoved, runOperation, confirmLiveItem, discardLiveItem, requestTeardown, resourceName,
    toasts, notify, dismissToast,
    tab, setTab, resourceKind, setResourceKind, mapView, setMapView, settingsFocus, openResources, openMap, openSettings,
    form, openForm, closeForm, rotating, rotate, removing, removeOptions, askRemove,
    adopting, openAdopt, releasing, openRelease,
    openActivity, activityFocus, liveDatabaseStates, reportDatabaseState,
  }), [
    scope, contextEnvParam,
    target, environment, environments, protectedEnvironment, ready, loadError, resources, unassignedResources, allResources, managed, external, architecture,
    architectureReady, architectureError, architectureSummary, inventoryCoverage,
    inventoryReady, inventoryError, refreshInventory, lastSyncedAt,
    changes, ownershipChanges, deployments, deploymentHistoryCursor, deploymentProtectionNames, deploymentSources, teardowns, operations, audits, auditsReady, auditsError, auditEntries, recordsCopy, liveItems, activeItems,
    lockReason, syncStartedAt, auditing, refresh, sync, runAudit, saveResource, removeResource, afterResourceRemoved, runOperation,
    confirmLiveItem, discardLiveItem, requestTeardown, resourceName, toasts, notify, dismissToast, tab, setTab, resourceKind, setResourceKind, mapView, setMapView, settingsFocus,
    openResources, openMap, openSettings, form, openForm,
    closeForm, rotating, removing, removeOptions, askRemove, adopting, releasing, openActivity, activityFocus, liveDatabaseStates, reportDatabaseState,
  ]);

  return (
    <ProjectAccessProvider cloudTargetId={target.id} project={target.displayName || target.projectId}>
      <WorkspaceContext.Provider value={value}><ShownInFullProvider>{children}</ShownInFullProvider></WorkspaceContext.Provider>
    </ProjectAccessProvider>
  );
}
