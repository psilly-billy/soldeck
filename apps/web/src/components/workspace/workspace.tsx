'use client';

/**
 * Workspace shell shared by two explicit scopes:
 * - Environment workspace (`/projects/{id}/environments/{envId}`): Overview, Resources,
 *   Deployments, Activity, and Environment Settings.
 * - Project area (`/projects/{id}?tab=map|billing|access|apis|settings`): Map, Cost & Billing,
 *   Access & setup, APIs, and Project Settings.
 *
 * Both levels share `WorkspaceProvider` so data stays in sync without duplicating polling.
 */
import { useId, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  ChevronDown, ArrowLeft, ArrowUpRight, Boxes, Cloud, Cpu, DollarSign, History, LayoutDashboard, LoaderCircle, MapPin,
  Network, RefreshCw, Rocket, Settings2, ShieldCheck,
} from 'lucide-react';
import { cn } from 'cn';
import type { AuditLogEntry, CloudTarget, Environment, ExternalResource, ProjectEnvironment } from '@soldeck/core';
import { Breadcrumbs } from '@/components/breadcrumbs';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { Sensitive, useSensitivePreferences } from '@/components/sensitive';
import { fetchWhenFree } from '@/lib/change-queue';
import { VERBS } from '@/lib/ui-labels';
import { projectHref, workspaceHref, type WorkspaceScope } from '@/lib/workspace-urls';
import { Button, buttonVariants } from '@/components/ui/button';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { ActivityTab } from './activity-tab';
import { AgentProposalsSection } from './agent-proposals';
import { ServiceCopySection } from './service-copy';
import { ApiProposalsNotice } from './api-proposals';
import { ApisTab } from './apis-tab';
import { BillingTab } from './billing-tab';
import { IamProvider, useIam } from './iam-context';
import { IamTab } from './iam-tab';
import { useAccessAdvancedUrl } from './use-access-advanced';
import { DeployButton } from './deploy-button';
import { DeploymentsTab } from './deployments-tab';
import { EnvironmentSwitcher } from './environment-switcher';
import { LiveActivityBar } from './live-activity';
import { MapTab, MapTabBadge } from './map-tab';
import { NewResourceMenu } from './new-resource-menu';
import { OpenDriftProvider } from './open-drift-context';
import { InlineAlert, SectionHeader, StatusBadge } from './primitives';
import { statusFromCloudTarget } from './resource-status';
import { RemoveResourceDialog } from './remove-resource-dialog';
import { OwnershipChangeSheet } from '@/components/services/ownership-change-sheet';
import { ResourceFormSheet } from './resource-form-sheet';
import { RotateSecretSheet } from './rotate-secret-sheet';
import { adoptionEnvironmentOptions } from './adoption-targets';
import { OverviewTab } from './overview-tab';
import { ResourcesTab } from './resources-tab';
import { SettingsTab } from './settings-tab';
import { Toaster } from './toaster';
import { WorkspaceProvider, useWorkspace, type WorkspaceLocation, type WorkspaceTab } from './workspace-context';
import { WorkspaceInspector } from './workspace-inspector';
import { useConsoleHref } from '@/components/google-account';
import { RecordsCopyLineView } from '@/components/records-copy/records-copy-line';

const ENVIRONMENT_TABS: { id: WorkspaceTab; label: string; icon: typeof Boxes }[] = [
  { id: 'overview', label: 'Overview', icon: LayoutDashboard },
  { id: 'resources', label: 'Resources', icon: Boxes },
  { id: 'deployments', label: 'Deployments', icon: Rocket },
  { id: 'activity', label: 'Activity', icon: History },
  { id: 'settings', label: 'Environment settings', icon: Settings2 },
];

const PROJECT_TABS: { id: WorkspaceTab; label: string; icon: typeof Boxes }[] = [
  { id: 'map', label: 'Map', icon: Network },
  { id: 'billing', label: 'Cost & Billing', icon: DollarSign },
  { id: 'access', label: 'Access & setup', icon: ShieldCheck },
  { id: 'apis', label: 'APIs', icon: Cpu },
  { id: 'settings', label: 'Project settings', icon: Settings2 },
];

