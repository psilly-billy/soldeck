import {
  SOLDECK_PURPOSE_LABEL, SOLDECK_STATE_BUCKET_PURPOSE, STATE_BUCKET_LABEL_KEY, STATE_BUCKET_LABEL_VALUE,
  STATE_BUCKET_NONCURRENT_VERSIONS_KEPT, StateLocationError, stateBucketNameCandidates,
  type StateObjectMetadata, type StateStoragePort,
} from '@soldeck/core';
import { GcpApiError } from '@soldeck/gcp/gcp-api-error';
import { GcpCredentialsError } from '@soldeck/gcp/gcp-user-credentials';
import type { GcpUserTokenProvider } from '@soldeck/gcp/gcp-token-provider';

const STORAGE_API = 'https://storage.googleapis.com/storage/v1';
const OBJECT_FIELDS = 'name,generation,size,crc32c,md5Hash';

export type StateBucketTokenProvider = Pick<GcpUserTokenProvider, 'requestJson'>;

export interface EnsuredStateBucket {
  bucket: string;
  /** True only when this call created the bucket (then the operation log says so). */
  created: boolean;
  projectNumber: string;
}

/** The one sentence an operation shows when it created the state bucket. */
export function stateBucketCreatedNote(bucket: string, projectId: string): string {
  return `Soldeck created the bucket ${bucket} in ${projectId} to keep its record of what it creates. It is private.`;
}

interface StateBucketMetadata {
  name?: string;
  projectNumber?: string | number;
  location?: string;
  labels?: Record<string, string>;
  versioning?: { enabled?: boolean };
  iamConfiguration?: { publicAccessPrevention?: string; uniformBucketLevelAccess?: { enabled?: boolean } };
  lifecycle?: { rule?: Array<{ action?: { type?: string }; condition?: Record<string, unknown> }> };
}

/** The settings every Soldeck state bucket has. */
export function stateBucketSettings() {
  return {
    // The purpose label lets Soldeck recognise the bucket as a state bucket from its labels alone.
    labels: { [STATE_BUCKET_LABEL_KEY]: STATE_BUCKET_LABEL_VALUE, [SOLDECK_PURPOSE_LABEL]: SOLDECK_STATE_BUCKET_PURPOSE },
    iamConfiguration: { uniformBucketLevelAccess: { enabled: true }, publicAccessPrevention: 'enforced' },
    versioning: { enabled: true },
    lifecycle: {
      rule: [{
        action: { type: 'Delete' },
        condition: { numNewerVersions: STATE_BUCKET_NONCURRENT_VERSIONS_KEPT, isLive: false },
      }],
    },
  };
}

function isOurs(bucket: StateBucketMetadata, projectNumber: string) {
  return String(bucket.projectNumber ?? '') === projectNumber && bucket.labels?.[STATE_BUCKET_LABEL_KEY] === STATE_BUCKET_LABEL_VALUE;
}

/** Private (public access prevention enforced, uniform access) and versioned. */
function isPrivateAndVersioned(bucket: StateBucketMetadata) {
  return bucket.iamConfiguration?.publicAccessPrevention === 'enforced' &&
    bucket.iamConfiguration?.uniformBucketLevelAccess?.enabled === true &&
    bucket.versioning?.enabled === true;
}

function hasLifecycle(bucket: StateBucketMetadata) {
  return (bucket.lifecycle?.rule ?? []).some(rule => rule.action?.type === 'Delete' &&
    rule.condition?.numNewerVersions === STATE_BUCKET_NONCURRENT_VERSIONS_KEPT && rule.condition?.isLive === false);
}

function hasSafeSettings(bucket: StateBucketMetadata) {
  return isPrivateAndVersioned(bucket) && hasLifecycle(bucket);
}

function refuseUnsafe(name: string): never {
  throw new StateLocationError('unsafe_existing',
    `gs://${name} is labelled for Soldeck but is not private and versioned, so Soldeck will not keep state in it. ` +
    'Check who changed it, then make it private and versioned or remove the soldeck-system label.');
}

