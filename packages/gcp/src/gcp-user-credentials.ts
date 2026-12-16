/**
 * The ONE place Soldeck obtains a Google token.
 *
 * Soldeck acts as the signed-in Google account, nothing more: it reads Application Default
 * Credentials (ADC) in Google's standard order and uses them directly.
 *   1. The file named by `GOOGLE_APPLICATION_CREDENTIALS`.
 *   2. The gcloud well-known file: `$CLOUDSDK_CONFIG/application_default_credentials.json`, else
 *      `%APPDATA%\gcloud\...` on Windows, `~/.config/gcloud/...` elsewhere. "Sign in with Google"
 *      in Soldeck writes this file (it runs the gcloud ADC browser sign-in).
 *   3. The GCE metadata server, so on a Google Cloud VM Soldeck simply is the VM's identity.
 *
 * Soldeck stores no token or password. Tokens live in memory only, are refreshed five minutes
 * before they expire, and are dropped on a 401 (`invalidateUserCredentials`) and whenever the
 * credential file changes on disk (path, modification time or size), so switching account or
 * signing out with gcloud is picked up without a restart.
 *
 * `authorized_user` files (a person's sign-in) are exchanged at Google's token endpoint here, with
 * the injectable `fetchImpl` (no google-auth-library: it would bypass the fetch seams every test
 * uses). `service_account` key files are signed locally with node:crypto. Other file types fail
 * with a plain sentence naming the type.
 */
import { createSign } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { readWithRetry, type TransientReadOptions } from './transient-read';

const CLOUD_PLATFORM_SCOPE = 'https://www.googleapis.com/auth/cloud-platform';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const USERINFO_URL = 'https://openidconnect.googleapis.com/v1/userinfo';
const ADC_FILE_NAME = 'application_default_credentials.json';
/** Refresh this long before Google's expiry. */
const REFRESH_MARGIN_MS = 5 * 60_000;
/** How long the answer "is there a metadata server" is reused (a sign-in written meanwhile still wins: files are checked first). */
const METADATA_RECHECK_MS = 60_000;

/** `code` of the error the web app turns into the "Sign in with Google" screen. */
export const SIGN_IN_REQUIRED_CODE = 'sign_in_required';

const NOT_SIGNED_IN = 'Soldeck is not signed in to Google. Open Soldeck and click "Sign in with Google".';
const SIGN_IN_EXPIRED = 'Your Google sign-in has expired or was revoked. Open Soldeck and click "Sign in with Google" again.';

/** Soldeck could not get a usable Google token. `status` 401 means "sign in again". */
export class GcpCredentialsError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = 'GcpCredentialsError';
  }
}

/** Nobody is signed in, or the sign-in expired or was revoked. */
export class SignInRequiredError extends GcpCredentialsError {
  readonly code = SIGN_IN_REQUIRED_CODE;
  constructor(message: string = NOT_SIGNED_IN) {
    // Keeps the name `GcpCredentialsError` so callers that match on the name still treat it as a credentials problem.
    super(message, 401);
  }
}

export function isSignInRequiredError(error: unknown): error is SignInRequiredError {
  return error instanceof SignInRequiredError ||
    (typeof error === 'object' && error !== null && (error as { code?: unknown }).code === SIGN_IN_REQUIRED_CODE);
}

export type CredentialSourceKind = 'environment_file' | 'gcloud_file' | 'metadata_server' | 'none';

/** What Soldeck signs in with. Never contains a secret. */
export interface CredentialsDescription {
  source: CredentialSourceKind;
  /** The credential file, when the source is a file. */
  path: string | null;
  /** The file's `type` (`authorized_user`, `service_account`, ...), when the source is a file. */
  fileType: string | null;
  /** `quota_project_id` from the file. Soldeck does not send it (see `quotaProjectFor`). */
  quotaProject: string | null;
}

export interface UserCredentialsOptions {
  /** Read at every call, so tests and a changed environment are honoured. Default `process.env`. */
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  homeDir?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  requestTimeoutMs?: number;
  metadataTimeoutMs?: number;
  /** The shared retry of a token refresh (tests pass one that does not wait). */
  readRetry?: Pick<TransientReadOptions, 'sleep' | 'delaysMs' | 'now'>;
  /** Detects whether this machine is a GCE VM before probing the metadata server (tests inject a stub). */
  detectGce?: () => Promise<boolean>;
}

