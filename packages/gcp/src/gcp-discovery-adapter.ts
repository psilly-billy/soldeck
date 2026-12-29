// External resource discovery and observation: what a project holds and how each resource is doing.
import {
  engineOfDatabaseVersion,
  gcpConsoleUrl,
  iamAuthenticationFlag,
  isValidCloudRunRevisionName,
  type CloudTarget,
  type ExternalResourceScan,
  type ExternalResource,
  type DiscoveryScanContext,
  type ExternalResourceDiscoveryPort,
  type ExternalResourceLogEntry,
  type ExternalResourceObservation,
  type ExternalResourceRevisionOrExecution,
  type ExternalResourceType,
  type ObservedDatabaseOverview,
  type ObservedServiceOverview,
  type ObserveResourceOptions,
} from '@soldeck/core';
import type { SyncReads } from './gcp-sync-reads';
import { type GcpOpsAdapterOptions, type GcpReads, GcpUserTokenProvider } from './gcp-token-provider';
import { locationPolicyCheck } from './gcp-location-policy';
import {
  type CloudSchedulerJobResource,
  bucketHoldsSoldeckState,
  mapSchedulerStatus,
  markBucketsHoldingSoldeckState,
  ProjectContentsUnreadableError,
  scanProjectResources,
  scanSchedulerJobs,
  SCHEDULER_API,
} from './gcp-project-inventory';
import {
  type CloudRunExecutionResource,
  type CloudRunJobResource,
  type CloudRunRevisionResource,
  type CloudRunServiceResource,
  type CloudRunTrafficTarget,
  type CloudSqlBackupRunResource,
  type CloudSqlInstanceResource,
  type CloudSqlOperation,
  type ScannedGcpResource,
  type SecretManagerVersionResource,
  type StorageBucketResource,
  cloudSqlPointInTimeRecovery,
  mapCloudRunStatus,
  mapCloudSqlStatus,
  shortResourceName,
} from './gcp-resource-shapes';
import {
  inspectAllUsersInvoker,
  observeCloudRunConditions,
  observeCloudRunTraffic,
  observeServiceAuthentication,
} from './gcp-cloud-run';
import { fetchCloudLogPage } from './gcp-cloud-logging';

export class GcpExternalResourceDiscoveryAdapter implements ExternalResourceDiscoveryPort {
  private readonly tokenProvider: GcpUserTokenProvider;

  constructor(
    options: GcpOpsAdapterOptions = {}, tokenProvider?: GcpUserTokenProvider,
    /** The worker's sync: the project map of the same sync reads the same listings from here (`SyncReads`). */
    private readonly syncReads?: SyncReads,
  ) {
    this.tokenProvider = tokenProvider ?? new GcpUserTokenProvider(options);
  }

  async discoverExternalResources(target: Readonly<CloudTarget>, context?: DiscoveryScanContext): Promise<ExternalResourceScan & {
    snapshotResources: ExternalResourceScan['resources'];
  }> {
    // The project map of the same sync reads the same listings from this session; any other scan reads alone.
    const session = await this.syncReads?.join(target.projectId, 'inventory', context?.syncId);
    try {
      return await this.scanForSync(session ?? this.tokenProvider, target);
    } finally {
      session?.release('inventory');
    }
  }

  private async scanForSync(reads: GcpReads, target: Readonly<CloudTarget>) {
    // One read of the location policy for the whole sync, and only when a region answers as closed.
    const closedRegions = locationPolicyCheck(reads, target.projectId);
    const [{ resources, coverage }, schedules] = await Promise.all([
      scanProjectResources(reads, target.projectId, target.defaultRegion, undefined, closedRegions),
      scanSchedulerJobs(reads, target.projectId, undefined, closedRegions),
    ]);
    // Only this scan looks into buckets, each look with its own time limit: not a shared read.
    await markBucketsHoldingSoldeckState(this.tokenProvider, target.projectId, resources);
    const stripLabels = ({ resourceType, nativeName, region, status, metadata }: ScannedGcpResource<ExternalResourceType>) =>
      ({ resourceType, nativeName, region, status, metadata });
    // `managed-by=soldeck` resources stay in: the inventory step (packages/db, `classifySoldeckLabelled`)
    // drops this install's own and keeps another install's as read-only items. Labels stay in metadata.
    // Cloud Scheduler jobs are listed but not compared between syncs, so they stay out of the snapshot.
    return {
      coverage: [...coverage, schedules.coverage],
      resources: [...resources, ...schedules.resources].map(stripLabels),
      snapshotResources: resources.map(stripLabels),
    };
  }

