'use client';

/**
 * Deployments tab: which Managed Services and Jobs ship from which repository,
 * and the history of every Deployment with its progress, logs, and rollback.
 *
 * Summaries come from the workspace poll loop. Selecting a History row opens the Deployment in the
 * inspector (`?inspect=deployment:{id}`), which loads its logs and holds rollback and recovery.
 */
import Link from 'next/link';
import { useId, useState, type FormEvent } from 'react';
import {
  ArrowUpRight, ChevronRight, CircleCheck, GitBranch, LoaderCircle, Rocket, Settings2,
} from 'lucide-react';
import { cn } from 'cn';
import type {
  Deployment, DeploymentSourceConfig, GitHubConnectionOwner, ManagedResource,
} from '@soldeck/core';
import { deploymentWasStaged } from '../services/deployment-outcome';
import { githubConnectionReason } from '../services/github-source-picker';
import { initialPushDetection, PushDetectionPicker } from '../services/push-detection-picker';
import { ElapsedTime, RelativeTime } from '@/components/relative-time';
import { Sensitive, SensitiveGitHubRepo } from '@/components/sensitive';
import { StartedByText } from '@/components/started-by';
import { Button, buttonVariants } from '@/components/ui/button';
import { GatedButton } from '@/components/ui/gated-button';
import { useProjectAccess } from '@/components/project-access';
import { Input } from '@/components/ui/input';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select';
import {
  Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle,
} from '@/components/ui/sheet';
import { errorMessage, fetchJson, isOverrideCancelled, sendWithOverrides } from '@/lib/api';
import { resourceDetailHref } from '@/lib/workspace-urls';
import { useInspector } from '@/components/activity/use-inspector';
import { DEPLOY_PERMISSION, DeployButton } from './deploy-button';
import { ProgressSteps } from './progress-steps';
import { RESOURCE_KINDS, type LiveItem } from './model';
import {
  EmptyState, Field, InlineAlert, KindIcon, Panel, SectionHeader, StatusBadge, StatusDot,
} from './primitives';
import { statusFromDeployment } from './resource-status';
import { deploymentHistoryStatuses, deploymentResourceLabel, stagedDeploymentServes, type HistoryStatus, type ServingRevisions } from './deployment-history';
import { useServingRevisions } from './use-serving-revisions';
import { useWorkspace } from './workspace-context';
import { ACTIVE_DEPLOYMENT_STATES } from '@/lib/active-states';
import { imageDeploymentChip, recordedImageReference, upstreamImageOf } from '@/lib/image-reference';

const HISTORY_PAGE = 20;
/** History filter value that groups every Deployment whose resource name is no longer known. */
const REMOVED_FILTER = '__removed__';

export { deploymentHistoryStatuses, type HistoryStatus } from './deployment-history';

const REPO_PATTERN = /^[a-z\d][a-z\d-]{0,38}\/[a-z\d_.-]{1,100}$/i;

const STRATEGIES: { value: DeploymentSourceConfig['buildStrategy']; title: string; description: string }[] = [
  { value: 'dockerfile', title: 'Dockerfile', description: 'Build the Dockerfile at the root of the repository.' },
  { value: 'buildpacks', title: 'Buildpacks', description: 'Detect the language and build an image without a Dockerfile.' },
];

function strategyLabel(strategy: DeploymentSourceConfig['buildStrategy']): string {
  return strategy === 'buildpacks' ? 'Buildpacks' : 'Dockerfile';
}

/** What deploys: a Managed Service or Job. */
type Workload = ManagedResource & { resourceType: 'service' | 'job' };

function Dot() {
  return <span aria-hidden="true" className="text-muted-foreground/50">·</span>;
}

/** Disabled buttons swallow hover, so the reason sits on a wrapper. */
/* ------------------------------------------------------------------ */
/* Source sheet                                                        */
/* ------------------------------------------------------------------ */

/**
 * Git source sheet for a Managed Job. Services configure their source on the Service page
 * (Settings → Git deployment); Jobs have no such control on their page yet, so it stays here.
 */
