import {
  checkKeptRevisionNames, checkStructuralServiceTraffic, cloudRunRolloutPort, revisionNameOnlyServices, describeServiceRollout, pinServicesBeforeApply, planServiceRollouts,
  rollOutServiceSettings, type RolloutContext, type ServiceRolloutPort,
} from './structural-service-traffic';
import { ServiceRolloutIncompleteError, type ServiceRolloutResult } from '../../../packages/core/src/managed-resources';
import {
  DEFAULT_TRANSIENT_RETRY_DELAYS_MS, isTransientSchedulerFailure, pendingChanges, remainderWithinApproved,
  retryTransientApply, sleepWithSignal, type TransientRetryOutcome,
} from './structural-transient-retry';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  describePlanCosts,
  PREVIEW_MAX_AGE_MS,
  PreviewOutdatedError,
  StructuralApplyReconciliationError,
  StructuralRecoveryConflictError,
  type EnvironmentDestroyContext,
  type EnvironmentDestroyPort,
  type OpenTofuEnvironment,
  type OpenTofuExecutionPort,
  type OpenTofuPlan,
  type PlannedResource,
  type ResolvedExternalDatabaseBinding,
  type StructuralChangeDiff,
  type StructuralRecoveryCommand,
  type StructuralRecoveryResult,
  type StructuralStateVersion,
  type TeardownSavedPlan,
} from '@soldeck/core';
import { googleRefusalMessage } from './gcp-denied';
import { googleFetch, isTransientAnswer, transientReadMessage, type TransientReadOptions } from './transient-read';
import { changedSincePreview, describeOutsideChanges } from './outside-changes';
import { planNameMap, planResourceLabel, planResourceName, resourceLabels } from './plan-names';
import {
  describeServiceChanges, keepOutsideServiceEnv, keptEnvVariables, readLiveServiceEnv, type LiveEnvVar, type ReadServiceEnv,
} from './service-env';
import {
  copyPrivateFile, createPrivateWorkFolder, initTofuSession, removeWorkFolder, tofuUserAccessToken, writePrivateFile,
  type TofuExecutor, type TofuRunCommand, type TofuSessionOptions,
} from './tofu-command';
import type { TofuStateLockStore } from './tofu-state-lock';
import { lockFileOfPlan } from './tofu-provider-cache';
import { assertInstallMarkerAllows, refreshInstallMarker } from './install-marker';
import {
  computeDesiredCloudSqlIamMembers,
  legacyEnvironmentRuntimeServiceAccountEmail,
  readOwnedCloudSqlIamMembers,
  reconcileOwnedRuntimeBindings,
  readOwnedRuntimeBindings,
  type RuntimeSqlBinding,
  reconcileRuntimeCloudSqlIamMembers,
  workloadRuntimeServiceAccountEmail,
  writeOwnedCloudSqlIamMembers,
  type ReconcileRuntimeCloudSqlIamOptions,
} from './runtime-iam-reconciler';

import { cloudSqlRuntimeUserPort, computeDesiredRuntimeSqlUsers, reconcileRuntimeSqlUsers,
  type DesiredRuntimeSqlUser, type RuntimeSqlUserPort } from './runtime-sql-user-reconciler';
import {
  ArtifactConflictError, artifactDigest, artifactJson, readArtifact, structuralPlanKey,
  writtenGeneration, type StructuralArtifactStore,
} from './structural-artifact-store';
import {
  assertBackendUnlocked, hasLiveExecutorLease, managedTofuResources, openApplyJournal, parseTofuPlanView, readBackendStateVersion,
  sameStateVersion, stateHasAdvanced, unknownApply, verifyInterruptedApply, type ApplyCheckpoint, type TofuPlanView,
} from './structural-apply-recovery';
import {
  approvedVarsFile,
  assertSavedPlanStateCurrent,
  loadRecoveryPlanBundle,
  loadSavedPlanBundle,
  lockFile,
  moduleFiles,
  planFile,
  planMetadataFile,
  planScope,
  planVersion,
  planViewFile,
  plannedDiskSizes,
  statePrefix,
  varsFile,
  verifySavedPlanBundle,
  type PlanMetadata,
  type PlannedDisk,
} from './structural-plan-bundle';
import { fixedStateLocation, RecordsBucketMissingError, type ResolveStateOptions, type StateLocationResolver } from './state-location';
import {
  CloudSqlDeletionRefusedError, deleteCloudSqlInstances, fetchCloudSqlHttp, plannedSqlDeletions, requireDeletionChoices,
  stateSqlInstances, type CloudSqlHttp, type PlannedSqlDeletions,
} from './cloud-sql-instance-deletion';
import { plannedConnectionDeletions, removeServiceNetworkingPeerings, stateConnectionNetworks } from './service-networking-peering';
import { describeDeletionBackup, type DatabaseDeletionBackup } from '../../../packages/core/src/database-deletion';

type TeardownPlan = Readonly<Pick<TeardownSavedPlan, 'planRef' | 'planDigest'>>;

type Target = Pick<OpenTofuEnvironment, 'organizationId' | 'environmentId' | 'projectId' | 'region' | 'protectionTier' | 'externalDatabaseBindings' | 'cloudTargetId'
  | 'installId' | 'ownPreviousInstallIds' | 'instance' | 'mayCreateRecordsBucket'>;
type Command = TofuExecutor;
type RunCommand = TofuRunCommand;

export type ReconcileIamMembersFn = (
  target: Target,
  desiredMembers: readonly string[],
  ownedCandidates: readonly string[],
  options?: Pick<ReconcileRuntimeCloudSqlIamOptions, 'revokeOnly'>,
) => Promise<void>;

/**
 * A saved preview applied within this time of being made (a change that did not wait) is applied as
 * is; an older one is first checked against Google Cloud (see `assertPreviewCurrent`).
 */
export const PREVIEW_RECHECK_AFTER_MS = 60_000;

export interface OpenTofuRunnerOptions {
  /** The clock, for the age of a saved preview (tests). */
  now?: () => number;
  /**
   * Resolves each target's own state bucket and artifact store (one adapter serves every project).
   * When omitted, `stateBucket` + `artifactStore` are used for every target (tests and tools).
   */
  stateLocation?: StateLocationResolver;
  stateBucket?: string;
  artifactStore?: StructuralArtifactStore;
  /** Optional directory to import a legacy IAM ledger from. */
  planDirectory?: string;
  /** Parent of isolated, disposable CLI working directories. */
  workDirectory: string;
  moduleDirectory?: string;
  execute?: Command;
  /** Where the sign-in comes from (default: the worker's own credentials). Injectable for tests. */
  describeCredentials?: TofuSessionOptions['describeCredentials'];
  executorLeaseDurationMs?: number;
  executorHeartbeatIntervalMs?: number;
  /**
   * Waits before each automatic retry of an apply that Cloud Scheduler refused as busy
   * ("sync mutate calls cannot be queued"). One retry per entry; empty turns retries off.
   */
  transientRetryDelaysMs?: readonly number[];
  /** Injectable for tests. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** The signed-in Google account's access token (default: its Application Default Credentials). */
  accessToken?: (projectId: string) => Promise<string>;
  /** Turns on the APIs a change needs, as the signed-in account. Returns the APIs it turned on. */
  checkApis?: (projectId: string, requiredApis: readonly string[], accessToken: string) => Promise<readonly string[] | void>;
  /**
   * Which of these APIs are off. Only reads (a preview that waits for approval uses it instead of
   * `checkApis`, so the preview changes nothing). Default: Service Usage `services:batchGet`.
   */
  listMissingApis?: (projectId: string, requiredApis: readonly string[], accessToken: string) => Promise<readonly string[]>;
  readDatabaseDiskSize?: (projectId: string, instanceName: string, accessToken: string) => Promise<number | null>;
  /**
   * Reads a live service's variables before planning, so variables set outside Soldeck are kept
   * (see service-env.ts). Default: Cloud Run as the signed-in account; tests inject one.
   */
  readServiceEnv?: ReadServiceEnv;
  /**
   * Reads a service's traffic and revisions and moves its traffic, for a change that gives a service
   * a new revision (see structural-service-traffic.ts). Default: Cloud Run as the signed-in account; tests inject one.
   */
  serviceRollout?: ServiceRolloutPort;
  /** How long to wait for such a new revision to become ready, and how often to look (tests). */
  rolloutReadyTimeoutMs?: number;
  rolloutPollIntervalMs?: number;
  reconcileIamUser?: ReconcileIamMembersFn;
  reconcileRuntimeIam?: (target: Target, bindings: readonly RuntimeSqlBinding[], revokeOnly: boolean) => Promise<void>;
  runtimeSqlUserPort?: RuntimeSqlUserPort;
  inspectExternalDatabase?: typeof inspectExternalDatabase;
  /**
   * Cloud SQL Admin client used to delete a primary instance with its final backup (see
   * cloud-sql-instance-deletion.ts). Defaults to `fetch` with the signed-in account's token; tests inject one.
   */
  cloudSqlHttp?: (accessToken: string) => CloudSqlHttp;
  /** Poll interval while waiting for a Cloud SQL delete; injectable for tests. */
  cloudSqlPollIntervalMs?: number;
}

/** Legacy per-environment runtime Service Account email (retained for migration/revocation). */
export function runtimeServiceAccountEmail(organizationId: string, environmentId: string, projectId: string): string {
  return legacyEnvironmentRuntimeServiceAccountEmail(organizationId, environmentId, projectId);
}

export {
  computeDesiredCloudSqlIamMembers,
  legacyEnvironmentRuntimeServiceAccountEmail,
  reconcileRuntimeCloudSqlIamMembers,
  workloadRuntimeServiceAccountEmail,
};

export function hasIamAuthDatabaseBinding(resources: readonly PlannedResource[]): boolean {
  const workloadNames = new Set(
    resources
      .filter(r => r.resourceType === 'service' || r.resourceType === 'job')
      .map(r => String(r.spec.name ?? '')),
  );
  if (workloadNames.size === 0) return false;
  return resources.some(r =>
    r.resourceType === 'database' &&
    r.spec.iamAuthEnabled === true &&
    Array.isArray(r.spec.boundWorkloads) &&
    r.spec.boundWorkloads.some(name => typeof name === 'string' && workloadNames.has(name)),
  );
}

export type ReconcileRuntimeCloudSqlIamUserOptions = ReconcileRuntimeCloudSqlIamOptions;

/**
 * Legacy helper wrapper preserved for backward-compatible tests/callers.
 * Delegates to `reconcileRuntimeCloudSqlIamMembers`.
 */
export async function reconcileRuntimeCloudSqlIamUser(
  target: Target,
  shouldHaveRole: boolean,
  options: ReconcileRuntimeCloudSqlIamUserOptions = {},
): Promise<void> {
  const legacyMember = `serviceAccount:${legacyEnvironmentRuntimeServiceAccountEmail(
    target.organizationId,
    target.environmentId,
    target.projectId,
  )}`;
  await reconcileRuntimeCloudSqlIamMembers(
    target,
    shouldHaveRole ? [legacyMember] : [],
    [legacyMember],
    options,
  );
}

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
    const payload = await response.json().catch(() => undefined);
    if (isTransientAnswer(response.status, payload)) throw new Error(transientReadMessage(url, response.status));
    throw new Error(`Could not read the current Cloud SQL disk size (HTTP ${response.status}).`);
  }
  const instance = await response.json() as { settings?: { dataDiskSizeGb?: string | number } };
  const size = Number(instance.settings?.dataDiskSizeGb);
  if (!Number.isSafeInteger(size) || size < 10 || size > 65536) throw new Error('Cloud SQL returned an invalid disk size.');
  return size;
}

