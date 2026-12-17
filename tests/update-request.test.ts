/**
 * The part of an update that runs in start.ts while the app still runs (scripts/soldeck/update-request.ts), with
 * every outside step replaced: no running work twice, looked at right before anything stops (and waited for again
 * when it appears); a cancel is honoured up to the stop, also one accepted while `stopping` was written; the web
 * app and worker stop first and the backup comes after, always taken; a backup that fails after the stop starts the
 * same version again; a stop signal then ends start.ts.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { ActiveWork } from '../scripts/soldeck/stop-warning';
import type { UpdateStatus } from '../scripts/soldeck/update-check';
import { PREFETCH_MESSAGE, runUpdateRequest, type UpdateBackup, type UpdateRequestContext, type UpdateRequestDeps } from '../scripts/soldeck/update-request';
import { cancelFile, readState, writeJsonAtomic, writeState } from '../scripts/soldeck/updater/state.mjs';
import { restoreAfterMigrationCommands } from '../scripts/soldeck/updater/rollback.mjs';

const AT = '2026-12-17T12:00:00.000Z';
const TO = '0.1.0-alpha.2';
let root: string;
let events: string[];
let sent: Record<string, unknown>[];
let exitCode: number | null;
let interrupted: boolean;

const clear: ActiveWork = { ok: true, labels: [] };
const busy: ActiveWork = { ok: true, labels: ['Applying prod in my-project'] };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'soldeck-update-request-'));
  events = [];
  sent = [];
  exitCode = null;
  interrupted = false;
  writeState(root, { id: 'u1', phase: 'requested', from: '0.1.0-alpha.1', to: TO, startedAt: AT, updatedAt: AT });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const status = {
  enabled: true, current: '0.1.0-alpha.1', channel: 'prerelease', latest: { version: TO }, canUpdate: { ok: true },
} as unknown as UpdateStatus;

function context(options: {
  work?: ActiveWork[]; onWork?: (call: number) => void; backup?: () => Promise<UpdateBackup>; onSend?: (message: Record<string, unknown>) => void;
  env?: Record<string, string>; prefetch?: UpdateRequestDeps['prefetch'];
} = {}): UpdateRequestContext {
  const work = [...(options.work ?? [clear, clear])];
  let calls = 0;
  return {
    rootDir: root, env: options.env ?? {}, port: 3999,
    link: {
      target: null,
      send: async message => { sent.push(message); options.onSend?.(message); },
      commit: async () => true,
      ready: () => undefined,
    },
    isStopping: () => false,
    stopForUpdate: async () => { events.push('stop'); },
    interrupted: () => interrupted,
    exit: code => { exitCode = code; events.push(`exit ${code}`); },
    say: () => undefined,
    deps: {
      recheck: async () => status,
      prepare: async () => ({ version: TO, tagName: `v${TO}`, ref: `refs/soldeck-update/v${TO}`, commit: 'b'.repeat(40), oldHead: 'a'.repeat(40), oldBranch: 'main' }),
      prefetch: options.prefetch ?? (async () => {
        events.push('prefetch');
        return { ok: true };
      }),
      activeWork: async () => {
        calls++;
        options.onWork?.(calls);
        events.push('look');
        return work.shift() ?? clear;
      },
      backup: options.backup ?? (async () => {
        events.push('backup');
        return { backupFile: 'backups/before.dump', restoreCommands: ['pg_restore backups/before.dump'] };
      }),
      keyHash: () => 'hash',
      sleep: async () => undefined,
    },
  };
}

const phases = () => [...readFileSync(join(root, '.local', 'logs', 'update.log'), 'utf8').matchAll(/Update u1: (\w+)/g)].map(match => match[1]);
const request = { id: 'u1', version: TO };

describe('an update request in start.ts', () => {
  test('no work twice, then the web app and worker stop, then the backup, then the handoff and exit code 75', async () => {
    expect(await runUpdateRequest(context(), request)).toBe('backing_up');
    expect(events).toEqual(['prefetch', 'look', 'look', 'stop', 'backup', 'exit 75']);
    expect(phases()).toEqual(['preparing', 'preparing', 'waiting_for_work', 'stopping', 'backing_up', 'backing_up']);
    const handoff = sent.find(message => message.type === 'handoff') as { record: Record<string, unknown> };
    expect(handoff.record).toMatchObject({ phase: 'backing_up', backupFile: 'backups/before.dump', restoreCommands: ['pg_restore backups/before.dump'] });
    expect(readState(root)).toMatchObject({ phase: 'backing_up', backupFile: 'backups/before.dump' });
  });

  test('work that appears at the last look sends it back to waiting; it goes on once there is none twice', async () => {
    expect(await runUpdateRequest(context({ work: [clear, busy, busy, clear, clear] }), request)).toBe('backing_up');
    expect(events).toEqual(['prefetch', 'look', 'look', 'look', 'look', 'look', 'stop', 'backup', 'exit 75']);
  });

  test('a cancel that comes during the last look is honoured: nothing stops', async () => {
    const ctx = context({ onWork: call => { if (call === 2) writeJsonAtomic(cancelFile(root), { id: 'u1' }); } });
    expect(await runUpdateRequest(ctx, request)).toBe('cancelled');
    expect(events).toEqual(['prefetch', 'look', 'look']);
    expect(exitCode).toBeNull();
  });

  test('a cancel accepted while stopping was written is honoured too: nothing stops', async () => {
    const ctx = context({ onSend: message => { if (message.type === 'phase' && message.phase === 'stopping') writeJsonAtomic(cancelFile(root), { id: 'u1' }); } });
    expect(await runUpdateRequest(ctx, request)).toBe('cancelled');
    expect(events).not.toContain('stop');
    expect(readState(root)?.phase).toBe('cancelled');
  });

  test('the backup is taken with automatic backups off as well', async () => {
    expect(await runUpdateRequest(context({ env: { SOLDECK_AUTO_BACKUP: 'off' } }), request)).toBe('backing_up');
    expect(events).toContain('backup');
    const source = readFileSync(join(__dirname, '..', 'scripts', 'soldeck', 'update-request.ts'), 'utf8');
    expect(source).not.toMatch(/autoBackupEnabled/);
  });

  test('a backup that fails after the stop: failed_before_stop with the reason, and the same version starts again', async () => {
    const ctx = context({ backup: async () => { events.push('backup'); throw new Error('the backup of the database failed: disk full'); } });
    expect(await runUpdateRequest(ctx, request)).toBe('failed_before_stop');
    expect(readState(root)).toMatchObject({ phase: 'failed_before_stop', message: expect.stringContaining('disk full') });
    expect(sent.map(message => message.type)).toContain('restart');
    expect(sent.map(message => message.type)).not.toContain('handoff');
    expect(exitCode).toBe(75);
  });

  test('a stop signal while stopping gives the update up and ends start.ts', async () => {
    const ctx = context();
    ctx.stopForUpdate = async () => { events.push('stop'); interrupted = true; };
    expect(await runUpdateRequest(ctx, request)).toBe('failed_before_stop');
    expect(events).toEqual(['prefetch', 'look', 'look', 'stop', 'exit 130']);
    expect(sent.map(message => message.type)).not.toContain('restart');
  });
});

describe('the new version\'s packages, downloaded while the app runs', () => {
  test('after the release is checked, with the release, while the app says so; then the update goes on', async () => {
    let during: ReturnType<typeof readState> = null;
    let given: unknown;
    const ctx = context({
      prefetch: async release => {
        given = release;
        during = readState(root);
        events.push('prefetch');
        return { ok: true, code: 0 };
      },
    });
    expect(await runUpdateRequest(ctx, request)).toBe('backing_up');
    expect(given).toMatchObject({ commit: 'b'.repeat(40), version: TO });
    expect(during).toMatchObject({ phase: 'preparing', message: PREFETCH_MESSAGE });
    expect(PREFETCH_MESSAGE).toMatch(/^Downloading the new version's packages/);
    // The message belongs to that step only.
    expect(readState(root)?.message).toBeUndefined();
    expect(events[0]).toBe('prefetch');
  });

  test('a download that fails, or throws, does not stop the update', async () => {
    expect(await runUpdateRequest(context({ prefetch: async () => ({ ok: false, detail: 'exit code 1' }) }), request)).toBe('backing_up');
    writeState(root, { id: 'u1', phase: 'requested', from: '0.1.0-alpha.1', to: TO, startedAt: AT, updatedAt: AT });
    expect(await runUpdateRequest(context({ prefetch: async () => { throw new Error('no disk space'); } }), request)).toBe('backing_up');
    expect(readFileSync(join(root, '.local', 'logs', 'update.log'), 'utf8')).toContain('not downloaded ahead (no disk space)');
    expect(exitCode).toBe(75);
  });

  test('a cancel while it downloads stops the download, and the update ends cancelled with nothing stopped', async () => {
    let aborted = false;
    const ctx = context({
      prefetch: (_release, _log, signal) => new Promise(done => {
        writeJsonAtomic(cancelFile(root), { id: 'u1' });
        signal.addEventListener('abort', () => {
          aborted = true;
          done({ ok: false, code: null, detail: 'it was stopped' });
        }, { once: true });
      }),
    });
    expect(await runUpdateRequest(ctx, request)).toBe('cancelled');
    expect(aborted).toBe(true);
    expect(events).toEqual([]);
    expect(exitCode).toBeNull();
  });
});

describe('the restore steps after a failure past the schema upgrade', () => {
  const base = { id: 'u1', phase: 'failed_after_migration' as const, from: '0.1.0-alpha.1', to: TO, startedAt: AT, updatedAt: AT, oldHead: 'a'.repeat(40), oldBranch: 'main' };

  test('name the backup the update took', () => {
    expect(restoreAfterMigrationCommands({ ...base, backupFile: 'backups/x.dump', restoreCommands: ['pg_restore backups/x.dump'] }))
      .toEqual([`git checkout --force -B main ${'a'.repeat(40)}`, 'pnpm install --frozen-lockfile', 'pg_restore backups/x.dump', 'pnpm start']);
    expect(restoreAfterMigrationCommands({ ...base, backupFile: 'backups/x.dump' }).join('\n')).toContain('Restore backups/x.dump');
  });

  test('a database with no Soldeck data before the update has nothing to restore', () => {
    expect(restoreAfterMigrationCommands({ ...base, databaseWasEmpty: true })).toEqual(['pnpm start']);
  });
});
