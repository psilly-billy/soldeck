// The database administration adapter for the fake cloud mode (`SOLDECK_USE_FAKE_CLOUD=true`) and the tests. It never calls Google.
// Only the places that choose between the fake and the real adapter import it (eslint.config.mjs).
import { randomUUID } from 'node:crypto';
import type { CloudSqlOperationHandle, CloudSqlOperationSnapshot } from '../../../core/src/operations';
import {
  connectionUrlTemplate,
  DatabaseAdminError,
  DatabaseAdminProviderError,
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
} from '../../../core/src/database-admin';
import type { DatabaseEngine } from '../../../core/src/database-engines';
import {
  constantTimeEqualsSecret,
  expectedSecretLabels,
  formatDirectPrivateConnectionUrl,
  hasExpectedSecretLabels,
  stagingId,
  withInstallLabel,
} from '../gcp-database-admin';

export class FakeDatabaseAdminAdapter implements DatabaseAdminPort {
  async listReplicas(): Promise<DatabaseReplicaSummary[]> { return []; }

  private readonly staged = new Map<string, string>();
  private readonly secretVersionPayloads = new Map<string, string>();
  private readonly disabledSecretVersions = new Set<string>();
  private readonly recordedOperations: Array<{
    projectId: string;
    instanceName: string;
    operationName: string;
    kind: AdminMutationKind;
    insertTime: Date;
    objectName: string;
    userType?: DatabaseUser['type'];
    userHost?: string;
    principal: string;
  }> = [];

