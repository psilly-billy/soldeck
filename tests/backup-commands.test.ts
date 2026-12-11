import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import {
  backupFileName, backupPath, chooseBackupRoute, databaseTarget, displayPath, dumpCommand, formatSize, parsePublishedPort, restoreInstructions,
} from '../scripts/soldeck/backup-commands';
import { composeContainerState, type CommandResult } from '../scripts/soldeck/checks';

const rootDir = join(__dirname, '..');

describe('pnpm backup file names', () => {
  test('timestamped in local time, sortable, nothing that needs quoting', () => {
    expect(backupFileName('soldeck', new Date(2026, 11, 5, 9, 4, 7))).toBe('soldeck-soldeck-20261205-090407.dump');
    expect(backupFileName('my db/üx', new Date(2026, 0, 2, 23, 59, 59))).toBe('soldeck-my_db_x-20260102-235959.dump');
  });

  test('backups go to backups/ in the repo root, which git ignores', () => {
    expect(backupPath(rootDir, 'soldeck', new Date(2026, 11, 5, 9, 4, 7)))
      .toBe(join(rootDir, 'backups', 'soldeck-soldeck-20261205-090407.dump'));
    const ignored = readFileSync(join(rootDir, '.gitignore'), 'utf8').split(/\r?\n/);
    // Anchored to the root, so a source folder named `backups` elsewhere is never ignored.
    expect(ignored).toContain('/backups/');
  });

  test('the path is shown relative to the repo root with forward slashes', () => {
    expect(displayPath(rootDir, join(rootDir, 'backups', 'x.dump'))).toBe('backups/x.dump');
  });

  test('sizes are readable', () => {
    expect(formatSize(512)).toBe('512 bytes');
    expect(formatSize(2048)).toBe('2.0 KB');
    expect(formatSize(2_253_272)).toBe('2.1 MB');
  });
});