  /**
   * Everything in the project that "Delete project" lists, read now as the signed-in account.
   * Read-only. The same listings as a sync, but every bucket is looked into for Soldeck's records
   * (a sync stops after the first 50): a bucket that could not be looked into says so
   * (`metadata.holdsSoldeckStateUnknown`). Labels stay in `metadata.labels`, and this install's
   * own resources stay in: the caller sorts them.
   */
  async readProjectContents(target: Readonly<Pick<CloudTarget, 'projectId' | 'defaultRegion'>>, signal?: AbortSignal): Promise<ExternalResourceScan> {
    // First the project itself. The listings below turn a failed request into "not complete", so a
    // read that cannot work at all must fail here: signed out (also a 401 Google keeps answering)
    // throws SignInRequiredError, anything else (network, 403) throws, and the caller shows the
    // latest sync instead of a project that looks empty.
    await this.tokenProvider.requestJson(target.projectId,
      `https://cloudresourcemanager.googleapis.com/v1/projects/${encodeURIComponent(target.projectId)}`, { signal });
    const closedRegions = locationPolicyCheck(this.tokenProvider, target.projectId, signal);
    const [{ resources, coverage }, schedules] = await Promise.all([
      scanProjectResources(this.tokenProvider, target.projectId, target.defaultRegion, signal, closedRegions),
      scanSchedulerJobs(this.tokenProvider, target.projectId, signal, closedRegions),
    ]);
    const buckets = resources.filter(resource => resource.resourceType === 'bucket');
    const concurrency = 10;
    for (let offset = 0; offset < buckets.length; offset += concurrency) {
      signal?.throwIfAborted();
      await Promise.all(buckets.slice(offset, offset + concurrency).map(async bucket => {
        const holds = await bucketHoldsSoldeckState(this.tokenProvider, target.projectId, bucket.nativeName);
        if (holds === true) bucket.metadata.holdsSoldeckState = true;
        if (holds === null) bucket.metadata.holdsSoldeckStateUnknown = true;
      }));
    }
    const allCoverage = [...coverage, schedules.coverage];
    if (!allCoverage.some(entry => entry.status === 'complete')) {
      throw new ProjectContentsUnreadableError('Google Cloud answered none of the listings of this project.');
    }
    return {
      coverage: allCoverage,
      resources: [...resources, ...schedules.resources].map(({ resourceType, nativeName, region, status, metadata }) =>
        ({ resourceType, nativeName, region, status, metadata })),
    };
  }

