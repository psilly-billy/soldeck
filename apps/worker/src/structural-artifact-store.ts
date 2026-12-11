import { createHash } from 'node:crypto';
import { googleFetch, MAX_GOOGLE_READ_MS, type TransientReadOptions } from './transient-read';
import {
  runtimeIamLedgerObjectKey,
  structuralArtifactSegment,
  structuralPlanObjectKey,
  structuralPlanScopePrefix,
  type EnvironmentStateArtifactScope,
} from '@soldeck/core';

type StorageError = { kind: 'storage_error'; error: Error };
type Missing = { kind: 'not_found' };
type Conflict = { kind: 'conflict' };
type Found<T> = { kind: 'ok'; value: T };
export interface ArtifactObject {
  bytes: Buffer;
  generation: string;
  /** When Cloud Storage wrote this generation (its `updated` time, RFC 3339), when the store knows it. */
  updated?: string;
}
/** An object's generation and Cloud Storage time, without its bytes. */
export interface ArtifactStat { generation: string; updated?: string }

export interface StructuralArtifactStore {
  get(key: string): Promise<Found<ArtifactObject> | Missing | StorageError>;
  putImmutable(key: string, bytes: Buffer): Promise<Found<string> | Conflict | StorageError>;
  put(key: string, bytes: Buffer, ifGenerationMatch: string): Promise<Found<string> | Conflict | StorageError>;
  exists(key: string): Promise<Found<boolean> | StorageError>;
  /** The object's generation and `updated` time without reading its bytes. Optional: callers fall back to `get`. */
  stat?(key: string): Promise<Found<ArtifactStat> | Missing | StorageError>;
  list(prefix: string): Promise<Found<string[]> | StorageError>;
  /**
   * Deletes the object only while its generation is `ifGenerationMatch`. `conflict`: it was replaced
   * meanwhile and stays; `not_found`: it is gone already. Used for OpenTofu's state lock only
   * (`tofu-state-lock.ts`).
   */
  remove?(key: string, ifGenerationMatch: string): Promise<Found<true> | Missing | Conflict | StorageError>;
  /** The bucket's access was granted at this time (see `GcsStructuralArtifactStore`). */
  expectAccessPropagation?(grantedAtMs: number): void;
  /** Which bucket this is (`gs://<bucket>`), for stores that are made anew for each use. */
  readonly location?: string;
}

type Scope = EnvironmentStateArtifactScope;
export const artifactSegment = structuralArtifactSegment;
export const structuralPlanPrefix = structuralPlanScopePrefix;
export function structuralPlanKey(scope: Scope, planRef: string) {
  return structuralPlanObjectKey(scope, planRef);
}

export function runtimeIamLedgerKey(scope: Scope) {
  return runtimeIamLedgerObjectKey(scope);
}

export function artifactDigest(bytes: Buffer) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function artifactJson(value: unknown) {
  return Buffer.from(JSON.stringify(value));
}

export async function readArtifact(store: StructuralArtifactStore, key: string): Promise<ArtifactObject | null> {
  const result = await store.get(key);
  if (result.kind === 'storage_error') throw result.error;
  return result.kind === 'ok' ? result.value : null;
}

export class ArtifactConflictError extends Error {}

export function writtenGeneration(result: Found<string> | Conflict | StorageError) {
  if (result.kind === 'storage_error') throw result.error;
  if (result.kind === 'conflict') throw new ArtifactConflictError('Structural artifact changed concurrently. Retry from durable state.');
  return result.value;
}

/**
 * One request with the signed-in account's token. An explicit HTTP 401 refreshes the token and
 * sends it once more, also for a mutation. A read (GET) is tried again after 429 or 5xx
 * (transient-read.ts); a mutation is sent once here (the callers retry their guarded writes).
 */
export async function requestWithRefresh(
  resolveToken: (refresh: boolean) => Promise<string>,
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit = {},
  readRetry: Omit<TransientReadOptions, 'signal'> = {},
) {
  // One time budget for the request and its re-send after a sign-in refresh (transient-read.ts).
  const deadlineAt = (readRetry.now ?? Date.now)() + MAX_GOOGLE_READ_MS;
  const request = async (refresh: boolean) => {
    const headers = new Headers(init.headers);
    headers.set('Authorization', 'Bearer ' + await resolveToken(refresh));
    return googleFetch(fetchImpl, url, { ...init, headers }, { ...readRetry, timeoutMs: 15_000, deadlineAt });
  };
  const response = await request(false);
  if (response.status !== 401) return response;
  await response.body?.cancel().catch(() => {});
  return request(true);
}

