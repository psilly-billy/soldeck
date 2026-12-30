/**
 * The container-image path of the Deploy flow, without React.
 *
 * Soldeck has no single call that creates a Service with a given image: a new Managed Service
 * is provisioned with Google's placeholder container, and an image can only be staged on a
 * provisioned Service. For a new service the server carries the whole chain, so it never depends
 * on the browser staying open:
 *
 * 1. `POST /api/environments/{envId}/services` with `firstImage: { image, confirmationText, promote }`
 *    queues the infrastructure plan (Environment lock checked; a Protected Environment holds the
 *    plan for your approval) and keeps the image on it. `image` is what the user typed or picked: an
 *    Artifact Registry image or a public Docker Hub, ghcr.io or quay.io image by tag or digest; the server resolves a tag to its
 *    digest and deploys the digest. The server checks the image and the
 *    typed confirmation here, as "Deploy image" does. A Public service (`allowUnauthenticated:
 *    true`) also needs `confirmPublicAccess: true` (see `buildServiceRequest`). Google checks the
 *    signed-in account's permissions when the change runs.
 * 2. When the plan has been applied, the worker queues the image deployment in the same
 *    transaction (`queueProvisionedFirstDeployment`). With `promote: true` it sends 100% of traffic
 *    to the new revision through automatic promotion, the same path as Git deploys; without it the
 *    revision gets no traffic. A Protected Environment refuses `promote: true`: its image deploys
 *    always start without traffic, and traffic moves only through the confirmed traffic change on
 *    the service's Deployments tab.
 * 3. The page follows along: `GET /api/environments/{envId}/changes?changeId=` until the plan has
 *    been applied, then `GET /api/environments/{envId}/deployments?managedResourceId=` for the
 *    deployment, then `GET /api/deployments/{id}` until it finishes, to report what happened to traffic.
 *
 * Deploying to an existing service skips steps 1 and 2: the page sends `POST
 * /api/environments/{envId}/deployments` with `action: 'stage_image'` itself, the same call as
 * "Stage image" on the Service page (on a Protected Environment it may ask "Are you sure?" first).
 */
import type { FirstImageOutcome, RolloutReason, StructuralChangeFirstImage } from '@soldeck/core';
import { cpuMemoryProblem, cpuPresets, memoryPresets } from '@/components/workspace/model';
import { NEW_SERVICE_DEFAULTS } from '@/components/workspace/service-defaults';
import { imageBaseName, imageReferenceProblem, parseImageReference, upstreamImageOf } from '@/lib/image-reference';
import { exposureSpec, type ServiceExposure } from './service-exposure';

/**
 * An Artifact Registry image pinned by digest: the form every older deployment and stored source
 * uses, and still accepted unchanged. New input also accepts tags and Docker Hub images
 * (`imageReferenceProblem` in lib/image-reference.ts); the server is the authority for both.
 */
const IMAGE_DIGEST_PATTERN = /^[a-z0-9-]+-docker\.pkg\.dev\/[a-z0-9-]+\/[a-z0-9-]+\/[a-z0-9][a-z0-9._/-]*@sha256:[a-f0-9]{64}$/;

export function isApprovedImageDigest(value: string): boolean {
  return IMAGE_DIGEST_PATTERN.test(value) && !value.split('/').some(part => part === '.' || part === '..' || !part);
}

export const SERVICE_NAME_PATTERN = /^[a-z](?:[a-z0-9-]{0,46}[a-z0-9])?$/;

/**
 * A service name suggested from the image, for example `web` for `…/repo/web@sha256:…` or
 * `…/repo/web:v2`, and `n8n` for `n8nio/n8n:latest`.
 */
export function serviceNameFromImage(image: string): string {
  const last = imageBaseName(image);
  const name = last.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+/, '');
  if (!name) return '';
  return (/^[a-z]/.test(name) ? name : `service-${name}`).slice(0, 48).replace(/-+$/, '');
}

/** Sizing fields as typed. Empty concurrency and timeout are left out of the spec. */
export interface ServiceSizing {
  port: string;
  ingress: 'private' | 'public';
  cpuPreset: string;
  memoryPreset: string;
  maxConcurrency: string;
  requestTimeoutSeconds: string;
  minInstances: string;
  maxInstances: string;
}

/** Exactly the defaults of "New resource → Service". */
export const DEFAULT_SERVICE_SIZING: ServiceSizing = {
  port: String(NEW_SERVICE_DEFAULTS.port),
  ingress: NEW_SERVICE_DEFAULTS.ingress,
  cpuPreset: NEW_SERVICE_DEFAULTS.cpuPreset,
  memoryPreset: NEW_SERVICE_DEFAULTS.memoryPreset,
  maxConcurrency: '',
  requestTimeoutSeconds: '',
  minInstances: String(NEW_SERVICE_DEFAULTS.minInstances),
  maxInstances: String(NEW_SERVICE_DEFAULTS.maxInstances),
};

