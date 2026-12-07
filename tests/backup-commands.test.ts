import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import {
  backupFileName, backupPath, databaseTarget, displayPath, dumpCommand, formatSize, restoreInstructions,
} from '../scripts/soldeck/backup-commands';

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
    expect(ignored).toContain('backups/');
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
      'pg_dump', '--format=custom', '--no-owner', '--username', 'soldeck', '--dbname', 'soldeck']);
  });

  test('own database: local pg_dump writes the file; the password goes in PGPASSWORD, never in the arguments', () => {
    const command = dumpCommand({ composeDb: false, rootDir, target, file: '/tmp/b.dump.partial' });
    expect(command.program).toBe('pg_dump');
    expect(command.stdoutToFile).toBe(false);
    expect(command.args).toEqual(['--format=custom', '--no-owner', '--host', '127.0.0.1', '--port', '5439',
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
