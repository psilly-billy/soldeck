// The update check: is there a newer release of Soldeck than the one in this folder?
//
// What it sends: one unauthenticated GET to the official repository's public release list on GitHub
// (RELEASES_URL, a constant: no setting changes where it goes), with `User-Agent: soldeck-update-check`,
// `Accept` and, when it has one, the `If-None-Match` of the last answer. No version, install id, account
// or other query parameter goes with it. `SOLDECK_UPDATE_CHECK=off` turns it off; then nothing is sent.
//
// When: never on a timer. The web app looks when a page asks and the last look is more than a day old
// (one look at a time), `pnpm start` looks once after Soldeck is ready, `pnpm doctor` reads the last
// answer or looks itself. After a failed look the next one waits an hour, and the last good answer stays.
//
// What is kept: `.local/update/check.json` (inside the private `.local/` folder, see folder-privacy.ts),
// written whole or not at all. It holds the releases GitHub listed (drafts and tags that are not release
// tags left out, notes cut at 20 KB), so a change of channel or an update of this folder is reflected at
// once, without asking GitHub again.
import { randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  compareReleaseVersions, isPrerelease, parseReleaseVersion, tagToVersion,
} from '../../packages/core/src/release-version';
import { inspectInstall, updateRefusalReason, type InstallInfo } from './install-kind';
import { otherRunningStarts, processAlive, startsDir } from './start-build';
import {
  isActivePhase, LAUNCHER_PROTOCOL, LAUNCHER_PROTOCOL_SETTING, publicState, readState, START_PID_SETTING, UPDATER_SETTING,
} from './updater/state.mjs';

type Env = Record<string, string | undefined>;
type Fetch = typeof globalThis.fetch;

// ---------------------------------------------------------------------------
// The contract with the web app's pages (apps/web/src/components/update-notice.tsx and Settings).
// ---------------------------------------------------------------------------

/** The steps of an update from the app (scripts/soldeck/updater/state.mjs has the rules). */
export type UpdatePhase = 'requested' | 'preparing' | 'waiting_for_work' | 'stopping' | 'backing_up' | 'swapping' | 'installing'
  | 'starting_new' | 'committed' | 'verifying'
  | 'done' | 'cancelled' | 'failed_before_stop' | 'rolling_back' | 'rolled_back' | 'failed_after_migration' | 'needs_manual_repair';

/** The update from the app that runs, or ran last (`.local/update/state.json`). */
export interface UpdateState {
  id: string; phase: UpdatePhase; from: string; to: string; startedAt: string; updatedAt: string;
  message?: string; waitingFor?: string[]; backupFile?: string; repair?: string[]; finishedAt?: string;
}

export interface UpdateStatus {
  enabled: boolean; current: string; channel: 'stable' | 'prerelease';
  latest?: { version: string; tag: string; publishedAt: string; notes: string; url: string }; // only when newer than current
  checkedAt?: string; error?: string;
  /** Whether the Update button can start an update now; when not, `reason` is a plain sentence (canUpdateFrom). */
  canUpdate: { ok: boolean; reason?: string };
  /** The update that runs, or the one that ended within the last day. */
  state?: UpdateState;
  /** Set on the answer to "Check now" pressed again within a minute: GitHub was not asked again, this is the last answer. */
  throttled?: boolean;
}

export type UpdateChannel = UpdateStatus['channel'];

/** `.env`: `SOLDECK_UPDATE_CHECK=off` turns the update check off. Default on. */
export const UPDATE_CHECK_SETTING = 'SOLDECK_UPDATE_CHECK';
/** `.env`: `stable` or `prerelease`. Default: prerelease when this version is one, stable otherwise. */
export const UPDATE_CHANNEL_SETTING = 'SOLDECK_UPDATE_CHANNEL';

export const OFFICIAL_REPOSITORY = 'psilly-billy/soldeck';
/** Where the check asks. A constant on purpose: tests pass another address as a parameter, nothing else can. */
export const RELEASES_URL = `https://api.github.com/repos/${OFFICIAL_REPOSITORY}/releases?per_page=20`;
export const USER_AGENT = 'soldeck-update-check';

