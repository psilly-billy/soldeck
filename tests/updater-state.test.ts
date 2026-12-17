/**
 * The rule for how an update moves on (scripts/soldeck/updater/state.mjs nextStep), for every phase and every
 * event, and what the supervisor does with each phase it finds when it starts (a crash). Also: the state file is
 * written whole and read back checked, and the supervisor's version order is the app's.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { compareReleaseVersions } from '../packages/core/src/release-version';
import {
  cancelRequested, clearRequests, isFinalPhase, stopRequestFile, nextStep, PHASES, publicState, readRequest, readState, stateFile, takeRequest, writeJsonAtomic, writeState,
  requestFile, cancelFile, updateDir, type UpdatePhase, type UpdateRecord,
} from '../scripts/soldeck/updater/state.mjs';
import { compareVersions, nodeSatisfies } from '../scripts/soldeck/updater/version.mjs';
import { PHASE_LABELS } from '../scripts/soldeck/updater/phase-labels.mjs';

const AT = '2026-12-17T12:00:00.000Z';
const LATER = '2026-12-17T12:05:00.000Z';

function record(phase: UpdatePhase, extra: Partial<UpdateRecord> = {}): UpdateRecord {
  return { id: 'u1', phase, from: '0.1.0-alpha.1', to: '0.1.0-alpha.2', startedAt: AT, updatedAt: AT, ...extra };
}

const FINAL: UpdatePhase[] = ['done', 'cancelled', 'failed_before_stop', 'rolled_back', 'failed_after_migration', 'needs_manual_repair'];

/** phase -> [ok, fail, cancel, crash], with willMigrate true (and as written when committed). */
const TABLE: Record<UpdatePhase, [UpdatePhase, UpdatePhase, UpdatePhase, UpdatePhase]> = {
  requested: ['preparing', 'failed_before_stop', 'cancelled', 'failed_before_stop'],
  preparing: ['waiting_for_work', 'failed_before_stop', 'cancelled', 'failed_before_stop'],
  waiting_for_work: ['stopping', 'failed_before_stop', 'cancelled', 'failed_before_stop'],
  // A cancel the app accepted right as `stopping` was written is still honoured: nothing has stopped yet.
  stopping: ['backing_up', 'failed_before_stop', 'cancelled', 'failed_before_stop'],
  backing_up: ['swapping', 'failed_before_stop', 'backing_up', 'failed_before_stop'],
  swapping: ['installing', 'rolling_back', 'swapping', 'rolling_back'],
  installing: ['starting_new', 'rolling_back', 'installing', 'rolling_back'],
  starting_new: ['committed', 'rolling_back', 'starting_new', 'rolling_back'],
  committed: ['verifying', 'failed_after_migration', 'committed', 'failed_after_migration'],
  verifying: ['done', 'failed_after_migration', 'verifying', 'failed_after_migration'],
  rolling_back: ['rolled_back', 'needs_manual_repair', 'rolling_back', 'rolling_back'],
  done: ['done', 'done', 'done', 'done'],
  cancelled: ['cancelled', 'cancelled', 'cancelled', 'cancelled'],
  failed_before_stop: ['failed_before_stop', 'failed_before_stop', 'failed_before_stop', 'failed_before_stop'],
  rolled_back: ['rolled_back', 'rolled_back', 'rolled_back', 'rolled_back'],
  failed_after_migration: ['failed_after_migration', 'failed_after_migration', 'failed_after_migration', 'failed_after_migration'],
  needs_manual_repair: ['needs_manual_repair', 'needs_manual_repair', 'needs_manual_repair', 'needs_manual_repair'],
};

