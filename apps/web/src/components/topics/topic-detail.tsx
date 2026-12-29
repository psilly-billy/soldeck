'use client';

/**
 * The Pub/Sub topic detail page: `/topics/managed/{id}`.
 *
 *   Overview · Settings
 *
 * Uses the saved spec from the workspace provider (no live Pub/Sub metrics). Edit and Delete
 * run in place through the workspace resource form and removal dialog.
 */
import { useState, type ReactNode } from 'react';
import Link from 'next/link';
import { RadioTower } from 'lucide-react';
import { RelativeTime } from '@/components/relative-time';
import { Sensitive, SensitiveProjectText } from '@/components/sensitive';
import { DetailEmptyState } from '@/components/resource-detail/detail-states';
import { resolveDetailTab } from '@/components/resource-detail/detail-tabs';
import { ResourceDetailLayout } from '@/components/resource-detail/resource-detail-layout';
import {
  ResourceConfigurationSettings,
  ResourceDeleteAction,
  canDeleteResource,
  canEditResource,
  useStructuralMenuItems,
} from '@/components/resource-detail/resource-settings';
import {
  ResourceActivityFocus,
  useDetailResource,
  type DetailResourceSeed,
} from '@/components/resource-detail/resource-workspace';
import { LiveActivityBar } from '@/components/workspace/live-activity';
import type { WorkspaceResource } from '@/components/workspace/model';
import { ConsoleLink, InlineAlert, KindIcon, Panel } from '@/components/workspace/primitives';
import { RemoveResourceDialog } from '@/components/workspace/remove-resource-dialog';
import { ResourceFormSheet } from '@/components/workspace/resource-form-sheet';
import { resourceDisplayStatus } from '@/components/workspace/resource-status';
import { Toaster } from '@/components/workspace/toaster';
import { useWorkspace } from '@/components/workspace/workspace-context';
import { resourceDetailHref, workspaceHref } from '@/lib/workspace-urls';
import { gcpConsoleUrl } from '../../../../../packages/core/src/external-resources';
import {
  TOPIC_SUBSCRIPTION_SETTINGS,
  subscriptionEnvVarName,
  topicEnvVarName,
  topicPath,
  topicPublishers,
  topicPullers,
  topicPushTargets,
} from '../../../../../packages/core/src/topics';

export interface TopicDetailProps {
  seed: DetailResourceSeed;
  project: { id: string; projectId: string };
  environment: { id: string; name: string } | null;
  disconnected?: boolean;
  initialTab?: string | null;
}

export function TopicDetailView(props: TopicDetailProps) {
  const resource = useDetailResource(props.seed);
  if (!resource) {
    return (
      <DetailEmptyState
        icon={<KindIcon kind="topic" size={18} />}
        title="This Topic no longer exists"
        cause="It was removed from this environment. Its activity stays in the workspace Activity tab."
      />
    );
  }
  return <TopicDetailBody {...props} resource={resource} />;
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-0.5 break-all font-mono text-xs text-foreground">{children}</dd>
    </div>
  );
}

function WorkloadLink({
  name,
  kind,
  id,
}: {
  name: string;
  kind?: 'service' | 'job';
  id?: string;
}) {
  if (!kind || !id) {
    return <span className="font-mono text-xs font-medium text-foreground">{name}</span>;
  }
  return (
    <Link
      href={resourceDetailHref({ kind, origin: 'managed', id })}
      className="font-mono text-xs font-medium text-primary underline-offset-2 hover:underline"
    >
      {name}
    </Link>
  );
}