export const REFRESH_AFTER_MS = 24 * 60 * 60 * 1000;
export const RETRY_AFTER_FAILURE_MS = 60 * 60 * 1000;
/** After "not found" (a repository that is not public yet, or was renamed), the next look waits longer. */
export const RETRY_AFTER_NOT_FOUND_MS = 6 * 60 * 60 * 1000;
export const REQUEST_TIMEOUT_MS = 5_000;
/** Release notes are cut to this many bytes (UTF-8). */
export const NOTES_LIMIT_BYTES = 20 * 1024;
/** The most of GitHub's answer that is read; 20 releases are far below it. */
const MAX_ANSWER_BYTES = 4 * 1024 * 1024;
const NOTES_CUT = '\n\n(The notes are longer: read the rest on GitHub.)';

const OFF = new Set(['off', '0', 'false', 'no']);

/** Whether the update check is on: anything but off/0/false/no (any case) is on, as for SOLDECK_AUTO_BACKUP. */
export function updateCheckEnabled(env: Env): boolean {
  return !OFF.has((env[UPDATE_CHECK_SETTING] ?? '').trim().toLowerCase());
}

/** The channel set in SOLDECK_UPDATE_CHANNEL, else prerelease for a prerelease version and stable otherwise. */
export function updateChannel(env: Env, current: string): UpdateChannel {
  const chosen = (env[UPDATE_CHANNEL_SETTING] ?? '').trim().toLowerCase();
  if (chosen === 'stable' || chosen === 'prerelease') return chosen;
  return isPrerelease(current) ? 'prerelease' : 'stable';
}

// ---------------------------------------------------------------------------
// Releases
// ---------------------------------------------------------------------------

/** A release as kept: published (not a draft), with a release tag. */
export interface ReleaseInfo {
  tag: string;
  version: string;
  /** GitHub marks it a prerelease. A version with a prerelease part counts as one either way. */
  prerelease: boolean;
  publishedAt: string;
  notes: string;
  url: string;
}

/** The release's page, built from the tag (which is checked), never taken from the answer. */
export function releasePageUrl(tag: string): string {
  return `https://github.com/${OFFICIAL_REPOSITORY}/releases/tag/${encodeURIComponent(tag)}`;
}

/** `text` cut to `limit` bytes of UTF-8, on a character boundary, with a note that it was cut. */
export function capNotes(text: string, limit = NOTES_LIMIT_BYTES): string {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.byteLength <= limit) return text;
  const room = limit - Buffer.byteLength(NOTES_CUT, 'utf8');
  // A cut inside a character decodes to U+FFFD at the end: drop it.
  const kept = new TextDecoder().decode(bytes.subarray(0, room)).replace(/\uFFFD+$/, '');
  return `${kept}${NOTES_CUT}`;
}

/** One entry of GitHub's list, or null for a draft, a tag that is not a release tag, or something not a release. */
function releaseFrom(entry: unknown): ReleaseInfo | null {
  if (!entry || typeof entry !== 'object') return null;
  const value = entry as Record<string, unknown>;
  if (value.draft !== false && value.draft !== undefined) return null;
  const tag = value.tag_name ?? value.tag;
  const version = tagToVersion(tag);
  if (!version) return null;
  const published = value.published_at ?? value.publishedAt;
  const notes = value.body ?? value.notes;
  return {
    tag: tag as string,
    version,
    prerelease: value.prerelease === true || isPrerelease(version),
    publishedAt: typeof published === 'string' && !Number.isNaN(Date.parse(published)) ? new Date(published).toISOString() : '',
    notes: typeof notes === 'string' ? capNotes(notes) : '',
    url: releasePageUrl(tag as string),
  };
}

/** GitHub's answer as kept, or null when it is not a list. */
export function releasesFrom(answer: unknown): ReleaseInfo[] | null {
  if (!Array.isArray(answer)) return null;
  return answer.map(releaseFrom).filter((release): release is ReleaseInfo => release !== null);
}

/**
 * The newest release on `channel` that is newer than `current`, or null. Drafts and tags that are not
 * release tags are never picked; on the stable channel neither are prereleases.
 */
export function pickLatestRelease(releases: readonly unknown[], current: string, channel: UpdateChannel): ReleaseInfo | null {
  const installed = parseReleaseVersion(current);
  if (!installed) return null;
  let best: ReleaseInfo | null = null;
  for (const release of releasesFrom([...releases]) ?? []) {
    if (channel === 'stable' && release.prerelease) continue;
    if (compareReleaseVersions(release.version, installed) <= 0) continue;
    if (!best || compareReleaseVersions(release.version, best.version) > 0) best = release;
  }
  return best;
}

