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
 * What made a backup, told apart by its file name:
 * - `manual`: `pnpm backup`, `soldeck-<database>-<stamp>.dump`. Never deleted by Soldeck.
 * - `daily`: the worker's daily backup, `soldeck-<database>-<stamp>-daily.dump`.
 * - `pre-migration`: taken before a start changes the schema, `soldeck-<database>-<stamp>-before-upgrade-v<N>.dump`,
 *   where N is the schema version the backup holds (restore it with a Soldeck that uses that version).
 *
 * Each name also ends in `-install-<first 8 characters of the install id>` when the install id could be read
 * (packages/core/src/install-identity.ts). A database that was lost and set up again under the same name has a
 * new install id, so its backups are told apart from the lost one's: old automatic backups are deleted only
 * among one install's own (backup-policy.ts `backupsToDelete`), never another's.
 */
export type BackupKind = 'manual' | 'daily' | 'pre-migration';

export type BackupNaming = ({ kind: 'manual' } | { kind: 'daily' } | { kind: 'pre-migration'; schemaVersion: number }) & {
  /** The install id of the database backed up (full or short); null or absent when it could not be read. */
  installId?: string | null;
};

/** The part of an install id a backup name carries: its first 8 characters, when it is one. */
export function backupInstallTag(installId: string | null | undefined): string | null {
  const short = (installId ?? '').trim().toLowerCase().slice(0, 8);
  return /^[0-9a-f]{8}$/.test(short) ? short : null;
}

/** The database name as it appears in a file name: letters, digits, - and _ only. */
export function safeDatabaseName(database: string): string {
  return database.replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 63) || 'database';
}

function stampOf(now: Date): string {
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-` +
    `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

/**
 * `soldeck-<database>-YYYYMMDD-HHMMSS[-<kind>][-install-<id>].dump` in local time. Sorts by time, and has no
 * characters that need quoting in PowerShell, cmd or bash. The database name is reduced to letters, digits, - and _.
 */
export function backupFileName(database: string, now: Date, naming: BackupNaming = { kind: 'manual' }): string {
  const suffix = naming.kind === 'daily' ? '-daily'
    : naming.kind === 'pre-migration' ? `-before-upgrade-v${Math.trunc(naming.schemaVersion)}`
    : '';
  const install = backupInstallTag(naming.installId);
  return `soldeck-${safeDatabaseName(database)}-${stampOf(now)}${suffix}${install ? `-install-${install}` : ''}.dump`;
}

export interface BackupFileInfo {
  name: string;
  kind: BackupKind;
  /** When it was taken (local time, from the name). */
  takenAt: Date;
  /** Pre-migration backups: the schema version the backup holds. */
  schemaVersion?: number;
  /** The first 8 characters of the install id of the database it holds; absent in names from before it was added. */
  install?: string;
}

/**
 * Reads a backup's kind and time from its name, for the backups of one database only. Anything else in
 * the folder (another database's backups, a `.partial` file still being written, a file a person put
 * there) is not this database's backup: null.
 */
export function parseBackupFileName(name: string, database: string): BackupFileInfo | null {
  // safeDatabaseName leaves only letters, digits, - and _: nothing in it means anything in a pattern.
  const pattern = new RegExp(String.raw`^soldeck-${safeDatabaseName(database)}-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})(-daily|-before-upgrade-v(\d+))?(?:-install-([0-9a-f]{8}))?\.dump$`);
  const match = pattern.exec(name);
  if (!match) return null;
  const [, y, mo, d, h, mi, s, suffix, version, install] = match;
  const takenAt = new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s));
  if (Number.isNaN(takenAt.getTime()) || takenAt.getMonth() !== Number(mo) - 1) return null;
  const tag = install ? { install } : {};
  if (!suffix) return { name, kind: 'manual', takenAt, ...tag };
  if (suffix === '-daily') return { name, kind: 'daily', takenAt, ...tag };
  return { name, kind: 'pre-migration', takenAt, schemaVersion: Number(version), ...tag };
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
 * How long pg_dump waits for the share locks it takes on each table at its start. Soldeck's own transactions
 * are short, so a lock held this long is a stuck session: the backup fails with a reason instead of waiting
 * for ever (and a start that waits for it never starts).
 */
export const DUMP_LOCK_WAIT = '60s';

/**
 * The read-only command that writes a custom-format dump (`pg_dump --format=custom`, restorable with
 * pg_restore). With the bundled database, pg_dump runs inside the Compose container, so its version
 * always matches the server and nothing needs installing. Otherwise the local pg_dump connects with
 * the DATABASE_URL parts and the password in PGPASSWORD. Both give up on a table lock after DUMP_LOCK_WAIT.
 */
