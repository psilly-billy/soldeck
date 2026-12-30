// The parts of Google's resource answers (Cloud Run, Cloud SQL, Storage, Secret Manager, Logging, long-running
// operations) that Soldeck reads, and the small helpers that turn them into Soldeck's words.
import type {
  ExternalResourceLogEntry,
  ExternalResourceType,
  ManageableResourceType,
  ObservedCondition,
} from '@soldeck/core';

export const SOLDECK_MANAGED_BY_LABEL = 'managed-by';
export const SOLDECK_MANAGED_BY_VALUE = 'soldeck';
export const SOLDECK_ENV_LABEL = 'soldeck-env';

export function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise(resolve => setTimeout(resolve, ms));
}

export function shortResourceName(fullName: string | undefined): string {
  if (!fullName) return '';
  const parts = fullName.split('/');
  return parts[parts.length - 1] ?? fullName;
}

export function parseLocationFromResourceName(fullName: string | undefined, fallback: string): string {
  if (!fullName) return fallback;
  const match = /\/locations\/([^/]+)\//.exec(fullName);
  return match?.[1] ?? fallback;
}

export function mapCloudRunStatus(
  conditions?: Array<{ type?: string; state?: string }>,
  reconciling?: boolean,
): string {
  if (reconciling) return 'reconciling';
  const ready = conditions?.find(condition => condition.type === 'Ready');
  if (ready?.state === 'CONDITION_SUCCEEDED') return 'healthy';
  if (ready?.state === 'CONDITION_FAILED') return 'failed';
  if (ready?.state === 'CONDITION_RECONCILING') return 'reconciling';
  return 'healthy';
}

export function mapCloudSqlStatus(state?: string): string {
  switch (state) {
    case 'RUNNABLE':
      return 'healthy';
    case 'SUSPENDED':
      return 'suspended';
    case 'FAILED':
      return 'failed';
    case 'PENDING_CREATE':
    case 'MAINTENANCE':
    case 'PENDING_DELETE':
      return 'reconciling';
    default:
      return state ? state.toLowerCase() : 'unknown';
  }
}

export function mapLogSeverity(severity?: string): ExternalResourceLogEntry['severity'] {
  switch (severity?.toUpperCase()) {
    case 'DEBUG':
      return 'DEBUG';
    case 'WARNING':
      return 'WARNING';
    case 'ERROR':
    case 'CRITICAL':
    case 'ALERT':
    case 'EMERGENCY':
      return 'ERROR';
    default:
      return 'INFO';
  }
}

export function isSoldeckManaged(labels?: Record<string, string>): boolean {
  return labels?.[SOLDECK_MANAGED_BY_LABEL] === SOLDECK_MANAGED_BY_VALUE;
}

export interface ScannedGcpResource<T extends ExternalResourceType = ManageableResourceType> {
  resourceType: T;
  nativeName: string;
  region: string;
  status: string;
  labels: Record<string, string>;
  metadata: Record<string, unknown>;
}

// Cloud Run v2 puts revision- and execution-specific reasons (for example RETIRED) in their own fields.
export type CloudRunCondition = Partial<ObservedCondition> & { revisionReason?: string; executionReason?: string };

interface CloudRunContainer {
  image?: string;
  resources?: { limits?: { cpu?: string; memory?: string } };
  ports?: Array<{ containerPort?: number }>;
  env?: Array<{
    name: string;
    value?: string;
    valueSource?: { secretKeyRef?: { secret: string; version: string } };
  }>;
}

interface CloudRunVolume {
  cloudSqlInstance?: { instances?: string[] };
  secret?: { secret?: string };
}

export function cloudRunReferences(template?: { containers?: CloudRunContainer[]; volumes?: CloudRunVolume[] }) {
  return {
    secretReferences: [...new Set([
      ...(template?.containers ?? []).flatMap(container =>
        (container.env ?? []).map(variable => variable.valueSource?.secretKeyRef?.secret)),
      ...(template?.volumes ?? []).map(volume => volume.secret?.secret),
    ].filter((name): name is string => Boolean(name)))],
    cloudSqlConnections: [...new Set((template?.volumes ?? []).flatMap(volume => volume.cloudSqlInstance?.instances ?? []))],
  };
}

export interface CloudRunTrafficTarget {
  type?: string;
  revision?: string;
  percent?: number;
  tag?: string;
  uri?: string;
}

export interface CloudRunServiceResource {
  name?: string;
  etag?: string;
  uri?: string;
  ingress?: string;
  invokerIamDisabled?: boolean;
  labels?: Record<string, string>;
  latestReadyRevision?: string;
  latestCreatedRevision?: string;
  reconciling?: boolean;
  updateTime?: string;
  conditions?: CloudRunCondition[];
  template?: {
    revision?: string;
    volumes?: CloudRunVolume[];
    containers?: CloudRunContainer[];
    serviceAccount?: string;
    maxInstanceRequestConcurrency?: number;
    timeout?: string;
    scaling?: { minInstanceCount?: number; maxInstanceCount?: number };
  };
  traffic?: CloudRunTrafficTarget[];
  trafficStatuses?: CloudRunTrafficTarget[];
}

export interface CloudRunRevisionResource {
  name?: string;
  createTime?: string;
  reconciling?: boolean;
  conditions?: CloudRunCondition[];
  containers?: CloudRunContainer[];
}