function status(error: unknown) {
  return error instanceof GcpApiError || error instanceof GcpCredentialsError ? error.status : undefined;
}

function translate(error: unknown, projectId: string, action: string): never {
  if (error instanceof StateLocationError) throw error;
  if (error instanceof GcpApiError && error.reason === 'SERVICE_DISABLED') {
    throw new StateLocationError('api_disabled', `Turn on the Cloud Storage API in ${projectId} so Soldeck can ${action}.`, { cause: error });
  }
  if (error instanceof GcpApiError && error.reason === 'LOCATION_POLICY_VIOLATED') {
    throw new StateLocationError('region_rejected', `An organization policy does not allow a bucket in this project's default region, so Soldeck could not ${action}.`, { cause: error });
  }
  if (status(error) === 403 || status(error) === 401) {
    const detail = error instanceof Error && error.message ? ` ${error.message}` : '';
    throw new StateLocationError('permission_denied', `Google Cloud did not let your Google account ${action}.${detail}`, { cause: error });
  }
  const detail = error instanceof Error && error.message ? ` ${error.message}` : '';
  throw new StateLocationError('failed', `Soldeck could not ${action}.${detail}`, { cause: error });
}

/**
 * Creates (or reuses) the private OpenTofu state bucket inside `projectId`, as the signed-in Google
 * account. Called lazily, only when the first change in a project needs it: never when a project is
 * connected and never by a background job. Access to the bucket is the account's own project access;
 * Soldeck adds no binding.
 *
 * Name: `<projectId>-soldeck-state`, or a deterministic suffixed name when that name belongs to
 * someone else. An existing bucket is reused only when it is in this project (same project
 * number) and labelled `soldeck-system=true`. Such a bucket that is public or unversioned is
 * refused; only a drifted old-version cleanup rule is put back. Never deletes anything.
 *
 * Exported so an operator can run it against one project directly; it records nothing in the
 * database.
 *
 * `readOnly`: only reads. Returns an existing bucket Soldeck may use (a drifted cleanup rule is left
 * as it is), or null where it would have created one. Used by previews that wait for approval.
 */