export function preserveDatabaseDiskGrowth(
  resources: readonly PlannedResource[],
  sizes: ReadonlyMap<string, number>,
  replicaSizes?: ReadonlyMap<string, number>,
): PlannedResource[] {
  return resources.map(resource => {
    if (resource.resourceType !== 'database') return resource;
    const live = sizes.get(resource.id);
    const requested = Number(resource.spec.storageGb);
    const effectiveSize = live === undefined ? requested : Math.max(requested, live);
    const autoresize = resource.spec.diskAutoresize !== false;
    const limit = autoresize ? Number(resource.spec.diskAutoresizeLimitGb ?? 0) : 0;
    if (autoresize && limit > 0 && limit < effectiveSize) {
      if (live !== undefined && limit < live) {
        throw new Error(`Storage auto-increase limit for "${resource.spec.name}" must be at least its current ${live} GB disk size.`);
      }
      throw new Error(`Storage auto-increase limit for "${resource.spec.name}" must be at least the requested ${requested} GB disk size.`);
    }

    let replicaChanged = false;
    const updatedReplicas = Array.isArray(resource.spec.readReplicas) && resource.spec.readReplicas.length > 0
      ? resource.spec.readReplicas.map(replica => {
          const replicaKey = `${resource.id}/${replica.name}`;
          const liveReplica = replicaSizes?.get(replicaKey) ?? sizes.get(replicaKey);
          const requestedReplica = Number(replica.storageGb);
          const effectiveReplicaSize = Math.max(requestedReplica, liveReplica ?? 0, effectiveSize);
          if (effectiveReplicaSize !== requestedReplica) {
            replicaChanged = true;
            return { ...replica, storageGb: effectiveReplicaSize };
          }
          return replica;
        })
      : undefined;

    if (live === undefined && autoresize && !replicaChanged) return resource;
    return {
      ...resource,
      spec: {
        ...resource.spec,
        storageGb: effectiveSize,
        ...(!autoresize ? { diskAutoresizeLimitGb: 0 } : {}),
        ...(updatedReplicas ? { readReplicas: updatedReplicas } : {}),
      },
    };
  });
}

export function requiredApisForResources(resources: readonly PlannedResource[]): string[] {
  const apis = new Set<string>();
  for (const resource of resources) {
    switch (resource.resourceType) {
      case 'service':
        apis.add('iam.googleapis.com');
        apis.add('run.googleapis.com');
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
    }
  }
  return [...apis].sort();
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
    const payload = await response.json().catch(() => undefined);
    if (isTransientAnswer(response.status, payload)) throw new Error(transientReadMessage(url, response.status));
    throw new Error(`Soldeck could not check which APIs are on in ${projectId}. ${googleRefusalMessage(response.status, payload)}`);
  }
  const payload = (await response.json()) as {
    services?: Array<{ name?: string; config?: { name?: string }; state?: string }>;
  };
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
    const payload = await enableRes.json().catch(() => undefined);
    throw new Error(
      `This change needs ${missing.join(', ')} turned on in ${projectId}, and Google Cloud did not let your Google account turn ${missing.length === 1 ? 'it' : 'them'} on. ${googleRefusalMessage(enableRes.status, payload)}`,
    );
  }

  const operation = (await enableRes.json().catch(() => ({}))) as {
    name?: string;
    done?: boolean;
    error?: { message?: string };
  };
  if (operation.error) {
    throw new Error(
      `Failed to auto-enable GCP API(s) on project "${projectId}" (${missing.join(', ')}): ${operation.error.message ?? 'unknown error'}.`,
    );
  }
  if (!operation.done && typeof operation.name === 'string' && operation.name.length > 0) {
    const opUrl = `https://serviceusage.googleapis.com/v1/${operation.name}`;
    for (let attempt = 0; attempt < maxPollAttempts; attempt += 1) {
      if (pollIntervalMs > 0) await new Promise(resolve => setTimeout(resolve, pollIntervalMs));
      const opRes = await fetchGoogleApi(opUrl, enableToken, { timeoutMs: 8_000, fetchImpl: options.fetchImpl });
      if (!opRes.ok) continue;
      const opState = (await opRes.json().catch(() => ({}))) as {
        done?: boolean;
        error?: { message?: string };
      };
      if (opState.error) {
        throw new Error(
          `Failed to auto-enable GCP API(s) on project "${projectId}" (${missing.join(', ')}): ${opState.error.message ?? 'unknown error'}.`,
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
    const payload = await response.json().catch(() => undefined);
    if (isTransientAnswer(response.status, payload)) throw new Error(transientReadMessage(url, response.status));
    throw new Error(`Cannot inspect external database ${identity.instanceName} (HTTP ${response.status}).`);
  }
  return response.json() as Promise<{
    connectionName: string; region: string; databaseVersion: string;
    ipAddresses?: { type: string; ipAddress: string }[];
    settings?: { databaseFlags?: { name: string; value: string }[]; ipConfiguration?: { privateNetwork?: string } };
  }>;
}

function externalWorkloadVariables(target: Target, resource: Extract<PlannedResource, { resourceType: 'service' | 'job' }>) {
  const ids = resource.spec.externalDatabaseIds ?? [];
  if (!ids.length) return {};
  const username = workloadRuntimeServiceAccountEmail(target.organizationId, target.environmentId,
    resource.resourceType, resource.id, target.projectId).replace(/\.gserviceaccount\.com$/, '');
  const sockets = new Set<string>();
  let privateTcp = false;
  const metadata = Object.fromEntries([...ids].sort().map(id => {
    const binding = target.externalDatabaseBindings?.find(candidate => candidate.id === id);
    if (!binding) throw new Error(`External database ${id} was not resolved.`);
    if (binding.connectionMode === 'cloudsql_socket') sockets.add(binding.connectionName);
    else privateTcp = true;
    return [id, {
      connectionName: binding.connectionName, connectionMode: binding.connectionMode,
      ...(binding.connectionMode === 'cloudsql_socket'
        ? { socketPath: '/cloudsql/' + binding.connectionName } : { privateHost: binding.privateIp }),
      port: 5432, ...(binding.iamAuthEnabled ? { iamUsername: username } : {}),
    }];
  }));
  return { external_database_json: JSON.stringify(metadata), cloud_sql_instances: [...sockets].sort(), external_private_tcp: privateTcp };
}

export function computeDesiredRuntimeSqlBindings(environment: OpenTofuEnvironment, resources: readonly PlannedResource[]): RuntimeSqlBinding[] {
  return resources.flatMap((workload): RuntimeSqlBinding[] => {
    if (workload.resourceType !== 'service' && workload.resourceType !== 'job') return [];
    const managed = resources.filter(resource => resource.resourceType === 'database' &&
      resource.spec.boundWorkloads.includes(workload.spec.name));
    const external = (environment.externalDatabaseBindings ?? []).filter(binding => workload.spec.externalDatabaseIds?.includes(binding.id));
    if (!managed.length && !external.length) return [];
    const member = 'serviceAccount:' + workloadRuntimeServiceAccountEmail(environment.organizationId, environment.environmentId,
      workload.resourceType, workload.id, environment.projectId);
    const bindings: RuntimeSqlBinding[] = [{ role: 'roles/cloudsql.client', member }];
    if (managed.some(resource => resource.resourceType === 'database' && resource.spec.iamAuthEnabled) ||
        external.some(binding => binding.iamAuthEnabled)) bindings.push({ role: 'roles/cloudsql.instanceUser', member });
    return bindings;
  });
}

export function buildOpenTofuVariables(target: Target, resources: readonly PlannedResource[]) {
  const services: Record<string, unknown> = Object.create(null);
  const jobs: Record<string, unknown> = Object.create(null);
  const databases: Record<string, unknown> = Object.create(null);
  const secrets: Record<string, unknown> = Object.create(null);
  const buckets: Record<string, unknown> = Object.create(null);
  for (const { id, resourceType, spec } of resources) {
    switch (resourceType) {
      case 'service':
        services[id] = {
          ...externalWorkloadVariables(target, { id, resourceType, spec }),
          name: spec.name, port: spec.port, cpu: spec.cpuPreset, memory: spec.memoryPreset,
          ...(spec.maxConcurrency === undefined ? {} : { max_concurrency: spec.maxConcurrency }),
          ...(spec.requestTimeoutSeconds === undefined ? {} : { request_timeout: `${spec.requestTimeoutSeconds}s` }),
          min_instances: spec.minInstances, max_instances: spec.maxInstances, ingress: spec.ingress,
          // Public: OpenTofu grants allUsers the invoker role; false removes only that grant.
          allow_unauthenticated: spec.allowUnauthenticated === true,
          // Left out when empty, so a Service without variables plans exactly as before.
          ...(spec.env?.length ? { env: spec.env.map(({ name, value }) => ({ name, value })) } : {}),
          ...(keptEnvVariables(spec).length ? { kept_env: keptEnvVariables(spec) } : {}),
          // Services that may call this one (each gets the invoker role on it). Left out when none.
          ...(spec.invokers?.length ? { invokers: [...spec.invokers] } : {}),
        };
        break;
      case 'job':
        jobs[id] = {
          ...externalWorkloadVariables(target, { id, resourceType, spec }),
          name: spec.name, cpu: spec.cpuPreset, memory: spec.memoryPreset,
          command: spec.command, args: spec.args, schedule: spec.schedule,
          // Every new field is left out at its default, so a Job that never set them plans exactly as before.
          ...(spec.env?.length ? { env: spec.env.map(({ name, value }) => ({ name, value })) } : {}),
          // Left out (null in OpenTofu) keeps the Cloud Run defaults.
          ...(spec.maxRetries === undefined ? {} : { max_retries: spec.maxRetries }),
          ...(spec.taskTimeoutSeconds === undefined ? {} : { task_timeout: `${spec.taskTimeoutSeconds}s` }),
        };
        break;
      case 'database':
        databases[id] = {
          name: spec.name, postgres_version: spec.postgresVersion, tier: spec.tierPreset,
          database_flags: spec.databaseFlags,
          deletion_protection: target.protectionTier === 'protected' || spec.deletionProtection === true,
          read_replicas: (spec.readReplicas ?? []).map(replica => ({
            name: replica.name,
            region: replica.region ?? null,
            tier: replica.tierPreset,
            storage_gb: replica.storageGb,
            availability_type: replica.availabilityType ?? 'ZONAL',
          })),
          storage_gb: spec.storageGb, bound_workloads: spec.boundWorkloads,
          availability_type: spec.availabilityType, preferred_zone: spec.preferredZone,
          backup_enabled: spec.backupEnabled, backup_start_time: spec.backupStartTime,
          backup_retention_count: spec.backupRetentionCount ?? spec.backupRetention,
          point_in_time_recovery: spec.pointInTimeRecovery,
          disk_autoresize: spec.diskAutoresize,
          disk_autoresize_limit_gb: spec.diskAutoresize === false ? 0 : spec.diskAutoresizeLimitGb,
          iam_auth_enabled: spec.iamAuthEnabled, max_connections: spec.maxConnections,
          log_min_duration_ms: spec.logMinDurationMs, pg_stat_statements: spec.pgStatStatements,
        };
        break;
      case 'secret': {
        const version = typeof spec.version === 'string' && spec.version.trim() ? spec.version.trim() : null;
        secrets[id] = {
          name: spec.name,
          bound_workloads: spec.boundWorkloads,
          has_value: spec.hasValue === true || version !== null,
          ...(version ? { version } : {}),
        };
        break;
      }
      case 'bucket':
        buckets[id] = {
          name: spec.name, storage_class: spec.storageClass, bound_workloads: spec.boundWorkloads,
          // Every new field is left out at its default (no labels, enforced, unmanaged versioning, no
          // lifecycle rules), so a Bucket that never set them plans exactly as before.
          ...(spec.labels && Object.keys(spec.labels).length ? { labels: { ...spec.labels } } : {}),
          ...(spec.publicAccessPrevention === 'inherited' ? { public_access_prevention: 'inherited' } : {}),
          ...(spec.versioning === undefined ? {} : { versioning: spec.versioning }),
          ...(spec.lifecycle?.deleteAfterDays === undefined ? {} : { lifecycle_delete_after_days: spec.lifecycle.deleteAfterDays }),
          ...(spec.lifecycle?.noncurrentVersionsToKeep === undefined ? {}
            : { lifecycle_noncurrent_versions_to_keep: spec.lifecycle.noncurrentVersionsToKeep }),
        };
        break;
    }
  }

  return {
    project_id: target.projectId,
    region: target.region,
    organization_id: target.organizationId,
    environment_id: target.environmentId,
    // Labels new and updated resources `soldeck-install=<id>`; left out, the module omits the label.
    ...(target.installId ? { install_id: target.installId } : {}),
    ...(target.protectionTier === 'protected' ? { database_deletion_protection: true } : {}),
    services, jobs, databases, secrets, buckets,
  };
}



interface PlanEvent {
  type?: string;
  change?: {
    action: string;
    resource: { addr: string; resource_type: string; resource_key?: string | number; resource_name: string };
  };
  changes?: { add: number; change: number; remove: number };
}

export function parseOpenTofuPlan(stdout: string, resources: readonly PlannedResource[] = [], view?: TofuPlanView) {
  const names = planNameMap(resources, view);
  const lines: string[] = [];
  let diffSummary: StructuralChangeDiff | undefined;

  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const event: PlanEvent = JSON.parse(line);
    if (event.type === 'change_summary' && event.changes) {
      const { add, change, remove } = event.changes;
      if (![add, change, remove].every(value => Number.isSafeInteger(value) && value >= 0)) {
        throw new Error('OpenTofu returned an invalid plan summary.');
      }
      diffSummary = { toAdd: add, toChange: change, toDestroy: remove };
    }
    if (event.type !== 'planned_change' || !event.change) continue;
    const { action, resource } = event.change;
    const label = planResourceLabel(resource.resource_type, resource.resource_name);
    const name = planResourceName(names, resource.resource_key, resource.resource_name);
    const descriptions: Record<string, string> = {
      create: '+ Create', update: '~ Update', delete: '- Delete', replace: '-/+ Replace',
    };
    if (Object.hasOwn(descriptions, action)) lines.push(`${descriptions[action]} ${label}${name ? ' ' + name : ''}`);
  }

  if (!diffSummary) throw new Error('OpenTofu did not return a plan summary.');
  const { toAdd, toChange, toDestroy } = diffSummary;
  if (lines.length === 0 && toAdd + toChange + toDestroy === 0) lines.push('No infrastructure changes.');
  lines.push(`Plan: ${toAdd} to add, ${toChange} to change, ${toDestroy} to destroy.`);
  return { diffSummary, planOutput: lines.join('\n') };
}

const INSTALL_LABEL_KEY = 'soldeck-install';
const LABEL_MAP_KEYS = new Set(['labels', 'user_labels', 'effective_labels', 'terraform_labels']);

function withoutInstallLabel(value: unknown, parentKey = ''): unknown {
  if (Array.isArray(value)) return value.map(item => withoutInstallLabel(item, parentKey));
  if (!value || typeof value !== 'object') return value;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([key]) => !(LABEL_MAP_KEYS.has(parentKey) && key === INSTALL_LABEL_KEY))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, item]) => [key, withoutInstallLabel(item, key)] as const);
  return Object.fromEntries(entries);
}

