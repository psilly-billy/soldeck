'use client';

/**
 * Deploy flow, "Container image" source: deploys an existing image (Artifact Registry or a public
 * Docker Hub, ghcr.io or quay.io image, by tag or digest; see `image-picker.tsx`) either to a new Cloud Run Service (created first) or to a Soldeck-managed Service of this environment. The
 * steps and the endpoints behind them are described in `container-image-deploy-model.ts`. Each
 * step keeps its own server-side checks; this form only collects what those calls require.
 *
 * For a new service the image is sent with the create request, and Soldeck deploys it as soon as
 * the service is set up. This page only follows along: leaving it or reloading never leaves the
 * service on Google's placeholder.
 *
 * The new revision gets 100% of traffic by default. "Deploy without traffic" keeps it at 0% so it
 * can be promoted later from the service page.
 */
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import Link from 'next/link';
import { ArrowUpRight, Check, LoaderCircle, Rocket, X } from 'lucide-react';
import { cn } from 'cn';
import { useProjectAccess } from '@/components/project-access';
import { RUNTIME_ACCOUNT_PERMISSION } from '../../../../../packages/core/src/engine-permissions';
import { Button, buttonVariants } from '@/components/ui/button';
import { GatedButton } from '@/components/ui/gated-button';
import { Input } from '@/components/ui/input';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select';
import { cpuPresets, memoryPresets, memoryPresetsFor } from '@/components/workspace/model';
import { memoryHintForCpu, nearestMemoryPreset, pick } from '@/components/workspace/resource-form-model';
import { CostEstimatePanel } from '@/components/workspace/cost-estimate-panel';
import { Field, InlineAlert, Panel } from '@/components/workspace/primitives';
import { ApiError, errorMessage, fetchJson, isOverrideCancelled, sendWithOverrides } from '@/lib/api';
import { plainMessage } from '@/lib/plain-messages';
import { resourceDetailHref, workspaceHref } from '@/lib/workspace-urls';
import {
  DEFAULT_SERVICE_SIZING, PROTECTED_NO_TRAFFIC_NOTE, buildServiceRequest, deploymentFinished, effectivePromote, imageDeployUrls,
  isRequestedDeployment, provisionEnded, provisionState, serviceNameFromImage,
  validateImageDeploy, type DeploymentProgress, type ProvisionState, type ServiceSizing, type SetupChange,
} from './container-image-deploy-model';
import { DeployStep } from './deploy-step';
import { ImagePicker } from './image-picker';
import { expectedDigestFor, isTagMovedRefusal, type ResolvedImage } from '@/lib/image-api';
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
  /** How the setup ended without deploying the image, when it did (`provision` step). */
  ended?: ProvisionState | 'removed';
}

const MONO = 'font-mono text-[13px]';