function generation(value: unknown): string {
  if (typeof value !== 'string' || !/^[1-9][0-9]*$/.test(value)) throw new Error('GCS returned an invalid object generation.');
  return value;
}

/** Cloud Storage's `updated` time of an object, when it is a valid time. */
function updatedTime(value: unknown): { updated?: string } {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? { updated: value } : {};
}

function storageError(operation: string, cause: unknown): StorageError {
  // Keep the reason (for example the HTTP status) in the message: it is what the operator sees.
  const detail = cause instanceof Error && cause.message ? ` ${cause.message}` : '';
  return { kind: 'storage_error', error: new Error(`Structural artifact storage ${operation} failed.${detail}`, { cause }) };
}

/** Waits between write attempts (25 s in all). Only the retryable failures below use them. */
export const ARTIFACT_WRITE_RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 10_000] as const;
/** Per-object rate limiting and transient server errors. A 412 is never among them. */
const TRANSIENT_WRITE_STATUSES = new Set([429, 500, 502, 503, 504]);
/** How long after the state bucket was created or its access granted a 403 on a write is treated as IAM propagation. */
export const ACCESS_PROPAGATION_WINDOW_MS = 10 * 60_000;

class RetryableWriteError extends Error {
  constructor(message: string, readonly mayHaveLanded: boolean, options?: ErrorOptions) {
    super(message, options);
  }
}

