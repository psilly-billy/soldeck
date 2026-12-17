// The state of an update from the app, and the one rule for how it moves on (nextStep).
//
// The state lives in `.local/update/state.json` (inside the private `.local/` folder), written whole or not at
// all before each step starts, so whoever reads it (the web app, the supervisor's maintenance page, the next
// `pnpm start` after a crash) always sees the step that runs or the last one that ran. The steps:
//
//   requested -> preparing -> waiting_for_work                                  (the app runs; pnpm start's start.ts)
//   -> stopping -> backing_up                                                   (start.ts stops the web app and worker,
//                                                                                then backs the database up)
//   -> swapping -> installing -> starting_new                                   (the app is down; the supervisor)
//   -> committed -> verifying -> done                                           (the new web app and worker run)
//
// `committed` is the point of no return: it is written right before the new version's web app and worker start,
// and they upgrade the database's schema when they start, which an older Soldeck then refuses to run on. So a
// failure before it puts the old version back (rolling_back -> rolled_back), and a failure after it does that
// only when the new version had no schema upgrade to make (willMigrate false); otherwise it stops with a guided
// restore (failed_after_migration). A rollback that fails itself ends in needs_manual_repair, with the commands.
//
// Plain JavaScript with Node's own modules only: the supervisor (launch.mjs) loads it while node_modules may be
// half replaced.
import { randomBytes } from 'node:crypto';
import { appendFileSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isActivePhase, isCancellablePhase, isFinalPhase } from './phase-labels.mjs';

/** The exit code start.ts ends with to hand over to the supervisor for an update. */
export const UPDATE_EXIT_CODE = 75;
/** The version of the protocol between the supervisor and start.ts (environment, IPC messages, exit code). */
export const LAUNCHER_PROTOCOL = '1';
/** Set by the supervisor for start.ts, and by start.ts for the web app: started by `pnpm start`'s supervisor. */
export const UPDATER_SETTING = 'SOLDECK_UPDATER';
export const LAUNCHER_PROTOCOL_SETTING = 'SOLDECK_LAUNCHER_PROTOCOL';
/** Set by the supervisor for the start.ts of a new version: the version it must turn out to be. */
export const UPDATE_TARGET_SETTING = 'SOLDECK_UPDATE_TARGET';
/** Set by start.ts for the web app: the process of the start that runs it (.local/starts). */
export const START_PID_SETTING = 'SOLDECK_START_PID';
/** How long the new version has, once started, to answer ready. */
export const VERIFY_LIMIT_MS = 10 * 60 * 1000;

export const PHASES = Object.freeze([
  'requested', 'preparing', 'waiting_for_work', 'stopping', 'backing_up', 'swapping', 'installing', 'starting_new',
  'committed', 'verifying', 'done', 'cancelled', 'failed_before_stop', 'rolling_back', 'rolled_back',
  'failed_after_migration', 'needs_manual_repair',
]);

/** The steps before the supervisor takes over: a failure there changed no file and no data. */
const BEFORE_STOP = new Set(['requested', 'preparing', 'waiting_for_work', 'stopping', 'backing_up']);
/** The app is down and the files change, but the new version has not started: put the old one back. */
const BEFORE_COMMIT = new Set(['swapping', 'installing', 'starting_new']);
const AFTER_COMMIT = new Set(['committed', 'verifying']);

const FORWARD = Object.freeze({
  requested: 'preparing', preparing: 'waiting_for_work', waiting_for_work: 'stopping', stopping: 'backing_up',
  backing_up: 'swapping', swapping: 'installing', installing: 'starting_new', starting_new: 'committed',
  committed: 'verifying', verifying: 'done', rolling_back: 'rolled_back',
});

export { isActivePhase, isCancellablePhase, isFinalPhase };

/** The fields of the state the web app and the maintenance page show (UpdateState in update-check.ts). */
const PUBLIC_FIELDS = ['id', 'phase', 'from', 'to', 'startedAt', 'updatedAt', 'message', 'waitingFor', 'backupFile', 'repair', 'finishedAt'];

