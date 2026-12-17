/**
 * The supervisor (scripts/soldeck/updater/supervisor.mjs) carrying out an update, with a fake start.ts and a fake
 * pnpm (small Node scripts written below) and the git step replaced: success; a failed install, and a new version
 * that ends before `committed`, put the old version back; a failure after `committed` puts it back only when the
 * schema was not upgraded, and otherwise stops with a guided restore; a rollback that fails needs a person. And the
 * same rules when the supervisor starts and finds an update that did not finish. The verify limit belongs to one
 * start and never outlives it; a new version that may be upgrading the database is never stopped for being slow.
 * A refusal before any file changed puts only the build back, and a folder someone else moved is not touched. A
 * second pnpm start leaves an update another one runs alone. Failures that need a person are reminded of at each
 * start until one answers ready.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { ReleaseError } from '../scripts/soldeck/updater/git-release.mjs';
import { noteSupervisor, olderLiveSupervisors, otherLiveSupervisors, processStartTime, supervisorsDir } from '../scripts/soldeck/updater/owner.mjs';
import { installEnv } from '../scripts/soldeck/updater/install.mjs';
import { readState, stateFile, stopRequestFile, writeState, type UpdateRecord } from '../scripts/soldeck/updater/state.mjs';
import { argsWithoutOpen, Supervisor, type SupervisorOptions } from '../scripts/soldeck/updater/supervisor.mjs';

const FAKE_START = `
import { appendFileSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
const control = JSON.parse(readFileSync('.fake/start.json', 'utf8'));
const target = process.env.SOLDECK_UPDATE_TARGET;
appendFileSync('.fake/runs.log', JSON.stringify({ target: target ?? null, args: process.argv.slice(2), updater: process.env.SOLDECK_UPDATER ?? null }) + '\\n');
const runs = readFileSync('.fake/runs.log', 'utf8').trim().split('\\n').length;
if (!target) {
  if (runs === 1 && control.restart) {
    const record = JSON.parse(readFileSync('.fake/stopping.json', 'utf8'));
    setTimeout(() => {
      writeFileSync('.local/update/state.json', JSON.stringify({ ...record, phase: 'failed_before_stop', message: 'Soldeck could not prepare the update: the backup of the database failed: disk full', finishedAt: record.updatedAt }));
      process.send({ type: 'restart' }, () => process.exit(75));
    }, control.restartAfterMs ?? 0);
  } else if (control.readyOnPlainStart) {
    process.send({ type: 'ready', version: 'plain' }, () => process.exit(0));
  } else if (runs === 1 && control.handoff) {
    writeFileSync('.local/update/state.json', readFileSync('.fake/stopping.json'));
    const record = JSON.parse(readFileSync('.fake/stopping.json', 'utf8'));
    process.send({ type: 'handoff', record, port: control.port, keyHash: control.keyHash, status: { enabled: true, current: record.from, channel: 'prerelease' } },
      () => process.exit(75));
  } else {
    process.exit(0);
  }
} else if (control.newStart === 'exit-before-commit') {
  process.exit(1);
} else if (control.newStart === 'not-started') {
  // committed was sent, but no port-free came in time: nothing started.
  // exitAfterMs: it exits later, so the supervisor's port-free reaches it alive (else it is written as it exits).
  process.send({ type: 'committed', willMigrate: control.willMigrate });
  process.send({ type: 'not-started' }, () => setTimeout(() => process.exit(1), control.exitAfterMs ?? 0));
} else {
  // Ends by itself after lifeMs (writing .fake/lived), unless it is stopped first.
  const live = () => setTimeout(() => { writeFileSync('.fake/lived', '1'); process.exit(0); }, control.lifeMs);
  process.on('message', message => {
    if (message.type !== 'port-free') return;
    writeFileSync('.fake/port-free', '1');
    if (control.newStart === 'ok') process.send({ type: 'ready', version: control.readyVersion ?? target }, () => control.lifeMs ? live() : process.exit(0));
    else if (control.newStart === 'exit-after-commit') process.exit(1);
    else if (control.lifeMs) live();
  });
  process.send({ type: 'committed', willMigrate: control.willMigrate });
  setInterval(() => undefined, 1000);
}
`;

const FAKE_PNPM = `
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { get } from 'node:http';
const args = process.argv.slice(2);
const offline = args.includes('--offline');
const control = JSON.parse(readFileSync('.fake/pnpm.json', 'utf8'));
appendFileSync('.fake/pnpm-calls.log', args.join(' ') + '\\n');
const end = () => process.exit(offline ? (control.failOffline ? 1 : 0) : (control.failInstall ? 1 : 0));
if (!offline && control.probe) {
  get({ host: '127.0.0.1', port: control.port, path: '/api/update/status', headers: { cookie: 'soldeck_access=' + control.key } }, response => {
    let body = '';
    response.on('data', chunk => { body += chunk; });
    response.on('end', () => { writeFileSync('.fake/status-during-install.json', body); end(); });
  }).on('error', error => { writeFileSync('.fake/status-during-install.json', String(error)); end(); });
} else {
  end();
}
`;

const HTML = '<!doctype html><html><head><style>body{}</style></head><body><script>void 0</script></body></html>';
const KEY = 'k'.repeat(43);
const AT = '2026-12-17T12:00:00.000Z';

let root: string;
let port: number;
let calls: { apply: unknown[]; restore: unknown[] };
let output: string[];

async function freePort(): Promise<number> {
  return new Promise(resolve => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port: chosen } = server.address() as { port: number };
      server.close(() => resolve(chosen));
    });
  });
}

/** The state start.ts hands over in: the web app and worker stopped, the database backed up. */
const stopping: UpdateRecord & { restoreCommands: string[] } = {
  id: 'u1', phase: 'backing_up', from: '0.1.0-alpha.1', to: '0.1.0-alpha.2', startedAt: AT, updatedAt: AT,
  oldHead: 'a'.repeat(40), oldBranch: 'main', commit: 'b'.repeat(40), backupFile: 'backups/before.dump', restoreCommands: ['pg_restore backups/before.dump'],
};

