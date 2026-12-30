// The Google calls the OpenTofu runner makes itself, outside OpenTofu: which APIs a change needs and
// turning them on, a database's disk size, an external database's details.
import {
  environmentHasPrivateServiceCalls, PRIVATE_CALLS_DNS_API, type OpenTofuEnvironment, type OpenTofuPlan, type PlannedResource,
} from '@soldeck/core';
import { googleRefusalMessage } from '@soldeck/gcp/gcp-denied';
import { googleFetch, isTransientAnswer, TransientReadError, type TransientReadOptions } from '@soldeck/gcp/transient-read';
import { readGoogleError, readGoogleJson } from '@soldeck/gcp/google-json';

export interface RunnerGoogleFetchOptions {
  method?: 'GET' | 'POST';
  body?: string;
  contentType?: string;
  timeoutMs: number;
  fetchImpl?: typeof fetch;
  /** Waits between tries of a read answered 429 or 5xx (tests shorten them). */
  readRetry?: Omit<TransientReadOptions, 'signal'>;
}

/**
 * The one place the runner calls a Google API itself (Service Usage to check and turn on APIs, Cloud
 * SQL Admin to read an instance), as the signed-in account.
 *
 * It sends no quota project (`x-goog-user-project`), on purpose. Measured against a real project with
 * a user sign-in: Service Usage `services:batchGet` and Cloud SQL Admin `instances` answer 200 with
 * and without the header, and for a call that names a project Google already counts that project as
 * the consumer. The header would only add a requirement (`serviceusage.services.use` on the project)
 * to the calls that turn a project's APIs on. The OpenTofu provider these calls run beside sends none
 * either. tests/opentofu-adapter.test.ts pins the headers.
 *
 * A read (GET) is tried again after 429 or 5xx, each try with its own timeout (transient-read.ts);
 * turning APIs on is sent once.
 */
export function fetchGoogleApi(
  url: string,
  accessToken: string,
  options: RunnerGoogleFetchOptions,
): Promise<Response> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${accessToken}`,
    ...(options.contentType ? { 'Content-Type': options.contentType } : {}),
  };
  return googleFetch(fetchImpl, url, {
    ...(options.method ? { method: options.method } : {}),
    headers,
    ...(options.body !== undefined ? { body: options.body } : {}),
  }, { ...options.readRetry, timeoutMs: options.timeoutMs });
}

export async function readDatabaseDiskSize(projectId: string, instanceName: string, accessToken: string): Promise<number | null> {
  const url = `https://sqladmin.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/instances/${encodeURIComponent(instanceName)}`;
  const response = await fetchGoogleApi(url, accessToken, { timeoutMs: 15_000 });
  if (response.status === 404) return null;
  if (!response.ok) {
    const payload = await readGoogleError(response);
    if (isTransientAnswer(response.status, payload)) throw new TransientReadError(url, response.status);
    throw new Error(`Could not read the current Cloud SQL disk size (HTTP ${response.status}).`);
  }
  const instance = await readGoogleJson<{ settings?: { dataDiskSizeGb?: string | number } }>(response);
  const size = Number(instance.settings?.dataDiskSizeGb);
  if (!Number.isSafeInteger(size) || size < 10 || size > 65536) throw new Error('Cloud SQL returned an invalid disk size.');
  return size;
}

/**
 * Google's creation time of a Cloud SQL instance (`createTime`) or a VPC network
 * (`creationTimestamp`), which OpenTofu does not show; null when Google has no such resource. Used
 * only to prove that an apply made a resource OpenTofu's records lost (opentofu-lost-creates.ts).
 */
