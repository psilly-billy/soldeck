// The OpenTofu runner's settings and the part of the runner that plan, apply and destroy share: where a
// target's records are, its external databases, its runtime roles and the Cloud SQL deletions.
import { type ServiceRolloutPort, cloudRunRolloutPort } from '@soldeck/gcp/structural-service-traffic';
import {
  type OpenTofuEnvironment,
  type TeardownSavedPlan,
  type EnvironmentDestroyContext,
  type PlannedResource,
  type ResolvedExternalDatabaseBinding,
  StructuralApplyReconciliationError,
  bindableExternalDatabaseVersion, databaseEngineLabel, engineOfDatabaseVersion, iamAuthenticationFlag,
  PREVIEW_MAX_AGE_MS,
} from '@soldeck/core';
import { type ReadServiceEnv, readLiveServiceEnv } from './service-env';
import { type ReadBucketLifecycle, readLiveBucketLifecycle } from './bucket-lifecycle-read';
import { type TofuExecutor, type TofuRunCommand, type TofuSessionOptions, tofuUserAccessToken } from './tofu-command';
import {
  type RuntimeSqlBinding,
  type ReconcileRuntimeCloudSqlIamOptions,
  reconcileOwnedRuntimeBindings,
} from '@soldeck/gcp/runtime-iam-reconciler';
import type { RuntimeSqlUserPort } from '@soldeck/gcp/runtime-sql-user-reconciler';
import { type StructuralArtifactStore, ArtifactConflictError } from '@soldeck/gcp/structural-artifact-store';
import { type StateLocationResolver, type ResolveStateOptions, fixedStateLocation } from './state-location';
import {
  type CloudSqlHttp,
  type PlannedSqlDeletions,
  deleteCloudSqlInstances,
  fetchCloudSqlHttp,
  requireDeletionChoices,
} from './cloud-sql-instance-deletion';
import {
  inspectExternalDatabase,
  checkRequiredGcpApis,
  readCreationTime,
  readDatabaseDiskSize,
  readMissingGcpApis,
} from './opentofu-google-apis';
import { countTeardownBucketFiles } from './teardown-preview';
import {
  type ApplyCheckpoint,
  type TofuPlanView,
  parseTofuPlanView,
  unknownApply,
} from '@soldeck/gcp/structural-apply-recovery';
import {
  type DatabaseDeletionBackup,
  describeDeletionBackup,
} from '../../../packages/core/src/database-deletion';
import { protectedSqlDeletions } from './opentofu-plan-checks';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  pendingChanges,
  remainderWithinApproved,
} from './structural-transient-retry';
import {
  plannedConnectionDeletions,
  removeServiceNetworkingPeerings,
} from './service-networking-peering';

export type TeardownPlan = Readonly<Pick<TeardownSavedPlan, 'planRef' | 'planDigest'>>;

export type Target = Pick<OpenTofuEnvironment, 'organizationId' | 'environmentId' | 'projectId' | 'region' | 'protectionTier' | 'externalDatabaseBindings' | 'cloudTargetId'
  | 'installId' | 'ownPreviousInstallIds' | 'instance' | 'mayCreateRecordsBucket' | 'environmentLabel'>;
type Command = TofuExecutor;
export type RunCommand = TofuRunCommand;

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
   * Google's creation time of a Cloud SQL instance or a network, which OpenTofu does not show (see
   * opentofu-lost-creates.ts). Default: the Google API as the signed-in account; without one (an
   * injected executor and no reader), such a resource is never taken into the records.
   */
  readCreationTime?: (kind: 'sql_instance' | 'network', projectId: string, name: string, accessToken: string) => Promise<string | null>;
  /**
   * Counts the files (versions included) of buckets a change deletes, for its preview; a bucket that
   * could not be listed is left out. Default: Cloud Storage as the signed-in account (none with an
   * injected executor).
   */
  countBucketFiles?: (projectId: string, accessToken: string, bucketNames: readonly string[]) => Promise<ReadonlyMap<string, { count: number; more: boolean }>>;
  /**
   * Reads a live service's variables before planning, so variables set outside Soldeck are kept
   * (see service-env.ts). Default: Cloud Run as the signed-in account; tests inject one.
   */
  readServiceEnv?: ReadServiceEnv;
  /** Reads a bucket's lifecycle rules from Cloud Storage, to settle the zero conditions of kept rules (outside-settings.ts). */
  readBucketLifecycle?: ReadBucketLifecycle;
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