/**
 * The first apply after round 14 adds `soldeck-install` to every existing resource. Those in-place
 * updates change nothing else, so the plan shows them as one quiet line instead of one "~ Update"
 * per resource: the label arrives with the next normal apply and is never a reason to apply.
 */
export function collapseInstallLabelOnlyUpdates(
  planOutput: string, view: TofuPlanView, resources: readonly PlannedResource[] = [],
): string {
  const names = planNameMap(resources, view);
  const quiet: string[] = [];
  for (const change of view.resource_changes ?? []) {
    if (change.mode !== 'managed' || change.change.actions.join(',') !== 'update') continue;
    const { before, after } = change.change;
    if (!before || !after || JSON.stringify(withoutInstallLabel(before)) !== JSON.stringify(withoutInstallLabel(after))) continue;
    const { name, index } = change as { name?: string; index?: unknown };
    const label = planResourceLabel(change.type, name);
    const shown = planResourceName(names, index, name ?? '');
    quiet.push(`~ Update ${label}${shown ? ' ' + shown : ''}`);
  }
  if (!quiet.length) return planOutput;
  const lines = planOutput.split('\n');
  let collapsed = 0;
  for (const line of quiet) {
    const at = lines.indexOf(line);
    if (at < 0) continue;
    lines.splice(at, 1);
    collapsed += 1;
  }
  if (!collapsed) return planOutput;
  const summaryAt = lines.findIndex(line => line.startsWith('Plan: '));
  const note = `~ Add the soldeck-install label to ${collapsed} existing resource${collapsed === 1 ? '' : 's'} (no other change).`;
  lines.splice(summaryAt < 0 ? lines.length : summaryAt, 0, note);
  return lines.join('\n');
}

/**
 * An edit must never destroy and recreate a Bucket (its objects would be deleted with it) or a
 * Job (its execution history and schedule identity would be lost). Such a plan is refused before
 * it can be applied; the change fails with this message and nothing in GCP is touched.
 */
export function assertNoWorkloadOrBucketReplacement(planLines: readonly string[]) {
  const bucket = planLines.find(line => line.startsWith('-/+ Replace Bucket '));
  if (bucket) {
    throw new Error(`This change would delete and recreate the bucket ${bucket.slice('-/+ Replace Bucket '.length)}, losing its objects. Soldeck never recreates a bucket in an edit; revert the setting that requires replacement.`);
  }
  const job = planLines.find(line => line.startsWith('-/+ Replace Job '));
  if (job) {
    throw new Error(`This change would delete and recreate the Job ${job.slice('-/+ Replace Job '.length)}, losing its execution history. Soldeck does not recreate a Job in an edit; revert the setting that requires replacement.`);
  }
}

/**
 * Settings Cloud SQL still accepts on a stopped instance (activation policy NEVER). Every other
 * settings update is refused by Google ("Instance properties other than activation policy and
 * deletion_protection_enabled are not allowed to be updated when the instance is stopped"), and
 * that refusal used to arrive halfway through an apply. `deletion_protection` is OpenTofu-only.
 * Labels are not in this list: the module ignores `user_labels` on SQL instances (main.tf), and if a
 * label change ever reached the plan this guard refuses it rather than letting Cloud SQL fail the apply.
 */
const STOPPED_SQL_UPDATABLE = new Set([
  'deletion_protection', 'settings.activation_policy', 'settings.deletion_protection_enabled', 'timeouts',
]);

/** Paths (array indexes dropped) whose known planned value differs from the current one. */
function changedPaths(before: unknown, after: unknown, path = ''): string[] {
  if (after === undefined) return []; // unknown until apply: OpenTofu leaves it out of `after`
  if ((before ?? null) === null && (after ?? null) === null) return [];
  if (Array.isArray(before) && Array.isArray(after)) {
    if (before.length !== after.length) return [path];
    return before.flatMap((item, index) => changedPaths(item, after[index], path));
  }
  if (before && after && typeof before === 'object' && typeof after === 'object' && !Array.isArray(before) && !Array.isArray(after)) {
    return Object.entries(after as Record<string, unknown>).flatMap(([key, value]) =>
      changedPaths((before as Record<string, unknown>)[key], value, path ? `${path}.${key}` : key));
  }
  return JSON.stringify(before) === JSON.stringify(after) ? [] : [path];
}

/**
 * Refuses, while planning (before anything is applied), a plan that would update a stopped Cloud SQL
 * instance in place beyond what Cloud SQL allows on a stopped instance. This covers both an explicit
 * edit of a stopped database and an unrelated change that would also touch it. `before` is the state
 * refreshed from GCP, so a database stopped from Soldeck or from the console is seen here.
 */
export function assertNoStoppedDatabaseUpdate(view: TofuPlanView, requestedName?: string) {
  for (const change of view.resource_changes ?? []) {
    if (change.mode !== 'managed' || change.type !== 'google_sql_database_instance') continue;
    if (change.change.actions.join(',') !== 'update') continue;
    const { before, after } = change.change;
    const settings = (before?.settings as { activation_policy?: string }[] | undefined)?.[0];
    if (settings?.activation_policy !== 'NEVER') continue;
    const blocked = changedPaths(before, after).filter(path => !STOPPED_SQL_UPDATABLE.has(path));
    if (!blocked.length) continue;
    const name = String(before?.name ?? '');
    const kind = (change as { name?: string }).name === 'read_replicas' ? 'read replica' : 'database';
    throw new Error(name && name === requestedName
      ? `The ${kind} ${name} is stopped, and Google Cloud does not allow its settings to change while it is stopped. ` +
        'Start the database first, then save the change again. Nothing was changed.'
      : `This change would also update the ${kind} ${name}, which is stopped. Google Cloud does not allow that while it is stopped. ` +
        'Start the database first, then try again. Nothing was changed.');
  }
}

type SqlDeletionValues = { name?: string; deletion_protection?: boolean; settings?: { deletion_protection_enabled?: boolean }[] };
type BucketDeletionValues = { name?: string; retention_policy?: { is_locked?: boolean }[] | null };

/**
 * A managed bucket is deleted with `force_destroy = true`: OpenTofu deletes its files first. With a
 * locked retention policy Google Cloud refuses the files still under retention, so the deletion
 * would stop halfway with part of the files gone. Refused while planning (and before a teardown
 * without a saved plan), from the values OpenTofu just read from Google Cloud, so a lock set after
 * the request was admitted is caught too. A replacement deletes the bucket as well.
 */
export function assertNoLockedBucketDeletion(show: {
  resource_changes?: { type: string; change: { actions: string[]; before?: unknown } }[];
  values?: { root_module?: { resources?: { type: string; values?: unknown }[] } };
}, savedPlan: boolean) {
  const candidates = savedPlan
    ? (show.resource_changes ?? []).filter(resource => resource.change.actions.includes('delete'))
      .map(resource => ({ type: resource.type, values: resource.change.before }))
    : show.values?.root_module?.resources ?? [];
  for (const resource of candidates) {
    if (resource.type !== 'google_storage_bucket') continue;
    const values = resource.values as BucketDeletionValues | null | undefined;
    if (values?.retention_policy?.some(policy => policy?.is_locked === true)) {
      throw new Error(`The bucket ${values.name ?? ''} has a locked retention policy. Google Cloud does not delete files that are still `
        + 'under retention, so the deletion would stop halfway with part of the files gone. Nothing was deleted. '
        + 'Delete the bucket in the Google Cloud console once every file is past its retention time.');
    }
  }
}
function assertSqlDeletionAllowed(show: {
  resource_changes?: { type: string; change: { actions: string[]; before?: SqlDeletionValues } }[];
  values?: { root_module?: { resources?: { type: string; values?: SqlDeletionValues }[] } };
}, savedPlan: boolean, requireExistingNetwork = false) {
  const changes = show.resource_changes ?? [];
  if (requireExistingNetwork && changes.some(resource =>
    ['google_compute_network', 'google_compute_subnetwork'].includes(resource.type) &&
    resource.change.actions.includes('create'))) {
    throw new Error('Private-only external databases require an existing Soldeck VPC and subnet. Apply managed networking first or enable a public Cloud SQL endpoint.');
  }
  const candidates = savedPlan
    ? changes.filter(resource => resource.change.actions.includes('delete'))
      .map(resource => ({ type: resource.type, values: resource.change.before }))
    : show.values?.root_module?.resources ?? [];
  for (const resource of candidates) {
    if (resource.type !== 'google_sql_database_instance') continue;
    const before = resource.values;
    if (before?.deletion_protection === true || before?.settings?.[0]?.deletion_protection_enabled === true) {
      throw new Error(`Apply database settings with deletion protection disabled before deleting Cloud SQL instance ${before.name}.`);
    }
  }
}

async function publishBundle(
  store: StructuralArtifactStore, prefix: string, environment: OpenTofuEnvironment,
  bucket: string, cwd: string, approvedVariables: Buffer, view: string, metadata: PlanMetadata & { plannedState: StructuralStateVersion | null },
) {
  const files = new Map<string, Buffer>();
  // The lock file included: `init` ran with `-lockfile=readonly`, so it is the module's own.
  for (const file of [...moduleFiles, planFile]) files.set(file, await readFile(join(cwd, file)));
  files.set(approvedVarsFile, approvedVariables);
  files.set(planMetadataFile, artifactJson(metadata));
  files.set(planViewFile, Buffer.from(view));
  const digests: Record<string, string> = {};
  for (const [name, bytes] of files) {
    writtenGeneration(await store.putImmutable(`${prefix}/${name}`, bytes));
    digests[name] = artifactDigest(bytes);
  }
  const manifest = artifactJson({
    planVersion, scope: planScope(environment), stateBucket: bucket, prefix, plannedState: metadata.plannedState, files: digests,
  });
  writtenGeneration(await store.putImmutable(prefix + '/manifest.json', manifest));
  return artifactDigest(manifest);
}

/** Refuses to run a module whose provider lock file is missing (an incomplete copy of Soldeck). */
export async function assertModuleLockFile(moduleDirectory: string) {
  try {
    await readFile(join(moduleDirectory, lockFile));
  } catch {
    throw new Error(`The OpenTofu module has no provider lock file (${lockFile}), so Soldeck cannot check the provider it would download. ` +
      'This copy of Soldeck is incomplete: get the file back with git (git checkout -- infra/opentofu), or download Soldeck again.');
  }
}

function leaseTimestamps(durationMs: number) {
  const now = Date.now();
  return {
    executorHeartbeatAt: new Date(now).toISOString(),
    executorLeaseExpiresAt: new Date(now + durationMs).toISOString(),
  };
}