function SourceForm({ resource, config, protectedName, onDone }: {
  resource: Workload; config: DeploymentSourceConfig | undefined; protectedName: string | undefined; onDone: () => void;
}) {
  const { environment, managed, refresh, notify } = useWorkspace();
  const [repo, setRepo] = useState(config?.repo ?? '');
  const [branch, setBranch] = useState(config?.branch ?? 'main');
  const [strategy, setStrategy] = useState<DeploymentSourceConfig['buildStrategy']>(config?.buildStrategy ?? 'dockerfile');
  const [migrationJobId, setMigrationJobId] = useState(config?.preDeployMigrationJobId ?? '');
  const appConnected = Boolean(config?.githubInstallationId && config.githubRepositoryId);
  const [behavior, setBehavior] = useState<'manual' | 'candidate' | 'automatic'>(
    config?.webhookMode === 'candidate' ? 'candidate'
      : (config?.automaticDeploy ?? appConnected) ? 'automatic' : 'manual',
  );
  const [pushDetection, setPushDetection] = useState<NonNullable<DeploymentSourceConfig['pushDetection']>>(initialPushDetection(config));
  const [confirmationText, setConfirmationText] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const strategyLabelId = useId();

  const kind = RESOURCE_KINDS[resource.resourceType];
  const jobs = managed.filter(item => item.resourceType === 'job' && item.id !== resource.id);
  const automaticDeploy = behavior === 'automatic';
  const candidateDeploy = behavior === 'candidate';
  const detectsChanges = automaticDeploy || candidateDeploy;
  const repoInvalid = repo.trim() !== '' && !REPO_PATTERN.test(repo.trim());

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    if (!REPO_PATTERN.test(repo.trim())) {
      setError('Enter the GitHub repository as owner/repository.');
      return;
    }
    if (!branch.trim()) {
      setError('Enter the branch to deploy from.');
      return;
    }
    setSaving(true);
    setError('');
    try {
      await sendWithOverrides(`/api/environments/${encodeURIComponent(environment.id)}/deployments`, {
        action: 'configure',
        ...(protectedName ? { confirmationText } : {}),
        managedResourceId: resource.id,
        source: {
          sourceType: 'git_cloud_build',
          repo: repo.trim(),
          branch: branch.trim(),
          buildStrategy: strategy,
          ...(appConnected || protectedName || config?.automaticDeploy !== undefined ? { automaticDeploy } : {}),
          ...(candidateDeploy ? { webhookMode: 'candidate' } : {}),
          ...(appConnected ? {
            githubInstallationId: config?.githubInstallationId,
            githubRepositoryId: config?.githubRepositoryId,
            ...(detectsChanges ? { pushDetection } : {}),
          } : {}),
          ...(migrationJobId ? { preDeployMigrationJobId: migrationJobId } : {}),
        },
      });
      await refresh();
      notify({
        tone: 'success',
        title: config ? `Source updated for ${resource.name}` : `Git source saved for ${resource.name}`,
        description: `${repo.trim()} @ ${branch.trim()}`,
      });
      onDone();
    } catch (failure) {
      if (isOverrideCancelled(failure)) return;
      setError(errorMessage(failure, 'Could not save the source. Try again.'));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={submit} className="flex min-h-0 flex-1 flex-col">
      <SheetHeader className="border-b border-border p-5 pr-14">
        <SheetTitle className="font-semibold tracking-tight">
          {config ? 'Configure source' : 'Connect repository'}
        </SheetTitle>
        <SheetDescription className="text-[13px] leading-relaxed">
          Deployments of the {kind.label} <span className="font-mono text-foreground">{resource.name}</span> build
          from this GitHub repository with Cloud Build.
        </SheetDescription>
      </SheetHeader>

      <div className="grid min-h-0 flex-1 content-start gap-5 overflow-y-auto p-5">
        <Field
          label="GitHub repository"
          hint={repoInvalid
            ? <span className="text-destructive">Use the form owner/repository, for example acme/web.</span>
            : appConnected ? 'This repository is linked to a GitHub App installation.'
              : 'The owner and name, as they appear in the GitHub URL.'}
        >
          <Input
            required
            name="repo"
            readOnly={appConnected}
            value={repo}
            onChange={event => setRepo(event.target.value)}
            placeholder="owner/repository"
            aria-invalid={repoInvalid || undefined}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            className="font-mono md:text-[13px]"
          />
        </Field>

        <Field label="Branch" hint="Deployments build the latest commit on this branch.">
          <Input
            required
            name="branch"
            value={branch}
            onChange={event => setBranch(event.target.value)}
            placeholder="main"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            className="font-mono md:text-[13px]"
          />
        </Field>

        <div className="grid gap-1.5">
          <p id={strategyLabelId} className="text-[13px] font-medium text-foreground">Build strategy</p>
          <div role="radiogroup" aria-labelledby={strategyLabelId} className="grid gap-2 sm:grid-cols-2">
            {STRATEGIES.map(option => {
              const selected = strategy === option.value;
              return (
                <button
                  key={option.value}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  disabled={saving}
                  onClick={() => setStrategy(option.value)}
                  className={cn(
                    'rounded-xl border p-3 text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring',
                    selected ? 'border-primary/50 bg-primary/[0.06]' : 'border-border hover:bg-muted/60',
                  )}
                >
                  <span className="flex items-center gap-2 text-[13px] font-medium text-foreground">
                    <span
                      aria-hidden="true"
                      className={cn(
                        'grid size-3.5 shrink-0 place-items-center rounded-full border',
                        selected ? 'border-primary' : 'border-muted-foreground/40',
                      )}
                    >
                      {selected && <span className="size-1.5 rounded-full bg-primary" />}
                    </span>
                    {option.title}
                  </span>
                  <span className="mt-1 block pl-[22px] text-xs leading-relaxed text-muted-foreground">{option.description}</span>
                </button>
              );
            })}
          </div>
        </div>

        <Field
          label="Pre-deploy migration Job"
          optional
          hint={jobs.length > 0
            ? 'Runs to completion before the new revision receives traffic. If it fails, the Deployment stops.'
            : 'Create another Managed Job to run migrations before each rollout.'}
        >
          <NativeSelect
            name="migrationJob"
            value={migrationJobId}
            onChange={event => setMigrationJobId(event.target.value)}
            disabled={jobs.length === 0 && !migrationJobId}
          >
            <NativeSelectOption value="">None</NativeSelectOption>
            {jobs.map(job => <NativeSelectOption key={job.id} value={job.id}>{job.name}</NativeSelectOption>)}
          </NativeSelect>
        </Field>

        {appConnected && <>
          <label className="grid gap-1 font-medium">Deployment behavior
            <NativeSelect value={behavior} onChange={event => setBehavior(event.target.value as typeof behavior)}>
              <NativeSelectOption value="candidate">{protectedName ? 'Stage at 0% for promotion after review' : 'Stage at 0% for manual promotion'}</NativeSelectOption>
              <NativeSelectOption value="automatic">{protectedName ? 'Preauthorize automatic promotion' : 'Promote automatically'}</NativeSelectOption>
              <NativeSelectOption value="manual">Manual deploys only</NativeSelectOption>
            </NativeSelect>
          </label>
          {detectsChanges && <PushDetectionPicker value={pushDetection} onChange={setPushDetection} />}
        </>}

        {protectedName && (
          <div className="grid gap-3">
            {!appConnected && <label className="flex gap-2 text-sm">
              <input type="checkbox" checked={automaticDeploy}
                onChange={event => setBehavior(event.target.checked ? 'automatic' : config?.webhookMode === 'candidate' ? 'candidate' : 'manual')} />
              Automatically promote revisions from Git pushes
            </label>}
            {!appConnected && candidateDeploy && (
              <p className="text-xs text-muted-foreground">Verified Git pushes stage candidates for you to review and promote.</p>
            )}
            <Field label={`Authorize this exact Git source by entering ${protectedName}`}>
              <Input required value={confirmationText} onChange={event => setConfirmationText(event.target.value)} />
            </Field>
          </div>
        )}
        {error && <InlineAlert>{error}</InlineAlert>}
      </div>

      <SheetFooter className="flex-row justify-end gap-2 border-t border-border px-5 py-3.5">
        <Button type="button" variant="outline" disabled={saving} onClick={onDone}>Cancel</Button>
        <Button type="submit" disabled={saving || Boolean(protectedName && confirmationText !== protectedName)} aria-busy={saving || undefined}>
          {saving && <LoaderCircle className="animate-spin" aria-hidden="true" />}
          {saving ? 'Saving…' : config ? 'Save source' : 'Connect repository'}
        </Button>
      </SheetFooter>
    </form>
  );
}

