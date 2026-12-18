/**
 * Deleting a Cloud SQL instance without losing its last backup.
 *
 * Cloud SQL deletes every automated and on-demand backup of an instance together with the
 * instance. The only backups that outlive it are a final backup taken by the delete call itself
 * (`instances.delete?enableFinalBackup=true&finalBackupTtlDays=N`) and, when the instance has
 * `settings.retainBackupsOnDelete`, its existing backups.
 *
 * The google provider (7.21.0) cannot ask for a final backup on delete: it only sends
 * `finalBackupDescription`, and a final backup then depends on `settings.finalBackupConfig`
 * having been applied to the instance first. Cloud SQL refuses settings updates on a stopped
 * instance, so a "patch settings, then destroy" design fails for exactly the databases people
 * stop to save money. Soldeck therefore deletes a primary instance itself, with the final backup
 * parameters, right before OpenTofu runs; OpenTofu then refreshes, finds the instance gone and
 * applies the rest of the approved change (see `GcpOpenTofuStructuralAdapter`).
 *
 * Nothing here runs without a confirmed choice for the instance: `requireDeletionChoices`
 * refuses first, and the worker checks it again at plan and at apply time.
 */
import type { CloudSqlInstanceDeletion, DatabaseDeletionBackup } from '../../../packages/core/src/database-deletion';
import { sleepWithSignal } from './structural-transient-retry';
import { googleFetch, isGoogleRead, isTransientAnswer, transientReadMessage, type TransientReadOptions } from '@soldeck/gcp/transient-read';
import type { TofuPlanView } from '@soldeck/gcp/structural-apply-recovery';
import { readGoogleBody, readGoogleError } from '@soldeck/gcp/google-json';

const SQL_INSTANCE = 'google_sql_database_instance';
const API = 'https://sqladmin.googleapis.com/v1/projects/';

export interface PlannedSqlInstance {
  address: string;
  name: string;
  /** Set for a read replica: the primary it replicates. */
  primaryName?: string;
}

export interface PlannedSqlDeletions {
  primaries: PlannedSqlInstance[];
  /** Read replicas of the primaries above; Cloud SQL deletes replicas before their primary. */
  replicas: PlannedSqlInstance[];
}

function instanceFrom(address: string, values: Record<string, unknown> | undefined): PlannedSqlInstance | null {
  const name = typeof values?.name === 'string' ? values.name : '';
  if (!name) return null;
  const master = typeof values?.master_instance_name === 'string' && values.master_instance_name
    ? values.master_instance_name.split(':').pop()! : undefined;
  return { address, name, ...(master ? { primaryName: master } : {}) };
}

function grouped(instances: PlannedSqlInstance[]): PlannedSqlDeletions {
  const primaries = instances.filter(instance => !instance.primaryName);
  const deletedPrimaries = new Set(primaries.map(primary => primary.name));
  return { primaries, replicas: instances.filter(instance => instance.primaryName && deletedPrimaries.has(instance.primaryName)) };
}

/** Cloud SQL instances an approved plan deletes (not replaced: replacement is refused elsewhere). */
export function plannedSqlDeletions(plan: TofuPlanView): PlannedSqlDeletions {
  return grouped((plan.resource_changes ?? []).flatMap(change => {
    if (change.mode !== 'managed' || change.type !== SQL_INSTANCE || change.change.actions.join(',') !== 'delete' || change.deposed) {
      return [];
    }
    const instance = instanceFrom(change.address, change.change.before);
    return instance ? [instance] : [];
  }));
}

/** Cloud SQL instances in a state view (`tofu show -json`), for an unsaved `tofu destroy`. */
export function stateSqlInstances(state: { values?: { root_module?: { resources?: { address: string; mode: string; type: string; values?: Record<string, unknown> }[] } } }): PlannedSqlDeletions {
  return grouped((state.values?.root_module?.resources ?? []).flatMap(resource => {
    if (resource.mode !== 'managed' || resource.type !== SQL_INSTANCE) return [];
    const instance = instanceFrom(resource.address, resource.values);
    return instance ? [instance] : [];
  }));
}

export class DatabaseDeletionChoiceMissingError extends Error {
  constructor(readonly instanceNames: string[]) {
    super(`Soldeck will not delete the Cloud SQL ${instanceNames.length === 1 ? 'instance' : 'instances'} ` +
      `${instanceNames.join(', ')} without a confirmed backup choice. Delete the database again from Soldeck, type its name ` +
      'and choose whether to keep a final backup.');
    this.name = 'DatabaseDeletionChoiceMissingError';
  }
}