function WorkspaceHeader({
  disconnected,
  scope,
}: {
  disconnected: boolean;
  scope: WorkspaceScope;
}) {
  const consoleHref = useConsoleHref();
  const { target, environment, environments, contextEnvParam, syncing, sync, activeItems, openActivity } = useWorkspace();
  const { hideProjectIds } = useSensitivePreferences();
  // Small screens: the project facts and links fold behind one toggle so the tabs start near the top.
  const [detailsOpen, setDetailsOpen] = useState(false);
  const detailsId = useId();
  const connectionStatus = statusFromCloudTarget(target.status, disconnected);
  const needsApproval = activeItems.some(item => item.phase === 'needs_confirmation');
  const isProject = scope === 'project';
  const projectHomeHref = projectHref(target.id, { env: environment.id });
  const backEnvironment = contextEnvParam
    ? (environments?.find(env => env.id === contextEnvParam) ?? (environment.id === contextEnvParam ? environment : environments?.find(env => env.isDefault) ?? environment))
    : (environments?.find(env => env.isDefault) ?? environment);

  return (
    <>
      {/* The heading below already links the project and environment; small screens skip the trail. */}
      <Breadcrumbs
        className="mb-4 max-md:hidden"
        project={{ id: target.id, projectId: target.projectId }}
        projectHref={isProject ? undefined : projectHomeHref}
        environment={isProject ? null : environment.name}
      />

      <header className="flex flex-wrap items-start justify-between gap-x-6 gap-y-2.5 md:gap-y-4">
        <div className="flex min-w-0 items-start gap-3.5">
          <span className="icon-tile mt-0.5 max-md:hidden"><Cloud size={20} strokeWidth={1.7} aria-hidden="true" /></span>
          <div className="min-w-0">
            {/* The level, easy to see: the project page and an environment page look alike otherwise. */}
            <p
              className={cn(
                'inline-flex rounded-md px-2 py-0.5 text-xs font-semibold uppercase tracking-wider max-md:sr-only',
                isProject ? 'bg-primary/10 text-primary' : 'bg-muted text-foreground',
              )}
            >
              {isProject ? 'Project' : 'Environment'}
            </p>
            <div className="mt-0.5 flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
              {isProject ? (
                <h1 className="min-w-0 break-all font-mono text-lg font-semibold leading-tight tracking-tight md:text-[1.375rem]">
                  <Sensitive value={target.projectId} what="project ID" kind="project-id" className="break-all" />
                </h1>
              ) : (
                <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                  <h1 className="min-w-0 break-all font-mono text-lg font-semibold leading-tight tracking-tight md:text-[1.375rem]">
                    <Link
                      href={projectHomeHref}
                      aria-label={hideProjectIds ? 'Project' : undefined}
                      className="rounded transition-colors hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                    >
                      <Sensitive value={target.projectId} what="project ID" kind="project-id" interactive={false} className="break-all" />
                    </Link>
                  </h1>
                  <span aria-hidden="true" className="text-lg leading-tight text-muted-foreground/60 md:text-[1.375rem]">/</span>
                  <EnvironmentSwitcher disconnected={disconnected} scope="environment" />
                </div>
              )}
              <StatusBadge status={connectionStatus} />
              <button
                type="button"
                className="inline-flex items-center gap-1 rounded text-xs font-medium text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring md:hidden"
                aria-expanded={detailsOpen}
                aria-controls={detailsId}
                onClick={() => setDetailsOpen(open => !open)}
              >
                {isProject ? 'Details' : 'Project'}
                <ChevronDown className={cn('size-3.5 transition-transform', detailsOpen && 'rotate-180')} aria-hidden="true" />
              </button>
            </div>
            <div id={detailsId} className={cn(!detailsOpen && 'max-md:hidden')}>
            <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
              {target.displayName && target.displayName !== target.projectId && (
                <span title="The project's name in Soldeck (change it in Project settings)">Name: {target.displayName}</span>
              )}
              <span className="inline-flex items-center gap-1 font-mono"><MapPin size={11} aria-hidden="true" />{target.defaultRegion}</span>
              <a
                href={consoleHref(`https://console.cloud.google.com/home/dashboard?project=${encodeURIComponent(target.projectId)}`)}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-0.5 rounded transition-colors hover:text-foreground"
              >
                GCP Console<ArrowUpRight size={12} aria-hidden="true" />
              </a>
            </div>
            {!isProject && (
              <nav aria-label="Project pages" className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                <span className="font-medium text-foreground/80">Project pages:</span>
                {PROJECT_TABS.map(({ id, label }, index) => (
                  <span key={id} className="inline-flex items-center gap-2">
                    {index > 0 && <span aria-hidden="true" className="text-muted-foreground/50">·</span>}
                    <Link
                      href={projectHref(target.id, { tab: id, env: environment.id })}
                      className="rounded underline decoration-muted-foreground/40 underline-offset-2 transition-colors hover:text-foreground hover:decoration-current focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                    >
                      {label}
                    </Link>
                  </span>
                ))}
              </nav>
            )}
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {isProject && backEnvironment && (
            <Link
              href={workspaceHref(target.id, backEnvironment.id)}
              className={buttonVariants({ variant: 'outline' })}
            >
              <ArrowLeft aria-hidden="true" />
              Back to environment: {backEnvironment.name}
            </Link>
          )}
          {isProject && <EnvironmentSwitcher disconnected={disconnected} scope="project" />}
          <Button type="button" variant="outline" disabled={syncing || disconnected} onClick={() => void sync()}>
            <RefreshCw className={cn(syncing && 'animate-spin')} aria-hidden="true" />
            {syncing ? VERBS.syncing : VERBS.sync}
          </Button>
          {!isProject && activeItems.length > 0 && (
            <Button
              type="button"
              variant="outline"
              onClick={() => openActivity()}
              aria-label={`${activeItems.length} running. Open Activity.`}
            >
              <LoaderCircle
                className={cn('animate-spin motion-reduce:animate-none', needsApproval ? 'text-warning' : 'text-primary')}
                aria-hidden="true"
              />
              <span className="tabular-nums">{activeItems.length} running</span>
            </Button>
          )}
          {!isProject && <NewResourceMenu disconnected={disconnected} variant="outline" />}
          {!isProject && <DeployButton disconnected={disconnected} />}
        </div>
      </header>
    </>
  );
}