function TopicOverview({
  resource,
  project,
  environment,
  consoleUrl,
}: {
  resource: WorkspaceResource;
  project: { id: string; projectId: string };
  environment: { id: string; name: string } | null;
  consoleUrl: string;
}) {
  const { managed } = useWorkspace();
  const spec = resource.managed?.spec ?? {};
  const publishers = topicPublishers(spec);
  const pushTargets = topicPushTargets(spec);
  const pullers = topicPullers(spec);
  const topicVar = topicEnvVarName(resource.name);
  const subscriptionVar = subscriptionEnvVarName(resource.name);
  const fullPath = topicPath(project.projectId, resource.name);

  const workloadByName = new Map<string, { id: string; kind: 'service' | 'job' }>();
  for (const item of managed) {
    if (!item.releasedAt && (item.resourceType === 'service' || item.resourceType === 'job') && !workloadByName.has(item.name)) {
      workloadByName.set(item.name, { id: item.id, kind: item.resourceType });
    }
  }

  return (
    <div className="grid gap-5">
      <Panel className="grid gap-4 p-5" data-testid="topic-identity">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-foreground">Topic details</h2>
          <ConsoleLink href={consoleUrl} label="Open in GCP Console" className="border border-border bg-card px-2.5" />
        </div>
        <dl className="grid grid-cols-1 gap-x-4 gap-y-3 sm:grid-cols-3">
          <Fact label="Topic name">{resource.name}</Fact>
          {environment && <Fact label="Environment">{environment.name}</Fact>}
          <Fact label="Google Cloud path">
            <SensitiveProjectText text={fullPath} projectId={project.projectId} />
          </Fact>
        </dl>
      </Panel>

      <div className="grid gap-5 lg:grid-cols-3">
        <Panel className="grid content-start gap-3 p-5" data-testid="topic-publishers-panel">
          <h2 className="text-sm font-semibold text-foreground">May publish</h2>
          {publishers.length === 0 ? (
            <p className="text-xs leading-relaxed text-muted-foreground">
              No services or jobs are allowed to publish to this topic yet.
            </p>
          ) : (
            <>
              <ul className="grid gap-2">
                {publishers.map(name => {
                  const found = workloadByName.get(name);
                  return (
                    <li key={name} className="grid gap-0.5 rounded-lg border border-border bg-muted/20 px-3 py-2">
                      <div className="flex items-center gap-1.5">
                        {found && <KindIcon kind={found.kind} size={13} className="shrink-0 text-muted-foreground" />}
                        <WorkloadLink name={name} kind={found?.kind} id={found?.id} />
                      </div>
                      <span className="break-all font-mono text-[11px] text-muted-foreground">{topicVar}</span>
                    </li>
                  );
                })}
              </ul>
              <p className="text-xs leading-relaxed text-muted-foreground">
                Each receives the topic path in <code className="font-mono text-foreground">{topicVar}</code>.
              </p>
            </>
          )}
        </Panel>

        <Panel className="grid content-start gap-3 p-5" data-testid="topic-push-panel">
          <h2 className="text-sm font-semibold text-foreground">Gets each message (push)</h2>
          {pushTargets.length === 0 ? (
            <p className="text-xs leading-relaxed text-muted-foreground">
              No services receive pushed messages from this topic yet.
            </p>
          ) : (
            <>
              <ul className="grid gap-2">
                {pushTargets.map(target => {
                  const found = workloadByName.get(target.service);
                  return (
                    <li key={target.service} className="grid gap-0.5 rounded-lg border border-border bg-muted/20 px-3 py-2">
                      <div className="flex items-center gap-1.5">
                        {found && <KindIcon kind={found.kind} size={13} className="shrink-0 text-muted-foreground" />}
                        <WorkloadLink name={target.service} kind={found?.kind} id={found?.id} />
                      </div>
                      <span className="break-all font-mono text-[11px] text-muted-foreground">POST {target.path}</span>
                    </li>
                  );
                })}
              </ul>
              <p className="text-xs leading-relaxed text-muted-foreground">
                Pub/Sub sends each message as an HTTPS POST, signed in with an account Soldeck creates for deliveries.
              </p>
            </>
          )}
        </Panel>

        <Panel className="grid content-start gap-3 p-5" data-testid="topic-pullers-panel">
          <h2 className="text-sm font-semibold text-foreground">Fetches messages (pull)</h2>
          {pullers.length === 0 ? (
            <p className="text-xs leading-relaxed text-muted-foreground">
              No services or jobs fetch messages from this topic yet.
            </p>
          ) : (
            <>
              <ul className="grid gap-2">
                {pullers.map(name => {
                  const found = workloadByName.get(name);
                  return (
                    <li key={name} className="grid gap-0.5 rounded-lg border border-border bg-muted/20 px-3 py-2">
                      <div className="flex items-center gap-1.5">
                        {found && <KindIcon kind={found.kind} size={13} className="shrink-0 text-muted-foreground" />}
                        <WorkloadLink name={name} kind={found?.kind} id={found?.id} />
                      </div>
                      <span className="break-all font-mono text-[11px] text-muted-foreground">{subscriptionVar}</span>
                    </li>
                  );
                })}
              </ul>
              <p className="text-xs leading-relaxed text-muted-foreground">
                Each has its own subscription and receives its path in <code className="font-mono text-foreground">{subscriptionVar}</code>.
              </p>
            </>
          )}
        </Panel>
      </div>

      <Panel className="grid gap-3 p-5" data-testid="topic-delivery-settings-panel">
        <div className="grid gap-1">
          <h2 className="text-sm font-semibold text-foreground">Delivery settings</h2>
          <p className="text-xs leading-relaxed text-muted-foreground">
            Fixed for every subscription Soldeck creates on this topic.
          </p>
        </div>
        <dl className="grid grid-cols-2 gap-x-4 gap-y-3 text-xs sm:grid-cols-5">
          <div>
            <dt className="text-muted-foreground">Acknowledgement deadline</dt>
            <dd className="mt-0.5 font-mono text-foreground">{TOPIC_SUBSCRIPTION_SETTINGS.ackDeadlineSeconds} seconds</dd>
          </div>
          <div>
            <dt className="text-muted-foreground">Message retention</dt>
            <dd className="mt-0.5 font-mono text-foreground">{TOPIC_SUBSCRIPTION_SETTINGS.messageRetentionDays} days</dd>
          </div>
          <div>
            <dt className="text-muted-foreground">Retry backoff</dt>
            <dd className="mt-0.5 font-mono text-foreground">
              {TOPIC_SUBSCRIPTION_SETTINGS.retryMinimumBackoffSeconds}s to {Math.round(TOPIC_SUBSCRIPTION_SETTINGS.retryMaximumBackoffSeconds / 60)}m
            </dd>
          </div>
          <div>
            <dt className="text-muted-foreground">Idle expiration</dt>
            <dd className="mt-0.5 font-mono text-foreground">Never</dd>
          </div>
          <div>
            <dt className="text-muted-foreground">Dead-letter topic</dt>
            <dd className="mt-0.5 font-mono text-foreground">None</dd>
          </div>
        </dl>
      </Panel>
    </div>
  );
}