describe('databaseTarget', () => {
  test('reads the parts of DATABASE_URL', () => {
    expect(databaseTarget('postgres://soldeck:s%40cret@127.0.0.1:5439/soldeck')).toEqual({
      host: '127.0.0.1', port: 5439, user: 'soldeck', password: 's@cret', database: 'soldeck',
    });
    expect(databaseTarget('postgresql://u@db.internal/app')).toMatchObject({ host: 'db.internal', port: 5432, password: '' });
  });

  test('refuses what is not a PostgreSQL URL with a plain message', () => {
    expect(() => databaseTarget('not a url')).toThrow(/not a valid connection string/);
    expect(() => databaseTarget('mysql://u:p@h/db')).toThrow(/must start with postgres:\/\//);
    expect(() => databaseTarget('postgres://u:p@h:5432/')).toThrow(/does not name a database/);
  });
});

describe('dumpCommand', () => {
  const target = databaseTarget('postgres://soldeck:secret@127.0.0.1:5439/soldeck');

  test('bundled database: pg_dump runs inside this checkout\'s Compose container, dump on stdout', () => {
    const command = dumpCommand({ composeDb: true, rootDir, target, file: 'ignored' });
    expect(command.program).toBe('docker');
    expect(command.stdoutToFile).toBe(true);
    expect(command.args).toEqual(['compose', '--project-directory', rootDir, 'exec', '-T', 'postgres',
      'pg_dump', '--format=custom', '--no-owner', '--lock-wait-timeout=60s', '--username', 'soldeck', '--dbname', 'soldeck']);
  });

  test('own database: local pg_dump writes the file; the password goes in PGPASSWORD, never in the arguments', () => {
    const command = dumpCommand({ composeDb: false, rootDir, target, file: '/tmp/b.dump.partial' });
    expect(command.program).toBe('pg_dump');
    expect(command.stdoutToFile).toBe(false);
    expect(command.args).toEqual(['--format=custom', '--no-owner', '--lock-wait-timeout=60s', '--host', '127.0.0.1', '--port', '5439',
      '--username', 'soldeck', '--dbname', 'soldeck', '--file', '/tmp/b.dump.partial']);
    expect(command.env).toEqual({ PGPASSWORD: 'secret' });
    expect(command.args.join(' ')).not.toContain('secret');
  });

  test('only reads: no command that writes to the database', () => {
    for (const composeDb of [true, false]) {
      const args = dumpCommand({ composeDb, rootDir, target, file: 'f' }).args.join(' ');
      expect(args).not.toMatch(/pg_restore|dropdb|createdb|psql|--clean/);
    }
  });
});

describe('restoreInstructions (printed, never run)', () => {
  const target = databaseTarget('postgres://soldeck:secret@127.0.0.1:5439/soldeck');

  test('bundled database, PowerShell (no `<`): copy into the container, recreate the database, restore in one transaction', () => {
    expect(restoreInstructions({ composeDb: true, target, file: 'backups/b.dump', shell: 'powershell' })).toEqual([
      'docker compose cp backups/b.dump postgres:/tmp/restore.dump',
      'docker compose exec -T postgres dropdb --username soldeck --force --if-exists soldeck',
      'docker compose exec -T postgres createdb --username soldeck soldeck',
      'docker compose exec -T postgres pg_restore --username soldeck --dbname soldeck --no-owner --single-transaction /tmp/restore.dump',
    ]);
  });

  test('bundled database, bash: the dump goes in on stdin (Git Bash would rewrite a /tmp/... argument)', () => {
    const lines = restoreInstructions({ composeDb: true, target, file: 'backups/b.dump', shell: 'posix' });
    expect(lines).toEqual([
      'docker compose exec -T postgres dropdb --username soldeck --force --if-exists soldeck',
      'docker compose exec -T postgres createdb --username soldeck soldeck',
      'docker compose exec -T postgres pg_restore --username soldeck --dbname soldeck --no-owner --single-transaction < backups/b.dump',
    ]);
    expect(lines.join(' ')).not.toContain('/tmp/');
  });

  test('own database: the same steps with the local client tools, without the password', () => {
    const lines = restoreInstructions({ composeDb: false, target, file: 'backups/b.dump', shell: 'posix' });
    expect(lines).toEqual([
      'dropdb --host 127.0.0.1 --port 5439 --username soldeck --force --if-exists soldeck',
      'createdb --host 127.0.0.1 --port 5439 --username soldeck soldeck',
      'pg_restore --host 127.0.0.1 --port 5439 --username soldeck --dbname soldeck --no-owner --single-transaction backups/b.dump',
    ]);
    expect(lines.join('\n')).not.toContain('secret');
  });
});

test('pnpm backup is wired in package.json', () => {
  const pkg = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
  expect(pkg.scripts.backup).toBe('node --import tsx scripts/soldeck/backup.ts');
});

describe('pnpm backup: which pg_dump', () => {
  const bundled = databaseTarget('postgres://soldeck:secret@127.0.0.1:5439/soldeck');
  const route = (container: Parameters<typeof chooseBackupRoute>[0]['container'], pgDumpFound: boolean, target = bundled) =>
    chooseBackupRoute({ composeDb: true, target, container, pgDumpFound });

  test("the container's pg_dump only when DATABASE_URL leads to this checkout's running container", () => {
    expect(route({ state: 'running', host: '127.0.0.1', port: 5439 }, false)).toEqual({ kind: 'container' });
    expect(route({ state: 'running', host: '0.0.0.0', port: 5439 }, false)).toEqual({ kind: 'container' });
    expect(route({ state: 'running', host: '127.0.0.1', port: 5439 }, true, databaseTarget('postgres://u:p@localhost:5439/soldeck'))).toEqual({ kind: 'container' });
  });

  test("a database on the bundled port that is not this checkout's container is never dumped from the container", () => {
    // This checkout's container still publishes the old port; DATABASE_URL names another server.
    const moved = databaseTarget('postgres://soldeck:secret@127.0.0.1:55439/other');
    const stale = route({ state: 'running', host: '127.0.0.1', port: 5439 }, false, moved);
    expect(stale.kind).toBe('refuse');
    expect(stale.kind === 'refuse' && stale.message).toContain("this checkout's database container publishes 127.0.0.1:5439, not 127.0.0.1:55439");
    expect(route({ state: 'running', host: '127.0.0.1', port: 5439 }, true, moved)).toMatchObject({ kind: 'host', why: expect.stringContaining('pg_dump on this computer') });
    // Not running here: another checkout's container or a PostgreSQL on this computer serves the port.
    for (const container of [{ state: 'not_running' } as const, { state: 'docker_unavailable', reason: 'no answer' } as const, null]) {
      const refused = route(container, false);
      expect(refused.kind).toBe('refuse');
      expect(refused.kind === 'refuse' && refused.message).not.toContain('secret');
      expect(route(container, true).kind).toBe('host');
    }
    expect(route({ state: 'running', host: '', port: null }, false).kind).toBe('refuse');
  });

  test('your own PostgreSQL: the pg_dump on this computer, or a clear refusal', () => {
    const own = databaseTarget('postgres://u:p@db.internal:5432/prod');
    expect(chooseBackupRoute({ composeDb: false, target: own, container: null, pgDumpFound: true })).toEqual({ kind: 'host' });
    const missing = chooseBackupRoute({ composeDb: false, target: own, container: null, pgDumpFound: false });
    expect(missing.kind === 'refuse' && missing.message).toContain('pg_dump was not found');
  });

  test('published port parsing', () => {
    expect(parsePublishedPort('127.0.0.1:5439\n')).toEqual({ host: '127.0.0.1', port: 5439 });
    expect(parsePublishedPort('[::1]:5440')).toEqual({ host: '::1', port: 5440 });
    expect(parsePublishedPort('0.0.0.0:5439\n:::5439')).toEqual({ host: '0.0.0.0', port: 5439 });
    expect(parsePublishedPort('')).toEqual({ host: '', port: null });
  });

  test("the container is asked about in this checkout's Compose project only", async () => {
    const calls: string[][] = [];
    const answer = (stdout: string, ok = true, timedOut = false): CommandResult => ({ ok, stdout, stderr: ok ? '' : 'boom', timedOut });
    const run = (answers: CommandResult[]) => async (_file: string, args: string[]) => { calls.push(args); return answers.shift()!; };
    expect(await composeContainerState('docker', '/work/a', run([answer('abc123'), answer('127.0.0.1:5439')])))
      .toEqual({ state: 'running', host: '127.0.0.1', port: 5439 });
    expect(calls).toEqual([
      ['compose', '--project-directory', '/work/a', 'ps', '--status', 'running', '-q', 'postgres'],
      ['compose', '--project-directory', '/work/a', 'port', 'postgres', '5432'],
    ]);
    expect(await composeContainerState('docker', '/work/a', run([answer('')]))).toEqual({ state: 'not_running' });
    expect(await composeContainerState('docker', '/work/a', run([answer('', false, true)])))
      .toEqual({ state: 'docker_unavailable', reason: 'no answer within 90 seconds' });
  });
});
