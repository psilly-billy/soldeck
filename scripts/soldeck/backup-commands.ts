// The pure parts of `pnpm backup` (scripts/soldeck/backup.ts): file naming, the dump command and the
// restore instructions it prints. No I/O here, so tests/backup-commands.test.ts can check them directly.
import { join, relative } from 'node:path';

export const BACKUP_DIR = 'backups';
/** The service name in docker-compose.yml. */
export const COMPOSE_SERVICE = 'postgres';

export interface DatabaseTarget {
  host: string;
  port: number;
  user: string;
  /** Empty when the URL has none. */
  password: string;
  database: string;
}

/** The parts of a postgres:// URL that pg_dump needs. Throws a plain error for anything else. */
export function databaseTarget(connectionString: string): DatabaseTarget {
  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    throw new Error('DATABASE_URL is not a valid connection string (expected postgres://user:password@host:port/database).');
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    throw new Error(`DATABASE_URL must start with postgres:// (found ${url.protocol}//).`);
  }
  const database = decodeURIComponent(url.pathname.replace(/^\//, ''));
  if (!database) throw new Error('DATABASE_URL does not name a database (add /<database> at the end).');
  return {
    host: url.hostname.replace(/^\[|\]$/g, ''),
    port: Number(url.port || 5432),
    user: decodeURIComponent(url.username) || 'postgres',
    password: decodeURIComponent(url.password),
    database,
  };
}

function pad(value: number) {
  return String(value).padStart(2, '0');
}

/**
 * `soldeck-<database>-YYYYMMDD-HHMMSS.dump` in local time. Sorts by time, and has no characters that
 * need quoting in PowerShell, cmd or bash. The database name is reduced to letters, digits, - and _.
 */
export function backupFileName(database: string, now: Date): string {
  const safe = database.replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 63) || 'database';
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-` +
    `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `soldeck-${safe}-${stamp}.dump`;
}

export interface DumpCommand {
  /** `docker` or `pg_dump` (resolved by the caller). */
  program: 'docker' | 'pg_dump';
  args: string[];
  /** Extra environment for the process (the password, so it never appears in the arguments). */
  env: Record<string, string>;
  /** True: the dump arrives on stdout and the caller writes it to the file. */
  stdoutToFile: boolean;
}

/**
 * The read-only command that writes a custom-format dump (`pg_dump --format=custom`, restorable with
 * pg_restore). With the bundled database, pg_dump runs inside the Compose container, so its version
 * always matches the server and nothing needs installing. Otherwise the local pg_dump connects with
 * the DATABASE_URL parts and the password in PGPASSWORD.
 */
export function dumpCommand(input: { composeDb: boolean; rootDir: string; target: DatabaseTarget; file: string }): DumpCommand {
  const { target } = input;
  if (input.composeDb) {
    return {
      program: 'docker',
      args: ['compose', '--project-directory', input.rootDir, 'exec', '-T', COMPOSE_SERVICE,
        'pg_dump', '--format=custom', '--no-owner', '--username', target.user, '--dbname', target.database],
      env: {},
      stdoutToFile: true,
    };
  }
  return {
    program: 'pg_dump',
    args: ['--format=custom', '--no-owner', '--host', target.host, '--port', String(target.port),
      '--username', target.user, '--dbname', target.database, '--file', input.file],
    env: target.password ? { PGPASSWORD: target.password } : {},
    stdoutToFile: false,
  };
}

/** The backup's path as the operator should type it from the repo root (forward slashes work in every shell). */
export function displayPath(rootDir: string, file: string): string {
  const rel = relative(rootDir, file);
  return (rel && !rel.startsWith('..') ? rel : file).replaceAll('\\', '/');
}

/**
 * How to restore this backup by hand. Printed, never run: restoring replaces the whole database.
 * Soldeck must be stopped first. The database is dropped and created again so nothing newer is left
 * behind (a newer version's tables would stop that version from upgrading it again later).
 * `--single-transaction`: a restore that fails part-way loads nothing (do not start Soldeck then).
 *
 * Bundled database: PowerShell 5.1 has no `<` redirection, so the file is copied into the container
 * first. bash reads it from stdin instead: Git Bash would rewrite a `/tmp/...` argument into a
 * Windows path before docker sees it.
 */
export function restoreInstructions(input: {
  composeDb: boolean; target: DatabaseTarget; file: string; shell: 'powershell' | 'posix';
}): string[] {
  const { target, file } = input;
  const db = target.database;
  const user = target.user;
  const restoreFlags = '--no-owner --single-transaction';
  if (input.composeDb) {
    const exec = `docker compose exec -T ${COMPOSE_SERVICE}`;
    const recreate = [
      `${exec} dropdb --username ${user} --force --if-exists ${db}`,
      `${exec} createdb --username ${user} ${db}`,
    ];
    return input.shell === 'powershell'
      ? [
        `docker compose cp ${file} ${COMPOSE_SERVICE}:/tmp/restore.dump`,
        ...recreate,
        `${exec} pg_restore --username ${user} --dbname ${db} ${restoreFlags} /tmp/restore.dump`,
      ]
      : [...recreate, `${exec} pg_restore --username ${user} --dbname ${db} ${restoreFlags} < ${file}`];
  }
  const conn = `--host ${target.host} --port ${target.port} --username ${user}`;
  return [
    `dropdb ${conn} --force --if-exists ${db}`,
    `createdb ${conn} ${db}`,
    `pg_restore ${conn} --dbname ${db} ${restoreFlags} ${file}`,
  ];
}

export function backupPath(rootDir: string, database: string, now: Date): string {
  return join(rootDir, BACKUP_DIR, backupFileName(database, now));
}

/** "2.1 MB" */
export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