function startApplyExecutorHeartbeat(
  journal: Awaited<ReturnType<typeof openApplyJournal>>, runId: string, durationMs: number, intervalMs: number,
) {
  const controller = new AbortController();
  const renew = () => journal.write(checkpoint => {
    controller.signal.throwIfAborted();
    if (checkpoint?.runId !== runId || checkpoint.phase !== 'apply_started' || !hasLiveExecutorLease(checkpoint)) {
      throw new Error('The OpenTofu executor lease expired or the checkpoint changed.');
    }
    return { ...checkpoint, ...leaseTimestamps(durationMs) };
  });

  let stopped = false;
  let timer: ReturnType<typeof setTimeout>;
  let renewal: Promise<void> | undefined;
  const schedule = () => {
    timer = setTimeout(() => {
      renewal = renew().then(checkpoint => {
        if (!hasLiveExecutorLease(checkpoint)) throw new Error('The OpenTofu executor lease expired during renewal.');
        if (!stopped) schedule();
      }).catch(error => controller.abort(error));
    }, intervalMs);
    timer.unref();
  };
  schedule();

  return {
    signal: controller.signal,
    renew,
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await renewal;
    },
  };
}

export class GcpOpenTofuStructuralAdapter implements OpenTofuExecutionPort, EnvironmentDestroyPort {
  private readonly accessToken: NonNullable<OpenTofuRunnerOptions['accessToken']>;
  private readonly checkApis?: NonNullable<OpenTofuRunnerOptions['checkApis']>;
  private readonly listMissingApis?: NonNullable<OpenTofuRunnerOptions['listMissingApis']>;
  private readonly readDiskSize?: NonNullable<OpenTofuRunnerOptions['readDatabaseDiskSize']>;
  private readonly readServiceEnv?: ReadServiceEnv;
  private readonly serviceRollout?: ServiceRolloutPort;
  private readonly reconcileIamUser?: NonNullable<OpenTofuRunnerOptions['reconcileIamUser']>;
  private readonly moduleDirectory: string;
  private readonly executorLeaseDurationMs: number;
  private readonly executorHeartbeatIntervalMs: number;
  private readonly stateLocation: StateLocationResolver;

  constructor(private readonly options: OpenTofuRunnerOptions) {
    if (options.stateLocation) {
      this.stateLocation = options.stateLocation;
    } else {
      if (!options.stateBucket) throw new Error('Configure a GCS state bucket for OpenTofu.');
      if (!options.artifactStore) throw new Error('Configure durable storage for OpenTofu plans and checkpoints.');
      this.stateLocation = fixedStateLocation(options.stateBucket, options.artifactStore);
    }
    this.executorLeaseDurationMs = options.executorLeaseDurationMs ?? 120_000;
    this.executorHeartbeatIntervalMs = options.executorHeartbeatIntervalMs ?? 20_000;
    if (!Number.isSafeInteger(this.executorLeaseDurationMs) || this.executorLeaseDurationMs > 2_147_483_647 ||
        !Number.isSafeInteger(this.executorHeartbeatIntervalMs) || this.executorHeartbeatIntervalMs <= 0 ||
        this.executorHeartbeatIntervalMs >= this.executorLeaseDurationMs) {
      throw new Error('Configure a positive executor heartbeat interval shorter than its lease duration.');
    }
    this.accessToken = options.accessToken ?? tofuUserAccessToken;
    this.checkApis = options.checkApis ?? (options.execute ? undefined : checkRequiredGcpApis);
    this.listMissingApis = options.listMissingApis ?? (options.execute ? undefined : readMissingGcpApis);
    this.readDiskSize = options.readDatabaseDiskSize ?? (options.execute ? undefined : readDatabaseDiskSize);
    this.readServiceEnv = options.readServiceEnv ?? (options.execute ? undefined : readLiveServiceEnv);
    this.serviceRollout = options.serviceRollout ?? (options.execute ? undefined : cloudRunRolloutPort());
    this.reconcileIamUser = options.reconcileIamUser;
    this.moduleDirectory = options.moduleDirectory ??
      fileURLToPath(new URL('../../../infra/opentofu/serverless-core/', import.meta.url));
  }

  /** This target's state bucket and artifact store. `create: false` never creates the bucket. */
  private location(target: Target, options?: ResolveStateOptions) {
    return this.stateLocation(target, options);
  }

  private async store(target: Target) {
    return (await this.location(target)).store;
  }

