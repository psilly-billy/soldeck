import { timingSafeEqual } from 'node:crypto';
import type { CloudSqlOperationHandle, CloudSqlOperationSnapshot } from '../../core/src/operations';

import { SOLDECK_INSTALL_LABEL_KEY } from '../../core/src/install-identity';
import { engineOfDatabaseVersion, iamAuthenticationFlag, type DatabaseEngine } from '../../core/src/database-engines';
import {
  DatabaseAdminError,
  DatabaseAdminProviderError,
  connectionUrlTemplate,
  type AdminMutationKind,
  type DatabaseAdminMutationInput,
  type OperationVerificationContext,
  type SecretVersionReference,
  type UnsubmittedVerificationResult,
  requireDatabaseConfirmation,
  type DatabaseAdminPort,
  type DatabaseDetails,
  type DatabaseReplicaSummary,
  type DatabaseTarget,
  type DatabaseUser,
  type LogicalDatabase,
} from '../../core/src/database-admin';
import { GcpApiError, GcpReadUnavailableError } from './gcp-api-error';
import { GcpCredentialsError } from './gcp-user-credentials';
import { GcpUserTokenProvider, type GcpOpsAdapterOptions } from './gcp-token-provider';
import { readCloudSqlRecoveryWindow } from './gcp-cloud-sql-operations';

interface SqlOperation {
  name?: string;
  status?: string;
  error?: { errors?: unknown[] };
  targetId?: string;
  operationType?: string;
  insertTime?: string;
  endTime?: string;
  user?: string;
}

const EXPECTED_OPERATION_TYPES: Record<AdminMutationKind, string> = {
  create_database: 'CREATE_DATABASE',
  delete_database: 'DELETE_DATABASE',
  create_user: 'CREATE_USER',
  delete_user: 'DELETE_USER',
  rotate_password: 'UPDATE_USER',
};

const CLOUDSQL_AUDIT_SERVICE = 'cloudsql.googleapis.com';

const EXPECTED_AUDIT_METHODS: Record<AdminMutationKind, readonly string[]> = {
  create_database: ['cloudsql.databases.create'],
  delete_database: ['cloudsql.databases.delete'],
  create_user: ['cloudsql.users.create'],
  delete_user: ['cloudsql.users.delete'],
  rotate_password: ['cloudsql.users.update'],
};

interface CloudAuditLogEntry {
  insertId?: string;
  logName?: string;
  timestamp?: string;
  resource?: {
    type?: string;
    labels?: Record<string, string>;
  };
  operation?: {
    id?: string;
  };
  protoPayload?: {
    serviceName?: string;
    methodName?: string;
    resourceName?: string;
    authenticationInfo?: {
      principalEmail?: string;
    };
    request?: {
      instance?: string;
      project?: string;
      database?: string;
      name?: string;
      host?: string;
      body?: {
        name?: string;
        host?: string;
        type?: string;
      };
    };
    response?: {
      name?: string;
      targetId?: string;
      operationType?: string;
    };
  };
}

