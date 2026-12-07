'use client';

/**
 * Bound workloads of a data resource (database, secret, bucket), with removed Services and Jobs
 * shown as "name (removed)" and one "Remove binding" action. The action opens the normal Edit
 * sheet with the removed names already unticked, so it has the same review, confirmation and
 * role checks as any other edit. No separate endpoint.
 */
import { Unlink } from 'lucide-react';
import { cn } from 'cn';
import { useProjectAccess } from '@/components/project-access';
import { GatedButton } from '@/components/ui/gated-button';
import { boundWorkloadLabel, boundWorkloadNames, removedBoundWorkloads, resolveBoundWorkloads, type BoundWorkload } from './bound-workloads-model';
import type { WorkspaceResource } from './model';
import { UPDATE_PERMISSION, gateOptional } from './resource-permissions';
import { useWorkspace } from './workspace-context';

/** Resolves the bound workloads of `resource` against the workspace's current Managed Resources. */
export function useBoundWorkloads(resource: WorkspaceResource): BoundWorkload[] {
  const { managed } = useWorkspace();
  return resolveBoundWorkloads(boundWorkloadNames(resource.managed?.spec), managed ?? []);
}

/** Why "Remove binding" (an edit) is blocked for this resource, or null. */
export function useEditReason(resource: WorkspaceResource): string | null {
  const { locked, lockReason } = useWorkspace();
  const { gate } = useProjectAccess();
  const denied = gateOptional(gate, UPDATE_PERMISSION[resource.kind]);
  if (denied) return denied;
  if (resource.busy) return 'A change to this resource is in progress.';
  if (locked) return lockReason ?? 'Changes are paused.';
  return null;
}

/** Inline list: `web, demo-test-web (removed)`. Removed names are muted and marked. */
export function BoundWorkloadNames({ workloads, className }: { workloads: readonly BoundWorkload[]; className?: string }) {
  return (
    <span className={cn('break-words', className)}>
      {workloads.map((workload, index) => (
        <span key={workload.name}>
          {index > 0 && ', '}
          {workload.removed ? (
            <span className="text-warning" title={`${workload.name} no longer exists in this environment.`} data-bound-removed="">
              {boundWorkloadLabel(workload)}
            </span>
          ) : workload.name}
        </span>
      ))}
    </span>
  );
}

/**
 * "Remove binding" for every bound workload that no longer exists. Renders nothing when all
 * bound workloads exist or the resource is not one Soldeck manages.
 */
export function RemoveBindingButton({ resource, workloads, size = 'xs' }: {
  resource: WorkspaceResource;
  workloads: readonly BoundWorkload[];
  size?: 'xs' | 'sm';
}) {
  const { openForm } = useWorkspace();
  const reason = useEditReason(resource);
  const removed = removedBoundWorkloads(workloads);
  if (removed.length === 0 || resource.origin !== 'managed' || resource.adopted) return null;
  return (
    <GatedButton
      type="button"
      variant="outline"
      size={size}
      reason={reason}
      aria-label={`Remove binding to ${removed.join(', ')} from ${resource.name}`}
      onClick={() => openForm(resource.kind, resource, { unbind: removed })}
    >
      <Unlink className="size-3.5" aria-hidden="true" />
      Remove binding
    </GatedButton>
  );
}

/** The "Bound workloads" block of a detail page. */
export function BoundWorkloadsFact({ resource, emptyText }: { resource: WorkspaceResource; emptyText?: string }) {
  const workloads = useBoundWorkloads(resource);
  return (
    <div className="border-t border-border pt-3" data-bound-workloads="">
      <span className="block text-xs text-muted-foreground">Bound workloads</span>
      {workloads.length > 0 ? (
        <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-1.5">
          <BoundWorkloadNames workloads={workloads} className="font-mono text-xs text-foreground" />
          <RemoveBindingButton resource={resource} workloads={workloads} />
        </div>
      ) : (
        emptyText && <p className="mt-0.5 text-xs text-muted-foreground">{emptyText}</p>
      )}
    </div>
  );
}
