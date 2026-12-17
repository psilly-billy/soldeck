// The update check for the web app's pages (scripts/soldeck/update-check.ts does the work).
//
// GET  /api/update/status  the kept answer. When a look is due (the last answer is more than a day old, or
//                          an hour after a failed look), one look starts; the answer waits for it a moment
//                          and otherwise comes from what is kept, while the look goes on and is kept.
// POST /api/update/check   "Check now": looks at GitHub now. At most one such look a minute: a second
//                          press within the minute answers what is kept, marked `throttled`, without
//                          asking GitHub again.
//
// Both go through apiRoute, like every route: this computer only, this browser's access key, no request
// another site started. No Google sign-in is needed: the answer is about Soldeck's own folder and the
// public release list, nothing of any Google account or project, and the notice must show before anyone
// signs in. The request body is never read: the browser cannot choose what is asked, or where.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { respond } from './api-route';
import { soldeckFolder } from './migration-backup';
import { inspectInstall, type InstallInfo } from '../../../scripts/soldeck/install-kind';
import { getUpdateStatus, type StatusInput, type UpdateStatus } from '../../../scripts/soldeck/update-check';

type Env = Record<string, string | undefined>;

export interface UpdateApiDependencies {
  rootDir: string;
  /** Where `.local/update/` is kept, when not in `rootDir`. */
  cacheDir?: string;
  env: Env;
  fetch: typeof globalThis.fetch;
  now: () => Date;
  inspect: () => Promise<InstallInfo>;
}

/** How long GET waits for a look it started before answering with what is kept. */
export const STATUS_WAIT_MS = 1_500;
/** "Check now" asks GitHub at most once in this time. */
export const CHECK_NOW_INTERVAL_MS = 60_000;
/** The kind of this copy changes only when someone runs git here: looked up again after this time. */
const INSTALL_TTL_MS = 60_000;

let injected: Partial<UpdateApiDependencies> | null = null;
let lastCheckNowAt: number | null = null;
let install: { at: number; value: Promise<InstallInfo> } | null = null;
let testCacheDir: string | undefined;

/** Tests: the folder, settings, network, clock and git the routes use. `null` puts the real ones back. */
export function setUpdateApiDependencies(dependencies: Partial<UpdateApiDependencies> | null): void {
  injected = dependencies;
  lastCheckNowAt = null;
  install = null;
}

const refusedInTests: typeof globalThis.fetch = () => Promise.reject(new Error('Tests of the update check inject their own fetch.'));

function dependencies(): UpdateApiDependencies {
  const rootDir = injected?.rootDir ?? soldeckFolder();
  // A test that walks every route without injecting anything must not ask GitHub or write into the checkout.
  const testing = process.env.VITEST === 'true';
  if (testing && !injected?.cacheDir && !injected?.rootDir) testCacheDir ??= mkdtempSync(join(tmpdir(), 'soldeck-update-check-'));
  return {
    rootDir,
    cacheDir: injected?.cacheDir ?? (testing && !injected?.rootDir ? testCacheDir : undefined),
    env: injected?.env ?? process.env,
    fetch: injected?.fetch ?? (testing ? refusedInTests : globalThis.fetch),
    now: injected?.now ?? (() => new Date()),
    inspect: injected?.inspect ?? (() => inspectInstall(rootDir)),
  };
}

function installOf(deps: UpdateApiDependencies): Promise<InstallInfo> {
  const now = deps.now().getTime();
  if (!install || now - install.at >= INSTALL_TTL_MS || now < install.at) {
    install = { at: now, value: deps.inspect() };
    // A failed look is not kept.
    install.value.catch(() => { install = null; });
  }
  return install.value;
}

function statusInput(deps: UpdateApiDependencies, refresh: StatusInput['refresh'], waitMs?: number): StatusInput {
  return {
    rootDir: deps.rootDir, cacheDir: deps.cacheDir, env: deps.env, fetch: deps.fetch, now: deps.now,
    refresh, waitMs, install: () => installOf(deps),
  };
}

export async function readUpdateStatus(): Promise<UpdateStatus> {
  return getUpdateStatus(statusInput(dependencies(), 'if-due', STATUS_WAIT_MS));
}

export async function checkForUpdateNow(): Promise<UpdateStatus> {
  const deps = dependencies();
  const now = deps.now().getTime();
  const allowed = lastCheckNowAt === null || now - lastCheckNowAt >= CHECK_NOW_INTERVAL_MS || now < lastCheckNowAt;
  if (allowed) lastCheckNowAt = now;
  const status = await getUpdateStatus(statusInput(deps, allowed ? 'force' : 'never'));
  return allowed ? status : { ...status, throttled: true };
}

const FAILURE = 'Soldeck could not read the update check. Try again.';

export const getUpdateStatusResponse = () => respond(() => readUpdateStatus(), { failure: FAILURE, code: 'update_check_failed' });
export const checkForUpdateResponse = () => respond(() => checkForUpdateNow(), { failure: FAILURE, code: 'update_check_failed' });
