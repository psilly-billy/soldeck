'use client';

/**
 * Deploy flow, "Container image" source: deploys an existing Artifact Registry image either to a
 * new Cloud Run Service (created first) or to a Soldeck-managed Service of this environment. The
 * steps and the endpoints behind them are described in `container-image-deploy-model.ts`. Each
 * step keeps its own server-side checks; this form only collects what those calls require.
 *
 * The new revision gets 100% of traffic by default. "Deploy without traffic" keeps it at 0% so it
 * can be promoted later from the service page.
 */
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import Link from 'next/link';
import { ArrowUpRight, Check, LoaderCircle, Rocket, X } from 'lucide-react';
import { cn } from 'cn';
import { useProjectAccess } from '@/components/project-access';
import { Button, buttonVariants } from '@/components/ui/button';
import { GatedButton } from '@/components/ui/gated-button';
import { Input } from '@/components/ui/input';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select';
import { cpuPresets, memoryPresets } from '@/components/workspace/model';
import { CostEstimatePanel } from '@/components/workspace/cost-estimate-panel';
import { Field, InlineAlert, Panel } from '@/components/workspace/primitives';
import { errorMessage, fetchJson, isOverrideCancelled, sendWithOverrides } from '@/lib/api';
import { plainMessage } from '@/lib/plain-messages';
import { resourceDetailHref, workspaceHref } from '@/lib/workspace-urls';
import {
  DEFAULT_SERVICE_SIZING, PROTECTED_NO_TRAFFIC_NOTE, buildServiceRequest, deploymentFinished, effectivePromote, imageDeployUrls,
  provisionState, serviceNameFromImage,
  validateImageDeploy, type DeploymentProgress, type ServiceSizing,
} from './container-image-deploy-model';
import { DeployStep } from './deploy-step';
import { existingServiceSummary, newServiceSummary } from './deploy-target';
import { ExposureChoice } from './exposure-choice';
import {
  DEFAULT_EXPOSURE, PUBLIC_ACCESS_STATEMENT, exposureSpec, keptExposureSentence, publicExposureGate, type ServiceExposure,
} from './service-exposure';
import { rolloutReasonLabel } from './deployment-outcome';
import type { KeyValueRow } from '@/components/workspace/job-bucket-fields';
import { serviceEnvFromRows, serviceEnvProblem, ServiceEnvFields } from '@/components/workspace/service-env-fields';

type Step = 'create' | 'provision' | 'stage' | 'rollout' | 'done';

interface RunState {
  step: Step;
  resourceId?: string;
  changeId?: string;
  deploymentId?: string;
  /** The plan waits for you to approve it in the workspace (Protected Environment). */
  awaitingApproval?: boolean;
  /** The last deployment read, while it rolls out and once it finished. */
  deployment?: DeploymentProgress;
  error?: string;
  /** The step cannot be retried from here (for example, the plan failed). */
  fatal?: boolean;
}

const MONO = 'font-mono text-[13px]';