function control(start: Record<string, unknown>, pnpm: Record<string, unknown> = {}) {
  writeFileSync(join(root, '.fake', 'start.json'), JSON.stringify({ handoff: true, port, keyHash: createHash('sha256').update(KEY).digest('hex'), ...start }));
  writeFileSync(join(root, '.fake', 'pnpm.json'), JSON.stringify({ port, key: KEY, ...pnpm }));
}

let head: string;

function supervisor(extra: Partial<SupervisorOptions> = {}, deps: SupervisorOptions['deps'] = {}): Supervisor {
  return new Supervisor({
    rootDir: root, args: ['--open', '--port', String(port)], env: { ...process.env, SOLDECK_UPDATE_TARGET: 'stray' }, html: HTML,
    startCommand: args => ({ command: process.execPath, args: [join(root, '.fake', 'start.mjs'), ...args] }),
    pnpm: { command: process.execPath, args: [join(root, '.fake', 'pnpm.mjs')] },
    out: { log: line => output.push(line), error: line => output.push(line) },
    waitAfterFailure: false,
    deps: {
      waitUntilFolderFree: async () => [],
      applyRelease: async input => { calls.apply.push(input); head = input.commit; },
      restoreCheckout: async input => { calls.restore.push(input); head = input.oldHead; },
      readHead: async () => head,
      processStartTime: () => 'test',
      ...deps,
    },
    ...extra,
  });
}