function ProjectAccessTab({
  disconnected,
  googleEmail,
  onReconnect,
}: {
  disconnected: boolean;
  googleEmail?: string | null;
  onReconnect?: () => void;
}) {
  const [advancedOpen, setAdvancedOpen] = useAccessAdvancedUrl();

  return (
    <section className="grid max-w-5xl gap-5" aria-label="Access & setup">
      <SectionHeader
        title="Access & setup"
        icon={<ShieldCheck size={15} className="text-muted-foreground" aria-hidden="true" />}
        description="What your Google account can do in this project, who else has access, and the project's service accounts."
      />
      <IamTab
        googleEmail={googleEmail}
        disconnected={disconnected}
        onReconnect={onReconnect}
        embedded
        collapsibleAdvanced
        advancedOpen={advancedOpen}
        onAdvancedOpenChange={setAdvancedOpen}
      />
    </section>
  );
}

function ProjectApisTab({ disconnected }: { disconnected: boolean }) {
  const { target } = useWorkspace();
  const { reload } = useIam();

  return (
    <section className="grid max-w-5xl gap-5" aria-label="Google Cloud APIs">
      <SectionHeader
        title="Google Cloud APIs"
        icon={<Cpu size={15} className="text-muted-foreground" aria-hidden="true" />}
        description={(
          <>
            See which Google Cloud APIs are enabled on{' '}
            <Sensitive value={target.projectId} what="project ID" kind="project-id" />, enable new ones, or disable ones you no longer use.
          </>
        )}
      />
      <ApisTab
        targetId={target.id}
        projectId={target.projectId}
        disconnected={disconnected}
        onMutated={() => void reload()}
      />
    </section>
  );
}

