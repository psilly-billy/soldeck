'use client';

/**
 * Settings and danger zone of a detail page whose resource is edited through the workspace's
 * resource form and removed through `RemoveResourceDialog` (Database, Secret, Managed Service). The enabling rules
 * are the ones the Resources tab row menu uses: only a Managed, non-adopted resource can be edited
 * or removed, and neither while a structural change touches it or the Environment is locked.
 * Edit and Delete are disabled only when the signed-in Google account lacks the GCP permission.
 */
import { Pencil, Trash2 } from 'lucide-react';
import type { ReactNode } from 'react';
import { useProjectAccess } from '@/components/project-access';
import { Button } from '@/components/ui/button';
import { deleteActionLabel, RESOURCE_KINDS, type ResourceKind, type WorkspaceResource } from '@/components/workspace/model';
import { DELETE_PERMISSION, deletePermissions, UPDATE_PERMISSION } from '@/components/workspace/resource-permissions';
import { useWorkspace } from '@/components/workspace/workspace-context';
import type { ResourceDetailMenuItem } from './resource-detail-layout';

/** Why structural edits (Edit, Delete) are unavailable right now, or null. Same text as the row menu. */
export function structuralReasonFor(
  resource: WorkspaceResource,
  locked: boolean,
  lockReason: string | null,
): string | null {
  return resource.busy
    ? `A change to this ${RESOURCE_KINDS[resource.kind].label} is in progress.`
    : locked ? (lockReason ?? 'Changes are paused.') : null;
}

/** Only a Managed resource that Soldeck created (not adopted) is edited and removed here. */
export function canEditResource(resource: WorkspaceResource): boolean {
  return resource.origin === 'managed' && !resource.adopted;
}

/** Delete is offered for what Soldeck created and for what it only found; an adopted Service is released first. */
export function canDeleteResource(resource: WorkspaceResource): boolean {
  return canEditResource(resource) || resource.origin !== 'managed';
}

export const DISCONNECTED_REASON = 'Reconnect this project to change its resources.';

/** `useProjectAccess().gate`: the "doesn't have <permission>" sentence, or null. */
export type PermissionGate = (permission: string | readonly string[]) => string | null;

/**
 * Why Edit (or Delete) is unavailable on a detail page, or null. The one rule the Settings buttons
 * and the header "⋯" items share, so moving an action between them cannot loosen its gate.
 * Disconnected first, then a change in progress or a lock (definite reasons), then the missing GCP
 * permission ("Checking…" until the account check answers).
 */
export function structuralActionReason(
  resource: WorkspaceResource,
  disconnected: boolean,
  locked: boolean,
  lockReason: string | null,
  gate: PermissionGate,
  action: 'edit' | 'delete' = 'edit',
  /**
   * Delete only: every Managed Resource of the environment. Removing the last database Soldeck
   * created there also needs the network cleanup permission (see `deletePermissions`).
   */
  managed?: Parameters<typeof deletePermissions>[1],
): string | null {
  if (disconnected) return DISCONNECTED_REASON;
  const permission = action === 'edit' ? UPDATE_PERMISSION[resource.kind] : DELETE_PERMISSION[resource.kind];
  // A resource Soldeck did not create is deleted in Google Cloud directly: only the permission can block it.
  if (action === 'delete' && resource.origin !== 'managed') return gate(DELETE_PERMISSION[resource.kind]);
  if (action === 'delete' && managed) return structuralReasonFor(resource, locked, lockReason) ?? gate(deletePermissions(resource, managed));
  return structuralReasonFor(resource, locked, lockReason) ?? (permission ? gate(permission) : null);
}

/** The permission gate for the workspace's project (works with or without a `ProjectAccessProvider`). */
export function useWorkspaceGate(): PermissionGate {
  const { target } = useWorkspace();
  return useProjectAccess({ cloudTargetId: target.id, project: target.displayName || target.projectId }).gate;
}

/**
 * "Edit configuration" and "Delete …" for the header "⋯" menu. Same handlers and gates as
 * `ResourceConfigurationSettings` and `ResourceDeleteAction`: the workspace resource form (with its
 * validation and submit path) and `RemoveResourceDialog` (with its typed confirmation). A resource
 * Soldeck did not create gets Delete only; an adopted Service gets neither.
 */
