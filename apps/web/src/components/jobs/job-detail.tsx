'use client';

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { ArrowUpRight, Pencil, Play, ScrollText, Trash2 } from 'lucide-react';
import type { JobDetail, JobExecution, JobExecutionPage, JobObservation, JobSchedule } from '@soldeck/core';
import { DetailEmptyState } from '@/components/resource-detail/detail-states';
import {
  ResourceDetailLayout, type ResourceDetailMenuItem, type ResourceDetailTab,
} from '@/components/resource-detail/resource-detail-layout';
import {
  ResourceConfigurationSettings, ResourceDeleteAction, structuralActionReason, useStructuralMenuItems, useWorkspaceGate,
} from '@/components/resource-detail/resource-settings';
import { useProjectAccess } from '@/components/project-access';
import { JOB_RUN_PERMISSION } from '@/components/workspace/resource-permissions';
import { useDetailResource, type DetailResourceSeed } from '@/components/resource-detail/resource-workspace';
import { buttonVariants } from '@/components/ui/button';
import { ExternalDeleteAction, ExternalDeleteDialog, useExternalDeleteReason } from '@/components/workspace/external-delete-dialog';
import { deleteActionLabel } from '@/components/workspace/model';
import { RemoveResourceDialog } from '@/components/workspace/remove-resource-dialog';
import { Sensitive } from '@/components/sensitive';
import { InlineAlert, Panel, StatusPill } from '@/components/workspace/primitives';
import { WatchedResourceAlertsPanel } from '@/components/alerts/watched-resource-alerts';
import { ResourceFormSheet } from '@/components/workspace/resource-form-sheet';
import { Toaster } from '@/components/workspace/toaster';
import { useWorkspace } from '@/components/workspace/workspace-context';
import { statusFromJobRun } from '@/components/workspace/resource-status';
import { workspaceHref } from '@/lib/workspace-urls';
import { isAbortError, jobFetchJson } from './job-api';
import { JobCancelDialog } from './job-cancel-dialog';
import { JobExecutionLogsPanel } from './job-execution-logs';
import { JobExecutionsPanel } from './job-executions';
import { JobObservationPanel } from './job-observation';
import { JobRunDialog } from './job-run-dialog';
import { JobImageDeploy } from './job-image-deploy';
import { JobSchedulePanel } from './job-schedule';
import { useConsoleHref } from '@/components/google-account';

const EXECUTIONS_PAGE_SIZE = 25;

interface JobDetailViewProps {
  initialDetail: JobDetail;
  initialAction?: string;
  initialTab?: string | null;
  contextEnvironmentId?: string | null;
  /** Set when the page mounted the workspace provider (a Managed Job): Settings edit it in place. */
  workspaceSeed?: DetailResourceSeed;
}

/** Edit controls supplied by the in-place (workspace) variant. */
interface JobStructuralControls {
  editItem: ResourceDetailMenuItem | null;
  /** "Delete job…": opens the workspace's removal dialog, the same one the Resources tab row opens. */
  deleteItem: ResourceDetailMenuItem | null;
  dangerZone: ReactNode;
  alertsPanel?: ReactNode;
  settings: (detail: JobDetail, observation: JobObservation | null, refresh: () => void) => ReactNode;
  dialogs: ReactNode;
}

/**
 * The Job detail page. A Managed Job runs inside the workspace provider (the page mounts it), so
 * its Settings edit it in place with the workspace resource form, the same validation, risk
 * confirmations, lock rules and plan/apply as a Managed Service. Without the provider (an External
 * Job, or a load that failed) the configuration is read-only here, or edited from the workspace.
 */
export function JobDetailView(props: JobDetailViewProps) {
  if (props.workspaceSeed && props.initialDetail.origin === 'managed') {
    return <ManagedJobDetail {...props} workspaceSeed={props.workspaceSeed} />;
  }
  return <JobDetailBody {...props} structural={null} />;
}

