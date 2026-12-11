import { GcpApiError, GcpReadUnavailableError, serviceDisabledError } from './gcp-ops-adapter';

/** What a sync's two readers need from the signed-in account's Google client (`GcpUserTokenProvider`). */
export interface GcpSyncClient {
  getAccessToken(projectId?: string | null, signal?: AbortSignal): Promise<string>;
  requestJson<T>(projectId: string | null, url: string, init?: RequestInit,
    secretsToRedact?: readonly string[], requestTimeoutMs?: number): Promise<T>;
  /** The signed-in account (null: unknown). Two scans share only while it is the same account. */
  signedInAccount?(signal?: AbortSignal): Promise<string | null>;
}

/** The two readers of one sync: the inventory scan and the project map. */
export type SyncReader = 'inventory' | 'architecture';

/**
 * How long after a sync's first read its other scan may still join it. Both are queued together
 * and usually start within a second; a scan that comes later reads Google Cloud alone.
 */
const SHARE_WINDOW_MS = 120_000;

/**
 * APIs whose Service Usage name is their host name, and which answer every read with
 * SERVICE_DISABLED while they are off (read live, locations lists included). Only these are
 * answered without asking Google. Cloud Storage is left out: its listings also answer under the
 * older `storage-api.googleapis.com` name.
 */
const SERVICE_TITLES: Readonly<Record<string, string>> = {
  'run.googleapis.com': 'Cloud Run Admin API',
  'cloudscheduler.googleapis.com': 'Cloud Scheduler API',
  'vpcaccess.googleapis.com': 'Serverless VPC Access API',
  'container.googleapis.com': 'Kubernetes Engine API',
  'compute.googleapis.com': 'Compute Engine API',
  'sqladmin.googleapis.com': 'Cloud SQL Admin API',
  'secretmanager.googleapis.com': 'Secret Manager API',
  'dns.googleapis.com': 'Cloud DNS API',
};

/**
 * The reads of one sync of one project, shared by its inventory scan and its project map. Each
 * listing is asked of Google once and both readers get the same answer (a copy each), error
 * included. Before the first read of an API that can be off, the project's enabled APIs are listed
 * once (Service Usage); a read of an API that is off is then answered here with the SERVICE_DISABLED
 * refusal Google gives, so a turned-off API shows the same "API is off" result without its regional
 * reads. When that list cannot be read, every read goes to Google as before.
 *
 * Only reads are shared: GET listings and the location-policy read. Anything else, and anything
 * about another project, goes straight to the client.
 */
export class SyncReadSession implements GcpSyncClient {
  private readonly readers = new Set<SyncReader>();
  private readonly released = new Set<SyncReader>();
  private readonly answers = new Map<string, Promise<unknown>>();
  private enabled?: Promise<ReadonlySet<string> | null>;
  /** Requests this session sent to Google (shared reads count once). */
  sent = 0;

  constructor(
    private readonly client: GcpSyncClient,
    readonly projectId: string,
    readonly startedAt: number,
    private readonly onDone: (session: SyncReadSession) => void,
  ) {}

  /** @internal */ join(reader: SyncReader): boolean {
    if (this.readers.has(reader)) return false;
    this.readers.add(reader);
    return true;
  }

  /** The reader is done. Once both readers are, the answers are let go. */
  release(reader: SyncReader): void {
    this.released.add(reader);
    if (this.released.size === 2) this.onDone(this);
  }

  getAccessToken(projectId?: string | null, signal?: AbortSignal): Promise<string> {
    return this.client.getAccessToken(projectId, signal);
  }

  async requestJson<T>(projectId: string | null, url: string, init: RequestInit = {},
    secretsToRedact?: readonly string[], requestTimeoutMs?: number): Promise<T> {
    const key = projectId === this.projectId && secretsToRedact === undefined && requestTimeoutMs === undefined
      ? readKey(url, init) : null;
    if (!key) return this.client.requestJson<T>(projectId, url, init, secretsToRedact, requestTimeoutMs);
    init.signal?.throwIfAborted();
    let answer = this.answers.get(key);
    if (!answer) {
      const read = this.read(url, init);
      answer = read;
      // A read that failed in a way a retry can mend (429, 5xx, not sent, a time limit: the shared
      // retry rules of transient-read.ts) is shared only while it is in flight: the next reader asks
      // again, with the same retries, as it would have alone. A definite answer (a refusal, a closed
      // region, an API that is off) is the same on every try and stays shared. The catch also keeps
      // the failure handled for a reader that stopped waiting.
      read.catch((error: unknown) => {
        if (mayDifferOnRetry(error) && this.answers.get(key) === read) this.answers.delete(key);
      });
      this.answers.set(key, read);
    }
    return structuredClone(await untilAborted(answer, init.signal)) as T;
  }