describe('nextStep', () => {
  test('the table covers every phase, and every phase has a label on the page', () => {
    expect(Object.keys(TABLE).sort()).toEqual([...PHASES].sort());
    for (const phase of PHASES) expect(PHASE_LABELS[phase], phase).toBeTruthy();
  });

  for (const phase of PHASES) {
    test(`${phase}: ok, fail, cancel and crash`, () => {
      const [ok, fail, cancel, crash] = TABLE[phase];
      const willMigrate = phase === 'committed' || phase === 'verifying' ? { willMigrate: true } : {};
      expect(nextStep(record(phase, willMigrate), { type: 'ok', at: LATER }).phase).toBe(ok);
      expect(nextStep(record(phase, willMigrate), { type: 'fail', at: LATER, message: 'x' }).phase).toBe(fail);
      expect(nextStep(record(phase, willMigrate), { type: 'cancel', at: LATER }).phase).toBe(cancel);
      expect(nextStep(record(phase, willMigrate), { type: 'crash', at: LATER }).phase).toBe(crash);
    });
  }

  test('after committed, a failure puts the old version back only when the schema was not upgraded', () => {
    for (const phase of ['committed', 'verifying'] as const) {
      expect(nextStep(record(phase, { willMigrate: false }), { type: 'fail', at: LATER }).phase).toBe('rolling_back');
      expect(nextStep(record(phase, { willMigrate: false }), { type: 'crash', at: LATER }).phase).toBe('rolling_back');
      expect(nextStep(record(phase, { willMigrate: true }), { type: 'fail', at: LATER }).phase).toBe('failed_after_migration');
      // Not known: as if it was upgraded, never a rollback onto a newer schema.
      expect(nextStep(record(phase), { type: 'fail', at: LATER }).phase).toBe('failed_after_migration');
    }
  });

  test('is pure: the state passed in is not changed, and the time is the event\'s', () => {
    const before = record('installing');
    const frozen = JSON.stringify(before);
    const after = nextStep(before, { type: 'fail', at: LATER, message: 'pnpm install failed' });
    expect(JSON.stringify(before)).toBe(frozen);
    expect(after).toMatchObject({ phase: 'rolling_back', updatedAt: LATER, message: 'pnpm install failed' });
    expect(after.finishedAt).toBeUndefined();
  });

  test('a final phase gets finishedAt; why a rollback started stays on rolled_back; the waiting list goes with its step', () => {
    const rolled = nextStep(nextStep(record('installing'), { type: 'fail', at: AT, message: 'why' }), { type: 'ok', at: LATER });
    expect(rolled).toMatchObject({ phase: 'rolled_back', message: 'why', finishedAt: LATER });
    const waiting = nextStep(record('waiting_for_work'), { type: 'note', at: AT, patch: { waitingFor: ['deploying a Service or Job'] }, message: 'waits' });
    expect(waiting).toMatchObject({ phase: 'waiting_for_work', waitingFor: ['deploying a Service or Job'], message: 'waits' });
    const next = nextStep(waiting, { type: 'ok', at: LATER });
    expect(next.phase).toBe('stopping');
    expect(next.waitingFor).toBeUndefined();
    expect(next.message).toBeUndefined();
    for (const phase of FINAL) expect(isFinalPhase(phase)).toBe(true);
  });

  test('crash recovery from each phase lands where the supervisor acts on it', () => {
    const recovered = Object.fromEntries(PHASES.map(phase => [phase, nextStep(record(phase, { willMigrate: false }), { type: 'crash', at: LATER }).phase]));
    expect(recovered).toEqual({
      requested: 'failed_before_stop', preparing: 'failed_before_stop', waiting_for_work: 'failed_before_stop', backing_up: 'failed_before_stop',
      stopping: 'failed_before_stop', swapping: 'rolling_back', installing: 'rolling_back', starting_new: 'rolling_back',
      committed: 'rolling_back', verifying: 'rolling_back', rolling_back: 'rolling_back',
      done: 'done', cancelled: 'cancelled', failed_before_stop: 'failed_before_stop', rolled_back: 'rolled_back',
      failed_after_migration: 'failed_after_migration', needs_manual_repair: 'needs_manual_repair',
    });
  });
});