export interface CloudRunJobResource {
  name?: string;
  etag?: string;
  labels?: Record<string, string>;
  terminalCondition?: { state?: string };
  executionCount?: number;
  updateTime?: string;
  reconciling?: boolean;
  conditions?: Array<{ type?: string; state?: string }>;
  latestCreatedExecution?: {
    name?: string;
    createTime?: string;
    completionTime?: string;
  };
  template?: {
    template?: {
      containers?: CloudRunContainer[];
      volumes?: CloudRunVolume[];
      serviceAccount?: string;
      timeout?: string;
      maxRetries?: number;
      [key: string]: unknown;
    };
    taskCount?: number;
    parallelism?: number;
    [key: string]: unknown;
  };
}

export interface CloudRunExecutionResource {
  template?: { containers?: CloudRunContainer[] };
  name?: string;
  createTime?: string;
  completionTime?: string;
  runningCount?: number;
  succeededCount?: number;
  failedCount?: number;
  cancelledCount?: number;
  taskCount?: number;
  conditions?: Array<{ type?: string; state?: string }>;
}

export type CloudSqlRecoveryConfiguration = {
  pointInTimeRecoveryEnabled?: boolean;
  /** MySQL's point-in-time recovery: it recovers from the binary log. */
  binaryLogEnabled?: boolean;
  transactionLogRetentionDays?: number;
};

/**
 * Whether an instance can be recovered to a point in time, as Google reports it per engine: MySQL by
 * its binary log, PostgreSQL by `pointInTimeRecoveryEnabled`. Undefined when Google did not say.
 */
export function cloudSqlPointInTimeRecovery(databaseVersion: string | undefined,
  configuration: CloudSqlRecoveryConfiguration | undefined): boolean | undefined {
  return databaseVersion?.startsWith('MYSQL_') ? configuration?.binaryLogEnabled : configuration?.pointInTimeRecoveryEnabled;
}

export interface CloudSqlInstanceResource {
  instanceType?: string;
  masterInstanceName?: string;
  name?: string;
  region?: string;
  gceZone?: string;
  state?: string;
  databaseVersion?: string;
  connectionName?: string;
  serviceAccountEmailAddress?: string;
  ipAddresses?: Array<{ ipAddress?: string; type?: string }>;
  settings?: {
    tier?: string;
    availabilityType?: string;
    activationPolicy?: string;
    dataDiskSizeGb?: string | number;
    storageAutoResize?: boolean;
    storageAutoResizeLimit?: string | number;
    deletionProtectionEnabled?: boolean;
    settingsVersion?: string;
    backupConfiguration?: {
      enabled?: boolean;
      startTime?: string;
      pointInTimeRecoveryEnabled?: boolean;
      binaryLogEnabled?: boolean;
      transactionLogRetentionDays?: number;
      backupRetentionSettings?: { retainedBackups?: number };
    };
    databaseFlags?: Array<{ name?: string; value?: string }>;
    ipConfiguration?: {
      ipv4Enabled?: boolean;
      privateNetwork?: string;
      sslMode?: string;
    };
    userLabels?: Record<string, string>;
  };
}

export interface ComputeNetworkResource {
  name?: string;
  selfLink?: string;
  peerings?: Array<{
    name?: string;
    state?: string;
    network?: string;
  }>;
}

export interface ServiceNetworkingConnectionResource {
  network?: string;
  peering?: string;
  reservedPeeringRanges?: string[];
}

export interface StorageIamPolicy {
  etag?: string;
  version?: number;
  bindings?: Array<{ role: string; members: string[]; condition?: Record<string, unknown> }>;
}

export interface CloudSqlBackupRunResource {
  id?: string | number;
  status?: string;
  type?: string;
  description?: string;
  startTime?: string;
  endTime?: string;
  enqueuedTime?: string;
  backupKind?: string;
}

export interface SecretManagerSecretResource {
  name?: string;
  labels?: Record<string, string>;
  createTime?: string;
  replication?: {
    automatic?: Record<string, unknown>;
    userManaged?: { replicas?: Array<{ location?: string }> };
  };
}

export interface SecretManagerVersionResource {
  name?: string;
  state?: string;
  createTime?: string;
}

export interface StorageBucketResource {
  versioning?: { enabled?: boolean };
  iamConfiguration?: { uniformBucketLevelAccess?: { enabled?: boolean }; publicAccessPrevention?: string };
  name?: string;
  location?: string;
  storageClass?: string;
  timeCreated?: string;
  labels?: Record<string, string>;
}

export interface CloudLoggingEntry {
  resource?: { labels?: Record<string, string> };
  timestamp?: string;
  receiveTimestamp?: string;
  severity?: string;
  textPayload?: string;
  jsonPayload?: Record<string, unknown>;
  protoPayload?: { methodName?: string; resourceName?: string };
  httpRequest?: {
    requestMethod?: string;
    requestUrl?: string;
    status?: number;
    latency?: string;
  };
}

export interface LongRunningOperation<TResponse = Record<string, unknown>> {
  name?: string;
  done?: boolean;
  error?: { code?: number; message?: string };
  metadata?: Record<string, unknown>;
  response?: TResponse;
}

export interface CloudSqlOperation {
  name?: string;
  status?: 'PENDING' | 'RUNNING' | 'DONE';
  endTime?: string;
  error?: { errors?: Array<{ code?: string; message?: string }> };
}
