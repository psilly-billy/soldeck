import { createHash } from 'node:crypto';
import { cpuMemoryProblem, cpuPresets, memoryPresets, parseServiceSpec } from '../../../packages/core/src/managed-resources';
import type { AdoptionDependency, AdoptionLimitation, ServiceNativeIdentity } from '../../../packages/core/src/resource-adoption';
import { adoptedServiceProviderId } from './adoption-plan';
import { FOREIGN_INSTALL_REFUSAL, hasSoldeckOwnershipLabels } from '../../../packages/core/src/external-resources';
import { CLAIM_LABELS_CHANGED_REFUSAL, type ResourceClaimRecord } from '../../../packages/core/src/resource-claim';
import { GoogleCallError, googleRefusalMessage } from '@soldeck/gcp/gcp-denied';
import { getUserAccessToken } from '@soldeck/gcp/gcp-user-credentials';
import { googleFetch, isTransientAnswer, transientReadReason } from '@soldeck/gcp/transient-read';
import { readGoogleError, readGoogleJson } from '@soldeck/gcp/google-json';

interface LiveService {
  name?: string;
  uid?: string;
  etag?: string;
  labels?: Record<string, string>;
  ingress?: string;
  scaling?: { scalingMode?: string; minInstanceCount?: number; maxInstanceCount?: number };
  template?: {
    timeout?: string;
    maxInstanceRequestConcurrency?: number;
    scaling?: { minInstanceCount?: number; maxInstanceCount?: number };
    containers?: {
      image?: string;
      /**
       * `cpuIdle`: true while CPU is allocated only during requests. Cloud Run answers it as true for
       * such a service; with `resources` set, a missing value is false: CPU always allocated.
       */
      resources?: { limits?: { cpu?: string; memory?: string }; cpuIdle?: boolean };
      ports?: { containerPort?: number }[];
      env?: { valueSource?: { secretKeyRef?: { secret?: string } } }[];
    }[];
    volumes?: {
      cloudSqlInstance?: { instances?: string[] };
      secret?: { secret?: string };
    }[];
  };
}

const preservationBoundaries = [
  ['template.containers[].image', 'Container image'],
  ['template.serviceAccount', 'Runtime service account'],
  ['template.containers[].env[].value', 'Plain environment variables'],
  ['template.containers[].env[].valueSource', 'Secret environment bindings'],
  ['template.volumes[].secret', 'Volume-mounted secrets'],
  ['template.volumes[].cloudSqlInstance', 'Cloud SQL volumes'],
  ['template.vpcAccess', 'Networking settings'],
  ['template.containers[].startupProbe', 'Startup probes'],
  ['template.containers[].livenessProbe', 'Liveness probes'],
  ['template.containers[].readinessProbe', 'Readiness probes'],
  ['labels', 'Service labels'],
  ['annotations', 'Service annotations'],
  ['template.labels', 'Revision labels'],
  ['template.annotations', 'Revision annotations'],
  ['traffic', 'Traffic allocation'],
  ['iam', 'Cloud Run IAM policy'],
] as const;

/** A recorded claim ("This is mine") lets adoption accept these exact Soldeck labels, and only these. */
type ClaimLabels = Pick<ResourceClaimRecord, 'labelEnvironmentId' | 'labelInstallId'>;

/**
 * The one way this reader calls Google, as the signed-in account: the token goes to the address
 * asked for and nowhere else (a redirect is an error), and no quota project is sent. Every call
 * here reads, so a 429 or 5xx answer is tried again after a short wait (transient-read.ts).
 */
function readGoogle(url: string, token: string, timeoutMs: number): Promise<Response> {
  return googleFetch(fetch, url, { headers: { Authorization: `Bearer ${token}` } }, { timeoutMs });
}

