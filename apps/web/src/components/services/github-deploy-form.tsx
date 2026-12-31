'use client';

import { useRef, useState, type FormEvent, type ReactNode } from 'react';
import Link from 'next/link';
import { ArrowUpRight, Rocket } from 'lucide-react';
import type { DeploymentSourceConfig } from '@soldeck/core';
import { useProjectAccess } from '@/components/project-access';
import { RUNTIME_ACCOUNT_PERMISSION } from '../../../../../packages/core/src/engine-permissions';
import { SensitiveGitHubRepo } from '@/components/sensitive';
import { buttonVariants } from '@/components/ui/button';
import { GatedButton } from '@/components/ui/gated-button';
import { Input } from '@/components/ui/input';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select';
import { InlineAlert, Panel } from '@/components/workspace/primitives';
import { errorMessage, isOverrideCancelled, sendWithOverrides } from '@/lib/api';
import { resourceDetailHref, workspaceHref } from '@/lib/workspace-urls';
import { DeployStep } from './deploy-step';
import { PROTECTED_GIT_NO_TRAFFIC_NOTE } from './container-image-deploy-model';
import { newServiceSummary } from './deploy-target';
import { ExposureChoice } from './exposure-choice';
import { DEFAULT_EXPOSURE, PUBLIC_ACCESS_STATEMENT, publicExposureGate, type ServiceExposure } from './service-exposure';
import { GitHubSourcePicker, githubSetupMessage, type GitHubSelection } from './github-source-picker';
import { initialPushDetection, PushDetectionPicker } from './push-detection-picker';
import type { KeyValueRow } from '@/components/workspace/job-bucket-fields';
import { serviceEnvFromRows, serviceEnvProblem, ServiceEnvFields } from '@/components/workspace/service-env-fields';

const emptySelection: GitHubSelection = { installationId: '', repositoryId: '', repository: '', branch: '' };
const serviceNamePattern = '[a-z]([a-z0-9\\-]{0,46}[a-z0-9])?';