function WorkspaceOwnershipSheets() {
  const {
    environment, environments, contextEnvParam, adopting, openAdopt, releasing, openRelease, ownershipChanges, refresh, refreshInventory,
  } = useWorkspace();
  const activeResource = adopting ?? releasing;
  const action = releasing ? 'release' : 'adopt';
  const existingChange = activeResource
    ? ownershipChanges.find(item =>
      item.action === action &&
      ['planning', 'awaiting_confirmation', 'executing', 'recovery_required'].includes(item.status) &&
      item.identity.nativeName === activeResource.name &&
      item.identity.region === activeResource.region) ?? null
    : null;
  const { options: envOptions, defaultEnvironmentId: defaultEnvId } = adoptionEnvironmentOptions(environments, environment, contextEnvParam);

  return (
    <OwnershipChangeSheet
      open={Boolean(activeResource)}
      onOpenChange={open => {
        if (!open) {
          openAdopt(null);
          openRelease(null);
        }
      }}
      action={action}
      resourceId={activeResource?.id ?? ''}
      serviceName={activeResource?.name ?? ''}
      region={activeResource?.region ?? ''}
      environments={envOptions}
      defaultEnvironmentId={defaultEnvId}
      existingChange={existingChange}
      onSettled={() => {
        void refresh();
        void refreshInventory();
      }}
    />
  );
}

/** The install-wide Settings page, Install section. */
export const INSTALL_SETTINGS_HREF = '/settings#install';

/**
 * Shown when an environment was made by another Soldeck install: it came from a copy of that
 * install's database, or was rebuilt from its records.
 * Changes still work: the server asks "Are you sure?". On the project area, lists
 * every such environment.
 */
function InstallConflictBanner({ scope }: { scope: WorkspaceScope }) {
  const { environment, environments } = useWorkspace();
  const affected = scope === 'project'
    ? (environments ?? []).filter(item => item.installConflict)
    : environment.installConflict ? [environment] : [];
  if (!affected.length) return null;
  const [first] = affected;
  return (
    <InlineAlert tone="warning" title="Made by another Soldeck install" className="mt-4">
      <p>{first.installConflict!.reason}</p>
      {scope === 'project' && (
        <p className="mt-1">Affected: {affected.map(item => item.name).join(', ')}.</p>
      )}
      <p className="mt-1">
        The original install may still change these resources, so Soldeck asks you to confirm each change.
        The recommended fix is in{' '}
        <Link href={INSTALL_SETTINGS_HREF} className="font-medium underline underline-offset-2">
          Soldeck settings, under Install
        </Link>
        : let this install take over from the original.
        {scope === 'environment' && ' You can also make Soldeck forget this environment (Environment settings, Danger zone); its cloud resources stay as they are.'}
      </p>
    </InlineAlert>
  );
}

