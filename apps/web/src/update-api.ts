// The update check and the update from the app, for the web app's pages (scripts/soldeck/update-check.ts does the
// checking; scripts/soldeck/update-request.ts and the supervisor, launch.mjs, carry an update out).
//
// GET  /api/update/status  the kept answer, with the update that runs (or ended within a day) and whether the
//                          Update button can start one (`canUpdate`). When a look is due (the last answer is more
//                          than a day old, or an hour after a failed look), one look starts; the answer waits for
//                          it a moment and otherwise comes from what is kept, while the look goes on and is kept.
// POST /api/update/check   "Check now": looks at GitHub now. At most one such look a minute: a second
//                          press within the minute answers what is kept, marked `throttled`, without
//                          asking GitHub again.
// POST /api/update/apply   `{ "version": "<the newest release>" }`: starts the update. The version must be the
//                          newest release the kept answer holds, and canUpdate must be ok; the browser never names a
//                          ref or a URL. Writes the state `requested` and the request pnpm start's start.ts acts on,
//                          and answers 202 `{ state }`; 409 `{ code, error }` when it cannot start.
// POST /api/update/cancel  Cancels the update while it is still being prepared (requested, preparing,
//                          waiting_for_work): 202 `{ state }`; 409 otherwise. Its body is not read.
//
// All go through apiRoute, like every route: this computer only, this browser's access key, no request
// another site started. No Google sign-in is needed: the answer is about Soldeck's own folder and the
// public release list, nothing of any Google account or project, and the notice must show before anyone
// signs in.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { respond } from './api-route';
import { jsonNoStore } from './auth';
import { requestJson } from './json-body';
import { soldeckFolder } from './migration-backup';
import { inspectInstall, type InstallInfo } from '../../../scripts/soldeck/install-kind';
import {
  getUpdateStatus, readUpdateState, type StatusInput, type SupervisorCheck, type UpdateStatus,
} from '../../../scripts/soldeck/update-check';
import {
  cancelFile, isActivePhase, isCancellablePhase, newUpdateId, publicState, readState, requestFile, writeJsonAtomic, writeState,
  type UpdateRecord,
} from '../../../scripts/soldeck/updater/state.mjs';

type Env = Record<string, string | undefined>;

export interface UpdateApiDependencies {
  rootDir: string;
  /** Where `.local/update/` is kept, when not in `rootDir`. */
  cacheDir?: string;
  env: Env;
  fetch: typeof fetch;
  now: () => Date;
  inspect: () => Promise<InstallInfo>;
  /** Whether this web app runs under pnpm start's supervisor (update-check.ts supervisorFromEnv when not given). */
  supervisor?: () => SupervisorCheck;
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

const refusedInTests: typeof fetch = () => Promise.reject(new Error('Tests of the update check inject their own fetch.'));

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
    ...(injected?.supervisor ? { supervisor: injected.supervisor } : {}),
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
    refresh, waitMs, install: () => installOf(deps), ...(deps.supervisor ? { supervisor: deps.supervisor() } : {}),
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

/** Where `.local/update/` is: next to the kept answer. */
const updateFolder = (deps: UpdateApiDependencies) => deps.cacheDir ?? deps.rootDir;

const refusal = (code: string, error: string) => jsonNoStore({ code, error }, { status: 409 });

/** The version asked for: `{ "version": "..." }` and nothing else. */
async function requestedVersion(request: Request): Promise<string | Response> {
  let body: unknown;
  try {
    body = await requestJson(request);
  } catch {
    return jsonNoStore({ error: 'Send { "version": "<the version to update to>" }.' }, { status: 400 });
  }
  const keys = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : null;
  const version = (body as { version?: unknown } | null)?.version;
  if (!keys || keys.length !== 1 || typeof version !== 'string' || !version || version.length > 64) {
    return jsonNoStore({ error: 'Send { "version": "<the version to update to>" }.' }, { status: 400 });
  }
  return version;
}

export async function applyUpdate(request: Request): Promise<Response> {
  const version = await requestedVersion(request);
  if (version instanceof Response) return version;
  const deps = dependencies();
  const status = await getUpdateStatus(statusInput(deps, 'never'));
  if (!status.latest || status.latest.version !== version) {
    return refusal('not_latest', status.latest
      ? `Soldeck ${status.latest.version} is the newest release, not ${version}. Reload the page and try again.`
      : 'There is no newer release to update to. Check for updates again.');
  }
  if (!status.canUpdate.ok) return refusal('cannot_update', status.canUpdate.reason ?? 'This copy of Soldeck cannot be updated from the app.');
  const dir = updateFolder(deps);
  const running = readState(dir);
  if (running && isActivePhase(running.phase)) return refusal('update_running', 'An update is running already.');
  const at = deps.now().toISOString();
  const record: UpdateRecord = { id: newUpdateId(), phase: 'requested', from: status.current, to: version, startedAt: at, updatedAt: at };
  // The state first, so the page shows the update at once; then the request pnpm start acts on.
  writeState(dir, record);
  rmSync(cancelFile(dir), { force: true });
  writeJsonAtomic(requestFile(dir), { id: record.id, version });
  return jsonNoStore({ state: publicState(record) }, { status: 202 });
}

export async function cancelUpdate(): Promise<Response> {
  const deps = dependencies();
  const dir = updateFolder(deps);
  const running = readState(dir);
  if (!running || !isCancellablePhase(running.phase)) {
    return refusal('not_cancellable', running && isActivePhase(running.phase)
      ? 'The update has gone too far to be cancelled: Soldeck is stopping for it, or installing it.'
      : 'No update is running, so there is nothing to cancel.');
  }
  writeJsonAtomic(cancelFile(dir), { id: running.id });
  // pnpm start may have moved on between the first look and the write: the cancel counts only if the update is
  // still at a step that can be cancelled (or was cancelled already) once it is written.
  const after = readState(dir);
  if (!after || after.id !== running.id || !(isCancellablePhase(after.phase) || after.phase === 'cancelled')) {
    rmSync(cancelFile(dir), { force: true });
    return refusal('not_cancellable', 'The update has gone too far to be cancelled: Soldeck is stopping for it, or installing it.');
  }
  return jsonNoStore({ state: readUpdateState(dir, deps.now()) ?? publicState(after) }, { status: 202 });
}

const FAILURE = 'Soldeck could not read the update check. Try again.';
const APPLY_FAILURE = 'Soldeck could not start the update. Try again.';

export const getUpdateStatusResponse = () => respond(() => readUpdateStatus(), { failure: FAILURE, code: 'update_check_failed' });
export const checkForUpdateResponse = () => respond(() => checkForUpdateNow(), { failure: FAILURE, code: 'update_check_failed' });
export const applyUpdateResponse = (request: Request) => respond(() => applyUpdate(request), { failure: APPLY_FAILURE, code: 'update_failed' });
export const cancelUpdateResponse = () => respond(() => cancelUpdate(), { failure: APPLY_FAILURE, code: 'update_failed' });
