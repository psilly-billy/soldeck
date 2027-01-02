'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { Copy, Pencil, Trash2 } from 'lucide-react';
import { COPY_NO_ENVIRONMENT_REASON, COPY_NO_IMAGE_REASON, COPY_SERVICE_LABEL } from '@soldeck/core';
import {
  DISCONNECTED_REASON, ResourceConfigurationSettings, ResourceDeleteAction, structuralActionReason, useStructuralMenuItems, useWorkspaceGate,
} from '@/components/resource-detail/resource-settings';
import { useProjectAccess } from '@/components/project-access';
import { useDetailResource, type DetailResourceSeed } from '@/components/resource-detail/resource-workspace';
import {
  ExternalDeleteAction, ExternalDeleteDialog, useExternalDeleteReason,
} from '@/components/workspace/external-delete-dialog';
import { RemoveResourceDialog } from '@/components/workspace/remove-resource-dialog';
import { ResourceFormSheet } from '@/components/workspace/resource-form-sheet';
import { Toaster } from '@/components/workspace/toaster';
import { useWorkspace } from '@/components/workspace/workspace-context';
import { buttonVariants } from '@/components/ui/button';
import { workspaceHref } from '@/lib/workspace-urls';
import { deleteActionLabel } from '@/components/workspace/model';
import { Panel } from '@/components/workspace/primitives';
import { WatchedResourceAlertsPanel } from '@/components/alerts/watched-resource-alerts';
import type { ServiceDetailProps, ServiceStructuralControls } from './service-detail-model';
import { CopyServiceDialog } from './copy-service-dialog';
import { ServiceDetailBody } from './service-detail-body';
export {
  type ServiceDeploymentSummary, type ServiceDetailProps, resolveServiceTab, servingSettingsNote,
} from './service-detail-model';

/**
 * The Service detail page. A Managed Service that Soldeck created runs inside the workspace
 * provider (the page mounts it), so its Settings edit it in place with the workspace resource form
 * and remove it with the workspace removal dialog: the same validation, submit path, typed
 * confirmation, permission and lock rules as the Resources tab.
 */
export function ServiceDetail(props: ServiceDetailProps) {
  if (props.workspaceSeed && props.origin === 'managed' && !props.adoption) {
    return <ManagedServiceDetail {...props} workspaceSeed={props.workspaceSeed} />;
  }
  if (props.origin === 'external') return <ExternalServiceDetail {...props} />;
  return <ServiceDetailBody {...props} structural={linkedStructuralControls(props)} />;
}

function ManagedServiceDetail(props: ServiceDetailProps & { workspaceSeed: DetailResourceSeed }) {
  const resource = useDetailResource(props.workspaceSeed);
  const { locked, lockReason, openForm, target, managed, resources } = useWorkspace();
  const gate = useWorkspaceGate();
  const { loading: accessLoading } = useProjectAccess({ cloudTargetId: target.id, project: target.displayName || target.projectId });
  const disconnected = props.disconnected;
  const structuralItems = useStructuralMenuItems(resource ?? EMPTY_RESOURCE, disconnected);
  const [copyOpen, setCopyOpen] = useState(false);
  // Copying only reads here: what it changes is saved in the other environment, whose own forms check the permissions.
  const copyReason = !props.copy ? null
    : disconnected ? DISCONNECTED_REASON
    : !props.copy.hasImage ? COPY_NO_IMAGE_REASON
      : props.copy.otherEnvironments === 0 ? COPY_NO_ENVIRONMENT_REASON : null;
  const menuItems = props.copy && props.environment
    ? [
      ...structuralItems.filter(item => !item.destructive),
      { key: 'copy', label: COPY_SERVICE_LABEL, icon: Copy, disabled: copyReason !== null, reason: copyReason, onSelect: () => setCopyOpen(true) },
      ...structuralItems.filter(item => item.destructive),
    ]
    : structuralItems;

  // `?action=edit` opens the configuration form once, on arrival, when editing is allowed.
  const actionHandled = useRef(false);
  useEffect(() => {
    // Wait for the access check: the form opens only when the Google account may change the service.
    if (actionHandled.current || !resource || (props.initialAction === 'edit' && accessLoading)) return;
    actionHandled.current = true;
    if (props.initialAction !== 'edit') return;
    if (structuralActionReason(resource, disconnected, locked, lockReason, gate, 'edit') === null) openForm('service', resource);
    try {
      const url = new URL(window.location.href);
      url.searchParams.delete('action');
      window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
    } catch {
      // Ignore synthetic test URLs that cannot be updated via replaceState.
    }
  }, [accessLoading, disconnected, gate, lockReason, locked, openForm, props.initialAction, resource]);

  if (!resource) return <ServiceDetailBody {...props} structural={linkedStructuralControls(props)} />;
  const topicSpecs = managed.flatMap(item =>
    item.resourceType === 'topic' && !item.releasedAt ? [{ ...item.spec, name: item.name }] : []);
  return (
    <ServiceDetailBody
      {...props}
      structural={{
        menuItems,
        topicSpecs,
        alertsPanel: (
          <WatchedResourceAlertsPanel
            targetType="service"
            targetName={props.serviceName}
            managed={managed}
            disconnected={disconnected}
            locked={locked}
            lockReason={lockReason}
            onAddAlert={() => openForm('alert', undefined, { initialSpec: { target: { type: 'service', name: props.serviceName } } })}
            onEditAlert={alertName => {
              const row = resources.find(item => item.kind === 'alert' && item.origin === 'managed' && item.name === alertName);
              if (row) openForm('alert', row);
            }}
          />
        ),
        settings: (
          <ResourceConfigurationSettings
            resource={resource}
            disconnected={disconnected}
            description="Image, CPU and memory, scaling, port, ingress, environment variables, and the Secrets and Databases it is bound to. Variables set outside Soldeck are kept. Changes are previewed before they are applied."
          />
        ),
        dangerZone: <ResourceDeleteAction resource={resource} disconnected={disconnected} />,
        dialogs: (
          <>
            <ResourceFormSheet />
            <RemoveResourceDialog />
            <Toaster />
            {props.copy && props.environment && (
              <CopyServiceDialog open={copyOpen} onOpenChange={setCopyOpen} sourceEnvironmentId={props.environment.id}
                serviceId={props.resourceId} serviceName={props.serviceName} />
            )}
          </>
        ),
      }}
    />
  );
}