  async observeExternalResource(
    target: Readonly<CloudTarget>,
    resource: Readonly<ExternalResource>,
    options?: ObserveResourceOptions,
  ): Promise<ExternalResourceObservation> {
    const logRevisionName = options?.logRevisionName;
    if (logRevisionName !== undefined && !isValidCloudRunRevisionName(logRevisionName)) {
      throw new Error('Invalid revision name filter.');
    }

    const projectId = target.projectId;
    const encodedProject = encodeURIComponent(projectId);
    const encodedRegion = encodeURIComponent(resource.region);
    const encodedName = encodeURIComponent(resource.nativeName);

    let liveStatus = resource.status;
    let serviceUrl: string | undefined;
    let serviceOverview: ObservedServiceOverview | undefined;
    let revisionsNextPageToken: string | undefined;
    let logFilterRevision: string | undefined;
    let logsUnavailableReason: string | undefined;
    let databaseOverview: ObservedDatabaseOverview | undefined;
    let revisionsOrExecutions: ExternalResourceRevisionOrExecution[] = [];
    let logFilter = '';

    switch (resource.resourceType) {
      case 'service': {
        const serviceEndpoint = `https://run.googleapis.com/v2/projects/${encodedProject}/locations/${encodedRegion}/services/${encodedName}`;
        const requestedPageSize = options?.revisionsPageSize ?? 20;
        const pageSize = Number.isNaN(requestedPageSize)
          ? 20
          : Math.min(50, Math.max(1, Math.trunc(requestedPageSize)));
        const pageTokenParam = options?.revisionsPageToken
          ? `&pageToken=${encodeURIComponent(options.revisionsPageToken)}`
          : '';
        const [service, revisionsResp, allUsersInvoker] = await Promise.all([
          this.tokenProvider.requestJson<CloudRunServiceResource>(projectId, serviceEndpoint),
          this.tokenProvider.requestJson<{ revisions?: CloudRunRevisionResource[]; nextPageToken?: string }>(
            projectId,
            `${serviceEndpoint}/revisions?pageSize=${pageSize}${pageTokenParam}`,
          ),
          inspectAllUsersInvoker(this.tokenProvider, projectId, serviceEndpoint),
        ]);
        liveStatus = mapCloudRunStatus(service.conditions, service.reconciling);
        serviceUrl = service.uri || undefined;
        revisionsNextPageToken = revisionsResp.nextPageToken || undefined;

        const desiredTraffic = observeCloudRunTraffic(service.traffic);
        const effectiveTraffic = observeCloudRunTraffic(service.trafficStatuses);
        const template = service.template;
        const container = template?.containers?.[0];
        const envVarNames: string[] = [];
        const secretRefs: NonNullable<ObservedServiceOverview['secretRefs']> = [];
        for (const env of container?.env ?? []) {
          const ref = env.valueSource?.secretKeyRef;
          if (ref) {
            secretRefs.push({ envName: env.name, secret: ref.secret, version: ref.version });
          } else {
            envVarNames.push(env.name);
          }
        }
        serviceOverview = {
          nativeResourceName: service.name,
          etag: service.etag,
          uri: service.uri,
          ingress: service.ingress,
          authentication: observeServiceAuthentication(service.invokerIamDisabled, allUsersInvoker),
          serviceAccount: template?.serviceAccount,
          latestReadyRevision: service.latestReadyRevision,
          latestCreatedRevision: service.latestCreatedRevision,
          updateTime: service.updateTime,
          reconciling: service.reconciling,
          conditions: observeCloudRunConditions(service.conditions),
          desiredTraffic,
          effectiveTraffic,
          cpu: container?.resources?.limits?.cpu,
          memory: container?.resources?.limits?.memory,
          port: container?.ports?.[0]?.containerPort,
          concurrency: template?.maxInstanceRequestConcurrency,
          timeout: template?.timeout,
          minInstances: template?.scaling?.minInstanceCount,
          maxInstances: template?.scaling?.maxInstanceCount,
          image: container?.image,
          envVarNames,
          secretRefs,
        };

        const trafficEntries = service.trafficStatuses ?? service.traffic ?? [];
        const latestReady = shortResourceName(service.latestReadyRevision);
        function targetRevision(entry: CloudRunTrafficTarget): string {
          if (entry.revision) return shortResourceName(entry.revision);
          return entry.type === 'TRAFFIC_TARGET_ALLOCATION_TYPE_LATEST' ? latestReady : '';
        }
        const trafficByRevision = new Map<string, number>();
        for (const entry of trafficEntries) {
          const revision = targetRevision(entry);
          if (revision && typeof entry.percent === 'number') {
            trafficByRevision.set(revision, (trafficByRevision.get(revision) ?? 0) + entry.percent);
          }
        }
        const tagEntries = [...(service.trafficStatuses ?? []), ...(service.traffic ?? [])];
        revisionsOrExecutions = (revisionsResp.revisions ?? []).map(rev => {
          const id = shortResourceName(rev.name);
          const trafficPercent = trafficByRevision.get(id);
          const tags = new Set<string>();
          const tagUrls = new Set<string>();
          for (const entry of tagEntries) {
            if (!id || targetRevision(entry) !== id || !entry.tag) continue;
            tags.add(entry.tag);
            if (entry.uri) tagUrls.add(entry.uri);
          }
          return {
            id,
            label: id,
            status: mapCloudRunStatus(rev.conditions, rev.reconciling),
            createdAt: rev.createTime ?? new Date().toISOString(),
            ...(trafficPercent !== undefined ? { trafficPercent } : {}),
            tags: [...tags],
            tagUrls: [...tagUrls],
            image: rev.containers?.[0]?.image,
            conditions: observeCloudRunConditions(rev.conditions),
            reconciling: rev.reconciling,
          };
        });
        logFilter = `resource.type="cloud_run_revision" AND resource.labels.service_name="${resource.nativeName}" AND resource.labels.location="${resource.region}"`;
        if (logRevisionName !== undefined) {
          logFilter += ` AND resource.labels.revision_name="${logRevisionName}"`;
          logFilterRevision = logRevisionName;
        }
        break;
      }

      case 'job': {
        const [job, executionsResp] = await Promise.all([
          this.tokenProvider.requestJson<CloudRunJobResource>(
            projectId,
            `https://run.googleapis.com/v2/projects/${encodedProject}/locations/${encodedRegion}/jobs/${encodedName}`,
          ),
          this.tokenProvider.requestJson<{ executions?: CloudRunExecutionResource[] }>(
            projectId,
            `https://run.googleapis.com/v2/projects/${encodedProject}/locations/${encodedRegion}/jobs/${encodedName}/executions?pageSize=10`,
          ),
        ]);
        liveStatus = mapCloudRunStatus(job.conditions, job.reconciling);
        revisionsOrExecutions = (executionsResp.executions ?? []).map(exec => {
          const id = shortResourceName(exec.name);
          const status =
            (exec.failedCount ?? 0) > 0
              ? 'failed'
              : (exec.runningCount ?? 0) > 0
                ? 'running'
                : (exec.succeededCount ?? 0) > 0
                  ? 'succeeded'
                  : mapCloudRunStatus(exec.conditions, false);
          return {
            id,
            label: id,
            status,
            createdAt: exec.createTime ?? new Date().toISOString(),
          };
        });
        logFilter = `resource.type="cloud_run_job" AND resource.labels.job_name="${resource.nativeName}" AND resource.labels.location="${resource.region}"`;
        break;
      }

      case 'database': {
        const [instance, backupsResp, opsResp] = await Promise.all([
          this.tokenProvider.requestJson<CloudSqlInstanceResource>(
            projectId,
            `https://sqladmin.googleapis.com/v1/projects/${encodedProject}/instances/${encodedName}`,
          ),
          this.tokenProvider.requestJson<{ items?: CloudSqlBackupRunResource[] }>(
            projectId,
            `https://sqladmin.googleapis.com/v1/projects/${encodedProject}/instances/${encodedName}/backupRuns?maxResults=10`,
          ),
          this.tokenProvider
            .requestJson<{ items?: Array<CloudSqlOperation & { operationType?: string; startTime?: string; insertTime?: string }> }>(
              projectId,
              `https://sqladmin.googleapis.com/v1/projects/${encodedProject}/operations?instance=${encodedName}&maxResults=6`,
            )
            .catch(() => ({ items: [] })),
        ]);
        const stopped = instance.state === 'RUNNABLE' && instance.settings?.activationPolicy === 'NEVER';
        liveStatus = stopped ? 'stopped' : mapCloudSqlStatus(instance.state);
        const ips = instance.ipAddresses ?? [];
        const privateIp = ips.find(ip => ip.type === 'PRIVATE')?.ipAddress;
        const publicIp = ips.find(ip => ip.type === 'PRIMARY')?.ipAddress;
        const diskSizeRaw = instance.settings?.dataDiskSizeGb;
        const diskSizeGb = diskSizeRaw !== undefined && Number.isFinite(Number(diskSizeRaw)) ? Number(diskSizeRaw) : undefined;
        const iamFlagName = iamAuthenticationFlag(engineOfDatabaseVersion(instance.databaseVersion) ?? 'postgres');
        const iamFlag = instance.settings?.databaseFlags?.find(f => f.name === iamFlagName);
        const pointInTimeRecovery = cloudSqlPointInTimeRecovery(instance.databaseVersion, instance.settings?.backupConfiguration);
        databaseOverview = {
          state: instance.state ?? 'UNKNOWN',
          ...(instance.settings?.activationPolicy ? { activationPolicy: instance.settings.activationPolicy } : {}),
          ...(instance.databaseVersion ? { databaseVersion: instance.databaseVersion } : {}),
          ...(instance.settings?.tier ? { tier: instance.settings.tier } : {}),
          ...(instance.settings?.availabilityType ? { availabilityType: instance.settings.availabilityType } : {}),
          ...(instance.gceZone ? { gceZone: instance.gceZone } : {}),
          ...(diskSizeGb !== undefined ? { diskSizeGb } : {}),
          ...(instance.settings?.storageAutoResize !== undefined ? { diskAutoresize: instance.settings.storageAutoResize } : {}),
          diskAutoresizeLimitGb: Number(instance.settings?.storageAutoResizeLimit ?? 0),
          ...(instance.settings?.backupConfiguration?.backupRetentionSettings?.retainedBackups !== undefined
            ? { backupRetentionCount: instance.settings.backupConfiguration.backupRetentionSettings.retainedBackups } : {}),
          databaseFlags: (instance.settings?.databaseFlags ?? []).flatMap(flag =>
            typeof flag.name === 'string' && typeof flag.value === 'string' ? [{ name: flag.name, value: flag.value }] : []),
          ...(privateIp ? { privateIp } : {}),
          ...(publicIp ? { publicIp } : {}),
          ...(instance.connectionName ? { connectionName: instance.connectionName } : {}),
          ...(instance.settings?.backupConfiguration?.enabled !== undefined
            ? { backupEnabled: instance.settings.backupConfiguration.enabled }
            : {}),
          ...(instance.settings?.backupConfiguration?.startTime
            ? { backupStartTime: instance.settings.backupConfiguration.startTime }
            : {}),
          ...(pointInTimeRecovery !== undefined ? { pointInTimeRecovery } : {}),
          iamAuthEnabled: iamFlag?.value === 'on',
          ...(instance.settings?.deletionProtectionEnabled !== undefined
            ? { deletionProtection: instance.settings.deletionProtectionEnabled }
            : {}),
          recentOperations: (opsResp.items ?? []).slice(0, 6).map(op => ({
            id: op.name ?? 'unknown',
            operationType: op.operationType ?? 'UPDATE',
            status: (op.status ?? 'UNKNOWN').toLowerCase(),
            startedAt: op.startTime ?? op.insertTime ?? new Date().toISOString(),
            ...(op.endTime ? { endedAt: op.endTime } : {}),
          })),
        };
        revisionsOrExecutions = (backupsResp.items ?? []).map(backup => {
          const cleanDesc = backup.description
            ? backup.description.replace(/\s*\([0-9a-f]{8}-[0-9a-f-]{27}\)\s*$/i, '').trim()
            : '';
          const fallbackLabel = backup.type === 'AUTOMATED'
            ? 'Automated backup'
            : backup.type === 'ON_DEMAND'
              ? 'On-demand backup'
              : `Backup ${backup.id ?? ''}`.trim();
          return {
            id: String(backup.id ?? 'unknown'),
            label: cleanDesc || fallbackLabel,
            status: (backup.status ?? 'unknown').toLowerCase(),
            createdAt: backup.startTime ?? backup.enqueuedTime ?? new Date().toISOString(),
          };
        });
        logFilter = `resource.type="cloudsql_database" AND resource.labels.database_id="${projectId}:${resource.nativeName}"`;
        break;
      }

      case 'secret': {
        const versionsResp = await this.tokenProvider.requestJson<{
          versions?: SecretManagerVersionResource[];
        }>(
          projectId,
          `https://secretmanager.googleapis.com/v1/projects/${encodedProject}/secrets/${encodedName}/versions?pageSize=10`,
        );
        const versions = versionsResp.versions ?? [];
        const hasEnabled = versions.some(v => v.state === 'ENABLED');
        liveStatus = hasEnabled || versions.length === 0 ? 'active' : 'disabled';
        revisionsOrExecutions = versions.map(ver => {
          const id = shortResourceName(ver.name);
          return {
            id,
            label: `v${id}`,
            status: (ver.state ?? 'unknown').toLowerCase(),
            createdAt: ver.createTime ?? new Date().toISOString(),
          };
        });
        logFilter = `protoPayload.resourceName:"projects/${projectId}/secrets/${resource.nativeName}"`;
        break;
      }

      case 'bucket': {
        await this.tokenProvider.requestJson<StorageBucketResource>(
          projectId,
          `https://storage.googleapis.com/storage/v1/b/${encodedName}`,
        );
        liveStatus = 'active';
        revisionsOrExecutions = [];
        logFilter = `resource.type="gcs_bucket" AND resource.labels.bucket_name="${resource.nativeName}"`;
        break;
      }

      case 'schedule': {
        const job = await this.tokenProvider.requestJson<CloudSchedulerJobResource>(
          projectId,
          `${SCHEDULER_API}/projects/${encodedProject}/locations/${encodedRegion}/jobs/${encodedName}`,
        );
        liveStatus = mapSchedulerStatus(job.state);
        revisionsOrExecutions = [];
        break;
      }
    }

    let logs: ExternalResourceLogEntry[] = [];
    try {
      if (logFilter && options?.includeLogs !== false) {
        logs = (await fetchCloudLogPage(this.tokenProvider, projectId, logFilter, 25)).entries;
      }
    } catch (error) {
      if (resource.resourceType !== 'service') throw error;
      logsUnavailableReason = 'Could not read Cloud Logging entries (check Logging Viewer permissions).';
    }

    return {
      resourceId: resource.id,
      resourceType: resource.resourceType,
      nativeName: resource.nativeName,
      region: resource.region,
      ownership: 'external',
      liveStatus,
      ...(serviceUrl ? { serviceUrl } : {}),
      ...(serviceOverview ? { serviceOverview } : {}),
      ...(revisionsNextPageToken ? { revisionsNextPageToken } : {}),
      ...(logFilterRevision ? { logFilterRevision } : {}),
      ...(logsUnavailableReason ? { logsUnavailableReason } : {}),
      ...(databaseOverview ? { databaseOverview } : {}),
      observedAt: new Date().toISOString(),
      consoleUrl:
        resource.consoleUrl ||
        gcpConsoleUrl(projectId, resource.region, resource.resourceType, resource.nativeName),
      revisionsOrExecutions,
      logs,
    };
  }
}
