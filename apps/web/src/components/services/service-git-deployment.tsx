'use client';

import { useState } from 'react';
import { Copy } from 'lucide-react';
import type { DeploymentSourceConfig, GitDeploymentSourceSummary, GitWebhookDelivery } from '@soldeck/core';
import { RelativeTime } from '@/components/relative-time';
import { Sensitive, SensitiveGitHubRepo, useSensitivePreferences } from '@/components/sensitive';
import { Button } from '@/components/ui/button';
import { GatedButton } from '@/components/ui/gated-button';
import { Input } from '@/components/ui/input';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select';
import { InlineAlert, Panel, StatusPill } from '@/components/workspace/primitives';
import { errorMessage, isOverrideCancelled, sendWithOverrides } from '@/lib/api';
import { plainMessage } from '@/lib/plain-messages';
import { PROTECTED_GIT_NO_TRAFFIC_NOTE } from './container-image-deploy-model';
import { deploymentWasStaged, rolloutReasonLabel } from './deployment-outcome';
import type { ServiceDeploymentSummary } from './service-detail';
import {
  GitHubConnectionNotice, githubConnectionReason, GitHubSourcePicker, githubSetupMessage, type GitHubSelection,
} from './github-source-picker';
import { initialPushDetection, PushDetectionPicker } from './push-detection-picker';

type PushBehavior = 'manual' | 'candidate' | 'automatic';

const deliveryOutcome: Record<GitWebhookDelivery['outcome'], string> = {
  queued: 'Deployment queued',
  duplicate: 'Deployment already queued',
  manual_only: 'Manual deploys only',
  authorization_required: 'Source needs to be authorized for this Environment',
  blocked: 'Deployment blocked by current Service or Environment state',
  superseded: 'Superseded by the current branch tip',
};

function pushBehavior(config?: DeploymentSourceConfig): PushBehavior {
  if (config?.webhookMode === 'candidate') return 'candidate';
  return config?.automaticDeploy === false ? 'manual' : 'automatic';
}