const runs = () => readFileSync(join(root, '.fake', 'runs.log'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as { target: string | null; args: string[]; updater: string | null });
const pnpmCalls = () => (existsSync(join(root, '.fake', 'pnpm-calls.log')) ? readFileSync(join(root, '.fake', 'pnpm-calls.log'), 'utf8').trim().split('\n') : []);
const phasesLogged = () => [...readFileSync(join(root, '.local', 'logs', 'update.log'), 'utf8').matchAll(/Update u1: (\w+)/g)].map(match => match[1]);
const build = () => join(root, 'apps', 'web', '.next', 'BUILD_ID');

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'soldeck-updater-flow-'));
  port = await freePort();
  calls = { apply: [], restore: [] };
  output = [];
  head = stopping.oldHead!;
  mkdirSync(join(root, '.fake'));
  mkdirSync(join(root, '.local', 'update'), { recursive: true });
  mkdirSync(join(root, 'apps', 'web', '.next'), { recursive: true });
  writeFileSync(build(), 'old build');
  writeFileSync(join(root, '.fake', 'start.mjs'), FAKE_START);
  writeFileSync(join(root, '.fake', 'pnpm.mjs'), FAKE_PNPM);
  writeFileSync(join(root, '.fake', 'stopping.json'), JSON.stringify(stopping));
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('an update handed over by start.ts', { timeout: 60_000 }, () => {
  test('success: files swapped, dependencies installed, the new version started and ready', async () => {
    control({ newStart: 'ok', willMigrate: true }, { probe: true });
    const result = await supervisor().run();
    expect(result.code).toBe(0);
    expect(readState(root)).toMatchObject({ phase: 'done', willMigrate: true, finishedAt: expect.any(String), message: 'Soldeck updated from 0.1.0-alpha.1 to 0.1.0-alpha.2.' });
    expect(phasesLogged()).toEqual(['swapping', 'installing', 'starting_new', 'committed', 'verifying', 'done']);
    expect(calls.apply).toEqual([expect.objectContaining({ commit: stopping.commit, oldHead: stopping.oldHead, oldBranch: 'main' })]);
    expect(pnpmCalls()).toEqual(['install --frozen-lockfile --config.confirm-modules-purge=false']);
    // The old start, then the new one: told the version it must be, under the supervisor, without opening a browser again.
    expect(runs()).toEqual([
      { target: null, args: ['--open', '--port', String(port)], updater: '1' },
      { target: '0.1.0-alpha.2', args: ['--port', String(port), '--no-open'], updater: '1' },
    ]);
    // While installing, the progress page answered on the app's port with the state.
    const during = JSON.parse(readFileSync(join(root, '.fake', 'status-during-install.json'), 'utf8')) as { state: { phase: string }; canUpdate: { ok: boolean } };
    expect(during.state.phase).toBe('installing');
    expect(during.canUpdate.ok).toBe(false);
    // The old build moved aside is forgotten once the new version runs.
    expect(existsSync(build())).toBe(false);
    expect(existsSync(join(root, '.local', 'update', 'previous-next'))).toBe(false);
  });

  test('a failed install puts the old version back (offline install, old build) and starts it', async () => {
    control({ newStart: 'ok' }, { failInstall: true });
    const result = await supervisor().run();
    expect(result.code).toBe(0);
    expect(readState(root)).toMatchObject({ phase: 'rolled_back', message: expect.stringContaining('Installing the new version') });
    expect(phasesLogged()).toEqual(['swapping', 'installing', 'rolling_back', 'rolled_back']);
    expect(calls.restore).toEqual([expect.objectContaining({ oldHead: stopping.oldHead, oldBranch: 'main' })]);
    expect(pnpmCalls()).toEqual([
      'install --frozen-lockfile --config.confirm-modules-purge=false', 'install --frozen-lockfile --offline --config.confirm-modules-purge=false',
    ]);
    expect(readFileSync(build(), 'utf8')).toBe('old build');
    expect(runs().map(run => run.target)).toEqual([null, null]);
  });

  test('a new version that ends before committed is rolled back', async () => {
    control({ newStart: 'exit-before-commit' });
    expect((await supervisor().run()).code).toBe(0);
    expect(readState(root)).toMatchObject({ phase: 'rolled_back', message: expect.stringContaining('stopped while starting') });
    expect(phasesLogged()).toEqual(['swapping', 'installing', 'starting_new', 'rolling_back', 'rolled_back']);
    expect(runs().map(run => run.target)).toEqual([null, '0.1.0-alpha.2', null]);
  });

  test('a failure after committed without a schema upgrade is rolled back', async () => {
    control({ newStart: 'exit-after-commit', willMigrate: false });
    expect((await supervisor().run()).code).toBe(0);
    expect(readState(root)).toMatchObject({ phase: 'rolled_back', willMigrate: false });
    expect(phasesLogged()).toEqual(['swapping', 'installing', 'starting_new', 'committed', 'verifying', 'rolling_back', 'rolled_back']);
    expect(calls.restore).toHaveLength(1);
  });

  test('a failure after committed with a schema upgrade stops with the backup and the restore commands, and is not rolled back', async () => {
    control({ newStart: 'exit-after-commit', willMigrate: true });
    expect((await supervisor().run()).code).toBe(1);
    const state = readState(root)!;
    expect(state).toMatchObject({ phase: 'failed_after_migration', backupFile: 'backups/before.dump' });
    expect(state.repair).toEqual([`git checkout --force -B main ${stopping.oldHead}`, 'pnpm install --frozen-lockfile', 'pg_restore backups/before.dump', 'pnpm start']);
    expect(calls.restore).toEqual([]);
    expect(runs().map(run => run.target)).toEqual([null, '0.1.0-alpha.2']);
    expect(output.join('\n')).toContain('pg_restore backups/before.dump');
  });

  test('a new version that is not the one asked for is not accepted', async () => {
    control({ newStart: 'ok', willMigrate: false, readyVersion: '0.1.0-alpha.9' });
    expect((await supervisor().run()).code).toBe(0);
    expect(readState(root)).toMatchObject({ phase: 'rolled_back', message: expect.stringContaining('0.1.0-alpha.9') });
  });

  test('a new version that is not ready in time is stopped and rolled back', async () => {
    control({ newStart: 'never-ready', willMigrate: false });
    expect((await supervisor({ verifyLimitMs: 1_500 }).run()).code).toBe(0);
    expect(readState(root)).toMatchObject({ phase: 'rolled_back', message: expect.stringContaining('did not become ready') });
  });

  test('a rollback that fails too needs a person: the exact commands, nothing started', async () => {
    control({ newStart: 'ok' }, { failInstall: true, failOffline: true });
    expect((await supervisor().run()).code).toBe(1);
    const state = readState(root)!;
    expect(state).toMatchObject({ phase: 'needs_manual_repair', message: expect.stringContaining('Putting the previous version back failed too') });
    expect(state.repair).toEqual([`git checkout --force -B main ${stopping.oldHead}`, 'pnpm install --frozen-lockfile', 'pnpm start']);
    expect(runs().map(run => run.target)).toEqual([null]);
  });

  test('a start without an update just ends with its exit code', async () => {
    control({ handoff: false });
    expect((await supervisor().run()).code).toBe(0);
    expect(existsSync(stateFile(root))).toBe(false);
  });
});