interface AdcFile {
  type?: string;
  client_id?: string;
  client_secret?: string;
  refresh_token?: string;
  quota_project_id?: string;
  account?: string;
  client_email?: string;
  private_key?: string;
  private_key_id?: string;
  token_uri?: string;
}

type Located =
  | { source: 'environment_file' | 'gcloud_file'; path: string; fingerprint: string }
  | { source: 'metadata_server'; path: null; fingerprint: 'metadata' }
  | { source: 'none'; path: null; fingerprint: 'none' };

interface CachedToken {
  fingerprint: string;
  accessToken: string;
  expiresAtMs: number;
  idToken?: string;
  idTokenExpiresAtMs?: number;
}

function decodeJwtPayload(jwt: string | undefined): Record<string, unknown> | null {
  const part = jwt?.split('.')[1];
  if (!part) return null;
  try {
    return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** Waits for `promise`, but gives up as soon as `signal` aborts. */
function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException('Request aborted', 'AbortError'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value); },
      error => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

function base64UrlJson(value: object) {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

export class UserCredentials {
  private cached: CachedToken | null = null;
  private inflight: Promise<CachedToken> | null = null;
  private account: { fingerprint: string; email: string | null } | null = null;
  private metadataPresent = false;
  private metadataCheckedUntilMs = 0;
  private gceDetected: boolean | null = null;
  private generation = 0;

  constructor(private readonly options: UserCredentialsOptions = {}) {}

  private get env() { return this.options.env ?? process.env; }
  private get fetchImpl() { return this.options.fetchImpl ?? globalThis.fetch; }
  private now() { return this.options.now?.() ?? Date.now(); }

  /** The gcloud well-known ADC file for this machine. */
  wellKnownFile(): string {
    const env = this.env;
    const configured = env.CLOUDSDK_CONFIG?.trim();
    if (configured) return resolve(configured, ADC_FILE_NAME);
    const platform = this.options.platform ?? process.platform;
    if (platform === 'win32') {
      const appData = env.APPDATA?.trim() || join(this.options.homeDir ?? homedir(), 'AppData', 'Roaming');
      return join(appData, 'gcloud', ADC_FILE_NAME);
    }
    return join(this.options.homeDir ?? homedir(), '.config', 'gcloud', ADC_FILE_NAME);
  }

  private async fingerprintOf(path: string): Promise<string | null> {
    try {
      const info = await stat(path);
      return info.isFile() ? `${path}|${info.mtimeMs}|${info.size}` : null;
    } catch {
      return null;
    }
  }

  private async locate(signal?: AbortSignal): Promise<Located> {
    const configuredFile = this.env.GOOGLE_APPLICATION_CREDENTIALS?.trim();
    // Absolute, because OpenTofu is given this path and runs in another folder.
    const explicit = configuredFile ? resolve(configuredFile) : undefined;
    if (explicit) {
      const fingerprint = await this.fingerprintOf(explicit);
      if (!fingerprint) {
        throw new GcpCredentialsError(`GOOGLE_APPLICATION_CREDENTIALS points to ${explicit}, which does not exist. ` +
          'Fix or remove that setting, then sign in with Google in Soldeck.');
      }
      return { source: 'environment_file', path: explicit, fingerprint };
    }
    const wellKnown = this.wellKnownFile();
    const fingerprint = await this.fingerprintOf(wellKnown);
    if (fingerprint) return { source: 'gcloud_file', path: wellKnown, fingerprint };
    if (await this.metadataAvailable(signal)) return { source: 'metadata_server', path: null, fingerprint: 'metadata' };
    return { source: 'none', path: null, fingerprint: 'none' };
  }

  private metadataBase() {
    // Use the link-local IP directly rather than plain-HTTP DNS (`metadata.google.internal`),
    // so a hostile network cannot answer for the metadata server by spoofing DNS.
    const host = this.env.GCE_METADATA_HOST?.trim() || '169.254.169.254';
    return `http://${host}/computeMetadata/v1/instance/service-accounts/default`;
  }

  private async isGceEnvironment(): Promise<boolean> {
    if (this.gceDetected !== null) return this.gceDetected;
    if (this.options.detectGce) {
      this.gceDetected = await this.options.detectGce().catch(() => false);
      return this.gceDetected;
    }
    const platform = this.options.platform ?? process.platform;
    if (platform !== 'linux') {
      this.gceDetected = false;
      return false;
    }
    try {
      const product = (await readFile('/sys/class/dmi/id/product_name', 'utf8')).trim();
      this.gceDetected = product.includes('Google');
    } catch {
      this.gceDetected = false;
    }
    return this.gceDetected;
  }

  private async metadataAllowed(): Promise<boolean> {
    if (this.env.GCE_METADATA_HOST?.trim()) return true;
    return this.isGceEnvironment();
  }

  private async metadataFetch(path: string, signal?: AbortSignal): Promise<Response> {
    const timeout = AbortSignal.timeout(this.options.metadataTimeoutMs ?? 2_000);
    return this.fetchImpl(`${this.metadataBase()}${path}`, {
      headers: { 'Metadata-Flavor': 'Google' }, redirect: 'error',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  }

  private async metadataAvailable(signal?: AbortSignal): Promise<boolean> {
    if (!(await this.metadataAllowed())) return false;
    if (this.now() < this.metadataCheckedUntilMs) return this.metadataPresent;
    let present = false;
    try {
      const response = await this.metadataFetch('/email', signal);
      if (response.ok && response.headers.get('Metadata-Flavor') === 'Google') {
        const email = (await response.text()).trim();
        this.account = { fingerprint: 'metadata', email: email || null };
        present = true;
      }
    } catch {
      signal?.throwIfAborted();
    }
    this.metadataPresent = present;
    this.metadataCheckedUntilMs = this.now() + METADATA_RECHECK_MS;
    return present;
  }

  private async readAdcFile(path: string): Promise<AdcFile> {
    let text: string;
    try {
      text = await readFile(path, 'utf8');
    } catch {
      throw new SignInRequiredError();
    }
    try {
      const parsed = JSON.parse(text) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as AdcFile;
    } catch {
      // Reported below.
    }
    throw new GcpCredentialsError(`The Google credential file ${path} is not valid JSON. Sign in with Google in Soldeck again.`);
  }

  private async postToken(url: string, body: URLSearchParams, signal?: AbortSignal) {
    const timeoutMs = this.options.requestTimeoutMs ?? 15_000;
    let response: Response;
    try {
      // Asking for a token again is safe: a 429 or 5xx from Google's token server, or a dropped
      // connection, is tried again like a read, within the shared read budget (transient-read.ts).
      response = await readWithRetry(tryMs => {
        const timeout = AbortSignal.timeout(Math.min(timeoutMs, tryMs));
        return this.fetchImpl(url, {
          method: 'POST', redirect: 'error',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: body.toString(),
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        });
      }, { ...this.options.readRetry, signal });
    } catch {
      signal?.throwIfAborted();
      throw new GcpCredentialsError('Soldeck could not reach Google to refresh your sign-in. Check the internet connection and try again.', 503);
    }
    const payload = await response.json().catch(() => ({})) as {
      access_token?: string; expires_in?: number; id_token?: string; error?: string; error_description?: string;
    };
    if (!response.ok) {
      // invalid_grant: signed out, revoked, password changed. invalid_rapt: Google wants the user to sign in again.
      if (response.status === 400 || response.status === 401) {
        if (payload.error === 'invalid_grant' || payload.error === 'invalid_rapt' || payload.error === 'unauthorized_client' || response.status === 401) {
          throw new SignInRequiredError(SIGN_IN_EXPIRED);
        }
      }
      throw new GcpCredentialsError(`Google did not refresh your sign-in (HTTP ${response.status}${payload.error ? `: ${payload.error}` : ''}). Try again in a minute.`,
        response.status >= 500 ? 503 : response.status);
    }
    return payload;
  }

  private async mint(located: Located, purpose: { audience?: string }, signal?: AbortSignal): Promise<CachedToken> {
    if (located.source === 'none') throw new SignInRequiredError();
    if (located.source === 'metadata_server') {
      if (purpose.audience) {
        const response = await this.metadataFetch(`/identity?audience=${encodeURIComponent(purpose.audience)}&format=full`, signal);
        const idToken = (await response.text()).trim();
        if (!response.ok || !idToken) throw new GcpCredentialsError(`The metadata server did not issue an identity token (HTTP ${response.status}).`, response.status);
        const payload = decodeJwtPayload(idToken);
        return {
          fingerprint: located.fingerprint, accessToken: '', expiresAtMs: 0, idToken,
          idTokenExpiresAtMs: typeof payload?.exp === 'number' ? payload.exp * 1000 : this.now() + 30 * 60_000,
        };
      }
      const response = await this.metadataFetch('/token', signal);
      const body = await response.json().catch(() => ({})) as { access_token?: string; expires_in?: number };
      if (!response.ok || !body.access_token) {
        throw new GcpCredentialsError(`The Google Cloud metadata server did not issue a token (HTTP ${response.status}).`, response.status);
      }
      return { fingerprint: located.fingerprint, accessToken: body.access_token, expiresAtMs: this.now() + (body.expires_in ?? 300) * 1000 };
    }

    const file = await this.readAdcFile(located.path);
    if (file.type === 'authorized_user') {
      if (!file.client_id || !file.client_secret || !file.refresh_token) {
        throw new SignInRequiredError(`The Google sign-in file ${located.path} is incomplete. Open Soldeck and click "Sign in with Google" again.`);
      }
      const payload = await this.postToken(TOKEN_URL, new URLSearchParams({
        grant_type: 'refresh_token', client_id: file.client_id, client_secret: file.client_secret, refresh_token: file.refresh_token,
      }), signal);
      if (!payload.access_token) throw new GcpCredentialsError('Google refreshed your sign-in but returned no access token. Try again.');
      const idPayload = decodeJwtPayload(payload.id_token);
      const email = typeof idPayload?.email === 'string' ? idPayload.email : file.account?.trim() || null;
      if (email) this.account = { fingerprint: located.fingerprint, email };
      return {
        fingerprint: located.fingerprint, accessToken: payload.access_token,
        expiresAtMs: this.now() + (payload.expires_in ?? 3600) * 1000,
        ...(payload.id_token ? {
          idToken: payload.id_token,
          idTokenExpiresAtMs: typeof idPayload?.exp === 'number' ? idPayload.exp * 1000 : this.now() + 30 * 60_000,
        } : {}),
      };
    }
    if (file.type === 'service_account') {
      if (!file.client_email || !file.private_key) {
        throw new GcpCredentialsError(`The service account key file ${located.path} has no client_email or private_key.`);
      }
      this.account = { fingerprint: located.fingerprint, email: file.client_email };
      const tokenUri = file.token_uri || TOKEN_URL;
      const issuedAt = Math.floor(this.now() / 1000);
      const header = base64UrlJson({ alg: 'RS256', typ: 'JWT', ...(file.private_key_id ? { kid: file.private_key_id } : {}) });
      const claims = base64UrlJson({
        iss: file.client_email, aud: tokenUri, iat: issuedAt, exp: issuedAt + 3600,
        ...(purpose.audience ? { target_audience: purpose.audience } : { scope: CLOUD_PLATFORM_SCOPE }),
      });
      const signer = createSign('RSA-SHA256');
      signer.update(`${header}.${claims}`);
      const assertion = `${header}.${claims}.${signer.sign(file.private_key, 'base64url')}`;
      const payload = await this.postToken(tokenUri, new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion,
      }), signal);
      if (purpose.audience) {
        if (!payload.id_token) throw new GcpCredentialsError('Google returned no identity token for the service account.');
        const idPayload = decodeJwtPayload(payload.id_token);
        return {
          fingerprint: located.fingerprint, accessToken: '', expiresAtMs: 0, idToken: payload.id_token,
          idTokenExpiresAtMs: typeof idPayload?.exp === 'number' ? idPayload.exp * 1000 : this.now() + 30 * 60_000,
        };
      }
      if (!payload.access_token) throw new GcpCredentialsError('Google returned no access token for the service account.');
      return { fingerprint: located.fingerprint, accessToken: payload.access_token, expiresAtMs: this.now() + (payload.expires_in ?? 3600) * 1000 };
    }
    throw new GcpCredentialsError(
      `Soldeck cannot use the Google credential file ${located.path}: its type is "${file.type ?? 'unknown'}". ` +
      'Soldeck works with a Google sign-in or a service account key. Sign in with Google in Soldeck, or point GOOGLE_APPLICATION_CREDENTIALS to a supported file.');
  }

  private fresh(token: CachedToken | null, fingerprint: string, minValidityMs = REFRESH_MARGIN_MS): token is CachedToken {
    return Boolean(token && token.fingerprint === fingerprint && token.accessToken &&
      token.expiresAtMs - Math.max(minValidityMs, REFRESH_MARGIN_MS) > this.now());
  }

  /**
   * A Google access token for the signed-in account. Throws `SignInRequiredError` when nobody is
   * signed in. `minValidityMs` asks for a token that stays valid at least that long (a long OpenTofu
   * run cannot swap its token half-way); a cached token that expires sooner is refreshed.
   */
  async getAccessToken(options: { signal?: AbortSignal; forceRefresh?: boolean; minValidityMs?: number } = {}): Promise<string> {
    options.signal?.throwIfAborted();
    if (options.forceRefresh) this.invalidate();
    const located = await this.locate(options.signal);
    const cached = this.cached;
    if (this.fresh(cached, located.fingerprint, options.minValidityMs)) return cached.accessToken;
    if (cached && options.minValidityMs && !this.inflight) {
      // Still valid, but not for long enough: drop it so a new one is minted below.
      this.cached = null;
    }
    if (!this.inflight) {
      // Shared by concurrent callers, so it is not tied to any one caller's signal.
      const generation = this.generation;
      const pending = this.mint(located, {}).then(token => {
        if (generation === this.generation) this.cached = token;
        return token;
      }).finally(() => { if (this.inflight === pending) this.inflight = null; });
      this.inflight = pending;
    }
    return (await abortable(this.inflight, options.signal)).accessToken;
  }

  /**
   * A Google identity token, for calling a private Cloud Run service as the signed-in account.
   * - Metadata server and service account keys: a token for exactly `audience`.
   * - A person's sign-in (`authorized_user`): the id_token of the refresh grant. Its audience is
   *   the sign-in's OAuth client, not the service URL (Google issues no audience-specific ID
   *   token for a user without acting as a service account). Cloud Run accepts such tokens from the gcloud
   *   client; acceptance for the ADC client is verified only in the live deploy test.
   */
  async getIdToken(audience: string, signal?: AbortSignal): Promise<string> {
    const located = await this.locate(signal);
    if (located.source === 'none') throw new SignInRequiredError();
    if (located.source === 'gcloud_file' || located.source === 'environment_file') {
      const file = await this.readAdcFile(located.path);
      if (file.type === 'authorized_user') {
        const cached = this.cached;
        if (cached?.fingerprint === located.fingerprint && cached.idToken && (cached.idTokenExpiresAtMs ?? 0) - 60_000 > this.now()) {
          return cached.idToken;
        }
        await this.getAccessToken({ signal, forceRefresh: true });
        const refreshed = this.cached as CachedToken | null;
        if (!refreshed?.idToken) {
          throw new GcpCredentialsError('Your Google sign-in did not include an identity token. Sign in with Google in Soldeck again.');
        }
        return refreshed.idToken;
      }
    }
    const minted = await this.mint(located, { audience }, signal);
    return minted.idToken!;
  }

  /** The signed-in account's email, or null when nobody is signed in. Cached per credential file. */
  async signedInAccount(signal?: AbortSignal): Promise<string | null> {
    let located: Located;
    try {
      located = await this.locate(signal);
    } catch (error) {
      if (error instanceof GcpCredentialsError) return null;
      throw error;
    }
    if (located.source === 'none') return null;
    if (this.account?.fingerprint === located.fingerprint) return this.account.email;
    if (located.source !== 'metadata_server') {
      const file = await this.readAdcFile(located.path).catch(() => null);
      const known = file?.type === 'service_account' ? file.client_email : file?.account?.trim();
      if (known) {
        this.account = { fingerprint: located.fingerprint, email: known };
        return known;
      }
    }
    let token: string;
    try {
      token = await this.getAccessToken({ signal });
    } catch (error) {
      if (isSignInRequiredError(error)) return null;
      throw error;
    }
    if (this.account?.fingerprint === located.fingerprint) return this.account.email;
    // No id_token in the refresh answer: ask Google who this token belongs to.
    try {
      const timeout = AbortSignal.timeout(this.options.requestTimeoutMs ?? 15_000);
      const response = await this.fetchImpl(USERINFO_URL, {
        headers: { Authorization: `Bearer ${token}` }, redirect: 'error',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      const body = response.ok ? await response.json().catch(() => ({})) as { email?: string } : {};
      const email = typeof body.email === 'string' && body.email ? body.email : null;
      if (email) this.account = { fingerprint: located.fingerprint, email };
      return email;
    } catch {
      signal?.throwIfAborted();
      return null;
    }
  }

  /** Source, file and quota project. Never the secret parts. */
  async describe(signal?: AbortSignal): Promise<CredentialsDescription> {
    let located: Located;
    try {
      located = await this.locate(signal);
    } catch {
      const path = this.env.GOOGLE_APPLICATION_CREDENTIALS?.trim() ?? null;
      return { source: 'environment_file', path, fileType: null, quotaProject: null };
    }
    if (located.source === 'none' || located.source === 'metadata_server') {
      return { source: located.source, path: null, fileType: null, quotaProject: null };
    }
    const file = await this.readAdcFile(located.path).catch(() => null);
    return {
      source: located.source, path: located.path,
      fileType: typeof file?.type === 'string' ? file.type : null,
      quotaProject: typeof file?.quota_project_id === 'string' && file.quota_project_id ? file.quota_project_id : null,
    };
  }

  /** Forget the cached token and account (after a 401, a sign-out or an account switch). */
  invalidate(): void {
    this.generation++;
    this.cached = null;
    this.inflight = null;
    this.account = null;
    this.metadataCheckedUntilMs = 0;
    // A refused quota project was refused to the account signed in before.
    quotaHeaderRefused.clear();
  }
}

/** The process-wide credentials every adapter shares. */
export const userCredentials = new UserCredentials();

export function getUserAccessToken(options: { signal?: AbortSignal; forceRefresh?: boolean; minValidityMs?: number } = {}): Promise<string> {
  return userCredentials.getAccessToken(options);
}

export function getUserIdToken(audience: string, signal?: AbortSignal): Promise<string> {
  return userCredentials.getIdToken(audience, signal);
}

export function invalidateUserCredentials(): void {
  userCredentials.invalidate();
}

export function getSignedInAccount(signal?: AbortSignal): Promise<string | null> {
  return userCredentials.signedInAccount(signal);
}

export function describeCredentials(signal?: AbortSignal): Promise<CredentialsDescription> {
  return userCredentials.describe(signal);
}

/**
 * Quota project policy (measured live against real projects):
 * project-scoped calls name the target project in `x-goog-user-project`, so API quota is charged to
 * the project being managed and not to Google's shared sign-in client. When Google answers
 * USER_PROJECT_DENIED (the account lacks serviceusage.services.use there) the call is repeated once
 * without the header, and that project is remembered for a few minutes (or until the sign-in
 * changes) so later calls skip the header. Organisation-
 * level calls send no header. The ADC file's own `quota_project_id` is never sent: measured, it
 * breaks calls whose API is turned off in that unrelated project (Cloud Billing).
 */
const quotaHeaderRefused = new Map<string, number>();

/**
 * How long a refused quota project is remembered. A refusal is not for ever: the user may be given
 * the Service Usage Consumer role (the message asks for it, then a refresh), or sign in as another
 * account (which forgets every refusal at once, see `invalidate`).
 */
export const QUOTA_REFUSAL_MEMORY_MS = 5 * 60_000;

export function quotaProjectFor(projectId: string | null | undefined, now = Date.now()): string | null {
  if (!projectId) return null;
  const until = quotaHeaderRefused.get(projectId);
  if (until === undefined) return projectId;
  if (until > now) return null;
  quotaHeaderRefused.delete(projectId);
  return projectId;
}

export function rememberQuotaProjectRefused(projectId: string, now = Date.now()): void {
  quotaHeaderRefused.set(projectId, now + QUOTA_REFUSAL_MEMORY_MS);
}

/** Test helper: forget what was learned about quota projects. */
export function resetQuotaProjectMemory(): void {
  quotaHeaderRefused.clear();
}