export function ServiceGitDeployment({
  url, resourceId, source, webhookUrl, webhookUrlRestricted, githubAppAvailable, githubSetup, migrationJobs, deployment, protectedName, promotionPaused,
  trafficPercent, permissionReason, onSaved, onRevisions,
}: {
  url: string;
  resourceId: string;
  source?: GitDeploymentSourceSummary;
  webhookUrl?: string;
  webhookUrlRestricted?: boolean;
  githubAppAvailable?: boolean;
  githubSetup?: string;
  migrationJobs: { id: string; name: string }[];
  deployment?: ServiceDeploymentSummary;
  protectedName: string | null;
  promotionPaused: boolean;
  trafficPercent(revision: string): number | undefined;
  /** Why the signed-in Google account cannot update this Service (Git deploys update it), or null. */
  permissionReason: string | null;
  onSaved(): void;
  onRevisions(): void;
}) {
  const [setupMessage, setSetupMessage] = useState(() => githubSetupMessage(githubSetup));
  const [editing, setEditing] = useState(Boolean(setupMessage));
  const [copiedWebhook, setCopiedWebhook] = useState(false);
  const { hideSensitive } = useSensitivePreferences();
  // The source keeps deploying, but only the Google account that made its GitHub connection changes it.
  const configureReason = permissionReason ?? githubConnectionReason(source?.githubConnection);
  const canConfigure = !configureReason;
  const config = source?.config;
  const behavior = pushBehavior(config);
  const polling = Boolean(config?.githubInstallationId && config.pushDetection === 'poll');
  const delivery = polling ? undefined : source?.lastWebhookDelivery;
  const branchPoll = polling ? source?.lastBranchPoll : undefined;
  const changeLabel = polling ? 'Branch changes' : 'Pushes';
  const effectiveBehavior = deployment?.mode ?? behavior;
  const migrationSelected = deployment ? Boolean(deployment.migrationJobId) : Boolean(config?.preDeployMigrationJobId);
  const migrationName = deployment?.migrationJobId && deployment.migrationJobId !== config?.preDeployMigrationJobId
    ? migrationJobs.find(job => job.id === deployment.migrationJobId)?.name : source?.migrationJobName;
  const strategy = deployment?.buildStrategy ?? config?.buildStrategy;
  const status = deployment?.status;
  const buildReady = Boolean(deployment?.image) || status === 'migrating' || status === 'rolling_out' || status === 'succeeded';
  const staged = deployment ? deploymentWasStaged(deployment) : false;
  const revision = deployment?.revisionName;
  const percent = revision ? trafficPercent(revision) : undefined;
  const buildStatus = buildReady ? 'Complete' : status === 'building' ? 'Building' : status === 'failed' ? 'Failed' : 'Waiting';
  const migrationStatus = status === 'migrating' ? 'Running' : status === 'rolling_out' || status === 'succeeded' ? 'Complete'
    : status === 'failed' && buildReady ? 'Stopped' : 'Waiting';
  const revisionStatus = revision ?? (status === 'rolling_out' ? 'Creating revision' : status === 'failed' ? 'Stopped' : 'Waiting');
  let promotionStatus = effectiveBehavior === 'manual' ? 'Manual deploys only' : `${changeLabel} stage for manual promotion`;
  // Protected environments never promote automatically: every deploy, including one started by a push,
  // starts without traffic (the server enforces it), so a preauthorized source only stages.
  if (protectedName) promotionStatus = effectiveBehavior === 'manual' ? 'Manual deploys only'
    : effectiveBehavior === 'candidate' || source?.authorized ? `${changeLabel} stage for manual promotion`
      : 'Authorization required';
  if (staged && percent !== undefined && percent > 0) promotionStatus = `Serving ${percent}% of traffic`;
  else if (deployment?.rolloutOutcome === 'promoted') promotionStatus = 'Automatically promoted';
  else if (staged) promotionStatus = 'Staged for manual promotion';
  else if (effectiveBehavior === 'automatic' && !protectedName) {
    promotionStatus = promotionPaused ? 'Automatic promotion paused' : 'Automatic promotion enabled';
  }
  if (status === 'failed' && !staged) promotionStatus = 'Deployment stopped';

  return (
    <Panel className="grid gap-4 p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="grid gap-2">
          <h2 className="text-sm font-semibold text-foreground">Git deployments</h2>
          {config ? (
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <a
                href={`https://github.com/${config.repo}`}
                target="_blank"
                rel="noreferrer"
                aria-label={hideSensitive ? `GitHub repository ${config.repo.split('/')[1] ?? ''}`.trim() : undefined}
                className="break-all font-mono text-primary hover:underline"
              >
                <SensitiveGitHubRepo repository={config.repo} interactive={false} />
              </a>
              <span className="break-all font-mono text-muted-foreground">{config.branch}</span>
              <StatusPill tone={
                behavior === 'manual' ? 'neutral'
                  : polling
                    ? branchPoll?.status === 'failed' ? 'danger'
                      : branchPoll?.status === 'rate_limited' ? 'warning'
                        : branchPoll?.status === 'succeeded' ? 'success'
                          : 'neutral'
                    : delivery ? 'success' : 'neutral'
              }>
                {behavior === 'manual' ? 'Manual deploys only' : polling ? 'Branch polling' : delivery ? 'Connected' : 'Awaiting first delivery'}
              </StatusPill>
              {config.githubInstallationId && <span className="text-muted-foreground">GitHub App</span>}
            </div>
          ) : <p className="text-xs text-muted-foreground">Choose a GitHub repository and branch to build this Service with Cloud Build.</p>}
        </div>
        {/* Shown whenever the form is not: an account that cannot change the source sees the button disabled, with the reason. */}
        {!(editing && canConfigure) && <GatedButton type="button" size="sm" variant="outline" reason={configureReason} onClick={() => setEditing(true)}>
          {config ? 'Configure Git source' : 'Set up Git source'}
        </GatedButton>}
      </div>

      {setupMessage && <InlineAlert tone={githubSetup === 'connected' ? 'success' : 'warning'}>{setupMessage}</InlineAlert>}
      <GitHubConnectionNotice connection={source?.githubConnection} canConnect={Boolean(githubAppAvailable)} resourceId={resourceId} />
      {canConfigure && editing && (
        <GitSourceForm url={url} resourceId={resourceId} source={source} migrationJobs={migrationJobs}
          canInstall={Boolean(githubAppAvailable)} githubAppAvailable={githubAppAvailable}
          preferGitHubApp={githubSetup === 'connected'}
          protectedName={protectedName} onCancel={() => setEditing(false)} onSaved={() => {
            setEditing(false);
            setSetupMessage(undefined);
            onSaved();
          }} />
      )}

      {config && (
        <>
          {delivery && <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
            <span className="font-medium text-foreground">Last verified push</span>
            <RelativeTime value={delivery.receivedAt} />
            <a href={`https://github.com/${config.repo}/commit/${delivery.commitSha}`} title={delivery.commitSha}
              target="_blank" rel="noreferrer" className="font-mono text-primary hover:underline">{delivery.commitSha.slice(0, 12)}</a>
            <span>{deliveryOutcome[delivery.outcome]}</span>
          </p>}
          {branchPoll && (
            <div className="grid gap-2">
              {(branchPoll.status === 'failed' || branchPoll.status === 'rate_limited') && (
                <InlineAlert
                  tone={branchPoll.status === 'rate_limited' ? 'warning' : 'danger'}
                  title={
                    branchPoll.errorCode === 'access_denied'
                      ? 'Branch polling access denied'
                      : branchPoll.status === 'rate_limited'
                        ? 'Branch polling rate limited'
                        : 'Branch polling failed'
                  }
                >
                  <div className="grid gap-1">
                    {branchPoll.errorMessage && <p>{plainMessage(branchPoll.errorMessage)}</p>}
                    <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
                      {branchPoll.attemptedAt && <><span>Last attempt</span><RelativeTime value={branchPoll.attemptedAt} /></>}
                      {branchPoll.retryAt && <><span>· Next retry</span><RelativeTime value={branchPoll.retryAt} /></>}
                    </p>
                  </div>
                </InlineAlert>
              )}
              {branchPoll.checkedAt && branchPoll.commitSha ? (
                <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                  <span className="font-medium text-foreground">
                    {branchPoll.status === 'failed' || branchPoll.status === 'rate_limited'
                      ? 'Last successful branch check'
                      : 'Last branch check'}
                  </span>
                  <RelativeTime value={branchPoll.checkedAt} />
                  <a href={`https://github.com/${config.repo}/commit/${branchPoll.commitSha}`} title={branchPoll.commitSha}
                    target="_blank" rel="noreferrer" className="font-mono text-primary hover:underline">{branchPoll.commitSha.slice(0, 12)}</a>
                </p>
              ) : (
                <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                  <span className="font-medium text-foreground">Last successful branch check</span>
                  <span>None yet</span>
                  {branchPoll.status === 'running' && branchPoll.attemptedAt && (
                    <><span>· Checking since</span><RelativeTime value={branchPoll.attemptedAt} /></>
                  )}
                </p>
              )}
            </div>
          )}
          <dl className="grid gap-3 rounded-lg border border-border p-3 text-xs sm:grid-cols-2 xl:grid-cols-4">
            <div><dt className="font-medium">Build</dt><dd className="mt-1 text-muted-foreground">{strategy === 'buildpacks' ? 'Buildpacks' : 'Dockerfile'}{deployment ? ` · ${buildStatus}` : ''}</dd></div>
            <div><dt className="font-medium">Pre-deploy migration</dt><dd className="mt-1 break-words text-muted-foreground">{migrationSelected
              ? <>{migrationName ?? 'Managed Job'}{deployment ? ` · ${migrationStatus}` : ''}</> : 'None'}</dd></div>
            <div><dt className="font-medium">Candidate revision</dt><dd className="mt-1 break-all text-muted-foreground">{revisionStatus}</dd></div>
            <div><dt className="font-medium">Promotion</dt><dd className="mt-1 text-muted-foreground">{promotionStatus}</dd></div>
          </dl>
          {protectedName && !source.authorized && <InlineAlert tone="warning">{source.githubConnection === 'other'
            ? <>Authorize this Git source for {protectedName}: connect GitHub with this account first, then open Configure Git source and type the Environment name.</>
            : <>Authorize this Git source for {protectedName}: open Configure Git source and type the Environment name.</>}</InlineAlert>}
          {deployment?.errorMessage && <InlineAlert title="Git deployment needs attention">{plainMessage(deployment.errorMessage)}</InlineAlert>}
          {staged && <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <Button type="button" size="sm" variant="outline" onClick={onRevisions}>Review revisions</Button>
            {deployment?.rolloutReason && <span>{rolloutReasonLabel[deployment.rolloutReason]}</span>}
          </div>}
          {!config.githubInstallationId && <details open={!delivery || undefined} className="rounded-lg border border-border p-3 text-xs">
            <summary className="cursor-pointer font-medium text-foreground">GitHub webhook setup</summary>
            {webhookUrl ? (
              <div className="mt-2 grid gap-2 text-muted-foreground">
                <p>In <a className="text-primary hover:underline" href={`https://github.com/${config.repo}/settings/hooks`} target="_blank" rel="noreferrer">GitHub repository webhooks</a>, add a webhook with this payload URL.</p>
                <div
                  role="group"
                  aria-label="Webhook payload URL"
                  className="flex items-start gap-2 rounded-md border border-border bg-background px-2.5 py-2"
                >
                  <code className="min-w-0 flex-1 break-all font-mono text-xs text-foreground">
                    <Sensitive value={webhookUrl} what="webhook URL" className="break-all" />
                  </code>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    aria-label="Copy webhook payload URL"
                    onClick={() => {
                      void navigator.clipboard?.writeText(webhookUrl).then(() => {
                        setCopiedWebhook(true);
                        setTimeout(() => setCopiedWebhook(false), 1500);
                      }, () => setCopiedWebhook(false));
                    }}
                  >
                    <Copy size={12} aria-hidden="true" />
                    {copiedWebhook ? 'Copied' : 'Copy'}
                  </Button>
                </div>
                <p>Choose <code>application/json</code> and select the push event. Use the webhook signing secret you set up for Soldeck in the GitHub webhook form.</p>
                {!delivery && <p>Push a commit to <code className="break-all">{config.branch}</code> to verify the connection.</p>}
              </div>
            ) : <p className="mt-2 text-muted-foreground">{webhookUrlRestricted
              ? 'This repository needs its own webhook connection. Set up its payload URL first.'
              : 'The public webhook URL is not set up yet. Set up the GitHub webhook receiver first.'}</p>}
          </details>}
        </>
      )}
    </Panel>
  );
}