describe('an update that did not finish, found when the supervisor starts', { timeout: 60_000 }, () => {
  const found = (phase: UpdateRecord['phase'], extra: Partial<UpdateRecord> = {}) => {
    writeFileSync(stateFile(root), JSON.stringify({ ...stopping, phase, ...extra }));
    control({ handoff: false });
  };

  test('before the app stopped: nothing changed, it says so, and starts', async () => {
    for (const phase of ['requested', 'preparing', 'waiting_for_work', 'backing_up', 'stopping'] as const) {
      found(phase);
      expect((await supervisor().run()).code).toBe(0);
      expect(readState(root)).toMatchObject({ phase: 'failed_before_stop', message: expect.stringContaining('Nothing was changed') });
    }
    expect(calls.restore).toEqual([]);
  });

  test('while the files changed, or after committed without a schema upgrade: rolled back first, then started', async () => {
    for (const [phase, extra] of [['swapping', {}], ['installing', {}], ['starting_new', {}], ['committed', { willMigrate: false }], ['verifying', { willMigrate: false }], ['rolling_back', {}]] as const) {
      found(phase, extra);
      expect((await supervisor().run()).code).toBe(0);
      expect(readState(root)?.phase).toBe('rolled_back');
    }
    expect(calls.restore).toHaveLength(6);
    expect(runs().every(run => run.target === null)).toBe(true);
  });

  test('after committed with a schema upgrade: the guided restore, and nothing starts', async () => {
    found('verifying', { willMigrate: true });
    expect((await supervisor().run()).code).toBe(1);
    expect(readState(root)).toMatchObject({ phase: 'failed_after_migration', repair: expect.arrayContaining(['pg_restore backups/before.dump']) });
    expect(existsSync(join(root, '.fake', 'runs.log'))).toBe(false);
    expect(output.join('\n')).toContain('To try Soldeck 0.1.0-alpha.2 again instead, run pnpm start.');
  });

  test('a finished update is left as it is', async () => {
    found('done', { finishedAt: AT });
    expect((await supervisor().run()).code).toBe(0);
    expect(readState(root)?.phase).toBe('done');
  });
});

