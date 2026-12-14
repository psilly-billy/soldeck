/**
 * The signed-in Google account is the Soldeck user.
 *
 * "Signed in" means both:
 * 1. gcloud has Application Default Credentials on this machine (`AccountAccessPort.signedInAccount()`
 *    returns an email), and
 * 2. the user confirmed that same account in Soldeck (the `soldeck_session` row).
 * Soldeck stores no token. Signing out forgets the confirmation; gcloud stays signed in.
 *
 * Which account gcloud is signed in as is cached in-process for `GOOGLE_SESSION_CACHE_MS`, so a
 * page load does not ask gcloud on every request. The session routes invalidate that cache. The
 * confirmed session is read from the database on every request and is never cached.
 */
import { SignInRequiredError } from '../../../packages/core/src/actor';
import { type AccountAccessPort } from '../../../packages/core/src/gcp-permissions';
import { FakeAccountAccessAdapter } from '../../../packages/core/src/fakes/gcp-permissions';
import type { SoldeckSession } from '../../../packages/db/src/soldeck-session';
import {
  backgroundWorkState, githubWebhookQueueConfigured, type BackgroundWorkSummary, type HiddenBackgroundWorkScope,
} from '../../../packages/db/src/background-work';

/** Short on purpose: an account switched in gcloud, outside Soldeck, is noticed within this time. The lookup itself is a local file check. */
export const GOOGLE_SESSION_CACHE_MS = 2_000;

export interface GoogleSessionStore {
  read(): Promise<SoldeckSession | null>;
  save(account: string): Promise<SoldeckSession>;
  /** Deletes the session; returns the account that was signed in. */
  clear(): Promise<string | null>;
  /** Forgets what Soldeck cached about the account (project access). Called on sign-out. */
  forgetAccount(account: string): Promise<void>;
  /**
   * Queued background jobs that have not started. Without it the count is 0. With `hidden`, jobs
   * that belong only to projects the signed-in account cannot reach are left out.
   */
  countWaitingWork?(hidden?: HiddenBackgroundWorkScope | null): Promise<number>;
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
  /** What `countWaitingWork` was last asked to leave out. */
  waitingWorkScope: HiddenBackgroundWorkScope | null | undefined;
} {
  const store = {
    session: initialAccount ? { account: initialAccount, signedInAt: new Date().toISOString() } : null as SoldeckSession | null,
    forgotten: [] as string[],
    waitingWork: 0,
    waitingWorkScope: undefined as HiddenBackgroundWorkScope | null | undefined,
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
    async countWaitingWork(hidden?: HiddenBackgroundWorkScope | null) {
      store.waitingWorkScope = hidden;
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

function sessionState(gcloudAccount: string | null, session: SoldeckSession | null): GoogleSessionState {
  const signedIn = sameAccount(gcloudAccount, session?.account ?? null);
  return {
    signedIn,
    account: signedIn ? session!.account : null,
    gcloudAccount,
    sessionAccount: session?.account ?? null,
    signedInAt: session?.signedInAt ?? null,
  };
}

/**
 * Only the answer to "which account is gcloud signed in as" is cached. It lives on `globalThis`,
 * because Next.js can load this module more than once in one process (pages and API routes are
 * separate bundles): a module-level variable would leave the pages with the old answer after an
 * API route signed out. The confirmed session is read from the database every time, so signing
 * out, and signing in as somebody else, take effect on the very next request everywhere.
 */
interface GcloudAccountCache {
  entry: { account: string | null; expiresAt: number } | null;
  pending: Promise<string | null> | null;
  generation: number;
}
const globalCache = globalThis as typeof globalThis & { __soldeckGcloudAccountCache?: GcloudAccountCache };
const shared: GcloudAccountCache = globalCache.__soldeckGcloudAccountCache ??= { entry: null, pending: null, generation: 0 };

export function invalidateGoogleSessionCache(): void {
  shared.entry = null;
  shared.pending = null;
  shared.generation++;
}

async function gcloudAccountNow(fresh: boolean, now: number): Promise<string | null> {
  if (!fresh && shared.entry && shared.entry.expiresAt > now) return shared.entry.account;
  if (!fresh && shared.pending) return shared.pending;
  const startedIn = shared.generation;
  const lookup: Promise<string | null> = dependencies()
    .then(({ accounts }) => accounts.signedInAccount().catch(() => null))
    .then(account => {
      if (startedIn === shared.generation) shared.entry = { account, expiresAt: now + GOOGLE_SESSION_CACHE_MS };
      return account;
    }).finally(() => {
      if (shared.pending === lookup) shared.pending = null;
    });
  shared.pending = lookup;
  return lookup;
}

/** Current state. The gcloud account comes from the in-process cache unless `fresh`; the session never does. */
export async function readGoogleSessionState(options: { fresh?: boolean; now?: number } = {}): Promise<GoogleSessionState> {
  const { store } = await dependencies();
  const [gcloudAccount, session] = await Promise.all([
    gcloudAccountNow(Boolean(options.fresh), options.now ?? Date.now()),
    store.read(),
  ]);
  return sessionState(gcloudAccount, session);
}

/**
 * Whether the worker starts new work. It does only while somebody is signed in: the
 * same rule the worker applies (packages/db/src/background-work.ts), from the same two accounts.
 *
 * `hidden` names the projects the signed-in account cannot reach: jobs that belong only to them
 * are not counted, so the number says nothing about a project the account cannot see.
 */
export async function readBackgroundWork(
  state: GoogleSessionState, hidden?: HiddenBackgroundWorkScope | null,
): Promise<BackgroundWorkSummary> {
  const { store } = await dependencies();
  const waiting = await store.countWaitingWork?.(hidden).catch(() => 0) ?? 0;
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