function TopicDetailBody({
  resource,
  project,
  environment,
  disconnected = false,
  initialTab,
}: TopicDetailProps & { resource: WorkspaceResource }) {
  const { target, environment: workspaceEnvironment, loadError, operations, liveDatabaseStates, refresh } = useWorkspace();
  const [refreshing, setRefreshing] = useState(false);
  const [tab, setTab] = useState(() => resolveDetailTab('topic', initialTab).tab);

  const status = resourceDisplayStatus(resource, operations, liveDatabaseStates);
  const consoleUrl = resource.consoleUrl || gcpConsoleUrl(project.projectId, target.defaultRegion, 'topic', resource.name);
  const structuralItems = useStructuralMenuItems(resource, disconnected);
  const activityHref = workspaceHref(target.id, workspaceEnvironment.id, { tab: 'activity' });

  async function handleRefresh() {
    setRefreshing(true);
    try {
      await refresh();
    } finally {
      setRefreshing(false);
    }
  }

  return (
    <ResourceDetailLayout
      kind="topic"
      name={resource.name}
      origin="managed"
      project={project}
      environment={environment}
      status={status}
      meta={(
        <>
          <span>
            Project <span className="font-mono text-foreground"><Sensitive value={project.projectId} what="project ID" kind="project-id" /></span>
            {target.displayName ? <> (<SensitiveProjectText text={target.displayName} projectId={project.projectId} />)</> : ''}
          </span>
          <span aria-hidden="true">·</span>
          <RelativeTime value={resource.updatedAt} prefix="Updated" />
        </>
      )}
      consoleUrl={consoleUrl}
      primaryAction={{
        key: 'console',
        label: 'Open in GCP Console',
        icon: RadioTower,
        variant: 'outline',
        href: consoleUrl,
        external: true,
      }}
      onRefresh={() => void handleRefresh()}
      refreshing={refreshing}
      menuItems={structuralItems}
      notices={(
        <>
          {disconnected && (
            <InlineAlert tone="warning" title="Project disconnected">
              Reconnect this GCP project from Projects to change this Topic. Existing GCP resources are untouched.
            </InlineAlert>
          )}
          {!resource.provisioned && (
            <InlineAlert tone="info" title="Waiting for a change to be applied">
              This Topic is saved in Soldeck and has not finished being created in Google Cloud yet. Follow its progress on the Activity tab.
            </InlineAlert>
          )}
          {resource.provisioned && resource.pendingChange && resource.pendingChange !== 'recovery_required' && (
            <InlineAlert
              tone="info"
              title={resource.pendingChange === 'awaiting_confirmation' ? 'Change waiting for approval' : 'Waiting for a change to be applied'}
            >
              A newer change to this Topic is waiting to be applied. Follow its progress on the Activity tab.
            </InlineAlert>
          )}
          {loadError && <InlineAlert title="Live data is out of date">{loadError}</InlineAlert>}
          {resource.lastError && (
            <InlineAlert tone="danger" title="The last change failed">
              <p className="line-clamp-3 whitespace-pre-wrap break-words font-mono text-xs leading-relaxed">{resource.lastError}</p>
            </InlineAlert>
          )}
          <LiveActivityBar resourceId={resource.id} />
          <ResourceActivityFocus activityHref={activityHref} />
        </>
      )}
      overview={(
        <TopicOverview
          resource={resource}
          project={project}
          environment={environment}
          consoleUrl={consoleUrl}
        />
      )}
      settings={canEditResource(resource) ? (
        <ResourceConfigurationSettings
          resource={resource}
          disconnected={disconnected}
          description="Services and jobs that may publish, services that get each message, and services and jobs that fetch messages themselves. Soldeck previews the change and applies it."
        />
      ) : undefined}
      dangerZone={canDeleteResource(resource) ? <ResourceDeleteAction resource={resource} disconnected={disconnected} /> : undefined}
      tab={tab}
      onTabChange={setTab}
      initialTab={initialTab}
      className="mx-auto max-w-6xl"
    >
      <ResourceFormSheet />
      <RemoveResourceDialog />
      <Toaster />
    </ResourceDetailLayout>
  );
}