  /**
   * As Cloud SQL answered in a real project: `databases.insert` of a database that exists is refused
   * at once (HTTP 400 "invalid": "failed to create database n8n. Detail: pq: database "n8n" already
   * exists (42P04)", which the real adapter turns into a definitive DatabaseAdminProviderError);
   * `users.insert` of a built-in user that exists is accepted, its operation ends DONE without an
   * error, and the user's password is replaced by the new one; `users.update` of a user that does not
   * exist is refused at once (404). Every operation that is accepted ends DONE without error.
   */
  async submitMutation(t: DatabaseTarget, mutation: DatabaseAdminMutationInput): Promise<CloudSqlOperationHandle> {
    const objectName = mutation.kind === 'create_user' ? mutation.user.name : mutation.name;
    switch (mutation.kind) {
      case 'create_database':
        if ((await this.listDatabases(t)).some(database => database.name === mutation.name)) throw new DatabaseAdminProviderError(true);
        await this.createDatabase(t, mutation.name, mutation.charset, mutation.collation); break;
      case 'delete_database': await this.deleteDatabase(t, mutation.name); break;
      case 'create_user':
        if ((await this.listUsers(t)).some(user => user.name === mutation.user.name)) await this.updatePassword();
        else await this.createUser(t, mutation.user);
        break;
      case 'delete_user': await this.deleteUser(t, mutation.name, mutation.host); break;
      case 'rotate_password':
        if (!(await this.listUsers(t)).some(user => user.name === mutation.name)) throw new DatabaseAdminProviderError(true);
        await this.updatePassword(); break;
    }
    const operationName = randomUUID();
    this.recordedOperations.push({
      projectId: t.projectId,
      instanceName: t.name,
      operationName,
      kind: mutation.kind,
      insertTime: new Date(),
      objectName,
      userType: mutation.kind === 'create_user' ? mutation.user.type : undefined,
      userHost: 'host' in mutation ? mutation.host : undefined,
      principal: 'you@example.com',
    });
    return { projectId: t.projectId, operationName };
  }
  async getCloudSqlOperation(handle: CloudSqlOperationHandle): Promise<CloudSqlOperationSnapshot> {
    return { status: 'DONE', handle, errors: [] };
  }
  async verifyNoMatchingOperation(
    t: DatabaseTarget,
    kind: AdminMutationKind,
    context: OperationVerificationContext,
  ): Promise<UnsubmittedVerificationResult> {
    const windowStart = context.startedAt.getTime() - 5_000;
    const windowEnd = context.endedAt?.getTime();
    const match = this.recordedOperations.find(op =>
      op.projectId === t.projectId &&
      op.instanceName === t.name &&
      op.kind === kind &&
      op.insertTime.getTime() >= windowStart &&
      (windowEnd === undefined || op.insertTime.getTime() <= windowEnd),
    );
    if (match) {
      return {
        verified: false,
        matchingOperationName: match.operationName,
        reason: `Found matching Cloud SQL operation "${match.operationName}" in the submission window.`,
      };
    }
    return { verified: true };
  }
  async stagePassword(_t: DatabaseTarget, mutationId: string, password: string) {
    const secretId = stagingId(mutationId);
    this.staged.set(secretId, password);
    return { secretId, secretVersion: '1' };
  }
  async inspectStagingSecret(_t: DatabaseTarget, mutationId: string) {
    const secretId = stagingId(mutationId);
    return { versions: this.staged.has(secretId) ? [{ secretId, secretVersion: '1' }] : [] };
  }
  async readStagedPassword(_t: DatabaseTarget, ref: SecretVersionReference) {
    const password = this.staged.get(ref.secretId);
    if (password === undefined || ref.secretVersion !== '1') throw new DatabaseAdminProviderError(true);
    return password;
  }
  async cleanupStagingSecret(_t: DatabaseTarget, ref: SecretVersionReference) {
    this.staged.delete(ref.secretId);
  }
  async validateDestinationSecret(t: DatabaseTarget, secretId: string, confirmation?: unknown) {
    requireDatabaseConfirmation(t, confirmation);
    const existing = this.secrets.get(`${t.projectId}/${secretId}`);
    if (existing && !hasExpectedSecretLabels(existing.labels, expectedSecretLabels(t))) {
      throw new DatabaseAdminError('Secret Manager secret is not owned by this Environment.', 403);
    }
  }
  disableSecretVersion(projectId: string, secretId: string, secretVersion: string) {
    this.disabledSecretVersions.add(`${projectId}/${secretId}/${secretVersion}`);
  }
  isSecretVersionDisabled(projectId: string, secretId: string, secretVersion: string) {
    return this.disabledSecretVersions.has(`${projectId}/${secretId}/${secretVersion}`);
  }
  async disableDestinationSecretVersion(t: DatabaseTarget, ref: SecretVersionReference): Promise<void> {
    const existing = this.secrets.get(`${t.projectId}/${ref.secretId}`);
    if (
      !existing ||
      !hasExpectedSecretLabels(existing.labels, expectedSecretLabels(t)) ||
      !/^[1-9][0-9]*$/.test(ref.secretVersion) ||
      Number(ref.secretVersion) > existing.version
    ) {
      throw new DatabaseAdminProviderError(true);
    }
    this.disabledSecretVersions.add(`${t.projectId}/${ref.secretId}/${ref.secretVersion}`);
  }
  private readonly deletedOutside = new Set<string>();
  private readonly destroyedSecretVersions = new Set<string>();
  /** As deleting the secret in the Cloud Console. */
  deleteSecretOutside(projectId: string, secretId: string) {
    this.deletedOutside.add(`${projectId}/${secretId}`);
    this.secrets.delete(`${projectId}/${secretId}`);
  }
  isSecretVersionDestroyed(projectId: string, secretId: string, secretVersion: string) {
    return this.destroyedSecretVersions.has(`${projectId}/${secretId}/${secretVersion}`);
  }
  /** As Secret Manager's `versions.destroy`: the payload is gone; destroying it again changes nothing. */
  async destroyDestinationSecretVersion(t: DatabaseTarget, ref: SecretVersionReference): Promise<void> {
    const existing = this.secrets.get(`${t.projectId}/${ref.secretId}`);
    if (!existing || !hasExpectedSecretLabels(existing.labels, expectedSecretLabels(t)) ||
        !/^[1-9][0-9]*$/.test(ref.secretVersion) || Number(ref.secretVersion) > existing.version) {
      throw new DatabaseAdminProviderError(true);
    }
    const key = `${t.projectId}/${ref.secretId}/${ref.secretVersion}`;
    this.destroyedSecretVersions.add(key);
    this.secretVersionPayloads.delete(key);
  }
  seedSecretVersion(projectId: string, secretId: string, secretVersion: string, payload: string) {
    this.secretVersionPayloads.set(`${projectId}/${secretId}/${secretVersion}`, payload);
  }
  async verifyDestinationSecretVersion(t: DatabaseTarget, ref: SecretVersionReference, expectedPassword?: string) {
    const existing = this.secrets.get(`${t.projectId}/${ref.secretId}`);
    const versionKey = `${t.projectId}/${ref.secretId}/${ref.secretVersion}`;
    if (!existing || !hasExpectedSecretLabels(existing.labels, expectedSecretLabels(t)) ||
        !/^[1-9][0-9]*$/.test(ref.secretVersion) || Number(ref.secretVersion) > existing.version ||
        this.disabledSecretVersions.has(versionKey)) {
      throw new DatabaseAdminProviderError(true);
    }
    if (expectedPassword !== undefined) {
      const stored = this.secretVersionPayloads.get(versionKey);
      if (stored === undefined || !constantTimeEqualsSecret(stored, expectedPassword)) {
        throw new DatabaseAdminProviderError(true);
      }
    }
  }
  /**
   * `createMissing: false` refuses a secret deleted outside Soldeck (`deleteSecretOutside`), as the
   * real adapter refuses one Secret Manager answers 404 for. Any other secret counts as made by
   * OpenTofu, which this fake does not see.
   */
  async publishDestinationPassword(t: DatabaseTarget, secretId: string, password: string, confirmation?: unknown,
    options: { createMissing?: boolean } = {}) {
    if (options.createMissing === false && this.deletedOutside.has(`${t.projectId}/${secretId}`)) {
      throw new DatabaseAdminError(`The secret ${secretId} does not exist in Google Cloud. Apply the environment's changes again so Soldeck makes it.`, 404);
    }
    const secretVersion = await this.savePassword(t, secretId, password, confirmation);
    this.secretVersionPayloads.set(`${t.projectId}/${secretId}/${secretVersion}`, password);
    return { secretId, secretVersion };
  }
  private readonly databases = new Map<string, LogicalDatabase[]>();
  private readonly users = new Map<string, DatabaseUser[]>();
  private readonly secrets = new Map<string, { labels?: Record<string, string>; version: number }>();
  private readonly privateIp: string | null;
  /** `engines`: the engine of a database by id, for a test that starts with a queued change. */
  constructor(options: { privateIp?: string | null; engines?: Record<string, DatabaseEngine> } = {}) {
    this.privateIp = options.privateIp === undefined ? '10.0.0.2' : options.privateIp;
    for (const [id, engine] of Object.entries(options.engines ?? {})) this.engines.set(id, engine);
  }
  seedSecret(projectId: string, secretId: string, labels?: Record<string, string>, version = 0) {
    this.secrets.set(`${projectId}/${secretId}`, {
      labels: labels ? { ...labels } : undefined,
      version,
    });
  }
  getSecretMetadata(projectId: string, secretId: string) {
    const entry = this.secrets.get(`${projectId}/${secretId}`);
    return entry ? { labels: entry.labels ? { ...entry.labels } : undefined, version: entry.version } : undefined;
  }
  /**
   * A target resolved from the records says its engine (database-targets.ts). The worker's target of
   * a queued change does not, so the fake keeps the engine it last saw per database; one it never saw
   * is PostgreSQL unless the constructor named it.
   */
  private readonly engines = new Map<string, DatabaseEngine | null>();
  private mysql(t: DatabaseTarget) {
    if (t.engine !== undefined) this.engines.set(t.id, t.engine);
    return this.engines.get(t.id) === 'mysql';
  }
  async details(t: DatabaseTarget): Promise<DatabaseDetails> {
    const engine = this.mysql(t) ? 'mysql' : 'postgres';
    return { connectionName: `${t.projectId}:${t.region}:${t.name}`, privateIp: this.privateIp, publicIp: null,
      state: 'RUNNABLE', activationPolicy: 'ALWAYS', availabilityType: 'ZONAL', gceZone: `${t.region}-b`,
      databaseVersion: engine === 'mysql' ? 'MYSQL_8_4' : 'POSTGRES_16', tier: 'db-f1-micro', diskSizeGb: 10, diskAutoresize: true,
      backupEnabled: true, pointInTimeRecovery: false, iamAuthEnabled: true, serviceAccountEmailAddress: null,
      cloudSqlProxyCommand: `cloud-sql-proxy ${t.projectId}:${t.region}:${t.name} --private-ip`,
      connectionUrlTemplate: connectionUrlTemplate(engine),
      directPrivateConnectionUrlTemplate: formatDirectPrivateConnectionUrl(this.privateIp, engine),
      sslMode: 'ENCRYPTED_ONLY',
      requireSsl: true,
      engine };
  }
  /** What a new instance lists, as Cloud SQL shows it: MySQL's system schemas, or PostgreSQL's `postgres`. */
  async listDatabases(t: DatabaseTarget) {
    return structuredClone(this.databases.get(t.id) ?? (this.mysql(t)
      ? ['information_schema', 'mysql', 'performance_schema', 'sys'].map(name => ({ name, charset: 'utf8mb3', collation: 'utf8mb3_general_ci' }))
      : [{ name: 'postgres' }]));
  }
  async createDatabase(t: DatabaseTarget, name: string, charset?: string, collation?: string) {
    this.databases.set(t.id, [
      ...await this.listDatabases(t),
      { name, ...(charset ? { charset } : {}), ...(collation ? { collation } : {}) },
    ]);
  }
  async deleteDatabase(t: DatabaseTarget, name: string) { this.databases.set(t.id, (await this.listDatabases(t)).filter(d => d.name !== name)); }
  async listUsers(t: DatabaseTarget): Promise<DatabaseUser[]> {
    return structuredClone(this.users.get(t.id) ?? (this.mysql(t)
      ? [{ name: 'root', type: 'BUILT_IN' as const, host: '%' }] : [{ name: 'postgres', type: 'BUILT_IN' as const }]));
  }
  /**
   * As Cloud SQL stores it: a MySQL user has a host (`%` for an IAM principal), and an IAM principal
   * created from its email is listed by the part before `@`.
   */
  async createUser(t: DatabaseTarget, user: DatabaseUser) {
    const mysql = this.mysql(t);
    const name = mysql && user.type !== 'BUILT_IN' ? user.name.replace(/@.*$/, '') : user.name;
    const host = user.host ?? (mysql && user.type !== 'BUILT_IN' ? '%' : undefined);
    this.users.set(t.id, [...await this.listUsers(t), { name, type: user.type, ...(host === undefined ? {} : { host }) }]);
  }
  async deleteUser(t: DatabaseTarget, name: string, host?: string) {
    this.users.set(t.id, (await this.listUsers(t)).filter(u => u.name !== name || (host !== undefined && u.host !== host)));
  }
  async updatePassword() { /* Credentials deliberately never retained. */ }
  async savePassword(t: DatabaseTarget, secretId: string, _password: string, confirmation?: unknown): Promise<string> {
    /* Credentials deliberately never retained. */
    const expected = expectedSecretLabels(t);
    requireDatabaseConfirmation(t, confirmation);
    const key = `${t.projectId}/${secretId}`;
    const existing = this.secrets.get(key);
    if (existing) {
      if (!hasExpectedSecretLabels(existing.labels, expected)) {
        throw new DatabaseAdminError('Secret Manager secret is not owned by this Environment.', 403);
      }
      const next = existing.version + 1;
      this.secrets.set(key, { labels: existing.labels, version: next });
      return String(next);
    }
    this.secrets.set(key, { labels: withInstallLabel(t, expected), version: 1 });
    return '1';
  }
}