  private async resolveExternalBindings(environment: OpenTofuEnvironment) {
    const identities = environment.externalDatabaseIdentities ?? [];
    if (!identities.length) return [...(environment.externalDatabaseBindings ?? [])].sort((a, b) => a.id.localeCompare(b.id));
    const token = await this.accessToken(environment.projectId);
    const inspect = this.options.inspectExternalDatabase ?? (this.options.execute ? undefined : inspectExternalDatabase);
    if (!inspect) throw new Error('Configure external Cloud SQL inspection.');
    const network = `projects/${environment.projectId}/global/networks/soldeck-${createHash('sha256')
      .update(`${environment.organizationId}/${environment.environmentId}`).digest('hex').slice(0, 20)}`;
    const bindings: ResolvedExternalDatabaseBinding[] = [];
    for (const identity of identities) {
      const details = await inspect(identity, token);
      if (identity.projectId !== environment.projectId || details.region !== identity.region ||
          details.connectionName !== `${identity.projectId}:${identity.region}:${identity.instanceName}` ||
          !/^POSTGRES_(1[3-8])$/.test(details.databaseVersion)) {
        throw new Error(`External database ${identity.instanceName} changed identity or PostgreSQL version. Refresh discovery and re-plan.`);
      }
      const binding = { ...identity, connectionName: details.connectionName,
        iamAuthEnabled: details.settings?.databaseFlags?.some(flag => flag.name === 'cloudsql.iam_authentication' && flag.value === 'on') ?? false };
      if (details.ipAddresses?.some(address => address.type === 'PRIMARY')) {
        if (Buffer.byteLength(`/cloudsql/${binding.connectionName}/.s.PGSQL.5432`) >= 107) {
          throw new Error(`External database ${identity.instanceName} exceeds the PostgreSQL Cloud SQL socket path limit.`);
        }
        bindings.push({ ...binding, connectionMode: 'cloudsql_socket' });
      } else {
        const privateNetwork = details.settings?.ipConfiguration?.privateNetwork?.replace(/^https:\/\/www\.googleapis\.com\/compute\/v1\//, '');
        const privateIp = details.ipAddresses?.find(address => address.type === 'PRIVATE')?.ipAddress;
        if (privateNetwork !== network || !privateIp) {
          throw new Error(`External database ${identity.instanceName} is private-only. Attach it to this Environment's existing Soldeck VPC or enable a public Cloud SQL endpoint.`);
        }
        bindings.push({ ...binding, connectionMode: 'private_tcp', privateIp, privateNetwork });
      }
    }
    return bindings.sort((a, b) => a.id.localeCompare(b.id));
  }

  private async reconcileRoles(target: Target, bindings: readonly RuntimeSqlBinding[], revokeOnly: boolean) {
    if (this.options.reconcileRuntimeIam) {
      await this.options.reconcileRuntimeIam(target, bindings, revokeOnly);
    } else if (!this.options.execute && !this.reconcileIamUser) {
      await reconcileOwnedRuntimeBindings(await this.store(target), target, bindings, { revokeOnly }, this.options.planDirectory);
    }
  }

  async planEnvironment(environment: OpenTofuEnvironment, resources: readonly PlannedResource[]): Promise<OpenTofuPlan> {
    const externalDatabaseBindings = await this.resolveExternalBindings(environment);
    environment = { ...environment, externalDatabaseBindings };
    const nativeName = resources.find(resource => resource.id === environment.resourceId)?.spec.name;
    if (!nativeName && environment.action !== 'destroy') throw new Error('Resource is missing from the desired plan.');
    // Lines the operation log must show for changes made on the way (APIs turned on, state bucket created),
    // or, for a preview that waits for approval, for the changes applying it will make.
    const setupNotes: string[] = [];
    // A preview that waits for approval changes nothing in Google Cloud: it only reads which APIs are
    // off and names them. They are recorded in the saved plan and turned on when it is applied.
    const previewOnly = environment.previewOnly === true;
    let apisToTurnOn: string[] = [];
    if (environment.action !== 'destroy' && (previewOnly ? this.listMissingApis : this.checkApis)) {
      const requiredApis = requiredApisForResources(resources);
      if (requiredApis.length > 0) {
        const token = await this.accessToken(environment.projectId);
        if (previewOnly) {
          apisToTurnOn = [...await this.listMissingApis!(environment.projectId, requiredApis, token)];
          setupNotes.push(...apisToTurnOnNote(environment.projectId, apisToTurnOn));
        } else {
          const turnedOn = await this.checkApis!(environment.projectId, requiredApis, token);
          setupNotes.push(...apisTurnedOnNote(environment.projectId, turnedOn ?? []));
        }
      }
    }
    let location: Awaited<ReturnType<StateLocationResolver>>;
    try {
      location = await this.location(environment, { create: environment.mayCreateRecordsBucket !== false });
    } catch (error) {
      if (!(error instanceof RecordsBucketMissingError)) throw error;
      return { ...recordsBucketSetupPlan(error, apisToTurnOn), outsideChanges: undefined };
    }
    // Live disk sizes: the plan keeps disks that grew on their own, and the cost lines compare at these sizes.
    const liveDiskSizes = new Map<string, number>();
    // With the Cloud SQL Admin API off there is no instance to read; it is turned on when the change is applied.
    if (this.readDiskSize && !apisToTurnOn.includes('sqladmin.googleapis.com') &&
        resources.some(resource => resource.resourceType === 'database')) {
      const token = await this.accessToken(environment.projectId);
      const sizes = liveDiskSizes;
      for (const resource of resources) {
        if (resource.resourceType !== 'database') continue;
        const size = await this.readDiskSize(environment.projectId, String(resource.spec.name), token);
        if (size !== null) sizes.set(resource.id, size);
        for (const replica of resource.spec.readReplicas ?? []) {
          const replicaSize = await this.readDiskSize(environment.projectId, replica.name, token);
          if (replicaSize !== null) sizes.set(`${resource.id}/${replica.name}`, replicaSize);
        }
      }
      resources = preserveDatabaseDiskGrowth(resources, sizes);
    }
    // Variables set outside Soldeck are read first and passed back unchanged (service-env.ts).
    // With the Cloud Run API off there is no service to read.
    if (this.readServiceEnv && !apisToTurnOn.includes('run.googleapis.com') &&
        resources.some(resource => resource.resourceType === 'service')) {
      const token = await this.accessToken(environment.projectId);
      const live = new Map<string, LiveEnvVar[]>();
      for (const resource of resources) {
        if (resource.resourceType !== 'service') continue;
        const variables = await this.readServiceEnv(environment.projectId, environment.region, resource.spec.name, token);
        if (variables) live.set(resource.id, variables);
      }
      resources = keepOutsideServiceEnv(resources, environment.appliedDatabaseWorkloads ?? [], live);
    }
    const { store, bucket, createdNote } = location;
    if (createdNote) setupNotes.push(createdNote);
    const backend = statePrefix(environment);
    await assertInstallMarkerAllows(store, environment, environment.confirmedOverrides);
    return this.run(environment, this.moduleDirectory, resources, async (cwd, run, token) => {
      await assertBackendUnlocked(store, backend);
      const plannedState = await readBackendStateVersion(store, backend);
      let stdout = await run(['plan', '-json', '-input=false', '-lock-timeout=60s', '-out=' + planFile]);
      let view = await run(['show', '-json', planFile]);
      // A service whose plan would only clear its deployed revision's name keeps that name: planned
      // again, it has no change, so Cloud Run makes no new, identical revision.
      const keptNames = revisionNameOnlyServices(parseTofuPlanView(view));
      if (keptNames.size) {
        const variables = JSON.parse(await readFile(join(cwd, varsFile), 'utf8')) as { services?: Record<string, Record<string, unknown>> };
        for (const [key, name] of keptNames) if (variables.services?.[key]) variables.services[key].revision = name;
        await writePrivateFile(join(cwd, varsFile), JSON.stringify(variables));
        stdout = await run(['plan', '-json', '-input=false', '-lock-timeout=60s', '-out=' + planFile]);
        view = await run(['show', '-json', planFile]);
      }
      const approved = parseTofuPlanView(view);
      // Named by what the user called them, also a resource this change deletes (last applied, or as OpenTofu has it).
      const named = [...resources, ...environment.appliedDatabaseWorkloads ?? []];
      const diff = parseOpenTofuPlan(stdout, named, approved);
      const planLines = diff.planOutput.split('\n');
      if (planLines.some(line => line.startsWith('-/+ Replace Database '))) {
        throw new Error('This change would replace a Cloud SQL instance. Existing database data cannot be preserved by replacement.');
      }
      assertNoWorkloadOrBucketReplacement(planLines);
      if (environment.protectionTier === 'protected' &&
          planLines.some(line => line.startsWith('- Delete Database '))) {
        throw new Error(
          'Cannot delete a Cloud SQL instance while this Environment is Protected (deletion protection is enabled). ' +
          'Switch the Environment to Standard, save the database settings to disable deletion protection, and retry.',
        );
      }
      const requiresExistingNetwork = externalDatabaseBindings.some(binding => binding.connectionMode === 'private_tcp');
      assertNoStoppedDatabaseUpdate(approved, nativeName);
      diff.planOutput = collapseInstallLabelOnlyUpdates(diff.planOutput, approved, named);
      // Variables by name, and every setting changed outside Soldeck that this plan undoes or removes:
      // the Service sentences first, then every other attribute of every resource (outside-changes.ts).
      const services = describeServiceChanges(approved, resources, environment.appliedDatabaseWorkloads ?? []);
      const otherOutside = describeOutsideChanges(approved, planNameMap(named, approved), services.covered, services.outsideChanges);
      const outsideChanges = [...services.outsideChanges, ...otherOutside];
      diff.planOutput += [...services.lines, ...otherOutside].map(line => `
${line}`).join('');
      // A Cloud SQL instance is only deleted with a confirmed backup choice; the preview says which.
      diff.planOutput += this.sqlDeletionPreview(plannedSqlDeletions(approved), environment.databaseDeletions);
      await checkStructuralServiceTraffic(approved, environment.projectId, environment.region);
      // A service whose settings change gets a new revision: the preview says what happens to its traffic.
      const serviceRollouts = apisToTurnOn.includes('run.googleapis.com') ? []
        : await planServiceRollouts(approved, environment, this.serviceRollout, token);
      diff.planOutput += serviceRollouts.map(rollout => `
${describeServiceRollout(rollout)}`).join('');
      if (diff.diffSummary.toDestroy > 0 || requiresExistingNetwork ||
          planLines.some(line => /^(- Delete|-\/\+ Replace) Database( |$)/.test(line))) {
        assertSqlDeletionAllowed(approved, true, requiresExistingNetwork);
        assertNoLockedBucketDeletion(approved, true);
      }
      const iamPlan = computeDesiredCloudSqlIamMembers(environment, resources);
      const sqlUsers = computeDesiredRuntimeSqlUsers(environment, resources);
      const instances = new Set(resources.flatMap(resource => resource.resourceType === 'database' ? [resource.spec.name] : []));
      const retainedUsers = computeDesiredRuntimeSqlUsers(environment, environment.appliedDatabaseWorkloads ?? [])
        .filter(previous => instances.has(previous.instanceName) &&
          !sqlUsers.some(user => user.instanceName === previous.instanceName && user.name === previous.name));
      if (retainedUsers.length) {
        diff.planOutput += retainedUsers.map(user => `\nRetain Cloud SQL IAM user ${user.name} on ${user.instanceName}.`).join('');
      }
      // What the change does to the fixed monthly charges, and every database whose storage grows without a limit.
      diff.planOutput += describePlanCosts(environment.appliedDatabaseWorkloads ?? [], resources, environment.region, liveDiskSizes)
        .map(line => `\n${line}`).join('');
      if (setupNotes.length) diff.planOutput += setupNotes.map(note => `\n${note}`).join('');
      const planRef = randomUUID();
      const variables = await readFile(join(cwd, varsFile));
      await assertSavedPlanStateCurrent(store, backend, plannedState);
      await publishBundle(store, structuralPlanKey(environment, planRef), environment,
        bucket, cwd, variables, view, {
        plannedState,
        externalDatabaseBindings,
        desiredRuntimeSqlBindings: computeDesiredRuntimeSqlBindings(environment, resources),
        desiredRuntimeSqlUsers: sqlUsers,
        nativeName: nativeName ?? '',
        desiredCloudSqlIamMembers: iamPlan.desiredMembers,
        allWorkloadMembers: iamPlan.allWorkloadMembers,
        legacyRuntimeMember: iamPlan.legacyMember,
        disks: plannedDiskSizes(approved, variables),
        ...(apisToTurnOn.length ? { apisToTurnOn } : {}),
        ...(serviceRollouts.length ? { serviceRollouts } : {}),
        plannedAt: new Date(this.now()).toISOString(),
      });
      return { planRef, ...diff, ...(outsideChanges.length ? { outsideChanges } : {}) };
    });
  }

  async verifyPlanBundle(environment: OpenTofuEnvironment, planRef: string): Promise<void> {
    const { store, bucket } = await this.location(environment);
    return verifySavedPlanBundle(store, bucket, environment, planRef);
  }

  async reconcileEnvironment(
    environment: OpenTofuEnvironment, planRef: string, { request, actor }: StructuralRecoveryCommand,
  ): Promise<StructuralRecoveryResult> {
    const { store, bucket } = await this.location(environment);
    const prefix = structuralPlanKey(environment, planRef);
    const recovery = await (request.action === 'abandon_for_replan'
      ? openApplyJournal(store, prefix, planRef, environment.changeId).then(journal => ({ ...journal, bundle: null }))
      : loadRecoveryPlanBundle(store, bucket, environment, planRef)
    ).catch(error => {
      throw new StructuralRecoveryConflictError(error instanceof Error ? error.message :
        'The saved plan or apply checkpoint could not be inspected.', { cause: error });
    });
    const { checkpoint, write, bundle } = recovery;
    if (checkpoint?.phase === 'abandoned') {
      const abandonment = checkpoint.abandonment!;
      if (request.action === 'abandon_for_replan' && actor === abandonment.actor &&
          request.evidenceRef === abandonment.evidenceRef) {
        // A retry can finish the database transaction after the tombstone was written.
        return { outcome: 'abandoned', state: abandonment.state };
      }
      throw new StructuralRecoveryConflictError('This saved OpenTofu plan was abandoned. Create a new plan.');
    }

    if (checkpoint && hasLiveExecutorLease(checkpoint)) {
      throw new StructuralRecoveryConflictError('The OpenTofu executor still holds a live lease.');
    }
    const backend = statePrefix(environment);
    const inspect = async () => {
      try {
        await assertBackendUnlocked(store, backend);
        const version = await readBackendStateVersion(store, backend);
        await assertBackendUnlocked(store, backend);
        return version;
      } catch (error) {
        throw new StructuralRecoveryConflictError(error instanceof Error ? error.message :
          'The OpenTofu backend could not be inspected.', { cause: error });
      }
    };
    const state = await inspect();
    const assertUnchanged = async () => {
      if (!sameStateVersion(await inspect(), state)) {
        throw new StructuralRecoveryConflictError('Backend state changed during recovery inspection.');
      }
    };
    const record = async (next: ApplyCheckpoint) => {
      try {
        await write(next);
      } catch (error) {
        if (error instanceof ArtifactConflictError) {
          throw new StructuralRecoveryConflictError('The apply checkpoint changed during recovery.', { cause: error });
        }
        throw error;
      }
    };
    const hasApplyReceipt = checkpoint?.phase === 'applied' ||
      checkpoint?.phase === 'sql_users_reconciled' || checkpoint?.phase === 'complete';

    if (request.action === 'abandon_for_replan') {
      if (hasApplyReceipt) {
        throw new StructuralRecoveryConflictError('The saved plan has an apply receipt. Reverify and resume it.');
      }
      // Legacy executors have no lease or final launch fence to rely on.
      const expiredLease = checkpoint?.executorStatus === 'running' && checkpoint.executorLeaseExpiresAt !== undefined;
      if (checkpoint && !expiredLease && checkpoint.executorStatus !== 'pending' && checkpoint.executorStatus !== 'finished' &&
          !stateHasAdvanced(state, checkpoint.preApplyState)) {
        throw new StructuralRecoveryConflictError('The previous OpenTofu executor may still be starting.');
      }
      await assertUnchanged();
      await record({
        ...(checkpoint ?? {
          changeId: environment.changeId, planDigest: null, runId: randomUUID(), preApplyState: state,
        }),
        phase: 'abandoned',
        abandonment: { actor, evidenceRef: request.evidenceRef, state },
      });
      return { outcome: 'abandoned', state };
    }

    if (!bundle || !checkpoint || !state) {
      throw new StructuralRecoveryConflictError('Reverification requires an apply checkpoint and persisted backend state.');
    }
    const reason = await this.verifyApply(environment, bundle.files, bundle.approved, checkpoint, !hasApplyReceipt);
    if (reason) throw new StructuralRecoveryConflictError(reason);
    await assertUnchanged();
    const applied: ApplyCheckpoint = hasApplyReceipt ? checkpoint : { ...checkpoint, phase: 'applied' };
    if (!hasApplyReceipt) await record(applied);
    const serviceRollouts = await this.reconcileAfterApply(environment, prefix, bundle.metadata, applied, record);
    return { outcome: 'resumed', nativeName: bundle.metadata.nativeName, state, ...(serviceRollouts.length ? { serviceRollouts } : {}) };
  }

  async applyEnvironment(environment: OpenTofuEnvironment, planRef: string): Promise<{ nativeName: string; serviceRollouts?: ServiceRolloutResult[] }> {
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(planRef)) {
      throw new Error('Saved OpenTofu plan is unavailable.');
    }
    const { store, bucket } = await this.location(environment);
    const prefix = structuralPlanKey(environment, planRef);
    const backend = statePrefix(environment);
    const journal = await openApplyJournal(store, prefix, planRef, environment.changeId);
    let current = journal.checkpoint;
    const record = async (next: ApplyCheckpoint) => {
      await journal.write(next);
      current = next;
    };
    const stopRecovery = async (started: ApplyCheckpoint, reason: string): Promise<never> => {
      try {
        await record({ ...started, phase: 'apply_outcome_unknown', recoveryReason: reason });
      } catch {
        throw unknownApply(planRef, reason + ' The recovery checkpoint could not be written.');
      }
      throw unknownApply(planRef, reason);
    };
    if (current?.phase === 'abandoned') {
      throw unknownApply(planRef, 'This saved OpenTofu plan was abandoned. Create a new plan.');
    }
    if (current?.phase === 'apply_outcome_unknown') throw unknownApply(planRef, current.recoveryReason!);
    if (current?.phase === 'apply_started' && hasLiveExecutorLease(current)) {
      throw unknownApply(planRef, 'The OpenTofu executor still holds a live lease.');
    }
    const bundle = await loadSavedPlanBundle(store, prefix, environment, bucket).catch(error => {
      if (current?.phase === 'apply_started') return stopRecovery(current, 'The saved plan bundle could not be verified.');
      if (current) throw unknownApply(planRef, 'The applied plan bundle could not be verified.');
      throw error;
    });
    const { metadata: plan, files, approved, digest } = bundle;
    if (current && current.planDigest !== digest) {
      const reason = 'The durable checkpoint references a different plan digest.';
      if (current.phase === 'apply_started') await stopRecovery(current, reason);
      throw unknownApply(planRef, reason);
    }
    const result = { nativeName: plan.nativeName };
    if (current?.phase === 'complete') return result;
    if (!current) {
      // A primary Cloud SQL instance is deleted by Soldeck itself, with its confirmed backup choice.
      const sqlDeletions = plannedSqlDeletions(approved);
      const sqlChoices = sqlDeletions.primaries.length
        ? requireDeletionChoices(sqlDeletions.primaries, environment.databaseDeletions) : null;
      // Last check before acting: the state marker must not name another install.
      await assertInstallMarkerAllows(store, environment, environment.confirmedOverrides);
      // A preview that waited is applied only while it still describes Google Cloud.
      await this.assertPreviewCurrent(environment, files, approved, plan);
      if (JSON.stringify(await this.resolveExternalBindings(environment)) !== JSON.stringify(plan.externalDatabaseBindings)) {
        throw new Error('External database bindings changed. Re-plan this Environment change before applying.');
      }
      // The APIs the approved preview named ("When you apply this change, Soldeck turns on ..."), and no others.
      if (plan.apisToTurnOn?.length) {
        if (!this.checkApis) throw new Error('This change needs APIs turned on, and this worker cannot turn APIs on.');
        await this.checkApis(environment.projectId, plan.apisToTurnOn, await this.accessToken(environment.projectId));
      }
      await assertSavedPlanStateCurrent(store, backend, plan.plannedState);
      await this.run(environment, files, null, async (_cwd, run, token) => {
        const preApplyState = await assertSavedPlanStateCurrent(store, backend, plan.plannedState);
        await this.revalidateDiskSizes(environment, plan.disks, token);
        await checkStructuralServiceTraffic(approved, environment.projectId, environment.region, token, this.serviceRollout ?? fetch, plan.serviceRollouts ?? []);
        if (this.serviceRollout) await checkKeptRevisionNames(files.get(approvedVarsFile), this.rolloutContext(environment, token));
        // Traffic that follows the latest revision, where the new revision must not get it, is pinned first.
        // OpenTofu writes a service's traffic back as it was planned, so the change is then previewed again.
        const pinned = plan.serviceRollouts?.length ? await pinServicesBeforeApply(plan.serviceRollouts, this.rolloutContext(environment, token)) : [];
        if (pinned.length) {
          throw new PreviewOutdatedError(`${pinned.join(' ')} Nothing else was applied. Soldeck makes a new preview of the change; review it again.`);
        }
        const started: ApplyCheckpoint = {
          phase: 'apply_started', planDigest: digest, changeId: environment.changeId, runId: randomUUID(), preApplyState,
          executorStatus: 'pending',
        };
        const finished: ApplyCheckpoint = { ...started, executorStatus: 'finished' };
        let running: ApplyCheckpoint;
        try {
          await record(started);
          // Abandonment can claim the journal while launch is pending.
          running = { ...started, executorStatus: 'running', ...leaseTimestamps(this.executorLeaseDurationMs) };
          await record(running);
        } catch (error) {
          const reason = error instanceof ArtifactConflictError ? 'Another executor acquired this saved plan.' :
            'The durable apply start could not be acknowledged. ' + (error instanceof Error ? error.message : '');
          throw unknownApply(planRef, reason.trim());
        }
        if (!hasLiveExecutorLease(running)) {
          return stopRecovery(finished, 'The executor lease expired before OpenTofu could start.');
        }
        const heartbeat = startApplyExecutorHeartbeat(
          journal, started.runId, this.executorLeaseDurationMs, this.executorHeartbeatIntervalMs,
        );
        let applied: Promise<string>;
        try {
          await assertSavedPlanStateCurrent(store, backend, preApplyState);
          const launch = await heartbeat.renew();
          heartbeat.signal.throwIfAborted();
          if (!hasLiveExecutorLease(launch)) throw new Error('The executor lease expired before OpenTofu could start.');
          applied = sqlChoices || this.connectionRemovals(approved).length
            ? this.applyAfterSqlDeletion(environment.projectId, run, token, approved, sqlDeletions, sqlChoices ?? new Map(), heartbeat.signal, false)
            : run(['apply', '-auto-approve', '-input=false', '-lock-timeout=60s', planFile], heartbeat.signal);
        } catch (error) {
          await heartbeat.stop();
          const detail = error instanceof Error ? error.message : 'OpenTofu launch preparation failed.';
          return stopRecovery(finished, detail);
        }
        const failure = await applied.then(() => null, error => ({ error }));
        if (failure?.error instanceof CloudSqlDeletionRefusedError) {
          // Cloud SQL refused and the instance still exists: OpenTofu has not run, so this is an ordinary failure.
          await heartbeat.stop();
          await record(finished).catch(() => {});
          throw new Error(failure.error.message, { cause: failure.error });
        }
        // Cloud Scheduler refusing a mutation as busy is retried here, while the lease is still renewed.
        const retry = failure && !heartbeat.signal.aborted && isTransientSchedulerFailure(failure.error)
          ? await this.retryTransientApply(run, approved, heartbeat.signal, failure.error)
          : null;
        await heartbeat.stop();
        if (heartbeat.signal.aborted) {
          return stopRecovery(finished, 'The OpenTofu executor lease could not be renewed.');
        }
        if (retry?.outcome === 'failed') {
          // The last re-read proved what is applied and the backend is consistent: an ordinary, retryable failure.
          await record(finished).catch(() => {});
          throw new Error(retry.message, { cause: failure?.error });
        }
        if (failure) {
          // A non-zero exit can follow provider mutations. Verify it like any interrupted apply.
          const reason = await this.verifyApply(environment, files, approved, started);
          if (reason) {
            const error = retry?.outcome === 'unknown' ? retry.error : failure.error;
            const detail = error instanceof Error ? error.message : 'OpenTofu apply failed.';
            return stopRecovery(finished, detail + ' ' + reason);
          }
        }
        await this.recordApplied(planRef, finished, record);
      });
    } else if (current.phase === 'apply_started') {
      const reason = await this.verifyApply(environment, files, approved, current);
      if (reason) await stopRecovery(current, reason);
      await this.recordApplied(planRef, current, record);
    }

    const serviceRollouts = await this.reconcileAfterApply(environment, prefix, plan, current!, record);
    // Lazy backfill: a successful apply writes (or refreshes) this environment's install marker.
    // Best effort: the apply already succeeded, and the next one tries again.
    await refreshInstallMarker(store, environment).catch(() => {
      console.error('The environment install marker could not be written after a successful apply.');
    });
    return { ...result, ...(serviceRollouts.length ? { serviceRollouts } : {}) };
  }