/** A Service Soldeck did not create: "Delete service…" in the header menu opens the same deletion dialog as its Danger zone. */
function ExternalServiceDetail(props: ServiceDetailProps) {
  const { target, resourceId, serviceName, disconnected, environment, contextEnvironmentId } = props;
  const [deleteOpen, setDeleteOpen] = useState(false);
  const reason = useExternalDeleteReason('service', { cloudTargetId: target.id, project: target.displayName || target.projectId }, disconnected);
  const deleteTarget = { id: resourceId, kind: 'service' as const, name: serviceName, projectId: target.projectId };
  return (
    <ServiceDetailBody
      {...props}
      structural={{
        ...linkedStructuralControls(props),
        menuItems: [{
          key: 'delete', label: deleteActionLabel('service'), icon: Trash2, destructive: true,
          disabled: reason !== null, reason, onSelect: () => setDeleteOpen(true),
        }],
        dialogs: (
          <ExternalDeleteDialog
            target={deleteOpen ? deleteTarget : null}
            onClose={() => setDeleteOpen(false)}
            doneHref={workspaceHref(target.id, environment?.id ?? contextEnvironmentId ?? null, { tab: 'resources', kind: 'service' })}
          />
        ),
      }}
    />
  );
}

/** Placeholder for the hook while the resource is gone; `useStructuralMenuItems` returns no items for it. */
const EMPTY_RESOURCE = { origin: 'external', adopted: false, kind: 'service' } as unknown as Parameters<typeof useStructuralMenuItems>[0];

/**
 * Without the workspace provider (an adopted or external Service, or a load that failed): Edit
 * and Delete open the workspace Resources tab, where the same form and removal dialog run.
 */
function linkedStructuralControls({
  origin, adoption, environment, target, resourceId, serviceName, disconnected, contextEnvironmentId,
}: ServiceDetailProps): ServiceStructuralControls {
  // A Service Soldeck did not create: it can be deleted in Google Cloud from here (an adopted one is released first).
  if (origin === 'external') {
    return {
      menuItems: [], settings: null,
      dangerZone: (
        <ExternalDeleteAction
          target={{ id: resourceId, kind: 'service', name: serviceName, projectId: target.projectId }}
          access={{ cloudTargetId: target.id, project: target.displayName || target.projectId }}
          disconnected={disconnected}
          doneHref={workspaceHref(target.id, environment?.id ?? contextEnvironmentId ?? null, { tab: 'resources', kind: 'service' })}
        />
      ),
    };
  }
  if (origin !== 'managed' || adoption || !environment) return { menuItems: [], settings: null, dangerZone: null };
  const editHref = workspaceHref(target.id, environment.id, {
    tab: 'resources', kind: 'service', query: { resource: resourceId, action: 'edit' },
  });
  const deleteHref = workspaceHref(target.id, environment.id, {
    tab: 'resources', kind: 'service', query: { resource: resourceId, action: 'delete' },
  });
  return {
    menuItems: [
      { key: 'edit', label: 'Edit configuration', icon: Pencil, href: editHref },
      { key: 'delete', label: deleteActionLabel('service'), icon: Trash2, href: deleteHref, destructive: true },
    ],
    settings: (
      <Panel className="flex flex-wrap items-center justify-between gap-4 p-5">
        <div className="grid gap-1">
          <h2 className="text-sm font-semibold text-foreground">Configuration</h2>
          <p className="text-xs text-muted-foreground">
            Edit this Managed Service&apos;s settings in the <span className="font-mono text-foreground">{environment.name}</span> workspace.
          </p>
        </div>
        <Link href={editHref} className={buttonVariants({ variant: 'outline', size: 'sm' })}>
          <Pencil className="size-3.5" aria-hidden="true" />
          Edit configuration
        </Link>
      </Panel>
    ),
    dangerZone: (
      <Panel className="flex flex-wrap items-center justify-between gap-4 border-destructive/30 p-5">
        <div className="grid gap-1">
          <h3 className="text-sm font-semibold text-foreground">Delete service</h3>
          <p className="text-xs text-muted-foreground">
            Remove this Managed Service from the <span className="font-mono text-foreground">{environment.name}</span> workspace.
          </p>
        </div>
        <Link href={deleteHref} className={buttonVariants({ variant: 'destructive', size: 'sm' })}>
          <Trash2 className="size-3.5" aria-hidden="true" />
          {deleteActionLabel('service')}
        </Link>
      </Panel>
    ),
  };
}
