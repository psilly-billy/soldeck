'use client';

/**
 * The actions on one Deployment, shown in the inspector when it is opened inside a workspace:
 * rollback to its revision (or its recorded traffic baseline) and recovery of a stuck build,
 * migration or rollout, with the typed confirmations:
 *
 * - Rollback: succeeded Service Deployments with a revision or baseline. Disabled only when the
 *   Google account lacks run.services.update. It reads live traffic first and sends its etag; in a
 *   protected environment the server queues the rollback for approval.
 * - Rollout, Cloud Build and migration recovery: Soldeck's own bookkeeping, never gated.
 *   Closing one as failed needs the environment (or resource) name typed.
 *
 * Server warnings ("Are you sure?") are asked through `sendWithOverrides`.
 */
import Link from 'next/link';
import { useState, type FormEvent } from 'react';
import { ExternalLink, LoaderCircle, Undo2 } from 'lucide-react';
import type { Deployment, ObservedServiceOverview, OperationRecord } from '@soldeck/core';
import { Button } from '@/components/ui/button';
import { GatedButton } from '@/components/ui/gated-button';
import { useProjectAccess } from '@/components/project-access';
import { Input } from '@/components/ui/input';
import { errorMessage, fetchJson, isOverrideCancelled, sendWithOverrides } from '@/lib/api';
import { resourceDetailHref } from '@/lib/workspace-urls';
import { InlineAlert } from './primitives';
import { useWorkspace } from './workspace-context';
import { useConsoleHref } from '@/components/google-account';

