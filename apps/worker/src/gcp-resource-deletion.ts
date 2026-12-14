/**
 * "Delete this discovered resource in Google as the user".
 *
 * One call deletes one Cloud Run service, Cloud Run job, Cloud SQL instance, Secret Manager
 * secret or Cloud Scheduler job through its Google API with the signed-in account's own credentials (no service account
 * is impersonated), and returns once Google finished: long-running operations are polled to the
 * end. A resource that is already gone counts as deleted, so calling again is safe.
 *
 * Google decides. A refusal (missing permission, deletion protection, an organization policy)
 * comes back as `GoogleResourceDeletionError` with Google's reason in plain words. Nothing is
 * switched off to make a delete go through.
 */
import {
  GoogleResourceDeletionError,
  type GoogleResourceDeletion, type GoogleResourceDeletionOptions, type GoogleResourceDeletionPort, type GoogleResourceTarget,
} from '../../../packages/core/src/external-resources';
import {
  CloudSqlDeletionRefusedError, CloudSqlHttpError, deleteCloudSqlInstances, type CloudSqlHttp,
} from './cloud-sql-instance-deletion';
import { GcpApiError, GcpReadUnavailableError } from '@soldeck/gcp/gcp-api-error';
import { GcpCredentialsError } from '@soldeck/gcp/gcp-user-credentials';
import { GcpUserTokenProvider } from '@soldeck/gcp/gcp-token-provider';
import { sleepWithSignal } from './structural-transient-retry';

const RUN_API = 'https://run.googleapis.com/v2/';
const SQL_API = 'https://sqladmin.googleapis.com/v1/projects/';
const SECRETS_API = 'https://secretmanager.googleapis.com/v1/projects/';
const SCHEDULER_API = 'https://cloudscheduler.googleapis.com/v1/projects/';

interface RunOperation { name?: string; done?: boolean; error?: { message?: string } }
interface SqlInstance { name?: string; settings?: { deletionProtectionEnabled?: boolean } }

export interface GcpResourceDeletionOptions {
  pollIntervalMs?: number;
  /** How long a Cloud Run delete may take before Soldeck stops waiting. */
  runTimeoutMs?: number;
  /** How long a Cloud SQL delete (with its final backup) may take. */
  sqlTimeoutMs?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

const KIND: Record<GoogleResourceTarget['resourceType'], string> = {
  service: 'Cloud Run service', job: 'Cloud Run job', database: 'Cloud SQL instance', secret: 'secret',
  schedule: 'Cloud Scheduler job',
};

export class GcpResourceDeletionAdapter implements GoogleResourceDeletionPort {
  constructor(
    private readonly tokens: Pick<GcpUserTokenProvider, 'requestJson'> = new GcpUserTokenProvider(),
    private readonly options: GcpResourceDeletionOptions = {},
  ) {}

  async deleteResourceInGoogleAsUser(target: GoogleResourceTarget, options: GoogleResourceDeletionOptions = {}): Promise<GoogleResourceDeletion> {
    try {
      switch (target.resourceType) {
        case 'service': return await this.deleteRun(target, 'services', options.signal);
        case 'job': return await this.deleteRun(target, 'jobs', options.signal);
        case 'secret': return await this.deleteSecret(target, options.signal);
        case 'database': return await this.deleteDatabase(target, options);
        case 'schedule': return await this.deleteSchedule(target, options.signal);
      }
    } catch (error) {
      throw this.refusal(error, target);
    }
  }

  /** Google's answer as the error the Operation shows. */
  private refusal(error: unknown, target: GoogleResourceTarget): unknown {
    if (error instanceof GoogleResourceDeletionError) return error;
    if (error instanceof GcpCredentialsError) return new GoogleResourceDeletionError('sign_in_required', error.message);
    if (!(error instanceof GcpApiError)) return error;
    // A 403 already reads "Your Google account doesn't have <permission> on <resource>." (gcp-denied.ts).
    if (error.status === 403) return new GoogleResourceDeletionError('permission_denied', error.message);
    // A read (the resource, or the progress of its deletion) that Google still did not answer: say which.
    if (error instanceof GcpReadUnavailableError) {
      return new GoogleResourceDeletionError('unavailable', `${error.message} Check ${target.nativeName} in Google Cloud before deleting it again.`);
    }
    if (error.status === 429 || error.status >= 500) {
      return new GoogleResourceDeletionError('unavailable',
        `Google Cloud could not be reached to delete ${target.nativeName}. Check it in Google Cloud, then delete it again.`);
    }
    return new GoogleResourceDeletionError('refused',
      `Google Cloud did not delete the ${KIND[target.resourceType]} ${target.nativeName}. Google said: ${error.message}`);
  }

  private gone(target: GoogleResourceTarget): GoogleResourceDeletion {
    return { alreadyGone: true, logs: [`The ${KIND[target.resourceType]} ${target.nativeName} was already deleted in Google Cloud.`] };
  }