function WorkspaceBody({
  disconnected, deletedInGoogleAt = null, googleEmail, scope,
}: {
  disconnected: boolean;
  deletedInGoogleAt?: string | null;
  googleEmail?: string | null;
  scope: WorkspaceScope;
}) {
  const router = useRouter();
  const { tab, setTab, resources, deployments, loadError, ready, target, environment, architectureSummary, lastSyncedAt, refresh, recordsCopy } = useWorkspace();
  const [reconnectOpen, setReconnectOpen] = useState(false);
  const isProject = scope === 'project';
  const tabs = isProject ? PROJECT_TABS : ENVIRONMENT_TABS;
  const counts: Partial<Record<WorkspaceTab, number>> = {
    resources: resources.length,
    deployments: deployments.length,
  };

  return (
    <IamProvider targetId={target.id} disconnected={disconnected}
      autoCheck={!disconnected && target.status === 'healthy'}>
      <OpenDriftProvider targetId={target.id} refreshKey={`${architectureSummary?.discoveredAt ?? ''}|${lastSyncedAt ?? ''}`}>
        <WorkspaceHeader disconnected={disconnected} scope={scope} />

        <InstallConflictBanner scope={scope} />

        {disconnected && deletedInGoogleAt && (
          <InlineAlert tone="warning" title="Project deleted in Google Cloud" className="mt-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0 flex-1">
                <p>
                  This project was deleted in Google Cloud. What you see here is Soldeck&apos;s last record of it, and nothing
                  can be changed. Google keeps a deleted project for 30 days: until then you can restore it from the list
                  of deleted projects.
                </p>
              </div>
              <Link href="/" className={buttonVariants({ variant: 'outline', size: 'sm' })}>Deleted projects</Link>
            </div>
          </InlineAlert>
        )}
        {disconnected && !deletedInGoogleAt && (
          <InlineAlert tone="warning" title="Project disconnected" className="mt-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0 flex-1">
                <p>
                  Reconnect this GCP project to sync, deploy, or change resources. Existing GCP resources are untouched.
                </p>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setReconnectOpen(true)}
              >
                <RefreshCw className="size-3.5" aria-hidden="true" />
                Reconnect
              </Button>
            </div>
          </InlineAlert>
        )}
        {loadError && (
          <InlineAlert title="Live data is out of date" className="mt-4">{loadError}</InlineAlert>
        )}

        <LiveActivityBar />

        {!isProject && <ServiceCopySection disconnected={disconnected} />}
        {!isProject && <AgentProposalsSection disconnected={disconnected} />}
        {/* Proposals to turn on an API are about the project: they show on its APIs page, and everywhere else as one line. */}
        {!(isProject && tab === 'apis') && (
          <ApiProposalsNotice targetId={target.id} environmentId={isProject ? undefined : environment.id} disconnected={disconnected} />
        )}

        <Tabs value={tab} onValueChange={value => setTab(value as WorkspaceTab)} className="mt-4 min-w-0 gap-6 md:mt-6">
          <div className="tab-scroll border-b border-border">
            <TabsList variant="line" aria-label={isProject ? 'Project sections' : 'Environment sections'} className="gap-5">
              {tabs.map(({ id, label, icon: Icon }) => (
                <TabsTrigger key={id} value={id} className="gap-2 px-0.5 pb-3">
                  <Icon size={15} aria-hidden="true" />
                  {label}
                  {!isProject && ready && typeof counts[id] === 'number' && counts[id]! > 0 && (
                    <span className="rounded-md bg-muted px-1.5 py-0.5 font-mono text-[11px] font-medium leading-none tabular-nums text-muted-foreground">
                      {counts[id]}
                    </span>
                  )}
                  {isProject && id === 'map' && <MapTabBadge />}
                </TabsTrigger>
              ))}
            </TabsList>
          </div>
          {isProject ? (
            <>
              <TabsContent value="map" className="min-w-0"><MapTab disconnected={disconnected} /></TabsContent>
              <TabsContent value="billing" className="min-w-0"><BillingTab disconnected={disconnected} /></TabsContent>
              <TabsContent value="access" className="min-w-0">
                <ProjectAccessTab
                  disconnected={disconnected}
                  googleEmail={googleEmail}
                  onReconnect={() => setReconnectOpen(true)}
                />
              </TabsContent>
              <TabsContent value="apis" className="min-w-0"><ProjectApisTab disconnected={disconnected} /></TabsContent>
              <TabsContent value="settings" className="min-w-0">
                <SettingsTab scope="project" disconnected={disconnected} />
              </TabsContent>
            </>
          ) : (
            <>
              <TabsContent value="overview" className="min-w-0"><OverviewTab disconnected={disconnected} /></TabsContent>
              <TabsContent value="resources" className="min-w-0"><ResourcesTab /></TabsContent>
              <TabsContent value="deployments" className="min-w-0"><DeploymentsTab /></TabsContent>
              <TabsContent value="activity" className="min-w-0"><ActivityTab /></TabsContent>
              <TabsContent value="settings" className="min-w-0">
                <SettingsTab scope="environment" disconnected={disconnected} />
              </TabsContent>
            </>
          )}
        </Tabs>

        {/* From the poll, so it follows the worker's writes while the page stays open. */}
        {!isProject && recordsCopy && <RecordsCopyLineView status={recordsCopy} projectId={target.projectId} />}

        {!isProject && <ResourceFormSheet />}
        {/* Also in the Project area: "Delete from Google Cloud" on a resource that is in no environment
            (the only place an outside schedule is usually listed) opens this dialog. */}
        <RemoveResourceDialog />
        <RotateSecretSheet />
        <WorkspaceOwnershipSheets />
        <WorkspaceInspector />
        <ConfirmDialog
          open={reconnectOpen}
          onOpenChange={setReconnectOpen}
          title={<>Reconnect <Sensitive value={target.projectId} what="project ID" kind="project-id" />?</>}
          description="Its environments and history come back, and Soldeck checks the connection."
          confirmLabel="Reconnect"
          pendingLabel="Reconnecting…"
          onConfirm={async () => {
            const response = await fetchWhenFree(`/api/cloud-targets/${encodeURIComponent(target.id)}/reconnect`, {
              method: 'POST',
              cache: 'no-store',
            });
            if (!response.ok) {
              const body = (await response.json().catch(() => ({}))) as { error?: string };
              throw new Error(body.error || 'Could not reconnect the project. Try again.');
            }
            setReconnectOpen(false);
            router.refresh();
            void refresh();
          }}
        />
        <Toaster />
      </OpenDriftProvider>
    </IamProvider>
  );
}