describe('the state file', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'soldeck-updater-state-')); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test('is written whole and read back; what the pages see leaves the supervisor\'s fields out', () => {
    const full = record('committed', { willMigrate: true, oldHead: 'a'.repeat(40), oldBranch: 'main', commit: 'b'.repeat(40), backupFile: 'backups/x.dump', restoreCommands: ['pg_restore ...'] });
    writeState(dir, full);
    expect(readState(dir)).toEqual(full);
    expect(publicState(full)).toEqual({ id: 'u1', phase: 'committed', from: '0.1.0-alpha.1', to: '0.1.0-alpha.2', startedAt: AT, updatedAt: AT, backupFile: 'backups/x.dump' });
  });

  test('anything that is not a state is no state', () => {
    mkdirSync(updateDir(dir), { recursive: true });
    for (const text of ['', 'not json', '[]', JSON.stringify({ ...record('installing'), phase: 'exploding' }), JSON.stringify({ ...record('done'), startedAt: 'yesterday' })]) {
      writeFileSync(stateFile(dir), text);
      expect(readState(dir)).toBeNull();
    }
    writeFileSync(stateFile(dir), JSON.stringify({ ...record('installing'), repair: 'rm -rf /', willMigrate: 'yes', nothingChanged: 1, settledAt: 5 }));
    expect(readState(dir)).toEqual(record('installing'));
  });

  test('clearing an update\'s files removes the stop requests of processes that ended, and keeps a live one\'s', () => {
    writeJsonAtomic(requestFile(dir), { id: 'u1', version: '0.1.0-alpha.2' });
    writeFileSync(join(updateDir(dir), 'stop-999999999'), '');
    writeFileSync(stopRequestFile(dir, process.pid), '');
    clearRequests(dir);
    expect(existsSync(requestFile(dir))).toBe(false);
    expect(existsSync(join(updateDir(dir), 'stop-999999999'))).toBe(false);
    expect(existsSync(stopRequestFile(dir, process.pid))).toBe(true);
  });

  test('a request is taken once; a cancel counts for its own update only', () => {
    writeJsonAtomic(requestFile(dir), { id: 'u1', version: '0.1.0-alpha.2' });
    expect(readRequest(dir)).toEqual({ id: 'u1', version: '0.1.0-alpha.2' });
    expect(takeRequest(dir)).toEqual({ id: 'u1', version: '0.1.0-alpha.2' });
    expect(takeRequest(dir)).toBeNull();
    writeJsonAtomic(cancelFile(dir), { id: 'u1' });
    expect(cancelRequested(dir, 'u1')).toBe(true);
    expect(cancelRequested(dir, 'u2')).toBe(false);
  });
});

describe('versions in the supervisor', () => {
  test('are ordered as the app orders them', () => {
    const versions = ['0.0.9', '0.1.0-alpha.1', '0.1.0-alpha.2', '0.1.0-alpha.10', '0.1.0-alpha.beta', '0.1.0-beta', '0.1.0-beta.2', '0.1.0-rc.1', '0.1.0', '0.1.1', '1.0.0'];
    for (const a of versions) for (const b of versions) expect(compareVersions(a, b), `${a} ${b}`).toBe(compareReleaseVersions(a, b));
    expect(() => compareVersions('v1.0.0', '1.0.0')).toThrow();
  });

  test('a release\'s Node.js range is read in the forms engines uses, and not guessed otherwise', () => {
    expect(nodeSatisfies('^22.13.0 || ^24.0.0', 'v22.13.0')).toBe(true);
    expect(nodeSatisfies('^22.13.0 || ^24.0.0', 'v22.12.9')).toBe(false);
    expect(nodeSatisfies('^22.13.0 || ^24.0.0', 'v24.1.0')).toBe(true);
    expect(nodeSatisfies('^22.13.0 || ^24.0.0', 'v23.0.0')).toBe(false);
    expect(nodeSatisfies('>=20.0.0', 'v22.1.0')).toBe(true);
    expect(nodeSatisfies('~22.13.0', 'v22.14.0')).toBe(false);
    expect(nodeSatisfies('>=22 <25', 'v22.1.0')).toBeNull();
  });
});
