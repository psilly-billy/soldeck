'use client';

/**
 * The one inspector inside a workspace (environment tabs and the project area). Rendered once by
 * `Workspace`, it opens whenever the URL has `?inspect=` (or the legacy `?operationId=`), on any tab,
 * and adds what only the workspace knows: Service and Job names, the removed/superseded History
 * labels, live progress stages, and the Deployment actions with their role checks.
 */
import { useMemo } from 'react';
import type { Deployment } from '@soldeck/core';
import { InspectorSheet, type DeploymentInspectContext } from '@/components/activity/inspector';
import { useInspector } from '@/components/activity/use-inspector';
import { withWorkspaceEnvironment, type ActivityEvent } from '@/lib/activity';
import { DeploymentActions } from './deployment-actions';
import { deploymentHistoryStatuses } from './deployment-history';
import { useServingRevisions } from './use-serving-revisions';
import { useWorkspace } from './workspace-context';

export function WorkspaceInspector() {
  const {
    target, environment, deployments, deploymentProtectionNames, protectedEnvironment, managed, liveItems, resourceName, refresh,
  } = useWorkspace();
  const { request, hint, local, close } = useInspector();
  // The same observed traffic as the Deployments tab, so a promoted staged Deployment reads Live in both.
  const serving = useServingRevisions(deployments ?? [], request?.kind === 'deployment');

  // Everything below runs only while a Deployment is open.
  const deployment = useMemo<DeploymentInspectContext>(() => {
    const protectionFor = (resourceId: string) =>
      deploymentProtectionNames?.[resourceId] ?? (protectedEnvironment ? environment.name : undefined);
    return {
      view: (record: Deployment) => {
        // Only this environment's Deployments can be labelled from this workspace's lists.
        if (record.environmentId !== environment.id) return { cloudTargetId: target.id, projectId: target.projectId };
        const existing = new Set((managed ?? []).filter(resource => !resource.releasedAt).map(resource => resource.id));
        const history = [...new Map([...(deployments ?? []), record].map(item => [item.id, item])).values()]
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
        const status = deploymentHistoryStatuses(history, existing, serving).get(record.id);
        const named = resourceName(record.managedResourceId);
        return {
          resource: named ? { name: named.name, kind: named.kind === 'job' ? 'job' : named.kind === 'service' ? 'service' : null } : null,
          resourceExists: status !== 'removed',
          superseded: status === 'superseded',
          serving: status === 'promoted',
          cloudTargetId: target.id,
          environmentName: environment.name,
          projectId: target.projectId,
        };
      },
      live: id => liveItems?.find(item => item.id === `deployment:${id}`),
      renderActions: record => record.environmentId === environment.id
        ? <DeploymentActions deployment={record} protectedName={protectionFor(record.managedResourceId)} />
        : null,
    };
  }, [deploymentProtectionNames, deployments, environment.id, environment.name, liveItems, managed, protectedEnvironment, resourceName, serving, target.id, target.projectId]);

  const mapEvent = useMemo(
    () => (event: ActivityEvent) => withWorkspaceEnvironment(event, target.id, environment.id),
    [environment.id, target.id],
  );

  return (
    <InspectorSheet
      request={request}
      hint={hint}
      local={local}
      onClose={close}
      onChanged={() => void refresh()}
      projectId={target.projectId}
      deployment={deployment}
      mapEvent={mapEvent}
    />
  );
}