export abstract class OpenTofuRunnerBase {
  protected readonly accessToken: NonNullable<OpenTofuRunnerOptions['accessToken']>;
  protected readonly checkApis?: NonNullable<OpenTofuRunnerOptions['checkApis']>;
  protected readonly listMissingApis?: NonNullable<OpenTofuRunnerOptions['listMissingApis']>;
  protected readonly readDiskSize?: NonNullable<OpenTofuRunnerOptions['readDatabaseDiskSize']>;
  protected readonly readCreationTime?: NonNullable<OpenTofuRunnerOptions['readCreationTime']>;
  protected readonly countBucketFiles?: NonNullable<OpenTofuRunnerOptions['countBucketFiles']>;
  protected readonly readServiceEnv?: ReadServiceEnv;
  protected readonly readBucketLifecycle?: ReadBucketLifecycle;
  protected readonly serviceRollout?: ServiceRolloutPort;
  protected readonly reconcileIamUser?: NonNullable<OpenTofuRunnerOptions['reconcileIamUser']>;
  protected readonly moduleDirectory: string;
  protected readonly executorLeaseDurationMs: number;
  protected readonly executorHeartbeatIntervalMs: number;
  private readonly stateLocation: StateLocationResolver;

  constructor(protected readonly options: OpenTofuRunnerOptions) {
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
    this.readCreationTime = options.readCreationTime ?? (options.execute ? undefined : readCreationTime);
    this.countBucketFiles = options.countBucketFiles ?? (options.execute ? undefined
      : (projectId, token, names) => countTeardownBucketFiles(projectId, token, names));
    this.readServiceEnv = options.readServiceEnv ?? (options.execute ? undefined : readLiveServiceEnv);
    this.readBucketLifecycle = options.readBucketLifecycle ?? (options.execute ? undefined : readLiveBucketLifecycle);
    this.serviceRollout = options.serviceRollout ?? (options.execute ? undefined : cloudRunRolloutPort());
    this.reconcileIamUser = options.reconcileIamUser;
    this.moduleDirectory = options.moduleDirectory ??
      fileURLToPath(new URL('../../../infra/opentofu/serverless-core/', import.meta.url));
  }

  /** This target's state bucket and artifact store. `create: false` never creates the bucket. */
  protected location(target: Target, options?: ResolveStateOptions) {
    return this.stateLocation(target, options);
  }

  protected async store(target: Target) {
    return (await this.location(target)).store;
  }