/**
 * Where an update failed or stopped, as the phase it goes to. Pure: no clock, no files.
 *
 * Events: `ok` (the step is done: the next one), `fail` (the step failed), `cancel` (the user cancelled; only
 * before the app stops), `crash` (the supervisor found this phase when it started, or start.ts ended without
 * handing over: the step did not finish). `at` is the time of the event, `message` what to tell the user, and
 * `patch` fields to set (waitingFor, willMigrate, ...). A final phase never changes.
 */
export function nextStep(state, event) {
  const phase = state.phase;
  if (isFinalPhase(phase)) return state;
  let to = phase;
  if (event.type === 'ok') {
    to = FORWARD[phase] ?? phase;
  } else if (event.type === 'cancel') {
    // The app accepts a cancel up to waiting_for_work; start.ts looks once more right after it wrote `stopping`,
    // before it stops anything, so a cancel accepted at that moment is still honoured.
    if (isCancellablePhase(phase) || phase === 'stopping') to = 'cancelled';
  } else if (event.type === 'fail' || event.type === 'crash') {
    if (BEFORE_STOP.has(phase)) to = 'failed_before_stop';
    else if (BEFORE_COMMIT.has(phase)) to = 'rolling_back';
    // Not known whether the schema was upgraded: as if it was, never a rollback onto a newer schema.
    // (A patch with the event may say so: a new version that reports it started nothing.)
    else if (AFTER_COMMIT.has(phase)) to = ({ ...state, ...event.patch }).willMigrate === false ? 'rolling_back' : 'failed_after_migration';
    // A rollback that failed needs a person. One the supervisor did not finish (it was stopped) is tried again.
    else if (phase === 'rolling_back') to = event.type === 'crash' ? 'rolling_back' : 'needs_manual_repair';
  }
  if (to === phase && event.type !== 'crash' && !event.patch) return state;
  const next = { ...state, ...(event.patch ?? {}), phase: to, updatedAt: event.at ?? state.updatedAt };
  // What was said about the last step does not carry over to the next one, except why a rollback started.
  if (event.message !== undefined) next.message = event.message;
  else if (!(phase === 'rolling_back' && to === 'rolled_back') && to !== phase) delete next.message;
  if (to !== 'waiting_for_work' && !(event.patch && 'waitingFor' in event.patch)) delete next.waitingFor;
  if (isFinalPhase(to)) next.finishedAt = event.at ?? state.updatedAt;
  return next;
}

/** The state as the web app and the maintenance page show it: without the supervisor's own fields. */
export function publicState(record) {
  if (!record) return undefined;
  const out = {};
  for (const field of PUBLIC_FIELDS) if (record[field] !== undefined) out[field] = record[field];
  return out;
}

// ---------------------------------------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------------------------------------

/** `.local/update/` of the folder that holds `.local` (the checkout, or a test's folder). */
export const updateDir = dir => join(dir, '.local', 'update');
export const stateFile = dir => join(updateDir(dir), 'state.json');
export const requestFile = dir => join(updateDir(dir), 'request.json');
export const cancelFile = dir => join(updateDir(dir), 'cancel.json');
/** Where `apps/web/.next` waits while the new version builds, so a rollback needs no build. */
export const previousBuildDir = dir => join(updateDir(dir), 'previous-next');
export const updateLogFile = dir => join(dir, '.local', 'logs', 'update.log');
/**
 * Windows: start.ts (process `pid`) asks its web app and worker to stop for an update by writing this file; their
 * parent guard (scripts/soldeck/parent-guard.mjs, which builds the same path) looks for it.
 */
export const stopRequestFile = (dir, pid) => join(updateDir(dir), `stop-${pid}`);

const BUSY = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY']);

/** Waits `ms` without an event loop (for the few synchronous retries below). */
export function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Runs `fn`, again after a pause when Windows says the file is busy (another program has it open: a virus
 * scanner, an indexer, a reader of the same file), up to `attempts` times.
 */