/* ------------------------------------------------------------------ */
/* Sources                                                             */
/* ------------------------------------------------------------------ */

function SourceRow({ resource, config, authorized, githubConnection, protectedName, latest, serving, onConfigure }: {
  resource: Workload;
  config: DeploymentSourceConfig | undefined;
  authorized: boolean;
  /** Whose GitHub connection the source uses. `other`: it keeps deploying, and this account cannot change it. */
  githubConnection?: GitHubConnectionOwner | null;
  protectedName: string | undefined;
  latest: Deployment | undefined;
  /** Observed serving revisions, so a promoted staged Deployment reads Live. */
  serving: ServingRevisions;
  /**
   * Opens the source sheet. Only Jobs pass it: their detail page has no Git source control yet.
   * A Service's Git source is connected and configured on the Service page (Settings).
   */
  onConfigure?: () => void;
}) {
  const { environment, refresh, resourceName } = useWorkspace();
  const { gate } = useProjectAccess();
  const [review, setReview] = useState(false);
  const [confirmationText, setConfirmationText] = useState('');
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState('');

  const kind = RESOURCE_KINDS[resource.resourceType];
  const inFlight = !!latest && ACTIVE_DEPLOYMENT_STATES.has(latest.status);
  const latestStatus = latest
    ? statusFromDeployment(latest, { resourceExists: true, serving: stagedDeploymentServes(latest, serving) })
    : null;
  // Promotion happens on the Service page (Deployments → Promote to 100%), which holds the traffic review.
  const promoteReason = gate('run.services.update');
  const notProvisioned = resource.status !== 'healthy';
  const requiresReview = protectedName && !config?.automaticDeploy;
  // Authorizing saves the source, which needs this account's own GitHub connection.
  const authorizeSteps = githubConnection === 'other'
    ? 'connect GitHub with this account in its source settings, then type the environment name there'
    : 'open its source settings and type the environment name';
  // A Job deploy updates the Job, a Service deploy the Service.
  const reason = gate(resource.resourceType === 'job' ? 'run.jobs.update' : DEPLOY_PERMISSION) ?? (notProvisioned
    ? `Deploy is available once this ${kind.label} is provisioned in GCP.`
    : inFlight ? `A Deployment of this ${kind.label} is already in progress.`
      : protectedName && !authorized ? `Authorize this Git source for the protected environment first: ${authorizeSteps}.` : null);
  const migrationJob = config?.preDeployMigrationJobId ? resourceName(config.preDeployMigrationJobId)?.name : undefined;
  // Deploy stays available: only changing the source needs this account's own GitHub connection.
  const connectionReason = githubConnectionReason(githubConnection);

  async function deploy() {
    setStarting(true);
    setError('');
    try {
      if (requiresReview && !review) {
        setReview(true);
        return;
      }
      await sendWithOverrides(`/api/environments/${encodeURIComponent(environment.id)}/deployments`, {
        action: 'deploy',
        ...(requiresReview ? { confirmationText, reviewedSource: config } : {}),
        managedResourceId: resource.id,
      });
      setReview(false);
      setConfirmationText('');
      await refresh();
    } catch (failure) {
      if (isOverrideCancelled(failure)) return;
      setError(errorMessage(failure, 'Could not start the Deployment. Try again.'));
    } finally {
      setStarting(false);
    }
  }

  return (
    <li className="px-4 py-3.5 sm:px-5">
      <div className="flex flex-col gap-x-6 gap-y-3 @3xl:flex-row @3xl:items-center">
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            <KindIcon kind={resource.resourceType} className="shrink-0 text-muted-foreground" />
            <Link
              href={resourceDetailHref({ kind: resource.resourceType, origin: 'managed', id: resource.id })}
              title={resource.name}
              className="min-w-0 truncate rounded-sm font-mono text-[13px] font-semibold leading-5 text-foreground underline-offset-2 decoration-foreground/30 hover:underline"
            >
              {resource.name}
            </Link>
            <span className="shrink-0 text-xs text-muted-foreground">{kind.label}</span>
          </div>
          <p className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 pl-[23px] text-xs leading-relaxed text-muted-foreground">
            {config ? (
              <>
                <GitBranch size={12} className="shrink-0" aria-hidden="true" />
                <SensitiveGitHubRepo repository={config.repo} className="break-all font-mono text-[11.5px] text-foreground/85" />
                <span>@</span>
                <span className="break-all font-mono text-[11.5px] text-foreground/85">{config.branch}</span>
                <Dot />
                <span>{strategyLabel(config.buildStrategy)}</span>
                {config.preDeployMigrationJobId && (
                  <>
                    <Dot />
                    <span>
                      Migrates with <span className="font-mono text-[11.5px] text-foreground/85">{migrationJob ?? 'a removed Job'}</span>
                    </span>
                  </>
                )}
              </>
            ) : (
              <span>Not connected</span>
            )}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 pl-[23px] @3xl:shrink-0 @3xl:flex-nowrap @3xl:pl-0">
          <div className="flex items-center gap-2 @3xl:w-44 @3xl:justify-end">
            {latest && latestStatus ? (
              <>
                <StatusBadge status={latestStatus} />
                <RelativeTime value={latest.createdAt} className="text-xs text-muted-foreground" />
              </>
            ) : (
              <span className="text-xs text-muted-foreground">No Deployments yet</span>
            )}
          </div>
          <div className="flex items-center gap-1.5 @3xl:w-[13.5rem] @3xl:justify-end">
            {latestStatus?.state === 'staged' && resource.resourceType === 'service' && (
              promoteReason ? (
                <GatedButton type="button" variant="outline" size="sm" reason={promoteReason} aria-label={`Promote ${resource.name}`}>
                  Promote
                </GatedButton>
              ) : (
                <Link
                  href={resourceDetailHref({ kind: 'service', origin: 'managed', id: resource.id }, { tab: 'deployments' })}
                  className={buttonVariants({ variant: 'outline', size: 'sm' })}
                  aria-label={`Promote ${resource.name}`}
                  title={protectedName
                    ? 'Review the staged revision and promote it on the Service page. In a protected environment you confirm the traffic change there.'
                    : 'Review the staged revision and promote it on the Service page.'}
                >
                  Promote <ArrowUpRight className="size-3.5" aria-hidden="true" />
                </Link>
              )
            )}
            {config && (
              <GatedButton
                type="button"
                variant="outline"
                size="sm"
                reason={reason}
                disabled={starting}
                aria-busy={starting || undefined}
                aria-label={`Deploy ${resource.name}`}
                title={reason ? undefined : `Deploy the latest commit on ${config.branch}`}
                onClick={() => void deploy()}
              >
                {starting || inFlight
                  ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
                  : <Rocket className="size-3.5" aria-hidden="true" />}
                {inFlight ? 'Deploying' : 'Deploy'}
              </GatedButton>
            )}
            {onConfigure ? (
              <GatedButton
                type="button"
                variant="outline"
                size="sm"
                reason={connectionReason}
                aria-label={config ? `Configure source for ${resource.name}` : `Connect repository to ${resource.name}`}
                onClick={onConfigure}
              >
                {config
                  ? <Settings2 className="size-3.5" aria-hidden="true" />
                  : <GitBranch className="size-3.5" aria-hidden="true" />}
                {config ? 'Configure' : 'Connect repository'}
              </GatedButton>
            ) : (
              <Link
                href={resourceDetailHref({ kind: resource.resourceType, origin: 'managed', id: resource.id }, { tab: 'settings' })}
                className={buttonVariants({ variant: 'ghost', size: 'sm' })}
                aria-label={`Open the Git source settings of ${resource.name}`}
                title={`The Git source of a ${kind.label} is set up on its page, under Settings.`}
              >
                Source settings <ArrowUpRight className="size-3.5" aria-hidden="true" />
              </Link>
            )}
          </div>
        </div>
      </div>

      {connectionReason && (
        <p className="mt-2 pl-[23px] text-xs text-muted-foreground" data-testid="github-connection-notice">{connectionReason}</p>
      )}
      {protectedName && config && !authorized && (
        <p className="mt-2 text-xs text-muted-foreground">Authorize this Git source for the protected environment: {authorizeSteps}.</p>
      )}
      {review && config && (
        <form className="mt-2 grid gap-2 text-xs" onSubmit={event => { event.preventDefault(); void deploy(); }}>
          <p>Deploy the current branch tip of <SensitiveGitHubRepo repository={config.repo} /> @ {config.branch}. Pre-deploy migration Job {migrationJob || config.preDeployMigrationJobId || 'none'}.</p>
          <label className="grid gap-1">
            Enter {protectedName} to confirm
            <Input value={confirmationText} onChange={event => setConfirmationText(event.target.value)} required />
          </label>
          <div className="flex gap-2">
            <Button size="sm" type="submit" disabled={starting || confirmationText !== protectedName}>Confirm deployment</Button>
            <Button size="sm" type="button" variant="ghost" onClick={() => setReview(false)}>Cancel</Button>
          </div>
        </form>
      )}
      {config && notProvisioned && (
        <p className="mt-2 pl-[23px] text-xs text-muted-foreground">
          {resource.status === 'failed'
            ? `This ${kind.label} failed to provision. Fix it in Resources, then deploy.`
            : `This ${kind.label} is still being provisioned. Deploy is available once it is live.`}
        </p>
      )}
      {error && <InlineAlert title="Deployment did not start" className="mt-3 @3xl:ml-[23px]">{error}</InlineAlert>}
    </li>
  );
}

