'use client';

import { useState, type FormEvent } from 'react';
import { ArrowUpRight, Clock, LoaderCircle, Pause, Play } from 'lucide-react';
import type { JobDetail, JobMutationResult, JobSchedule, JobScheduleDiscovery } from '@soldeck/core';
import { RelativeTime } from '@/components/relative-time';
import { Button } from '@/components/ui/button';
import { GatedButton } from '@/components/ui/gated-button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { InlineAlert, Panel, StatusPill } from '@/components/workspace/primitives';
import type { Tone } from '@/components/workspace/model';
import { JobApiError, jobPostJson } from './job-api';
import { buildJobConfirmation, isJobConfirmationComplete, JobConfirmationFields } from './job-confirmations';
import { isOverrideCancelled } from '@/lib/api';
import { projectHref } from '@/lib/workspace-urls';
import { useConsoleHref } from '@/components/google-account';

const SCHEDULE_TONE: Record<JobSchedule['state'], Tone> = {
  ENABLED: 'success',
  PAUSED: 'warning',
  DISABLED: 'neutral',
  UPDATE_FAILED: 'danger',
  STATE_UNSPECIFIED: 'neutral',
};

export function JobSchedulePanel({
  detail,
  discovery,
  onScheduleUpdated,
  onUnknownSubmission,
}: {
  detail: JobDetail;
  discovery: JobScheduleDiscovery | null;
  onScheduleUpdated: (schedule: JobSchedule) => void;
  onUnknownSubmission: (correlationId: string | null, message: string) => void;
}) {
  const consoleHref = useConsoleHref();
  const [target, setTarget] = useState<{ schedule: JobSchedule; action: 'pause' | 'resume' } | null>(null);
  const [externalWriteConfirmed, setExternalWriteConfirmed] = useState(false);
  const [protectedInputs, setProtectedInputs] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  if (!discovery) return null;

  function openDialog(schedule: JobSchedule, action: 'pause' | 'resume') {
    setTarget({ schedule, action });
    setExternalWriteConfirmed(false);
    setProtectedInputs({});
    setError('');
  }

  const confirmed = isJobConfirmationComplete(detail, externalWriteConfirmed, protectedInputs);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!target || submitting || !confirmed) return;
    setSubmitting(true);
    setError('');
    try {
      const result = await jobPostJson<JobMutationResult>(
        `/api/jobs/${encodeURIComponent(detail.origin)}/${encodeURIComponent(detail.resourceId)}/schedule`,
        {
          schedulerName: target.schedule.name,
          action: target.action,
          ...buildJobConfirmation(detail, externalWriteConfirmed, protectedInputs),
        },
      );
      if ('schedule' in result) {
        onScheduleUpdated(result.schedule);
      }
      setTarget(null);
    } catch (err) {
      if (isOverrideCancelled(err)) return;
      if (err instanceof JobApiError && err.code === 'submission_unknown') {
        onUnknownSubmission(err.correlationId, err.message);
        setTarget(null);
      } else {
        setError(err instanceof Error ? err.message : 'Could not update Cloud Scheduler state.');
      }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Panel className="grid gap-4 p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-sm font-semibold text-foreground">
          <Clock className="size-4 text-muted-foreground" aria-hidden="true" />
          Cloud Scheduler triggers
        </h2>
        <StatusPill tone={discovery.status === 'complete' ? 'neutral' : 'warning'}>
          {discovery.status === 'complete'
            ? `${discovery.schedules.length} found`
            : discovery.status === 'partial'
              ? 'Partial lookup'
              : 'Unavailable'}
        </StatusPill>
      </div>

      {discovery.status === 'unavailable' && discovery.errorCode === 'api_disabled' && (
        <InlineAlert tone="warning" title="Cloud Scheduler API is turned off">
          The Cloud Scheduler API is turned off in {detail.target.projectId}, so Soldeck cannot list this job&apos;s schedules.{' '}
          <a className="underline" href={projectHref(detail.target.id, { tab: 'apis', env: detail.environment?.id })}>Turn it on in APIs</a>,
          then reload this page. Cloud Run Job configuration and executions remain available.
        </InlineAlert>
      )}

      {discovery.status === 'unavailable' && discovery.errorCode !== 'api_disabled' && (
        <InlineAlert tone="warning" title="Cloud Scheduler lookup unavailable">
          Could not inspect Cloud Scheduler triggers{discovery.errorCode ? ` (${discovery.errorCode})` : ''}.
          Cloud Run Job configuration and executions remain available.
        </InlineAlert>
      )}

      {discovery.status === 'partial' && (
        <InlineAlert tone="warning" title="Schedule lookup was partial">
          The lookup hit scan budgets before checking every Cloud Scheduler location. Additional triggers may exist in GCP.
        </InlineAlert>
      )}

      {discovery.status === 'complete' && discovery.schedules.length === 0 && (
        <p className="text-xs text-muted-foreground">No Cloud Scheduler trigger was found pointing to this Cloud Run Job.</p>
      )}

      {discovery.schedules.length > 0 && (
        <ul className="grid gap-2.5">
          {discovery.schedules.map(schedule => {
            const canPause = schedule.state === 'ENABLED';
            const canResume = schedule.state === 'PAUSED';
            const manageReason = detail.capability.canManageSchedules
              ? null
              : (detail.capability.reason ?? 'You cannot change the schedule of this Job.');
            return (
              <li key={schedule.name} className="grid gap-2 rounded-lg border border-border bg-muted/20 p-3 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono font-semibold text-foreground">{schedule.name.split('/').at(-1)}</span>
                    <StatusPill tone={SCHEDULE_TONE[schedule.state]}>{schedule.state}</StatusPill>
                    <span className="font-mono text-[11px] text-muted-foreground">{schedule.location}</span>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    {canPause && (
                      <GatedButton type="button" size="xs" variant="outline" reason={manageReason} onClick={() => openDialog(schedule, 'pause')}>
                        <Pause className="size-3" aria-hidden="true" />
                        Pause
                      </GatedButton>
                    )}
                    {canResume && (
                      <GatedButton type="button" size="xs" variant="outline" reason={manageReason} onClick={() => openDialog(schedule, 'resume')}>
                        <Play className="size-3" aria-hidden="true" />
                        Resume
                      </GatedButton>
                    )}
                    <a
                      href={consoleHref(schedule.consoleUrl)}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex h-6 items-center gap-1 rounded-md border border-border bg-card px-2 text-[11px] font-medium text-muted-foreground hover:text-foreground"
                    >
                      Console
                      <ArrowUpRight className="size-3" aria-hidden="true" />
                    </a>
                  </div>
                </div>
                <div className="flex flex-wrap gap-x-4 gap-y-1 text-muted-foreground">
                  {schedule.schedule && (
                    <span>Cron: <code className="font-mono text-foreground">{schedule.schedule}</code></span>
                  )}
                  {schedule.timeZone && (
                    <span>Timezone: <code className="font-mono text-foreground">{schedule.timeZone}</code></span>
                  )}
                  {schedule.nextRunTime && (
                    <span>Next scheduled attempt: <RelativeTime value={schedule.nextRunTime} /></span>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      <Dialog open={target !== null} onOpenChange={open => { if (!open && !submitting) setTarget(null); }}>
        <DialogContent className="max-w-md">
          {target && (
            <form onSubmit={event => void submit(event)} className="grid gap-4">
              <DialogHeader>
                <DialogTitle>{target.action === 'pause' ? 'Pause' : 'Resume'} Cloud Scheduler trigger</DialogTitle>
                <DialogDescription>
                  {target.action === 'pause'
                    ? `Pausing ${target.schedule.name.split('/').at(-1)} stops scheduled invocations until resumed.`
                    : `Resuming ${target.schedule.name.split('/').at(-1)} re-enables scheduled invocations.`}
                </DialogDescription>
              </DialogHeader>

              <JobConfirmationFields
                detail={detail}
                actionLabel={`${target.action} a Cloud Scheduler trigger`}
                externalWriteConfirmed={externalWriteConfirmed}
                onExternalWriteChange={setExternalWriteConfirmed}
                protectedInputs={protectedInputs}
                onProtectedInputChange={(envId, val) => setProtectedInputs(prev => ({ ...prev, [envId]: val }))}
                disabled={submitting}
              />

              {error && <InlineAlert tone="danger">{error}</InlineAlert>}

              <DialogFooter>
                <Button type="button" variant="outline" disabled={submitting} onClick={() => setTarget(null)}>Cancel</Button>
                <Button type="submit" disabled={submitting || !confirmed}>
                  {submitting && <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />}
                  {target.action === 'pause' ? 'Confirm pause' : 'Confirm resume'}
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>
    </Panel>
  );
}
