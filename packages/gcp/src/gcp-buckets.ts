import {
  BucketError, type BucketObjectVersion, type BucketObservation, type BucketsPort,
} from '../../core/src/buckets';
import { explainGoogleRefusal } from './gcp-denied';
import { GcpCredentialsError } from './gcp-user-credentials';
import { GcpUserTokenProvider } from './gcp-token-provider';
import { GoogleInvalidAnswerError, readGoogleError, readGoogleJson } from './google-json';
import { googleFetch, isTransientAnswer, transientReadMessage, type TransientReadOptions } from './transient-read';

const STORAGE_API = 'https://storage.googleapis.com/storage/v1/b';

function isPositiveDecimal(value: unknown): value is string {
  return typeof value === 'string' && /^[1-9][0-9]*$/.test(value);
}

export type Metadata = Awaited<ReturnType<BucketsPort['readBucket']>>;
export type ListOptions = Parameters<BucketsPort['listObjectVersions']>[1];
export type BucketTarget = Parameters<BucketsPort['readBucket']>[0];
type Page = Awaited<ReturnType<BucketsPort['listObjectVersions']>>;
type GcsBucket = Pick<Metadata, 'location' | 'locationType' | 'storageClass' | 'metageneration' | 'timeCreated' | 'updated'> & {
  name: string;
  projectNumber: string;
  iamConfiguration?: { uniformBucketLevelAccess?: { enabled: boolean; lockedTime?: string }; publicAccessPrevention?: string };
  versioning?: { enabled: boolean };
  softDeletePolicy?: Partial<NonNullable<BucketObservation['softDeletePolicy']>>;
  retentionPolicy?: Partial<NonNullable<BucketObservation['retentionPolicy']>>;
  autoclass?: Partial<NonNullable<BucketObservation['autoclass']>>;
  lifecycle?: { rule?: Array<Omit<BucketObservation['lifecycle']['rules'][number], 'summary'>> };
  labels?: Record<string, string>;
};

export class GcpBucketsAdapter implements BucketsPort {
  constructor(
    private readonly tokens: Pick<GcpUserTokenProvider, 'getAccessToken'> = new GcpUserTokenProvider(),
    private readonly fetcher: typeof fetch = fetch,
    /** Waits between tries of a read answered 429 or 5xx (tests shorten them). */
    private readonly readRetry: Omit<TransientReadOptions, 'signal'> = {},
  ) {}

  /** Each try has its own 10 s timeout; a GET is tried again after 429 or 5xx (transient-read.ts), a DELETE is sent once. */
  private async request(projectId: string, url: string, method: 'GET' | 'DELETE', signal?: AbortSignal): Promise<Response> {
    let response: Response;
    try {
      const token = await this.tokens.getAccessToken(projectId, signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000));
      response = await googleFetch(this.fetcher, url, {
        method, ...(signal ? { signal } : {}), headers: { Authorization: `Bearer ${token}` },
      }, { ...this.readRetry, timeoutMs: 10_000 });
    } catch (error) {
      if (error instanceof GcpCredentialsError && (error.status === 401 || error.status === 403)) {
        throw new BucketError('provider_permission_denied', error.message, 403);
      }
      if (signal?.aborted || (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError'))) {
        throw new BucketError('provider_timeout', 'Cloud Storage request timed out.', 504);
      }
      throw new BucketError('provider_unavailable', 'Cloud Storage could not be reached.', 503);
    }
    if (response.ok) return response;
    const body = await readGoogleError(response);
    if (method === 'GET' && isTransientAnswer(response.status, body)) {
      // A read that still failed after its retries: name what could not be read and what to do.
      throw new BucketError(response.status === 408 || response.status === 504 ? 'provider_timeout' : 'provider_unavailable',
        transientReadMessage(url, response.status), response.status === 408 || response.status === 504 ? 504 : 503);
    }
    const reason = body?.error?.errors?.[0]?.reason;
    if (reason === 'objectUnderActiveHold') throw new BucketError('object_hold', 'An object has an active hold.');
    if (reason === 'retentionPolicyNotMet' || reason === 'objectUnderRetention') {
      throw new BucketError('retention_blocked', 'An object is still under retention.');
    }
    if (response.status === 404) throw new BucketError('bucket_missing', 'Cloud Storage resource was not found.', 404);
    if (response.status === 401 || response.status === 403) {
      // Google's own reason for the signed-in account, in plain words (which permission is missing).
      throw new BucketError('provider_permission_denied',
        explainGoogleRefusal(response.status, body)?.message ?? 'Cloud Storage refused this for your Google account.', 403);
    }
    if (response.status === 412) throw new BucketError('metageneration_changed', 'Cloud Storage metadata changed.', 412);
    if (response.status === 409) throw new BucketError('bucket_not_empty', 'Cloud Storage rejected deletion of a nonempty bucket.');
    if (response.status === 408 || response.status === 504) {
      throw new BucketError('provider_timeout', 'Cloud Storage request timed out.', 504);
    }
    if (response.status === 429 || response.status >= 500) {
      throw new BucketError('provider_unavailable', 'Cloud Storage is temporarily unavailable.', 503);
    }
    throw new BucketError('provider_error', 'Cloud Storage rejected the request.', 502);
  }

