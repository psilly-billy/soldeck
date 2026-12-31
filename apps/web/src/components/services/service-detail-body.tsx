'use client';

import { useMemo, useState } from 'react';
import Link from 'next/link';
import { ArrowUpRight, Import, LoaderCircle, Rocket, Unlink } from 'lucide-react';
import { OwnershipChangeSheet } from './ownership-change-sheet';
import { ServiceGitDeployment } from './service-git-deployment';
import { ServiceDomainsPanel } from './service-domains';
import { LoadBalancerDomainsPanel } from './load-balancer-domains';
import { cdnClearGate } from './cdn-model';
import {
  DetailEmptyState, DetailErrorState, DetailLoadingState,
} from '@/components/resource-detail/detail-states';
import { SERVICE_DEPLOYMENTS_TAB } from '@/components/resource-detail/detail-tabs';
import {
  ResourceDetailLayout, type ResourceDetailMenuItem, type ResourceDetailPrimaryAction, type ResourceDetailTab,
} from '@/components/resource-detail/resource-detail-layout';
import { useProjectAccess } from '@/components/project-access';
import { RelativeTime } from '@/components/relative-time';
import { Sensitive, SensitiveProjectText } from '@/components/sensitive';
import { ORIGIN_LABELS } from '@/lib/ui-labels';
import { Button } from '@/components/ui/button';
import { deployHref, projectHref, workspaceHref } from '@/lib/workspace-urls';
import { serviceLoadBalancerDomains, serviceProxyCommand } from '@soldeck/core';
import { exposureFromSpec } from './service-exposure';
import { ADOPTED_SERVICE_REASON, EXTERNAL_SERVICE_REASON } from './deploy-target';
import { InlineAlert, KindIcon, Panel } from '@/components/workspace/primitives';
import { statusFromCloudRunConditions } from '@/components/workspace/resource-status';
import { ServiceTrafficStatusBanners } from './service-traffic-controls';
import { ServiceLogs, ServiceMetrics } from './service-observability';
import {
  type ServiceDetailProps,
  type ServiceStructuralControls,
  type ServiceTab,
  resolveServiceTab,
  AUTO_REFRESH_MS,
  mergeRevisionPages,
  includeServingRevisions,
  failingConditions,
  computeDriftItems,
  isAuthenticatedService,
} from './service-detail-model';
import { CopyButton } from './copy-button';
import { useServiceDeployments } from './use-service-deployments';
import { useServiceObservation } from './use-service-observation';
import { ServiceAccessPanel } from './service-access-panel';
import { ServiceTrafficPanel } from './service-traffic-panel';
import { ServiceRuntimePanel } from './service-runtime-panel';
import { ServiceRevisionList } from './service-revision-list';
import { StageServiceRevision } from './stage-service-revision';