describe('timers and messages that belong to one start', { timeout: 60_000 }, () => {
  test('a new version that answers ready and runs on past the verify limit is left running: the limit died with ready', async () => {
    control({ newStart: 'ok', willMigrate: true, lifeMs: 2_500 });
    const result = await supervisor({ verifyLimitMs: 400 }).run();
    // It ended by itself (exit code 0, after writing .fake/lived), not stopped by the supervisor.
    expect(result.code).toBe(0);
    expect(existsSync(join(root, '.fake', 'lived'))).toBe(true);
    expect(readState(root)).toMatchObject({ phase: 'done' });
    expect(output.join('\n')).not.toMatch(/did not become ready|not answered ready/);
  });

  test('a new version that may be upgrading the database is not stopped at the verify limit: told, and waited for', async () => {
    control({ newStart: 'never-ready', willMigrate: true, lifeMs: 2_500 });
    const result = await supervisor({ verifyLimitMs: 400 }).run();
    expect(existsSync(join(root, '.fake', 'lived'))).toBe(true);
    expect(output.join('\n')).toContain('It may still be upgrading the database, so it is left running');
    // It ended without ready: after committed with an upgrade, the guided restore, never a rollback.
    expect(result.code).toBe(1);
    expect(readState(root)).toMatchObject({ phase: 'failed_after_migration' });
    expect(calls.restore).toEqual([]);
  });

  /**
   * A supervisor whose child reports an IPC error (EPIPE: an answer written to a start.ts that is exiting) right
   * before it handles the message `type`, as happens when start.ts sends its last message and exits at once.
   */
  function withPipeError(sup: Supervisor, type: string): Supervisor {
    const target = sup as unknown as { onMessage(entry: { process: NodeJS.EventEmitter }, message: { type?: string }): Promise<void> };
    const original = target.onMessage.bind(sup);
    target.onMessage = (entry, message) => {
      if (message?.type === type) entry.process.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
      return original(entry, message);
    };
    return sup;
  }

  for (const [ordering, exitAfterMs] of [['exits at once after its last message', 0], ['is still running when port-free reaches it', 400]] as const) {
    test(`a new version that started nothing (no port-free in time) is rolled back, even after committed: it ${ordering}`, async () => {
      control({ newStart: 'not-started', willMigrate: true, exitAfterMs });
      expect((await supervisor().run()).code).toBe(0);
      expect(readState(root)).toMatchObject({ phase: 'rolled_back', willMigrate: false });
      expect(calls.restore).toHaveLength(1);
    });
  }

  test('an IPC error from a start.ts that is exiting never ends the run before its last message (not-started)', async () => {
    control({ newStart: 'not-started', willMigrate: true });
    expect((await withPipeError(supervisor(), 'committed').run()).code).toBe(0);
    expect(readState(root)).toMatchObject({ phase: 'rolled_back', willMigrate: false });
    expect(output.join('\n')).not.toContain('could not be started');
  });

  test('the same for handoff, restart and ready: each still counts', async () => {
    control({ newStart: 'ok', willMigrate: true });
    expect((await withPipeError(supervisor(), 'handoff').run()).code).toBe(0);
    expect(readState(root)?.phase).toBe('done');
    rmSync(join(root, '.fake', 'runs.log'), { force: true });
    writeFileSync(join(root, '.local', 'update', 'state.json'), '{}');
    control({ newStart: 'ok', willMigrate: true });
    expect((await withPipeError(supervisor(), 'ready').run()).code).toBe(0);
    expect(readState(root)?.phase).toBe('done');
    rmSync(join(root, '.fake', 'runs.log'), { force: true });
    control({ restart: true });
    expect((await withPipeError(supervisor(), 'restart').run()).code).toBe(0);
    expect(runs().map(run => run.target)).toEqual([null, null]);
  });

  test('a start.ts that cannot be started at all still ends the run with code 1', async () => {
    control({ handoff: false });
    const result = await supervisor({ startCommand: () => ({ command: join(root, 'no-such-program'), args: [] }) }).run();
    expect(result.code).toBe(1);
    expect(output.join('\n')).toContain('Soldeck could not be started');
  });

  test('start.ts asks for a restart when the update failed after the app stopped: the same version starts again', async () => {
    control({ restart: true });
    expect((await supervisor().run()).code).toBe(0);
    expect(runs().map(run => run.target)).toEqual([null, null]);
    expect(readState(root)).toMatchObject({ phase: 'failed_before_stop', message: expect.stringContaining('backup of the database failed') });
    expect(output.join('\n')).toContain('The update did not start: Soldeck could not prepare the update: the backup of the database failed');
    expect(calls.apply).toEqual([]);
    // The browser tab is still open on Soldeck: the start again opens none.
    expect(runs()[1]!.args).toEqual(['--port', String(port), '--no-open']);
  });

  test('a stop signal while start.ts ran ends pnpm start instead of a restart', async () => {
    control({ restart: true, restartAfterMs: 1_500 });
    const sup = supervisor();
    const running = sup.run();
    await new Promise(resolve => setTimeout(resolve, 700));
    sup.onSignal('SIGINT', false);
    expect((await running).code).toBe(130);
    expect(runs()).toHaveLength(1);
    expect(output.join('\n')).toContain('Stopped, as asked.');
  });
});