  private async deleteRun(target: GoogleResourceTarget, collection: 'services' | 'jobs', signal?: AbortSignal): Promise<GoogleResourceDeletion> {
    const url = `${RUN_API}projects/${encodeURIComponent(target.projectId)}/locations/${encodeURIComponent(target.region)}` +
      `/${collection}/${encodeURIComponent(target.nativeName)}`;
    let operation: RunOperation;
    try {
      operation = await this.tokens.requestJson<RunOperation>(target.projectId, url, { method: 'DELETE', signal });
    } catch (error) {
      if (error instanceof GcpApiError && error.status === 404) return this.gone(target);
      throw error;
    }
    const sleep = this.options.sleep ?? sleepWithSignal;
    const deadline = Date.now() + (this.options.runTimeoutMs ?? 10 * 60_000);
    while (!operation.done) {
      if (!operation.name) break; // No operation to follow: Google accepted the delete.
      if (Date.now() > deadline) {
        throw new GoogleResourceDeletionError('unavailable',
          `Google Cloud accepted the delete of ${target.nativeName} but did not finish it in time. Check it in Google Cloud.`);
      }
      await sleep(this.options.pollIntervalMs ?? 2_000, signal);
      operation = await this.tokens.requestJson<RunOperation>(target.projectId, RUN_API + operation.name, { signal });
    }
    if (operation.error?.message) {
      throw new GoogleResourceDeletionError('refused',
        `Google Cloud did not delete the ${KIND[target.resourceType]} ${target.nativeName}. Google said: ${operation.error.message}`);
    }
    return { alreadyGone: false, logs: [`Deleted the ${KIND[target.resourceType]} ${target.nativeName} in ${target.region}.`] };
  }

  private async deleteSecret(target: GoogleResourceTarget, signal?: AbortSignal): Promise<GoogleResourceDeletion> {
    const url = `${SECRETS_API}${encodeURIComponent(target.projectId)}/secrets/${encodeURIComponent(target.nativeName)}`;
    try {
      await this.tokens.requestJson<unknown>(target.projectId, url, { method: 'DELETE', signal });
    } catch (error) {
      if (error instanceof GcpApiError && error.status === 404) return this.gone(target);
      throw error;
    }
    return { alreadyGone: false, logs: [`Deleted the secret ${target.nativeName} and every version of it.`] };
  }

  /** `DELETE .../locations/{location}/jobs/{name}`: Cloud Scheduler answers at once with an empty body. */
  private async deleteSchedule(target: GoogleResourceTarget, signal?: AbortSignal): Promise<GoogleResourceDeletion> {
    const url = `${SCHEDULER_API}${encodeURIComponent(target.projectId)}/locations/${encodeURIComponent(target.region)}` +
      `/jobs/${encodeURIComponent(target.nativeName)}`;
    try {
      await this.tokens.requestJson<unknown>(target.projectId, url, { method: 'DELETE', signal });
    } catch (error) {
      if (error instanceof GcpApiError && error.status === 404) return this.gone(target);
      throw error;
    }
    return { alreadyGone: false, logs: [`Deleted the Cloud Scheduler job ${target.nativeName} in ${target.region}.`] };
  }

  private async deleteDatabase(target: GoogleResourceTarget, options: GoogleResourceDeletionOptions): Promise<GoogleResourceDeletion> {
    const { projectId, nativeName } = target;
    const replicaOf = options.replicaOf ?? null;
    if (!replicaOf && !options.backup) {
      throw new GoogleResourceDeletionError('refused',
        `Soldeck will not delete the Cloud SQL instance ${nativeName} without a backup choice. Delete it again and choose one.`);
    }
    let instance: SqlInstance;
    try {
      instance = await this.tokens.requestJson<SqlInstance>(projectId,
        `${SQL_API}${encodeURIComponent(projectId)}/instances/${encodeURIComponent(nativeName)}`, { signal: options.signal });
    } catch (error) {
      if (error instanceof GcpApiError && error.status === 404) return this.gone(target);
      throw error;
    }
    // Deletion protection is Google's own lock: say so, never switch it off for the user.
    if (instance.settings?.deletionProtectionEnabled) {
      throw new GoogleResourceDeletionError('refused',
        `Deletion protection is on for ${nativeName} in Google Cloud, so Google will not delete it. ` +
        'Turn deletion protection off for this instance in Google Cloud, then delete it again.');
    }

    // The last "your account may not do this" Google gave, so a 403 on the delete reads as one.
    let denied: string | null = null;
    const http: CloudSqlHttp = {
      json: async <T>(url: string, init: { method?: 'GET' | 'POST' | 'PATCH' | 'DELETE'; body?: unknown; signal?: AbortSignal } = {}) => {
        try {
          return await this.tokens.requestJson<T>(projectId, url, {
            method: init.method ?? 'GET',
            ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
            ...(init.signal ? { signal: init.signal } : {}),
          });
        } catch (error) {
          if (!(error instanceof GcpApiError)) throw error;
          if (error.status === 403) denied = error.message;
          throw new CloudSqlHttpError(error.status, error.message);
        }
      },
    };
    try {
      const logs = await deleteCloudSqlInstances({
        projectId,
        deletions: replicaOf
          ? { primaries: [], replicas: [{ address: nativeName, name: nativeName, primaryName: replicaOf }] }
          : { primaries: [{ address: nativeName, name: nativeName }], replicas: [] },
        choices: new Map(options.backup ? [[nativeName, options.backup]] : []),
        http, signal: options.signal, sleep: this.options.sleep,
        pollIntervalMs: this.options.pollIntervalMs, timeoutMs: this.options.sqlTimeoutMs,
      });
      return { alreadyGone: logs.some(line => line.endsWith('was already deleted.')), logs };
    } catch (error) {
      if (denied) throw new GoogleResourceDeletionError('permission_denied', denied);
      if (error instanceof CloudSqlDeletionRefusedError) {
        // The helper speaks about "stopping before the primary" for a replica it deletes first; here the replica is the target.
        throw new GoogleResourceDeletionError('refused', replicaOf
          ? `Cloud SQL did not delete the read replica ${nativeName}. ${/Google said: .*/.exec(error.message)?.[0] ?? ''}`.trim()
          : error.message);
      }
      if (error instanceof CloudSqlHttpError) throw new GcpApiError(error.message, error.status, 'sqladmin.googleapis.com');
      if (error instanceof Error && /did not finish|did not return an operation/.test(error.message)) {
        throw new GoogleResourceDeletionError('unavailable', error.message);
      }
      throw error;
    }
  }
}