/* ------------------------------------------------------------------ */
/* History                                                             */
/* ------------------------------------------------------------------ */

/**
 * One compact History row. Selecting it opens the Deployment in the inspector
 * (`?inspect=deployment:{id}`), which shows its logs, cause of failure, and actions.
 */
function DeploymentRow({ deployment, live, historyStatus, selected, onOpen }: {
  deployment: Deployment; live: LiveItem | undefined; historyStatus?: HistoryStatus; selected: boolean; onOpen: () => void;
}) {
  const { resourceName } = useWorkspace();
  const resource = resourceName(deployment.managedResourceId);
  const resourceLabel = deploymentResourceLabel(deployment, resource, historyStatus === 'removed');
  const inFlight = ACTIVE_DEPLOYMENT_STATES.has(deployment.status);
  const deploymentStatus = statusFromDeployment(deployment, {
    resourceExists: historyStatus !== 'removed',
    superseded: historyStatus === 'superseded',
    staged: deploymentWasStaged(deployment),
    serving: historyStatus === 'promoted',
  });

  return (
    <li className={cn(selected && 'bg-muted/25')}>
      <button
        type="button"
        aria-haspopup="dialog"
        aria-label={`Open deployment of ${resourceLabel} ${deployment.commitSha.slice(0, 7) || (recordedImageReference(deployment) ?? 'image')}`}
        onClick={onOpen}
        className="flex w-full items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-muted/40 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring sm:px-5"
      >
        <StatusDot tone={deploymentStatus.tone} />
        <span className="flex min-w-0 flex-1 flex-col gap-x-4 gap-y-1.5 @2xl:flex-row @2xl:items-center">
          <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2.5 gap-y-1.5">
            <span className={cn('min-w-0 truncate font-mono text-[13px] font-semibold leading-5', historyStatus !== 'removed' && resource ? 'text-foreground' : 'text-muted-foreground')}>
              {resourceLabel}
            </span>
            <code
              title={deployment.commitSha || (deployment.image ? upstreamImageOf(deployment.image) : undefined)}
              className="min-w-0 max-w-[22rem] shrink truncate rounded-md border border-border bg-muted/60 px-1.5 py-0.5 font-mono text-[11px] leading-none text-foreground/85"
            >
              {(deployment.commitSha.slice(0, 7) || imageDeploymentChip(deployment))}
            </code>
            <StatusBadge status={deploymentStatus} />
            {resource?.kind === 'job' && deployment.active && (
              <span
                title="Last deployment activated for this Job."
                className="inline-flex h-[22px] shrink-0 items-center gap-1 rounded-full border border-success/25 bg-success/10 px-2 text-[11px] font-medium leading-none text-success"
              >
                <CircleCheck size={11} aria-hidden="true" />
                Active
              </span>
            )}
            {inFlight && live && (
              <ProgressSteps steps={live.steps} variant="segments" className="hidden sm:inline-flex" />
            )}
          </span>
          <span className="flex shrink-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-muted-foreground">
            {deployment.startedBy
              ? <StartedByText startedBy={deployment.startedBy} interactive={false} className="max-w-[14rem] truncate" />
              : deployment.actor?.includes('@')
                ? <Sensitive value={deployment.actor} what="email address" interactive={false} className="max-w-[12rem] truncate" />
                : <span className="max-w-[12rem] truncate">{deployment.actor}</span>}
            <Dot />
            <RelativeTime value={deployment.createdAt} />
            <Dot />
            <ElapsedTime since={deployment.createdAt} until={inFlight ? undefined : deployment.completedAt ?? deployment.createdAt} />
          </span>
        </span>
        <ChevronRight size={15} className="shrink-0 text-muted-foreground" aria-hidden="true" />
      </button>
    </li>
  );
}