function whole(text: string): number {
  return /^\d+$/.test(text.trim()) ? Number(text.trim()) : Number.NaN;
}

/** Request body of `POST /api/environments/{id}/services`, the same shape the New Service sheet sends. */
export function buildServiceSpec(name: string, sizing: ServiceSizing): Record<string, unknown> {
  return {
    name,
    port: whole(sizing.port),
    cpuPreset: sizing.cpuPreset,
    memoryPreset: sizing.memoryPreset,
    ...(sizing.maxConcurrency.trim() !== '' ? { maxConcurrency: whole(sizing.maxConcurrency) } : {}),
    ...(sizing.requestTimeoutSeconds.trim() !== '' ? { requestTimeoutSeconds: whole(sizing.requestTimeoutSeconds) } : {}),
    minInstances: whole(sizing.minInstances),
    maxInstances: whole(sizing.maxInstances),
    ingress: sizing.ingress,
    computeDriver: 'cloud_run',
  };
}

/**
 * Request body that creates a new service with the chosen exposure. Public adds
 * `allowUnauthenticated: true`, and `confirmPublicAccess: true` once the user confirmed the
 * statement; the server refuses Public without both.
 */
export function buildServiceRequest(name: string, sizing: ServiceSizing, exposure: ServiceExposure,
  publicConfirmed: boolean): Record<string, unknown> {
  const { ingress, allowUnauthenticated } = exposureSpec(exposure);
  return {
    ...buildServiceSpec(name, { ...sizing, ingress }),
    ...(allowUnauthenticated ? { allowUnauthenticated: true, ...(publicConfirmed ? { confirmPublicAccess: true } : {}) } : {}),
  };
}

/**
 * First problem with the form, or null. The server checks everything again. `existingService`
 * skips the name and sizing checks: deploying to an existing service changes neither.
 */
export function validateImageDeploy(input: {
  name: string; image: string; sizing: ServiceSizing; confirmationText: string; confirmationName: string;
  existingService?: boolean;
}): string | null {
  const { name, image, sizing } = input;
  const imageProblem = imageReferenceProblem(image);
  if (imageProblem) return imageProblem;
  if (input.existingService) {
    return input.confirmationText !== input.confirmationName ? 'Type the confirmation exactly as shown.' : null;
  }
  if (!SERVICE_NAME_PATTERN.test(name)) {
    return 'Use 1 to 48 lowercase letters, numbers or hyphens for the Service name. Start with a letter and end with a letter or number.';
  }
  const port = whole(sizing.port);
  const min = whole(sizing.minInstances);
  const max = whole(sizing.maxInstances);
  if (!(port >= 1 && port <= 65535)) return 'Enter a port between 1 and 65535.';
  if (!(min >= 0 && min <= 1000)) return 'Set minimum instances between 0 and 1000.';
  if (!(max >= 1 && max <= 1000)) return 'Set maximum instances between 1 and 1000.';
  if (min > max) return 'Minimum instances cannot be higher than maximum instances.';
  const concurrency = whole(sizing.maxConcurrency);
  if (sizing.maxConcurrency.trim() !== '' && !(concurrency >= 1 && concurrency <= 1000)) return 'Enter a maximum concurrency between 1 and 1000.';
  const timeout = whole(sizing.requestTimeoutSeconds);
  if (sizing.requestTimeoutSeconds.trim() !== '' && !(timeout >= 1 && timeout <= 3600)) return 'Enter a request timeout between 1 and 3600 seconds.';
  const cpu = cpuPresets.find(value => value === sizing.cpuPreset);
  const memory = memoryPresets.find(value => value === sizing.memoryPreset);
  if (!cpu || !memory) return 'Choose a supported CPU and memory combination.';
  const sizingProblem = cpuMemoryProblem(cpu, memory);
  if (sizingProblem) return sizingProblem;
  if (input.confirmationText !== input.confirmationName) return 'Type the confirmation exactly as shown.';
  return null;
}

/**
 * Whether the image deploy sends traffic to the new revision. Always false in a Protected
 * Environment (the server refuses `promote: true` there); otherwise the user's choice.
 */
export function effectivePromote(protectedName: string | null | undefined, requested: boolean): boolean {
  return protectedName ? false : requested;
}

export const PROTECTED_NO_TRAFFIC_NOTE =
  "Protected environments deploy without traffic. After the deploy, move traffic to the new revision from the service's Deployments tab.";