export async function readCreationTime(kind: 'sql_instance' | 'network', projectId: string, name: string, accessToken: string): Promise<string | null> {
  const url = kind === 'sql_instance'
    ? `https://sqladmin.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/instances/${encodeURIComponent(name)}?fields=createTime`
    : `https://compute.googleapis.com/compute/v1/projects/${encodeURIComponent(projectId)}/global/networks/${encodeURIComponent(name)}?fields=creationTimestamp`;
  const response = await fetchGoogleApi(url, accessToken, { timeoutMs: 15_000 });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Could not read when Google Cloud made "${name}" (HTTP ${response.status}).`);
  const body = await readGoogleJson<{ createTime?: unknown; creationTimestamp?: unknown }>(response);
  const time = kind === 'sql_instance' ? body.createTime : body.creationTimestamp;
  return typeof time === 'string' && time ? time : null;
}

export function requiredApisForResources(resources: readonly PlannedResource[]): string[] {
  const apis = new Set<string>();
  for (const resource of resources) {
    switch (resource.resourceType) {
      case 'service':
        apis.add('iam.googleapis.com');
        apis.add('run.googleapis.com');
        // A domain puts the service behind the environment's load balancer; a zone adds its DNS records.
        if (resource.spec.domains?.length) {
          apis.add('compute.googleapis.com');
          if (resource.spec.dnsZone) apis.add('dns.googleapis.com');
        }
        break;
      case 'job':
        apis.add('iam.googleapis.com');
        apis.add('run.googleapis.com');
        if (resource.spec.schedule) apis.add('cloudscheduler.googleapis.com');
        break;
      case 'database':
        apis.add('sqladmin.googleapis.com');
        apis.add('compute.googleapis.com');
        apis.add('servicenetworking.googleapis.com');
        break;
      case 'secret':
        apis.add('secretmanager.googleapis.com');
        break;
      case 'bucket':
        apis.add('storage.googleapis.com');
        break;
      case 'topic':
        apis.add('pubsub.googleapis.com');
        // The account that delivers pushed messages.
        if (resource.spec.push?.length) apis.add('iam.googleapis.com');
        break;
      case 'alert':
        apis.add('monitoring.googleapis.com');
        break;
    }
  }
  // Calls to an Internal service: the environment's network (Compute Engine) and its private run.app zone (Cloud DNS).
  if (environmentHasPrivateServiceCalls(resources)) {
    apis.add('compute.googleapis.com');
    apis.add(PRIVATE_CALLS_DNS_API);
  }
  return [...apis].sort();
}

/**
 * The APIs a waiting preview found off that resources this environment already has need (a
 * Scheduler job that exists, while the Cloud Scheduler API is off). OpenTofu reads every resource
 * it already manages before it plans; with that resource's API off, Google answers the read with
 * 403 SERVICE_DISABLED and the preview fails. A new resource is not read, so creating one with
 * its API off previews fine. `applied` is the environment's last applied resources
 * (`appliedDatabaseWorkloads`).
 */
export function apisOffForExistingResources(applied: readonly PlannedResource[], apisToTurnOn: readonly string[]): string[] {
  const needed = new Set(requiredApisForResources(applied));
  return apisToTurnOn.filter(api => needed.has(api));
}

/**
 * The preview line for a waiting preview made without reading the current settings
 * (`tofu plan -refresh=false`), because an API those resources need is off
 * (`apisOffForExistingResources`). Applying it turns the APIs on first, reads again, and makes a new
 * preview when anything differs from what Soldeck last applied.
 */
export function previewWithoutReadingNote(projectId: string, apis: readonly string[]): string {
  const named = apis.join(', ');
  return `${named} ${apis.length === 1 ? 'is' : 'are'} off in ${projectId}, so Soldeck could not read the current settings `
    + 'of the resources that need it. This preview compares with what Soldeck last applied. When you apply it, Soldeck '
    + `turns on ${named} first and reads the current settings again. If anything differs, nothing else is changed and you `
    + 'get a new preview to review.';
}

export interface CheckRequiredGcpApisOptions {
  fetchImpl?: typeof fetch;
  pollIntervalMs?: number;
  maxPollAttempts?: number;
}

/**
 * Turns on the APIs a change needs that are off, as the signed-in Google account. Part of a change
 * the user asked for (deploy), never of connecting a project. Returns the APIs it turned on, so the
 * operation log can name each one.
 */
export async function checkRequiredGcpApis(
  projectId: string,
  requiredApis: readonly string[],
  accessToken: string,
  options: CheckRequiredGcpApisOptions = {},
): Promise<string[]> {
  if (requiredApis.length === 0) return [];
  const pollIntervalMs = options.pollIntervalMs ?? 2_000;
  const maxPollAttempts = options.maxPollAttempts ?? 45;
  const missing = await readMissingGcpApis(projectId, requiredApis, accessToken, options);
  if (missing.length === 0) return [];
  return enableGcpApis(projectId, missing, accessToken, options, pollIntervalMs, maxPollAttempts);
}

/** Which of `requiredApis` are off in the project. Only reads (Service Usage `services:batchGet`). */
export async function readMissingGcpApis(
  projectId: string,
  requiredApis: readonly string[],
  accessToken: string,
  options: Pick<CheckRequiredGcpApisOptions, 'fetchImpl'> = {},
): Promise<string[]> {
  if (requiredApis.length === 0) return [];
  const encodedProject = encodeURIComponent(projectId);
  const query = requiredApis
    .map(api => `names=${encodeURIComponent(`projects/${projectId}/services/${api}`)}`)
    .join('&');
  const url = `https://serviceusage.googleapis.com/v1/projects/${encodedProject}/services:batchGet?${query}`;
  const response = await fetchGoogleApi(url, accessToken, { timeoutMs: 8_000, fetchImpl: options.fetchImpl });
  if (!response.ok) {
    const payload = await readGoogleError(response);
    if (isTransientAnswer(response.status, payload)) throw new TransientReadError(url, response.status);
    throw new Error(`Soldeck could not check which APIs are on in ${projectId}. ${googleRefusalMessage(response.status, payload)}`);
  }
  const payload = await readGoogleJson<{
    services?: Array<{ name?: string; config?: { name?: string }; state?: string }>;
  }>(response);
  const enabled = new Set<string>();
  for (const svc of payload.services ?? []) {
    if (svc.state !== 'ENABLED') continue;
    const apiName = svc.config?.name ?? svc.name?.split('/services/')[1];
    if (apiName) enabled.add(apiName);
  }
  return requiredApis.filter(api => !enabled.has(api));
}