/** The confirmed choice of every primary instance, or a refusal naming the ones without one. */
export function requireDeletionChoices(primaries: readonly PlannedSqlInstance[], choices: readonly CloudSqlInstanceDeletion[] | undefined) {
  const byName = new Map((choices ?? []).map(choice => [choice.instanceName, choice.backup]));
  const missing = primaries.filter(primary => !byName.has(primary.name)).map(primary => primary.name);
  if (missing.length) throw new DatabaseDeletionChoiceMissingError(missing);
  return new Map(primaries.map(primary => [primary.name, byName.get(primary.name)!]));
}

/**
 * Cloud SQL refused to delete an instance (or the final backup it was asked for), and the
 * instance still exists. Nothing irreversible happened to it: the change fails plainly.
 */
export class CloudSqlDeletionRefusedError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'CloudSqlDeletionRefusedError';
  }
}

export class CloudSqlHttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'CloudSqlHttpError';
  }
}

/** Minimal authenticated JSON client for the Cloud SQL Admin API. */
export interface CloudSqlHttp {
  json<T>(url: string, init?: { method?: 'GET' | 'POST' | 'PATCH' | 'DELETE'; body?: unknown; signal?: AbortSignal }): Promise<T>;
}

export function fetchCloudSqlHttp(token: string, fetcher: typeof fetch = (...args) => fetch(...args),
  readRetry: Omit<TransientReadOptions, 'signal'> = {}): CloudSqlHttp {
  return {
    async json<T>(url: string, init: { method?: string; body?: unknown; signal?: AbortSignal } = {}) {
      const method = init.method ?? 'GET';
      // The token goes to the address asked for only (a redirect is an error, never followed). A GET
      // is tried again after 429 or 5xx (transient-read.ts); a change is sent once.
      const response = await googleFetch(fetcher, url, {
        method,
        headers: { authorization: `Bearer ${token}`, ...(init.body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        ...(init.signal ? { signal: init.signal } : {}),
      }, { ...readRetry, timeoutMs: isGoogleRead(method, url) ? 30_000 : 0 });
      if (!response.ok) {
        const payload = await readGoogleError(response);
        if (isGoogleRead(method, url) && isTransientAnswer(response.status, payload)) {
          throw new CloudSqlHttpError(response.status, transientReadMessage(url, response.status));
        }
        const message = payload?.error?.message;
        throw new CloudSqlHttpError(response.status, typeof message === 'string' && message ? message : `HTTP ${response.status}`);
      }
      // A success whose body is empty or not JSON is no operation to follow: callers treat it as an
      // unknown outcome, never as a refusal (a delete that was answered 200 may have started).
      const body = await readGoogleBody(response);
      return (body.kind === 'json' ? body.value : undefined) as T;
    },
  };
}

interface SqlOperation { name?: string; status?: string; error?: { errors?: { code?: string; message?: string }[] } }
interface SqlInstance {
  name?: string; state?: string;
  settings?: { activationPolicy?: string; retainBackupsOnDelete?: boolean; deletionProtectionEnabled?: boolean };
}

export interface DeleteCloudSqlInstancesInput {
  projectId: string;
  deletions: PlannedSqlDeletions;
  choices: ReadonlyMap<string, DatabaseDeletionBackup>;
  http: CloudSqlHttp;
  signal?: AbortSignal;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  pollIntervalMs?: number;
  timeoutMs?: number;
  /**
   * Instances whose deletion protection Soldeck turns off first, only those `assertSqlDeletionAllowed`
   * let go: primaries it never recorded as applied (created with that protection by an apply that did
   * not finish), and primaries the user confirmed by name, with their read replicas.
   * Any other protected instance is left to Cloud SQL, which refuses to delete it.
   */
  unprotect?: ReadonlySet<string>;
}

function operationError(operation: SqlOperation) {
  const messages = (operation.error?.errors ?? []).map(error => error.message || error.code).filter(Boolean);
  return messages.length ? messages.join('; ') : null;
}

const isNotFound = (error: unknown) => error instanceof CloudSqlHttpError && error.status === 404;

async function waitFor(input: DeleteCloudSqlInstancesInput, operation: SqlOperation, what: string) {
  const sleep = input.sleep ?? sleepWithSignal;
  const deadline = Date.now() + (input.timeoutMs ?? 45 * 60_000);
  // An answer that was not JSON leaves no operation (CloudSqlHttp.json): an unknown outcome, said plainly.
  let current: SqlOperation | undefined = operation;
  while (current?.status !== 'DONE') {
    if (!current?.name) throw new Error(`Cloud SQL did not return an operation for ${what}.`);
    if (Date.now() > deadline) throw new Error(`Cloud SQL did not finish ${what} in time. Check the instance in Google Cloud.`);
    await sleep(input.pollIntervalMs ?? 5_000, input.signal);
    current = await input.http.json<SqlOperation>(
      `${API}${encodeURIComponent(input.projectId)}/operations/${encodeURIComponent(current.name)}`, { signal: input.signal });
  }
  return operationError(current);
}

async function readInstance(input: DeleteCloudSqlInstancesInput, name: string) {
  try {
    return await input.http.json<SqlInstance>(`${API}${encodeURIComponent(input.projectId)}/instances/${encodeURIComponent(name)}`,
      { signal: input.signal });
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}

const isStopped = (instance: SqlInstance) => instance.state !== 'RUNNABLE' || instance.settings?.activationPolicy === 'NEVER';

function options(name: string) {
  return 'Your options: if the database is stopped, start it and delete it again; export its data to a Cloud Storage bucket ' +
    `first (gcloud sql export sql ${name} gs://BUCKET/${name}.sql.gz --database=DATABASE); keep the database; ` +
    'or delete it again and choose to delete without a final backup.';
}

/**
 * Deletes the planned Cloud SQL instances directly: replicas of a deleted primary first, then each
 * primary with its confirmed choice. Returns one log line per instance.
 *
 * Throws `CloudSqlDeletionRefusedError` when Cloud SQL refused and the primary still exists (the
 * caller fails the change without running OpenTofu). Any other error leaves the outcome unknown.
 */
/** Turns deletion protection off on one instance Soldeck may unprotect (`unprotect`), before it deletes it. */
async function turnOffDeletionProtection(input: DeleteCloudSqlInstancesInput, base: string, name: string, instance: SqlInstance) {
  if (isStopped(instance)) {
    throw new CloudSqlDeletionRefusedError(`${name} is stopped, and Cloud SQL only turns deletion protection off on a `
      + `running instance. Nothing was deleted. Start ${name} in the Google Cloud console and delete it again.`);
  }
  let patch: SqlOperation;
  try {
    patch = await input.http.json<SqlOperation>(base + encodeURIComponent(name), {
      method: 'PATCH', body: { settings: { deletionProtectionEnabled: false } }, signal: input.signal,
    });
  } catch (error) {
    throw new CloudSqlDeletionRefusedError(`Cloud SQL did not turn deletion protection off on ${name}, so Soldeck did not `
      + `delete it. Google said: ${error instanceof Error ? error.message : 'unknown error'}.`, { cause: error });
  }
  const failed = await waitFor(input, patch, `turning deletion protection off on ${name}`);
  if (failed) {
    throw new CloudSqlDeletionRefusedError(`Cloud SQL did not turn deletion protection off on ${name}, so Soldeck did not `
      + `delete it. Google said: ${failed}.`);
  }
  return `Turned deletion protection off on ${name} just before deleting it.`;
}

export async function deleteCloudSqlInstances(input: DeleteCloudSqlInstancesInput): Promise<string[]> {
  const logs: string[] = [];
  const base = `${API}${encodeURIComponent(input.projectId)}/instances/`;
  for (const replica of input.deletions.replicas) {
    input.signal?.throwIfAborted();
    if (input.unprotect?.has(replica.name)) {
      const instance = await readInstance(input, replica.name);
      if (instance?.settings?.deletionProtectionEnabled === true) {
        logs.push(await turnOffDeletionProtection(input, base, replica.name, instance));
      }
    }
    let operation: SqlOperation;
    try {
      operation = await input.http.json<SqlOperation>(base + encodeURIComponent(replica.name), { method: 'DELETE', signal: input.signal });
    } catch (error) {
      if (isNotFound(error)) { logs.push(`Read replica ${replica.name} was already deleted.`); continue; }
      throw new CloudSqlDeletionRefusedError(`Cloud SQL did not delete the read replica ${replica.name}, so Soldeck stopped ` +
        `before deleting ${replica.primaryName}. Google said: ${error instanceof Error ? error.message : 'unknown error'}.`, { cause: error });
    }
    const failed = await waitFor(input, operation, `deleting the read replica ${replica.name}`);
    if (failed && await readInstance(input, replica.name)) {
      throw new CloudSqlDeletionRefusedError(`Cloud SQL did not delete the read replica ${replica.name}, so Soldeck stopped ` +
        `before deleting ${replica.primaryName}. Google said: ${failed}.`);
    }
    logs.push(`Deleted read replica ${replica.name}.`);
  }

  for (const primary of input.deletions.primaries) {
    input.signal?.throwIfAborted();
    const backup = input.choices.get(primary.name);
    if (!backup) throw new DatabaseDeletionChoiceMissingError([primary.name]);
    const instance = await readInstance(input, primary.name);
    if (!instance) { logs.push(`Cloud SQL instance ${primary.name} was already deleted.`); continue; }

    if (instance.settings?.deletionProtectionEnabled === true && input.unprotect?.has(primary.name)) {
      logs.push(await turnOffDeletionProtection(input, base, primary.name, instance));
    }

    if (backup.mode === 'final_backup' && backup.keepExistingBackups && instance.settings?.retainBackupsOnDelete !== true) {
      if (isStopped(instance)) {
        throw new CloudSqlDeletionRefusedError(`${primary.name} is stopped, and Cloud SQL only accepts "keep the existing backups" ` +
          `on a running instance. Nothing was deleted. Start ${primary.name} and delete it again, or delete it again without ` +
          'keeping the existing backups (the final backup is still taken).');
      }
      let patch: SqlOperation;
      try {
        patch = await input.http.json<SqlOperation>(base + encodeURIComponent(primary.name), {
          method: 'PATCH', body: { settings: { retainBackupsOnDelete: true } }, signal: input.signal,
        });
      } catch (error) {
        throw new CloudSqlDeletionRefusedError(`Cloud SQL did not agree to keep the existing backups of ${primary.name}, so ` +
          `Soldeck did not delete it. Google said: ${error instanceof Error ? error.message : 'unknown error'}.`, { cause: error });
      }
      const failed = await waitFor(input, patch, `keeping the existing backups of ${primary.name}`);
      if (failed) {
        throw new CloudSqlDeletionRefusedError(`Cloud SQL did not agree to keep the existing backups of ${primary.name}, so ` +
          `Soldeck did not delete it. Google said: ${failed}.`);
      }
      logs.push(`Cloud SQL keeps the existing backups of ${primary.name} after deletion.`);
    }

    const url = new URL(base + encodeURIComponent(primary.name));
    if (backup.mode === 'final_backup') {
      url.searchParams.set('enableFinalBackup', 'true');
      url.searchParams.set('finalBackupTtlDays', String(backup.retentionDays));
      url.searchParams.set('finalBackupDescription', `Final backup of ${primary.name}, taken by Soldeck when the database was deleted`);
    } else {
      url.searchParams.set('enableFinalBackup', 'false');
    }
    let operation: SqlOperation;
    try {
      operation = await input.http.json<SqlOperation>(url.toString(), { method: 'DELETE', signal: input.signal });
    } catch (error) {
      if (isNotFound(error)) { logs.push(`Cloud SQL instance ${primary.name} was already deleted.`); continue; }
      const said = error instanceof Error ? error.message : 'unknown error';
      throw new CloudSqlDeletionRefusedError(backup.mode === 'final_backup'
        ? `Cloud SQL could not take a final backup of ${primary.name}, so Soldeck did not delete it. Google said: ${said}. ${options(primary.name)}`
        : `Cloud SQL did not delete ${primary.name}. Google said: ${said}.`, { cause: error });
    }
    const failed = await waitFor(input, operation, `deleting ${primary.name}`);
    if (failed) {
      if (await readInstance(input, primary.name)) {
        throw new CloudSqlDeletionRefusedError(backup.mode === 'final_backup'
          ? `Cloud SQL could not take a final backup of ${primary.name}, so it was not deleted. Google said: ${failed}. ${options(primary.name)}`
          : `Cloud SQL did not delete ${primary.name}. Google said: ${failed}.`);
      }
      logs.push(`Cloud SQL deleted ${primary.name} but reported: ${failed}. Check "Backups of deleted databases" for its final backup.`);
      continue;
    }
    logs.push(backup.mode === 'final_backup'
      ? `Deleted ${primary.name}. Cloud SQL keeps its final backup for ${backup.retentionDays} ${backup.retentionDays === 1 ? 'day' : 'days'}.`
      : `Deleted ${primary.name} without a final backup.`);
  }
  return logs;
}