/**
 * Unified workspace shell for an Environment (`scope="environment"`, breadcrumb
 * `Projects > {project} > {environment}`) or a Project area (`scope="project"`, breadcrumb
 * `Projects > {project}`).
 */
export function Workspace({
  target, environment, environments, initialExternalResources, initialAuditEntries,
  disconnected = false, deletedInGoogleAt = null, scope = 'environment', contextEnvParam = null, initialTab, initialLocation, googleEmail,
}: {
  target: CloudTarget;
  environment: Environment;
  /** Every environment of the project, default first, for the environment switcher. */
  environments?: ProjectEnvironment[];
  initialExternalResources: ExternalResource[];
  initialAuditEntries: AuditLogEntry[];
  /**
   * @deprecated Ignored. Breadcrumbs are driven by `scope`.
   * Kept so existing callers keep compiling.
   */
  breadcrumbs?: unknown;
  disconnected?: boolean;
  /** When the project was deleted in Google Cloud (ISO), for a project in the deleted list. */
  deletedInGoogleAt?: string | null;
  /** Whether to render the environment workspace or the project-level area. */
  scope?: WorkspaceScope;
  /** Validated `?env=` environment id on the project area, kept across project tabs. */
  contextEnvParam?: string | null;
  /** Tab to open. Ignored when `initialLocation` is given. Defaults to Overview (env) or Map (project). */
  initialTab?: WorkspaceTab;
  /** Tab plus its sub-state (kind filter, map view, settings section), resolved from the URL. */
  initialLocation?: WorkspaceLocation;
  googleEmail?: string | null;
}) {
  const router = useRouter();
  return (
    <WorkspaceProvider
      key={`${scope}:${environment.id}:${target.id}`}
      target={target}
      environment={environment}
      environments={environments}
      initialExternalResources={initialExternalResources}
      initialAuditEntries={initialAuditEntries}
      scope={scope}
      contextEnvParam={contextEnvParam}
      onNavigateExternal={href => router.push(href)}
      onReplaceExternal={href => router.replace(href)}
      initialTab={initialTab}
      initialLocation={initialLocation}
    >
      <WorkspaceBody disconnected={disconnected} deletedInGoogleAt={deletedInGoogleAt} googleEmail={googleEmail} scope={scope} />
    </WorkspaceProvider>
  );
}