export interface GcsArtifactStoreOptions {
  /**
   * Where Cloud Storage answers. Default `https://storage.googleapis.com`. OpenTofu's state lock
   * must live where OpenTofu's gcs backend looks, which `GOOGLE_BACKEND_STORAGE_CUSTOM_ENDPOINT`
   * may change (see `tofu-command.ts`).
   */
  origin?: string;
  /** Delays between write attempts; `[]` turns retries off. */
  retryDelaysMs?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export class GcsStructuralArtifactStore implements StructuralArtifactStore {
  private readonly objectsUrl: string;
  private readonly uploadsUrl: string;
  private readonly retryDelaysMs: readonly number[];
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private forbiddenRetryUntil = 0;
  readonly location: string;

  constructor(
    bucket: string,
    private readonly resolveToken: (refresh: boolean) => Promise<string>,
    private readonly fetchImpl: typeof fetch = fetch,
    options: GcsArtifactStoreOptions = {},
  ) {
    if (!bucket.trim()) throw new Error('Configure a GCS bucket for structural artifacts.');
    this.location = `gs://${bucket}`;
    const path = '/storage/v1/b/' + encodeURIComponent(bucket) + '/o';
    const origin = (options.origin ?? 'https://storage.googleapis.com').replace(/\/+$/, '');
    this.objectsUrl = origin + path;
    this.uploadsUrl = origin + '/upload' + path;
    this.retryDelaysMs = options.retryDelaysMs ?? ARTIFACT_WRITE_RETRY_DELAYS_MS;
    this.sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
    this.now = options.now ?? Date.now;
  }

  /**
   * The bucket was just created or the runtime account was just granted access to it (at
   * `grantedAtMs`). Until `ACCESS_PROPAGATION_WINDOW_MS` later, a 403 on a write is retried like a
   * transient error, because bucket IAM changes can take a while to reach every Cloud Storage
   * frontend. Outside that window a 403 fails at once.
   */
  expectAccessPropagation(grantedAtMs: number) {
    this.forbiddenRetryUntil = Math.max(this.forbiddenRetryUntil, grantedAtMs + ACCESS_PROPAGATION_WINDOW_MS);
  }

  /** Reads (GET) are tried again after 429 or 5xx; uploads and deletes are retried by `put` and `remove`. */
  private request(url: string, init?: RequestInit) {
    return requestWithRefresh(this.resolveToken, this.fetchImpl, url, init, { sleep: this.sleep });
  }

  async get(key: string): ReturnType<StructuralArtifactStore['get']> {
    try {
      const url = this.objectsUrl + '/' + encodeURIComponent(key);
      // Reads are tried again after 429 or 5xx (transient-read.ts); a 412 (the object changed) is not.
      const read = (target: string) => this.request(target);
      const metadata = await read(url + '?fields=generation,updated');
      if (metadata.status === 404) return { kind: 'not_found' };
      if (!metadata.ok) throw new Error(`GCS object metadata returned HTTP ${metadata.status}.`);
      const fields = await metadata.json() as { generation?: unknown; updated?: unknown };
      const match = generation(fields.generation);
      const content = await read(url + '?alt=media&ifGenerationMatch=' + match);
      if (!content.ok) throw new Error(`GCS object read returned HTTP ${content.status}.`);
      return { kind: 'ok', value: { generation: match, bytes: Buffer.from(await content.arrayBuffer()), ...updatedTime(fields.updated) } };
    } catch (error) {
      return storageError('read', error);
    }
  }

  async stat(key: string): Promise<Found<ArtifactStat> | Missing | StorageError> {
    try {
      const response = await this.request(this.objectsUrl + '/' + encodeURIComponent(key) + '?fields=generation,updated');
      if (response.status === 404) return { kind: 'not_found' };
      if (!response.ok) throw new Error(`GCS object metadata returned HTTP ${response.status}.`);
      const fields = await response.json() as { generation?: unknown; updated?: unknown };
      return { kind: 'ok', value: { generation: generation(fields.generation), ...updatedTime(fields.updated) } };
    } catch (error) {
      return storageError('read', error);
    }
  }

  putImmutable(key: string, bytes: Buffer) {
    return this.put(key, bytes, '0');
  }

  /**
   * Conditional upload (`ifGenerationMatch`). Rate limiting (429), transient server errors (5xx),
   * network errors and, shortly after the bucket's access was granted, 403 are retried a bounded
   * number of times with the same precondition, so a retry can never overwrite a newer write. A
   * 412 is a conflict and is never retried. A 412 after an attempt whose outcome is unknown (5xx or
   * network error) is resolved by reading the object: if it already holds exactly these bytes, our
   * earlier attempt landed and its generation is returned; otherwise it is a conflict.
   */
  async put(key: string, bytes: Buffer, ifGenerationMatch: string): ReturnType<StructuralArtifactStore['put']> {
    try {
      if (ifGenerationMatch !== '0') generation(ifGenerationMatch);
    } catch (error) {
      return storageError('write', error);
    }
    const query = new URLSearchParams({ uploadType: 'media', name: key, ifGenerationMatch, fields: 'generation' });
    let mayHaveLanded = false;
    for (let attempt = 0; ; attempt++) {
      try {
        const response = await this.request(this.uploadsUrl + '?' + query, {
          method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: new Uint8Array(bytes),
        }).catch(error => {
          throw new RetryableWriteError(error instanceof Error && error.message ? error.message : 'GCS upload failed.', true, { cause: error });
        });
        if (response.status === 412) {
          return mayHaveLanded ? await this.landedEarlier(key, bytes) : { kind: 'conflict' };
        }
        if (response.ok) return { kind: 'ok', value: generation((await response.json()).generation) };
        await response.body?.cancel().catch(() => {});
        const message = `GCS upload returned HTTP ${response.status}.`;
        if (TRANSIENT_WRITE_STATUSES.has(response.status)) throw new RetryableWriteError(message, response.status !== 429);
        if (response.status === 403 && this.now() < this.forbiddenRetryUntil) throw new RetryableWriteError(message, false);
        throw new Error(message);
      } catch (error) {
        if (!(error instanceof RetryableWriteError) || attempt >= this.retryDelaysMs.length) {
          const tries = attempt > 0 ? ` (after ${attempt + 1} attempts)` : '';
          return storageError('write', error instanceof Error ? new Error(error.message.replace(/\.?$/, `${tries}.`), { cause: error }) : error);
        }
        mayHaveLanded ||= error.mayHaveLanded;
        await this.sleep(this.retryDelaysMs[attempt]);
      }
    }
  }

  /** After a retried write whose earlier attempt may have landed got a 412: did it land with exactly these bytes? */
  private async landedEarlier(key: string, bytes: Buffer): ReturnType<StructuralArtifactStore['put']> {
    const current = await this.get(key);
    if (current.kind === 'storage_error') return current;
    if (current.kind === 'ok' && current.value.bytes.equals(bytes)) return { kind: 'ok', value: current.value.generation };
    return { kind: 'conflict' };
  }

  async exists(key: string): ReturnType<StructuralArtifactStore['exists']> {
    try {
      const response = await this.request(this.objectsUrl + '/' + encodeURIComponent(key) + '?fields=generation');
      if (response.status === 404) return { kind: 'ok', value: false };
      if (!response.ok) throw new Error(`GCS object metadata returned HTTP ${response.status}.`);
      return { kind: 'ok', value: true };
    } catch (error) {
      return storageError('existence check', error);
    }
  }

  /**
   * Conditional delete (`ifGenerationMatch`). Rate limiting, transient server errors and network
   * errors are retried with the same condition; a retry after an attempt that landed finds the object
   * gone (404), which is the same result.
   */
  async remove(key: string, ifGenerationMatch: string): Promise<Found<true> | Missing | Conflict | StorageError> {
    try {
      generation(ifGenerationMatch);
    } catch (error) {
      return storageError('delete', error);
    }
    const url = this.objectsUrl + '/' + encodeURIComponent(key) + '?ifGenerationMatch=' + ifGenerationMatch;
    for (let attempt = 0; ; attempt++) {
      try {
        const response = await this.request(url, { method: 'DELETE' }).catch(error => {
          throw new RetryableWriteError(error instanceof Error && error.message ? error.message : 'GCS delete failed.', true, { cause: error });
        });
        await response.body?.cancel().catch(() => {});
        if (response.status === 404) return { kind: 'not_found' };
        if (response.status === 412) return { kind: 'conflict' };
        if (response.ok) return { kind: 'ok', value: true };
        const message = `GCS delete returned HTTP ${response.status}.`;
        if (TRANSIENT_WRITE_STATUSES.has(response.status)) throw new RetryableWriteError(message, true);
        throw new Error(message);
      } catch (error) {
        if (!(error instanceof RetryableWriteError) || attempt >= this.retryDelaysMs.length) return storageError('delete', error);
        await this.sleep(this.retryDelaysMs[attempt]);
      }
    }
  }

  async list(prefix: string): ReturnType<StructuralArtifactStore['list']> {
    try {
      const keys: string[] = [];
      const query = new URLSearchParams({ prefix, fields: 'items(name),nextPageToken' });
      for (;;) {
        const response = await this.request(this.objectsUrl + '?' + query);
        if (!response.ok) throw new Error(`GCS listing returned HTTP ${response.status}.`);
        const page = await response.json() as { items?: { name: string }[]; nextPageToken?: string };
        keys.push(...(page.items ?? []).map(item => item.name));
        if (!page.nextPageToken) return { kind: 'ok', value: keys };
        query.set('pageToken', page.nextPageToken);
      }
    } catch (error) {
      return storageError('list', error);
    }
  }
}

export class InMemoryStructuralArtifactStore implements StructuralArtifactStore {
  private readonly objects = new Map<string, ArtifactObject>();
  private nextGeneration = 1;

