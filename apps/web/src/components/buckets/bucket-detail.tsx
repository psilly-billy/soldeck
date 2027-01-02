'use client';

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { FolderOpen, Pencil, Trash2 } from 'lucide-react';
import type { BucketDetail, BucketObservation } from '@soldeck/core';
import { DetailEmptyState } from '@/components/resource-detail/detail-states';
import { SETTINGS_TAB, resolveDetailTab } from '@/components/resource-detail/detail-tabs';
import { ResourceDetailLayout, type ResourceDetailMenuItem } from '@/components/resource-detail/resource-detail-layout';
import { ResourceConfigurationSettings, structuralActionReason, useWorkspaceGate } from '@/components/resource-detail/resource-settings';
import { deleteActionLabel } from '@/components/workspace/model';
import { RemoveResourceDialog } from '@/components/workspace/remove-resource-dialog';
import { useProjectAccess } from '@/components/project-access';
import { useDetailResource, type DetailResourceSeed } from '@/components/resource-detail/resource-workspace';
import { buttonVariants } from '@/components/ui/button';
import { Sensitive, SensitiveProjectText } from '@/components/sensitive';
import { InlineAlert, Panel } from '@/components/workspace/primitives';
import { ResourceFormSheet } from '@/components/workspace/resource-form-sheet';
import { Toaster } from '@/components/workspace/toaster';
import { useWorkspace } from '@/components/workspace/workspace-context';
import { SYSTEM_GROUP_TITLE, SystemBadge } from '@/components/workspace/system-resources';
import { statusFromBucket } from '@/components/workspace/resource-status';
import { errorMessage, fetchJson, isAbortError } from '@/lib/api';
import { projectHref, workspaceHref } from '@/lib/workspace-urls';
import { BUCKET_REMOVE_CONFIRMATION_ID, BucketDangerZone } from './bucket-danger-zone';
import { BucketObservationPanel } from './bucket-observation';

interface BucketDetailViewProps {
  initialDetail: BucketDetail;
  initialTab?: string | null;
  contextEnvironmentId?: string | null;
  /** Set when the page mounted the workspace provider (a Managed Bucket): Settings edit it in place. */
  workspaceSeed?: DetailResourceSeed;
}

interface BucketStructuralControls {
  editItem: ResourceDetailMenuItem;
  /** Opens the workspace's removal dialog, the same one the Resources tab row opens. */
  openDelete: () => void;
  settings: ReactNode;
  dialogs: ReactNode;
}

/**
 * The Bucket detail page. A Managed Bucket runs inside the workspace provider (the page mounts it),
 * so its Settings edit it in place with the workspace resource form, the same validation, risk
 * confirmations, lock rules and plan/apply as a Managed Service. External buckets are read-only
 * here. A bucket that is part of Soldeck can still be changed or deleted: the server asks
 * "Are you sure?" first.
 */
export function BucketDetailView(props: BucketDetailViewProps) {
  if (props.workspaceSeed && props.initialDetail.origin === 'managed') {
    return <ManagedBucketDetail {...props} workspaceSeed={props.workspaceSeed} />;
  }
  return <BucketDetailBody {...props} structural={null} />;
}

function ManagedBucketDetail(props: BucketDetailViewProps & { workspaceSeed: DetailResourceSeed }) {
  const resource = useDetailResource(props.workspaceSeed);
  const { locked, lockReason, openForm, askRemove } = useWorkspace();
  const gate = useWorkspaceGate();
  if (!resource) return <BucketDetailBody {...props} structural={null} />;
  const disconnected = props.initialDetail.disconnected;
  const reason = structuralActionReason(resource, disconnected, locked, lockReason, gate, 'edit');
  return (
    <BucketDetailBody
      {...props}
      structural={{
        editItem: {
          key: 'edit', label: 'Edit configuration', icon: Pencil, disabled: reason !== null, reason,
          onSelect: () => openForm('bucket', resource),
        },
        openDelete: () => askRemove(resource),
        settings: (
          <ResourceConfigurationSettings
            resource={resource}
            disconnected={disconnected}
            description="Storage class, labels, object versioning, public access prevention, lifecycle rules and the Services and Jobs bound to it. Soldeck previews the change and applies it, the same as for a Service; it never recreates the bucket."
          />
        ),
        dialogs: (
          <>
            <ResourceFormSheet />
            <RemoveResourceDialog />
            <Toaster />
          </>
        ),
      }}
    />
  );
}

