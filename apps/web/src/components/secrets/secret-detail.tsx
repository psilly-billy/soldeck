'use client';

/**
 * The Secret detail page: `/secrets/{origin}/{id}`.
 *
 *   Overview · Versions · Settings
 *
 * Replaces the Inspector sheet for Secrets. Rotate opens the same Rotate sheet the Resources tab
 * uses (`RotateSecretSheet`), so the 64 KiB limit, the lock rule and the write path are unchanged.
 * `?action=rotate` opens it on arrival. There is no Logs & Metrics tab: the Secret's recent
 * changes in GCP are listed under Versions, so old `?tab=observability` / `?tab=logs` links open Versions.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { RotateCw } from 'lucide-react';
import { RelativeTime } from '@/components/relative-time';
import { Sensitive } from '@/components/sensitive';
import {
  DetailEmptyState, DetailErrorState, DetailLoadingState,
} from '@/components/resource-detail/detail-states';
import {
  DETAIL_TAB_SPECS, SECRET_VERSIONS_TAB, resolveDetailTab,
} from '@/components/resource-detail/detail-tabs';
import {
  ResourceDetailLayout, type ResourceDetailLayoutProps,
} from '@/components/resource-detail/resource-detail-layout';
import {
  ObservationLogs, OBSERVATION_AUTO_REFRESH_MS, observeUrl, useObservation, type ObservationState,
} from '@/components/resource-detail/resource-observation';
import {
  ResourceConfigurationSettings, ResourceDeleteAction, canDeleteResource, canEditResource, useStructuralMenuItems,
} from '@/components/resource-detail/resource-settings';
import {
  ResourceActivityFocus, useDetailResource, type DetailResourceSeed,
} from '@/components/resource-detail/resource-workspace';
import { LiveActivityBar } from '@/components/workspace/live-activity';
import { secretNeedsValue, type WorkspaceResource } from '@/components/workspace/model';
import { resourceDisplayStatus } from '@/components/workspace/resource-status';
import { InlineAlert, KindIcon } from '@/components/workspace/primitives';
import { RemoveResourceDialog } from '@/components/workspace/remove-resource-dialog';
import { ResourceFormSheet } from '@/components/workspace/resource-form-sheet';
import { specList, specNumber, specText } from '@/components/workspace/resource-list';
import { RotateSecretSheet } from '@/components/workspace/rotate-secret-sheet';
import { Toaster } from '@/components/workspace/toaster';
import { BoundWorkloadsFact } from '@/components/workspace/bound-workloads';
import { useWorkspace } from '@/components/workspace/workspace-context';
import { useProjectAccess } from '@/components/project-access';
import { SECRET_VERSION_PERMISSION } from '@/components/workspace/resource-permissions';
import { workspaceHref } from '@/lib/workspace-urls';
import { SecretVersionList } from './secret-versions';
import { secretVariablesByWorkload, sharedSecretVariable } from './secret-variables-model';

export { SECRET_VERSIONS_TAB } from '@/components/resource-detail/detail-tabs';
/** Old tab ids that still open the right tab. */
export const SECRET_TAB_ALIASES = DETAIL_TAB_SPECS.secret.aliases;

/** The tab `?tab=` asks for, with old ids mapped. Unknown ids open the Overview. */
export function resolveSecretTab(raw: string | null | undefined): string {
  return resolveDetailTab('secret', raw).tab;
}

export interface SecretVersionState {
  /** Version of the latest value Soldeck wrote, or null. */
  version: string | null;
  /** Version the running workloads were last applied with, or null. */
  appliedVersion: string | null;
  hasValue: boolean;
  /** A newer value exists than the one bound workloads run with. */
  pendingApply: boolean;
}

function versionText(value: unknown): string | null {
  return specText(value) ?? (specNumber(value) !== null ? String(value) : null);
}

