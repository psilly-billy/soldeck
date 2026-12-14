// Backups of a database whose container another Soldeck folder started (docs/multiple-installs.md): a second
// folder (a "stable copy") that uses the first folder's PostgreSQL container. Its own Compose project has no
// container, and the computer has no pg_dump. The backup goes through that container with `docker exec`, but only
// when it is the single running PostgreSQL container that publishes exactly the URL's port on this computer's
// address AND its server has the same identity (system identifier and start time) as the one DATABASE_URL reaches.
//
// The fake `docker inspect` answers are modelled on what `docker inspect <id>` prints for the container
// `docker compose up` creates from this repository's docker-compose.yml (Docker Engine 27): `Id` (64 hex),
// `Name` with a leading slash, `State.Running`, `Config.Image` as written in the Compose file (tag and digest),
// the Compose labels, and `NetworkSettings.Ports` keyed `5432/tcp` with `HostIp`/`HostPort` strings.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import {
  chooseBackupRoute, databaseTarget, dumpCommand, isPostgresImage, parseServerIdentity, publishingContainerFrom, restoreInstructions, sameServer,
  SERVER_IDENTITY_SQL, type ComposeContainerState, type PublishingContainerState, type ServerIdentityAnswer, type SharedContainerCheck,
} from '../scripts/soldeck/backup-commands';
import { findPublishingContainer, readServerIdentityInContainer, readServerIdentityInOwnContainer, type CommandResult } from '../scripts/soldeck/local-tools';
import {
  BackupFailed, backupBeforeMigration, migrationBackupLines, planBackup, writeBackup, type BackupDeps,
} from '../scripts/soldeck/backup-run';
import { readBackupStatus, readLastAttempt } from '../scripts/soldeck/backup-files';
import { backupCheckResult, backupRouteResult } from '../scripts/soldeck/checks';
import { dailyBackupTick } from '../apps/worker/src/automatic-backups';
import { DATABASE_SCHEMA_VERSION } from '../packages/db/src/schema-version';
import { fakeWindows, PRIVATE } from './fake-icacls';

const PASSWORD = 'not-a-real-password-7f3a';
const ENV = { DATABASE_URL: `postgres://soldeck:${PASSWORD}@127.0.0.1:5439/soldeck_stable`, SOLDECK_DB_PORT: '5439' };
const OTHER_FOLDER = '/home/someone/soldeck';
const ID = 'a'.repeat(64);

/** One container as `docker inspect` describes it. */
function inspected(overrides: { id?: string; name?: string; image?: string; running?: boolean; ports?: Record<string, { HostIp: string; HostPort: string }[] | null>; labels?: Record<string, string> } = {}) {
  return {
    Id: overrides.id ?? ID,
    Name: `/${overrides.name ?? 'soldeck-postgres-1'}`,
    State: { Status: overrides.running === false ? 'exited' : 'running', Running: overrides.running ?? true },
    Config: {
      Image: overrides.image ?? 'postgres:16.16@sha256:ce81150802644ddfac1db4da9e63be6f2a3818aa6ee98a7a28838aeea65dc37a',
      Labels: overrides.labels ?? {
        'com.docker.compose.project': 'soldeck',
        'com.docker.compose.project.working_dir': OTHER_FOLDER,
        'com.docker.compose.service': 'postgres',
      },
    },
    NetworkSettings: { Ports: overrides.ports ?? { '5432/tcp': [{ HostIp: '127.0.0.1', HostPort: '5439' }] } },
  };
}

const target = databaseTarget(ENV.DATABASE_URL);

// What SERVER_IDENTITY_SQL returns on the bundled database (postgres:16): `system_identifier` and the start time in UTC.
const SERVER = '7712113840087531558 2026-12-14T08:10:26.072328';
const OTHER_SERVER = '7398001122334455667 2026-12-01T09:00:00.000001';