/** The operation-log and preview line for each API a waiting change will turn on when it is applied. */
export function apisToTurnOnNote(projectId: string, apis: readonly string[]): string[] {
  return apis.map(api => `When you apply this change, Soldeck turns on ${api} in ${projectId}. It is off now.`);
}

/**
 * A failed enable operation's error (a google.rpc.Status) in plain words: Google's terms and
 * billing refusals arrive here too, with the same details as a refused request.
 */
function operationRefusal(error: { code?: number; message?: string }): string {
  const message = googleRefusalMessage(400, { error }, error.message ?? 'unknown error');
  return /[.!?]$/.test(message) ? message : `${message}.`;
}

/** Turns on `missing` (Service Usage `services:batchEnable`) and waits until Google says it is done. */
async function enableGcpApis(
  projectId: string, missing: string[], accessToken: string, options: CheckRequiredGcpApisOptions,
  pollIntervalMs: number, maxPollAttempts: number,
): Promise<string[]> {
  const encodedProject = encodeURIComponent(projectId);
  const enableUrl = `https://serviceusage.googleapis.com/v1/projects/${encodedProject}/services:batchEnable`;
  const tryEnable = (token: string) =>
    fetchGoogleApi(enableUrl, token, {
      method: 'POST',
      contentType: 'application/json',
      body: JSON.stringify({ serviceIds: missing }),
      timeoutMs: 15_000,
      fetchImpl: options.fetchImpl,
    });

  const enableToken = accessToken;
  const enableRes = await tryEnable(enableToken);
  if (!enableRes.ok) {
    const payload = await readGoogleError(enableRes);
    throw new Error(
      `This change needs ${missing.join(', ')} turned on in ${projectId}, and Google Cloud did not let your Google account turn ${missing.length === 1 ? 'it' : 'them'} on. ${googleRefusalMessage(enableRes.status, payload)}`,
    );
  }

  // A body that cannot be read leaves the operation unknown: Google may have turned the APIs on.
  const operation = await readGoogleJson<{ name?: string; done?: boolean; error?: { message?: string } }>(enableRes).catch(() => {
    throw new Error(`Soldeck asked Google Cloud to turn on ${missing.join(', ')} in ${projectId}, but could not read the answer. `
      + 'Check the APIs page, then try again.');
  });
  if (operation.error) {
    throw new Error(
      `Failed to auto-enable GCP API(s) on project "${projectId}" (${missing.join(', ')}): ${operationRefusal(operation.error)}`,
    );
  }
  if (!operation.done && typeof operation.name === 'string' && operation.name.length > 0) {
    const opUrl = `https://serviceusage.googleapis.com/v1/${operation.name}`;
    for (let attempt = 0; attempt < maxPollAttempts; attempt += 1) {
      if (pollIntervalMs > 0) await new Promise(resolve => setTimeout(resolve, pollIntervalMs));
      const opRes = await fetchGoogleApi(opUrl, enableToken, { timeoutMs: 8_000, fetchImpl: options.fetchImpl });
      if (!opRes.ok) continue;
      // An answer that cannot be read is asked again on the next poll.
      const opState = await readGoogleJson<{ done?: boolean; error?: { message?: string } }>(opRes)
        .catch((): { done?: boolean; error?: { message?: string } } => ({ done: false }));
      if (opState.error) {
        throw new Error(
          `Failed to auto-enable GCP API(s) on project "${projectId}" (${missing.join(', ')}): ${operationRefusal(opState.error)}`,
        );
      }
      if (opState.done) return missing;
    }
    throw new Error(
      `Enabling GCP API(s) on project "${projectId}" (${missing.join(', ')}) is still in progress. Wait a moment and retry.`,
    );
  }
  return missing;
}