  private async json<T>(response: Response): Promise<T> {
    try {
      return await readGoogleJson<T>(response);
    } catch (error) {
      if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
        throw new BucketError('provider_timeout', 'Cloud Storage response timed out.', 504);
      }
      throw new BucketError('provider_error', error instanceof GoogleInvalidAnswerError ? error.message : 'Cloud Storage returned an invalid response.', 502);
    }
  }

  async readBucket({ projectId, bucketName }: BucketTarget, signal?: AbortSignal): Promise<Metadata> {
    const response = await this.request(projectId, `${STORAGE_API}/${encodeURIComponent(bucketName)}`, 'GET', signal);
    const body = await this.json<GcsBucket>(response);
    if (!body || body.name !== bucketName || !isPositiveDecimal(body.projectNumber) ||
        !isPositiveDecimal(body.metageneration) || !Number.isFinite(Date.parse(body.timeCreated))) {
      throw new BucketError('provider_error', 'Cloud Storage returned incomplete bucket identity.', 502);
    }
    // GET bucket accepts a globally scoped name. Verify its owner against the selected project.
    const projectResponse = await this.request(projectId,
      `https://cloudresourcemanager.googleapis.com/v1/projects/${encodeURIComponent(projectId)}`, 'GET', signal)
      .catch(error => {
        if (error instanceof BucketError && error.code === 'bucket_missing') {
          throw new BucketError('provider_error', 'The selected Cloud project could not be verified.', 502);
        }
        throw error;
      });
    const project = await this.json<{ projectNumber?: string } | null>(projectResponse);
    if (String(project?.projectNumber) !== String(body.projectNumber)) {
      throw new BucketError('identity_changed', 'The bucket does not belong to the selected project.', 412);
    }
    const rules = (body.lifecycle?.rule ?? []).map(({ action, condition }) => ({
      action, condition,
      summary: [action.type, ...Object.entries(condition).map(([field, value]) => `${field}=${JSON.stringify(value)}`)].join(' '),
    }));
    const uniform = body.iamConfiguration?.uniformBucketLevelAccess;
    return {
      identity: { projectId, projectNumber: body.projectNumber, bucketName: body.name, timeCreated: body.timeCreated },
      metageneration: body.metageneration,
      location: body.location, locationType: body.locationType ?? null, storageClass: body.storageClass ?? null,
      uniformBucketLevelAccess: uniform ? { enabled: uniform.enabled, lockedTime: uniform.lockedTime ?? null } : null,
      publicAccessPrevention: body.iamConfiguration?.publicAccessPrevention ?? null,
      versioning: { enabled: body.versioning?.enabled ?? false },
      softDeletePolicy: body.softDeletePolicy?.retentionDurationSeconds !== undefined ? {
        retentionDurationSeconds: String(body.softDeletePolicy.retentionDurationSeconds),
        effectiveTime: body.softDeletePolicy.effectiveTime ?? null,
      } : null,
      retentionPolicy: body.retentionPolicy ? {
        retentionPeriod: String(body.retentionPolicy.retentionPeriod ?? '0'),
        isLocked: body.retentionPolicy.isLocked ?? false,
        effectiveTime: body.retentionPolicy.effectiveTime ?? null,
      } : null,
      autoclass: body.autoclass ? {
        enabled: body.autoclass.enabled ?? false,
        toggleTime: body.autoclass.toggleTime ?? null,
        terminalStorageClass: body.autoclass.terminalStorageClass ?? null,
        terminalStorageClassUpdateTime: body.autoclass.terminalStorageClassUpdateTime ?? null,
      } : null,
      lifecycle: { ruleCount: rules.length, rules },
      labels: body.labels ?? {}, timeCreated: body.timeCreated, updated: body.updated ?? null,
    };
  }

  /** Names that start with `bucketName` come back in order, so the exact name, when the project has it, is the first. */
  async projectHasBucket({ projectId, bucketName }: BucketTarget, signal?: AbortSignal): Promise<boolean> {
    const query = new URLSearchParams({ project: projectId, prefix: bucketName, maxResults: '1', fields: 'items(name)' });
    const response = await this.request(projectId, `${STORAGE_API}?${query}`, 'GET', signal);
    const body = await this.json<{ items?: Array<{ name?: unknown }> } | null>(response);
    if (!body || typeof body !== 'object' || Array.isArray(body) || (body.items !== undefined && !Array.isArray(body.items))) {
      throw new BucketError('provider_error', 'Cloud Storage returned an invalid bucket listing.', 502);
    }
    return (body.items ?? []).some(item => item?.name === bucketName);
  }

  async listObjectVersions({ projectId, bucketName }: BucketTarget, options: ListOptions): Promise<Page> {
    const query = new URLSearchParams({
      versions: 'true', maxResults: String(options.maxResults),
      fields: 'nextPageToken,items(name,generation,metageneration,size,timeDeleted,temporaryHold,eventBasedHold,retentionExpirationTime)',
    });
    if (options.pageToken) query.set('pageToken', options.pageToken);
    if (options.prefix) query.set('prefix', options.prefix);
    const response = await this.request(projectId, `${STORAGE_API}/${encodeURIComponent(bucketName)}/o?${query}`, 'GET', options.signal);
    const body = await this.json<Partial<Page> | null>(response);
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
        (body.items !== undefined && !Array.isArray(body.items)) ||
        (body.nextPageToken != null && typeof body.nextPageToken !== 'string')) {
      throw new BucketError('provider_error', 'Cloud Storage returned an invalid object listing.', 502);
    }
    const items = (body.items ?? []).map(item => {
      if (!item || typeof item.name !== 'string' || !item.name || !isPositiveDecimal(item.generation) ||
          !isPositiveDecimal(item.metageneration) || typeof item.size !== 'string' || !/^[0-9]+$/.test(item.size)) {
        throw new BucketError('provider_error', 'Cloud Storage returned incomplete object identity.', 502);
      }
      return {
        name: item.name, generation: item.generation, metageneration: item.metageneration, size: item.size,
        timeDeleted: item.timeDeleted ?? null, temporaryHold: item.temporaryHold ?? false,
        eventBasedHold: item.eventBasedHold ?? false, retentionExpirationTime: item.retentionExpirationTime ?? null,
      };
    });
    return { items, nextPageToken: body.nextPageToken ?? null };
  }

  async deleteObjectVersion({ projectId, bucketName }: BucketTarget, object: BucketObjectVersion, signal?: AbortSignal) {
    // Object preconditions cannot atomically assert the parent bucket metageneration.
    // With soft delete enabled, removed generations remain retained until hardDeleteTime.
    if (!isPositiveDecimal(object.generation) || !isPositiveDecimal(object.metageneration)) {
      throw new BucketError('provider_error', 'Cloud Storage returned incomplete object identity.', 502);
    }
    const query = new URLSearchParams({
      generation: object.generation, ifGenerationMatch: object.generation, ifMetagenerationMatch: object.metageneration,
    });
    try {
      await this.request(projectId, `${STORAGE_API}/${encodeURIComponent(bucketName)}/o/${encodeURIComponent(object.name)}?${query}`, 'DELETE', signal);
    } catch (error) {
      if (!(error instanceof BucketError) || error.code !== 'bucket_missing') throw error;
    }
  }

  async deleteBucket({ projectId, bucketName }: BucketTarget, expectedMetageneration: string, signal?: AbortSignal) {
    // GCS supports a metageneration precondition, but has no creation-time/incarnation precondition for live bucket deletion.
    // An enabled soft-delete policy retains the bucket and soft-deleted objects for its retention period.
    const query = new URLSearchParams({ ifMetagenerationMatch: expectedMetageneration });
    await this.request(projectId, `${STORAGE_API}/${encodeURIComponent(bucketName)}?${query}`, 'DELETE', signal);
  }
}
