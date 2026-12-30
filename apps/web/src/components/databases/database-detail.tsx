'use client';

/**
 * The Database detail page: `/databases/{origin}/{id}`.
 *
 *   Overview · Connections · Backups & restore · Logs & Metrics · Settings
 *
 * - Connections: how to connect, users, logical databases, read replicas, and the Jobs that run
 *   migrations against it (everything that reaches the instance).
 * - Backups & restore: backups, restore, clone, and Import / Export to Cloud Storage (everything
 *   that moves data in or out of the instance).
 *
 * The old ten tab ids (`connect`, `users`, `databases`, `replicas`, `migrations`, `backups`,
 * `transfer`, `import`, `export`, `metrics`, `logs`) still work: they open the group and scroll to
 * the section.
 *
 * It replaces the Inspector sheet and the Manage sheet. Everything runs inside the workspace
 * provider (standalone), so operations, typed confirmations, locks and permission checks are the ones
 * the workspace uses.
 */
import { useState, type ReactNode } from 'react';
import { DatabaseBackup } from 'lucide-react';
import { RelativeTime } from '@/components/relative-time';
import { useProjectAccess } from '@/components/project-access';
import { DATABASE_BACKUP_PERMISSION } from '@/components/workspace/resource-permissions';
import {
  DetailEmptyState, DetailErrorState, DetailLoadingState,
} from '@/components/resource-detail/detail-states';
import {
  DATABASE_BACKUP_SECTIONS, DATABASE_BACKUPS_TAB, DATABASE_CONNECTION_SECTIONS, DATABASE_CONNECTIONS_TAB,
  DETAIL_TAB_SPECS, OBSERVABILITY_TAB, resolveDetailTab,
} from '@/components/resource-detail/detail-tabs';
import {
  DetailSection, DetailSections, ResourceDetailLayout, type ResourceDetailLayoutProps,
} from '@/components/resource-detail/resource-detail-layout';
import {
  ObservationLogs, ObservationObservedAt, OBSERVATION_AUTO_REFRESH_MS, observeUrl, useObservation,
} from '@/components/resource-detail/resource-observation';
import {
  ResourceConfigurationSettings, ResourceDeleteAction, canDeleteResource, canEditResource, useStructuralMenuItems,
} from '@/components/resource-detail/resource-settings';
import {
  ResourceActivityFocus, useDetailResource, type DetailResourceSeed,
} from '@/components/resource-detail/resource-workspace';
import {
  DatabaseInstanceOverview, useDatabaseManage,
} from '@/components/workspace/database-manage';
import { resolvedDatabaseEngine } from '@/components/workspace/database-manage-model';
import { DatabaseMetricsPanel } from '@/components/workspace/database-metrics-panel';
import { LiveActivityBar } from '@/components/workspace/live-activity';
import type { WorkspaceResource } from '@/components/workspace/model';
import { InlineAlert, KindIcon } from '@/components/workspace/primitives';
import { WatchedResourceAlertsPanel } from '@/components/alerts/watched-resource-alerts';
import { RemoveResourceDialog } from '@/components/workspace/remove-resource-dialog';
import { ResourceFormSheet } from '@/components/workspace/resource-form-sheet';
import { Toaster } from '@/components/workspace/toaster';
import { useWorkspace } from '@/components/workspace/workspace-context';
import { errorMessage } from '@/lib/api';
import { workspaceHref } from '@/lib/workspace-urls';
import { BackupConfirmDialog, backupStoppedReason } from './backup-confirm';
import { databaseDisplayStatus } from './database-status';
import { ACTIVE_OPERATION_STATES } from '@/lib/active-states';

const BACKUP_IN_FLIGHT = 'A backup of this Database is in progress. Follow it on the Activity tab.';

/** Old tab ids that still open the right tab (and section). */
export const DATABASE_TAB_ALIASES = DETAIL_TAB_SPECS.database.aliases;

/** The tab `?tab=` asks for, with old ids mapped to their group. Unknown ids open the Overview. */
export function resolveDatabaseTab(raw: string | null | undefined): string {
  return resolveDetailTab('database', raw).tab;
}

export interface DatabaseDetailProps {
  seed: DetailResourceSeed;
  project: { id: string; projectId: string };
  /** The database's own environment. `null` for a database that exists only in GCP. */
  environment: { id: string; name: string } | null;
  /** For a database with no environment: the environment the visitor came from. */
  contextEnvironmentId?: string | null;
  disconnected?: boolean;
  /** `?tab=` of the page URL. */
  initialTab?: string | null;
}

type BaseLayout = Omit<ResourceDetailLayoutProps, 'overview' | 'tabs' | 'observability' | 'settings' | 'dangerZone' | 'unavailable' | 'children' | 'onRefresh'>;

export function DatabaseDetailView(props: DatabaseDetailProps) {
  const resource = useDetailResource(props.seed);
  if (!resource) {
    return (
      <DetailEmptyState
        icon={<KindIcon kind="database" size={18} />}
        title="This Database no longer exists"
        cause="It was removed from this environment. Its activity stays in the workspace Activity tab."
      />
    );
  }
  return <DatabaseDetailBody {...props} resource={resource} />;
}