function defaultServiceName(repository: string) {
  const name = (repository.split('/')[1] ?? '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+/, '');
  return (/^[a-z]/.test(name) ? name : `service-${name}`).slice(0, 48).replace(/-+$/, '');
}

export function GitHubDeployForm({ environmentId, cloudTargetId, protectedName, reviewChanges = false, canInstall, githubSetup, servicePicker }: {
  environmentId: string;
  /** Project of the environment. With `environmentId` it is the workspace to return to after the request. */
  cloudTargetId: string;
  protectedName?: string;
  /** The environment reviews changes to resources: creating the service waits for approval in the workspace. */
  reviewChanges?: boolean;
  canInstall: boolean;
  githubSetup?: string;
  /** Step 3's "Deploy to" choice, rendered by the Deploy flow. */
  servicePicker?: ReactNode;
}) {
  const { gate } = useProjectAccess({ cloudTargetId });
  // A GitHub deploy creates the service with its runtime service account and builds the repository with Cloud Build.
  const permissionReason = gate(['run.services.create', 'cloudbuild.builds.create', RUNTIME_ACCOUNT_PERMISSION]);
  const [selection, setSelection] = useState(emptySelection);
  const [customName, setCustomName] = useState<string>();
  const [buildStrategy, setBuildStrategy] = useState<DeploymentSourceConfig['buildStrategy'] | 'auto'>('auto');
  const [automaticDeploy, setAutomaticDeploy] = useState(false);
  const [exposure, setExposure] = useState<ServiceExposure>(DEFAULT_EXPOSURE);
  const [envRows, setEnvRows] = useState<KeyValueRow[]>([]);
  const [publicConfirmed, setPublicConfirmed] = useState(false);
  const [pushDetection, setPushDetection] = useState<NonNullable<DeploymentSourceConfig['pushDetection']>>(() => initialPushDetection());
  const [confirmationText, setConfirmationText] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [failure, setFailure] = useState('');
  const [resourceId, setResourceId] = useState('');
  const pending = useRef(false);
  const attempted = useRef(new Map<string, string>());
  const setupMessage = githubSetupMessage(githubSetup);
  const name = customName ?? (selection.repository ? defaultServiceName(selection.repository) : '');
  // Public needs the confirmed statement (the server checks it too).
  const publicUnconfirmed = exposure === 'public' && !publicConfirmed;

  function chooseExposure(value: ServiceExposure) {
    setExposure(value);
    if (value !== 'public') setPublicConfirmed(false);
  }

  async function deploy(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending.current || !selection.installationId || !selection.repositoryId || !selection.branch) return;
    if (protectedName && confirmationText !== protectedName) return;
    if (publicUnconfirmed) return;
    // The same rules as Edit configuration; the server checks them again.
    const envProblem = serviceEnvProblem(envRows);
    if (envProblem) {
      setFailure(envProblem);
      return;
    }
    const env = serviceEnvFromRows(envRows);
    const payload = { ...selection, name, buildStrategy, automaticDeploy, exposure, ...(env.length ? { env } : {}),
      ...(exposure === 'public' ? { confirmPublicAccess: true } : {}),
      ...(automaticDeploy ? { pushDetection } : {}), ...(protectedName ? { confirmationText } : {}) };
    const key = JSON.stringify(payload);
    const requestId = attempted.current.get(key) ?? crypto.randomUUID();
    attempted.current.set(key, requestId);
    pending.current = true;
    setSubmitting(true);
    setFailure('');
    try {
      const result = await sendWithOverrides<{ resourceId: string }>(`/api/environments/${environmentId}/github-deploy`, { ...payload, requestId });
      setResourceId(result.resourceId);
    } catch (error) {
      if (isOverrideCancelled(error)) return;
      setFailure(errorMessage(error, 'Could not start the deployment. Try again.'));
    } finally {
      pending.current = false;
      setSubmitting(false);
    }
  }

  // Creating the service waits for approval in a Protected environment and in one that reviews changes to resources.
  const waitsForApproval = Boolean(protectedName) || reviewChanges;

  if (resourceId) return (
    <Panel className="grid gap-4 p-5">
      <InlineAlert tone="success" title="Deployment requested">
        {protectedName
          ? "Open the workspace and approve the setup from its Activity tab when it is ready. The first deployment queues after the service is set up and starts without traffic. Promote it from the service's Deployments tab."
          : reviewChanges
            ? 'Open the workspace and approve the setup from its Activity tab when it is ready. The first deployment queues after the service is set up.'
            : 'Soldeck is setting up the Cloud Run service. The first deployment queues once it is ready.'}
      </InlineAlert>
      <div className="flex flex-wrap gap-2">
        <Link className={buttonVariants({ variant: waitsForApproval ? 'outline' : 'default' })} href={resourceDetailHref({ kind: 'service', origin: 'managed', id: resourceId })}>
          View Service <ArrowUpRight aria-hidden="true" />
        </Link>
        <Link className={buttonVariants({ variant: waitsForApproval ? 'default' : 'outline' })} href={workspaceHref(cloudTargetId, environmentId, waitsForApproval ? { tab: 'resources', kind: 'service' } : { tab: 'deployments' })}>
          {waitsForApproval ? 'Review change in workspace' : 'Track deployment'}
        </Link>
      </div>
    </Panel>
  );

  return (
    <div className="grid gap-6 text-sm">
      <DeployStep number={2} title="Repository">
        <Panel className="grid gap-4 p-5">
          {setupMessage && <InlineAlert tone={githubSetup === 'connected' ? 'success' : 'warning'}>{setupMessage}</InlineAlert>}
          <fieldset className="min-w-0" disabled={submitting}>
            <GitHubSourcePicker canInstall={canInstall && !submitting} environmentId={environmentId} selection={selection} onChange={setSelection} />
          </fieldset>
        </Panel>
      </DeployStep>
      <form onSubmit={deploy} className="grid gap-6">
        <DeployStep number={3} title="Service">
          <Panel className="grid gap-4 p-5">
            {servicePicker}
            <fieldset className="grid min-w-0 gap-4" disabled={submitting}>
              <label className="grid content-start gap-1 font-medium sm:max-w-xs">Service name
                <Input value={name} onChange={event => setCustomName(event.target.value)} required maxLength={48}
                  pattern={serviceNamePattern} title="Use 1 to 48 lowercase letters, numbers or hyphens. Start with a letter and end with a letter or number." />
              </label>
              <ExposureChoice value={exposure} onChange={chooseExposure} publicReason={publicExposureGate(gate)}
                confirmPublic={publicConfirmed} onConfirmPublicChange={setPublicConfirmed} />
              <details className="rounded-xl border border-border p-3">
                <summary className="cursor-pointer font-medium">Build options</summary>
                <label className="mt-3 grid gap-1 font-medium sm:max-w-xs">Build method
                  <NativeSelect value={buildStrategy} onChange={event => {
                    const value = event.target.value;
                    setBuildStrategy(value === 'dockerfile' || value === 'buildpacks' ? value : 'auto');
                  }}>
                    <NativeSelectOption value="auto">Automatic</NativeSelectOption>
                    <NativeSelectOption value="dockerfile">Dockerfile</NativeSelectOption>
                    <NativeSelectOption value="buildpacks">Buildpacks</NativeSelectOption>
                  </NativeSelect>
                  <span className="text-xs font-normal text-muted-foreground">
                    {buildStrategy === 'auto' ? 'Use a root Dockerfile if present. Otherwise, use Buildpacks.'
                      : buildStrategy === 'dockerfile' ? 'Use the Dockerfile at the root of the repository.'
                      : 'Detect a supported runtime from the source code.'}
                  </span>
                </label>
              </details>
              <label className="flex items-center gap-2">
                <input type="checkbox" checked={automaticDeploy} onChange={event => setAutomaticDeploy(event.target.checked)} className="size-4 accent-primary" />
                Deploy on push
              </label>
              {protectedName && <p className="text-xs text-muted-foreground" data-testid="protected-no-traffic">{PROTECTED_GIT_NO_TRAFFIC_NOTE}</p>}
              {automaticDeploy && <details className="rounded-xl border border-border p-3">
                <summary className="cursor-pointer font-medium">Advanced deployment settings</summary>
                <div className="mt-3"><PushDetectionPicker value={pushDetection} onChange={setPushDetection} /></div>
              </details>}
              <ServiceEnvFields rows={envRows} onChange={setEnvRows} disabled={submitting} />
            </fieldset>
          </Panel>
        </DeployStep>
        <DeployStep number={4} title="Review">
          <Panel className="grid gap-4 p-5">
            <p className="font-medium" data-testid="deploy-summary">
              {newServiceSummary({ name, exposure, minInstances: 0, maxInstances: 3, promote: !protectedName })}
              {selection.repository && selection.branch && (
                <> Builds <SensitiveGitHubRepo repository={selection.repository} /> ({selection.branch}) first.</>
              )}
            </p>
            {exposure === 'public' && (
              <InlineAlert tone="warning" title="Public service">
                {PUBLIC_ACCESS_STATEMENT} Soldeck grants everyone (allUsers) permission to call it.
                {!publicConfirmed && ' Confirm this under Who can reach it to deploy.'}
              </InlineAlert>
            )}
            {protectedName && <fieldset className="grid min-w-0" disabled={submitting}>
              <label className="grid gap-1 font-medium">
                Type {protectedName} to approve the Git source
                <Input value={confirmationText} onChange={event => setConfirmationText(event.target.value)} autoComplete="off" required />
              </label>
            </fieldset>}
            <InlineAlert tone="info" title="Google Cloud charges may apply">
              Deploy creates a Cloud Run service that listens on port 8080, builds the repository with Cloud Build and stores the image in this project.
              {' '}How many of its images and revisions are kept is set in this environment&apos;s Settings, under Image cleanup.
              {waitsForApproval && ' Creating the service also needs your approval in the workspace.'}
            </InlineAlert>
            {failure && <InlineAlert>{failure}</InlineAlert>}
            <div className="flex items-center gap-3">
              <GatedButton type="submit" aria-busy={submitting || undefined} reason={permissionReason}
                disabled={submitting || !name || !selection.repositoryId || !selection.branch || Boolean(protectedName && confirmationText !== protectedName) || publicUnconfirmed}>
                <Rocket aria-hidden="true" /> {submitting ? 'Requesting deployment…' : failure ? 'Retry deploy' : 'Deploy'}
              </GatedButton>
            </div>
          </Panel>
        </DeployStep>
      </form>
    </div>
  );
}