export function constantTimeEqualsSecret(actual: string, expected: string): boolean {
  const actualBuf = Buffer.from(actual, 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  if (actualBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(actualBuf, expectedBuf);
}

function parseAuditInsertId(context?: OperationVerificationContext): string | null {
  const id = context?.auditEvidence?.logEntryId;
  if (typeof id !== 'string') return null;
  const trimmed = id.trim();
  if (!trimmed || trimmed.length > 256 || /["\\\r\n\u0000-\u001f]/.test(trimmed)) return null;
  return trimmed;
}

function entryMatchesInstance(entry: CloudAuditLogEntry, t: DatabaseTarget): boolean {
  const expectedResource = `projects/${t.projectId}/instances/${t.name}`;
  const expectedDbId = `${t.projectId}:${t.name}`;
  const dbIdLabel = entry.resource?.labels?.database_id;
  const resourceName = entry.protoPayload?.resourceName;
  const reqInstance = entry.protoPayload?.request?.instance;
  const respTarget = entry.protoPayload?.response?.targetId;

  if (dbIdLabel !== undefined && dbIdLabel !== expectedDbId) return false;
  if (
    resourceName !== undefined &&
    resourceName !== expectedResource &&
    !resourceName.startsWith(expectedResource + '/')
  ) {
    return false;
  }
  if (reqInstance !== undefined && reqInstance !== t.name) return false;
  if (respTarget !== undefined && respTarget !== t.name) return false;

  return (
    dbIdLabel === expectedDbId ||
    (typeof resourceName === 'string' && (resourceName === expectedResource || resourceName.startsWith(expectedResource + '/'))) ||
    reqInstance === t.name ||
    respTarget === t.name
  );
}

function entryMatchesTargetObject(
  entry: CloudAuditLogEntry,
  kind: AdminMutationKind,
  context: OperationVerificationContext,
): boolean {
  if (!context.objectName) return false;
  const req = entry.protoPayload?.request;
  if (!req || typeof req !== 'object') return false;
  if (kind === 'create_database' || kind === 'delete_database') {
    const dbName = req.body?.name ?? req.database;
    return dbName === context.objectName;
  }
  const userName = req.body?.name ?? req.name;
  if (userName !== context.objectName) return false;
  if (kind === 'create_user' && context.userType && req.body?.type && req.body.type !== context.userType) {
    return false;
  }
  if (context.userHost !== undefined && context.userHost !== null) {
    const entryHost = req.body?.host ?? req.host;
    if (entryHost !== context.userHost) return false;
  }
  return true;
}

function entryCorrelatesOperation(entry: CloudAuditLogEntry, handle: CloudSqlOperationHandle): boolean {
  const opId = entry.operation?.id;
  const respName = entry.protoPayload?.response?.name;
  const expectedShort = handle.operationName;
  const expectedFull = `projects/${handle.projectId}/operations/${handle.operationName}`;
  const matches = (value?: string) => value === expectedShort || value === expectedFull;
  if (opId !== undefined && !matches(opId)) return false;
  if (respName !== undefined && !matches(respName)) return false;
  return matches(opId) || matches(respName);
}
interface SqlInstance {
  region?: string;
  instanceType?: string;
  masterInstanceName?: string;
  replicaNames?: string[];
  connectionName?: string; ipAddresses?: { type: string; ipAddress: string }[]; state?: string;
  gceZone?: string; databaseVersion?: string; serviceAccountEmailAddress?: string;
  settings?: { userLabels?: Record<string, string>; activationPolicy?: string; availabilityType?: string; tier?: string; dataDiskSizeGb?: string;
    storageAutoResize?: boolean; storageAutoResizeLimit?: string | number;
    ipConfiguration?: { sslMode?: string; requireSsl?: boolean };
    backupConfiguration?: { enabled?: boolean; pointInTimeRecoveryEnabled?: boolean; binaryLogEnabled?: boolean; transactionLogRetentionDays?: number; backupRetentionSettings?: { retainedBackups?: number } };
    databaseFlags?: { name: string; value: string }[] };
}
interface SecretMetadata {
  labels?: Record<string, string>;
}

export function formatDirectPrivateConnectionUrl(privateIp: string | null, engine: DatabaseEngine | null = 'postgres'): string | null {
  if (!privateIp) return null;
  const host = privateIp.includes(':') && !privateIp.startsWith('[') ? `[${privateIp}]` : privateIp;
  return connectionUrlTemplate(engine, host, true);
}

export function expectedSecretLabels(target: DatabaseTarget): Record<string, string> {
  if (!target.organizationId || !target.environmentId) {
    throw new DatabaseAdminError(
      'Saving database passwords to Secret Manager requires a Soldeck Managed Database with an Environment.',
      400,
    );
  }
  return {
    'managed-by': 'soldeck',
    'soldeck-org': target.organizationId,
    'soldeck-env': target.environmentId,
  };
}

/** Labels a secret Soldeck creates gets: the ownership labels plus `soldeck-install` when known. */
export function withInstallLabel(target: DatabaseTarget, labels: Record<string, string>): Record<string, string> {
  return target.installId ? { ...labels, [SOLDECK_INSTALL_LABEL_KEY]: target.installId } : labels;
}

export function hasExpectedSecretLabels(
  labels: Record<string, string> | undefined,
  expected: Record<string, string>,
): boolean {
  if (!labels) return false;
  return Object.entries(expected).every(([key, value]) => labels[key] === value);
}

export class GcpDatabaseAdminAdapter implements DatabaseAdminPort {
  private readonly tokens: GcpUserTokenProvider;
  constructor(options: GcpOpsAdapterOptions = {}, tokens?: GcpUserTokenProvider) {
    this.tokens = tokens ?? new GcpUserTokenProvider(options);
  }
  private url(t: DatabaseTarget, suffix = '') {
    return `https://sqladmin.googleapis.com/v1/projects/${encodeURIComponent(t.projectId)}/instances/${encodeURIComponent(t.name)}${suffix}`;
  }
  async details(t: DatabaseTarget): Promise<DatabaseDetails> {
    const i = await this.tokens.requestJson<SqlInstance>(t.projectId, this.url(t));
    const s = i.settings;
    const connectionName = i.connectionName ?? `${t.projectId}:${t.region}:${t.name}`;
    const privateIp = i.ipAddresses?.find(ip => ip.type === 'PRIVATE')?.ipAddress ?? null;
    const engine = engineOfDatabaseVersion(i.databaseVersion);
    // MySQL recovers to a point in time from its binary log, so Google reports it there.
    const pitr = engine === 'mysql' ? s?.backupConfiguration?.binaryLogEnabled : s?.backupConfiguration?.pointInTimeRecoveryEnabled;
    const iamFlag = iamAuthenticationFlag(engine ?? 'postgres');
    return {
      engine,
      recoveryWindow: await readCloudSqlRecoveryWindow(this.tokens, t.projectId, this.url(t), s?.backupConfiguration),
      instanceType: i.instanceType,
      masterInstanceName: i.masterInstanceName ?? null,
      replicaNames: i.replicaNames ?? [],
      readOnly: i.instanceType === 'READ_REPLICA_INSTANCE',
      connectionName, privateIp, publicIp: i.ipAddresses?.find(ip => ip.type === 'PRIMARY')?.ipAddress ?? null,
      state: i.state ?? 'UNKNOWN', activationPolicy: s?.activationPolicy ?? 'ALWAYS',
      availabilityType: s?.availabilityType ?? 'ZONAL', gceZone: i.gceZone ?? null,
      databaseVersion: i.databaseVersion ?? '', tier: s?.tier ?? '', diskSizeGb: Number(s?.dataDiskSizeGb ?? 0),
      diskAutoresize: s?.storageAutoResize ?? false, backupEnabled: s?.backupConfiguration?.enabled ?? false,
      diskAutoresizeLimitGb: Number(s?.storageAutoResizeLimit ?? 0),
      ...(s?.backupConfiguration?.backupRetentionSettings?.retainedBackups !== undefined
        ? { backupRetentionCount: s.backupConfiguration.backupRetentionSettings.retainedBackups } : {}),
      databaseFlags: (s?.databaseFlags ?? []).map(({ name, value }) => ({ name, value })),
      pointInTimeRecovery: pitr ?? false,
      iamAuthEnabled: s?.databaseFlags?.some(f => f.name === iamFlag && f.value === 'on') ?? false,
      serviceAccountEmailAddress: i.serviceAccountEmailAddress ?? null,
      cloudSqlProxyCommand: `cloud-sql-proxy ${connectionName} --private-ip`,
      connectionUrlTemplate: connectionUrlTemplate(engine),
      directPrivateConnectionUrlTemplate: formatDirectPrivateConnectionUrl(privateIp, engine),
      ...(s?.ipConfiguration?.sslMode !== undefined ? { sslMode: s.ipConfiguration.sslMode } : {}),
      ...(s?.ipConfiguration?.requireSsl !== undefined ? { requireSsl: s.ipConfiguration.requireSsl } : {}),
    };
  }
  async listReplicas(t: DatabaseTarget): Promise<DatabaseReplicaSummary[]> {
    const primary = await this.tokens.requestJson<SqlInstance>(t.projectId, this.url(t));
    const children = await Promise.all([...new Set(primary.replicaNames ?? [])].map(async name => {
      let replica: SqlInstance;
      try {
        replica = await this.tokens.requestJson<SqlInstance>(t.projectId, this.url({ ...t, name }));
      } catch (error) {
        if (error instanceof GcpApiError && error.status === 404) return [];
        throw error;
      }
      if (replica.masterInstanceName !== t.name && replica.masterInstanceName !== t.projectId + ':' + t.name) return [];
      if (replica.instanceType !== 'READ_REPLICA_INSTANCE') return [];
      const region = replica.region ?? t.region;
      const connectionName = replica.connectionName ?? [t.projectId, region, name].join(':');
      const privateIp = replica.ipAddresses?.find(ip => ip.type === 'PRIVATE')?.ipAddress ?? null;
      const engine = engineOfDatabaseVersion(replica.databaseVersion ?? primary.databaseVersion);
      const summary: DatabaseReplicaSummary = {
        name, region, state: replica.state ?? 'UNKNOWN', masterInstanceName: t.name, connectionName, privateIp, engine,
        directPrivateConnectionUrlTemplate: formatDirectPrivateConnectionUrl(privateIp, engine),
        cloudSqlProxyCommand: 'cloud-sql-proxy ' + connectionName + ' --private-ip',
        connectionUrlTemplate: connectionUrlTemplate(engine),
        readOnly: true,
        management: replica.settings?.userLabels?.['managed-by'] === 'soldeck' ? 'managed' : 'external',
      };
      return [summary];
    }));
    return children.flat();
  }
  async listDatabases(t: DatabaseTarget): Promise<LogicalDatabase[]> {
    const result = await this.tokens.requestJson<{ items?: LogicalDatabase[] }>(t.projectId, this.url(t, '/databases'));
    return (result.items ?? []).map(d => ({ name: d.name, charset: d.charset, collation: d.collation }));
  }
  async submitMutation(t: DatabaseTarget, mutation: DatabaseAdminMutationInput): Promise<CloudSqlOperationHandle> {
    const name = mutation.kind === 'create_user' ? mutation.user.name : mutation.name;
    let suffix = '/databases';
    let method = 'POST';
    let body: object | undefined;
    let password: string | undefined;
    switch (mutation.kind) {
      case 'create_database':
        body = {
          name,
          ...(mutation.charset ? { charset: mutation.charset } : {}),
          ...(mutation.collation ? { collation: mutation.collation } : {}),
        };
        break;
      case 'delete_database': suffix += '/' + encodeURIComponent(name); method = 'DELETE'; break;
      case 'create_user':
        suffix = '/users';
        password = mutation.password;
        body = { ...mutation.user, ...(password && { password }) };
        break;
      case 'delete_user': suffix = this.userPath(name, mutation.host); method = 'DELETE'; break;
      case 'rotate_password':
        suffix = this.userPath(name, mutation.host);
        method = 'PUT';
        password = mutation.password;
        body = { name, password };
        break;
    }
    let operation: SqlOperation;
    try {
      operation = await this.tokens.requestJson<SqlOperation>(t.projectId, this.url(t, suffix), {
        method, ...(body && { body: JSON.stringify(body) }),
      }, password ? [password] : []);
    } catch (error) {
      throw new DatabaseAdminProviderError(error instanceof GcpCredentialsError || isDefinitiveRejection(error), error);
    }
    if (!operation.name || !/^[a-zA-Z0-9._-]+$/.test(operation.name)) throw new DatabaseAdminProviderError(false);
    return { projectId: t.projectId, operationName: operation.name };
  }

  private readOperation(handle: CloudSqlOperationHandle) {
    return this.tokens.requestJson<SqlOperation>(handle.projectId,
      `https://sqladmin.googleapis.com/v1/projects/${encodeURIComponent(handle.projectId)}/operations/${encodeURIComponent(handle.operationName)}`);
  }

  async getCloudSqlOperation(handle: CloudSqlOperationHandle): Promise<CloudSqlOperationSnapshot> {
    const operation = await this.readOperation(handle).catch(error => { throw new DatabaseAdminProviderError(false, error); });
    const status = operation.status;
    if (status === 'PENDING' || status === 'RUNNING') return { status, handle };
    if (status !== 'DONE') throw new DatabaseAdminProviderError(false);
    return {
      status, handle,
      errors: (operation.error?.errors ?? (operation.error ? [{}] : [])).map(() => ({
        code: 'CLOUD_SQL_ERROR', message: 'Cloud SQL database administration operation failed.',
      })),
    };
  }

  private async listInstanceOperations(t: DatabaseTarget): Promise<SqlOperation[]> {
    const items: SqlOperation[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < 50; page++) {
      const query = new URLSearchParams({ instance: t.name, maxResults: '100' });
      if (pageToken) query.set('pageToken', pageToken);
      const response = await this.tokens.requestJson<{ items?: SqlOperation[]; nextPageToken?: string }>(
        t.projectId,
        `https://sqladmin.googleapis.com/v1/projects/${encodeURIComponent(t.projectId)}/operations?${query}`,
      );
      if (Array.isArray(response.items)) items.push(...response.items);
      pageToken = response.nextPageToken;
      if (!pageToken) break;
    }
    if (pageToken) {
      throw new DatabaseAdminError(
        'Cloud SQL operation history exceeded the verification pagination limit; cannot verify the complete operation window.',
        409,
      );
    }
    return items;
  }

  private async verifyCloudAuditLogEvidence(
    t: DatabaseTarget,
    kind: AdminMutationKind,
    handle: CloudSqlOperationHandle,
    startedAt: Date,
    expectedPrincipal: string,
    context?: OperationVerificationContext,
  ): Promise<void> {
    const insertId = parseAuditInsertId(context);
    if (!insertId || !context?.objectName) {
      throw new DatabaseAdminError(
        'Verified Cloud Audit Log evidence (insertId and target object context) is required to attach this operation.',
        409,
      );
    }
    const allowedMethods = EXPECTED_AUDIT_METHODS[kind];
    const allowedLogNames = new Set([
      `projects/${t.projectId}/logs/cloudaudit.googleapis.com%2Fdata_access`,
      `projects/${t.projectId}/logs/cloudaudit.googleapis.com%2Factivity`,
    ]);
    const windowStartMs = startedAt.getTime() - 60_000;
    const windowEndMs = (context.endedAt?.getTime() ?? Date.now()) + 60_000;
    const filter = `insertId="${insertId}" AND protoPayload.serviceName="${CLOUDSQL_AUDIT_SERVICE}"`;
    let pageToken: string | undefined;
    let verifiedMatch = false;

    for (let page = 0; page < 20; page++) {
      let response: { entries?: CloudAuditLogEntry[]; nextPageToken?: string };
      try {
        response = await this.tokens.requestJson<{ entries?: CloudAuditLogEntry[]; nextPageToken?: string }>(
          t.projectId,
          'https://logging.googleapis.com/v2/entries:list',
          {
            method: 'POST',
            body: JSON.stringify({
              resourceNames: [`projects/${t.projectId}`],
              filter,
              pageSize: 50,
              ...(pageToken ? { pageToken } : {}),
            }),
          },
        );
      } catch (error) {
        // Google still busy after the retries: say so, not that the audit logs are off.
        if (error instanceof GcpReadUnavailableError) throw new DatabaseAdminError(error.message, 503);
        throw new DatabaseAdminError(
          'Unable to verify Cloud Audit Log evidence against Google Cloud Logging. Ensure DATA_WRITE Data Access Audit Logs for cloudsql.googleapis.com and private audit log read access (logging.logEntries.list / roles/logging.privateLogViewer) are enabled.',
          409,
        );
      }
      const entries = Array.isArray(response.entries) ? response.entries : [];
      for (const entry of entries) {
        if (!entry || typeof entry !== 'object') continue;
        if (entry.insertId !== insertId) continue;
        if (typeof entry.logName !== 'string' || !allowedLogNames.has(entry.logName)) continue;
        if (entry.resource?.labels?.project_id !== undefined && entry.resource.labels.project_id !== t.projectId) continue;
        const payload = entry.protoPayload;
        if (!payload || payload.serviceName !== CLOUDSQL_AUDIT_SERVICE) continue;
        if (payload.request?.project !== undefined && payload.request.project !== t.projectId) continue;
        if (!payload.methodName || !allowedMethods.includes(payload.methodName)) continue;
        if (payload.authenticationInfo?.principalEmail !== expectedPrincipal) continue;
        if (!entryMatchesInstance(entry, t)) continue;
        if (!entryCorrelatesOperation(entry, handle)) continue;
        const entryMs = entry.timestamp ? Date.parse(entry.timestamp) : Number.NaN;
        if (!Number.isFinite(entryMs) || entryMs < windowStartMs || entryMs > windowEndMs) continue;
        if (!entryMatchesTargetObject(entry, kind, context)) continue;
        verifiedMatch = true;
        break;
      }
      if (verifiedMatch) return;
      pageToken = response.nextPageToken;
      if (!pageToken) break;
    }

    if (pageToken) {
      throw new DatabaseAdminError('Cloud Audit Log search exceeded pagination limit; cannot verify evidence.', 409);
    }
    throw new DatabaseAdminError(
      'Cloud Audit Log entry could not be verified for this project, instance, principal, operation, timestamp, and target object. Ensure DATA_WRITE Data Access Audit Logs for cloudsql.googleapis.com are enabled and provide the correlated start entry insertId.',
      409,
    );
  }

  async verifyMutationOperation(
    t: DatabaseTarget,
    kind: AdminMutationKind,
    handle: CloudSqlOperationHandle,
    startedAt: Date,
    context?: OperationVerificationContext,
  ) {
    const operation = await this.readOperation(handle);
    const expected = EXPECTED_OPERATION_TYPES[kind];
    const insertMs = operation.insertTime ? Date.parse(operation.insertTime) : Number.NaN;
    const endedAtMs = context?.endedAt?.getTime();
    if (
      endedAtMs !== undefined &&
      (!Number.isFinite(endedAtMs) || endedAtMs < startedAt.getTime())
    ) {
      throw new DatabaseAdminError('Invalid submission verification window for this mutation.', 409);
    }
    if (
      operation.status !== 'PENDING' &&
      operation.status !== 'RUNNING' &&
      operation.status !== 'DONE'
    ) {
      throw new DatabaseAdminError('Cloud SQL operation has an unknown status and cannot be attached.', 409);
    }
    if (
      handle.projectId !== t.projectId ||
      operation.name !== handle.operationName ||
      operation.targetId !== t.name ||
      operation.operationType !== expected ||
      !operation.insertTime ||
      !Number.isFinite(insertMs) ||
      insertMs < startedAt.getTime() ||
      (endedAtMs !== undefined && insertMs > endedAtMs)
    ) {
      throw new DatabaseAdminError('Cloud SQL operation does not match this mutation.', 409);
    }

    const expectedPrincipal = context?.expectedPrincipal ?? await this.tokens.signedInAccount();
    if (!operation.user || !expectedPrincipal || operation.user !== expectedPrincipal) {
      throw new DatabaseAdminError('Cloud SQL operation principal is missing or does not match this mutation.', 409);
    }

    // Paginate same-instance operations and check for multiple plausible same-type candidates.
    const instanceOps = await this.listInstanceOperations(t);
    const candidates = instanceOps.filter(op => {
      if (op.targetId !== t.name || op.operationType !== expected) return false;
      const opInsertMs = op.insertTime ? Date.parse(op.insertTime) : Number.NaN;
      if (!Number.isFinite(opInsertMs) || opInsertMs < startedAt.getTime()) return false;
      if (endedAtMs !== undefined && opInsertMs > endedAtMs) return false;
      if (op.user && op.user !== expectedPrincipal) return false;
      return true;
    });

    const requiresAuditVerification =
      kind === 'rotate_password' ||
      kind === 'create_user' ||
      candidates.length > 1 ||
      operation.status === 'PENDING' ||
      operation.status === 'RUNNING';
    if (requiresAuditVerification) {
      await this.verifyCloudAuditLogEvidence(t, kind, handle, startedAt, expectedPrincipal, context);
    }

    // For completed non-rotation operations, verify expected object presence/absence when object identity is provided.
    const completedSucceeded =
      operation.status === 'DONE' &&
      !(operation.error?.errors?.length || operation.error);
    if (completedSucceeded && context?.objectName) {
      if (kind === 'create_database') {
        const databases = await this.listDatabases(t);
        if (!databases.some(db => db.name === context.objectName)) {
          throw new DatabaseAdminError('Completed Cloud SQL operation does not match live logical database state.', 409);
        }
      } else if (kind === 'delete_database') {
        const databases = await this.listDatabases(t);
        if (databases.some(db => db.name === context.objectName)) {
          throw new DatabaseAdminError('Completed Cloud SQL delete operation does not match live logical database state.', 409);
        }
      } else if (kind === 'create_user') {
        const users = await this.listUsers(t);
        const matched = users.some(u =>
          u.name === context.objectName &&
          (!context.userType || u.type === context.userType) &&
          (context.userHost === undefined || context.userHost === null || u.host === context.userHost),
        );
        if (!matched) {
          throw new DatabaseAdminError('Completed Cloud SQL operation does not match live database user state.', 409);
        }
      } else if (kind === 'delete_user') {
        const users = await this.listUsers(t);
        const stillPresent = users.some(u =>
          u.name === context.objectName &&
          (context.userHost === undefined || context.userHost === null || u.host === context.userHost),
        );
        if (stillPresent) {
          throw new DatabaseAdminError('Completed Cloud SQL delete operation does not match live database user state.', 409);
        }
      }
    }
  }

  async verifyNoMatchingOperation(
    t: DatabaseTarget,
    kind: AdminMutationKind,
    context: OperationVerificationContext,
  ): Promise<UnsubmittedVerificationResult> {
    const expected = EXPECTED_OPERATION_TYPES[kind];
    const expectedPrincipal = context.expectedPrincipal ?? await this.tokens.signedInAccount();
    const windowStart = context.startedAt.getTime() - 5_000;
    const windowEnd = context.endedAt?.getTime();
    const ops = await this.listInstanceOperations(t);
    for (const op of ops) {
      if (op.targetId !== t.name || op.operationType !== expected) continue;
      if (op.user && expectedPrincipal && op.user !== expectedPrincipal) continue;
      const insertMs = op.insertTime ? Date.parse(op.insertTime) : Number.NaN;
      if (!Number.isFinite(insertMs)) {
        return {
          verified: false,
          matchingOperationName: op.name,
          reason: 'Found an operation with an unparseable timestamp for this instance.',
        };
      }
      if (insertMs >= windowStart && (windowEnd === undefined || insertMs <= windowEnd)) {
        return {
          verified: false,
          matchingOperationName: op.name,
          reason: `Found matching Cloud SQL ${expected} operation "${op.name ?? 'unknown'}" in the submission window.`,
        };
      }
    }
    return { verified: true };
  }
  async listUsers(t: DatabaseTarget): Promise<DatabaseUser[]> {
    const result = await this.tokens.requestJson<{ items?: DatabaseUser[] }>(t.projectId, this.url(t, '/users'));
    // Explicitly exclude password and any future credential fields from provider responses.
    return (result.items ?? []).map(u => ({ name: u.name, type: u.type ?? 'BUILT_IN', ...(u.host ? { host: u.host } : {}) }));
  }
  private userPath(name: string, host?: string) {
    const query = new URLSearchParams({ name });
    if (host) query.set('host', host);
    return `/users?${query}`;
  }
  private secretBase(t: DatabaseTarget) {
    return `https://secretmanager.googleapis.com/v1/projects/${encodeURIComponent(t.projectId)}/secrets`;
  }

  private async stageMetadata(t: DatabaseTarget, mutationId: string, create: boolean, signal?: AbortSignal) {
    const secretId = stagingId(mutationId);
    const labels = stageLabels(t, mutationId);
    const base = this.secretBase(t);
    try {
      const metadata = await this.tokens.requestJson<SecretMetadata>(t.projectId, `${base}/${secretId}`, signal ? { signal } : undefined);
      if (!hasExpectedSecretLabels(metadata.labels, labels)) throw new DatabaseAdminError('Invalid staging secret ownership.', 403);
    } catch (error) {
      if (!(error instanceof GcpApiError) || error.status !== 404) throw error;
      if (!create) return undefined;
      await this.tokens.requestJson(t.projectId, `${base}?secretId=${secretId}`, {
        method: 'POST', body: JSON.stringify({ replication: { automatic: {} }, labels: withInstallLabel(t, labels) }),
      });
    }
    return secretId;
  }

  async stagePassword(t: DatabaseTarget, mutationId: string, password: string) {
    const secretId = await this.stageMetadata(t, mutationId, true);
    return this.addVersion(t, secretId!, password);
  }

  async inspectStagingSecret(t: DatabaseTarget, mutationId: string, includeDisabled = false) {
    const signal = AbortSignal.timeout(30_000);
    try {
      const secretId = await this.stageMetadata(t, mutationId, false, signal);
      signal.throwIfAborted();
      if (!secretId) return { versions: [] };
      const versions: SecretVersionReference[] = [];
      const seenTokens = new Set<string>();
      let pageToken: string | undefined;
      for (let pageNumber = 0; pageNumber < 50; pageNumber++) {
        const query = new URLSearchParams(includeDisabled ? {} : { filter: 'state:ENABLED' });
        if (pageToken) query.set('pageToken', pageToken);
        const page = await this.tokens.requestJson<{ versions?: { name?: string; state?: string }[]; nextPageToken?: string }>(
          t.projectId, `${this.secretBase(t)}/${secretId}/versions?${query}`, { signal });
        signal.throwIfAborted();
        versions.push(...(page.versions ?? []).filter(version => version.state !== 'DESTROYED')
          .map(version => versionReference(secretId, version.name)));
        pageToken = page.nextPageToken;
        if (!pageToken) return { versions };
        if (seenTokens.has(pageToken)) break;
        seenTokens.add(pageToken);
      }
    } catch (error) {
      if (!signal.aborted) throw error;
    }
    throw new DatabaseAdminProviderError(false);
  }

  async readStagedPassword(t: DatabaseTarget, ref: SecretVersionReference) {
    const url = await this.stagingVersionUrl(t, ref);
    const { payload } = await this.tokens.requestJson<{ payload?: { data?: string } }>(
      t.projectId, `${url}:access`);
    if (!payload?.data) throw new DatabaseAdminProviderError(true);
    return Buffer.from(payload.data, 'base64').toString('utf8');
  }

  private async stagingVersionUrl(t: DatabaseTarget, ref: SecretVersionReference) {
    const parts = /^soldeck-stage-([0-9a-f]{8})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{12})$/.exec(ref.secretId);
    if (!parts || !/^[1-9][0-9]*$/.test(ref.secretVersion)) throw new DatabaseAdminProviderError(true);
    const url = `${this.secretBase(t)}/${ref.secretId}`;
    const metadata = await this.tokens.requestJson<SecretMetadata>(t.projectId, url);
    if (!hasExpectedSecretLabels(metadata.labels, stageLabels(t, parts.slice(1).join('-')))) {
      throw new DatabaseAdminProviderError(true);
    }
    return `${url}/versions/${ref.secretVersion}`;
  }

  async cleanupStagingSecret(t: DatabaseTarget, ref: SecretVersionReference) {
    try {
      const url = await this.stagingVersionUrl(t, ref);
      const metadata = await this.tokens.requestJson<{ state?: string }>(t.projectId, url);
      if (metadata.state === 'DESTROYED') return;
      if (metadata.state === 'ENABLED') await this.tokens.requestJson(t.projectId, `${url}:disable`, { method: 'POST' });
      await this.tokens.requestJson(t.projectId, `${url}:destroy`, { method: 'POST' });
    } catch (error) {
      if (!(error instanceof GcpApiError) || error.status !== 404) throw error;
    }
  }

  async publishDestinationPassword(t: DatabaseTarget, secretId: string, password: string, confirmation?: unknown,
    options: { createMissing?: boolean } = {}) {
    try {
      await this.ensureDestinationSecret(t, secretId, confirmation, options.createMissing === false ? 'refuse' : true);
    } catch (error) {
      if (error instanceof DatabaseAdminError) throw error;
      throw new DatabaseAdminProviderError(true, error);
    }
    return this.addVersion(t, secretId, password);
  }

  async validateDestinationSecret(t: DatabaseTarget, secretId: string, confirmation?: unknown) {
    await this.ensureDestinationSecret(t, secretId, confirmation, false);
  }

  async verifyDestinationSecretVersion(t: DatabaseTarget, ref: SecretVersionReference, expectedPassword?: string) {
    if (!/^[1-9][0-9]*$/.test(ref.secretVersion)) throw new DatabaseAdminProviderError(true);
    const url = `${this.secretBase(t)}/${encodeURIComponent(ref.secretId)}`;
    const metadata = await this.tokens.requestJson<SecretMetadata>(t.projectId, url);
    if (!hasExpectedSecretLabels(metadata.labels, expectedSecretLabels(t))) {
      throw new DatabaseAdminProviderError(true);
    }
    const version = await this.tokens.requestJson<{ state?: string }>(t.projectId, `${url}/versions/${ref.secretVersion}`);
    if (version.state !== 'ENABLED') throw new DatabaseAdminProviderError(true);
    if (expectedPassword !== undefined) {
      let accessed: { payload?: { data?: string } };
      try {
        accessed = await this.tokens.requestJson<{ payload?: { data?: string } }>(
          t.projectId,
          `${url}/versions/${ref.secretVersion}:access`,
          {},
          [expectedPassword],
        );
      } catch (error) {
        throw new DatabaseAdminProviderError(true, error);
      }
      if (!accessed.payload?.data) throw new DatabaseAdminProviderError(true);
      const actualPassword = Buffer.from(accessed.payload.data, 'base64').toString('utf8');
      if (!constantTimeEqualsSecret(actualPassword, expectedPassword)) {
        throw new DatabaseAdminProviderError(true);
      }
    }
  }

  async disableDestinationSecretVersion(t: DatabaseTarget, ref: SecretVersionReference): Promise<void> {
    if (!/^[1-9][0-9]*$/.test(ref.secretVersion)) throw new DatabaseAdminProviderError(true);
    const url = `${this.secretBase(t)}/${encodeURIComponent(ref.secretId)}`;
    try {
      const metadata = await this.tokens.requestJson<SecretMetadata>(t.projectId, url);
      if (!hasExpectedSecretLabels(metadata.labels, expectedSecretLabels(t))) {
        throw new DatabaseAdminProviderError(true);
      }
      const versionUrl = `${url}/versions/${ref.secretVersion}`;
      const version = await this.tokens.requestJson<{ state?: string }>(t.projectId, versionUrl);
      if (version.state === 'DISABLED' || version.state === 'DESTROYED') return;
      await this.tokens.requestJson(t.projectId, `${versionUrl}:disable`, { method: 'POST' });
    } catch (error) {
      if (error instanceof GcpApiError && error.status === 404) return;
      throw error;
    }
  }

  async destroyDestinationSecretVersion(t: DatabaseTarget, ref: SecretVersionReference): Promise<void> {
    if (!/^[1-9][0-9]*$/.test(ref.secretVersion)) throw new DatabaseAdminProviderError(true);
    const url = `${this.secretBase(t)}/${encodeURIComponent(ref.secretId)}`;
    try {
      const metadata = await this.tokens.requestJson<SecretMetadata>(t.projectId, url);
      if (!hasExpectedSecretLabels(metadata.labels, expectedSecretLabels(t))) {
        throw new DatabaseAdminProviderError(true);
      }
      const versionUrl = `${url}/versions/${ref.secretVersion}`;
      const version = await this.tokens.requestJson<{ state?: string }>(t.projectId, versionUrl);
      if (version.state === 'DESTROYED') return;
      await this.tokens.requestJson(t.projectId, `${versionUrl}:destroy`, { method: 'POST' });
    } catch (error) {
      if (error instanceof GcpApiError && error.status === 404) return;
      throw error;
    }
  }

  /** `create`: true makes a missing secret, false accepts it missing, `refuse` refuses it (a plain message). */
  private async ensureDestinationSecret(t: DatabaseTarget, secretId: string, confirmation: unknown, create: boolean | 'refuse' = true) {
    const expected = expectedSecretLabels(t);
    requireDatabaseConfirmation(t, confirmation);
    const base = `https://secretmanager.googleapis.com/v1/projects/${encodeURIComponent(t.projectId)}/secrets`;
    try {
      const existing = await this.tokens.requestJson<SecretMetadata>(
        t.projectId,
        `${base}/${encodeURIComponent(secretId)}`,
        {},
        [],
      );
      if (!hasExpectedSecretLabels(existing.labels, expected)) {
        throw new DatabaseAdminError('Secret Manager secret is not owned by this Environment.', 403);
      }
    } catch (error) {
      if (error instanceof DatabaseAdminError) throw error;
      if (error instanceof GcpApiError && error.status === 403) {
        throw new DatabaseAdminError(
          'Unable to verify Secret Manager secret ownership due to insufficient permissions.',
          403,
        );
      }
      if (!(error instanceof GcpApiError) || error.status !== 404) throw error;
      if (create === 'refuse') {
        throw new DatabaseAdminError(`The secret ${secretId} does not exist in Google Cloud. Apply the environment's changes again so Soldeck makes it.`, 404);
      }
      if (!create) return;
      try {
        await this.tokens.requestJson(t.projectId, `${base}?secretId=${encodeURIComponent(secretId)}`, {
          method: 'POST',
          body: JSON.stringify({ replication: { automatic: {} }, labels: withInstallLabel(t, expected) }),
        }, []);
      } catch (createError) {
        if (createError instanceof GcpApiError && createError.status === 409) {
          throw new DatabaseAdminError(
            'Secret Manager secret already exists. Retry so Soldeck can verify its ownership before writing a password version.',
            409,
          );
        }
        throw createError;
      }
    }
  }

  private async addVersion(t: DatabaseTarget, secretId: string, password: string) {
    let added: { name?: string };
    try {
      added = await this.tokens.requestJson(t.projectId, `${this.secretBase(t)}/${encodeURIComponent(secretId)}:addVersion`, {
        method: 'POST', body: JSON.stringify({ payload: { data: Buffer.from(password).toString('base64') } }),
      }, [password]);
    } catch (error) {
      throw new DatabaseAdminProviderError(error instanceof GcpCredentialsError || isDefinitiveRejection(error), error);
    }
    return versionReference(secretId, added.name);
  }
}

function stageLabels(target: DatabaseTarget, mutationId: string) {
  return { 'managed-by': 'soldeck', 'soldeck-org': target.organizationId, 'soldeck-stage': mutationId };
}

export function stagingId(mutationId: string) {
  return 'soldeck-stage-' + mutationId.replaceAll('-', '');
}

function versionReference(secretId: string, name?: string): SecretVersionReference {
  const secretVersion = name?.split('/').pop();
  if (!secretVersion || !/^[1-9][0-9]*$/.test(secretVersion)) throw new DatabaseAdminProviderError(false);
  return { secretId, secretVersion };
}

function isDefinitiveRejection(error: unknown) {
  return error instanceof GcpApiError && [400, 401, 403, 404, 409, 412, 422, 429].includes(error.status);
}