/* ------------------------------------------------------------------ */
/* Tab                                                                 */
/* ------------------------------------------------------------------ */

function LoadingPanel({ label }: { label: string }) {
  return (
    <Panel className="overflow-hidden" aria-busy="true">
      <span className="sr-only" role="status">Loading {label}</span>
      <ul className="divide-y divide-border" aria-hidden="true">
        {[0, 1].map(row => (
          <li key={row} className="flex items-center gap-4 px-4 py-4 sm:px-5">
            <div className="min-w-0 flex-1">
              <div className={cn('h-3.5 max-w-full animate-pulse rounded-md bg-muted', row ? 'w-32' : 'w-44')} />
              <div className={cn('mt-2.5 h-3 max-w-full animate-pulse rounded-md bg-muted', row ? 'w-56' : 'w-72')} />
            </div>
            <div className="hidden h-[22px] w-16 animate-pulse rounded-full bg-muted sm:block" />
            <div className="h-7 w-20 animate-pulse rounded-2xl bg-muted" />
          </li>
        ))}
      </ul>
    </Panel>
  );
}

/** Sources (what ships from where) and History (recent Deployments). */
export function DeploymentsTab() {
  const { deployments, deploymentHistoryCursor, deploymentProtectionNames, deploymentSources, environment, managed, liveItems, ready, resourceName, protectedEnvironment } = useWorkspace();
  const inspector = useInspector();
  const [configuring, setConfiguring] = useState<Workload | null>(null);
  // Keeps the form on screen while the sheet animates closed.
  const [shownConfiguring, setShownConfiguring] = useState<Workload | null>(null);
  const [filter, setFilter] = useState('');
  const [limit, setLimit] = useState(HISTORY_PAGE);
  const [older, setOlder] = useState<{ rows: Deployment[]; cursor?: string }>();
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState('');
  const cursor = older ? older.cursor : deploymentHistoryCursor;
  const history = [...new Map([...(older?.rows ?? []), ...deployments].map(item => [item.id, item])).values()]
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
  const serving = useServingRevisions(history);

  async function loadOlder() {
    if (!cursor || historyLoading) return;
    setHistoryLoading(true);
    setHistoryError('');
    try {
      const page = await fetchJson<{ deployments: Deployment[]; nextCursor?: string }>(
        `/api/environments/${encodeURIComponent(environment.id)}/deployments?before=${encodeURIComponent(cursor)}`,
      );
      setOlder({ rows: [...history, ...page.deployments], cursor: page.nextCursor });
      setLimit(value => value + HISTORY_PAGE);
    } catch (failure) {
      setHistoryError(errorMessage(failure, 'Could not load older deployments.'));
    } finally {
      setHistoryLoading(false);
    }
  }
  if (configuring && configuring !== shownConfiguring) setShownConfiguring(configuring);

  const workloads = managed
    .filter((resource): resource is Workload => resource.resourceType === 'service' || resource.resourceType === 'job')
    .sort((a, b) => a.name.localeCompare(b.name));
  const protectionFor = (resourceId: string) => deploymentProtectionNames?.[resourceId] ?? (protectedEnvironment ? environment.name : undefined);
  // Each source arrives with `githubConnection` from the deployments API (the database layer computes it).
  const summaryFor = (resourceId: string): ((typeof deploymentSources)[number] & { githubConnection?: GitHubConnectionOwner | null }) | undefined =>
    deploymentSources.find(source => source.managedResourceId === resourceId);
  const sourceFor = (resourceId: string) => summaryFor(resourceId)?.config;
  const liveFor = (deployment: Deployment) => liveItems.find(item => item.id === 'deployment:' + deployment.id);

  // Include older pages when filtering history.
  const deployedIds = [...new Set(history.map(deployment => deployment.managedResourceId))];
  // Resources whose name is gone share one "Removed resource" option instead of one each.
  // A removed resource keeps the name recorded with its Deployments.
  const recordedName = (id: string) => resourceName(id)?.name
    ?? history.find(deployment => deployment.managedResourceId === id && deployment.resourceName)?.resourceName ?? undefined;
  const namedIds = deployedIds.filter(id => recordedName(id));
  const hasUnnamed = namedIds.length < deployedIds.length;
  const filterOptions = namedIds.length + (hasUnnamed ? 1 : 0);
  const activeFilter = namedIds.includes(filter) || (hasUnnamed && filter === REMOVED_FILTER) ? filter : '';
  const filtered = activeFilter === REMOVED_FILTER
    ? history.filter(deployment => !recordedName(deployment.managedResourceId))
    : activeFilter ? history.filter(deployment => deployment.managedResourceId === activeFilter) : history;
  const existingIds = new Set(managed.filter(resource => !resource.releasedAt).map(resource => resource.id));
  const historyStatuses = deploymentHistoryStatuses(history, existingIds, serving);
  const shown = filtered.slice(0, limit);

  if (!ready) {
    return (
      <div className="grid gap-8">
        <section className="grid gap-3" aria-label="Sources">
          <SectionHeader title="Sources" />
          <LoadingPanel label="sources" />
        </section>
        <section className="grid gap-3" aria-label="History">
          <SectionHeader title="History" />
          <LoadingPanel label="Deployment history" />
        </section>
      </div>
    );
  }

  if (workloads.length === 0 && deployments.length === 0) {
    return (
      <EmptyState
        icon={<Rocket size={18} aria-hidden="true" />}
        title="No Deployments yet"
        description="Deploy a GitHub repository or a container image to a new Service, or start from a template."
        action={<DeployButton size="sm" />}
      />
    );
  }

  return (
    <div className="grid gap-8">
      <section className="grid gap-3" aria-label="Sources">
        <SectionHeader
          title="Sources"
          count={workloads.length}
          icon={<GitBranch size={15} className="text-muted-foreground" aria-hidden="true" />}
          description="What each Managed Service or Job deploys from. A Service's Git source is set up on its page, under Settings."
        />
        {workloads.length === 0 ? (
          <EmptyState
            icon={<Rocket size={18} aria-hidden="true" />}
            title="Nothing to deploy to"
            description="Deploy a GitHub repository or a container image to a new Managed Service."
            action={<DeployButton size="sm" />}
            className="py-8"
          />
        ) : (
          <Panel className="@container overflow-hidden">
            <ul className="divide-y divide-border">
              {workloads.map(resource => (
                <SourceRow
                  key={resource.id}
                  resource={resource}
                  config={sourceFor(resource.id)}
                  protectedName={protectionFor(resource.id)}
                  authorized={Boolean(summaryFor(resource.id)?.authorized)}
                  githubConnection={summaryFor(resource.id)?.githubConnection}
                  latest={deployments.find(deployment => deployment.managedResourceId === resource.id)}
                  serving={serving}
                  onConfigure={resource.resourceType === 'job' ? () => setConfiguring(resource) : undefined}
                />
              ))}
            </ul>
          </Panel>
        )}
      </section>

      <section className="grid gap-3" aria-label="History">
        <SectionHeader
          title="History"
          count={filtered.length}
          icon={<Rocket size={15} className="text-muted-foreground" aria-hidden="true" />}
          actions={filterOptions > 1 && (
            <NativeSelect
              size="sm"
              aria-label="Filter Deployments by resource"
              value={activeFilter}
              onChange={event => { setFilter(event.target.value); setLimit(HISTORY_PAGE); }}
              className="w-48"
            >
              <NativeSelectOption value="">All resources</NativeSelectOption>
              {namedIds.map(id => (
                <NativeSelectOption key={id} value={id}>
                  {existingIds.has(id) ? recordedName(id) : `${recordedName(id)} (removed)`}
                </NativeSelectOption>
              ))}
              {hasUnnamed && <NativeSelectOption value={REMOVED_FILTER}>Removed resource</NativeSelectOption>}
            </NativeSelect>
          )}
        />
        {deployments.length === 0 ? (
          <EmptyState
            icon={<Rocket size={18} aria-hidden="true" />}
            title="No Deployments yet"
            description="Use Deploy to ship code. Each Deployment shows its build, migration, and rollout here."
            className="py-8"
          />
        ) : (
          <Panel className="@container overflow-hidden">
            <ul className="divide-y divide-border">
              {shown.map(deployment => (
                <DeploymentRow key={deployment.id} deployment={deployment} live={liveFor(deployment)}
                  historyStatus={historyStatuses.get(deployment.id)}
                  selected={inspector.request?.kind === 'deployment' && inspector.request.id === deployment.id}
                  onOpen={() => inspector.open({ kind: 'deployment', id: deployment.id })} />
              ))}
            </ul>
            {(filtered.length > shown.length || cursor || historyError) && (
              <div className="border-t border-border px-4 py-2.5 sm:px-5">
                {historyError && <InlineAlert>{historyError}</InlineAlert>}
                <Button type="button" variant="ghost" size="sm" className="text-muted-foreground" disabled={historyLoading}
                  onClick={() => filtered.length > shown.length ? setLimit(value => value + HISTORY_PAGE) : void loadOlder()}>
                  {historyLoading ? 'Loading history' : historyError ? 'Retry history' : 'Show more'}
                </Button>
              </div>
            )}
          </Panel>
        )}
      </section>

      <Sheet open={configuring !== null} onOpenChange={open => { if (!open) setConfiguring(null); }}>
        <SheetContent className="gap-0 data-[side=right]:w-full data-[side=right]:sm:max-w-md">
          {shownConfiguring && (
            <SourceForm
              key={shownConfiguring.id}
              resource={shownConfiguring}
              config={sourceFor(shownConfiguring.id)}
              protectedName={protectionFor(shownConfiguring.id)}
              onDone={() => setConfiguring(null)}
            />
          )}
        </SheetContent>
      </Sheet>
    </div>
  );
}