/**
 * The answer of a preview that waits for approval in a project without Soldeck's records bucket.
 * Nothing was planned and nothing changed in Google Cloud. Approving it creates the bucket only; the
 * change is then previewed and waits for approval again.
 */
export function recordsBucketSetupPlan(missing: { projectId: string; bucket: string }, apisToTurnOn: readonly string[] = []): OpenTofuPlan {
  const lines = [
    `Before Soldeck can preview this change, it needs its private records bucket in ${missing.projectId}. ` +
      'That is where it keeps its record of what it creates and the saved previews.',
    `Approving this step creates the bucket ${missing.bucket} (or that name with a short suffix if it is taken), as you. ` +
      'It is private, versioned and labelled soldeck-system=true. Nothing else changes.',
    'Soldeck then makes the preview of this change, which waits for you again before anything else changes in Google Cloud.',
    ...apisToTurnOnNote(missing.projectId, apisToTurnOn),
  ];
  return { planRef: '', planOutput: lines.join('\n'), diffSummary: { toAdd: 0, toChange: 0, toDestroy: 0 }, setupRequired: true };
}

/** The operation-log line for each API a change turned on. */
export function apisTurnedOnNote(projectId: string, apis: readonly string[]): string[] {
  return apis.map(api => `Soldeck turned on ${api} in ${projectId} for this change.`);
}

type ExternalIdentity = NonNullable<OpenTofuEnvironment['externalDatabaseIdentities']>[number];

export async function inspectExternalDatabase(identity: ExternalIdentity, token: string) {
  const url = `https://sqladmin.googleapis.com/sql/v1beta4/projects/${encodeURIComponent(identity.projectId)}/instances/${encodeURIComponent(identity.instanceName)}`;
  const response = await fetchGoogleApi(url, token, { timeoutMs: 15_000 });
  if (!response.ok) {
    const payload = await readGoogleError(response);
    if (isTransientAnswer(response.status, payload)) throw new TransientReadError(url, response.status);
    throw new Error(`Cannot inspect external database ${identity.instanceName} (HTTP ${response.status}).`);
  }
  return readGoogleJson<{
    connectionName: string; region: string; databaseVersion: string;
    ipAddresses?: { type: string; ipAddress: string }[];
    settings?: { databaseFlags?: { name: string; value: string }[]; ipConfiguration?: { privateNetwork?: string } };
  }>(response);
}