  private now() {
    return (this.options.now ?? Date.now)();
  }

  /**
   * A saved preview describes Google Cloud as it was when it was made. One that waited (for
   * approval, or behind other work) is checked again before it is applied: OpenTofu reads every
   * resource of the plan from Google Cloud again (a plan into a separate file; the saved plan and
   * Soldeck's records are not touched), and when any of them changed since the preview, nothing is
   * applied. Applying it would undo or remove what was changed, without the preview naming it. A
   * preview older than PREVIEW_MAX_AGE_MS is not applied at all. Either way the change is previewed again.
   */
  private async assertPreviewCurrent(
    environment: OpenTofuEnvironment, files: ReadonlyMap<string, Buffer>, approved: TofuPlanView, plan: PlanMetadata,
  ) {
    const reason = await this.outdatedReason(plan.plannedAt, () => this.run(environment, files, null, async (_cwd, run) => {
      const recheck = 'recheck.tfplan';
      await run(['plan', '-json', '-input=false', '-lock-timeout=60s', '-out=' + recheck]);
      return changedSincePreview(approved, parseTofuPlanView(await run(['show', '-json', recheck])));
    }), 'preview', 'applied');
    if (reason) throw new PreviewOutdatedError(reason);
  }

  /**
   * Why a saved preview no longer describes Google Cloud, or null: it is more than 7 days old (or has
   * no recorded time), or, when older than a minute, `recheck` (a second plan compared with the saved
   * one) names resources that changed since.
   */
  private async outdatedReason(plannedAtText: string | undefined, recheck: () => Promise<string[]>,
    preview: 'preview' | 'destroy preview', done: 'applied' | 'destroyed'): Promise<string | null> {
    const again = preview === 'preview' ? 'Soldeck makes a new preview of the change; review it again.'
      : 'Soldeck makes a new destroy preview; review it again.';
    const plannedAt = plannedAtText === undefined ? Number.NaN : Date.parse(plannedAtText);
    const age = this.now() - plannedAt;
    if (!Number.isFinite(age) || age > PREVIEW_MAX_AGE_MS) {
      return `This ${preview} is more than 7 days old, so Soldeck does not ${preview === 'preview' ? 'apply it' : 'destroy with it'}. Nothing was ${done}. ${again}`;
    }
    if (age <= PREVIEW_RECHECK_AFTER_MS) return null;
    const changed = await recheck();
    return changed.length
      ? `${changed.join(', ')} changed in Google Cloud after the ${preview} was made. Nothing was ${done}. ${again}`
      : null;
  }

  /** Bounded retries of an apply refused by a busy Cloud Scheduler; see `retryTransientApply`. */
  private async retryTransientApply(
    run: RunCommand, approved: TofuPlanView, signal: AbortSignal, firstError: unknown,
  ): Promise<TransientRetryOutcome> {
    const retryPlan = 'transient-retry.tfplan';
    const sleep = this.options.sleep ?? sleepWithSignal;
    return retryTransientApply(approved, firstError, this.options.transientRetryDelaysMs ?? DEFAULT_TRANSIENT_RETRY_DELAYS_MS, {
      readRemaining: async () => {
        await run(['plan', '-json', '-input=false', '-lock-timeout=60s', '-out=' + retryPlan], signal);
        return parseTofuPlanView(await run(['show', '-json', retryPlan], signal));
      },
      applyRemainder: async () => {
        signal.throwIfAborted();
        await run(['apply', '-auto-approve', '-input=false', '-lock-timeout=60s', retryPlan], signal);
      },
      sleep: async ms => {
        await sleep(ms, signal);
        signal.throwIfAborted();
      },
      describe: change => {
        const values = (change.change.before ?? change.change.after ?? {}) as { name?: unknown };
        const name = typeof values.name === 'string' && values.name ? values.name.split('/').pop() : change.address;
        const action = change.change.actions.includes('delete') && change.change.actions.includes('create') ? 'replace'
          : change.change.actions.includes('delete') ? 'delete'
          : change.change.actions.includes('create') ? 'create' : 'update';
        return `${action} ${resourceLabels.get(change.type) ?? change.type} ${name}`;
      },
    });
  }

  private async legacyOwnership(environment: OpenTofuEnvironment, plan: PlanMetadata) {
    const previouslyOwned = await readOwnedCloudSqlIamMembers(await this.store(environment), environment, this.options.planDirectory);
    const ownedBefore = [...new Set([
      ...previouslyOwned, ...plan.allWorkloadMembers, ...plan.desiredCloudSqlIamMembers, plan.legacyRuntimeMember,
    ])].sort();
    return { previouslyOwned, ownedBefore };
  }

  private rolloutContext(environment: OpenTofuEnvironment, token: string): RolloutContext {
    if (!this.serviceRollout) throw new Error('This worker cannot read or move Cloud Run traffic.');
    const sleep = this.options.sleep ?? sleepWithSignal;
    return {
      projectId: environment.projectId, region: environment.region, port: this.serviceRollout, token,
      pausedServices: environment.pausedServices ?? [], sleep: ms => sleep(ms),
      readyTimeoutMs: this.options.rolloutReadyTimeoutMs, pollIntervalMs: this.options.rolloutPollIntervalMs,
    };
  }

  private async reconcileAfterApply(
    environment: OpenTofuEnvironment, prefix: string, plan: PlanMetadata,
    applied: ApplyCheckpoint, record: (next: ApplyCheckpoint) => Promise<void>,
  ): Promise<ServiceRolloutResult[]> {
    if (applied.phase === 'complete') return [];
    let rollouts: ServiceRolloutResult[] = [];
    const store = await this.store(environment);
    try {
      if (applied.phase === 'applied') {
        if (plan.desiredRuntimeSqlUsers.length && (this.options.runtimeSqlUserPort || !this.options.execute)) {
          let sqlToken: string | undefined;
          const port = this.options.runtimeSqlUserPort ?? cloudSqlRuntimeUserPort(async refresh => {
            if (refresh || !sqlToken) sqlToken = await this.accessToken(environment.projectId);
            return sqlToken;
          });
          await reconcileRuntimeSqlUsers(store, prefix, plan.desiredRuntimeSqlUsers, port);
        }
        await record({ ...applied, phase: 'sql_users_reconciled' });
      }
      await this.reconcileRoles(environment, plan.desiredRuntimeSqlBindings, false);
      if (this.reconcileIamUser) {
        const { ownedBefore } = await this.legacyOwnership(environment, plan);
        await writeOwnedCloudSqlIamMembers(store, environment, ownedBefore, this.options.planDirectory);
        await this.reconcileIamUser(environment, plan.desiredCloudSqlIamMembers, ownedBefore);
        await writeOwnedCloudSqlIamMembers(store, environment, plan.desiredCloudSqlIamMembers, this.options.planDirectory);
      }
      // Last: each service whose settings changed gets its traffic like a deploy of the same image.
      if (plan.serviceRollouts?.length && this.serviceRollout) {
        rollouts = await rollOutServiceSettings(plan.serviceRollouts,
          this.rolloutContext(environment, await this.accessToken(environment.projectId)));
      }
      await record({ ...applied, phase: 'complete' });
    } catch (error) {
      // Not retried: the message says where traffic is and how to recover.
      if (error instanceof ServiceRolloutIncompleteError) throw error;
      // OpenTofu already applied the plan: say so, so a failed follow-up step is not read as a failed change.
      const detail = error instanceof Error && error.message ? error.message : 'Cloud SQL runtime reconciliation failed.';
      throw new StructuralApplyReconciliationError(
        `The change was applied in Google Cloud, but a follow-up step did not finish: ${detail} ` +
        'Make the change again to finish; what was already applied is not repeated.', { cause: error });
    }
    return rollouts;
  }