export function retryBusySync(fn, attempts = 6, pauseMs = 250) {
  for (let attempt = 1; ; attempt++) {
    try {
      return fn();
    } catch (error) {
      if (attempt >= attempts || !BUSY.has(error?.code)) throw error;
      sleepSync(pauseMs * attempt);
    }
  }
}

/** Whole or not at all: under a temporary name, then renamed over the old file. Only this user can read it. */
export function writeJsonAtomic(file, value) {
  mkdirSync(join(file, '..'), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    // Windows refuses to replace a file another process is reading at this moment: try again shortly.
    retryBusySync(() => renameSync(temporary, file));
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

const isText = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max;
const isTime = value => typeof value === 'string' && value.length <= 40 && !Number.isNaN(Date.parse(value));
const textList = (value, maxItems, maxLength) => Array.isArray(value) && value.length <= maxItems
  && value.every(item => typeof item === 'string' && item.length <= maxLength);

/** The state written in `dir`, or null when there is none or it is not one. What is in it is checked. */
export function readState(dir) {
  const value = readJson(stateFile(dir));
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (!isText(value.id, 100) || !PHASES.includes(value.phase) || !isText(value.from, 64) || !isText(value.to, 64)) return null;
  if (!isTime(value.startedAt) || !isTime(value.updatedAt)) return null;
  const record = { ...value };
  for (const field of ['message', 'backupFile', 'oldHead', 'oldBranch', 'commit', 'settledAt']) {
    if (record[field] !== undefined && !isText(record[field], 4000)) delete record[field];
  }
  for (const field of ['waitingFor', 'repair', 'restoreCommands']) {
    if (record[field] !== undefined && !textList(record[field], 40, 2000)) delete record[field];
  }
  if (record.finishedAt !== undefined && !isTime(record.finishedAt)) delete record.finishedAt;
  for (const field of ['willMigrate', 'nothingChanged', 'databaseWasEmpty']) {
    if (record[field] !== undefined && typeof record[field] !== 'boolean') delete record[field];
  }
  return record;
}

export function writeState(dir, record) {
  writeJsonAtomic(stateFile(dir), record);
}

/** A request the web app wrote: `{ id, version }`, or null. */
export function readRequest(dir) {
  const value = readJson(requestFile(dir));
  if (!value || !isText(value.id, 100) || !isText(value.version, 64)) return null;
  return { id: value.id, version: value.version };
}

/** The request, removed from the folder so it is acted on once. Null when there is none. */
export function takeRequest(dir) {
  const request = readRequest(dir);
  rmSync(requestFile(dir), { force: true });
  return request;
}

/** Whether the user asked to cancel the update `id`. */
export function cancelRequested(dir, id) {
  const value = readJson(cancelFile(dir));
  return !!value && value.id === id;
}

/** Whether a process with this id runs (one of another user's counts too). */
export function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

/**
 * Stop requests (stopRequestFile) of start.ts processes that no longer run: one left behind by a crash would stop
 * the children of a later start.ts that got the same process id. `alive` (tests).
 */
export function clearStaleStopRequests(dir, alive = processAlive) {
  let names;
  try {
    names = readdirSync(updateDir(dir));
  } catch {
    return;
  }
  for (const name of names) {
    const match = /^stop-(\d+)$/.exec(name);
    if (match && !alive(Number(match[1]))) rmSync(join(updateDir(dir), name), { force: true });
  }
}

/** Leftover request and cancel files of an update that is over, and stop requests of ended processes. */
export function clearRequests(dir) {
  rmSync(requestFile(dir), { force: true });
  rmSync(cancelFile(dir), { force: true });
  clearStaleStopRequests(dir);
}

/** One line in `.local/logs/update.log`, with the time. Never throws: the log must not stop an update. */
export function logLine(dir, line) {
  try {
    mkdirSync(join(dir, '.local', 'logs'), { recursive: true, mode: 0o700 });
    appendFileSync(updateLogFile(dir), `${new Date().toISOString()} ${line}\n`, { mode: 0o600 });
  } catch {
    // Nothing more to do.
  }
}

/** A new id for an update. */
export function newUpdateId() {
  return randomBytes(8).toString('hex');
}