function Rollback({ deployment, protectedName }: { deployment: Deployment; protectedName?: string }) {
  const { refresh, notify, resourceName } = useWorkspace();
  const gate = useProjectAccess().gate('run.services.update');
  const [review, setReview] = useState<ObservedServiceOverview | null>(null);
  const [pending, setPending] = useState(false);
  const [requested, setRequested] = useState(false);
  const [error, setError] = useState('');
  const target = deployment.revisionName;
  const baseline = deployment.baselineTraffic;
  const resourceId = encodeURIComponent(deployment.managedResourceId);
  const serviceHref = resourceDetailHref({ kind: 'service', origin: 'managed', id: deployment.managedResourceId });

  async function reviewTraffic() {
    setPending(true);
    setError('');
    try {
      const observation = await fetchJson<{ serviceOverview?: ObservedServiceOverview }>(
        `/api/environments/${encodeURIComponent(deployment.environmentId)}/observe?resourceId=${resourceId}`,
      );
      if (!observation.serviceOverview?.effectiveTraffic?.length) {
        throw new Error('Cloud Run did not return effective traffic for this Service.');
      }
      if (observation.serviceOverview.reconciling) {
        throw new Error('Cloud Run is still updating the Service. Review traffic again once it settles.');
      }
      if (!observation.serviceOverview.etag) {
        throw new Error('Cloud Run did not return an etag for this Service.');
      }
      setReview(observation.serviceOverview);
    } catch (failure) {
      setError(errorMessage(failure, 'Could not read live Service traffic.'));
    } finally {
      setPending(false);
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!review || pending) return;
    setPending(true);
    setError('');
    try {
      const operation = await sendWithOverrides<OperationRecord>(`/api/deployments/${encodeURIComponent(deployment.id)}/rollback`, {
        expectedTraffic: review.effectiveTraffic,
        expectedEtag: review.etag,
        expectedBaselineTraffic: baseline,
      });
      setRequested(true);
      setReview(null);
      notify({
        tone: 'success',
        title: `Rollback requested for ${resourceName(deployment.managedResourceId)?.name ?? 'Service'}`,
        description: operation.status === 'awaiting_confirmation'
          ? 'Approve the rollback on the Service page.'
          : 'Track the rollback on the Service page.',
      });
      await refresh();
    } catch (failure) {
      if (isOverrideCancelled(failure)) return;
      setError(errorMessage(failure, 'Could not request the rollback.'));
    } finally {
      setPending(false);
    }
  }

  if (requested) {
    return (
      <p className="text-xs text-muted-foreground">
        Rollback requested.{' '}
        <Link href={serviceHref} className="font-medium text-foreground underline">Open Service traffic controls</Link>
      </p>
    );
  }

  if (!review) {
    return (
      <div className="grid justify-items-start gap-2">
        <GatedButton type="button" variant="outline" size="sm" reason={gate} disabled={pending} onClick={() => void reviewTraffic()}>
          <Undo2 className="size-3.5" aria-hidden="true" />
          {pending ? 'Reading live traffic…' : baseline?.length ? 'Review recorded traffic baseline' : 'Review rollback to this revision'}
        </GatedButton>
        {error && <InlineAlert>{error}</InlineAlert>}
      </div>
    );
  }

  return (
    <form onSubmit={submit} className="grid gap-3 rounded-xl border border-warning/30 bg-warning/[0.07] p-3.5">
      <div className="text-xs">
        <p className="font-medium">Current effective traffic</p>
        <ul className="mt-1 grid gap-1">
          {review.effectiveTraffic.map((entry, index) => (
            <li key={index} className="break-all font-mono">
              {entry.revision ?? (entry.type === 'latest' ? review.latestReadyRevision ?? 'Latest ready' : 'Unknown')}{' '}· {entry.percent}%{entry.tag && ` · tag ${entry.tag}`}
            </li>
          ))}
        </ul>
      </div>
      <p className="text-[13px] leading-relaxed text-foreground">
        {baseline?.length ? 'Restore the recorded traffic split and tags from before this deployment.'
          : <>Send 100% of traffic to <span className="break-all font-mono text-[12px]">{target}</span>. Existing traffic tags are preserved.</>} A verified rollback pauses auto-promotion.
        Database migrations stay applied.
        {protectedName && ' In this protected environment you approve the rollback on the Service page.'}
      </p>
      {baseline?.length ? (
        <div className="text-xs">
          <p className="font-medium">Recorded traffic baseline</p>
          <ul className="mt-1 grid gap-1">
            {baseline.map((entry, index) => <li key={index} className="break-all font-mono">
              {entry.revision} · {entry.percent}%{entry.tag && ` · tag ${entry.tag}`}
            </li>)}
          </ul>
        </div>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" size="sm" disabled={pending} aria-busy={pending || undefined}>
          {pending && <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />}
          {pending ? 'Requesting rollback…' : 'Request rollback'}
        </Button>
        <Button type="button" variant="ghost" size="sm" disabled={pending} onClick={() => { setReview(null); setError(''); }}>
          Cancel
        </Button>
      </div>
      {error && <InlineAlert>{error}</InlineAlert>}
    </form>
  );
}

function RolloutRecovery({ deployment, protectedName }: { deployment: Deployment; protectedName?: string }) {
  const { resourceName, refresh } = useWorkspace();
  const [closing, setClosing] = useState(false);
  const [confirmationText, setConfirmationText] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const targetName = resourceName(deployment.managedResourceId)?.name;
  const confirmationName = protectedName ?? targetName;

  async function recover(resolution: 'recheck' | 'mark_failed') {
    setPending(true);
    setError('');
    try {
      await sendWithOverrides(`/api/environments/${encodeURIComponent(deployment.environmentId)}/deployments`, {
        action: 'recover_rollout',
        managedResourceId: deployment.managedResourceId,
        deploymentId: deployment.id,
        resolution,
        confirmationText,
      });
      setClosing(false);
      setConfirmationText('');
      await refresh();
    } catch (failure) {
      if (isOverrideCancelled(failure)) return;
      setError(errorMessage(failure, 'Could not request rollout recovery.'));
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="grid gap-2 rounded-lg border border-border p-3 text-xs">
      <p>
        {deployment.rolloutSubmitted
          ? 'This rollout was sent to Cloud Run and Cloud Run has not finished it yet. Check the live Service again before marking it failed.'
          : 'This deploy stopped on a problem Soldeck expects to clear, and Soldeck tries it again on its own. Recheck it now, or mark it failed to end it.'}
      </p>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" type="button" disabled={pending} onClick={() => void recover('recheck')}>Recheck rollout</Button>
        <Button size="sm" type="button" variant="ghost" disabled={pending} onClick={() => setClosing(!closing)}>Mark rollout failed</Button>
      </div>
      {closing && (
        <form className="grid gap-2" onSubmit={event => { event.preventDefault(); void recover('mark_failed'); }}>
          <p>Confirm the live Cloud Run state before abandoning this rollout and unblocking future deployments.</p>
          <label className="grid gap-1">Enter {confirmationName} to confirm
            <Input value={confirmationText} onChange={event => setConfirmationText(event.target.value)} required />
          </label>
          <Button size="sm" type="submit" disabled={pending || !confirmationName || confirmationText !== confirmationName}>Confirm failure</Button>
        </form>
      )}
      {error && <InlineAlert>{error}</InlineAlert>}
    </div>
  );
}

function CloudBuildRecovery({ deployment, protectedName }: { deployment: Deployment; protectedName?: string }) {
  const consoleHref = useConsoleHref();
  const { resourceName, refresh, target } = useWorkspace();
  const [buildId, setBuildId] = useState(deployment.buildId ?? '');
  const [confirmationText, setConfirmationText] = useState('');
  const [closing, setClosing] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const confirmationName = protectedName ?? resourceName(deployment.managedResourceId)?.name;
  const project = target?.projectId ? encodeURIComponent(target.projectId) : null;
  const buildConsoleUrl = project
    ? deployment.buildId
      ? `https://console.cloud.google.com/cloud-build/builds/${encodeURIComponent(deployment.buildId)}?project=${project}`
      : `https://console.cloud.google.com/cloud-build/builds?project=${project}`
    : null;

  async function recover(resolution: 'attach' | 'resume' | 'mark_failed') {
    setPending(true);
    setError('');
    try {
      await sendWithOverrides(`/api/environments/${encodeURIComponent(deployment.environmentId)}/deployments`, {
        action: 'recover_build', managedResourceId: deployment.managedResourceId,
        deploymentId: deployment.id, resolution, buildId: buildId.trim(), confirmationText,
      });
      setClosing(false);
      await refresh();
    } catch (failure) {
      if (isOverrideCancelled(failure)) return;
      setError(errorMessage(failure, 'Could not request Cloud Build recovery.'));
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="grid gap-2 rounded-lg border border-border p-3 text-xs">
      <p>
        Soldeck lost track of this Cloud Build before it finished. Look for tag <code>soldeck-deploy-{deployment.id}</code> in Google Cloud Build, then paste the build ID to keep watching it or mark the build failed.
        {buildConsoleUrl && (
          <>
            {' '}
            <a href={consoleHref(buildConsoleUrl)} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-medium text-primary underline underline-offset-2">
              Open Cloud Build
              <ExternalLink className="size-3" aria-hidden="true" />
            </a>
          </>
        )}
      </p>
      <label className="grid gap-1">
        Cloud Build ID
        <Input value={buildId} onChange={event => setBuildId(event.target.value)} />
      </label>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" type="button" disabled={pending || !buildId.trim()} onClick={() => void recover('attach')}>Watch this build</Button>
        {deployment.buildId && <Button size="sm" type="button" variant="outline" disabled={pending} onClick={() => void recover('resume')}>Check build again</Button>}
        <Button size="sm" type="button" variant="ghost" disabled={pending} onClick={() => setClosing(!closing)}>Mark build failed</Button>
      </div>
      {closing && (
        <form className="grid gap-2" onSubmit={event => { event.preventDefault(); void recover('mark_failed'); }}>
          <p>Check that the build is not still running in Google Cloud Build before ending this deployment.</p>
          <label className="grid gap-1">Enter {confirmationName} to confirm
            <Input value={confirmationText} onChange={event => setConfirmationText(event.target.value)} required />
          </label>
          <Button size="sm" type="submit" disabled={pending || !confirmationName || confirmationText !== confirmationName}>Confirm failure</Button>
        </form>
      )}
      {error && <InlineAlert>{error}</InlineAlert>}
    </div>
  );
}

function MigrationRecovery({ deployment, protectedName }: { deployment: Deployment; protectedName?: string }) {
  const consoleHref = useConsoleHref();
  const { resourceName, refresh, target } = useWorkspace();
  const [resolution, setResolution] = useState<'attach' | 'mark_failed'>();
  const [operationName, setOperationName] = useState('');
  const [evidence, setEvidence] = useState('');
  const [confirmationText, setConfirmationText] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const jobName = deployment.migrationJobId ? resourceName(deployment.migrationJobId)?.name : undefined;
  const confirmationName = protectedName ?? jobName;
  const project = target?.projectId ? encodeURIComponent(target.projectId) : null;
  const region = target?.defaultRegion ? encodeURIComponent(target.defaultRegion) : null;
  const jobConsoleUrl = project
    ? jobName && region
      ? `https://console.cloud.google.com/run/jobs/details/${region}/${encodeURIComponent(jobName)}/executions?project=${project}`
      : `https://console.cloud.google.com/run/jobs?project=${project}`
    : null;

  async function recover(action: 'recheck' | 'attach' | 'mark_failed') {
    setPending(true);
    setError('');
    try {
      await sendWithOverrides(`/api/environments/${encodeURIComponent(deployment.environmentId)}/deployments`, {
        action: 'recover_migration', managedResourceId: deployment.managedResourceId, deploymentId: deployment.id,
        resolution: action, operationName: operationName.trim(), evidence: evidence.trim(), confirmationText,
      });
      setResolution(undefined);
      await refresh();
    } catch (failure) {
      if (isOverrideCancelled(failure)) return;
      setError(errorMessage(failure, 'Could not request migration recovery.'));
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="grid gap-2 rounded-lg border border-border p-3 text-xs">
      <p>
        Soldeck lost track of the pre-deploy migration Job {jobName && <code>{jobName}</code>}. Check its executions in Google Cloud before continuing or marking it failed.
        {jobConsoleUrl && (
          <>
            {' '}
            <a href={consoleHref(jobConsoleUrl)} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-medium text-primary underline underline-offset-2">
              Open Cloud Run Job
              <ExternalLink className="size-3" aria-hidden="true" />
            </a>
          </>
        )}
      </p>
      <div className="flex flex-wrap gap-2">
        {deployment.migrationOperationKnown
          ? <Button size="sm" type="button" disabled={pending} onClick={() => void recover('recheck')}>Recheck migration</Button>
          : <Button size="sm" type="button" disabled={pending} onClick={() => setResolution('attach')}>Link Cloud Run operation</Button>}
        <Button size="sm" type="button" variant="outline" disabled={pending} onClick={() => setResolution('mark_failed')}>
          Mark migration failed
        </Button>
      </div>
      {resolution && (
        <form className="grid gap-2" onSubmit={event => { event.preventDefault(); void recover(resolution); }}>
          {resolution === 'attach' ? (
            <label className="grid gap-1">Full Cloud Run operation name
              <Input
                value={operationName}
                onChange={event => setOperationName(event.target.value)}
                placeholder="projects/my-project/locations/europe-west1/operations/..."
                required
              />
            </label>
          ) : (
            <label className="grid gap-1">How you checked that the migration stopped (at least 8 characters, saved in Activity)
              <Input
                value={evidence}
                onChange={event => setEvidence(event.target.value)}
                placeholder="Checked Cloud Run Job executions; no run is active."
                minLength={8}
                maxLength={512}
                required
              />
            </label>
          )}
          <label className="grid gap-1">Enter {confirmationName} to confirm
            <Input value={confirmationText} onChange={event => setConfirmationText(event.target.value)} required />
          </label>
          <div className="flex gap-2">
            <Button size="sm" type="submit" disabled={pending || !confirmationName || confirmationText !== confirmationName}>
              {resolution === 'attach' ? 'Link and check again' : 'Confirm failure'}
            </Button>
            <Button size="sm" type="button" variant="ghost" onClick={() => setResolution(undefined)}>Cancel</Button>
          </div>
        </form>
      )}
      {error && <InlineAlert>{error}</InlineAlert>}
    </div>
  );
}

/** Every action that applies to `deployment` right now, or nothing. */
export function DeploymentActions({ deployment, protectedName }: { deployment: Deployment; protectedName?: string }) {
  const { resourceName } = useWorkspace();
  const resource = resourceName(deployment.managedResourceId);
  // Shown to everyone it applies to; who may use it is decided inside (disabled with the reason).
  const canRollback = deployment.status === 'succeeded' && resource?.kind === 'service'
    && Boolean(deployment.revisionName || deployment.baselineTraffic?.length);
  const migration = deployment.status === 'migrating' && deployment.migrationSubmitted && deployment.errorMessage;
  const build = deployment.status === 'building' && deployment.buildSubmitted && deployment.errorMessage;
  // A rollout sent to Cloud Run, or a deploy waiting to be tried again after a problem (it has an error and
  // has not ended): both can be rechecked or marked failed.
  const rollout = (deployment.status === 'rolling_out' && (deployment.rolloutSubmitted || Boolean(deployment.errorMessage)))
    || (deployment.status === 'queued' && Boolean(deployment.errorMessage));
  if (!canRollback && !migration && !build && !rollout) return null;
  return (
    <div className="grid gap-3" data-testid="deployment-actions">
      {migration && <MigrationRecovery deployment={deployment} protectedName={protectedName} />}
      {build && <CloudBuildRecovery deployment={deployment} protectedName={protectedName} />}
      {rollout && <RolloutRecovery deployment={deployment} protectedName={protectedName} />}
      {canRollback && <Rollback deployment={deployment} protectedName={protectedName} />}
    </div>
  );
}