  constructor(
    private readonly failure?: (operation: 'get' | 'put' | 'exists' | 'list' | 'remove', key: string, bytes?: Buffer) => Error | undefined,
    /** The clock for each object's `updated` time, as Cloud Storage keeps it. */
    private readonly now: () => Date = () => new Date(),
  ) {}

  async stat(key: string): Promise<Found<ArtifactStat> | Missing | StorageError> {
    const error = this.failure?.('get', key);
    if (error) return { kind: 'storage_error', error };
    const object = this.objects.get(key);
    return object ? { kind: 'ok', value: { generation: object.generation, updated: object.updated } } : { kind: 'not_found' };
  }

  async get(key: string): ReturnType<StructuralArtifactStore['get']> {
    const error = this.failure?.('get', key);
    if (error) return { kind: 'storage_error', error };
    const object = this.objects.get(key);
    return object
      ? { kind: 'ok', value: { ...object, bytes: Buffer.from(object.bytes) } }
      : { kind: 'not_found' };
  }

  putImmutable(key: string, bytes: Buffer) {
    return this.put(key, bytes, '0');
  }

  async put(key: string, bytes: Buffer, ifGenerationMatch: string): ReturnType<StructuralArtifactStore['put']> {
    const error = this.failure?.('put', key, bytes);
    if (error) return { kind: 'storage_error', error };
    if ((this.objects.get(key)?.generation ?? '0') !== ifGenerationMatch) return { kind: 'conflict' };
    const generation = String(this.nextGeneration++);
    this.objects.set(key, { generation, bytes: Buffer.from(bytes), updated: this.now().toISOString() });
    return { kind: 'ok', value: generation };
  }

  async exists(key: string): ReturnType<StructuralArtifactStore['exists']> {
    const error = this.failure?.('exists', key);
    return error ? { kind: 'storage_error', error } : { kind: 'ok', value: this.objects.has(key) };
  }

  async remove(key: string, ifGenerationMatch: string): Promise<Found<true> | Missing | Conflict | StorageError> {
    const error = this.failure?.('remove', key);
    if (error) return { kind: 'storage_error', error };
    const object = this.objects.get(key);
    if (!object) return { kind: 'not_found' };
    if (object.generation !== ifGenerationMatch) return { kind: 'conflict' };
    this.objects.delete(key);
    return { kind: 'ok', value: true };
  }

  async list(prefix: string): ReturnType<StructuralArtifactStore['list']> {
    const error = this.failure?.('list', prefix);
    return error ? { kind: 'storage_error', error }
      : { kind: 'ok', value: [...this.objects.keys()].filter(key => key.startsWith(prefix)).sort() };
  }
}