  private async recordApplied(
    planRef: string, started: ApplyCheckpoint, record: (next: ApplyCheckpoint) => Promise<void>,
  ) {
    try {
      await record({ ...started, phase: 'applied' });
    } catch (error) {
      if (error instanceof ArtifactConflictError) throw unknownApply(planRef, 'The apply checkpoint changed before its receipt could be recorded.');
      throw new StructuralApplyReconciliationError('OpenTofu applied the plan, but its durable receipt could not be written.', { cause: error });
    }
  }

  private async revalidateDiskSizes(environment: OpenTofuEnvironment, disks: readonly PlannedDisk[], token: string) {
    if (!this.readDiskSize) return;
    for (const disk of disks) {
      const live = await this.readDiskSize(environment.projectId, disk.name, token);
      if (live === null && disk.isNew) continue;
      if (live === null || !Number.isSafeInteger(live) || live < 10) {
        throw new Error('Could not verify live Cloud SQL disk size for "' + disk.name + '". Re-plan required.');
      }
      if (live > disk.size) {
        throw new Error('Cloud SQL instance "' + disk.name + '" has grown to ' + live +
          ' GB since planning a ' + disk.size + ' GB disk. Re-plan required.');
      }
    }
  }

  private async verifyApply(
    environment: OpenTofuEnvironment, files: ReadonlyMap<string, Buffer>, approved: TofuPlanView, started: ApplyCheckpoint,
    requireAdvancement = true,
  ) {
    return verifyInterruptedApply(await this.store(environment), statePrefix(environment), started, approved, () =>
      this.run(environment, files, null, async (_cwd, run) => {
        const persistedState = JSON.parse(await run(['show', '-json']));
        if (!/^1\.[0-9]+$/.test(persistedState?.format_version)) throw new Error('Invalid backend state view.');
        const verification = 'verify.tfplan';
        const stdout = await run(['plan', '-json', '-input=false', '-lock-timeout=0s', '-detailed-exitcode', '-out=' + verification]);
        const { toAdd, toChange, toDestroy } = parseOpenTofuPlan(stdout).diffSummary;
        if (toAdd || toChange || toDestroy) throw new Error('OpenTofu verification found remaining changes.');
        const verified = parseTofuPlanView(await run(['show', '-json', verification]));
        return { persistedState, refreshedState: verified.prior_state ?? {} };
      }), requireAdvancement);
  }

  private destroyPlanScope(context: Readonly<EnvironmentDestroyContext>): OpenTofuEnvironment {
    return { ...context, changeId: context.teardownId, resourceId: context.teardownId, action: 'destroy' };
  }

  private async destroyRuntimeBindings(context: Readonly<EnvironmentDestroyContext>) {
    if (this.options.execute && !this.options.reconcileRuntimeIam) return [];
    const bindings = await readOwnedRuntimeBindings(await this.store(context), context, this.options.planDirectory);
    return [...new Set(bindings.map(binding => `${binding.role} ${binding.member}`))].sort();
  }

  async planEnvironmentDestroy(context: Readonly<EnvironmentDestroyContext>): Promise<TeardownSavedPlan> {
    context.signal?.throwIfAborted();
    if (context.managedResources.some(resource => resource.resourceType === 'database' && resource.spec.deletionProtection === true)) {
      throw new Error('Apply database settings with deletion protection disabled before tearing down the Environment.');
    }
    const environment = this.destroyPlanScope(context);
    // A destroy preview that waits for approval never creates the records bucket.
    const { store, bucket } = await this.location(context, { create: context.mayCreateRecordsBucket !== false }).catch(error => {
      if (!(error instanceof RecordsBucketMissingError)) throw error;
      throw new Error(`Soldeck has no records bucket in ${error.projectId} yet, so no change in this Environment has reached ` +
        'Google Cloud and there is nothing of Soldeck\'s there to tear down. Delete the Environment instead.');
    });
    const backend = statePrefix(context);
    await assertInstallMarkerAllows(store, context, context.confirmedOverrides);
    return this.run(environment, this.moduleDirectory, [], async (cwd, run) => {
      await assertBackendUnlocked(store, backend);
      const plannedState = await readBackendStateVersion(store, backend);
      await run(['plan', '-destroy', '-input=false', '-lock-timeout=60s', '-out=' + planFile]);
      const view = await run(['show', '-json', planFile]);
      const approved = parseTofuPlanView(view);
      assertSqlDeletionAllowed(approved, true);
      assertNoLockedBucketDeletion(approved, true);
      const changes = (approved.resource_changes ?? []).filter(resource => resource.mode === 'managed');
      if (managedTofuResources(approved.planned_values?.root_module).length ||
          changes.some(resource => !['no-op', 'delete'].includes(resource.change.actions.join(',')))) {
        throw new Error('The saved Environment teardown plan contains a non-destroy operation.');
      }
      const deletions = changes.filter(resource => resource.change.actions.includes('delete'));
      const sqlPreview = this.sqlDeletionPreview(plannedSqlDeletions(approved), context.databaseDeletions);
      const iamMembers = await this.destroyIamMembers(context);
      const runtimeBindings = await this.destroyRuntimeBindings(context);
      const preview = [
        `Saved destroy plan for Environment "${context.environmentName}"`,
        'Supporting infrastructure is included. Managed Cloud Storage buckets can be emptied and deleted (force_destroy = true).',
        ...deletions.map(resource => `- Delete ${resource.address}${resource.type === 'google_storage_bucket'
          ? ` (force_destroy = ${String(resource.change.before?.force_destroy ?? 'unknown')})` : ''}`),
        'IAM cleanup revokes Environment-owned runtime Cloud SQL bindings, including deleted principals.',
        ...runtimeBindings.map(binding => `- Revoke ${binding}`),
        ...(this.reconcileIamUser ? iamMembers.map(member => `- Check Cloud SQL instance-user binding for ${member}`) : []),
      ].join('\n') + sqlPreview;
      const planRef = randomUUID();
      const prefix = structuralPlanKey(environment, planRef);
      const variables = await readFile(join(cwd, varsFile));
      await assertSavedPlanStateCurrent(store, backend, plannedState);
      const planDigest = await publishBundle(store, prefix, environment, bucket, cwd, variables, view, {
        plannedState, nativeName: context.environmentName, externalDatabaseBindings: [],
        desiredRuntimeSqlBindings: [], desiredRuntimeSqlUsers: [], desiredCloudSqlIamMembers: [],
        allWorkloadMembers: [], legacyRuntimeMember: '', disks: [], teardown: { preview, iamMembers, runtimeBindings },
        plannedAt: new Date(this.now()).toISOString(),
      });
      const bundle = await loadSavedPlanBundle(store, prefix, environment, bucket);
      if (bundle.digest !== planDigest) throw new Error('Saved destroy plan failed integrity verification.');
      return { planRef, planDigest, preview };
    }, context.signal);
  }

  private async loadDestroyPlan(context: Readonly<EnvironmentDestroyContext>, plan: TeardownPlan) {
    context.signal?.throwIfAborted();
    const environment = this.destroyPlanScope(context);
    const { store, bucket } = await this.location(context);
    const result = await loadRecoveryPlanBundle(store, bucket, environment, plan.planRef);
    const scope = result.bundle.metadata.teardown;
    if (result.bundle.digest !== plan.planDigest || !scope) {
      throw new Error('Saved destroy plan failed integrity verification.');
    }
    return { ...result, scope, environment };
  }

  async verifyEnvironmentDestroyPlan(context: Readonly<EnvironmentDestroyContext>, plan: TeardownPlan) {
    const saved = await this.loadDestroyPlan(context, plan);
    if (saved.checkpoint) throw new Error('Destruction already started with this saved plan. Recovery is required.');
    await assertSavedPlanStateCurrent(await this.store(context), statePrefix(context), saved.bundle.metadata.plannedState);
    // A destroy preview that waited is checked against Google Cloud first, as a change is (see assertPreviewCurrent).
    const reason = await this.outdatedReason(saved.bundle.metadata.plannedAt, async () =>
      this.run(saved.environment, saved.bundle.files, null, async (_cwd, run) => {
        const recheck = 'recheck.tfplan';
        await run(['plan', '-destroy', '-input=false', '-lock-timeout=60s', '-out=' + recheck]);
        return changedSincePreview(saved.bundle.approved, parseTofuPlanView(await run(['show', '-json', recheck])));
      }, context.signal), 'destroy preview', 'destroyed');
    if (reason) throw new PreviewOutdatedError(reason);
  }

  private async applyDestroyPlan(context: Readonly<EnvironmentDestroyContext>, plan: TeardownPlan) {
    const store = await this.store(context);
    await assertInstallMarkerAllows(store, context, context.confirmedOverrides);
    const backend = statePrefix(context);
    const saved = await this.loadDestroyPlan(context, plan);
    if (saved.checkpoint) throw new Error('Destruction already started with this saved plan. Recovery is required.');
    const sqlDeletions = plannedSqlDeletions(saved.bundle.approved);
    const sqlChoices = sqlDeletions.primaries.length
      ? requireDeletionChoices(sqlDeletions.primaries, context.databaseDeletions) : null;
    await assertSavedPlanStateCurrent(store, backend, saved.bundle.metadata.plannedState);
    await this.run(saved.environment, saved.bundle.files, null, async (_cwd, run, token) => {
      await this.assertDestroyIamScope(context, saved.scope);
      const preApplyState = await assertSavedPlanStateCurrent(store, backend, saved.bundle.metadata.plannedState);
      context.signal?.throwIfAborted();
      const started: ApplyCheckpoint = {
        phase: 'apply_started', planDigest: plan.planDigest, changeId: context.teardownId, runId: randomUUID(),
        preApplyState, executorStatus: 'running', ...leaseTimestamps(this.executorLeaseDurationMs),
      };
      await saved.write(started);
      const heartbeat = startApplyExecutorHeartbeat(saved, started.runId, this.executorLeaseDurationMs, this.executorHeartbeatIntervalMs);
      const signal = context.signal ? AbortSignal.any([context.signal, heartbeat.signal]) : heartbeat.signal;
      const finished: ApplyCheckpoint = { ...started, executorStatus: 'finished' };
      try {
        await assertSavedPlanStateCurrent(store, backend, preApplyState);
        signal.throwIfAborted();
        await this.reconcileRoles(context, [], true);
        signal.throwIfAborted();
        if (this.reconcileIamUser && saved.scope.iamMembers.length) {
          await writeOwnedCloudSqlIamMembers(store, context, saved.scope.iamMembers, this.options.planDirectory);
          signal.throwIfAborted();
          await this.reconcileIamUser(context, [], saved.scope.iamMembers, { revokeOnly: true });
        }
        await assertSavedPlanStateCurrent(store, backend, preApplyState);
        const launch = await heartbeat.renew();
        signal.throwIfAborted();
        if (!hasLiveExecutorLease(launch)) throw new Error('The executor lease expired before OpenTofu could start.');
        if (sqlChoices || this.connectionRemovals(saved.bundle.approved).length) {
          await this.applyAfterSqlDeletion(context.projectId, run, token, saved.bundle.approved, sqlDeletions, sqlChoices ?? new Map(), signal, true);
        } else {
          await run(['apply', '-input=false', '-lock-timeout=60s', planFile], signal);
        }
        signal.throwIfAborted();
      } catch (error) {
        await heartbeat.stop();
        await saved.write({ ...finished, phase: 'apply_outcome_unknown',
          recoveryReason: error instanceof Error ? error.message : 'OpenTofu destroy apply did not complete.' });
        throw error;
      } finally {
        await heartbeat.stop();
      }
      signal.throwIfAborted();
      await this.recordApplied(plan.planRef, finished, async checkpoint => { await saved.write(checkpoint); });
      await this.finishDestroyIam(context, saved.scope.iamMembers);
      await saved.write({ ...finished, phase: 'complete' });
    }, context.signal);
    return this.destroyResult(context);
  }