export async function readCloudRunService(identity: ServiceNativeIdentity, readDependencies = false, claim?: ClaimLabels | null) {
  const token = await getUserAccessToken();
  const what = `Soldeck could not read the Cloud Run service ${identity.nativeName} in ${identity.region}.`;
  const response = await readGoogle(`https://run.googleapis.com/v2/${adoptedServiceProviderId(identity)}`, token, 15_000).catch(error => {
    throw new GoogleCallError(`${what} Cloud Run did not answer. Check the internet connection and try again.`, 503, { cause: error });
  });
  if (!response.ok) {
    // What Google said: the missing permission, the API that is off, the service that does not exist.
    const payload = await readGoogleError(response);
    // Still 429 or 5xx after its retries: why, and what to do.
    if (isTransientAnswer(response.status, payload)) throw new GoogleCallError(`${what} ${transientReadReason(response.status)}`, response.status);
    throw new GoogleCallError(`${what} ${googleRefusalMessage(response.status, payload)}`, response.status);
  }
  const body = await readGoogleJson<LiveService>(response).catch((error: unknown) => {
    throw new GoogleCallError(`${what} ${error instanceof Error ? error.message : 'Cloud Run did not answer with the service.'}`, 502, { cause: error });
  });
  const live = describeLiveService(identity, body, claim);
  if (!readDependencies) return live;
  await Promise.all(live.dependencies.map(async dependency => {
    const isSecret = dependency.resourceType === 'secret';
    const [project, , instance] = dependency.nativeName.split(':');
    const url = isSecret
      ? 'https://secretmanager.googleapis.com/v1/' + dependency.nativeName.split('/').map(encodeURIComponent).join('/')
      : `https://sqladmin.googleapis.com/sql/v1beta4/projects/${encodeURIComponent(project)}/instances/${encodeURIComponent(instance)}`;
    try {
      const metadata = await readGoogle(url, token, 8_000);
      if (metadata.ok) dependency.resolution = 'resolved';
      else if (metadata.status === 404) dependency.resolution = 'missing';
      await metadata.body?.cancel();
    } catch {
      // Dependency metadata is best effort. Preserve the reference for later review.
    }
  }));
  return live;
}