function wait(ms: number) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export function ContainerImageDeploy({
  environmentId, cloudTargetId, region, protectedName, reviewChanges = false, pollIntervalMs = 3000, target = null, promote: controlledPromote,
  onPromoteChange, servicePicker, imageDebounceMs,
  initialImage, initialName, initialSizing, initialExposure, initialEnv, proposedByAgent, onServiceCreated, onDeploymentRequested, firstStep = 2,
}: {
  environmentId: string;
  cloudTargetId: string;
  /**
   * The project's region, for the cost estimate of a new service and for where a ghcr.io or quay.io
   * image is pulled through. Without it no estimate is shown.
   */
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
  /** How long the image field waits after typing before it looks up tags (tests use 0). */
  imageDebounceMs?: number;
  /** Pre-filled image address for a new service (for example from an AI agent proposal). */
  initialImage?: string;
  /** Pre-filled service name for a new service. */
  initialName?: string;
  /** Pre-filled sizing fields for a new service. */
  initialSizing?: Partial<ServiceSizing>;
  /** Pre-filled exposure for a new service. Public still requires explicit confirmation. */
  initialExposure?: ServiceExposure;
  /** Pre-filled plain environment variables for a new service. */
  initialEnv?: KeyValueRow[];
  /** Name of the AI agent that proposed these settings: marks the image field clearly as coming from the agent. */
  proposedByAgent?: string;
  /** Called right after creating the new service succeeds and returns its resource and change ids. */
  onServiceCreated?: (created: { resourceId: string; changeId: string }) => void | Promise<void>;
  /** Called right after the deploy to an existing service (`target`) was accepted, with the deployment's id. */
  onDeploymentRequested?: (requested: { resourceId: string; deploymentId: string }) => void | Promise<void>;
  /** Number of the Image step. The Deploy flow's own step 1 is Source; a form shown on its own starts at 1. */
  firstStep?: number;
}) {
  const { gate } = useProjectAccess({ cloudTargetId });
  const [image, setImage] = useState(initialImage ?? '');
  const [customName, setCustomName] = useState<string | undefined>(initialName);
  const [sizing, setSizing] = useState<ServiceSizing>(() => ({
    ...DEFAULT_SERVICE_SIZING,
    ...initialSizing,
    ...(initialExposure ? { ingress: exposureSpec(initialExposure).ingress } : {}),
  }));
  const [exposure, setExposure] = useState<ServiceExposure>(initialExposure ?? DEFAULT_EXPOSURE);
  const [envRows, setEnvRows] = useState<KeyValueRow[]>(() => initialEnv ?? []);
  const [advancedOpen, setAdvancedOpen] = useState(() => Boolean(initialSizing && (
    (initialSizing.cpuPreset !== undefined && initialSizing.cpuPreset !== DEFAULT_SERVICE_SIZING.cpuPreset)
    || (initialSizing.memoryPreset !== undefined && initialSizing.memoryPreset !== DEFAULT_SERVICE_SIZING.memoryPreset)
    || (initialSizing.minInstances !== undefined && initialSizing.minInstances !== DEFAULT_SERVICE_SIZING.minInstances)
    || (initialSizing.maxInstances !== undefined && initialSizing.maxInstances !== DEFAULT_SERVICE_SIZING.maxInstances)
    || (initialSizing.maxConcurrency !== undefined && initialSizing.maxConcurrency !== DEFAULT_SERVICE_SIZING.maxConcurrency)
    || (initialSizing.requestTimeoutSeconds !== undefined && initialSizing.requestTimeoutSeconds !== DEFAULT_SERVICE_SIZING.requestTimeoutSeconds)
  )));
  const [publicConfirmed, setPublicConfirmed] = useState(false);
  const [confirmationText, setConfirmationText] = useState('');
  const [localPromote, setLocalPromote] = useState(true);
  const [formError, setFormError] = useState('');
  const [run, setRun] = useState<RunState | null>(null);
  /** What the typed tag resolves to now, as the image field last read it. */
  const [resolved, setResolved] = useState<ResolvedImage | null>(null);
  const alive = useRef(true);
  const pending = useRef(false);
  // The values the run was started with, so a retry deploys exactly what was confirmed.
  const submitted = useRef({ image: '', name: '', confirmationText: '', promote: true, existing: false, resolved: '',
    expectedDigest: undefined as string | undefined });
  /** Raised when the server says the tag moved since the field showed it: the field looks it up again. */
  const [recheck, setRecheck] = useState(0);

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
  // Deploying to an existing service updates it; a new service is created with its runtime service account first.
  const permissionReason = gate(target ? 'run.services.update' : ['run.services.create', 'run.services.update', RUNTIME_ACCOUNT_PERMISSION]);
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

  /** An existing service: this page asks for the deploy. */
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
        ...(submitted.current.expectedDigest ? { expectedDigest: submitted.current.expectedDigest } : {}),
      });
    } catch (error) {
      if (!alive.current) return;
      // Nothing was created: back to the form, with the server's reason unless the user cancelled.
      pending.current = false;
      setRun(null);
      if (isTagMovedRefusal(error)) setRecheck(value => value + 1);
      if (!isOverrideCancelled(error)) setFormError(errorMessage(error, 'Could not deploy the image. Try again.'));
      return;
    }
    // Before following the rollout: whoever opened this form (an AI agent's proposal, for one) learns which deployment it became.
    await onDeploymentRequested?.({ resourceId, deploymentId: deployment.id });
    if (alive.current) await follow(resourceId, deployment.id);
  }

  /** A new service: Soldeck queued the deploy when the set-up finished; find it and follow it. */
  async function findFirstDeployment(resourceId: string) {
    setRun({ step: 'stage', resourceId });
    let found: DeploymentProgress | undefined;
    try {
      const { deployments } = await fetchJson<{ deployments: (DeploymentProgress & { image?: string | null; imageReference?: string | null })[] }>(
        imageDeployUrls.serviceDeployments(environmentId, resourceId));
      found = deployments.find(item => isRequestedDeployment(item, submitted.current.image, submitted.current.resolved));
    } catch (error) {
      if (alive.current) setRun({ step: 'stage', resourceId, error: errorMessage(error, 'Could not check the deployment.') });
      return;
    }
    if (!alive.current) return;
    if (!found) {
      setRun({ step: 'stage', resourceId, error: 'Soldeck has not started the deploy yet.' });
      return;
    }
    await follow(resourceId, found.id);
  }

  async function provision(resourceId: string, changeId: string, initial?: SetupChange) {
    let change = initial;
    setRun({ step: 'provision', resourceId, changeId });
    while (alive.current) {
      if (change) {
        const state = provisionState(change);
        if (state === 'applied') break;
        if (provisionEnded(state)) {
          setRun({
            step: 'provision', resourceId, changeId, fatal: true, ended: state,
            error: plainMessage(change.errorMessage) ?? '',
          });
          return;
        }
        setRun({ step: 'provision', resourceId, changeId, awaitingApproval: state === 'awaiting_approval' });
      }
      await wait(pollIntervalMs);
      if (!alive.current) return;
      try {
        change = await fetchJson<SetupChange>(imageDeployUrls.change(environmentId, changeId));
      } catch (error) {
        if (!alive.current) return;
        if (error instanceof ApiError && error.status === 404) {
          // Discarding the first change of a new service also removes the service from Soldeck.
          setRun({ step: 'provision', resourceId, changeId, fatal: true, ended: 'removed', error: '' });
          return;
        }
        setRun({ step: 'provision', resourceId, changeId, error: errorMessage(error, 'Could not check the setup status.') });
        return;
      }
    }
    if (alive.current) await findFirstDeployment(resourceId);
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
    submitted.current = {
      image: trimmedImage, name, confirmationText: typedConfirmation, promote, existing: Boolean(target), resolved: resolved?.canonical ?? '',
      expectedDigest: expectedDigestFor(trimmedImage, resolved),
    };
    if (target) {
      await stage(target.id);
      return;
    }
    setRun({ step: 'create' });
    let created: { resource: { id: string }; change: { id: string; status?: string } };
    try {
      created = await sendWithOverrides(imageDeployUrls.createService(environmentId), {
        ...buildServiceRequest(name, sizing, exposure, publicConfirmed), ...(env.length ? { env } : {}),
        // Soldeck deploys it once the service is set up, whether or not this page is still open.
        firstImage: { image: trimmedImage, confirmationText: typedConfirmation, promote,
          ...(submitted.current.expectedDigest ? { expectedDigest: submitted.current.expectedDigest } : {}) },
      });
    } catch (error) {
      // Nothing was created: back to the form.
      pending.current = false;
      if (!alive.current) return;
      setRun(null);
      if (isTagMovedRefusal(error)) setRecheck(value => value + 1);
      if (isOverrideCancelled(error)) return;
      setFormError(errorMessage(error, 'Could not create the service. Try again.'));
      return;
    }
    await onServiceCreated?.({ resourceId: created.resource.id, changeId: created.change.id });
    await provision(created.resource.id, created.change.id, created.change.status ? { status: created.change.status } : undefined);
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
        onRetryStage={() => run.resourceId && void findFirstDeployment(run.resourceId)}
        onRetryFollow={() => run.resourceId && run.deploymentId && void follow(run.resourceId, run.deploymentId)}
      />
    );
  }

  const summary = target
    ? existingServiceSummary(target.name, promote)
    : newServiceSummary({ name, exposure, minInstances: sizing.minInstances, maxInstances: sizing.maxInstances, promote });

  const selectedCpu = pick(sizing.cpuPreset, cpuPresets, '1');
  const allowedMemory = memoryPresetsFor(selectedCpu);

  return (
    <form onSubmit={event => void start(event)} className="grid gap-6 text-sm" noValidate>
      <DeployStep number={firstStep} title="Image">
        <Panel className="grid gap-4 p-5">
          {proposedByAgent && (
            <div data-testid="agent-proposed-image">
              <InlineAlert tone="warning" title={`Proposed by AI agent ${proposedByAgent}`}>
                <p>Check this full image address before deploying. Approving runs this image with this service&apos;s access.</p>
                {initialImage && (
                  <code className="mt-1 block break-all font-mono text-xs text-foreground">{initialImage}</code>
                )}
              </InlineAlert>
            </div>
          )}
          <ImagePicker value={image} onChange={setImage} projectId={cloudTargetId} region={region} onResolved={setResolved}
            debounceMs={imageDebounceMs} recheck={recheck} />
          {!target && (
            <Field label="Port" hint="The port your container listens on (default 8080). Cloud Run sends requests there, and a container that listens on another port fails to start.">
              <Input type="number" inputMode="numeric" min={1} max={65535} value={sizing.port}
                onChange={event => setField('port', event.target.value)} className={cn(MONO, 'sm:max-w-[10rem]')} />
            </Field>
          )}
        </Panel>
      </DeployStep>

      <DeployStep number={firstStep + 1} title="Service">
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

              <details
                className="rounded-xl border border-border p-3"
                data-testid="advanced-sizing"
                open={advancedOpen}
                onToggle={event => setAdvancedOpen(event.currentTarget.open)}
              >
                <summary className="cursor-pointer font-medium">Advanced</summary>
                <p className="mt-1 text-xs text-muted-foreground">Sizing. The defaults match a new service.</p>
                <div className="mt-3 grid items-start gap-4 sm:grid-cols-2">
                  <Field label="CPU">
                    <NativeSelect value={sizing.cpuPreset} onChange={event => {
                      const cpuPreset = pick(event.target.value, cpuPresets, '1');
                      setSizing(current => ({
                        ...current, cpuPreset,
                        memoryPreset: nearestMemoryPreset(cpuPreset, pick(current.memoryPreset, memoryPresets, '512Mi')),
                      }));
                    }}>
                      {cpuPresets.map(cpu => <NativeSelectOption key={cpu} value={cpu}>{cpu} vCPU</NativeSelectOption>)}
                    </NativeSelect>
                  </Field>
                  <Field label="Memory" hint={memoryHintForCpu(selectedCpu)}>
                    <NativeSelect value={sizing.memoryPreset} onChange={event => setField('memoryPreset', event.target.value)}>
                      {memoryPresets.map(memory => (
                        <NativeSelectOption key={memory} value={memory} disabled={!allowedMemory.includes(memory)}>{memory}</NativeSelectOption>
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

      <DeployStep number={firstStep + 2} title="Review">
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

/** What the page says when the setup of the new service ended without deploying the image. */
function SetupEnded({ ended, name, detail }: { ended: ProvisionState | 'removed'; name: string; detail?: string }) {
  const reason = detail ? `${detail} ` : '';
  if (ended === 'removed' || ended === 'discarded') {
    return (
      <InlineAlert tone="warning" title="Change discarded">
        The change that sets up {name} was discarded, so nothing was created in Google Cloud and the image will not be deployed.
        {ended === 'removed' ? ` ${name} was removed from Soldeck with it.` : ''} To deploy the image, start again from Deploy.
      </InlineAlert>
    );
  }
  if (ended === 'replaced') {
    return (
      <InlineAlert tone="warning" title="A newer change took over">
        This setup of {name} failed, and a newer change of {name} took its place. {reason}Open {name} to see where it is now.
      </InlineAlert>
    );
  }
  if (ended === 'incomplete') {
    return (
      <InlineAlert title="Setup did not finish">
        Google Cloud created the service {name}, but a later step of its setup failed, so Soldeck did not deploy the image. {reason}
        Open the workspace Activity to see what went wrong. Then deploy the image to {name} from Deploy.
      </InlineAlert>
    );
  }
  if (ended === 'recovery') {
    return (
      <InlineAlert title="Setup needs your attention">
        Soldeck cannot tell whether Google Cloud finished setting up {name}. {reason}
        Open the workspace to check the change and recover it. If the setup turns out to be finished, Soldeck then deploys this image.
      </InlineAlert>
    );
  }
  return (
    <InlineAlert title="Setup failed">
      Setting up {name} in Google Cloud failed. {reason}Open the workspace Activity to see what went wrong and fix it. When you try
      the setup again, Soldeck still deploys this image once it succeeds.
    </InlineAlert>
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
  run, name, image, existing, promote, cloudTargetId, environmentId, onRetryProvision, onRetryStage, onRetryFollow,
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
  const failed = run.step === 'done' ? run.deployment?.status === 'failed' : Boolean(run.error) || Boolean(run.fatal);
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
        {!existing && run.step !== 'done' && !run.fatal && (
          <p className="mt-2 text-xs text-muted-foreground" data-testid="leave-page-note">
            You can leave this page. Soldeck deploys the image as soon as the service is set up, and the service page shows how it went.
          </p>
        )}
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
        <StepRow state={stateOf('stage')} title={existing ? 'Request the new revision' : 'Start the deploy of the image'} />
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
      {run.step === 'provision' && run.fatal && run.ended && <SetupEnded ended={run.ended} name={name} detail={run.error} />}
      {run.error && run.step === 'provision' && !run.fatal && (
        <InlineAlert title="Could not check the setup">
          {run.error} Check again. Soldeck deploys the image once the setup finishes, even if you leave this page.
        </InlineAlert>
      )}
      {run.error && run.step === 'stage' && (
        <InlineAlert title="Could not find the deploy">
          The service {name} is set up. {run.error} Check again, or open {name} to see its deployments.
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
          <Button type="button" size="sm" onClick={onRetryStage}>Check again</Button>
        )}
        {run.error && run.step === 'rollout' && (
          <Button type="button" size="sm" onClick={onRetryFollow}>Check again</Button>
        )}
        {serviceHref && (run.error || run.step === 'done' || (run.fatal && run.ended !== 'removed' && run.ended !== 'discarded')) && (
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