export function dumpCommand(input: { composeDb: boolean; rootDir: string; target: DatabaseTarget; file: string }): DumpCommand {
  const { target } = input;
  if (input.composeDb) {
    return {
      program: 'docker',
      args: ['compose', '--project-directory', input.rootDir, 'exec', '-T', COMPOSE_SERVICE,
        'pg_dump', '--format=custom', '--no-owner', `--lock-wait-timeout=${DUMP_LOCK_WAIT}`, '--username', target.user, '--dbname', target.database],
      env: {},
      stdoutToFile: true,
    };
  }
  return {
    program: 'pg_dump',
    args: ['--format=custom', '--no-owner', `--lock-wait-timeout=${DUMP_LOCK_WAIT}`, '--host', target.host, '--port', String(target.port),
      '--username', target.user, '--dbname', target.database, '--file', input.file],
    env: target.password ? { PGPASSWORD: target.password } : {},
    stdoutToFile: false,
  };
}

/** What Docker says about this checkout's own database container (the Compose project in this folder). */
export type ComposeContainerState =
  | { state: 'running'; host: string; port: number | null }
  | { state: 'not_running' }
  | { state: 'docker_unavailable'; reason: string };

export type BackupRoute =
  /** pg_dump inside this checkout's container: DATABASE_URL leads to it. */
  | { kind: 'container' }
  /** The pg_dump on this computer, connecting to DATABASE_URL. `why` is set when the URL looked like the bundled database but is not. */
  | { kind: 'host'; why?: string }
  | { kind: 'refuse'; message: string; fix: string[] };

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
/** A container published on every address also serves the loopback one. */
const ANY_OR_LOOPBACK = new Set([...LOOPBACK, '0.0.0.0', '::']);

/**
 * Which pg_dump backs up the database in DATABASE_URL. The one inside the Compose container is used
 * only when the URL leads to this checkout's own container: it runs and publishes exactly the port in
 * the URL, on this computer only. A URL that merely uses the bundled port may lead to another
 * checkout's container, an older container of this checkout that still publishes another port, or a
 * PostgreSQL installed on this computer; that database is backed up with the pg_dump on this computer,
 * or not at all, but never confused with this checkout's container. Pure.
 */
export function chooseBackupRoute(input: {
  composeDb: boolean; target: DatabaseTarget; container: ComposeContainerState | null; pgDumpFound: boolean;
}): BackupRoute {
  const { target, container } = input;
  const where = `${target.host}:${target.port}`;
  if (!input.composeDb) {
    return input.pgDumpFound ? { kind: 'host' } : {
      kind: 'refuse',
      message: `pg_dump was not found. Your DATABASE_URL points at your own PostgreSQL (${where}/${target.database}), so pnpm backup needs the PostgreSQL client tools on this machine.`,
      fix: [INSTALL_PG_DUMP],
    };
  }
  if (container?.state === 'running' && container.port === target.port && ANY_OR_LOOPBACK.has(container.host) && LOOPBACK.has(target.host)) {
    return { kind: 'container' };
  }
  const why = !container ? 'Docker was not found'
    : container.state === 'docker_unavailable' ? `Docker did not answer (${container.reason})`
    : container.state === 'not_running' ? "this checkout's database container is not running"
    : container.port === null ? "this checkout's database container publishes no port"
    : `this checkout's database container publishes ${container.host}:${container.port}, not ${where}`;
  if (input.pgDumpFound) {
    return { kind: 'host', why: `${why}, so ${where} is not known to be that container. Backing it up with the pg_dump on this computer.` };
  }
  const fix = container?.state === 'running'
    ? [
        'If DATABASE_URL or SOLDECK_DB_PORT changed since the container was created: run pnpm setup:local to recreate it on the port in .env, then run pnpm backup again',
        `If ${where} is another PostgreSQL: ${INSTALL_PG_DUMP}`,
      ]
    : [
        "If it is this checkout's database: start Docker and the container (pnpm setup:local), then run pnpm backup again",
        `If ${where} is another PostgreSQL (another checkout's container, or one installed on this computer): ${INSTALL_PG_DUMP}`,
      ];
  return {
    kind: 'refuse',
    message: `Soldeck's database is ${where}/${target.database}, but ${why}. pnpm backup will not guess which database that is, and pg_dump was not found on this computer.`,
    fix,
  };
}

const INSTALL_PG_DUMP = 'install the PostgreSQL client tools in the same major version as the server, or newer (for example `winget install PostgreSQL.PostgreSQL`, `brew install libpq`, `apt install postgresql-client`), then run pnpm backup again';

/** Reads `docker compose port postgres 5432` output ("127.0.0.1:5439", "[::1]:5439", "0.0.0.0:5439"). */
export function parsePublishedPort(text: string): { host: string; port: number | null } {
  const line = text.split(/\r?\n/).map(l => l.trim()).find(Boolean) ?? '';
  const match = /^(.*):(\d+)$/.exec(line);
  if (!match) return { host: '', port: null };
  const port = Number(match[2]);
  return { host: match[1].replace(/^\[|\]$/g, ''), port: port >= 1 && port <= 65_535 ? port : null };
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

export function backupPath(rootDir: string, database: string, now: Date, naming?: BackupNaming): string {
  return join(rootDir, BACKUP_DIR, backupFileName(database, now, naming));
}

/** "2.1 MB" */
export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
