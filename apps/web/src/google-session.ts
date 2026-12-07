/**
 * The signed-in Google account is the Soldeck user (round 17).
 *
 * "Signed in" means both:
 * 1. gcloud has Application Default Credentials on this machine (`AccountAccessPort.signedInAccount()`
 *    returns an email), and
 * 2. the user confirmed that same account in Soldeck (the `soldeck_session` row).
 * Soldeck stores no token. Signing out forgets the confirmation; gcloud stays signed in.
 *
 * The lookup is cached in-process for `GOOGLE_SESSION_CACHE_MS`, so a page load does not read the
 * database or ask gcloud on every request. The session routes invalidate the cache.
 */
import { SignInRequiredError } from '../../../packages/core/src/actor';
import { FakeAccountAccessAdapter, type AccountAccessPort } from '../../../packages/core/src/gcp-permissions';
import type { SoldeckSession } from '../../../packages/db/src/soldeck-session';
import { backgroundWorkState, githubWebhookQueueConfigured, type BackgroundWorkSummary } from '../../../packages/db/src/background-work';

export const GOOGLE_SESSION_CACHE_MS = 30_000;

export interface GoogleSessionStore {
  read(): Promise<SoldeckSession | null>;
  save(account: string): Promise<SoldeckSession>;
  /** Deletes the session; returns the account that was signed in. */
  clear(): Promise<string | null>;
  /** Forgets what Soldeck cached about the account (project access). Called on sign-out. */
  forgetAccount(account: string): Promise<void>;
  /** Queued background jobs that have not started. Without it the count is 0. */
  countWaitingWork?(): Promise<number>;
}

export interface GoogleSessionDependencies {
  store: GoogleSessionStore;
  accounts: AccountAccessPort;
}

export interface GoogleSessionState {
  /** True when gcloud and the confirmed session name the same account. */
  signedIn: boolean;
  /** The Soldeck user: the confirmed account while `signedIn`, otherwise null. */
  account: string | null;
  /** The account gcloud Application Default Credentials belong to on this machine, or null. */
  gcloudAccount: string | null;
  /** The account the user last confirmed in Soldeck, or null. */
  sessionAccount: string | null;
  signedInAt: string | null;
}

/** In-memory store, for tests and the default test session. */
export function createMemoryGoogleSessionStore(initialAccount: string | null = null): GoogleSessionStore & {
  session: SoldeckSession | null;
  forgotten: string[];
  waitingWork: number;
} {
  const store = {
    session: initialAccount ? { account: initialAccount, signedInAt: new Date().toISOString() } : null as SoldeckSession | null,
    forgotten: [] as string[],
    waitingWork: 0,
    async read() {
      return store.session ? { ...store.session } : null;
    },
    async save(account: string) {
      store.session = { account, signedInAt: new Date().toISOString() };
      return { ...store.session };
    },
    async clear() {
      const account = store.session?.account ?? null;
      store.session = null;
      return account;
    },
    async forgetAccount(account: string) {
      store.forgotten.push(account);
    },
    async countWaitingWork() {
      return store.waitingWork;
    },
  };
  return store;
}

let override: GoogleSessionDependencies | null = null;
let testDefault: GoogleSessionDependencies | null = null;

/**
 * Replaces where the session is read from (tests). `null` restores the default. Under Vitest the
 * default is an in-memory session already signed in as the fake adapter's `you@example.com`, so
 * route tests need no setup; tests of signed-out behaviour install their own. `null` also starts
 * a fresh default session, so call it in `afterEach` of a file that signs out.
 */
export function setGoogleSessionDependencies(dependencies: GoogleSessionDependencies | null): void {
  override = dependencies;
  if (!dependencies) testDefault = null;
  invalidateGoogleSessionCache();
}

async function dependencies(): Promise<GoogleSessionDependencies> {
  if (override) return override;
  if (process.env.VITEST === 'true') {
    if (!testDefault) {
      const accounts = new FakeAccountAccessAdapter();
      testDefault = { accounts, store: createMemoryGoogleSessionStore(accounts.account) };
    }
    return testDefault;
  }
  // Loaded lazily: the runtime pulls in the database pool and every cloud adapter.
  const { getGoogleSessionDependencies } = await import('./runtime');
  return getGoogleSessionDependencies();
}