describe('which container serves the address', () => {
  test('the one running PostgreSQL container that publishes exactly the port on this computer', () => {
    const found = publishingContainerFrom([inspected()], target);
    expect(found).toEqual({
      state: 'found',
      container: { id: ID, name: 'soldeck-postgres-1', image: expect.stringMatching(/^postgres:16/), folder: OTHER_FOLDER, service: 'postgres' },
    });
    // Published on every address also serves 127.0.0.1.
    expect(publishingContainerFrom([inspected({ ports: { '5432/tcp': [{ HostIp: '0.0.0.0', HostPort: '5439' }] } })], target).state).toBe('found');
  });

  test('a port that only looks alike never counts', () => {
    // Another host port, another network address, a UDP port, a container port of that number, a stopped container.
    for (const container of [
      inspected({ ports: { '5432/tcp': [{ HostIp: '127.0.0.1', HostPort: '5440' }] } }),
      inspected({ ports: { '5432/tcp': [{ HostIp: '192.168.1.20', HostPort: '5439' }] } }),
      inspected({ ports: { '5432/udp': [{ HostIp: '127.0.0.1', HostPort: '5439' }] } }),
      inspected({ ports: { '5439/tcp': null } }),
      inspected({ running: false }),
    ]) {
      expect(publishingContainerFrom([container], target)).toEqual({ state: 'none' });
    }
  });

  test('only the official PostgreSQL image', () => {
    expect(isPostgresImage('postgres:16.16@sha256:abc')).toBe(true);
    expect(isPostgresImage('docker.io/library/postgres:16-alpine')).toBe(true);
    expect(isPostgresImage('postgres')).toBe(true);
    expect(isPostgresImage('someone/postgres:16')).toBe(false);
    expect(isPostgresImage('postgresql-proxy:1')).toBe(false);
    expect(isPostgresImage('nginx:latest')).toBe(false);
  });

  test('Docker is asked with docker ps --filter publish and docker inspect, nothing else', async () => {
    const calls: string[][] = [];
    const answers: CommandResult[] = [
      { ok: true, stdout: ID, stderr: '', timedOut: false },
      { ok: true, stdout: JSON.stringify([inspected()]), stderr: '', timedOut: false },
    ];
    const run = async (_file: string, args: string[]) => { calls.push(args); return answers.shift()!; };
    expect((await findPublishingContainer('docker', target, run)).state).toBe('found');
    expect(calls).toEqual([['ps', '-q', '--no-trunc', '--filter', 'publish=5439'], ['inspect', ID]]);
    // Nothing listed: no inspect.
    const none = async (_file: string, args: string[]) => { calls.push(args); return { ok: true, stdout: '', stderr: '', timedOut: false }; };
    calls.length = 0;
    expect(await findPublishingContainer('docker', target, none)).toEqual({ state: 'none' });
    expect(calls).toHaveLength(1);
    // Docker not answering is said as such.
    const down = async () => ({ ok: false, stdout: '', stderr: 'error during connect: the Docker engine is not running\nmore', timedOut: false });
    expect(await findPublishingContainer('docker', target, down)).toEqual({ state: 'docker_unavailable', reason: 'error during connect: the Docker engine is not running' });
  });
});