function DatabaseDetailBody({
  resource, project, environment, contextEnvironmentId, disconnected = false, initialTab,
}: DatabaseDetailProps & { resource: WorkspaceResource }) {
  const {
    target, environment: workspaceEnvironment, operations, liveDatabaseStates, runOperation, notify, loadError, refresh,
  } = useWorkspace();
  const { gate } = useProjectAccess({ cloudTargetId: target.id, project: target.displayName || target.projectId });
  const [tab, setTab] = useState(() => resolveDatabaseTab(initialTab));
  const [starting, setStarting] = useState(false);
  const [confirmingBackup, setConfirmingBackup] = useState(false);
  const structuralItems = useStructuralMenuItems(resource, disconnected);
  const live = resource.provisioned && !disconnected;
  const notProvisioned = resource.provisioned ? null : 'Available once this Database is provisioned in GCP.';

  // "Back up": the same Operation, disabling and failure toast as the Resources tab row.
  const backupInFlight = operations.some(operation =>
    operation.resourceId === resource.id &&
    operation.operationType === 'db_backup' &&
    ACTIVE_OPERATION_STATES.has(operation.status));
  const backupBusy = starting || backupInFlight;
  const stoppedReason = backupStoppedReason(liveDatabaseStates[resource.id]);
  const backupReason = notProvisioned ?? (disconnected ? 'Reconnect this project to back up the Database.' : null)
    ?? (backupInFlight ? BACKUP_IN_FLIGHT : null) ?? stoppedReason ?? gate(DATABASE_BACKUP_PERMISSION);

  async function backUp() {
    setStarting(true);
    try {
      await runOperation({ operationType: 'db_backup', ownership: resource.origin, resourceId: resource.id });
    } catch (error) {
      notify({
        tone: 'danger',
        title: `Could not back up Database ${resource.name}`,
        description: errorMessage(error, 'The Operation could not be started. Try again.'),
      });
    } finally {
      setStarting(false);
    }
  }

  const status = databaseDisplayStatus(resource, operations, liveDatabaseStates);
  const activityHref = workspaceHref(target.id, workspaceEnvironment.id, { tab: 'activity' });

  const base: BaseLayout = {
    kind: 'database',
    name: resource.name,
    origin: resource.origin,
    adopted: resource.adopted,
    project,
    environment,
    contextEnvironmentId: environment ? null : (contextEnvironmentId ?? workspaceEnvironment.id),
    status,
    meta: (
      <>
        <span>Cloud SQL</span>
        {resource.region && <><span aria-hidden="true">·</span><span className="font-mono">{resource.region}</span></>}
        <span aria-hidden="true">·</span>
        <RelativeTime value={resource.updatedAt} prefix={resource.origin === 'managed' ? 'Updated' : 'Synced'} />
      </>
    ),
    consoleUrl: resource.consoleUrl,
    // The backup is a real, billed Operation: the button only opens the confirmation.
    primaryAction: {
      key: 'backup',
      label: 'Back up',
      ariaLabel: `Back up ${resource.name}`,
      icon: DatabaseBackup,
      variant: 'outline',
      disabled: backupReason !== null,
      reason: backupReason,
      busy: backupBusy,
      onSelect: () => setConfirmingBackup(true),
    },
    menuItems: structuralItems,
    notices: (
      <>
        {disconnected && (
          <InlineAlert tone="warning" title="Project disconnected">
            Reconnect this GCP project from Projects to read live Cloud SQL data or change this Database. Existing GCP resources are untouched.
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
    ),
    tab,
    onTabChange: setTab,
    initialTab,
  };

  const settings = canEditResource(resource) ? (
    <ResourceConfigurationSettings
      resource={resource}
      disconnected={disconnected}
      description="Machine size, storage, backups, networking, read replicas and bound workloads. Soldeck shows a preview of every change before applying it."
    />
  ) : undefined;
  const dangerZone = canDeleteResource(resource)
    ? <ResourceDeleteAction resource={resource} disconnected={disconnected} />
    : undefined;
  const dialogs = (
    <>
      <BackupConfirmDialog
        open={confirmingBackup}
        onOpenChange={setConfirmingBackup}
        databaseName={resource.name}
        onConfirm={backUp}
      />
      <ResourceFormSheet />
      <RemoveResourceDialog />
      <Toaster />
    </>
  );

  if (!live) {
    return (
      <ResourceDetailLayout
        {...base}
        onRefresh={() => { void refresh(); }}
        unavailable={disconnected ? (
          <DetailEmptyState
            icon={<KindIcon kind="database" size={18} />}
            title="Live data is turned off"
            cause="Soldeck does not read Cloud SQL or change this Database while the project is disconnected."
          />
        ) : (
          <DetailEmptyState
            icon={<KindIcon kind="database" size={18} />}
            title="Not provisioned yet"
            cause={notProvisioned}
          />
        )}
        overview={null}
        observability={<></>}
        settings={settings}
        dangerZone={dangerZone}
      >
        {dialogs}
      </ResourceDetailLayout>
    );
  }

  return (
    <LiveDatabaseDetail resource={resource} base={base} tab={tab} setTab={setTab} settings={settings} dangerZone={dangerZone}>
      {dialogs}
    </LiveDatabaseDetail>
  );
}

/** The page once the instance exists in GCP and the project is connected: every Cloud SQL read runs. */
function LiveDatabaseDetail({ resource, base, tab, setTab, settings, dangerZone, children }: {
  resource: WorkspaceResource;
  base: BaseLayout;
  tab: string;
  setTab: (tab: string) => void;
  settings: ReactNode;
  dangerZone: ReactNode;
  children: ReactNode;
}) {
  const { environment, reportDatabaseState, refresh, managed, resources, locked, lockReason, openForm } = useWorkspace();
  const manage = useDatabaseManage(resource, tab);
  const observation = useObservation(observeUrl(resource, environment.id), {
    autoRefreshing: tab === OBSERVABILITY_TAB,
    onData: next => {
      if (next.databaseOverview?.state) {
        reportDatabaseState(resource.id, {
          state: next.databaseOverview.state,
          activationPolicy: next.databaseOverview.activationPolicy,
          diskSizeGb: next.databaseOverview.diskSizeGb,
        });
      }
    },
  });
  const details = manage.details;
  const observed = observation.data?.databaseOverview;
  const engine = resolvedDatabaseEngine(details?.data, resource, observed);

  const overview = !details?.data && !observed ? (
    details?.error
      ? (
        <DetailErrorState
          title="Could not read this Database from Cloud SQL"
          cause={details.error}
          onRetry={() => { manage.reload(); void observation.load(); }}
          retrying={observation.loading}
        />
      )
      : <DetailLoadingState>Loading Cloud SQL data…</DetailLoadingState>
  ) : (
    <div className="grid gap-4">
      {details?.error && (
        <InlineAlert tone="warning" title="Could not refresh">{details.error}</InlineAlert>
      )}
      <DatabaseInstanceOverview
        resource={resource}
        details={details?.data ?? null}
        observed={observed}
        queue={manage.queue}
        busy={manage.busy}
      />
      {resource.origin === 'managed' && !resource.adopted && (
        <WatchedResourceAlertsPanel
          targetType="database"
          targetName={resource.name}
          managed={managed}
          locked={locked}
          lockReason={lockReason}
          onAddAlert={() => openForm('alert', undefined, { initialSpec: { target: { type: 'database', name: resource.name } } })}
          onEditAlert={alertName => {
            const row = resources.find(item => item.kind === 'alert' && item.origin === 'managed' && item.name === alertName);
            if (row) openForm('alert', row);
          }}
        />
      )}
    </div>
  );

  const connections = (
    <DetailSections label="Connections sections" sections={DATABASE_CONNECTION_SECTIONS}>
      {DATABASE_CONNECTION_SECTIONS.map(section => (
        <DetailSection key={section.id} id={section.id} title={section.label}>
          {manage.panels[section.id]}
        </DetailSection>
      ))}
    </DetailSections>
  );

  const backups = (
    <DetailSections label="Backups and restore sections" sections={DATABASE_BACKUP_SECTIONS}>
      {DATABASE_BACKUP_SECTIONS.map(section => (
        <DetailSection key={section.id} id={section.id} title={section.label}>
          {manage.panels[section.id]}
        </DetailSection>
      ))}
    </DetailSections>
  );

  const observability = (
    <div className="grid gap-6">
      <ObservationObservedAt observation={observation} />
      {observation.error && observation.data && (
        <InlineAlert tone="warning" title="Could not refresh">
          {observation.error} Showing what GCP returned <RelativeTime value={observation.data.observedAt} />.
        </InlineAlert>
      )}
      <section className="grid gap-3" aria-label="Metrics">
        <h2 className="text-sm font-semibold tracking-tight text-foreground">Metrics</h2>
        {tab === OBSERVABILITY_TAB && <DatabaseMetricsPanel databaseId={resource.id} engine={engine} />}
      </section>
      <ObservationLogs observation={observation} kind="database" />
    </div>
  );

  return (
    <ResourceDetailLayout
      {...base}
      consoleUrl={observation.data?.consoleUrl || base.consoleUrl}
      onRefresh={() => {
        // Everything the page shows: workspace data (status, operations), every Cloud SQL read of
        // the open tab, and the live observation. Metrics re-read through the layout's refresh key.
        void refresh();
        manage.reload();
        void observation.load();
      }}
      refreshing={observation.loading || (!manage.details && !observation.data)}
      autoRefresh={{
        on: observation.auto,
        onChange: observation.setAuto,
        seconds: OBSERVATION_AUTO_REFRESH_MS / 1000,
      }}
      notices={<>{base.notices}{manage.notices}</>}
      onTabChange={next => {
        setTab(next);
        manage.clearError();
      }}
      overview={overview}
      tabs={[
        { id: DATABASE_CONNECTIONS_TAB, content: connections },
        { id: DATABASE_BACKUPS_TAB, content: backups },
      ]}
      observability={observability}
      settings={settings}
      dangerZone={dangerZone}
    >
      {children}
    </ResourceDetailLayout>
  );
}