export function describeLiveService(identity: ServiceNativeIdentity, service: LiveService, claim?: ClaimLabels | null) {
  const limitations: AdoptionLimitation[] = preservationBoundaries.map(([field, label]) => ({
    field, severity: 'preserved', explanation: `${label} will stay in Cloud Run.`,
  }));
  function block(field: string, explanation: string) {
    limitations.push({ field, explanation, severity: 'blocking' });
  }
  const containers = service.template?.containers ?? [];
  const [container] = containers;
  const identityVerified = service.name === adoptedServiceProviderId(identity) && Boolean(service.uid && service.etag);
  if (!identityVerified) {
    block('name', 'Cloud Run did not return the exact service identity and configuration version.');
  }
  // Worker-side guard: a service carrying Soldeck's ownership labels belongs to a Soldeck install
  // (another one, if it reached adoption). Two OpenTofu states must never own one service.
  // A claim overrides this only for the exact labels it was recorded with.
  const label = (key: string) => {
    const value = service.labels?.[key];
    return typeof value === 'string' && value.trim() ? value.trim().toLowerCase() : null;
  };
  if (hasSoldeckOwnershipLabels(service.labels) || label('soldeck-install') !== null) {
    if (!claim) block('labels', FOREIGN_INSTALL_REFUSAL);
    else if (label('soldeck-env') !== claim.labelEnvironmentId || label('soldeck-install') !== claim.labelInstallId) {
      block('labels', CLAIM_LABELS_CHANGED_REFUSAL);
    }
  }
  if (containers.length !== 1) block('template.containers', 'Adoption requires exactly one container.');
  if (!container?.image) block('template.containers[].image', 'Cloud Run did not report the container image.');
  const cpu = container?.resources?.limits?.cpu;
  const memory = container?.resources?.limits?.memory;
  if (!cpuPresets.some(preset => preset === cpu)) block('template.containers[].resources.limits.cpu', 'The CPU limit is outside the supported presets.');
  if (!memoryPresets.some(preset => preset === memory)) block('template.containers[].resources.limits.memory', 'The memory limit is outside the supported presets.');
  const cpuPreset = cpuPresets.find(preset => preset === cpu);
  const memoryPreset = memoryPresets.find(preset => preset === memory);
  // Named on its own, so the refusal says which size to choose rather than that the settings are unsupported.
  const sizeProblem = cpuPreset && memoryPreset ? cpuMemoryProblem(cpuPreset, memoryPreset) : null;
  if (sizeProblem) block('template.containers[].resources.limits', sizeProblem);
  const ingress = {
    INGRESS_TRAFFIC_ALL: 'public',
    INGRESS_TRAFFIC_INTERNAL_ONLY: 'private',
  }[service.ingress ?? ''];
  if (!ingress) block('ingress', 'The Cloud Run ingress mode is outside the supported presets.');
  // Cloud Run gives every new service a service-level maximum by default (20 at the time of writing).
  // That cap is harmless when the revision's own maximum is not above it: the revision setting, which
  // Soldeck manages, is the effective limit, and the service-level value stays in Cloud Run. Anything
  // else at service level (manual scaling, a minimum, or a cap below the revision maximum) changes how
  // the service scales in a way the supported settings cannot represent.
  const serviceMax = service.scaling?.maxInstanceCount;
  const revisionMax = service.template?.scaling?.maxInstanceCount;
  const serviceMaxIsHarmless = serviceMax === undefined ||
    (typeof serviceMax === 'number' && typeof revisionMax === 'number' && revisionMax <= serviceMax);
  if (service.scaling?.scalingMode === 'MANUAL' || (service.scaling?.minInstanceCount ?? 0) !== 0 || !serviceMaxIsHarmless) {
    block('scaling', 'Service-level scaling cannot be represented by the supported revision scaling settings.');
  } else if (serviceMax !== undefined) {
    limitations.push({ field: 'scaling.maxInstanceCount', severity: 'preserved',
      explanation: `The service-level maximum of ${serviceMax} instances will stay in Cloud Run.` });
  }
  const timeout = /^([0-9]+)s$/.exec(service.template?.timeout ?? '');
  let spec;
  if (!limitations.some(limitation => limitation.severity === 'blocking')) {
    try {
      spec = parseServiceSpec({
        name: identity.nativeName,
        port: container?.ports?.length === 1 ? container.ports[0]?.containerPort : undefined,
        cpuPreset: cpu,
        memoryPreset: memory,
        maxConcurrency: service.template?.maxInstanceRequestConcurrency ?? null,
        requestTimeoutSeconds: timeout ? Number(timeout[1]) : null,
        // The API leaves out a minimum of 0 (the default), so a missing value means 0.
        minInstances: service.template?.scaling?.minInstanceCount ?? 0,
        maxInstances: service.template?.scaling?.maxInstanceCount,
        ingress,
        computeDriver: 'cloud_run',
        // Read as it is, so an adopted service with CPU always allocated plans no change to it.
        cpuAlwaysAllocated: container?.resources?.cpuIdle !== true,
      });
    } catch {
      block('template', 'Cloud Run did not provide supported port, concurrency, timeout and scaling settings.');
    }
  }

  const dependencies = new Map<string, AdoptionDependency>();
  function secret(reference?: string) {
    if (!reference) return;
    const nativeName = reference.includes('/') ? reference : `projects/${identity.projectId}/secrets/${reference}`;
    const match = /^projects\/([^/]+)\/secrets\/([^/]+)$/.exec(nativeName);
    if (!match) return;
    const [, project, name] = match;
    dependencies.set(nativeName, {
      resourceType: 'secret', nativeName, resolution: 'unread',
      consoleUrl: `https://console.cloud.google.com/security/secret-manager/secret/${encodeURIComponent(name)}/versions?project=${encodeURIComponent(project)}`,
    });
  }
  for (const { env } of containers) {
    for (const variable of env ?? []) secret(variable.valueSource?.secretKeyRef?.secret);
  }
  for (const volume of service.template?.volumes ?? []) {
    secret(volume.secret?.secret);
    for (const nativeName of volume.cloudSqlInstance?.instances ?? []) {
      const match = /^([^:]+):([^:]+):([^:]+)$/.exec(nativeName);
      if (!match) continue;
      const [, project, , name] = match;
      dependencies.set(nativeName, {
        resourceType: 'database', nativeName, resolution: 'unread',
        consoleUrl: `https://console.cloud.google.com/sql/instances/${encodeURIComponent(name)}/overview?project=${encodeURIComponent(project)}`,
      });
    }
  }

  const fingerprint = createHash('sha256').update(JSON.stringify([service.uid, service.etag])).digest('hex');
  return { fingerprint, identityVerified, spec, limitations, dependencies: Array.from(dependencies.values()) };
}