  async reconcileEnvironmentDestroy(context: Readonly<EnvironmentDestroyContext>, plan: TeardownPlan) {
    const recovery = (reason: string) => ({ outcome: 'recovery_required' as const, reason });
    const saved = await this.loadDestroyPlan(context, plan).catch(error => {
      context.signal?.throwIfAborted();
      return recovery(error instanceof Error ? error.message : 'The saved destroy plan could not be verified.');
    });
    if ('outcome' in saved) return saved;
    const checkpoint = saved.checkpoint;
    if (!checkpoint || hasLiveExecutorLease(checkpoint)) {
      return recovery('A finished executor could not be established for this destroy plan.');
    }
    const hasReceipt = checkpoint.phase === 'applied' || checkpoint.phase === 'complete';
    const reason = await verifyInterruptedApply(await this.store(context), statePrefix(context), checkpoint,
      saved.bundle.approved, () => this.run(saved.environment, saved.bundle.files, null, async (_cwd, run) => {
        const persistedState = JSON.parse(await run(['show', '-json']));
        if (!/^1\.[0-9]+$/.test(persistedState?.format_version)) throw new Error('Invalid backend state view.');
        const verification = 'verify-destroy.tfplan';
        await run(['plan', '-destroy', '-input=false', '-lock-timeout=0s', '-detailed-exitcode', '-out=' + verification]);
        const verified = parseTofuPlanView(await run(['show', '-json', verification]));
        if (verified.resource_changes?.some(resource => resource.mode === 'managed' && resource.change.actions.join(',') !== 'no-op')) {
          throw new Error('OpenTofu verification found resources remaining.');
        }
        return { persistedState, refreshedState: verified.prior_state ?? {} };
      }, context.signal), !hasReceipt, hasReceipt);
    context.signal?.throwIfAborted();
    if (reason) return recovery(reason);
    if (checkpoint.phase !== 'complete') {
      await this.assertDestroyIamScope(context, saved.scope, true);
      await this.finishDestroyIam(context, saved.scope.iamMembers);
      await saved.write({ ...checkpoint, executorStatus: 'finished', phase: 'complete' });
    }
    return { outcome: 'applied' as const };
  }

  private async assertDestroyIamScope(
    context: Readonly<EnvironmentDestroyContext>, scope: NonNullable<PlanMetadata['teardown']>, allowRevoked = false,
  ) {
    const matches = (current: string[], approved: string[]) =>
      current.every(entry => approved.includes(entry)) && (allowRevoked || current.length === approved.length);
    if (!matches(await this.destroyIamMembers(context), scope.iamMembers) ||
        !matches(await this.destroyRuntimeBindings(context), scope.runtimeBindings)) {
      throw new Error('Environment IAM cleanup scope changed since planning. Create a fresh plan.');
    }
  }

  private async finishDestroyIam(context: Readonly<EnvironmentDestroyContext>, ownedToRevoke: string[]) {
    context.signal?.throwIfAborted();
    await this.reconcileRoles(context, [], false);
    if (this.reconcileIamUser) {
      await this.reconcileIamUser(context, [], ownedToRevoke);
      await writeOwnedCloudSqlIamMembers(await this.store(context), context, [], this.options.planDirectory);
    }
  }

  private async destroyIamMembers(context: Readonly<EnvironmentDestroyContext>) {
    const store = await this.store(context);
    const previouslyOwned = this.reconcileIamUser
      ? await readOwnedCloudSqlIamMembers(store, context, this.options.planDirectory)
      : [];
    const fromContext = context.managedResources
      .filter(r => r.resourceType === 'service' || r.resourceType === 'job')
      .map(r => `serviceAccount:${workloadRuntimeServiceAccountEmail(
        context.organizationId,
        context.environmentId,
        r.resourceType as 'service' | 'job',
        r.id,
        context.projectId,
      )}`);
    const legacyMember = `serviceAccount:${legacyEnvironmentRuntimeServiceAccountEmail(
      context.organizationId,
      context.environmentId,
      context.projectId,
    )}`;
    return [...new Set([...previouslyOwned, ...fromContext, legacyMember])].sort();
  }

  async destroyEnvironment(context: Readonly<EnvironmentDestroyContext>, plan?: TeardownPlan) {
    if (plan) return this.applyDestroyPlan(context, plan);
    context.signal?.throwIfAborted();
    if (context.managedResources.some(resource => resource.resourceType === 'database' && resource.spec.deletionProtection === true)) {
      throw new Error('Apply database settings with deletion protection disabled before tearing down the Environment.');
    }
    const store = await this.store(context);
    await assertInstallMarkerAllows(store, context, context.confirmedOverrides);
    const ownedToRevoke = await this.destroyIamMembers(context);
    // Retain owned members durably and revoke active/deleted bindings BEFORE destroying SAs.
    await this.run(context, this.moduleDirectory, [], async (_cwd, run, token) => {
      const state = await run(['show', '-json']);
      if (state.trim() || !this.options.execute) {
        assertSqlDeletionAllowed(JSON.parse(state), false);
        assertNoLockedBucketDeletion(JSON.parse(state), false);
      }
      const sqlInstances = state.trim() ? stateSqlInstances(JSON.parse(state)) : { primaries: [], replicas: [] };
      const sqlChoices = sqlInstances.primaries.length
        ? requireDeletionChoices(sqlInstances.primaries, context.databaseDeletions) : null;
      await this.reconcileRoles(context, [], true);
      if (this.reconcileIamUser && ownedToRevoke.length > 0) {
        await writeOwnedCloudSqlIamMembers(store, context, ownedToRevoke, this.options.planDirectory);
        await this.reconcileIamUser(context, [], ownedToRevoke, { revokeOnly: true });
      }
      context.signal?.throwIfAborted();
      if (sqlChoices) {
        // `tofu destroy` refreshes first, so it finds these instances gone and destroys the rest.
        await deleteCloudSqlInstances({
          projectId: context.projectId, deletions: sqlInstances, choices: sqlChoices, http: this.cloudSqlClient(token),
          signal: context.signal, sleep: this.options.sleep, pollIntervalMs: this.options.cloudSqlPollIntervalMs,
        });
      }
      // Google refuses to delete a private service connection for a while after its database is gone.
      const networks = state.trim() && this.canCallGoogleDirectly() ? stateConnectionNetworks(JSON.parse(state)) : [];
      if (networks.length) {
        await removeServiceNetworkingPeerings({
          projectId: context.projectId, networks, http: this.cloudSqlClient(token), signal: context.signal,
          sleep: this.options.sleep, pollIntervalMs: this.options.cloudSqlPollIntervalMs,
        });
      }
      await run(['destroy', '-auto-approve', '-input=false', '-lock-timeout=60s']);
    }, context.signal);
    context.signal?.throwIfAborted();
    if (this.reconcileIamUser) {
      // Verify and revoke any remaining active or deleted-principal bindings before clearing the ledger.
      await this.reconcileIamUser(context, [], ownedToRevoke);
      await writeOwnedCloudSqlIamMembers(store, context, [], this.options.planDirectory);
    }
    return this.destroyResult(context);
  }

  /** False only for a runner with an injected executor and no Google client (unit tests of the OpenTofu calls). */
  private canCallGoogleDirectly() {
    return Boolean(this.options.cloudSqlHttp) || !this.options.execute;
  }

  /** Networks whose private service connection this change deletes (see service-networking-peering.ts). */
  private connectionRemovals(approved: TofuPlanView): string[] {
    return this.canCallGoogleDirectly() ? plannedConnectionDeletions(approved) : [];
  }

  private cloudSqlClient(token: string): CloudSqlHttp {
    if (this.options.cloudSqlHttp) return this.options.cloudSqlHttp(token);
    if (this.options.execute) throw new Error('Configure a Cloud SQL client to delete Cloud SQL instances.');
    return fetchCloudSqlHttp(token);
  }

  /** Plan preview lines saying what happens to each deleted primary's data; refuses one without a choice. */
  private sqlDeletionPreview(deletions: PlannedSqlDeletions, choices: OpenTofuEnvironment['databaseDeletions']) {
    if (!deletions.primaries.length) return '';
    const confirmed = requireDeletionChoices(deletions.primaries, choices);
    return deletions.primaries.map(primary => '\n' + describeDeletionBackup(primary.name, confirmed.get(primary.name)!)).join('');
  }

  /**
   * Deletes the planned Cloud SQL instances with their final backups (Cloud SQL cannot be asked for
   * one through OpenTofu, see cloud-sql-instance-deletion.ts), removes the private service connection
   * the change deletes (service-networking-peering.ts), then re-plans: the refresh finds the
   * instances gone, and every change still pending must be one the operator approved, on the same
   * address with the same action. Only then is that remainder applied.
   */
  private async applyAfterSqlDeletion(
    projectId: string, run: RunCommand, token: string, approved: TofuPlanView,
    deletions: PlannedSqlDeletions, choices: ReadonlyMap<string, DatabaseDeletionBackup>, signal: AbortSignal, destroy: boolean,
  ) {
    const logs = await deleteCloudSqlInstances({
      projectId, deletions, choices, http: this.cloudSqlClient(token), signal,
      sleep: this.options.sleep, pollIntervalMs: this.options.cloudSqlPollIntervalMs,
    });
    // Google refuses to delete a private service connection for a while after its database is gone
    // ("Producer services ... are still using this connection"). Removing our side of the peering is
    // accepted at once; the re-plan below then finds the connection gone and deletes the network.
    const networks = this.connectionRemovals(approved);
    if (networks.length) {
      logs.push(...await removeServiceNetworkingPeerings({
        projectId, networks, http: this.cloudSqlClient(token), signal,
        sleep: this.options.sleep, pollIntervalMs: this.options.cloudSqlPollIntervalMs,
      }));
    }
    const remainder = 'after-sql-delete.tfplan';
    await run(['plan', ...(destroy ? ['-destroy'] : []), '-json', '-input=false', '-lock-timeout=60s', '-out=' + remainder], signal);
    const remaining = pendingChanges(parseTofuPlanView(await run(['show', '-json', remainder], signal)));
    if (!remainderWithinApproved(approved, remaining)) {
      throw new Error('After deleting the Cloud SQL instance, the rest of the change no longer matches what was approved. ' +
        'Nothing else was changed. Review the project and make the change again.');
    }
    if (remaining.length) await run(['apply', '-input=false', '-lock-timeout=60s', remainder], signal);
    return logs.join('\n');
  }

  private destroyResult(context: Readonly<EnvironmentDestroyContext>) {
    const destroyedResourceIds = context.managedResources.map(({ id }) => id);
    return {
      destroyedResourceIds,
      output: `OpenTofu destroy completed for Environment "${context.environmentName}".`,
    };
  }

  private async run<T>(
    target: Target,
    source: string | ReadonlyMap<string, Buffer>,
    resources: readonly PlannedResource[] | null,
    operation: (cwd: string, run: RunCommand, token: string) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const prefix = statePrefix(target);
    const { bucket, store } = await this.location(target, { create: target.mayCreateRecordsBucket !== false });
    const cwd = await createPrivateWorkFolder(this.options.workDirectory, 'soldeck-tofu-');
    try {
      if (typeof source === 'string') {
        await assertModuleLockFile(source);
        await Promise.all(moduleFiles.map(file => copyPrivateFile(join(source, file), join(cwd, file))));
        await writePrivateFile(join(cwd, varsFile), JSON.stringify(buildOpenTofuVariables(target, resources!)));
      } else {
        for (const file of [...moduleFiles, planFile, approvedVarsFile]) {
          const bytes = source.get(file);
          if (bytes) await writePrivateFile(join(cwd, file === approvedVarsFile ? varsFile : file), bytes);
        }
        // The saved plan is applied with exactly the lock file it was made with: OpenTofu refuses a
        // plan in a folder whose lock names more or fewer hashes. The plan file holds that lock file
        // itself (a bundle saved by an older Soldeck may have none of its own). Only a plan without
        // one falls back to the bundle's, then to the module's committed lock file.
        const planned = lockFileOfPlan(source.get(planFile) ?? Buffer.alloc(0)) ?? source.get(lockFile);
        if (planned) {
          await writePrivateFile(join(cwd, lockFile), planned);
        } else {
          await assertModuleLockFile(this.moduleDirectory);
          await copyPrivateFile(join(this.moduleDirectory, lockFile), join(cwd, lockFile));
        }
      }
      const run = await initTofuSession({
        cwd,
        bucket,
        prefix,
        // Only providers whose hashes the lock file names are installed; `init` never changes it.
        readonlyLockfile: true,
        execute: this.options.execute,
        describeCredentials: this.options.describeCredentials,
        accessToken: () => this.accessToken(target.projectId),
        signal,
        // Soldeck takes OpenTofu's lock on the records itself, so a stopped command never leaves it behind.
        stateLock: store.remove ? store as TofuStateLockStore : null,
      });
      const token = await this.accessToken(target.projectId);
      return await operation(cwd, run, token);
    } finally {
      await removeWorkFolder(cwd);
    }
  }
}