  protected async resolveExternalBindings(environment: OpenTofuEnvironment) {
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
          !bindableExternalDatabaseVersion(details.databaseVersion)) {
        throw new Error(`External database ${identity.instanceName} changed identity or database version. Refresh discovery and re-plan.`);
      }
      const engine = engineOfDatabaseVersion(details.databaseVersion) ?? 'postgres';
      const flag = iamAuthenticationFlag(engine);
      const binding = { ...identity, connectionName: details.connectionName,
        // Only MySQL carries its version, so a PostgreSQL binding (and the saved plan) stays as it was.
        ...(engine === 'mysql' ? { databaseVersion: details.databaseVersion } : {}),
        iamAuthEnabled: details.settings?.databaseFlags?.some(candidate => candidate.name === flag && candidate.value === 'on') ?? false };
      if (details.ipAddresses?.some(address => address.type === 'PRIMARY')) {
        // PostgreSQL's socket is a file inside the connection's folder; MySQL's is the connection path itself.
        const socket = engine === 'mysql' ? `/cloudsql/${binding.connectionName}` : `/cloudsql/${binding.connectionName}/.s.PGSQL.5432`;
        if (Buffer.byteLength(socket) >= 107) {
          throw new Error(`External database ${identity.instanceName} exceeds the ${databaseEngineLabel(engine)} Cloud SQL socket path limit.`);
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

  protected async reconcileRoles(target: Target, bindings: readonly RuntimeSqlBinding[], revokeOnly: boolean) {
    if (this.options.reconcileRuntimeIam) {
      await this.options.reconcileRuntimeIam(target, bindings, revokeOnly);
    } else if (!this.options.execute && !this.reconcileIamUser) {
      await reconcileOwnedRuntimeBindings(await this.store(target), target, bindings, { revokeOnly });
    }
  }

  protected now() {
    return (this.options.now ?? Date.now)();
  }

  /** False only for a runner with an injected executor and no Google client (unit tests of the OpenTofu calls). */
  protected canCallGoogleDirectly() {
    return Boolean(this.options.cloudSqlHttp) || !this.options.execute;
  }

  /** Networks whose private service connection this change deletes (see service-networking-peering.ts). */
  protected connectionRemovals(approved: TofuPlanView): string[] {
    return this.canCallGoogleDirectly() ? plannedConnectionDeletions(approved) : [];
  }

  protected cloudSqlClient(token: string): CloudSqlHttp {
    if (this.options.cloudSqlHttp) return this.options.cloudSqlHttp(token);
    if (this.options.execute) throw new Error('Configure a Cloud SQL client to delete Cloud SQL instances.');
    return fetchCloudSqlHttp(token);
  }

  /** Plan preview lines saying what happens to each deleted primary's data; refuses one without a choice. */
  protected sqlDeletionPreview(deletions: PlannedSqlDeletions, choices: OpenTofuEnvironment['databaseDeletions']) {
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
  protected async applyAfterSqlDeletion(
    projectId: string, run: RunCommand, token: string, approved: TofuPlanView,
    deletions: PlannedSqlDeletions, choices: ReadonlyMap<string, DatabaseDeletionBackup>, signal: AbortSignal, destroy: boolean,
    /** Protected primaries the approved plan deletes (allowed only for ones Soldeck never applied, see opentofu-plan-checks.ts). */
    unprotect: ReadonlySet<string> = protectedSqlDeletions(approved),
  ) {
    const logs = await deleteCloudSqlInstances({
      projectId, deletions, choices, http: this.cloudSqlClient(token), signal, unprotect,
      sleep: this.options.sleep, pollIntervalMs: this.options.cloudSqlPollIntervalMs,
    });
    // Google refuses to delete a private service connection for a while after its database is gone
    // ("Producer services ... are still using this connection"). Removing our side of the peering is
    // accepted at once; the re-plan below then finds the connection gone and deletes its address
    // range (and in a teardown the network: an ordinary change keeps it, keep_private_network).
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

  protected destroyResult(context: Readonly<EnvironmentDestroyContext>) {
    const destroyedResourceIds = context.managedResources.map(({ id }) => id);
    return {
      destroyedResourceIds,
      output: `OpenTofu destroy completed for Environment "${context.environmentName}".`,
    };
  }

  /**
   * Why a saved preview no longer describes Google Cloud, or null: it is more than 7 days old (or has
   * no recorded time), or, when older than a minute, `recheck` (a second plan compared with the saved
   * one) names resources that changed since. A preview made without reading (`unread`: the APIs that
   * were off, now turned on) is always checked, whatever its age, and its reason says so.
   */
  protected async outdatedReason(plannedAtText: string | undefined, recheck: () => Promise<string[]>,
    preview: 'preview' | 'destroy preview', done: 'applied' | 'destroyed',
    unread: readonly string[] = []): Promise<string | null> {
    const again = preview === 'preview' ? 'Soldeck makes a new preview of the change; review it again.'
      : 'Soldeck makes a new destroy preview; review it again.';
    const plannedAt = plannedAtText === undefined ? Number.NaN : Date.parse(plannedAtText);
    const age = this.now() - plannedAt;
    if (!Number.isFinite(age) || age > PREVIEW_MAX_AGE_MS) {
      return `This ${preview} is more than 7 days old, so Soldeck does not ${preview === 'preview' ? 'apply it' : 'destroy with it'}. Nothing was ${done}. ${again}`;
    }
    if (!unread.length && age <= PREVIEW_RECHECK_AFTER_MS) return null;
    const changed = await recheck();
    if (!changed.length) return null;
    if (unread.length) {
      const apis = unread.join(', ');
      return `The ${preview} was made without reading the current settings, because ${apis} ${unread.length === 1 ? 'was' : 'were'} off. ` +
        `Soldeck turned ${unread.length === 1 ? 'it' : 'them'} on, as the ${preview} said, and read the current settings: ` +
        `${changed.join(', ')} ${changed.length === 1 ? 'differs' : 'differ'} from what the ${preview} showed. ` +
        `Nothing else was ${done}. ${again}`;
    }
    return `${changed.join(', ')} changed in Google Cloud after the ${preview} was made. Nothing was ${done}. ${again}`;
  }

  protected async recordApplied(
    planRef: string, started: ApplyCheckpoint, record: (next: ApplyCheckpoint) => Promise<void>,
  ) {
    try {
      await record({ ...started, phase: 'applied' });
    } catch (error) {
      if (error instanceof ArtifactConflictError) throw unknownApply(planRef, 'The apply checkpoint changed before its receipt could be recorded.');
      throw new StructuralApplyReconciliationError('OpenTofu applied the plan, but its durable receipt could not be written.', { cause: error });
    }
  }

  /** Runs `operation` in a fresh private working folder with OpenTofu initialised (GcpOpenTofuStructuralAdapter). */
  protected abstract run<T>(
    target: Target,
    source: string | ReadonlyMap<string, Buffer>,
    resources: readonly PlannedResource[] | null,
    operation: (cwd: string, run: RunCommand, token: string) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T>;
}