/** Why a bucket's configuration can't be edited here, or null when it can. */
export function bucketReadOnlyReason(detail: BucketDetail): string | null {
  if (detail.origin === 'external') {
    return 'This bucket is Existing in GCP: Soldeck did not create it, so its configuration is read-only here. Change it in the GCP Console, where it is managed.';
  }
  return null;
}

function BucketDetailBody({
  initialDetail,
  initialTab,
  contextEnvironmentId,
  structural,
}: BucketDetailViewProps & { structural: BucketStructuralControls | null }) {
  const [detail, setDetail] = useState<BucketDetail>(initialDetail);
  const { gate } = useProjectAccess({
    cloudTargetId: initialDetail.target.id,
    project: initialDetail.target.displayName || initialDetail.target.projectId,
  });
  // Why the bucket cannot be deleted: the Google account's permission first, then the server's reason.
  const deleteReason = gate('storage.buckets.delete')
    ?? (detail.capability.canDelete ? null : detail.capability.reason ?? "You can't delete this bucket.");
  const [observation, setObservation] = useState<BucketObservation | null>(null);
  const [loading, setLoading] = useState(initialDetail.provisioned && !initialDetail.disconnected);
  const [obsError, setObsError] = useState('');

  const controllerRef = useRef<AbortController | null>(null);
  const generationRef = useRef(0);

  const baseEndpoint = `/api/buckets/${encodeURIComponent(detail.origin)}/${encodeURIComponent(detail.resourceId)}`;

  const loadObservation = useCallback(async () => {
    if (!detail.provisioned || detail.disconnected) {
      setLoading(false);
      return;
    }
    const generation = ++generationRef.current;
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    setLoading(true);
    setObsError('');
    try {
      const next = await fetchJson<BucketObservation>(`${baseEndpoint}/observe`, { signal: controller.signal });
      if (controller.signal.aborted || generation !== generationRef.current) return;
      setObservation(next);
    } catch (err) {
      if (!controller.signal.aborted && !isAbortError(err) && generation === generationRef.current) {
        setObsError(errorMessage(err, 'Could not observe bucket in GCP.'));
      }
    } finally {
      if (!controller.signal.aborted && generation === generationRef.current) {
        setLoading(false);
      }
    }
  }, [baseEndpoint, detail.disconnected, detail.provisioned]);

  const refreshAll = useCallback(async () => {
    try {
      const updated = await fetchJson<BucketDetail>(baseEndpoint);
      setDetail(updated);
    } catch {
      // Retain existing detail context if deleted or temporarily unreachable.
    }
    await loadObservation();
  }, [baseEndpoint, loadObservation]);

  useEffect(() => {
    void loadObservation();
    return () => {
      controllerRef.current?.abort();
    };
  }, [loadObservation]);

  const [tab, setTab] = useState(() => resolveDetailTab('bucket', initialTab).tab);
  const live = detail.provisioned && !detail.disconnected;

  // "Delete bucket…" in the header menu opens the confirmation itself: the deletion dialog for a
  // bucket Soldeck did not create, the workspace's removal dialog for one it created. Only without
  // the workspace (it failed to load) does it lead to the Danger zone's typed confirmation, focused.
  const [externalDeleteOpen, setExternalDeleteOpen] = useState(false);
  function openDelete() {
    if (detail.origin === 'external') {
      // The dialog lives in the Danger zone, which also shows the deletion's progress once accepted.
      setTab(SETTINGS_TAB);
      setExternalDeleteOpen(true);
      return;
    }
    if (structural) {
      structural.openDelete();
      return;
    }
    setTab(SETTINGS_TAB);
    requestAnimationFrame(() => {
      document.getElementById('resource-danger-zone')?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
      document.getElementById(BUCKET_REMOVE_CONFIRMATION_ID)?.focus();
    });
  }

  const editHref = detail.origin === 'managed' && detail.environment
    ? workspaceHref(detail.target.id, detail.environment.id, {
      tab: 'resources',
      kind: 'bucket',
      query: { resource: detail.resourceId, action: 'edit' },
    })
    : null;

  const system = detail.system ?? null;
  // An external bucket is listed under the project Map's "Not in any environment" view (Soldeck's own
  // buckets in its "Soldeck system" group there), not on an environment's Resources tab.
  const projectCrumbHref = detail.origin === 'external'
    ? projectHref(detail.target.id, { tab: 'map', view: 'unassigned', env: contextEnvironmentId ?? undefined })
    : null;

  const menuItems: ResourceDetailMenuItem[] = [
    ...(structural ? [structural.editItem]
      : editHref ? [{ key: 'edit', label: 'Edit configuration', icon: Pencil, href: editHref }] : []),
    { key: 'permissions', label: 'Permissions in GCP Console', href: detail.consoleUrls.permissions, external: true },
    { key: 'lifecycle', label: 'Lifecycle rules in GCP Console', href: detail.consoleUrls.lifecycle, external: true },
    {
      key: 'delete',
      label: deleteActionLabel('bucket'),
      icon: Trash2,
      destructive: true,
      disabled: deleteReason !== null,
      reason: deleteReason,
      onSelect: openDelete,
    },
  ];

  const neverCreated = !detail.provisioned && detail.lastKnownStatus === 'failed';
  const unavailable = detail.disconnected || !detail.provisioned ? (
    <DetailEmptyState
      title={detail.disconnected ? 'Live data is turned off' : neverCreated ? 'Not created in Google Cloud' : 'Not provisioned in GCP yet'}
      cause={detail.disconnected
        ? 'Live GCP observation and bucket changes are turned off while this project is disconnected.'
        : neverCreated
          ? 'The change that would create this bucket failed, so there is nothing to show. Open Activity to see why, then edit it and try again, or delete it.'
          : 'This Managed bucket has not finished provisioning in GCP, so live metadata is not available yet.'}
    />
  ) : undefined;

  const readOnlyReason = bucketReadOnlyReason(detail);
  const settings = structural ? structural.settings : readOnlyReason ? (
    <Panel className="grid gap-1 p-5">
      <h2 className="text-sm font-semibold text-foreground">Configuration</h2>
      <p className="text-xs leading-relaxed text-muted-foreground">{readOnlyReason}</p>
    </Panel>
  ) : editHref && detail.environment ? (
    <Panel className="flex flex-wrap items-center justify-between gap-4 p-5">
      <div className="grid gap-1">
        <h2 className="text-sm font-semibold text-foreground">Configuration</h2>
        <p className="text-xs text-muted-foreground">
          Edit this Managed Bucket&apos;s settings in the <span className="font-mono text-foreground">{detail.environment.name}</span> workspace.
        </p>
      </div>
      <Link href={editHref} className={buttonVariants({ variant: 'outline', size: 'sm' })}>
        <Pencil className="size-3.5" aria-hidden="true" />
        Edit configuration
      </Link>
    </Panel>
  ) : undefined;

  return (
    <ResourceDetailLayout
      kind="bucket"
      name={detail.bucketName}
      origin={detail.origin}
      project={{ id: detail.target.id, projectId: detail.target.projectId }}
      environment={detail.environment ? { id: detail.environment.id, name: detail.environment.name } : null}
      contextEnvironmentId={detail.environment ? null : contextEnvironmentId}
      projectCrumbHref={projectCrumbHref}
      originBadge={system ? <SystemBadge reason={system.reason} label={system.label} /> : undefined}
      notices={system ? (
        <InlineAlert tone="warning" title={system.role === 'former_state_bucket' ? system.label : `${SYSTEM_GROUP_TITLE}: used by Soldeck`}>
          {system.reason}
        </InlineAlert>
      ) : undefined}
      status={statusFromBucket({ status: detail.lastKnownStatus, provisioned: detail.provisioned })}
      meta={(
        <span>
          Project <span className="font-mono text-foreground"><Sensitive value={detail.target.projectId} what="project ID" kind="project-id" /></span>
          {detail.target.displayName ? <> (<SensitiveProjectText text={detail.target.displayName} projectId={detail.target.projectId} />)</> : ''}
        </span>
      )}
      consoleUrl={detail.consoleUrls.browser}
      primaryAction={{
        key: 'browse',
        label: 'Browse objects',
        icon: FolderOpen,
        variant: 'outline',
        href: detail.consoleUrls.browser,
        external: true,
      }}
      onRefresh={() => void refreshAll()}
      refreshing={live && loading}
      menuItems={menuItems}
      unavailable={unavailable}
      overview={(
        <BucketObservationPanel
          observation={observation}
          loading={loading}
          error={obsError}
          onRetry={() => void loadObservation()}
        />
      )}
      settings={settings}
      dangerZone={(
        <BucketDangerZone
          detail={detail}
          observation={observation}
          observationError={obsError}
          onMutated={() => { void refreshAll(); }}
          deleteReason={deleteReason}
          externalDialog={{ open: externalDeleteOpen, setOpen: setExternalDeleteOpen }}
        />
      )}
      tab={tab}
      onTabChange={setTab}
      initialTab={initialTab}
      className="mx-auto max-w-6xl"
    >
      {structural?.dialogs}
    </ResourceDetailLayout>
  );
}