export function useStructuralMenuItems(resource: WorkspaceResource, disconnected = false): ResourceDetailMenuItem[] {
  const { locked, lockReason, openForm, askRemove, managed } = useWorkspace();
  const gate = useWorkspaceGate();
  if (!canDeleteResource(resource)) return [];
  const { label } = RESOURCE_KINDS[resource.kind];
  if (resource.origin !== 'managed') {
    const reason = structuralActionReason(resource, disconnected, locked, lockReason, gate, 'delete');
    return [{
      key: 'delete', label: deleteActionLabel(resource.kind), icon: Trash2, destructive: true,
      disabled: reason !== null, reason, onSelect: () => askRemove(resource),
    }];
  }
  const editReason = structuralActionReason(resource, disconnected, locked, lockReason, gate, 'edit');
  const deleteReason = structuralActionReason(resource, disconnected, locked, lockReason, gate, 'delete', managed);
  return [
    {
      key: 'edit',
      label: 'Edit configuration',
      icon: Pencil,
      disabled: editReason !== null,
      reason: editReason,
      onSelect: () => openForm(resource.kind, resource),
    },
    {
      key: 'delete',
      label: deleteActionLabel(resource.kind),
      icon: Trash2,
      destructive: true,
      disabled: deleteReason !== null,
      reason: deleteReason,
      onSelect: () => askRemove(resource),
    },
  ];
}

function Reason({ children }: { children: ReactNode }) {
  return <p className="text-xs leading-relaxed text-muted-foreground">{children}</p>;
}

/** "Edit configuration": opens the workspace resource form for this resource. */
export function ResourceConfigurationSettings({ resource, description, disconnected = false }: {
  resource: WorkspaceResource;
  description: ReactNode;
  disconnected?: boolean;
}) {
  const { locked, lockReason, openForm } = useWorkspace();
  const gate = useWorkspaceGate();
  if (!canEditResource(resource)) return null;
  const reason = structuralActionReason(resource, disconnected, locked, lockReason, gate, 'edit');
  return (
    <section aria-labelledby="resource-configuration" className="grid gap-3 rounded-2xl border border-border bg-card p-4 sm:p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="grid min-w-0 gap-1">
          <h2 id="resource-configuration" className="text-sm font-semibold text-foreground">Configuration</h2>
          <div className="text-[13px] leading-relaxed text-muted-foreground">{description}</div>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={reason !== null}
          onClick={() => openForm(resource.kind, resource)}
        >
          <Pencil className="size-3.5" aria-hidden="true" />
          Edit configuration
        </Button>
      </div>
      {reason && <Reason>{reason}</Reason>}
    </section>
  );
}

/** "Delete …": opens `RemoveResourceDialog`, which holds the typed confirmation. */
export function ResourceDeleteAction({ resource, disconnected = false }: {
  resource: WorkspaceResource;
  disconnected?: boolean;
}) {
  const { locked, lockReason, askRemove, managed } = useWorkspace();
  const gate = useWorkspaceGate();
  if (!canDeleteResource(resource)) return null;
  const { label } = RESOURCE_KINDS[resource.kind];
  const external = resource.origin !== 'managed';
  const reason = structuralActionReason(resource, disconnected, locked, lockReason, gate, 'delete', managed);
  return (
    <div className="grid gap-3 rounded-2xl border border-destructive/25 bg-destructive/[0.03] p-4 sm:p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="grid min-w-0 gap-1">
          <h3 className="text-sm font-medium text-foreground">
            Delete {label.toLowerCase()}{external ? ' from Google Cloud' : ''}
          </h3>
          <p className="text-[13px] leading-relaxed text-muted-foreground">
            {external
              ? `Soldeck didn't create this ${label.toLowerCase()}. Deleting it removes it from Google Cloud. Soldeck asks you to confirm first.`
              : 'Soldeck prepares a preview of the removal and asks you to confirm before anything is destroyed.'}
          </p>
        </div>
        <Button
          type="button"
          variant="destructive"
          size="sm"
          disabled={reason !== null}
          onClick={() => askRemove(resource)}
        >
          <Trash2 className="size-3.5" aria-hidden="true" />
          {deleteActionLabel(resource.kind)}
        </Button>
      </div>
      {reason && <Reason>{reason}</Reason>}
    </div>
  );
}
