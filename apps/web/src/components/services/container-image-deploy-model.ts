/**
 * The container-image path of the Deploy flow, without React.
 *
 * Soldeck has no single call that creates a Service with a given image: a new Managed Service
 * is provisioned with Google's placeholder container, and an image can only be staged on a
 * provisioned Service. So the flow chains the existing calls, each with its own checks:
 *
 * 1. `POST /api/environments/{envId}/services` queues the infrastructure plan (Environment lock
 *    checked; a Protected Environment holds the plan for your approval). A Public service
 *    (`allowUnauthenticated: true`) also needs `confirmPublicAccess: true` (see `buildServiceRequest`).
 *    Google checks the signed-in account's permissions when the change runs.
 * 2. `GET /api/environments/{envId}/changes?changeId=` until the plan has been applied.
 * 3. `POST /api/environments/{envId}/deployments` with `action: 'stage_image'`, the same call as
 *    "Stage image digest" on the Service page. The server validates the digest format and checks
 *    the typed confirmation (on a Protected Environment it may ask "Are you sure?" first). With
 *    `promote: true` the worker then sends 100% of traffic to the new revision through automatic
 *    promotion, the same path as Git deploys; without it the revision gets no traffic.
 *    A Protected Environment refuses `promote: true`: its image deploys always start without traffic,
 *    and traffic moves only through the confirmed traffic change on the service's Deployments tab.
 * 4. `GET /api/deployments/{id}` until the deployment finishes, to report what happened to traffic.
 *
 * Deploying to an existing service skips steps 1 and 2.
 */
import type { RolloutReason } from '@soldeck/core';
import { NEW_SERVICE_DEFAULTS } from '@/components/workspace/service-defaults';
import { exposureSpec, type ServiceExposure } from './service-exposure';

/**
 * Mirrors `parseApprovedImageDigest` in packages/core/src/deployments.ts (the server is the
 * authority; this only stops an obviously wrong value before anything is created).
 */
const IMAGE_DIGEST_PATTERN = /^[a-z0-9-]+-docker\.pkg\.dev\/[a-z0-9-]+\/[a-z0-9-]+\/[a-z0-9][a-z0-9._/-]*@sha256:[a-f0-9]{64}$/;

export function isApprovedImageDigest(value: string): boolean {
  return IMAGE_DIGEST_PATTERN.test(value) && !value.split('/').some(part => part === '.' || part === '..' || !part);
}

export const SERVICE_NAME_PATTERN = /^[a-z](?:[a-z0-9-]{0,46}[a-z0-9])?$/;

/** A service name suggested from the image path, for example `web` for `…/repo/web@sha256:…`. */
export function serviceNameFromImage(image: string): string {
  const last = image.split('@')[0]?.split('/').at(-1) ?? '';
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
  if (!isApprovedImageDigest(image)) {
    return 'Enter an Artifact Registry image digest, for example us-docker.pkg.dev/project/repo/app@sha256:… (64 hex characters).';
  }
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
  if (sizing.cpuPreset === '1' && sizing.memoryPreset === '4Gi') return '4Gi of memory needs 2 vCPU. Choose 2 vCPU or less memory.';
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

/** Status of the structural change that provisions the Service. */
export type ProvisionState = 'pending' | 'awaiting_approval' | 'applied' | 'failed';

export function provisionState(status: string): ProvisionState {
  if (status === 'succeeded') return 'applied';
  if (status === 'awaiting_confirmation') return 'awaiting_approval';
  if (status === 'failed' || status === 'recovery_required' || status === 'discarded') return 'failed';
  return 'pending';
}

export const imageDeployUrls = {
  createService: (environmentId: string) => `/api/environments/${encodeURIComponent(environmentId)}/services`,
  change: (environmentId: string, changeId: string) =>
    `/api/environments/${encodeURIComponent(environmentId)}/changes?changeId=${encodeURIComponent(changeId)}`,
  deployments: (environmentId: string) => `/api/environments/${encodeURIComponent(environmentId)}/deployments`,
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