describe('the route', () => {
  const notRunning: ComposeContainerState = { state: 'not_running' };
  const lookedUp = publishingContainerFrom([inspected()], target) as Extract<PublishingContainerState, { state: 'found' }>;
  // Found by its port and shown to run the server DATABASE_URL reaches: the only state that is used.
  const found: SharedContainerCheck = { state: 'proven', container: lookedUp.container };
  const unproven: SharedContainerCheck = { state: 'unproven', container: lookedUp.container, reason: 'it runs a different PostgreSQL server from the one DATABASE_URL reaches' };

  test("this checkout's own running container is still used first, unchanged", () => {
    expect(chooseBackupRoute({ composeDb: true, target, container: { state: 'running', host: '127.0.0.1', port: 5439 }, pgDumpFound: false, shared: found }))
      .toEqual({ kind: 'container' });
  });

  test('own container not running, another PostgreSQL container publishes the port: through that container', () => {
    expect(chooseBackupRoute({ composeDb: true, target, container: notRunning, pgDumpFound: false, shared: found }))
      .toEqual({ kind: 'shared', container: lookedUp.container });
    // Once proven, preferred over a pg_dump on this computer: both reach the same server, and the container's
    // pg_dump is always the server's own version.
    expect(chooseBackupRoute({ composeDb: true, target, container: notRunning, pgDumpFound: true, shared: found }).kind).toBe('shared');
  });

  test('a container found by its port but not shown to be the same server is never used', () => {
    // With pg_dump on this computer: that pg_dump, which connects through DATABASE_URL itself, and the reason.
    const host = chooseBackupRoute({ composeDb: true, target, container: notRunning, pgDumpFound: true, shared: unproven });
    expect(host.kind).toBe('host');
    expect(host.kind === 'host' && host.why).toBe("this checkout's database container is not running, and the PostgreSQL container soldeck-postgres-1 publishes "
      + '127.0.0.1:5439, but it could not be shown to be the database server Soldeck connects to (it runs a different PostgreSQL server from the one '
      + 'DATABASE_URL reaches). Backing it up with the pg_dump on this computer, which connects to 127.0.0.1:5439 itself.');
    // Without: refused, and the first fix is the one that needs no check.
    const refused = chooseBackupRoute({ composeDb: true, target, container: notRunning, pgDumpFound: false, shared: unproven });
    expect(refused.kind).toBe('refuse');
    if (refused.kind !== 'refuse') return;
    expect(refused.message).toContain('could not be shown to be the database server Soldeck connects to');
    expect(refused.fix[0]).toMatch(/^Install the PostgreSQL client tools .*pg_dump on this computer connects through DATABASE_URL, so it needs no such check$/);
    expect(refused.fix.join('\n')).toContain('docker context ls');
    // Your own PostgreSQL without pg_dump: the same.
    const own = databaseTarget(`postgres://app:${PASSWORD}@127.0.0.1:5433/app`);
    expect(chooseBackupRoute({ composeDb: false, target: own, container: null, pgDumpFound: false, shared: unproven }).kind).toBe('refuse');
  });

  test('two containers publish the port: refused, saying which and what to do', () => {
    const several = publishingContainerFrom([
      inspected(),
      inspected({ id: 'b'.repeat(64), name: 'other-db-1', ports: { '5432/tcp': [{ HostIp: '0.0.0.0', HostPort: '5439' }] } }),
    ], target);
    expect(several).toEqual({ state: 'several', names: ['soldeck-postgres-1', 'other-db-1'] });
    const route = chooseBackupRoute({ composeDb: true, target, container: notRunning, pgDumpFound: false, shared: several as SharedContainerCheck });
    expect(route.kind).toBe('refuse');
    if (route.kind !== 'refuse') return;
    expect(route.message).toContain('2 running containers publish 127.0.0.1:5439 (soldeck-postgres-1, other-db-1), so it is not known which one holds the database');
    expect(route.fix[0]).toMatch(/^Stop the containers that should not publish 127\.0\.0\.1:5439/);
    expect(route.message).not.toContain(PASSWORD);
  });

  test('a container that is not PostgreSQL: refused, naming it and its image', () => {
    const other = publishingContainerFrom([inspected({ name: 'web-1', image: 'nginx:1.27' })], target);
    expect(other).toEqual({ state: 'not_postgres', name: 'web-1', image: 'nginx:1.27' });
    const route = chooseBackupRoute({ composeDb: true, target, container: notRunning, pgDumpFound: false, shared: other as SharedContainerCheck });
    expect(route.kind === 'refuse' && route.message).toContain('the container that publishes 127.0.0.1:5439 (web-1) runs nginx:1.27, which is not the official PostgreSQL image');
    expect(route.kind === 'refuse' && route.fix[1]).toContain('docker stop web-1');
  });

  test('a PostgreSQL image with extensions: the first fix is pg_dump on this computer, not stopping the database', () => {
    const pgvector = publishingContainerFrom([inspected({ name: 'db-1', image: 'pgvector/pgvector:pg16' })], target);
    for (const composeDb of [true, false]) {
      const route = chooseBackupRoute({ composeDb, target, container: composeDb ? notRunning : null, pgDumpFound: false, shared: pgvector as SharedContainerCheck });
      expect(route.kind).toBe('refuse');
      if (route.kind !== 'refuse') return;
      expect(route.fix[0]).toMatch(/^If db-1 holds Soldeck's database \(a PostgreSQL image with extensions, for example\): install the PostgreSQL client tools/);
      expect(route.fix[1]).toMatch(/^If db-1 is not a database and should not use port 5439: stop it/);
      // Said once, not again at the end.
      expect(route.fix.filter(step => step.includes('install the PostgreSQL client tools') || step.includes('Install the PostgreSQL client tools'))).toHaveLength(1);
    }
  });

  test('nothing serves the address: the refusal says what to do for each case', () => {
    const route = chooseBackupRoute({ composeDb: true, target, container: notRunning, pgDumpFound: false, shared: { state: 'none' } });
    expect(route.kind).toBe('refuse');
    if (route.kind !== 'refuse') return;
    expect(route.message).toBe("Soldeck's database is 127.0.0.1:5439/soldeck_stable, but this checkout's database container is not running, and no other running "
      + 'container publishes 127.0.0.1:5439. Soldeck will not guess which database that is, and pg_dump was not found on this computer.');
    expect(route.fix.join('\n')).toMatch(/this checkout's database: start Docker and the container \(pnpm setup:local\)/);
    expect(route.fix.join('\n')).toMatch(/another Soldeck folder's database container serves it: start Docker, then run pnpm setup:local in that folder/);
    expect(route.fix.join('\n')).toMatch(/installed on this computer: install the PostgreSQL client tools/);
  });

  test('your own PostgreSQL on this computer without pg_dump: a PostgreSQL container that serves it is used', () => {
    const own = databaseTarget(`postgres://app:${PASSWORD}@127.0.0.1:5433/app`);
    const looked = publishingContainerFrom([inspected({ name: 'pg', labels: {}, ports: { '5432/tcp': [{ HostIp: '127.0.0.1', HostPort: '5433' }] } })], own);
    const shared: SharedContainerCheck = { state: 'proven', container: (looked as Extract<PublishingContainerState, { state: 'found' }>).container };
    expect(chooseBackupRoute({ composeDb: false, target: own, container: null, pgDumpFound: false, shared }).kind).toBe('shared');
    // With pg_dump on this computer, as before.
    expect(chooseBackupRoute({ composeDb: false, target: own, container: null, pgDumpFound: true, shared }).kind).toBe('host');
  });
});

describe('the same server: identity read through DATABASE_URL and inside the container', () => {
  test('equal identities only; anything unread is not proof', () => {
    expect(sameServer({ ok: true, identity: SERVER }, { ok: true, identity: SERVER })).toEqual({ same: true });
    expect(sameServer({ ok: true, identity: SERVER }, { ok: true, identity: OTHER_SERVER }))
      .toEqual({ same: false, reason: 'it runs a different PostgreSQL server from the one DATABASE_URL reaches' });
    // The same data folder copied into a second server: same system identifier, another start time.
    expect(sameServer({ ok: true, identity: SERVER }, { ok: true, identity: SERVER.replace('.072328', '.072329') }).same).toBe(false);
    expect(sameServer({ ok: false, reason: 'connection refused' }, { ok: true, identity: SERVER }))
      .toEqual({ same: false, reason: 'the server could not be identified through DATABASE_URL: connection refused' });
    expect(sameServer({ ok: true, identity: SERVER }, { ok: false, reason: 'database "soldeck_stable" does not exist' }))
      .toEqual({ same: false, reason: 'the server could not be identified inside the container: database "soldeck_stable" does not exist' });
    expect(parseServerIdentity(`${SERVER}\n`)).toBe(SERVER);
    expect(parseServerIdentity('')).toBeNull();
    expect(parseServerIdentity('psql: error')).toBeNull();
  });

  test('inside the container: psql connected to the URL\'s database and user, the password only in the environment', async () => {
    const calls: { args: string[]; env: Record<string, string> }[] = [];
    const run = async (_file: string, args: string[], env: Record<string, string>): Promise<CommandResult> => {
      calls.push({ args, env });
      return { ok: true, stdout: `${SERVER}\n`, stderr: '', timedOut: false };
    };
    expect(await readServerIdentityInContainer('docker', ID, target, run)).toEqual({ ok: true, identity: SERVER });
    expect(calls[0]!.args).toEqual(['exec', '-e', 'PGPASSWORD', ID, 'psql', '--no-psqlrc', '--no-password', '--tuples-only', '--no-align',
      '--set', 'ON_ERROR_STOP=1', '--username', 'soldeck', '--dbname', 'soldeck_stable', '--command', SERVER_IDENTITY_SQL]);
    expect(calls[0]!.args.join(' ')).not.toContain(PASSWORD);
    expect(calls[0]!.env).toEqual({ PGPASSWORD: PASSWORD });
    // A database that is not there, an error that would print the password, a name psql would read as a connection string.
    const missing = async (): Promise<CommandResult> => ({ ok: false, stdout: '', stderr: `psql: error: FATAL:  database "soldeck_stable" does not exist ${PASSWORD}`, timedOut: false });
    const answer = await readServerIdentityInContainer('docker', ID, target, missing);
    expect(answer).toEqual({ ok: false, reason: 'psql: error: FATAL:  database "soldeck_stable" does not exist ***' });
    expect(await readServerIdentityInContainer('docker', ID, { ...target, database: 'host=elsewhere' }, run)).toMatchObject({ ok: false });
    expect(calls).toHaveLength(1);
  });
});

describe('the dump through the shared container', () => {
  test('docker exec into exactly the container that was checked; the password only in the environment', () => {
    const command = dumpCommand({ composeDb: false, rootDir: '/x', target, file: 'ignored', execContainer: ID });
    expect(command).toEqual({
      program: 'docker',
      args: ['exec', '-e', 'PGPASSWORD', ID, 'pg_dump', '--format=custom', '--no-owner', '--lock-wait-timeout=60s', '--username', 'soldeck', '--dbname', 'soldeck_stable'],
      env: { PGPASSWORD: PASSWORD },
      stdoutToFile: true,
    });
    expect(command.args.join(' ')).not.toContain(PASSWORD);
    // No password: no environment variable either.
    const noPassword = dumpCommand({ composeDb: false, rootDir: '/x', target: databaseTarget('postgres://soldeck@127.0.0.1:5439/s'), file: 'x', execContainer: ID });
    expect(noPassword.args.slice(0, 2)).toEqual(['exec', ID]);
    expect(noPassword.env).toEqual({});
  });

  test('restore steps use docker exec and docker cp with the container name', () => {
    const posix = restoreInstructions({ composeDb: false, target, file: 'backups/x.dump', shell: 'posix', container: 'soldeck-postgres-1' });
    expect(posix).toEqual([
      'docker exec soldeck-postgres-1 dropdb --username soldeck --force --if-exists soldeck_stable',
      'docker exec soldeck-postgres-1 createdb --username soldeck soldeck_stable',
      'docker exec -i soldeck-postgres-1 pg_restore --username soldeck --dbname soldeck_stable --no-owner --single-transaction < backups/x.dump',
    ]);
    const ps = restoreInstructions({ composeDb: false, target, file: 'backups/x.dump', shell: 'powershell', container: 'soldeck-postgres-1' });
    expect(ps[0]).toBe('docker cp backups/x.dump soldeck-postgres-1:/tmp/restore.dump');
    expect(ps.at(-1)).toBe('docker exec soldeck-postgres-1 pg_restore --username soldeck --dbname soldeck_stable --no-owner --single-transaction /tmp/restore.dump');
    expect([...posix, ...ps].join('\n')).not.toContain(PASSWORD);
  });
});

describe('every entry point takes the shared route', () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'soldeck-shared-container-')); });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  /** This folder has no running container and no pg_dump; another folder's container publishes 127.0.0.1:5439. */
  function deps(dumps: { program: string; args: string[]; env: Record<string, string> }[], containers: unknown[] = [inspected()],
    identities: { viaUrl: ServerIdentityAnswer; inContainer: ServerIdentityAnswer } = { viaUrl: { ok: true, identity: SERVER }, inContainer: { ok: true, identity: SERVER } },
    pgDump = false): BackupDeps {
    return {
      findExecutable: name => (name === 'docker' ? '/fake/docker' : name === 'pg_dump' && pgDump ? '/fake/pg_dump' : null),
      composeContainerState: async () => ({ state: 'not_running' }),
      findPublishingContainer: async (_docker, t) => publishingContainerFrom(containers, t),
      serverIdentity: { viaUrl: async () => identities.viaUrl, inContainer: async () => identities.inContainer },
      runDump: async (program, dump, out) => {
        dumps.push({ program, args: dump.args, env: dump.env });
        writeFileSync(out, 'PGDMP fake custom-format dump');
        return '';
      },
      privacy: fakeWindows({ acl: PRIVATE }).commands,
    };
  }

  test('pnpm backup (planBackup and writeBackup)', async () => {
    const dumps: Parameters<typeof deps>[0] = [];
    const plan = await planBackup(root, ENV, deps(dumps));
    expect(plan.route).toMatchObject({ kind: 'shared', container: { id: ID, folder: OTHER_FOLDER } });
    expect(plan.program).toBe('/fake/docker');
    const written = await writeBackup({ rootDir: root, env: ENV, naming: { kind: 'manual' }, deps: deps(dumps), plan });
    expect(readFileSync(written.file, 'utf8')).toContain('PGDMP');
    expect(dumps[0]!.args.slice(0, 4)).toEqual(['exec', '-e', 'PGPASSWORD', ID]);
  });

  test('the backup before a schema upgrade (pnpm start, the web app and the worker): taken, said and recorded', async () => {
    const dumps: Parameters<typeof deps>[0] = [];
    const outcome = await backupBeforeMigration({
      rootDir: root, env: ENV, deps: deps(dumps), readSchema: async () => ({ state: 'version', version: DATABASE_SCHEMA_VERSION - 1, installId: null }),
    });
    expect(outcome.outcome).toBe('taken');
    if (outcome.outcome !== 'taken') return;
    expect(migrationBackupLines(outcome, root)[0]).toContain(`through the database container started by another Soldeck folder (${OTHER_FOLDER}, container soldeck-postgres-1)`);
    expect(readLastAttempt(join(root, 'backups'), 'soldeck_stable')).toMatchObject({ ok: true, via: expect.stringContaining('another Soldeck folder') });
  });

  test("the worker's daily backup, and what pnpm doctor and the Status page say about it", async () => {
    const dumps: Parameters<typeof deps>[0] = [];
    const logs: string[] = [];
    const dir = join(root, 'backups');
    const result = await dailyBackupTick({
      rootDir: root, env: ENV, dir, database: 'soldeck_stable', now: () => new Date(2026, 11, 14, 3, 0, 0), deps: deps(dumps),
      readInstallId: async () => null, log: line => logs.push(line), failures: { failed: () => undefined, succeeded: () => undefined },
    });
    expect(result).toBe('taken');
    expect(logs[0]).toContain('through the database container started by another Soldeck folder');
    const report = readBackupStatus({ rootDir: root, env: ENV, now: new Date(2026, 11, 14, 4, 0, 0) });
    expect(report.status).toBe('ok');
    expect(report.notes).toContain(`The last automatic backup was taken through the database container started by another Soldeck folder (${OTHER_FOLDER}, `
      + 'container soldeck-postgres-1). It works only while that container runs.');
    expect(backupCheckResult(report).detail).toContain('started by another Soldeck folder');
  });

  test('refusals reach every entry point with their reason, and nothing is written', async () => {
    const two = [inspected(), inspected({ id: 'b'.repeat(64), name: 'other-db-1' })];
    await expect(planBackup(root, ENV, deps([], two))).rejects.toThrow(BackupFailed);
    await expect(planBackup(root, ENV, deps([], two))).rejects.toThrow(/2 running containers publish 127\.0\.0\.1:5439/);
    await expect(planBackup(root, ENV, deps([], [inspected({ image: 'nginx:1.27' })]))).rejects.toThrow(/not the official PostgreSQL image/);
    await expect(planBackup(root, ENV, deps([], []))).rejects.toThrow(/no other running container publishes 127\.0\.0\.1:5439/);
  });

  test('a container that runs another server, or whose server cannot be read, is not used: pg_dump on this computer, or a refusal', async () => {
    const other = { viaUrl: { ok: true, identity: SERVER } as const, inContainer: { ok: true, identity: OTHER_SERVER } as const };
    await expect(planBackup(root, ENV, deps([], [inspected()], other))).rejects.toThrow(/could not be shown to be the database server Soldeck connects to \(it runs a different PostgreSQL server/);
    const viaHost = await planBackup(root, ENV, deps([], [inspected()], other, true));
    expect(viaHost.route.kind).toBe('host');
    expect(viaHost.program).toBe('/fake/pg_dump');
    const unread = { viaUrl: { ok: true, identity: SERVER } as const, inContainer: { ok: false, reason: 'database "soldeck_stable" does not exist' } as const };
    await expect(planBackup(root, ENV, deps([], [inspected()], unread))).rejects.toThrow(/could not be identified inside the container: database "soldeck_stable" does not exist/);
    const noUrl = { viaUrl: { ok: false, reason: 'connect ECONNREFUSED 127.0.0.1:5439' } as const, inContainer: { ok: true, identity: SERVER } as const };
    await expect(planBackup(root, ENV, deps([], [inspected()], noUrl))).rejects.toThrow(/could not be identified through DATABASE_URL/);
    // A check that throws counts as not proven, and no check at all is not proof either.
    const throwing: BackupDeps = { ...deps([]), serverIdentity: { viaUrl: async () => { throw new Error('boom'); }, inContainer: async () => ({ ok: true, identity: SERVER }) } };
    await expect(planBackup(root, ENV, throwing)).rejects.toThrow(/could not be identified through DATABASE_URL: boom/);
    const unchecked: BackupDeps = { ...deps([]) };
    delete unchecked.serverIdentity;
    await expect(planBackup(root, ENV, unchecked)).rejects.toThrow(/its server identity was not checked/);
  });

  test('the server check reads the URL with the connection string Soldeck uses and the container by its checked id', async () => {
    const seen: { url?: string; id?: string; database?: string } = {};
    const d: BackupDeps = {
      ...deps([]),
      serverIdentity: {
        viaUrl: async url => { seen.url = url; return { ok: true, identity: SERVER }; },
        inContainer: async (_docker, container, t) => { seen.id = container.id; seen.database = t.database; return { ok: true, identity: SERVER }; },
      },
    };
    expect((await planBackup(root, ENV, d)).route.kind).toBe('shared');
    expect(seen).toEqual({ url: ENV.DATABASE_URL, id: ID, database: 'soldeck_stable' });
  });

  test('pnpm doctor shows the route a backup would take now, before any automatic backup was recorded', async () => {
    // Nothing in backups/ yet: the recorded-attempt note cannot say it, the live line does.
    expect(readBackupStatus({ rootDir: root, env: ENV, now: new Date() }).notes ?? []).toEqual([]);
    const shared = backupRouteResult(await planBackup(root, ENV, deps([])));
    expect(shared).toEqual({
      title: 'Backup route', status: 'pass',
      detail: `through the database container started by another Soldeck folder (${OTHER_FOLDER}, container soldeck-postgres-1), checked to be the server `
        + 'DATABASE_URL reaches. It works only while that container runs',
    });
    const other = { viaUrl: { ok: true, identity: SERVER } as const, inContainer: { ok: true, identity: OTHER_SERVER } as const };
    const host = backupRouteResult(await planBackup(root, ENV, deps([], [inspected()], other, true)));
    expect(host.status).toBe('pass');
    expect(host.detail).toMatch(/^the pg_dump on this computer \(\/fake\/pg_dump\), connecting to DATABASE_URL, because this checkout's database container is not running, and the PostgreSQL container soldeck-postgres-1 publishes 127\.0\.0\.1:5439, but it could not be shown/);
    expect(host.detail).not.toContain('Backing it up');
    const refused = await planBackup(root, ENV, deps([], [inspected()], other)).catch((error: BackupFailed) => error);
    expect(refused).toBeInstanceOf(BackupFailed);
    const line = backupRouteResult({ refused: (refused as BackupFailed).message, fix: (refused as BackupFailed).fix });
    expect(line.status).toBe('warn');
    expect(line.detail).toMatch(/^no backup can be taken now: Soldeck's database is 127\.0\.0\.1:5439\/soldeck_stable, but .* a start that upgrades the schema stops before it changes anything$/);
    expect(line.fix?.[0]).toMatch(/^Install the PostgreSQL client tools/);
    expect(JSON.stringify([shared, host, line])).not.toContain(PASSWORD);
  });

  describe("this checkout's own container: the same server check, but only an actual mismatch stops it", () => {
    /** This folder's own container runs on 127.0.0.1:5439; the two identity reads answer as given. */
    function own(viaUrl: ServerIdentityAnswer | Error, inOwn: ServerIdentityAnswer | Error, pgDump = false, seen: string[][] = []): BackupDeps {
      const answer = async (value: ServerIdentityAnswer | Error) => { if (value instanceof Error) throw value; return value; };
      return {
        ...deps([], [], undefined, pgDump),
        composeContainerState: async () => ({ state: 'running', host: '127.0.0.1', port: 5439 }),
        findPublishingContainer: async () => { seen.push(['looked elsewhere']); return { state: 'none' }; },
        serverIdentity: {
          viaUrl: async url => { seen.push(['url', url]); return answer(viaUrl); },
          inContainer: async () => { throw new Error('not used for the own container'); },
          inOwnContainer: async (_docker, dir, t) => { seen.push(['own', dir, t.database]); return answer(inOwn); },
        },
      };
    }
    const same: ServerIdentityAnswer = { ok: true, identity: SERVER };

    test('same server: the own container, checked with the connection string Soldeck uses and this folder\'s Compose project', async () => {
      const seen: string[][] = [];
      expect((await planBackup(root, ENV, own(same, same, false, seen))).route).toEqual({ kind: 'container' });
      expect(seen).toEqual(expect.arrayContaining([['url', ENV.DATABASE_URL], ['own', root, 'soldeck_stable']]));
      expect(seen).not.toContainEqual(['looked elsewhere']);
    });

    test('a different server behind the own container: pg_dump on this computer, or a refusal that says so', async () => {
      const other: ServerIdentityAnswer = { ok: true, identity: OTHER_SERVER };
      const viaHost = await planBackup(root, ENV, own(same, other, true));
      expect(viaHost.route.kind).toBe('host');
      expect(viaHost.program).toBe('/fake/pg_dump');
      expect(viaHost.route.kind === 'host' && viaHost.route.why).toContain(
        "this checkout's database container publishes 127.0.0.1:5439, but it runs a different PostgreSQL server from the one DATABASE_URL reaches");
      const refused = await planBackup(root, ENV, own(same, other)).catch((error: BackupFailed) => error);
      expect(refused).toBeInstanceOf(BackupFailed);
      expect((refused as BackupFailed).message).toContain('runs a different PostgreSQL server from the one DATABASE_URL reaches');
      expect((refused as BackupFailed).fix[0]).toMatch(/^Install the PostgreSQL client tools/);
      expect((refused as BackupFailed).fix[1]).toContain('docker context ls');
    });

    test('anything unread keeps the own container, as before: a database that is down never blocks a start here', async () => {
      const down: ServerIdentityAnswer = { ok: false, reason: 'connect ECONNREFUSED 127.0.0.1:5439' };
      for (const [viaUrl, inOwn] of [
        [down, same], [same, { ok: false, reason: 'no answer within 90 seconds' }], [new Error('boom'), same], [same, new Error('boom')], [down, down],
      ] as const) {
        expect((await planBackup(root, ENV, own(viaUrl, inOwn))).route).toEqual({ kind: 'container' });
      }
      // No check available at all (an older caller's deps): the own container, as before.
      const unchecked: BackupDeps = { ...own(same, same), serverIdentity: { viaUrl: async () => same, inContainer: async () => same } };
      expect((await planBackup(root, ENV, unchecked)).route).toEqual({ kind: 'container' });
    });

    test('the read in the own container runs psql through docker compose exec, like the dump, with no password', async () => {
      const calls: { args: string[]; env: Record<string, string> }[] = [];
      const run = async (_file: string, args: string[], env: Record<string, string>): Promise<CommandResult> => {
        calls.push({ args, env });
        return { ok: true, stdout: SERVER, stderr: '', timedOut: false };
      };
      expect(await readServerIdentityInOwnContainer('docker', '/repo', target, run)).toEqual({ ok: true, identity: SERVER });
      expect(calls[0]).toEqual({
        args: ['compose', '--project-directory', '/repo', 'exec', '-T', 'postgres', 'psql', '--no-psqlrc', '--no-password', '--tuples-only', '--no-align',
          '--set', 'ON_ERROR_STOP=1', '--username', 'soldeck', '--dbname', 'soldeck_stable', '--command', SERVER_IDENTITY_SQL],
        env: {},
      });
    });
  });

  test("another folder's container is not looked for while this checkout's own container runs, even on another port", async () => {
    let asked = 0;
    const d: BackupDeps = {
      ...deps([]),
      composeContainerState: async () => ({ state: 'running', host: '127.0.0.1', port: 5440 }),
      findPublishingContainer: async () => { asked += 1; return { state: 'none' }; },
    };
    await expect(planBackup(root, ENV, d)).rejects.toThrow(/publishes 127\.0\.0\.1:5440, not 127\.0\.0\.1:5439/);
    expect(asked).toBe(0);
  });
});