export function ServiceDetailBody({
  structural,
  origin,
  resourceId,
  serviceName,
  region,
  lastKnownStatus,
  consoleUrl: initialConsoleUrl,
  provisioned,
  disconnected,
  observeBaseUrl,
  target,
  environment,
  managedSpec,
  appliedSpec,
  adoption,
  activeOwnershipChange = null,
  targetDefaultRegion,
  availableEnvironments = [],
  lastSyncedAt,
  deployments = [],
  githubSetup,
  initialTab,
  contextEnvironmentId,
}: ServiceDetailProps & { structural: ServiceStructuralControls }) {
  const [tab, setTab] = useState<ServiceTab>(() => resolveServiceTab(initialTab, githubSetup));
  const [ownershipSheetOpen, setOwnershipSheetOpen] = useState(false);
  const { gate } = useProjectAccess({ cloudTargetId: target.id, project: target.displayName || target.projectId });
  // Deploying, staging and changing traffic all update the Cloud Run service.
  const updateReason = gate('run.services.update');
  const isAdopted = origin === 'managed' && Boolean(adoption);
  const canAdoptExternal = origin === 'external' && !disconnected &&
    (!targetDefaultRegion || region === targetDefaultRegion) && availableEnvironments.length > 0;
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [logRevisionFilter, setLogRevisionFilter] = useState<string>('');

  const deploymentUrl = origin === 'managed' && !isAdopted && environment && provisioned && !disconnected
    ? `/api/environments/${encodeURIComponent(environment.id)}/deployments?managedResourceId=${encodeURIComponent(resourceId)}`
    : null;
  const showDeploymentHistory = tab === 'overview' || tab === SERVICE_DEPLOYMENTS_TAB || tab === 'settings';
  const {
    gitSource, deploymentSettings, deploymentError, deploymentLoading, refreshDeployments,
    deploymentHistory, runningDeployment, deploymentsByRevision,
  } = useServiceDeployments({ deploymentUrl, showDeploymentHistory, autoRefresh, deployments });
  const {
    data, earlierRevisions, nextPageToken, loading, loadingMore, paginationError, error,
    trafficControls, controlsError, controlsLoading, hasActiveTrafficOp,
    load, loadTrafficControls, loadMoreRevisions,
  } = useServiceObservation({ provisioned, disconnected, observeBaseUrl, origin, resourceId, autoRefresh });

  /** The header Refresh: live Cloud Run state, traffic controls and deployment history. Panels follow the layout's refresh key. */
  function refreshAll() {
    void load();
    void loadTrafficControls();
    refreshDeployments();
  }

  function viewRevisionLogs(revisionId: string) {
    setLogRevisionFilter(revisionId);
    setTab('observability');
  }

  const overview = data?.serviceOverview;
  const serviceUrl = data?.serviceUrl || overview?.uri;
  const activeSpec = origin === 'managed' && !isAdopted ? (appliedSpec ?? managedSpec) : null;
  const domainsOnly = activeSpec?.domainsOnly === true;
  const loadBalancerDomains = serviceLoadBalancerDomains(activeSpec);
  const primaryDomainUrl = domainsOnly && loadBalancerDomains.length > 0 ? `https://${loadBalancerDomains[0]}` : null;
  const openUrl = primaryDomainUrl ?? serviceUrl;
  const authenticated = isAuthenticatedService(origin === 'managed' && !isAdopted ? exposureFromSpec(managedSpec) : null, overview);
  const consoleUrl = data?.consoleUrl || initialConsoleUrl;
  const serviceStatus = statusFromCloudRunConditions({
    conditions: overview?.conditions,
    reconciling: overview?.reconciling,
    fallbackStatus: data?.liveStatus ?? lastKnownStatus,
    provisioned,
  });

  const desiredTraffic = overview?.desiredTraffic ?? [];
  const effectiveTraffic = overview?.effectiveTraffic ?? [];
  const latestReadyRevision = overview?.latestReadyRevision?.split('/').at(-1);
  const revisions = useMemo(() => {
    const firstPage = data?.revisionsOrExecutions ?? [];
    const listed = mergeRevisionPages(firstPage, earlierRevisions);
    return overview ? includeServingRevisions(listed, overview.effectiveTraffic, latestReadyRevision) : listed;
  }, [data, earlierRevisions, latestReadyRevision, overview]);
  const controlsCurrent = Boolean(trafficControls) && !controlsLoading && !controlsError;
  const trafficDisabledReason = updateReason
    ? updateReason
    : controlsError ? 'Refresh the Service to update traffic controls.'
    : !controlsCurrent ? 'Checking traffic controls.'
    : loading ? 'Refreshing live Cloud Run traffic.'
    : error ? 'Refresh the Service to verify live traffic.'
    : !overview?.etag ? 'Cloud Run did not return a traffic version. Refresh before changing traffic.'
    : overview.reconciling ? 'Cloud Run is still updating the Service.'
    : effectiveTraffic.some(entry => (entry.percent > 0 || entry.tag) && !entry.revision && !(entry.type === 'latest' && latestReadyRevision))
      ? 'Cloud Run has an unresolved live traffic target.'
    : runningDeployment ? 'A deployment is in progress.'
    : hasActiveTrafficOp ? 'A traffic operation is already active for this Service.'
    : null;
  const serviceFailures = failingConditions(overview?.conditions);
  const driftItems = useMemo(
    () => (origin === 'managed' ? computeDriftItems(appliedSpec ?? managedSpec, overview) : []),
    [appliedSpec, managedSpec, origin, overview],
  );

  const telemetryEndpoint = `/api/services/${origin}/${encodeURIComponent(resourceId)}/observability`;
  const revisionOptions = useMemo(() => {
    const ids = new Set<string>(revisions.map(rev => rev.id));
    if (logRevisionFilter) ids.add(logRevisionFilter);
    return [...ids];
  }, [logRevisionFilter, revisions]);

  const showExternalOwnership = canAdoptExternal || (origin === 'external' && Boolean(activeOwnershipChange));
  const showAdoptedOwnership = isAdopted && !disconnected;
  const showInFlightOwnershipNotice = Boolean(activeOwnershipChange) && (origin === 'external' || (isAdopted && !disconnected));

  const externalOwnershipLabel = activeOwnershipChange?.status === 'recovery_required'
    ? 'Recover ownership change'
    : activeOwnershipChange
      ? 'Review ownership change'
      : 'Adopt into Soldeck';

  const adoptedOwnershipLabel = activeOwnershipChange?.status === 'recovery_required'
    ? 'Recover ownership change'
    : activeOwnershipChange
      ? 'Review ownership change'
      : 'Release ownership';

  // Header "Deploy": opens the Deploy flow with this Service preselected as the target. Same gates
  // as the Deploy page: disconnected, provisioned, the account's run.services.update permission.
  // A Protected environment is not a block: the deploy asks "Are you sure?".
  const deployReason = origin !== 'managed' || !environment
    ? EXTERNAL_SERVICE_REASON
    : isAdopted
      ? ADOPTED_SERVICE_REASON
      : disconnected
        ? 'Reconnect this GCP project from Projects to deploy a Service.'
        : !provisioned
          ? 'Available once this Service is provisioned in GCP.'
          : updateReason
            ?? (!deploymentUrl ? 'Deploy is not available for this Service.' : null);

  const deployAction: ResourceDetailPrimaryAction = {
    key: 'deploy',
    label: 'Deploy',
    icon: Rocket,
    disabled: Boolean(deployReason) || !environment,
    reason: deployReason,
    href: !deployReason && environment
      ? deployHref(target.id, environment.id, { source: 'image', query: { service: resourceId } })
      : undefined,
  };

  const menuItems: ResourceDetailMenuItem[] = [];
  if (showExternalOwnership) {
    menuItems.push({
      key: 'ownership-external',
      label: externalOwnershipLabel,
      icon: Import,
      onSelect: () => setOwnershipSheetOpen(true),
    });
  }
  if (showAdoptedOwnership) {
    menuItems.push({
      key: 'ownership-adopted',
      label: adoptedOwnershipLabel,
      icon: Unlink,
      onSelect: () => setOwnershipSheetOpen(true),
    });
  }
  menuItems.push(...structural.menuItems);

  // Refreshing is the header's job; a failed history read gets the shared error state and a retry.
  const deploymentErrorState = deploymentUrl && showDeploymentHistory && deploymentError ? (
    <DetailErrorState
      title="Deployments could not be loaded"
      cause={deploymentError}
      onRetry={refreshDeployments}
      retrying={deploymentLoading}
    />
  ) : null;

  const unavailable = disconnected ? (
    <InlineAlert tone="warning" title="Project disconnected">
      Reconnect <span className="font-mono"><Sensitive value={target.projectId} what="project ID" kind="project-id" /></span> before observing live Cloud Run state.
    </InlineAlert>
  ) : !provisioned ? (
    <DetailEmptyState
      icon={<KindIcon kind="service" size={18} />}
      title="Not provisioned in GCP yet"
      cause="Open the workspace to follow the change and approve it if needed."
      action={environment ? (
        <Link
          href={workspaceHref(target.id, environment.id, { tab: 'resources', kind: 'service' })}
          className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-card px-3 text-xs font-medium text-foreground hover:bg-muted"
        >
          Return to workspace
        </Link>
      ) : undefined}
    />
  ) : !data && error ? (
    <DetailErrorState
      title="Could not read live Service state from GCP"
      cause={error}
      onRetry={() => { void load(); void loadTrafficControls(); }}
      retrying={loading}
    />
  ) : !data ? (
    <DetailLoadingState>Reading live Cloud Run status, revisions, traffic, and logs from GCP…</DetailLoadingState>
  ) : undefined;

  const notices = (
    <div className="grid gap-3">
      {showInFlightOwnershipNotice && activeOwnershipChange && (
        <InlineAlert
          tone={activeOwnershipChange.status === 'recovery_required' ? 'danger' : 'warning'}
          title={activeOwnershipChange.status === 'recovery_required' ? 'Ownership change needs checking' : 'Ownership change in progress'}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs">
              {activeOwnershipChange.status === 'recovery_required'
                ? 'Soldeck could not confirm whether an ownership change for this Cloud Run service finished. Review it to check what happened.'
                : 'An ownership change is active for this Cloud Run service.'}
            </p>
            <Button type="button" variant="outline" size="sm" onClick={() => setOwnershipSheetOpen(true)}>
              {isAdopted ? <Unlink className="size-3.5" aria-hidden="true" /> : <Import className="size-3.5" aria-hidden="true" />}
              {isAdopted ? adoptedOwnershipLabel : externalOwnershipLabel}
            </Button>
          </div>
        </InlineAlert>
      )}

      {isAdopted && adoption && (
        <InlineAlert tone="info" title="Adopted · configuration remains external">
          <p className="text-xs">
            Soldeck tracks ownership, live observation, and traffic operations for this Cloud Run service without modifying its external configuration.
            Structural editing, Git deployment, and destroy are disabled; use <strong>Release ownership</strong> to return it to external-only visibility without deleting the service in GCP.
          </p>
        </InlineAlert>
      )}

      {provisioned && (
        <>
          {controlsError && (
            <InlineAlert title={trafficControls ? 'Traffic controls are stale' : 'Traffic controls unavailable'}>
              {controlsError}
              <Button type="button" size="sm" variant="outline" className="ml-2" disabled={controlsLoading}
                onClick={() => void loadTrafficControls()}>Retry traffic controls</Button>
            </InlineAlert>
          )}
          <ServiceTrafficStatusBanners
            origin={origin}
            resourceId={resourceId}
            environmentName={environment?.name}
            protectedEnvironment={environment?.protectionTier === 'protected'}
            protectedEnvironmentName={trafficControls?.protectedEnvironmentName ?? null}
            disconnected={disconnected}
            control={trafficControls?.control ?? null}
            activeOperations={trafficControls?.activeOperations ?? []}
            recentOperations={trafficControls?.recentOperations ?? []}
            permissionReason={updateReason}
            controlsCurrent={controlsCurrent}
            onMutated={() => { void loadTrafficControls(); void load(); }}
          />
        </>
      )}

      {data && error && (
        <InlineAlert tone="warning" title="Could not refresh live state">
          {error} Showing what GCP returned <RelativeTime value={data.observedAt} />.
        </InlineAlert>
      )}

      {data && origin === 'external' && (
        <InlineAlert tone="info" title={`${ORIGIN_LABELS.external}: Cloud Run Service`}>
          Found in <span className="font-mono"><Sensitive value={target.projectId} what="project ID" kind="project-id" /></span> and not managed by Soldeck. Soldeck can't change its configuration; it shows the live GCP state and links to the GCP Console.
        </InlineAlert>
      )}

      {data && serviceFailures.length > 0 && (
        <InlineAlert tone="danger" title="Cloud Run reported a failing condition">
          <ul className="mt-1 grid gap-1">
            {serviceFailures.map((condition, index) => (
              <li key={`${condition.type}-${index}`}>
                <span className="font-mono font-medium">{condition.type}</span>
                {condition.reason ? ` (${condition.reason})` : ''}: {condition.message ?? condition.state}
              </li>
            ))}
          </ul>
        </InlineAlert>
      )}

      {data && driftItems.length > 0 && (
        <InlineAlert tone="warning" title="Settings in Google Cloud differ from Soldeck's">
          <p>Someone may have changed this service outside Soldeck, for example in the Google Cloud console, since Soldeck last applied it.</p>
          <ul className="mt-1.5 grid gap-1 text-xs">
            {driftItems.map(item => (
              <li key={item.field}>
                <span className="font-medium">{item.field}</span>: Soldeck has <strong className="font-mono">{item.configured}</strong>,
                {' '}Google Cloud is running <strong className="font-mono">{item.observed}</strong>
              </li>
            ))}
          </ul>
          <p className="mt-1.5 text-xs">
            <Link href={projectHref(target.id, { tab: 'map', view: 'changes', env: environment?.id })} className="font-medium underline">
              Review outside changes on the project Map
            </Link>{' '}
            to keep Google Cloud&apos;s settings or put Soldeck&apos;s back.
          </p>
        </InlineAlert>
      )}
    </div>
  );

  const overviewContent = (
    <>
      {deploymentErrorState}

      {openUrl && (
        <Panel className="p-4">
          <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Service URL</p>
          <div className="mt-2 flex items-center gap-2 rounded-xl border border-border bg-muted/40 py-1.5 pl-3 pr-1.5">
            <a
              href={openUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex min-w-0 flex-1 items-center gap-1 break-all font-mono text-xs text-primary hover:underline"
            >
              <SensitiveProjectText text={openUrl} projectId={target.projectId} interactive={false} />
              <ArrowUpRight size={12} className="shrink-0" aria-hidden="true" />
            </a>
            <CopyButton value={openUrl} label="Service URL" />
          </div>
          {primaryDomainUrl && serviceUrl && (
            <p className="mt-2 text-xs leading-relaxed text-muted-foreground" data-testid="service-run-app-note">
              Cloud Run address:{' '}
              <span className="break-all font-mono text-foreground">
                <SensitiveProjectText text={serviceUrl} projectId={target.projectId} interactive={false} />
              </span>
              . It does not answer from the internet because this service answers only on its domains.
            </p>
          )}
          {!primaryDomainUrl && domainsOnly && serviceUrl && (
            <p className="mt-2 text-xs leading-relaxed text-muted-foreground" data-testid="service-run-app-note">
              This address does not answer from the internet because this service answers only on its domains.
            </p>
          )}
          {/* The proxy calls the run.app address from this computer, which a service that answers only on its domains refuses. */}
          {authenticated && !domainsOnly && (
            <div className="mt-3 grid gap-1.5" data-testid="service-proxy">
              <p className="text-xs leading-relaxed text-muted-foreground">
                This service is Authenticated, so a plain browser visit gets 403 Forbidden. To open it from this computer as your
                Google account, run this command, then open http://localhost:8080 (run gcloud auth login first if gcloud asks you to sign in).
              </p>
              <div className="flex items-center gap-2 rounded-xl border border-border bg-muted/40 py-1.5 pl-3 pr-1.5">
                <code className="min-w-0 flex-1 break-all font-mono text-xs text-foreground">
                  gcloud run services proxy {serviceName} --region={region} --project=<Sensitive value={target.projectId} what="project ID" kind="project-id" interactive={false} />
                </code>
                <CopyButton value={serviceProxyCommand(serviceName, region, target.projectId)} label="proxy command" />
              </div>
            </div>
          )}
        </Panel>
      )}

      <div className="grid gap-5 lg:grid-cols-2">
        <ServiceAccessPanel
          origin={origin}
          isAdopted={isAdopted}
          managedSpec={managedSpec}
          appliedSpec={appliedSpec}
          overview={overview}
          serviceName={serviceName}
          topicSpecs={structural.topicSpecs}
        />

        <ServiceTrafficPanel
          origin={origin}
          resourceId={resourceId}
          overview={overview}
          revisions={revisions}
          effectiveTraffic={effectiveTraffic}
          desiredTraffic={desiredTraffic}
          latestReadyRevision={latestReadyRevision}
          control={trafficControls?.control ?? null}
          disabledReason={trafficDisabledReason}
          onSubmitted={() => { void loadTrafficControls(); void load(); }}
        />
      </div>

      {structural.alertsPanel}

      {deploymentUrl && (
        <StageServiceRevision
          url={deploymentUrl}
          cloudTargetId={target.id}
          region={region}
          resourceId={resourceId}
          serviceName={serviceName}
          gitSource={gitSource}
          historyHref={workspaceHref(target.id, environment?.id, { tab: 'deployments' })}
          runningDeployment={runningDeployment}
          latestDeployment={deploymentHistory[0]}
          protectedName={deploymentSettings?.protectionNames?.[resourceId] ?? trafficControls?.protectedEnvironmentName ??
            (environment?.protectionTier === 'protected' ? environment.name : null)}
          permissionReason={updateReason}
          disabled={!controlsCurrent || hasActiveTrafficOp}
          onSubmitted={() => { refreshDeployments(); void load(); }}
        />
      )}

      {overview && <ServiceRuntimePanel overview={overview} target={target} region={region} serviceName={serviceName}
        deployments={deploymentHistory} revisions={revisions} />}
    </>
  );

  const tabs: ResourceDetailTab[] = [
    {
      id: SERVICE_DEPLOYMENTS_TAB,
      badge: data ? `${revisions.length}${nextPageToken ? '+' : ''}` : undefined,
      content: (
        <>
          {deploymentErrorState}
          <p className="text-xs text-muted-foreground">
            Each deployment creates a Cloud Run revision. Send traffic to a revision or open its logs from here.
          </p>
          <ServiceRevisionList
            revisions={revisions}
            deploymentsByRevision={deploymentsByRevision}
            environment={environment}
            target={target}
            origin={origin}
            resourceId={resourceId}
            effectiveTraffic={effectiveTraffic}
            desiredTraffic={desiredTraffic}
            latestReadyRevision={latestReadyRevision}
            etag={overview?.etag}
            disabledReason={trafficDisabledReason}
            deploymentUrl={deploymentUrl}
            onTrafficChanged={() => { void loadTrafficControls(); void load(); }}
            onViewLogs={viewRevisionLogs}
          />

          {paginationError && (
            <DetailErrorState
              title="Could not load more revisions"
              cause={paginationError}
              onRetry={() => void loadMoreRevisions()}
              retrying={loadingMore}
            />
          )}
          {nextPageToken && (
            <div className="flex justify-center">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={loadingMore}
                aria-busy={loadingMore || undefined}
                onClick={() => void loadMoreRevisions()}
              >
                {loadingMore && <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />}
                {loadingMore ? 'Loading more revisions…' : 'Load more revisions'}
              </Button>
            </div>
          )}
        </>
      ),
    },
  ];

  const observabilityContent = (
    <div className="grid gap-6">
      <section className="grid gap-3" aria-labelledby="service-metrics-heading">
        <h2 id="service-metrics-heading" className="text-sm font-semibold tracking-tight text-foreground">Metrics</h2>
        <ServiceMetrics endpoint={telemetryEndpoint} revisionOptions={revisionOptions} />
      </section>
      <section className="grid gap-3 border-t border-border pt-6" aria-labelledby="service-logs-heading">
        <h2 id="service-logs-heading" className="text-sm font-semibold tracking-tight text-foreground">Logs</h2>
        <ServiceLogs
          endpoint={telemetryEndpoint}
          revision={logRevisionFilter}
          revisionOptions={revisionOptions}
          onRevisionChange={setLogRevisionFilter}
        />
      </section>
    </div>
  );

  const settingsContent = (
    <div className="grid gap-5">
      <ServiceDomainsPanel
        origin={origin}
        resourceId={resourceId}
        projectId={target.projectId}
        provisioned={provisioned}
        disconnected={disconnected}
      />
      {origin === 'managed' && (
        <LoadBalancerDomainsPanel
          resourceId={resourceId}
          disconnected={disconnected}
          managedSpec={isAdopted ? null : managedSpec}
          appliedSpec={isAdopted ? null : appliedSpec}
          clearCacheDeniedReason={cdnClearGate(gate)}
        />
      )}

      {deploymentUrl && deploymentSettings && (
        <ServiceGitDeployment
          url={deploymentUrl}
          resourceId={resourceId}
          source={gitSource}
          webhookUrl={deploymentSettings.webhookUrl}
          webhookUrlRestricted={deploymentSettings.webhookUrlRestricted}
          githubAppAvailable={deploymentSettings.githubAppAvailable}
          githubSetup={githubSetup}
          migrationJobs={deploymentSettings.migrationJobs ?? []}
          deployment={gitSource?.config?.pushDetection === 'poll'
            ? deploymentHistory.find(item => item.actor === 'github-branch-poller' &&
              item.commitSha === gitSource.lastBranchPoll?.commitSha)
            : deploymentHistory.find(item => item.id === gitSource?.lastWebhookDelivery?.deploymentId)}
          protectedName={deploymentSettings.protectionNames?.[resourceId] ?? trafficControls?.protectedEnvironmentName ??
            (environment?.protectionTier === 'protected' ? environment.name : null)}
          promotionPaused={trafficControls?.control.autoPromotePaused ?? false}
          trafficPercent={revision => overview ? effectiveTraffic.reduce((total, item) =>
            (item.revision ?? (item.type === 'latest' ? latestReadyRevision : null)) === revision ? total + item.percent : total, 0) : undefined}
          permissionReason={updateReason}
          onSaved={refreshDeployments}
          onRevisions={() => setTab(SERVICE_DEPLOYMENTS_TAB)}
        />
      )}

      {(showExternalOwnership || showAdoptedOwnership) && (
        <Panel className="flex flex-wrap items-center justify-between gap-4 p-5">
          <div className="grid gap-1">
            <h2 className="text-sm font-semibold text-foreground">Ownership</h2>
            <p className="text-xs text-muted-foreground">
              {showAdoptedOwnership
                ? 'Return this adopted Service to external-only visibility without deleting it in GCP.'
                : 'Adopt this existing Cloud Run Service into a Soldeck Environment.'}
            </p>
          </div>
          {showExternalOwnership && (
            <Button type="button" variant="outline" size="sm" onClick={() => setOwnershipSheetOpen(true)}>
              <Import className="size-3.5" aria-hidden="true" />
              {externalOwnershipLabel}
            </Button>
          )}
          {showAdoptedOwnership && (
            <Button type="button" variant="outline" size="sm" onClick={() => setOwnershipSheetOpen(true)}>
              <Unlink className="size-3.5" aria-hidden="true" />
              {adoptedOwnershipLabel}
            </Button>
          )}
        </Panel>
      )}

      {structural.settings}
    </div>
  );

  const dangerZone = structural.dangerZone ?? undefined;

  return (
    <ResourceDetailLayout
      kind="service"
      name={serviceName}
      origin={origin}
      adopted={isAdopted}
      project={{ id: target.id, projectId: target.projectId }}
      environment={environment ? { id: environment.id, name: environment.name } : null}
      contextEnvironmentId={environment ? null : contextEnvironmentId}
      status={serviceStatus}
      meta={(
        <>
          <span className="font-mono"><Sensitive value={target.projectId} what="project ID" kind="project-id" /></span>
          <span aria-hidden="true">·</span>
          <span className="font-mono">{region}</span>
          <span aria-hidden="true">·</span>
          {data ? (
            <RelativeTime value={data.observedAt} prefix="Observed" />
          ) : lastSyncedAt ? (
            <RelativeTime value={lastSyncedAt} prefix="Synced" />
          ) : (
            <span>{loading ? 'Reading live state from GCP…' : 'Not observed yet'}</span>
          )}
        </>
      )}
      consoleUrl={consoleUrl}
      primaryAction={deployAction}
      onRefresh={refreshAll}
      refreshing={loading}
      refreshDisabledReason={disconnected
        ? 'Reconnect this GCP project to read live Cloud Run state.'
        : !provisioned ? 'Available once this Service is provisioned in GCP.' : null}
      autoRefresh={provisioned && !disconnected ? {
        on: autoRefresh,
        onChange: setAutoRefresh,
        seconds: AUTO_REFRESH_MS / 1000,
      } : undefined}
      menuItems={menuItems}
      notices={notices}
      unavailable={unavailable}
      overview={overviewContent}
      tabs={tabs}
      observability={observabilityContent}
      settings={settingsContent}
      dangerZone={dangerZone}
      tab={tab}
      onTabChange={next => setTab(next as ServiceTab)}
      initialTab={initialTab}
    >
      {structural.dialogs}
      {(canAdoptExternal || isAdopted || activeOwnershipChange) && (
        <OwnershipChangeSheet
          open={ownershipSheetOpen}
          onOpenChange={setOwnershipSheetOpen}
          action={activeOwnershipChange?.action ?? (isAdopted ? 'release' : 'adopt')}
          resourceId={resourceId}
          serviceName={serviceName}
          region={region}
          environments={isAdopted && environment
            ? [{ id: environment.id, name: environment.name, protectionTier: environment.protectionTier }]
            : availableEnvironments}
          defaultEnvironmentId={activeOwnershipChange?.environmentId ?? (isAdopted ? environment?.id : availableEnvironments[0]?.id)}
          existingChange={activeOwnershipChange}
          onSettled={() => { void load(); void loadTrafficControls(); }}
        />
      )}
    </ResourceDetailLayout>
  );
}