// ---------------------------------------------------------------------------
// The kept answer
// ---------------------------------------------------------------------------

export interface UpdateCheckCache {
  /** The last look that got an answer (a list, or "not changed"). */
  checkedAt?: string;
  /** The last look, whatever came of it. */
  attemptedAt?: string;
  /** GitHub's ETag of the list below, sent back as If-None-Match. */
  etag?: string;
  /** The releases of the last good answer. */
  releases: ReleaseInfo[];
  /** Why the last look failed; absent when it worked. */
  error?: string;
  /** After a failed look: when the next look may be made. */
  retryAt?: string;
}

export function updateCheckFile(rootDir: string): string {
  return join(rootDir, '.local', 'update', 'check.json');
}

const isTime = (value: unknown): value is string => typeof value === 'string' && !Number.isNaN(Date.parse(value));

/** The kept answer, or null when there is none or it cannot be read. What is in it is checked again. */
export function readUpdateCheck(rootDir: string): UpdateCheckCache | null {
  let value: Record<string, unknown>;
  try {
    value = JSON.parse(readFileSync(updateCheckFile(rootDir), 'utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return {
    ...(isTime(value.checkedAt) ? { checkedAt: value.checkedAt } : {}),
    ...(isTime(value.attemptedAt) ? { attemptedAt: value.attemptedAt } : {}),
    ...(typeof value.etag === 'string' && value.etag.length <= 200 ? { etag: value.etag } : {}),
    releases: releasesFrom(value.releases) ?? [],
    ...(typeof value.error === 'string' ? { error: value.error.slice(0, 500) } : {}),
    ...(isTime(value.retryAt) ? { retryAt: value.retryAt } : {}),
  };
}

/**
 * Answers that could not be written (a read-only or full disk), per folder, newest first. They count for
 * this process, the time of the next look included, so such a folder does not make every caller ask GitHub.
 */
const unsaved = new Map<string, UpdateCheckCache>();

/** The newest answer: one this process could not write, else the file. */
export function loadUpdateCheck(rootDir: string): UpdateCheckCache | null {
  return unsaved.get(rootDir) ?? readUpdateCheck(rootDir);
}

/** Whole or not at all: written under a temporary name in a folder only this user can open, then renamed. */
function writeUpdateCheck(rootDir: string, cache: UpdateCheckCache): void {
  const file = updateCheckFile(rootDir);
  mkdirSync(join(rootDir, '.local', 'update'), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(cache, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, file);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

/**
 * Is a look due: never looked, or the last answer is a day old; after a failed look, not before its
 * `retryAt` (an hour later, six after "not found").
 */
export function refreshDue(cache: UpdateCheckCache | null, now: Date): boolean {
  if (!cache) return true;
  const at = (text: string | undefined) => (text ? Date.parse(text) : Number.NaN);
  const time = now.getTime();
  // A time ahead of the clock (the clock was set back) is not trusted.
  const older = (when: number, limit: number) => Number.isNaN(when) || when > time || time - when >= limit;
  if (cache.error) {
    const retry = at(cache.retryAt);
    if (!Number.isNaN(retry)) {
      if (time < retry && retry - time <= RETRY_AFTER_NOT_FOUND_MS) return false;
    } else if (!older(at(cache.attemptedAt), RETRY_AFTER_FAILURE_MS)) {
      return false;
    }
  }
  return older(at(cache.checkedAt), REFRESH_AFTER_MS);
}

// ---------------------------------------------------------------------------
// Asking GitHub
// ---------------------------------------------------------------------------

const COULD_NOT = 'Soldeck could not check for updates';

/** The plain sentence for an answer that is not a list of releases. */
function statusError(status: number): string {
  if (status === 404) {
    return `${COULD_NOT}: the release list of github.com/${OFFICIAL_REPOSITORY} could not be reached `
      + '(GitHub answered "not found"; the repository may not be public yet). It will try again later.';
  }
  if (status === 403 || status === 429) {
    return `${COULD_NOT}: GitHub is limiting requests from this network right now (HTTP ${status}). It will try again later.`;
  }
  return `${COULD_NOT}: GitHub answered HTTP ${status}. It will try again later.`;
}

/** Reads at most MAX_ANSWER_BYTES of the body. */
async function readLimited(response: Response): Promise<string> {
  if (!response.body) return response.text();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_ANSWER_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new SyntaxError('answer too large');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export interface RefreshInput {
  rootDir: string;
  env: Env;
  fetch?: Fetch;
  now?: () => Date;
  /** Look now, whatever the age of the last answer (the "Check now" button, which limits itself). */
  force?: boolean;
  timeoutMs?: number;
  /** Tests only: another address. Product code never passes one. */
  url?: string;
}

/** One look at GitHub's list, from `previous`. Never throws: a failure is the `error` of the result. */
async function lookOnce(input: RefreshInput, previous: UpdateCheckCache | null): Promise<UpdateCheckCache> {
  const now = (input.now ?? (() => new Date()))();
  const kept: UpdateCheckCache = previous ?? { releases: [] };
  const failed = (error: string, retryAfterMs = RETRY_AFTER_FAILURE_MS): UpdateCheckCache => ({
    ...kept, attemptedAt: now.toISOString(), error, retryAt: new Date(now.getTime() + retryAfterMs).toISOString(),
  });
  const headers: Record<string, string> = { 'User-Agent': USER_AGENT, Accept: 'application/vnd.github+json' };
  if (kept.etag && kept.checkedAt) headers['If-None-Match'] = kept.etag;
  const controller = new AbortController();
  const timeoutMs = input.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let response: Response;
    try {
      response = await (input.fetch ?? globalThis.fetch)(input.url ?? RELEASES_URL, {
        method: 'GET', headers, signal: controller.signal, redirect: 'follow', credentials: 'omit', cache: 'no-store',
      });
    } catch {
      return failed(`${COULD_NOT}: GitHub could not be reached (no network, or no answer within ${Math.round(timeoutMs / 1000)} seconds). `
        + 'It will try again later.');
    }
    if (response.status === 304) {
      await response.body?.cancel().catch(() => undefined);
      const unchanged: UpdateCheckCache = { ...kept, checkedAt: now.toISOString(), attemptedAt: now.toISOString() };
      delete unchanged.error;
      delete unchanged.retryAt;
      return unchanged;
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return failed(statusError(response.status), response.status === 404 ? RETRY_AFTER_NOT_FOUND_MS : RETRY_AFTER_FAILURE_MS);
    }
    let releases: ReleaseInfo[] | null;
    try {
      releases = releasesFrom(JSON.parse(await readLimited(response)));
    } catch (error) {
      if (controller.signal.aborted && !(error instanceof SyntaxError)) {
        return failed(`${COULD_NOT}: GitHub did not finish answering within ${Math.round(timeoutMs / 1000)} seconds. It will try again later.`);
      }
      releases = null;
    }
    if (!releases) return failed(`${COULD_NOT}: GitHub's answer was not a list of releases. It will try again later.`);
    const etag = response.headers.get('etag');
    return {
      checkedAt: now.toISOString(), attemptedAt: now.toISOString(),
      ...(etag && etag.length <= 200 ? { etag } : {}),
      releases,
    };
  } finally {
    clearTimeout(timer);
  }
}

/** Looks in progress, one per folder, so concurrent callers in one process share one request. */
const inFlight = new Map<string, Promise<UpdateCheckCache | null>>();

/**
 * Looks at GitHub when a look is due (or `force`), keeps the answer, and returns what is kept. With the
 * check turned off it sends nothing and returns the kept answer as it is. Never throws.
 */
export function refreshUpdateCheck(input: RefreshInput): Promise<UpdateCheckCache | null> {
  const previous = loadUpdateCheck(input.rootDir);
  if (!updateCheckEnabled(input.env)) return Promise.resolve(previous);
  const running = inFlight.get(input.rootDir);
  if (running) return running;
  const now = (input.now ?? (() => new Date()))();
  if (!input.force && !refreshDue(previous, now)) return Promise.resolve(previous);
  const look = (async () => {
    const next = await lookOnce(input, previous);
    try {
      writeUpdateCheck(input.rootDir, next);
      unsaved.delete(input.rootDir);
    } catch {
      // Not written (a full disk, a folder that cannot be written): kept in memory for this process instead.
      unsaved.set(input.rootDir, next);
    }
    return next;
  })().catch(() => previous).finally(() => inFlight.delete(input.rootDir));
  inFlight.set(input.rootDir, look);
  return look;
}

// ---------------------------------------------------------------------------
// What callers show
// ---------------------------------------------------------------------------

/** The version in the root package.json, or null when it cannot be read or is not a version. */
export function readCurrentVersion(rootDir: string): string | null {
  try {
    const version = (JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8')) as { version?: unknown }).version;
    return parseReleaseVersion(version) ? (version as string) : null;
  } catch {
    return null;
  }
}

export interface StatusInput {
  /** Holds package.json (and, unless `cacheDir` is given, `.local/update/`). */
  rootDir: string;
  env: Env;
  fetch?: Fetch;
  now?: () => Date;
  /**
   * `never`: the kept answer only. `if-due`: look when a look is due, waiting at most `waitMs` for it (the look
   * goes on after that and is kept). `force`: look now and wait for it.
   */
  refresh?: 'never' | 'if-due' | 'force';
  waitMs?: number;
  timeoutMs?: number;
  /** Where `.local/update/` is, when not in `rootDir` (tests of the web app). */
  cacheDir?: string;
  /** Whether this Soldeck was started by pnpm start's supervisor (supervisorFromEnv when not given). */
  supervisor?: SupervisorCheck;
  /** `skip`: leave the update in progress out of `canUpdate` (the update itself re-checks the rest). */
  state?: 'skip';
  /**
   * This copy's kind (install-kind.ts), for `canUpdate.reason`; looked up with git when not given. `skip` for a
   * caller that does not show that reason (pnpm doctor, pnpm start): git is then not run.
   */
  install?: InstallInfo | (() => Promise<InstallInfo>) | 'skip';
  url?: string;
}

/** Whether Soldeck runs under pnpm start's supervisor, which is what carries an update out. */
export interface SupervisorCheck { ok: boolean; reason?: string }

const NOT_SUPERVISED = 'Soldeck can update itself only when it was started with pnpm start. This one runs another way '
  + '(pnpm dev or pnpm worker), so follow docs/upgrading.md, or stop it and start it with pnpm start.';

/**
 * The web app's view: started by the supervisor (SOLDECK_UPDATER and the protocol it speaks, set by launch.mjs),
 * through a start.ts that still runs and is noted in .local/starts, and no other pnpm start of this folder runs.
 */
export function supervisorFromEnv(env: Env, rootDir: string, alive: (pid: number) => boolean = processAlive): SupervisorCheck {
  if (env[UPDATER_SETTING] !== '1' || env[LAUNCHER_PROTOCOL_SETTING] !== LAUNCHER_PROTOCOL) return { ok: false, reason: NOT_SUPERVISED };
  const pid = Number(env[START_PID_SETTING]);
  let noted: string[] = [];
  try {
    noted = readdirSync(startsDir(rootDir));
  } catch {
    // None noted.
  }
  if (!Number.isInteger(pid) || pid <= 0 || !alive(pid) || !noted.includes(String(pid))) return { ok: false, reason: NOT_SUPERVISED };
  if (otherRunningStarts(rootDir, pid, alive).length) {
    return { ok: false, reason: 'Another pnpm start of this folder is running. Stop it first: an update would change the files it runs from.' };
  }
  return { ok: true };
}

/** `soldeck.minAutoUpdateFrom: X` in a release's notes: the oldest version that may update to it from the app. */
export function minAutoUpdateFrom(notes: string): string | null {
  const match = /\bsoldeck\.minAutoUpdateFrom\s*[:=]\s*`?v?([0-9][0-9A-Za-z.-]*[0-9A-Za-z])/.exec(notes);
  return match && parseReleaseVersion(match[1]) ? match[1]! : null;
}

/**
 * Whether the Update button can start an update, and why not in one plain sentence: an update runs already; this
 * copy is not a clean clone of the official repository; it was not started by pnpm start (or another start of
 * this folder runs); there is nothing newer; or the release must be installed by hand from this version. That the
 * commit checked out is an ancestor of the release is checked when the update starts (git-release.mjs).
 */
export function canUpdateFrom(input: {
  install: InstallInfo | null; supervisor: SupervisorCheck; current: string | null; latest: ReleaseInfo | null; state: UpdateState | null;
}): UpdateStatus['canUpdate'] {
  if (input.state && isActivePhase(input.state.phase)) return { ok: false, reason: 'An update is running already.' };
  if (!input.install) return { ok: false };
  const refusal = updateRefusalReason(input.install);
  if (refusal) return { ok: false, reason: refusal };
  if (!input.supervisor.ok) return { ok: false, reason: input.supervisor.reason ?? NOT_SUPERVISED };
  if (!input.current || !input.latest) return { ok: false, reason: 'There is no newer release to update to.' };
  const minimum = minAutoUpdateFrom(input.latest.notes);
  if (minimum && compareReleaseVersions(input.current, minimum) < 0) {
    return {
      ok: false,
      reason: `Soldeck ${input.latest.version} cannot be installed from the app on ${input.current}: it needs ${minimum} or later first. Follow docs/upgrading.md.`,
    };
  }
  return { ok: true };
}

/** How long a finished update is still shown. */
const FINISHED_SHOWN_MS = 24 * 60 * 60 * 1000;

/** The update in `dir`: one that runs, or one that ended within the last day. */
export function readUpdateState(dir: string, now: Date = new Date()): UpdateState | null {
  const record = readState(dir);
  if (!record) return null;
  if (!isActivePhase(record.phase)) {
    const ended = Date.parse(record.finishedAt ?? record.updatedAt);
    if (Number.isNaN(ended) || now.getTime() - ended > FINISHED_SHOWN_MS) return null;
  }
  return (publicState(record) as UpdateState | undefined) ?? null;
}

/** The status from a kept answer, without asking anyone. */
export function statusFrom(cache: UpdateCheckCache | null, input: {
  current: string | null; env: Env; install: InstallInfo | null; supervisor?: SupervisorCheck; state?: UpdateState | null;
}): UpdateStatus {
  const current = input.current ?? 'unknown';
  const channel = updateChannel(input.env, current);
  const enabled = updateCheckEnabled(input.env);
  const state = input.state ?? null;
  const shownState = state ? { state } : {};
  const latest = input.current && enabled && cache ? pickLatestRelease(cache.releases, input.current, channel) : null;
  const canUpdate = canUpdateFrom({
    install: input.install, supervisor: input.supervisor ?? { ok: false, reason: NOT_SUPERVISED }, current: input.current, latest, state,
  });
  if (!input.current) {
    return { enabled, current, channel, canUpdate, ...shownState, error: 'Soldeck could not read its own version from package.json, so it cannot tell whether a release is newer.' };
  }
  if (!enabled) return { enabled, current, channel, canUpdate, ...shownState };
  return {
    enabled, current, channel, canUpdate,
    ...(latest ? { latest: { version: latest.version, tag: latest.tag, publishedAt: latest.publishedAt, notes: latest.notes, url: latest.url } } : {}),
    ...(cache?.checkedAt ? { checkedAt: cache.checkedAt } : {}),
    ...(cache?.error ? { error: cache.error } : {}),
    ...shownState,
  };
}

/** The update status for a caller: reads the kept answer, and looks at GitHub as `refresh` says. Never throws. */
export async function getUpdateStatus(input: StatusInput): Promise<UpdateStatus> {
  const cacheRoot = input.cacheDir ?? input.rootDir;
  const current = readCurrentVersion(input.rootDir);
  const mode = input.refresh ?? 'never';
  if (current && mode !== 'never') {
    const look = refreshUpdateCheck({
      rootDir: cacheRoot, env: input.env, fetch: input.fetch, now: input.now, force: mode === 'force', timeoutMs: input.timeoutMs, url: input.url,
    });
    if (mode === 'force' || input.waitMs === undefined) {
      await look;
    } else {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([look, new Promise(resolve => { timer = setTimeout(resolve, input.waitMs); })]);
      clearTimeout(timer);
    }
  }
  let install: InstallInfo | null;
  try {
    install = input.install === 'skip' ? null : typeof input.install === 'function' ? await input.install() : input.install ?? await inspectInstall(input.rootDir);
  } catch (error) {
    install = { kind: 'git-fork', dirty: false, branch: null, head: null, origin: null, gitError: error instanceof Error ? error.message : String(error) };
  }
  const now = (input.now ?? (() => new Date()))();
  const state = readUpdateState(cacheRoot, now);
  const supervisor = install ? input.supervisor ?? supervisorFromEnv(input.env, input.rootDir) : { ok: false };
  return statusFrom(loadUpdateCheck(cacheRoot), { current, env: input.env, install, supervisor, state: input.state === 'skip' ? null : state });
}

/** The line `pnpm start` and `pnpm doctor` print when a newer release is out; none otherwise. */
export function updateNoticeLines(status: UpdateStatus): string[] {
  if (!status.enabled || !status.latest) return [];
  return [`Update available: Soldeck ${status.latest.version} (this copy is ${status.current}). `
    + 'See Settings → Updates in Soldeck, or docs/upgrading.md.'];
}