describe('rollback only from where the update left the folder', { timeout: 60_000 }, () => {
  test('a refusal before any file changed (a changed file) puts only the build back: no git, no install', async () => {
    control({ newStart: 'ok' });
    const result = await supervisor({}, {
      applyRelease: async () => { throw new ReleaseError('dirty', 'Files of Soldeck in this folder were changed while the update ran (README.md).'); },
    }).run();
    expect(result.code).toBe(0);
    expect(readState(root)).toMatchObject({ phase: 'rolled_back', nothingChanged: true, message: expect.stringContaining('README.md') });
    expect(calls.restore).toEqual([]);
    expect(pnpmCalls()).toEqual([]);
    expect(readFileSync(build(), 'utf8')).toBe('old build');
    expect(runs().map(run => run.target)).toEqual([null, null]);
  });

  test('a folder moved to another commit during the update is not touched: a person decides', async () => {
    control({ newStart: 'ok' }, { failInstall: true });
    const result = await supervisor({}, {
      applyRelease: async input => { calls.apply.push(input); head = 'c'.repeat(40); },
    }).run();
    expect(result.code).toBe(1);
    const state = readState(root)!;
    expect(state).toMatchObject({ phase: 'needs_manual_repair', message: expect.stringContaining('neither the commit it was on before the update') });
    expect(state.repair?.[0]).toBe('git status');
    expect(calls.restore).toEqual([]);
    expect(output.join('\n')).toContain('this folder was moved to another commit');
  });

  test('the same at start-up, for an update found in swapping or rolling_back', async () => {
    for (const phase of ['swapping', 'rolling_back'] as const) {
      writeFileSync(stateFile(root), JSON.stringify({ ...stopping, phase }));
      control({ handoff: false });
      head = 'c'.repeat(40);
      expect((await supervisor().run()).code).toBe(1);
      expect(readState(root)?.phase).toBe('needs_manual_repair');
    }
    expect(calls.restore).toEqual([]);
  });
});

let other: ChildProcess | undefined;
afterEach(() => { other?.kill(); other = undefined; });