/**
 * Current, applied and pending state of a Managed Secret, read like the Resources tab row reads it.
 * The applied side comes from `appliedSpec` and, where the API reports only the applied topology,
 * from `appliedTopology`.
 */
export function secretVersionState(resource: WorkspaceResource): SecretVersionState | null {
  if (!resource.managed) return null;
  const spec = resource.managed.spec ?? {};
  const applied = (resource.managed.appliedSpec ?? resource.managed.appliedTopology ?? {}) as Record<string, unknown>;
  const version = versionText(spec.version);
  const appliedVersion = versionText(applied.version);
  const hasValue = spec.hasValue === true || version !== null;
  const mountedInWorkloads = applied.hasValue === true || appliedVersion !== null;
  const pendingApply = hasValue && (!mountedInWorkloads || Boolean(version && appliedVersion && version !== appliedVersion));
  return { version, appliedVersion, hasValue, pendingApply };
}

export interface SecretDetailProps {
  seed: DetailResourceSeed;
  project: { id: string; projectId: string };
  /** The Secret's own environment. `null` for a Secret that exists only in GCP. */
  environment: { id: string; name: string } | null;
  contextEnvironmentId?: string | null;
  disconnected?: boolean;
  initialTab?: string | null;
  /** `?action=` of the page URL. `rotate` opens the Rotate sheet on arrival. */
  initialAction?: string | null;
}

export function SecretDetailView(props: SecretDetailProps) {
  const resource = useDetailResource(props.seed);
  if (!resource) {
    return (
      <DetailEmptyState
        icon={<KindIcon kind="secret" size={18} />}
        title="This Secret no longer exists"
        cause="It was removed from this environment. Its activity stays in the workspace Activity tab."
      />
    );
  }
  return <SecretDetailBody {...props} resource={resource} />;
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-0.5 break-all font-mono text-xs text-foreground">{children}</dd>
    </div>
  );
}

function SecretOverview({ resource, environment, observation, live }: {
  resource: WorkspaceResource;
  environment: { id: string; name: string } | null;
  observation: ObservationState;
  live: boolean;
}) {
  const state = secretVersionState(resource);
  const bound = specList(resource.managed?.spec?.boundWorkloads);
  const latest = observation.data?.revisionsOrExecutions[0];
  const secretSpec = { ...resource.managed?.spec, name: resource.name };
  // The variable every bound workload reads, or null when they read it under different names.
  const envName = sharedSecretVariable(secretSpec);
  const perWorkload = secretVariablesByWorkload(secretSpec);
  // With a change in progress the newest value arrives with it; otherwise (that change was discarded)
  // it arrives with the secret's next change.
  const reachesWorkloads = resource.busy
    ? 'The newest value reaches the workloads once the pending change is applied.'
    : 'The newest value reaches the workloads with the next change of this Secret, such as setting a new value.';
  return (
    <section aria-label="Secret overview" className="grid gap-3 rounded-lg border border-border bg-card p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold tracking-tight text-foreground">Secret</h2>
        {/* A fact about the value, not a second resource status: the header badge stays the one status. */}
        {state?.pendingApply && bound.length > 0 && (
          <span className="text-xs font-medium text-warning" title={reachesWorkloads}>
            Pending apply
          </span>
        )}
      </div>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-3">
        <Fact label="Name">{resource.name}</Fact>
        {environment && <Fact label="Environment">{environment.name}</Fact>}
        <Fact label="Environment variable">{envName ?? 'Differs per workload'}</Fact>
        {state ? (
          <>
            <Fact label="Current version">
              {state.version
                ? state.version.includes('projects/')
                  ? <Sensitive value={state.version} what="secret version path" className="break-all" />
                  : state.version
                : (state.hasValue ? 'Value set' : 'No value yet')}
            </Fact>
            <Fact label="Version in use">
              {state.appliedVersion
                ? state.appliedVersion.includes('projects/')
                  ? <Sensitive value={state.appliedVersion} what="secret version path" className="break-all" />
                  : state.appliedVersion
                : (bound.length > 0 ? 'Not yet in use' : 'Not in use')}
            </Fact>
          </>
        ) : (
          <Fact label="Latest version">
            {latest
              ? latest.label.includes('projects/')
                ? <Sensitive value={latest.label} what="secret version path" className="break-all" />
                : latest.label
              : live ? (observation.data ? 'None' : 'Reading from GCP…') : 'Unknown'}
          </Fact>
        )}
        {resource.region && <Fact label="Region">{resource.region}</Fact>}
      </dl>
      <div>
        <BoundWorkloadsFact
          resource={resource}
          emptyText={resource.managed ? 'Not bound to any Service or Job.' : 'Soldeck does not track bindings of Secrets that exist only in GCP.'}
        />
        {bound.length > 0 && state && (
          <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
            {envName !== null
              ? <>Injected as <code className="font-mono text-foreground/80">{envName}</code></>
              : <>Injected as {perWorkload.map((entry, index) => (
                <span key={entry.workload}>
                  {index > 0 && ', '}
                  <code className="font-mono text-foreground/80">{entry.variable}</code> on {entry.workload}
                </span>
              ))}</>}
            {!state.hasValue ? '. Set a value to mount it.' : state.pendingApply ? `. ${reachesWorkloads}` : '.'}
          </p>
        )}
      </div>
    </section>
  );
}