/** The same rule for Git deploys, including deploys started by a push. The server enforces it. */
export const PROTECTED_GIT_NO_TRAFFIC_NOTE =
  "Protected environments deploy without traffic, including deploys started by a push. Move traffic to the new revision from the service's Deployments tab.";

/** What became of the image a set-up change carries: see `FirstImageOutcome` in packages/core. */
export type { FirstImageOutcome };

/** What `GET /api/environments/{envId}/changes?changeId=` returns that the flow needs. */
export interface SetupChange {
  status: string;
  errorMessage?: string | null;
  firstImage?: StructuralChangeFirstImage | null;
}

/**
 * Where the setup of the new service is. `failed`: nothing reached Google Cloud, and trying the
 * setup again still deploys the image. `incomplete`: Google Cloud created the service but the setup
 * did not finish, so the image is not deployed. `recovery`: Soldeck cannot tell yet whether Google
 * Cloud finished. `discarded`: someone discarded the change; nothing was created and the image is
 * not deployed. `replaced`: a later change of the service took over or replaced this one.
 */
export type ProvisionState = 'pending' | 'awaiting_approval' | 'applied' | 'failed' | 'incomplete' | 'recovery' | 'discarded' | 'replaced';

export function provisionState(change: SetupChange): ProvisionState {
  const outcome = change.firstImage?.outcome;
  if (change.status === 'succeeded') return 'applied';
  if (change.status === 'awaiting_confirmation') return 'awaiting_approval';
  if (change.status === 'discarded' || outcome === 'discarded') return 'discarded';
  if (change.status === 'recovery_required') return 'recovery';
  if (change.status === 'failed') {
    if (outcome === 'handed_on' || outcome === 'replaced') return 'replaced';
    if (outcome === 'incomplete') return 'incomplete';
    return 'failed';
  }
  return 'pending';
}

/** The setup ended without deploying the image from this page's change. */
export function provisionEnded(state: ProvisionState): boolean {
  return state === 'failed' || state === 'incomplete' || state === 'recovery' || state === 'discarded' || state === 'replaced';
}

export const imageDeployUrls = {
  createService: (environmentId: string) => `/api/environments/${encodeURIComponent(environmentId)}/services`,
  change: (environmentId: string, changeId: string) =>
    `/api/environments/${encodeURIComponent(environmentId)}/changes?changeId=${encodeURIComponent(changeId)}`,
  deployments: (environmentId: string) => `/api/environments/${encodeURIComponent(environmentId)}/deployments`,
  serviceDeployments: (environmentId: string, resourceId: string) =>
    `/api/environments/${encodeURIComponent(environmentId)}/deployments?managedResourceId=${encodeURIComponent(resourceId)}`,
  deployment: (deploymentId: string) => `/api/deployments/${encodeURIComponent(deploymentId)}`,
};

/** What `GET /api/deployments/{id}` returns that the flow needs. */
export interface DeploymentProgress {
  id: string;
  status: 'queued' | 'building' | 'migrating' | 'rolling_out' | 'succeeded' | 'failed' | (string & {});
  revisionName?: string | null;
  rolloutOutcome?: 'promoted' | 'staged' | null;
  rolloutReason?: RolloutReason | null;
  errorMessage?: string | null;
}

export function deploymentFinished(deployment: Pick<DeploymentProgress, 'status'>): boolean {
  return deployment.status === 'succeeded' || deployment.status === 'failed';
}

/**
 * Whether a deployment of the new service is the one this page asked for. The server records the
 * pinned digest in `image` and, for a tag, the canonical tag reference in `imageReference`
 * (`docker.io/library/nginx:1.27` for `nginx:1.27`); a digest the user typed is the image itself.
 * `resolvedImage` is the digest the page saw the tag resolve to, as a fallback. A ghcr.io or quay.io
 * image is recorded as its path in the project's remote repository and matched as the image it came
 * from (`upstreamImageOf`).
 */
export function isRequestedDeployment(item: { image?: string | null; imageReference?: string | null },
  submittedImage: string, resolvedImage?: string | null): boolean {
  const parsed = parseImageReference(submittedImage);
  const canonical = parsed.ok ? parsed.reference.canonical : null;
  // A ghcr.io or quay.io image runs from the project's remote repository: read it as the image it came from.
  const shown = item.image ? upstreamImageOf(item.image) : null;
  return item.image === submittedImage || (canonical !== null && (item.image === canonical || item.imageReference === canonical || shown === canonical))
    || Boolean(resolvedImage && (item.image === resolvedImage || shown === resolvedImage));
}