function GitSourceForm({ url, resourceId, source, migrationJobs, protectedName, canInstall, githubAppAvailable, preferGitHubApp, onCancel, onSaved }: {
  url: string;
  resourceId: string;
  source?: GitDeploymentSourceSummary;
  migrationJobs: { id: string; name: string }[];
  protectedName: string | null;
  canInstall: boolean;
  githubAppAvailable?: boolean;
  preferGitHubApp: boolean;
  onCancel(): void;
  onSaved(): void;
}) {
  const config = source?.config;
  const [repo, setRepo] = useState(config?.repo ?? '');
  const [branch, setBranch] = useState(config?.branch ?? 'main');
  const [useGitHubApp, setUseGitHubApp] = useState(Boolean(config?.githubInstallationId || preferGitHubApp || (!config && githubAppAvailable)));
  const [selection, setSelection] = useState<GitHubSelection>({
    installationId: config?.githubInstallationId ?? '',
    repositoryId: config?.githubRepositoryId ?? '',
    repository: config?.githubInstallationId ? config.repo : '',
    branch: config?.githubInstallationId ? config.branch : '',
  });
  const [strategy, setStrategy] = useState(config?.buildStrategy ?? 'dockerfile');
  const [migrationJob, setMigrationJob] = useState(config?.preDeployMigrationJobId ?? '');
  const [behavior, setBehavior] = useState<PushBehavior>(
    protectedName && (!config || !source?.authorized) ? 'candidate' : pushBehavior(config),
  );
  const [pushDetection, setPushDetection] = useState<NonNullable<DeploymentSourceConfig['pushDetection']>>(
    initialPushDetection(config),
  );
  const [confirmation, setConfirmation] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  async function save() {
    setSaving(true);
    setError('');
    try {
      await sendWithOverrides(url, {
        action: 'configure', managedResourceId: resourceId, confirmationText: confirmation,
        source: { sourceType: 'git_cloud_build', repo: useGitHubApp ? selection.repository : repo.trim(),
          branch: useGitHubApp ? selection.branch : branch.trim(), buildStrategy: strategy,
          ...(useGitHubApp ? { githubInstallationId: selection.installationId, githubRepositoryId: selection.repositoryId } : {}),
          ...(useGitHubApp && behavior !== 'manual' ? { pushDetection } : {}),
          automaticDeploy: behavior === 'automatic', ...(behavior === 'candidate' ? { webhookMode: 'candidate' } : {}),
          ...(migrationJob ? { preDeployMigrationJobId: migrationJob } : {}) },
      });
      onSaved();
    } catch (failure) {
      if (isOverrideCancelled(failure)) return;
      setError(errorMessage(failure, 'Could not save the Git source.'));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="grid gap-3 rounded-lg border border-border p-3 text-xs">
      {githubAppAvailable && config && !config.githubInstallationId && <label className="grid gap-1 font-medium">GitHub connection
        <NativeSelect value={useGitHubApp ? 'app' : 'legacy'} onChange={event => setUseGitHubApp(event.target.value === 'app')}>
          <NativeSelectOption value="legacy">Repository webhook</NativeSelectOption>
          <NativeSelectOption value="app">GitHub App</NativeSelectOption>
        </NativeSelect>
      </label>}
      <form className="grid gap-3" onSubmit={event => { event.preventDefault(); void save(); }}>
        {useGitHubApp && <GitHubSourcePicker canInstall={canInstall} resourceId={resourceId} selection={selection} onChange={setSelection} />}
        <div className="grid gap-3 sm:grid-cols-2">
          {!useGitHubApp && <><label className="grid gap-1 font-medium">GitHub repository
            <Input required value={repo} onChange={event => setRepo(event.target.value)} placeholder="owner/repository" autoComplete="off" spellCheck={false} />
          </label>
          <label className="grid gap-1 font-medium">Branch
            <Input required value={branch} onChange={event => setBranch(event.target.value)} autoComplete="off" spellCheck={false} />
          </label></>}
          <label className="grid gap-1 font-medium">Build strategy
            <NativeSelect value={strategy} onChange={event => setStrategy(event.target.value as DeploymentSourceConfig['buildStrategy'])}>
              <NativeSelectOption value="dockerfile">Dockerfile</NativeSelectOption>
              <NativeSelectOption value="buildpacks">Buildpacks</NativeSelectOption>
            </NativeSelect>
          </label>
          <label className="grid gap-1 font-medium">Pre-deploy migration Job
            <NativeSelect value={migrationJob} onChange={event => setMigrationJob(event.target.value)}>
              <NativeSelectOption value="">None</NativeSelectOption>
              {config?.preDeployMigrationJobId && !migrationJobs.some(job => job.id === config.preDeployMigrationJobId) && (
                <NativeSelectOption value={config.preDeployMigrationJobId}>{source?.migrationJobName ?? 'Previously configured Job'}</NativeSelectOption>
              )}
              {migrationJobs.map(job => <NativeSelectOption key={job.id} value={job.id}>{job.name}</NativeSelectOption>)}
            </NativeSelect>
          </label>
        </div>
        <label className="grid gap-1 font-medium">{useGitHubApp ? 'Deployment behavior' : 'On verified push'}
          <NativeSelect value={behavior} onChange={event => setBehavior(event.target.value as PushBehavior)}>
            <NativeSelectOption value="candidate">Stage at 0% for manual promotion</NativeSelectOption>
            <NativeSelectOption value="automatic">{protectedName ? 'Preauthorize deploys (without traffic)' : 'Promote automatically'}</NativeSelectOption>
            <NativeSelectOption value="manual">Manual deploys only</NativeSelectOption>
          </NativeSelect>
        </label>
        {protectedName && <p className="text-muted-foreground" data-testid="protected-no-traffic">{PROTECTED_GIT_NO_TRAFFIC_NOTE}</p>}
        {useGitHubApp && behavior !== 'manual' && <PushDetectionPicker value={pushDetection} onChange={setPushDetection} />}
        {protectedName && <label className="grid gap-1 font-medium">Enter the exact Environment name, {protectedName}, to authorize this source
          <Input required value={confirmation} onChange={event => setConfirmation(event.target.value)} />
        </label>}
        {error && <InlineAlert>{error}</InlineAlert>}
        <div className="flex flex-wrap gap-2">
          <Button type="submit" size="sm" disabled={saving || Boolean(protectedName && confirmation !== protectedName) ||
            (useGitHubApp && (!selection.installationId || !selection.repositoryId || !selection.branch))}>{saving ? 'Saving…' : 'Save Git source'}</Button>
          <Button type="button" size="sm" variant="ghost" disabled={saving} onClick={onCancel}>Cancel</Button>
        </div>
      </form>
    </div>
  );
}