function wait(ms: number) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export function ContainerImageDeploy({
  environmentId, cloudTargetId, region, protectedName, reviewChanges = false, pollIntervalMs = 3000, target = null, promote: controlledPromote,
  onPromoteChange, servicePicker,
}: {
  environmentId: string;
  cloudTargetId: string;
  /** The project's region, for the cost estimate of a new service. Without it no estimate is shown. */
  region?: string;
  /** Name of the Environment when it is Protected. The deploy then needs it typed. */
  protectedName?: string;
  /** The environment reviews changes to resources: creating a new service waits for approval in the workspace. */
  reviewChanges?: boolean;
  pollIntervalMs?: number;
  /** The existing Soldeck-managed service to deploy to, or `null` to create one. Its exposure is kept. */
  target?: { id: string; name: string; exposure?: ServiceExposure | null } | null;
  /** Send 100% of traffic to the new revision. Defaults to true. */
  promote?: boolean;
  onPromoteChange?: (promote: boolean) => void;
  /** Step 3's "Deploy to" choice, rendered by the flow. */
  servicePicker?: ReactNode;
}) {
  const { gate } = useProjectAccess({ cloudTargetId });
  const [image, setImage] = useState('');
  const [customName, setCustomName] = useState<string>();
  const [sizing, setSizing] = useState<ServiceSizing>(DEFAULT_SERVICE_SIZING);
  const [exposure, setExposure] = useState<ServiceExposure>(DEFAULT_EXPOSURE);
  const [envRows, setEnvRows] = useState<KeyValueRow[]>([]);
  const [publicConfirmed, setPublicConfirmed] = useState(false);
  const [confirmationText, setConfirmationText] = useState('');
  const [localPromote, setLocalPromote] = useState(true);
  const [formError, setFormError] = useState('');
  const [run, setRun] = useState<RunState | null>(null);
  const alive = useRef(true);
  const pending = useRef(false);
  // The values the run was started with, so a retry deploys exactly what was confirmed.
  const submitted = useRef({ image: '', name: '', confirmationText: '', promote: true, existing: false });

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  // Protected environments never promote from here; the server refuses it too.
  const promote = effectivePromote(protectedName, controlledPromote ?? localPromote);
  const trimmedImage = image.trim();
  const name = target ? target.name : customName ?? serviceNameFromImage(trimmedImage);
  // Standard environments: the server still checks that the confirmation is the image being
  // deployed, so the image entered once is sent as its own confirmation.
  const confirmationName = protectedName ?? trimmedImage;
  const typedConfirmation = protectedName ? confirmationText : trimmedImage;

  function setField<K extends keyof ServiceSizing>(field: K, value: ServiceSizing[K]) {
    setSizing(current => ({ ...current, [field]: value }));
  }

  function chooseExposure(value: ServiceExposure) {
    setExposure(value);
    setField('ingress', exposureSpec(value).ingress);
    if (value !== 'public') setPublicConfirmed(false);
  }

  const publicReason = publicExposureGate(gate);
  // Deploying to an existing service updates it; a new service is created first.
  const permissionReason = gate(target ? 'run.services.update' : ['run.services.create', 'run.services.update']);
  // A new Public service needs the confirmed statement; the server refuses it otherwise.
  const publicUnconfirmed = !target && exposure === 'public' && !publicConfirmed;

  function setPromote(value: boolean) {
    setLocalPromote(value);
    onPromoteChange?.(value);
  }

  async function follow(resourceId: string, deploymentId: string) {
    setRun({ step: 'rollout', resourceId, deploymentId });
    while (alive.current) {
      let deployment: DeploymentProgress;
      try {
        deployment = await fetchJson<DeploymentProgress>(imageDeployUrls.deployment(deploymentId));
      } catch (error) {
        if (alive.current) {
          setRun({ step: 'rollout', resourceId, deploymentId,
            error: errorMessage(error, 'Could not check the deployment.') });
        }
        return;
      }
      if (!alive.current) return;
      if (deploymentFinished(deployment)) {
        setRun({ step: 'done', resourceId, deploymentId, deployment, fatal: deployment.status === 'failed' });
        return;
      }
      setRun({ step: 'rollout', resourceId, deploymentId, deployment });
      await wait(pollIntervalMs);
    }
  }

  async function stage(resourceId: string) {
    setRun({ step: 'stage', resourceId });
    let deployment: { id: string };
    try {
      deployment = await sendWithOverrides<{ id: string }>(imageDeployUrls.deployments(environmentId), {
        managedResourceId: resourceId,
        action: 'stage_image',
        image: submitted.current.image,
        confirmationText: submitted.current.confirmationText,
        promote: submitted.current.promote,
      });
    } catch (error) {
      if (!alive.current) return;
      if (isOverrideCancelled(error) && submitted.current.existing) {
        pending.current = false;
        setRun(null);
        return;
      }
      if (submitted.current.existing) {
        // Nothing was created: back to the form with the server's reason.
        pending.current = false;
        setRun(null);
        setFormError(errorMessage(error, 'Could not deploy the image. Try again.'));
      } else {
        setRun({ step: 'stage', resourceId, error: errorMessage(error, 'Could not deploy the image. Try again.') });
      }
      return;
    }
    if (alive.current) await follow(resourceId, deployment.id);
  }

  async function provision(resourceId: string, changeId: string, initialStatus?: string) {
    let status = initialStatus;
    let detail: string | null = null;
    setRun({ step: 'provision', resourceId, changeId });
    while (alive.current) {
      if (status) {
        const state = provisionState(status);
        if (state === 'applied') break;
        if (state === 'failed') {
          setRun({
            step: 'provision', resourceId, changeId, fatal: true,
            error: detail || 'Setting up this service in Google Cloud failed.',
          });
          return;
        }
        setRun({ step: 'provision', resourceId, changeId, awaitingApproval: state === 'awaiting_approval' });
      }
      await wait(pollIntervalMs);
      if (!alive.current) return;
      try {
        const change = await fetchJson<{ status: string; errorMessage?: string | null }>(imageDeployUrls.change(environmentId, changeId));
        status = change.status;
        detail = plainMessage(change.errorMessage) ?? null;
      } catch (error) {
        if (alive.current) {
          setRun({ step: 'provision', resourceId, changeId, error: errorMessage(error, 'Could not check the setup status.') });
        }
        return;
      }
    }
    if (alive.current) await stage(resourceId);
  }

  async function start(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending.current || run) return;
    const problem = validateImageDeploy({
      name, image: trimmedImage, sizing, confirmationText: typedConfirmation, confirmationName, existingService: Boolean(target),
    });
    if (problem) {
      setFormError(problem);
      return;
    }
    if (publicUnconfirmed) {
      setFormError(`Confirm "${PUBLIC_ACCESS_STATEMENT}" to create a Public service, or choose who can reach it again.`);
      return;
    }
    // A new service's variables follow the same rules as Edit configuration.
    const envProblem = target ? null : serviceEnvProblem(envRows);
    if (envProblem) {
      setFormError(envProblem);
      return;
    }
    const env = serviceEnvFromRows(envRows);
    pending.current = true;
    setFormError('');
    submitted.current = { image: trimmedImage, name, confirmationText: typedConfirmation, promote, existing: Boolean(target) };
    if (target) {
      await stage(target.id);
      return;
    }
    setRun({ step: 'create' });
    let created: { resource: { id: string }; change: { id: string; status?: string } };
    try {
      created = await sendWithOverrides(imageDeployUrls.createService(environmentId),
        { ...buildServiceRequest(name, sizing, exposure, publicConfirmed), ...(env.length ? { env } : {}) });
    } catch (error) {
      // Nothing was created: back to the form.
      pending.current = false;
      if (!alive.current) return;
      setRun(null);
      if (isOverrideCancelled(error)) return;
      setFormError(errorMessage(error, 'Could not create the service. Try again.'));
      return;
    }
    await provision(created.resource.id, created.change.id, created.change.status);
  }

  if (run) {
    return (
      <ImageDeployProgress
        run={run}
        name={submitted.current.name}
        image={submitted.current.image}
        existing={submitted.current.existing}
        promote={submitted.current.promote}
        cloudTargetId={cloudTargetId}
        environmentId={environmentId}
        protectedName={protectedName}
        onRetryProvision={() => run.resourceId && run.changeId && void provision(run.resourceId, run.changeId)}
        onRetryStage={() => run.resourceId && void stage(run.resourceId)}
        onRetryFollow={() => run.resourceId && run.deploymentId && void follow(run.resourceId, run.deploymentId)}
      />
    );
  }

  const summary = target
    ? existingServiceSummary(target.name, promote)
    : newServiceSummary({ name, exposure, minInstances: sizing.minInstances, maxInstances: sizing.maxInstances, promote });

  return (
    <form onSubmit={event => void start(event)} className="grid gap-6 text-sm" noValidate>
      <DeployStep number={2} title="Image">
        <Panel className="grid gap-4 p-5">
          <Field label="Image digest" hint="An Artifact Registry image pinned by digest: REGION-docker.pkg.dev/PROJECT/REPOSITORY/IMAGE@sha256:…">
            <Input value={image} onChange={event => setImage(event.target.value)} required autoComplete="off" spellCheck={false}
              placeholder="us-central1-docker.pkg.dev/my-project/app/web@sha256:…" className={MONO} />
          </Field>
        </Panel>
      </DeployStep>

      <DeployStep number={3} title="Service">
        <Panel className="grid gap-4 p-5">
          {servicePicker}
          {target && (
            <p className="text-xs text-muted-foreground" data-testid="current-exposure">
              {keptExposureSentence(target.name, target.exposure ?? null)} Change it on the service page.
            </p>
          )}
          {!target && (
            <>
              <Field label="Service name" hint="Up to 48 lowercase letters, numbers or hyphens, starting with a letter.">
                <Input value={name} onChange={event => setCustomName(event.target.value)} required maxLength={48}
                  autoComplete="off" autoCapitalize="none" spellCheck={false} className={cn(MONO, 'sm:max-w-xs')} />
              </Field>

              <ExposureChoice value={exposure} onChange={chooseExposure} publicReason={publicReason}
                confirmPublic={publicConfirmed} onConfirmPublicChange={setPublicConfirmed} />

              <details className="rounded-xl border border-border p-3" data-testid="advanced-sizing">
                <summary className="cursor-pointer font-medium">Advanced</summary>
                <p className="mt-1 text-xs text-muted-foreground">Port and sizing. The defaults match a new service.</p>
                <div className="mt-3 grid items-start gap-4 sm:grid-cols-2">
                  <Field label="Port" hint="The port your container listens on.">
                    <Input type="number" inputMode="numeric" min={1} max={65535} value={sizing.port}
                      onChange={event => setField('port', event.target.value)} className={MONO} />
                  </Field>
                  <Field label="CPU">
                    <NativeSelect value={sizing.cpuPreset} onChange={event => {
                      const cpuPreset = event.target.value;
                      setSizing(current => ({
                        ...current, cpuPreset,
                        memoryPreset: cpuPreset === '1' && current.memoryPreset === '4Gi' ? '2Gi' : current.memoryPreset,
                      }));
                    }}>
                      {cpuPresets.map(cpu => <NativeSelectOption key={cpu} value={cpu}>{cpu} vCPU</NativeSelectOption>)}
                    </NativeSelect>
                  </Field>
                  <Field label="Memory" hint={sizing.cpuPreset === '1' ? '4Gi needs 2 vCPU.' : undefined}>
                    <NativeSelect value={sizing.memoryPreset} onChange={event => setField('memoryPreset', event.target.value)}>
                      {memoryPresets.map(memory => (
                        <NativeSelectOption key={memory} value={memory} disabled={memory === '4Gi' && sizing.cpuPreset === '1'}>{memory}</NativeSelectOption>
                      ))}
                    </NativeSelect>
                  </Field>
                  <Field label="Maximum concurrency" optional hint="Requests per instance. Leave blank to use the Cloud Run setting.">
                    <Input type="number" inputMode="numeric" min={1} max={1000} value={sizing.maxConcurrency}
                      onChange={event => setField('maxConcurrency', event.target.value)} className={MONO} />
                  </Field>
                  <Field label="Request timeout" optional hint="Seconds. Leave blank to use the Cloud Run setting.">
                    <Input type="number" inputMode="numeric" min={1} max={3600} value={sizing.requestTimeoutSeconds}
                      onChange={event => setField('requestTimeoutSeconds', event.target.value)} className={MONO} />
                  </Field>
                  <Field label="Minimum instances" hint="0 scales to zero when idle. Each instance above 0 is kept warm and charged all month.">
                    <Input type="number" inputMode="numeric" min={0} max={1000} value={sizing.minInstances}
                      onChange={event => setField('minInstances', event.target.value)} className={MONO} />
                  </Field>
                  <Field label="Maximum instances">
                    <Input type="number" inputMode="numeric" min={1} max={1000} value={sizing.maxInstances}
                      onChange={event => setField('maxInstances', event.target.value)} className={MONO} />
                  </Field>
                </div>
              </details>

              <ServiceEnvFields rows={envRows} onChange={setEnvRows} disabled={false} />
            </>
          )}
        </Panel>
      </DeployStep>

      <DeployStep number={4} title="Review">
        <Panel className="grid gap-4 p-5">
          <p className="font-medium" data-testid="deploy-summary">{summary}</p>
          {target && <p className="text-xs text-muted-foreground" data-testid="deploy-exposure">{keptExposureSentence(target.name, target.exposure ?? null)}</p>}
          {!target && exposure === 'public' && (
            <InlineAlert tone="warning" title="Public service">
              {PUBLIC_ACCESS_STATEMENT} Soldeck grants everyone (allUsers) permission to call it.
              {!publicConfirmed && ' Confirm this under Who can reach it to deploy.'}
            </InlineAlert>
          )}
          <label className="flex items-start gap-2">
            <input type="checkbox" checked={!promote} disabled={Boolean(protectedName)}
              aria-describedby={protectedName ? 'protected-no-traffic-note' : undefined}
              onChange={event => setPromote(!event.target.checked)} className="mt-0.5 size-4 accent-primary disabled:opacity-70" />
            <span>
              Deploy without traffic (promote later from the service page)
              <span id={protectedName ? 'protected-no-traffic-note' : undefined} className="block text-xs text-muted-foreground">
                {protectedName
                  ? PROTECTED_NO_TRAFFIC_NOTE
                  : 'The current revision keeps serving. Use this to check the new revision before it gets traffic.'}
              </span>
            </span>
          </label>
          {protectedName && (
            <Field label={`Type ${protectedName} to confirm`}
              hint="This environment is Protected. Type its name to deploy here.">
              <Input value={confirmationText} onChange={event => setConfirmationText(event.target.value)} required
                autoComplete="off" spellCheck={false} className={MONO} />
            </Field>
          )}
          {!target && region && (
            <CostEstimatePanel region={region} resources={[{ resourceType: 'service', spec: {
              name, minInstances: Number(sizing.minInstances) || 0, cpuPreset: sizing.cpuPreset, memoryPreset: sizing.memoryPreset,
            } }]} />
          )}
          {!target && (
            <InlineAlert tone="info" title="Google Cloud charges may apply">
              Deploy creates a Cloud Run service in this environment and runs the image on it.
              {(protectedName || reviewChanges) && ' Creating the service also needs your approval in the workspace.'}
            </InlineAlert>
          )}
          {formError && <InlineAlert title="Check the form">{formError}</InlineAlert>}
          <div>
            <GatedButton type="submit" reason={permissionReason}
              disabled={!trimmedImage || !name || !confirmationName || typedConfirmation !== confirmationName || publicUnconfirmed}>
              <Rocket aria-hidden="true" /> Deploy
            </GatedButton>
          </div>
        </Panel>
      </DeployStep>
    </form>
  );
}