/** The adapter that answers for the signed-in account (project access checks). */
export async function getAccountAccessPort(): Promise<AccountAccessPort> {
  return (await dependencies()).accounts;
}

function sameAccount(left: string | null, right: string | null): boolean {
  return Boolean(left && right && left.trim().toLowerCase() === right.trim().toLowerCase());
}

async function lookUp(): Promise<GoogleSessionState> {
  const { store, accounts } = await dependencies();
  const [gcloudAccount, session] = await Promise.all([
    accounts.signedInAccount().catch(() => null),
    store.read(),
  ]);
  const signedIn = sameAccount(gcloudAccount, session?.account ?? null);
  return {
    signedIn,
    account: signedIn ? session!.account : null,
    gcloudAccount,
    sessionAccount: session?.account ?? null,
    signedInAt: session?.signedInAt ?? null,
  };
}

let cache: { state: GoogleSessionState; expiresAt: number } | null = null;
let pending: Promise<GoogleSessionState> | null = null;
let generation = 0;

export function invalidateGoogleSessionCache(): void {
  cache = null;
  pending = null;
  generation++;
}

/** Current state, from the in-process cache unless `fresh`. */
export async function readGoogleSessionState(options: { fresh?: boolean; now?: number } = {}): Promise<GoogleSessionState> {
  const now = options.now ?? Date.now();
  if (!options.fresh && cache && cache.expiresAt > now) return cache.state;
  if (!options.fresh && pending) return pending;
  const startedIn = generation;
  const lookup = lookUp().then(state => {
    if (startedIn === generation) cache = { state, expiresAt: now + GOOGLE_SESSION_CACHE_MS };
    return state;
  }).finally(() => {
    if (pending === lookup) pending = null;
  });
  pending = lookup;
  return lookup;
}

/**
 * Whether the worker starts new work (round 18). It does only while somebody is signed in: the
 * same rule the worker applies (packages/db/src/background-work.ts), from the same two accounts.
 */
export async function readBackgroundWork(state: GoogleSessionState): Promise<BackgroundWorkSummary> {
  const { store } = await dependencies();
  const waiting = await store.countWaitingWork?.().catch(() => 0) ?? 0;
  return {
    ...backgroundWorkState(state.sessionAccount, state.gcloudAccount), waiting,
    ...(githubWebhookQueueConfigured() ? { githubWebhookQueue: true } : {}),
  };
}

/** The signed-in Google account, or throws `SignInRequiredError` (HTTP 401 `sign_in_required`). */
export async function requireGoogleAccount(options: { now?: number } = {}): Promise<string> {
  const state = await readGoogleSessionState(options);
  if (!state.signedIn || !state.account) throw new SignInRequiredError(state.gcloudAccount, state.sessionAccount);
  return state.account;
}

export class GoogleAccountChangedError extends Error {
  readonly status = 409;
  readonly code = 'account_changed';

  constructor(readonly gcloudAccount: string | null) {
    super(gcloudAccount
      ? `Google is now signed in as ${gcloudAccount}. Check the account and try again.`
      : 'Google is no longer signed in on this computer. Sign in again.');
    this.name = 'GoogleAccountChangedError';
  }
}

/**
 * "Continue as <email>": confirms the account gcloud is signed in as right now. With `expected`,
 * refuses when gcloud has meanwhile switched to another account (the screen showed a stale name).
 */
export async function confirmGoogleAccount(expected?: string): Promise<GoogleSessionState> {
  const { store, accounts } = await dependencies();
  const gcloudAccount = await accounts.signedInAccount().catch(() => null);
  if (!gcloudAccount) {
    const session = await store.read();
    throw new SignInRequiredError(null, session?.account ?? null);
  }
  if (expected !== undefined && !sameAccount(expected, gcloudAccount)) throw new GoogleAccountChangedError(gcloudAccount);
  await store.save(gcloudAccount);
  invalidateGoogleSessionCache();
  return readGoogleSessionState({ fresh: true });
}

/** Sign out: Soldeck forgets the session and the account's cached access. gcloud stays signed in. */
export async function signOutGoogleAccount(): Promise<GoogleSessionState> {
  const { store } = await dependencies();
  const account = await store.clear();
  if (account) await store.forgetAccount(account);
  invalidateGoogleSessionCache();
  return readGoogleSessionState({ fresh: true });
}