function SecretDetailBody({
  resource, project, environment, contextEnvironmentId, disconnected = false, initialTab, initialAction,
}: SecretDetailProps & { resource: WorkspaceResource }) {
  const { target, environment: workspaceEnvironment, loadError, rotate, operations, liveDatabaseStates } = useWorkspace();
  const access = useProjectAccess({ cloudTargetId: target.id, project: target.displayName || target.projectId });
  const firstValue = secretNeedsValue(resource);
  const setterLabel = firstValue ? 'Set value' : 'Rotate';
  const status = resourceDisplayStatus(resource, operations, liveDatabaseStates);
  const [tab, setTab] = useState(() => resolveSecretTab(initialTab));
  const live = resource.provisioned && !disconnected;
  const notProvisioned = resource.provisioned ? null : 'Available once this Secret is provisioned in GCP.';
  // Rotate has the same rule as the Resources tab row: available once provisioned. The sheet
  // itself blocks a Managed Secret while the Environment is locked.
  const rotateReason = notProvisioned ?? (disconnected ? `Reconnect this project to ${firstValue ? 'set the value of' : 'rotate'} the Secret.` : null)
    ?? access.gate(SECRET_VERSION_PERMISSION);
  const observation = useObservation(live ? observeUrl(resource, workspaceEnvironment.id) : null, {
    enabled: live,
    autoRefreshing: tab === SECRET_VERSIONS_TAB,
  });
  const structuralItems = useStructuralMenuItems(resource, disconnected);

  // `?action=rotate` opens the Rotate sheet once, on arrival, when Rotate is available.
  const actionHandled = useRef(false);
  useEffect(() => {
    if (actionHandled.current) return;
    // Wait for the access check before deciding: the gate is closed while it loads.
    if (access.loading && !notProvisioned && !disconnected) return;
    actionHandled.current = true;
    if (initialAction !== 'rotate' || rotateReason) return;
    rotate(resource);
    try {
      const url = new URL(window.location.href);
      url.searchParams.delete('action');
      window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
    } catch {
      // Ignore synthetic test URLs that cannot be updated via replaceState.
    }
  }, [access.loading, disconnected, initialAction, notProvisioned, resource, rotate, rotateReason]);

  const activityHref = workspaceHref(target.id, workspaceEnvironment.id, { tab: 'activity' });

  const layout: ResourceDetailLayoutProps = {
    kind: 'secret',
    name: resource.name,
    origin: resource.origin,
    adopted: resource.adopted,
    project,
    environment,
    contextEnvironmentId: environment ? null : (contextEnvironmentId ?? workspaceEnvironment.id),
    status,
    meta: (
      <>
        <span>Secret Manager</span>
        <span aria-hidden="true">·</span>
        <RelativeTime value={resource.updatedAt} prefix={resource.origin === 'managed' ? 'Updated' : 'Synced'} />
      </>
    ),
    consoleUrl: observation.data?.consoleUrl || resource.consoleUrl,
    // Rotate has the same rule as the Resources tab row: available once provisioned. The sheet
    // itself blocks a Managed Secret while the Environment is locked.
    primaryAction: {
      key: 'rotate',
      label: setterLabel,
      ariaLabel: `${setterLabel} ${resource.name}`,
      icon: RotateCw,
      disabled: rotateReason !== null,
      reason: rotateReason,
      onSelect: () => rotate(resource),
    },
    onRefresh: () => { void observation.load(); },
    refreshing: live && observation.loading,
    refreshDisabledReason: live ? null : (notProvisioned ?? 'Reconnect this project to read Secret Manager.'),
    autoRefresh: live ? {
      on: observation.auto,
      onChange: observation.setAuto,
      seconds: OBSERVATION_AUTO_REFRESH_MS / 1000,
    } : undefined,
    menuItems: structuralItems,
    notices: (
      <>
        {disconnected && (
          <InlineAlert tone="warning" title="Project disconnected">
            Reconnect this GCP project from Projects to read Secret Manager or change this Secret. Existing GCP resources are untouched.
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
        {live && observation.error && observation.data && (
          <InlineAlert tone="warning" title="Could not refresh">
            {observation.error} Showing what GCP returned <RelativeTime value={observation.data.observedAt} />.
          </InlineAlert>
        )}
      </>
    ),
    unavailable: live ? undefined : (
      <DetailEmptyState
        icon={<KindIcon kind="secret" size={18} />}
        title={disconnected ? 'Live data is turned off' : 'Not provisioned yet'}
        cause={disconnected
          ? 'Soldeck does not read Secret Manager or change this Secret while the project is disconnected.'
          : notProvisioned}
      />
    ),
    overview: <SecretOverview resource={resource} environment={environment} observation={observation} live={live} />,
    tabs: [{
      id: SECRET_VERSIONS_TAB,
      badge: observation.data ? observation.data.revisionsOrExecutions.length : undefined,
      content: observation.data ? (
        <div className="grid gap-6">
          <SecretVersionList
            versions={observation.data.revisionsOrExecutions}
            setValue={{ onSelect: () => rotate(resource), reason: rotateReason }}
          />
          {/* Who added, enabled or destroyed versions, as GCP recorded it (formerly the Logs & Metrics tab). */}
          <ObservationLogs observation={observation} kind="secret" title="Recent changes in GCP" />
        </div>
      ) : observation.error ? (
        <DetailErrorState
          title="Could not read this Secret from GCP"
          cause={observation.error}
          onRetry={() => void observation.load()}
          retrying={observation.loading}
        />
      ) : (
        <DetailLoadingState>Reading versions from GCP…</DetailLoadingState>
      ),
    }],
    settings: canEditResource(resource) ? (
      <ResourceConfigurationSettings
        resource={resource}
        disconnected={disconnected}
        description="The Services and Jobs this Secret is bound to, and the variable name each one reads it under. Bound workloads receive it as an environment variable."
      />
    ) : undefined,
    dangerZone: canDeleteResource(resource) ? <ResourceDeleteAction resource={resource} disconnected={disconnected} /> : undefined,
    tab,
    onTabChange: setTab,
    initialTab,
  };

  return (
    <ResourceDetailLayout {...layout}>
      <ResourceFormSheet />
      <RotateSecretSheet />
      <RemoveResourceDialog />
      <Toaster />
    </ResourceDetailLayout>
  );
}