function StepRow({ state, title, children }: { state: 'waiting' | 'active' | 'done' | 'failed'; title: string; children?: ReactNode }) {
  return (
    <li className="flex gap-3" data-step-state={state}>
      <span className={cn(
        'mt-0.5 grid size-5 shrink-0 place-items-center rounded-full border',
        state === 'done' && 'border-success/40 bg-success/10 text-success',
        state === 'active' && 'border-primary/40 bg-primary/10 text-primary',
        state === 'failed' && 'border-destructive/40 bg-destructive/10 text-destructive',
        state === 'waiting' && 'border-border text-muted-foreground',
      )} aria-hidden="true">
        {state === 'done' ? <Check className="size-3" /> : state === 'failed' ? <X className="size-3" />
          : state === 'active' ? <LoaderCircle className="size-3 animate-spin" /> : null}
      </span>
      <div className="min-w-0">
        <p className="font-medium">{title}<span className="sr-only">: {state}</span></p>
        {children && <div className="mt-1 text-xs text-muted-foreground">{children}</div>}
      </div>
    </li>
  );
}

function ImageDeployProgress({
  run, name, image, existing, promote, cloudTargetId, environmentId, protectedName, onRetryProvision, onRetryStage, onRetryFollow,
}: {
  run: RunState;
  name: string;
  image: string;
  existing: boolean;
  promote: boolean;
  cloudTargetId: string;
  environmentId: string;
  protectedName?: string;
  onRetryProvision: () => void;
  onRetryStage: () => void;
  onRetryFollow: () => void;
}) {
  const steps: Step[] = existing ? ['stage', 'rollout', 'done'] : ['create', 'provision', 'stage', 'rollout', 'done'];
  const current = steps.indexOf(run.step);
  const failed = run.step === 'done' ? run.deployment?.status === 'failed' : Boolean(run.error);
  const stateOf = (step: Step) => {
    const index = steps.indexOf(step);
    if (index < current) return 'done' as const;
    if (index > current) return 'waiting' as const;
    return failed ? 'failed' as const : 'active' as const;
  };
  const deployment = run.deployment;
  const succeeded = run.step === 'done' && deployment?.status === 'succeeded';
  const promoted = succeeded && deployment.rolloutOutcome === 'promoted';
  const revision = deployment?.revisionName;
  const serviceHref = run.resourceId ? resourceDetailHref({ kind: 'service', origin: 'managed', id: run.resourceId }) : undefined;
  const revisionsHref = run.resourceId ? resourceDetailHref({ kind: 'service', origin: 'managed', id: run.resourceId }, { tab: 'revisions' }) : undefined;
  const reviewHref = workspaceHref(cloudTargetId, environmentId, { tab: 'resources', kind: 'service' });

  return (
    <Panel className="grid gap-4 p-5 text-sm" aria-live="polite">
      <div>
        <h2 className="font-medium">Deploying to <span className="font-mono">{name}</span></h2>
        <p className="mt-0.5 break-all font-mono text-xs text-muted-foreground">{image}</p>
      </div>
      <ol className="grid gap-3" aria-label="Deploy steps">
        {!existing && <StepRow state={stateOf('create')} title="Create the service" />}
        {!existing && (
          <StepRow state={stateOf('provision')} title="Set it up in Google Cloud">
            {run.step === 'provision' && !run.error && (run.awaitingApproval
              ? <>The setup is waiting for your approval. <a href={reviewHref} target="_blank" rel="noreferrer" className="underline">Review it in the workspace</a> (opens in a new tab); this page continues once it is approved and applied.</>
              : 'This usually takes a minute or two.')}
          </StepRow>
        )}
        <StepRow state={stateOf('stage')} title="Request the new revision" />
        <StepRow state={run.step === 'done' ? (failed ? 'failed' : 'done') : stateOf('rollout')}
          title={promote ? 'Start the new revision and send traffic to it' : 'Start the new revision'}>
          {run.step === 'rollout' && !run.error && (deployment?.errorMessage
            ? `Waiting: ${plainMessage(deployment.errorMessage)}`
            : 'You can leave this page; the deployment continues.')}
        </StepRow>
      </ol>

      {succeeded && (promoted ? (
        <InlineAlert tone="success" title="Deployed">
          {name} now sends 100% of traffic to the new revision{revision ? ` ${revision}` : ''}.
        </InlineAlert>
      ) : promote ? (
        <InlineAlert tone="warning" title="New revision ready, traffic not moved">
          The new revision{revision ? ` ${revision}` : ''} is ready but did not get traffic.{' '}
          {deployment.rolloutReason ? rolloutReasonLabel[deployment.rolloutReason] : ''} Promote it from the service page.
        </InlineAlert>
      ) : (
        <InlineAlert tone="success" title="New revision ready">
          The new revision{revision ? ` ${revision}` : ''} has no traffic. Promote it from the service page when it is ready.
        </InlineAlert>
      ))}
      {run.step === 'done' && deployment?.status === 'failed' && (
        <InlineAlert title="The deployment failed">
          {plainMessage(deployment.errorMessage) ?? 'The new revision could not be started.'} The current revision keeps serving.
        </InlineAlert>
      )}
      {run.error && run.step === 'provision' && (
        <InlineAlert title={run.fatal ? 'Setup failed' : 'Could not check the setup'}>
          The service {name} was created. {run.error}{' '}
          {run.fatal
            ? 'Open the workspace Activity to see what went wrong, fix it, then deploy the image to this service again.'
            : 'Check again, or deploy the image to this service again from Deploy once it is set up.'}
        </InlineAlert>
      )}
      {run.error && run.step === 'stage' && (
        <InlineAlert title="The image was not deployed">
          The service {name} was created and set up, but the deploy request failed: {run.error} Try again, or deploy to
          this service again from Deploy.
        </InlineAlert>
      )}
      {run.error && run.step === 'rollout' && (
        <InlineAlert title="Could not check the deployment">
          {run.error} The deployment keeps running. Check again, or follow it in Deployments.
        </InlineAlert>
      )}

      <div className="flex flex-wrap gap-2">
        {run.error && run.step === 'provision' && !run.fatal && (
          <Button type="button" size="sm" onClick={onRetryProvision}>Check again</Button>
        )}
        {run.error && run.step === 'stage' && (
          <Button type="button" size="sm" onClick={onRetryStage}>Try again</Button>
        )}
        {run.error && run.step === 'rollout' && (
          <Button type="button" size="sm" onClick={onRetryFollow}>Check again</Button>
        )}
        {serviceHref && (run.error || run.step === 'done') && (
          <Link href={succeeded && !promoted && revisionsHref ? revisionsHref : serviceHref}
            className={buttonVariants({ size: 'sm', variant: run.step === 'done' ? 'default' : 'outline' })}>
            {succeeded && !promoted ? `Open ${name} revisions` : `Open ${name}`} <ArrowUpRight aria-hidden="true" />
          </Link>
        )}
        {(run.step === 'done' || run.fatal || run.step === 'rollout') && (
          <Link href={workspaceHref(cloudTargetId, environmentId, { tab: run.fatal && run.step === 'provision' ? 'activity' : 'deployments' })}
            className={buttonVariants({ size: 'sm', variant: 'outline' })}>
            {run.fatal && run.step === 'provision' ? 'Open Activity' : 'Track in Deployments'}
          </Link>
        )}
      </div>
    </Panel>
  );
}