function ManagedJobDetail(props: JobDetailViewProps & { workspaceSeed: DetailResourceSeed }) {
  const resource = useDetailResource(props.workspaceSeed);
  const { locked, lockReason, openForm, environment, managed, resources } = useWorkspace();
  const gate = useWorkspaceGate();
  const disconnected = props.initialDetail.disconnected;
  const reason = resource ? structuralActionReason(resource, disconnected, locked, lockReason, gate, 'edit') : null;
  const deleteItem = useStructuralMenuItems(resource ?? NO_RESOURCE, disconnected).find(item => item.key === 'delete') ?? null;
  if (!resource) return <JobDetailBody {...props} structural={null} />;
  const protectedName = environment.protectionTier === 'protected' ? environment.name : null;
  return (
    <JobDetailBody
      {...props}
      structural={{
        editItem: {
          key: 'edit', label: 'Edit configuration', icon: Pencil, disabled: reason !== null, reason,
          onSelect: () => openForm('job', resource),
        },
        deleteItem,
        dangerZone: <ResourceDeleteAction resource={resource} disconnected={disconnected} />,
        alertsPanel: (
          <WatchedResourceAlertsPanel
            targetType="job"
            targetName={props.initialDetail.jobName}
            managed={managed}
            disconnected={disconnected}
            locked={locked}
            lockReason={lockReason}
            onAddAlert={() => openForm('alert', undefined, { initialSpec: { target: { type: 'job', name: props.initialDetail.jobName } } })}
            onEditAlert={alertName => {
              const row = resources.find(item => item.kind === 'alert' && item.origin === 'managed' && item.name === alertName);
              if (row) openForm('alert', row);
            }}
          />
        ),
        settings: (detail, observation, refresh) => (
          <div className="grid gap-4">
            <ResourceConfigurationSettings
              resource={resource}
              disconnected={disconnected}
              description="CPU and memory, environment variables, schedule, maximum retries, task timeout, command and arguments. Soldeck previews the change and applies it, the same as for a Service."
            />
            <JobImageDeploy
              environmentId={environment.id}
              cloudTargetId={props.initialDetail.target.id}
              region={detail.region}
              resourceId={detail.resourceId}
              jobName={detail.jobName}
              currentImage={observation?.containers[0]?.image ?? null}
              protectedName={protectedName}
              unavailableReason={disconnected ? 'Reconnect this project to deploy an image.'
                : !detail.provisioned ? 'Available once this Job is provisioned in GCP.' : reason}
              onDeployed={refresh}
            />
          </div>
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

/** Placeholder for the hook while the resource is gone; `useStructuralMenuItems` returns no items for it. */
const NO_RESOURCE = { origin: 'external', adopted: false, kind: 'job' } as unknown as Parameters<typeof useStructuralMenuItems>[0];

function JobDetailBody({
  initialDetail,
  initialAction,
  initialTab,
  contextEnvironmentId,
  structural,
}: JobDetailViewProps & { structural: JobStructuralControls | null }) {
  const consoleHref = useConsoleHref();
  const [detail, setDetail] = useState<JobDetail>(initialDetail);
  const { gate } = useProjectAccess({
    cloudTargetId: initialDetail.target.id,
    project: initialDetail.target.displayName || initialDetail.target.projectId,
  });
  const [observation, setObservation] = useState<JobObservation | null>(null);
  const [obsLoading, setObsLoading] = useState(initialDetail.provisioned && !initialDetail.disconnected);
  const [obsError, setObsError] = useState('');

  const [executions, setExecutions] = useState<JobExecution[]>([]);
  const [nextExecToken, setNextExecToken] = useState<string | null>(null);
  const [execLoading, setExecLoading] = useState(initialDetail.provisioned && !initialDetail.disconnected);
  const [execLoadingMore, setExecLoadingMore] = useState(false);
  const [execError, setExecError] = useState('');
  const [selectedExecution, setSelectedExecution] = useState<JobExecution | null>(null);

  const [runOpen, setRunOpen] = useState(initialAction === 'run' && initialDetail.capability.canRun);
  const [cancelTarget, setCancelTarget] = useState<JobExecution | null>(null);
  const [notice, setNotice] = useState('');
  const [unknownSubmission, setUnknownSubmission] = useState<{ correlationId: string | null; message: string } | null>(null);

  const obsControllerRef = useRef<AbortController | null>(null);
  const obsGenRef = useRef(0);
  const execControllerRef = useRef<AbortController | null>(null);
  const execGenRef = useRef(0);

  const baseEndpoint = `/api/jobs/${encodeURIComponent(detail.origin)}/${encodeURIComponent(detail.resourceId)}`;

  const loadObservation = useCallback(async () => {
    if (!detail.provisioned || detail.disconnected) {
      setObsLoading(false);
      return;
    }
    const gen = ++obsGenRef.current;
    obsControllerRef.current?.abort();
    const controller = new AbortController();
    obsControllerRef.current = controller;
    setObsLoading(true);
    setObsError('');
    try {
      const next = await jobFetchJson<JobObservation>(`${baseEndpoint}/observe`, { signal: controller.signal });
      if (controller.signal.aborted || gen !== obsGenRef.current) return;
      setObservation(next);
    } catch (err) {
      if (!controller.signal.aborted && !isAbortError(err) && gen === obsGenRef.current) {
        setObsError(err instanceof Error ? err.message : 'Could not observe Cloud Run Job.');
      }
    } finally {
      if (!controller.signal.aborted && gen === obsGenRef.current) {
        setObsLoading(false);
      }
    }
  }, [baseEndpoint, detail.disconnected, detail.provisioned]);

  const loadExecutions = useCallback(async (pageToken?: string) => {
    if (!detail.provisioned || detail.disconnected) {
      setExecLoading(false);
      return;
    }
    const gen = ++execGenRef.current;
    execControllerRef.current?.abort();
    const controller = new AbortController();
    execControllerRef.current = controller;
    if (pageToken) {
      setExecLoadingMore(true);
    } else {
      setExecLoading(true);
      setExecLoadingMore(false);
    }
    setExecError('');

    const params = new URLSearchParams({ pageSize: String(EXECUTIONS_PAGE_SIZE) });
    if (pageToken) params.set('pageToken', pageToken);
    try {
      const page = await jobFetchJson<JobExecutionPage>(`${baseEndpoint}/executions?${params}`, { signal: controller.signal });
      if (controller.signal.aborted || gen !== execGenRef.current) return;
      setExecutions(prev => (pageToken ? [...prev, ...page.executions] : page.executions));
      setNextExecToken(page.nextPageToken ?? null);
      if (!pageToken) {
        setSelectedExecution(current => {
          if (!current) return page.executions[0] ?? null;
          return page.executions.find(item => item.name === current.name) ?? page.executions[0] ?? null;
        });
      }
    } catch (err) {
      if (!controller.signal.aborted && !isAbortError(err) && gen === execGenRef.current) {
        setExecError(err instanceof Error ? err.message : 'Could not load job executions.');
      }
    } finally {
      if (!controller.signal.aborted && gen === execGenRef.current) {
        setExecLoading(false);
        setExecLoadingMore(false);
      }
    }
  }, [baseEndpoint, detail.disconnected, detail.provisioned]);

  const refreshAll = useCallback(async () => {
    try {
      const updated = await jobFetchJson<JobDetail>(baseEndpoint);
      setDetail(updated);
    } catch {
      // Retain existing detail context on transient read failure.
    }
    await Promise.all([loadObservation(), loadExecutions()]);
  }, [baseEndpoint, loadExecutions, loadObservation]);

  useEffect(() => {
    void loadObservation();
    void loadExecutions();
    return () => {
      obsControllerRef.current?.abort();
      execControllerRef.current?.abort();
    };
  }, [loadExecutions, loadObservation]);

  function handleScheduleUpdated(updated: JobSchedule) {
    setObservation(prev => {
      if (!prev) return prev;
      return {
        ...prev,
        scheduleDiscovery: {
          ...prev.scheduleDiscovery,
          schedules: prev.scheduleDiscovery.schedules.map(item => item.name === updated.name ? updated : item),
        },
      };
    });
    setNotice(`Cloud Scheduler trigger ${updated.name.split('/').at(-1)} is now ${updated.state}.`);
    setUnknownSubmission(null);
  }

  const managedInEnvironment = detail.origin === 'managed' && detail.environment ? detail.environment : null;
  const editHref = managedInEnvironment
    ? workspaceHref(detail.target.id, managedInEnvironment.id, {
      tab: 'resources', kind: 'job', query: { resource: detail.resourceId, action: 'edit' },
    })
    : null;
  // Delete keeps its typed confirmation in the workspace removal dialog.
  const deleteHref = managedInEnvironment
    ? workspaceHref(detail.target.id, managedInEnvironment.id, {
      tab: 'resources', kind: 'job', query: { resource: detail.resourceId, action: 'delete' },
    })
    : null;

  // A Job Soldeck did not create: the header menu opens the same deletion dialog as its Danger zone.
  const [externalDeleteOpen, setExternalDeleteOpen] = useState(false);
  const externalDeleteReason = useExternalDeleteReason('job',
    { cloudTargetId: detail.target.id, project: detail.target.displayName || detail.target.projectId }, detail.disconnected);
  const externalTarget = { id: detail.resourceId, kind: 'job' as const, name: detail.jobName, projectId: detail.target.projectId };
  const removedHref = workspaceHref(detail.target.id, detail.environment?.id ?? contextEnvironmentId ?? null, { tab: 'resources', kind: 'job' });
  const deleteItem: ResourceDetailMenuItem | null = structural ? structural.deleteItem
    : deleteHref ? { key: 'delete', label: deleteActionLabel('job'), icon: Trash2, href: deleteHref, destructive: true }
      : detail.origin === 'external' ? {
        key: 'delete', label: deleteActionLabel('job'), icon: Trash2, destructive: true,
        disabled: externalDeleteReason !== null, reason: externalDeleteReason, onSelect: () => setExternalDeleteOpen(true),
      } : null;

  const menuItems: ResourceDetailMenuItem[] = [
    ...(structural?.editItem ? [structural.editItem]
      : editHref ? [{ key: 'edit', label: 'Edit configuration', icon: Pencil, href: editHref }] : []),
    { key: 'logs', label: 'Logs in GCP Console', icon: ScrollText, href: detail.consoleUrls.logs, external: true },
    ...(deleteItem ? [deleteItem] : []),
  ];
  const live = detail.provisioned && !detail.disconnected;
  // What is known already (the server's own reason) comes before the account check, which says
  // "Checking…" until Google has answered.
  const runReason = detail.disconnected
    ? 'Reconnect this project to run the Job.'
    : !detail.provisioned
      ? 'Available once this Job is provisioned in GCP.'
      : (detail.capability.canRun ? null : (detail.capability.reason ?? 'Running this Job is not allowed.'))
        ?? gate(JOB_RUN_PERMISSION);

  const hasRestrictedNotice = !detail.capability.canRun && detail.capability.reason && detail.provisioned && !detail.disconnected;
  const notices = (detail.disconnected || !detail.provisioned || hasRestrictedNotice || notice || unknownSubmission) ? (
    <div className="grid gap-3">
      {detail.disconnected && (
        <InlineAlert tone="warning" title="Project disconnected">
          Live observation and job runs are turned off while this project is disconnected.
        </InlineAlert>
      )}

      {!detail.provisioned && (
        <InlineAlert tone="info" title="Not yet provisioned in GCP">
          This Managed Cloud Run Job has not finished provisioning in GCP yet.
        </InlineAlert>
      )}

      {hasRestrictedNotice && (
        <InlineAlert tone="warning" title="Job actions restricted">{detail.capability.reason}</InlineAlert>
      )}

      {notice && <InlineAlert tone="success">{notice}</InlineAlert>}

      {unknownSubmission && (
        <InlineAlert tone="warning" title="Submission outcome unknown">
          <div className="grid gap-2">
            <p>
              {unknownSubmission.message} The request may have been accepted by GCP. Use Refresh at the top of the page or check GCP Console before trying again.
            </p>
            {unknownSubmission.correlationId && (
              <p className="font-mono text-[11px]">Correlation ID: {unknownSubmission.correlationId}</p>
            )}
            <div className="flex flex-wrap gap-2">
              <a
                href={consoleHref(detail.consoleUrls.details)}
                target="_blank"
                rel="noreferrer"
                className="inline-flex h-6 items-center gap-1 rounded-md border border-border bg-card px-2 text-[11px] font-medium text-foreground"
              >
                Open GCP Console
                <ArrowUpRight className="size-3" aria-hidden="true" />
              </a>
            </div>
          </div>
        </InlineAlert>
      )}
    </div>
  ) : undefined;

  const unavailable = !detail.provisioned || detail.disconnected ? (
    <DetailEmptyState
      title={detail.disconnected ? 'Live data is turned off' : 'Not provisioned in GCP yet'}
      cause={detail.disconnected
        ? 'Reconnect this project to observe live job configuration, executions, and schedules.'
        : 'Live job configuration, executions, and schedules become available once this Job is provisioned in GCP.'}
    />
  ) : undefined;

  const tabs: ResourceDetailTab[] = [
    {
      id: 'executions',
      badge: executions.length > 0 ? executions.length : undefined,
      content: (
        <div className="grid gap-5">
          <JobExecutionsPanel
            detail={detail}
            executions={executions}
            loading={execLoading}
            loadingMore={execLoadingMore}
            hasMore={nextExecToken !== null}
            error={execError}
            selectedName={selectedExecution?.name ?? null}
            onSelect={setSelectedExecution}
            onLoadMore={() => { if (nextExecToken) void loadExecutions(nextExecToken); }}
            onRequestCancel={setCancelTarget}
            onRetry={() => void loadExecutions()}
          />
          <JobExecutionLogsPanel detail={detail} execution={selectedExecution} />
        </div>
      ),
    },
    {
      id: 'schedule',
      content: (
        <JobSchedulePanel
          detail={detail}
          discovery={observation?.scheduleDiscovery ?? null}
          onScheduleUpdated={handleScheduleUpdated}
          onUnknownSubmission={(correlationId, message) => setUnknownSubmission({ correlationId, message })}
        />
      ),
    },
  ];

  const settings = structural ? structural.settings(detail, observation, () => void refreshAll())
    : detail.origin === 'external' ? (
    <Panel className="grid gap-1 p-5">
      <h2 className="text-sm font-semibold text-foreground">Configuration</h2>
      <p className="text-xs leading-relaxed text-muted-foreground">
        This Job is Existing in GCP: Soldeck did not create it, so its configuration is read-only here.
        Change it in the GCP Console, where it is managed.
      </p>
    </Panel>
  ) : editHref && detail.environment ? (
    <Panel className="flex flex-wrap items-center justify-between gap-4 p-5">
      <div className="grid gap-1">
        <h2 className="text-sm font-semibold text-foreground">Configuration</h2>
        <p className="text-xs text-muted-foreground">
          Edit this Managed Job&apos;s settings in the <span className="font-mono text-foreground">{detail.environment.name}</span> workspace.
        </p>
      </div>
      <Link href={editHref} className={buttonVariants({ variant: 'outline', size: 'sm' })}>
        <Pencil className="size-3.5" aria-hidden="true" />
        Edit configuration
      </Link>
    </Panel>
  ) : undefined;

  const dangerZone = structural ? structural.dangerZone : deleteHref && detail.environment ? (
    <Panel className="flex flex-wrap items-center justify-between gap-4 border-destructive/30 p-5">
      <div className="grid gap-1">
        <h3 className="text-sm font-semibold text-foreground">Delete job</h3>
        <p className="text-xs text-muted-foreground">
          Remove this Managed Job from the <span className="font-mono text-foreground">{detail.environment.name}</span> workspace.
        </p>
      </div>
      <Link href={deleteHref} className={buttonVariants({ variant: 'destructive', size: 'sm' })}>
        <Trash2 className="size-3.5" aria-hidden="true" />
        {deleteActionLabel('job')}
      </Link>
    </Panel>
  ) : detail.origin === 'external' ? (
    // A Job Soldeck did not create: it can be deleted in Google Cloud from here.
    <ExternalDeleteAction
      target={{ id: detail.resourceId, kind: 'job', name: detail.jobName, projectId: detail.target.projectId }}
      access={{ cloudTargetId: detail.target.id, project: detail.target.displayName || detail.target.projectId }}
      disconnected={detail.disconnected}
      doneHref={removedHref}
    />
  ) : undefined;

  return (
    <ResourceDetailLayout
      kind="job"
      name={detail.jobName}
      origin={detail.origin}
      project={{ id: detail.target.id, projectId: detail.target.projectId }}
      environment={detail.environment ? { id: detail.environment.id, name: detail.environment.name } : null}
      contextEnvironmentId={detail.environment ? null : contextEnvironmentId}
      status={statusFromJobRun({ lastRunStatus: executions[0]?.status, resourceStatus: detail.lastKnownStatus, provisioned: detail.provisioned })}
      badges={detail.protectedEnvironments.length > 0 ? <StatusPill tone="warning">Protected</StatusPill> : undefined}
      meta={(
        <>
          <span>Project <span className="font-mono text-foreground"><Sensitive value={detail.projectId} what="project ID" kind="project-id" /></span></span>
          <span aria-hidden="true">·</span>
          <span>Region <span className="font-mono text-foreground">{detail.region}</span></span>
        </>
      )}
      consoleUrl={detail.consoleUrls.details}
      primaryAction={{
        key: 'run',
        label: 'Run job',
        icon: Play,
        disabled: runReason !== null,
        reason: runReason,
        onSelect: () => {
          setNotice('');
          setUnknownSubmission(null);
          setRunOpen(true);
        },
      }}
      onRefresh={() => void refreshAll()}
      refreshing={live && (obsLoading || execLoading)}
      menuItems={menuItems}
      notices={notices}
      unavailable={unavailable}
      overview={(
        <div className="grid gap-5">
          <JobObservationPanel observation={observation} loading={obsLoading} error={obsError} onRetry={() => void loadObservation()} />
          {structural?.alertsPanel}
        </div>
      )}
      tabs={tabs}
      settings={settings}
      dangerZone={dangerZone}
      initialTab={initialTab}
      className="mx-auto max-w-6xl"
    >
      {detail.origin === 'external' && (
        <ExternalDeleteDialog target={externalDeleteOpen ? externalTarget : null} onClose={() => setExternalDeleteOpen(false)} doneHref={removedHref} />
      )}
      <JobRunDialog
        open={runOpen}
        onOpenChange={setRunOpen}
        detail={detail}
        containers={observation?.containers ?? []}
        onAccepted={(correlationId, opName) => {
          setUnknownSubmission(null);
          setNotice(`Execution request accepted by GCP (correlation ${correlationId}, operation ${opName}). Refresh execution history to track completion.`);
          void refreshAll();
        }}
        onUnknownSubmission={(correlationId, message) => setUnknownSubmission({ correlationId, message })}
      />

      <JobCancelDialog
        execution={cancelTarget}
        onOpenChange={open => { if (!open) setCancelTarget(null); }}
        detail={detail}
        onAccepted={(correlationId, execName) => {
          setUnknownSubmission(null);
          setNotice(`Cancellation requested for ${execName} (correlation ${correlationId}). Refresh execution history to confirm final state.`);
          void refreshAll();
        }}
        onUnknownSubmission={(correlationId, message) => setUnknownSubmission({ correlationId, message })}
      />
      {structural?.dialogs}
    </ResourceDetailLayout>
  );
}