  /** Sent without the reader's signal: the other reader may still wait for it. Google's own time limits apply. */
  private async read(url: string, init: RequestInit): Promise<unknown> {
    const service = new URL(url).hostname;
    if (SERVICE_TITLES[service]) {
      const enabled = await this.enabledServices();
      if (enabled && !enabled.has(service)) {
        throw serviceDisabledError(this.projectId, service, SERVICE_TITLES[service]!, url);
      }
    }
    this.sent++;
    return this.client.requestJson(this.projectId, url, { method: init.method, ...(init.body !== undefined && { body: init.body }) });
  }

  /** The project's enabled APIs, or null when Service Usage could not say. */
  private enabledServices(): Promise<ReadonlySet<string> | null> {
    return this.enabled ??= (async () => {
      const names = new Set<string>();
      const base = new URL(`https://serviceusage.googleapis.com/v1/projects/${encodeURIComponent(this.projectId)}/services`);
      base.searchParams.set('filter', 'state:ENABLED');
      base.searchParams.set('pageSize', '200');
      base.searchParams.set('fields', 'services(config.name,state),nextPageToken');
      const tokens = new Set<string>();
      try {
        for (;;) {
          this.sent++;
          const page = await this.client.requestJson<{ services?: unknown; nextPageToken?: unknown }>(this.projectId, base.href);
          if (!page || typeof page !== 'object' || (page.services !== undefined && !Array.isArray(page.services))) return null;
          for (const entry of (page.services ?? []) as Array<{ config?: { name?: unknown }; state?: unknown }>) {
            const name = entry?.config?.name;
            if (typeof name !== 'string' || entry.state !== 'ENABLED') return null;
            names.add(name);
          }
          const next = page.nextPageToken;
          // Every project has some API on (Service Usage itself answered): a list naming none is not trusted.
          if (next === undefined || next === '') return names.size ? names : null;
          if (typeof next !== 'string' || tokens.has(next) || tokens.size >= 50) return null;
          tokens.add(next);
          base.searchParams.set('pageToken', next);
        }
      } catch {
        return null;
      }
    })();
  }
}

/** Whether asking again may get another answer: anything but a definite answer from Google. */
function mayDifferOnRetry(error: unknown): boolean {
  if (error instanceof GcpReadUnavailableError) return true;
  if (error instanceof GcpApiError) return error.status === 429 || error.status >= 500;
  return true;
}

/** The key of a read both readers may share, or null when it must not be shared. */
function readKey(url: string, init: RequestInit): string | null {
  if (init.headers !== undefined) return null;
  const method = (init.method ?? 'GET').toUpperCase();
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  parsed.searchParams.sort();
  if (method === 'GET' && init.body === undefined) return 'GET ' + parsed.href;
  // The location-policy read is a POST that only reads (readLocationPolicy).
  if (method === 'POST' && parsed.pathname.endsWith(':getEffectiveOrgPolicy') && typeof init.body === 'string') {
    return 'POST ' + parsed.href + ' ' + init.body;
  }
  return null;
}

/** The shared answer, or the reader's own abort first (as `requestJson` would throw it). */
function untilAborted<T>(answer: Promise<T>, signal?: AbortSignal | null): Promise<T> {
  if (!signal) return answer;
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    answer.then(value => {
      signal.removeEventListener('abort', abort);
      resolve(value);
    }, error => {
      signal.removeEventListener('abort', abort);
      reject(error);
    });
  });
}

/**
 * Pairs the inventory scan and the project map of one sync, so they read Google Cloud once between
 * them. A sync queues both scans with the same sync id (its `discoveryId`); the first to start opens
 * a session for that id, the other joins it within `SHARE_WINDOW_MS`. The session is also the
 * signed-in account's: a scan that runs as another account (a sign-in change between the two scans)
 * never gets the first account's answers. A scan without a sync id (any other caller), a scan whose
 * account is unknown, a scan that comes later, and a retried scan whose place is already taken read alone.
 */
export class SyncReads {
  private readonly open = new Map<string, SyncReadSession>();

  constructor(
    private readonly client: GcpSyncClient,
    private readonly options: { shareWindowMs?: number; now?: () => number } = {},
  ) {}

  /** The session to read through, or undefined: read alone. */
  async join(projectId: string, reader: SyncReader, syncId?: string): Promise<SyncReadSession | undefined> {
    if (!syncId) return undefined;
    const account = await this.client.signedInAccount?.().catch(() => null) ?? null;
    if (!account) return undefined;
    const key = JSON.stringify([syncId, account, projectId]);
    const now = (this.options.now ?? Date.now)();
    const window = this.options.shareWindowMs ?? SHARE_WINDOW_MS;
    const current = this.open.get(key);
    if (current) {
      if (now - current.startedAt < window && current.join(reader)) return current;
      return undefined;
    }
    const session = new SyncReadSession(this.client, projectId, now, done => {
      if (this.open.get(key) === done) this.open.delete(key);
    });
    session.join(reader);
    this.open.set(key, session);
    // A scan that never comes must not keep the answers in memory.
    setTimeout(() => {
      if (this.open.get(key) === session) this.open.delete(key);
    }, window).unref?.();
    return session;
  }
}