export async function ensureProjectStateBucket(
  tokenProvider: StateBucketTokenProvider,
  target: { projectId: string; region: string },
  options: { readOnly: true },
): Promise<EnsuredStateBucket | null>;
export async function ensureProjectStateBucket(
  tokenProvider: StateBucketTokenProvider,
  target: { projectId: string; region: string },
  options?: { readOnly?: false },
): Promise<EnsuredStateBucket>;
export async function ensureProjectStateBucket(
  tokenProvider: StateBucketTokenProvider,
  target: { projectId: string; region: string },
  options: { readOnly?: boolean } = {},
): Promise<EnsuredStateBucket | null> {
  const { projectId, region } = target;
  if (!/^[a-z]+-[a-z]+[0-9]+$/.test(region)) throw new StateLocationError('failed', 'The project has no valid default region.');
  const project = await tokenProvider.requestJson<{ projectNumber?: string }>(projectId,
    `https://cloudresourcemanager.googleapis.com/v1/projects/${encodeURIComponent(projectId)}`)
    .catch(error => translate(error, projectId, 'read the project number'));
  const projectNumber = String(project.projectNumber ?? '');
  const candidates = stateBucketNameCandidates(projectId, projectNumber);
  const settings = stateBucketSettings();

  let chosen: { bucket: string; created: boolean } | null = null;
  for (const name of candidates) {
    const url = `${STORAGE_API}/b/${encodeURIComponent(name)}`;
    let existing: StateBucketMetadata | null = null;
    let unreadable = false;
    try {
      existing = await tokenProvider.requestJson<StateBucketMetadata>(projectId, url);
    } catch (error) {
      if (status(error) === 404) existing = null;
      // 403: either another project's bucket or a missing permission; creating tells them apart.
      else if (status(error) === 403) unreadable = true;
      else translate(error, projectId, 'check the state bucket');
    }
    if (existing) {
      if (!isOurs(existing, projectNumber)) continue; // Taken by someone else: try the next name.
      // A public or unversioned bucket is refused, never "fixed": its contents may already be exposed.
      if (!isPrivateAndVersioned(existing)) refuseUnsafe(name);
      if (!hasLifecycle(existing) && !options.readOnly) {
        // Only the old-version cleanup rule drifted: put it back.
        try {
          existing = await tokenProvider.requestJson<StateBucketMetadata>(projectId, url, {
            method: 'PATCH', body: JSON.stringify({ lifecycle: settings.lifecycle }),
          });
        } catch (error) {
          translate(error, projectId, `restore the old-version cleanup rule of gs://${name}`);
        }
        if (!hasSafeSettings(existing)) refuseUnsafe(name);
      }
      chosen = { bucket: name, created: false };
      break;
    }
    // A name that is free (or unreadable) would be created here: a read-only call stops instead.
    if (options.readOnly) return null;
    try {
      const created = await tokenProvider.requestJson<StateBucketMetadata>(projectId,
        `${STORAGE_API}/b?project=${encodeURIComponent(projectId)}`, {
          method: 'POST', body: JSON.stringify({ name, location: region, ...settings }),
        });
      if (!isOurs(created, projectNumber) || !hasSafeSettings(created)) {
        throw new StateLocationError('failed', `Cloud Storage created gs://${name} without the requested settings.`);
      }
      chosen = { bucket: name, created: true };
      break;
    } catch (error) {
      if (status(error) === 409) {
        if (unreadable) continue; // Exists and we cannot read it: someone else's.
        // Created concurrently by another worker: re-read and apply the same ownership checks.
        const raced = await tokenProvider.requestJson<StateBucketMetadata>(projectId, url)
          .catch(readError => translate(readError, projectId, 'check the state bucket'));
        if (!isOurs(raced, projectNumber)) continue;
        if (!isPrivateAndVersioned(raced)) refuseUnsafe(name);
        chosen = { bucket: name, created: false };
        break;
      }
      if (status(error) === 403) {
        throw new StateLocationError('permission_denied',
          `Your Google account doesn't have storage.buckets.create in ${projectId}, so Soldeck cannot create the private bucket where it keeps its record of what it creates.`,
          { cause: error });
      }
      translate(error, projectId, 'create the state bucket');
    }
  }
  if (!chosen) {
    throw new StateLocationError('name_unavailable',
      `Every state bucket name Soldeck tries for ${projectId} is already used by someone else.`);
  }

  return { ...chosen, projectNumber };
}

function toMetadata(object: { name?: string; generation?: string; size?: string; crc32c?: string; md5Hash?: string }): StateObjectMetadata {
  if (!object.name || !object.generation || !/^[1-9][0-9]*$/.test(object.generation) || !/^[0-9]+$/.test(object.size ?? '')) {
    throw new Error('Cloud Storage returned incomplete object metadata.');
  }
  return {
    name: object.name, generation: object.generation, size: object.size!,
    ...(object.crc32c ? { crc32c: object.crc32c } : {}), ...(object.md5Hash ? { md5Hash: object.md5Hash } : {}),
  };
}

/**
 * Cloud Storage for Soldeck's state buckets, as the signed-in Google account. Also serves "Move
 * state to this project". There is no delete method, and the only write is the move's note.
 */
export class GcpStateStorage implements StateStoragePort {
  constructor(private readonly tokenProvider: StateBucketTokenProvider) {}

  async ensureProjectBucket(target: { projectId: string; region: string }) {
    const { bucket, created } = await ensureProjectStateBucket(this.tokenProvider, target);
    return { bucket, created };
  }