describe('another pnpm start of this folder', { timeout: 60_000 }, () => {

  test('while it runs an update, a second start changes nothing and says so', async () => {
    other = spawn(process.execPath, ['-e', 'setInterval(() => undefined, 1000)'], { stdio: 'ignore' });
    const pid = other.pid!;
    mkdirSync(supervisorsDir(root), { recursive: true });
    writeFileSync(join(supervisorsDir(root), `${pid}.json`), JSON.stringify({ pid, startedAt: processStartTime(pid) }));
    const running = { ...stopping, phase: 'installing' as const };
    writeState(root, running);
    control({ handoff: false });
    // The real start time of the other process: the note is that process's.
    const result = await supervisor({}, { processStartTime: undefined }).run();
    expect(result.code).toBe(1);
    expect(output.join('\n')).toContain('An update is running in another terminal');
    // The way out, when that note is wrong.
    expect(output.join('\n')).toContain(`If no other pnpm start of this folder is running, delete ${join(supervisorsDir(root), `${pid}.json`)}`);
    // This start's own note is gone again.
    expect(existsSync(join(supervisorsDir(root), `${process.pid}.json`))).toBe(false);
    expect(readState(root)).toEqual(running);
    expect(existsSync(join(root, '.fake', 'runs.log'))).toBe(false);
    expect(calls.restore).toEqual([]);
    expect(existsSync(join(supervisorsDir(root), `${pid}.json`))).toBe(true);
  });

  test('a note of a process that ended, or of a reused process id, does not count: the update is settled', async () => {
    other = spawn(process.execPath, ['-e', 'setInterval(() => undefined, 1000)'], { stdio: 'ignore' });
    mkdirSync(supervisorsDir(root), { recursive: true });
    // A live process id noted with another start time: the id was reused.
    writeFileSync(join(supervisorsDir(root), `${other.pid}.json`), JSON.stringify({ pid: other.pid, startedAt: 'long ago' }));
    writeFileSync(join(supervisorsDir(root), '999999.json'), JSON.stringify({ pid: 999999, startedAt: 'x' }));
    writeState(root, { ...stopping, phase: 'installing' });
    control({ handoff: false });
    const result = await supervisor({}, {
      processStartTime: pid => (pid === other!.pid ? 'now' : 'test'),
      processAlive: pid => pid === other!.pid || pid === process.pid,
    }).run();
    expect(result.code).toBe(0);
    expect(readState(root)?.phase).toBe('rolled_back');
    expect(existsSync(join(supervisorsDir(root), `${other.pid}.json`))).toBe(false);
    expect(existsSync(join(supervisorsDir(root), '999999.json'))).toBe(false);
    // Its own note is gone once it ended.
    expect(existsSync(join(supervisorsDir(root), `${process.pid}.json`))).toBe(false);
  });
});

describe('which notes of other starts count', () => {
  const note = (pid: number, fields: Record<string, unknown>) => {
    mkdirSync(supervisorsDir(root), { recursive: true });
    writeFileSync(join(supervisorsDir(root), `${pid}.json`), JSON.stringify({ pid, ...fields }));
  };
  const boot = () => 1_000_000;

  test('a running process whose start time this user cannot read (a service) does not count', () => {
    note(4242, { startedAt: '638700000000000000', bootAt: boot(), notedAt: 1 });
    expect(otherLiveSupervisors(root, { alive: () => true, startTime: () => 'unreadable', boot })).toEqual([]);
    expect(existsSync(join(supervisorsDir(root), '4242.json'))).toBe(false);
  });

  test.runIf(process.platform === 'win32')('Windows: a running process reads as its start time or unreadable; one that does not run, as unknown', () => {
    // The System process (id 4) runs on every Windows. A normal user cannot see its start time (`unreadable`); an
    // administrator, as on CI runners, can. Either way the lookup answers, so it is never counted as unknown.
    expect(processStartTime(4)).toMatch(/^(unreadable|\d+)$/);
    expect(processStartTime(process.pid)).toMatch(/^\d+$/);
    expect(processStartTime(2_000_000_000)).toBeNull();
  });

  test('a note from before the computer last started is dead, whatever runs with that id now', () => {
    note(4243, { startedAt: 'same', bootAt: boot() - 3_600, notedAt: 1 });
    note(4244, { startedAt: 'same', bootAt: boot() - 3, notedAt: 1 });
    expect(otherLiveSupervisors(root, { alive: () => true, startTime: () => 'same', boot })).toEqual([{ pid: 4244, notedAt: 1 }]);
    expect(existsSync(join(supervisorsDir(root), '4243.json'))).toBe(false);
  });

  test('of two starts at once, the one with the older note goes on, the other stays out', () => {
    const deps = { alive: () => true, startTime: () => 'same', boot };
    const first = noteSupervisor(root, { pid: 5001, startTime: () => 'same', boot, now: 100 });
    const second = noteSupervisor(root, { pid: 5002, startTime: () => 'same', boot, now: 200 });
    expect(olderLiveSupervisors(root, first.note, deps)).toEqual([]);
    expect(olderLiveSupervisors(root, second.note, deps)).toEqual([{ pid: 5001, notedAt: 100 }]);
    // The same moment: the lower process id.
    const third = noteSupervisor(root, { pid: 5000, startTime: () => 'same', boot, now: 200 });
    expect(olderLiveSupervisors(root, third.note, deps).map(other => other.pid)).toEqual([5001]);
    expect(olderLiveSupervisors(root, second.note, deps).map(other => other.pid).sort()).toEqual([5000, 5001]);
  });

  test('a supervisor whose note is the older one settles the update; a newer start beside it does not stop it', async () => {
    other = spawn(process.execPath, ['-e', 'setInterval(() => undefined, 1000)'], { stdio: 'ignore' });
    note(other.pid!, { startedAt: 'test', bootAt: boot(), notedAt: Date.now() + 60_000 });
    writeState(root, { ...stopping, phase: 'installing' });
    control({ handoff: false });
    expect((await supervisor({}, { bootTime: boot }).run()).code).toBe(0);
    expect(readState(root)?.phase).toBe('rolled_back');
  });
});