  /** The project's existing records bucket, or null. Only reads. */
  async findProjectBucket(target: { projectId: string; region: string }) {
    const found = await ensureProjectStateBucket(this.tokenProvider, target, { readOnly: true });
    return found && { bucket: found.bucket, created: false };
  }

  async listObjects(bucket: string, prefix: string) {
    const objects: StateObjectMetadata[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < 1000; page++) {
      const url = new URL(`${STORAGE_API}/b/${encodeURIComponent(bucket)}/o`);
      url.searchParams.set('prefix', prefix);
      url.searchParams.set('fields', `items(${OBJECT_FIELDS}),nextPageToken`);
      if (pageToken) url.searchParams.set('pageToken', pageToken);
      const listed = await this.tokenProvider.requestJson<{ items?: StateObjectMetadata[]; nextPageToken?: string }>(null, url.toString());
      objects.push(...(listed.items ?? []).map(toMetadata));
      if (!listed.nextPageToken) return objects;
      pageToken = listed.nextPageToken;
    }
    throw new Error(`Listing gs://${bucket}/${prefix} did not finish.`);
  }

  async readObject(bucket: string, name: string) {
    try {
      return toMetadata(await this.tokenProvider.requestJson<StateObjectMetadata>(null,
        `${STORAGE_API}/b/${encodeURIComponent(bucket)}/o/${encodeURIComponent(name)}?fields=${OBJECT_FIELDS}`));
    } catch (error) {
      if (status(error) === 404) return null;
      throw error;
    }
  }

  async copyObject(sourceBucket: string, source: StateObjectMetadata, destinationBucket: string) {
    const base = `${STORAGE_API}/b/${encodeURIComponent(sourceBucket)}/o/${encodeURIComponent(source.name)}` +
      `/rewriteTo/b/${encodeURIComponent(destinationBucket)}/o/${encodeURIComponent(source.name)}`;
    let rewriteToken: string | undefined;
    for (let round = 0; round < 100; round++) {
      const url = new URL(base);
      url.searchParams.set('sourceGeneration', source.generation);
      url.searchParams.set('ifSourceGenerationMatch', source.generation);
      if (rewriteToken) url.searchParams.set('rewriteToken', rewriteToken);
      const result = await this.tokenProvider.requestJson<{
        done?: boolean; rewriteToken?: string; resource?: StateObjectMetadata;
      }>(null, url.toString(), { method: 'POST', body: '{}' }).catch(error => {
        if (status(error) === 412 || status(error) === 404) {
          throw new Error(`${source.name} changed during the move. Try again when nothing is running`);
        }
        throw error;
      });
      if (result.done) {
        if (!result.resource) throw new Error('Cloud Storage did not describe the copied object.');
        return toMetadata(result.resource);
      }
      rewriteToken = result.rewriteToken;
      if (!rewriteToken) throw new Error('Cloud Storage stopped the copy without a continuation token.');
    }
    throw new Error(`Copying ${source.name} did not finish.`);
  }

  /** Media upload of the state-move note, only at `ifGenerationMatch` ('0': only when absent). Never retried blind. */
  async writeMovedMarker(bucket: string, name: string, bytes: Buffer, ifGenerationMatch: string) {
    const url = new URL(`https://storage.googleapis.com/upload/storage/v1/b/${encodeURIComponent(bucket)}/o`);
    url.searchParams.set('uploadType', 'media');
    url.searchParams.set('name', name);
    url.searchParams.set('ifGenerationMatch', ifGenerationMatch);
    url.searchParams.set('fields', OBJECT_FIELDS);
    const written = await this.tokenProvider.requestJson<StateObjectMetadata>(null, url.toString(), {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: new Uint8Array(bytes),
    }).catch(error => {
      if (status(error) === 412) throw new Error(`${name} was written by someone else at the same time`);
      throw error;
    });
    return toMetadata(written);
  }
}