describe('a failure that needs a person is reminded of at each start', { timeout: 60_000 }, () => {
  const repair = ['git checkout --force -B main ' + 'a'.repeat(40), 'pnpm install --frozen-lockfile', 'pnpm start'];

  test('needs_manual_repair and failed_after_migration print their steps, start, and stop reminding once a start is ready', async () => {
    for (const phase of ['needs_manual_repair', 'failed_after_migration'] as const) {
      writeState(root, { ...stopping, phase, repair, message: 'it broke', finishedAt: AT });
      control({ handoff: false });
      output = [];
      expect((await supervisor().run()).code).toBe(0);
      expect(output.join('\n')).toContain(repair[0]);
      expect(output.join('\n')).toContain('it broke');
      // That start was not ready: reminded again.
      output = [];
      control({ handoff: false, readyOnPlainStart: true });
      expect((await supervisor().run()).code).toBe(0);
      expect(output.join('\n')).toContain(repair[0]);
      expect(readState(root)).toMatchObject({ phase, settledAt: expect.any(String) });
      // Ready once: no more reminders.
      output = [];
      expect((await supervisor().run()).code).toBe(0);
      expect(output.join('\n')).not.toContain(repair[0]);
    }
  });
});

test('start.ts does not start the new version when the supervisor does not answer committed', () => {
  const source = readFileSync(join(__dirname, '..', 'scripts', 'soldeck', 'start.ts'), 'utf8').replace(/\r\n/g, '\n');
  const gate = source.indexOf('if (!await launcher.commit(willMigrate)) {');
  expect(gate).toBeGreaterThan(0);
  expect(source.slice(gate, gate + 600)).toMatch(/type: 'not-started'[\s\S]*process\.exit\(1\);/);
  expect(gate).toBeLessThan(source.indexOf('startCommands(rootDir, port)'));
  expect(source).not.toContain('starting anyway');
});

test('the new version is started without opening the browser again', () => {
  expect(argsWithoutOpen(['--open', '--port', '3001'])).toEqual(['--port', '3001', '--no-open']);
  expect(argsWithoutOpen(['--no-open'])).toEqual(['--no-open']);
});

describe('stopping the children for an update on Windows, and the install', () => {
  test('the parent guard runs the SIGINT handlers once start.ts writes its stop request', async () => {
    const repo = join(__dirname, '..');
    const file = stopRequestFile(repo, process.pid);
    const guard = pathToFileURL(join(repo, 'scripts', 'soldeck', 'parent-guard.mjs')).href;
    const child = spawn(process.execPath, ['--import', guard, '-e', "process.on('SIGINT', () => { process.stdout.write('graceful'); process.exit(0); }); setInterval(() => undefined, 1000);"], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    child.stdout!.on('data', chunk => { out += chunk; });
    try {
      await new Promise(resolve => setTimeout(resolve, 1_500));
      expect(out).toBe('');
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, '');
      const code = await new Promise(resolve => child.on('exit', resolve));
      expect(code).toBe(0);
      expect(out).toBe('graceful');
    } finally {
      child.kill();
      rmSync(file, { force: true });
    }
  }, 30_000);

  test('pnpm install runs without NODE_ENV=production, which would leave out tsx', () => {
    expect(installEnv({ NODE_ENV: 'production', npm_config_production: 'true', PATH: 'x' })).toEqual({ PATH: 'x' });
    expect(installEnv({ NODE_ENV: 'development' })).toEqual({ NODE_ENV: 'development' });
  });
});
