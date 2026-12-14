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
 * always matches the server and nothing needs installing. With a container that another folder started
 * (`execContainer`, its id), pg_dump runs inside that container with `docker exec`; the password, when
 * there is one, reaches it through the environment (`-e PGPASSWORD` with no value copies it from the
 * environment `docker` runs with), never through the arguments. Otherwise the local pg_dump connects with
 * the DATABASE_URL parts and the password in PGPASSWORD. All give up on a table lock after DUMP_LOCK_WAIT.
 */
export function dumpCommand(input: { composeDb: boolean; rootDir: string; target: DatabaseTarget; file: string; execContainer?: string }): DumpCommand {
  const { target } = input;
  const pgDump = ['pg_dump', '--format=custom', '--no-owner', `--lock-wait-timeout=${DUMP_LOCK_WAIT}`, '--username', target.user, '--dbname', target.database];
  if (input.execContainer) {
    return {
      program: 'docker',
      args: ['exec', ...(target.password ? ['-e', 'PGPASSWORD'] : []), input.execContainer, ...pgDump],
      env: target.password ? { PGPASSWORD: target.password } : {},
      stdoutToFile: true,
    };
  }
  if (input.composeDb) {
    return {
      program: 'docker',
      args: ['compose', '--project-directory', input.rootDir, 'exec', '-T', COMPOSE_SERVICE, ...pgDump],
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

/** A running container that publishes the database's port on this computer (found with `docker ps` and `docker inspect`). */
export interface PublishedContainer {
  /** The full container id: what `docker exec` is given, so the dump goes to exactly the container that was checked. */
  id: string;
  /** Its name, without the leading slash: what the restore steps name. */
  name: string;
  image: string;
  /** The folder of the Compose project that started it, when Compose did (its `com.docker.compose.project.working_dir` label). */
  folder: string | null;
  /** Its Compose service name (`postgres` in Soldeck's docker-compose.yml), when Compose started it. */
  service: string | null;
}

/** Which running container serves the database's address, when this checkout's own container does not. */
export type PublishingContainerState =
  | { state: 'found'; container: PublishedContainer }
  | { state: 'none' }
  | { state: 'several'; names: string[] }
  | { state: 'not_postgres'; name: string; image: string }
  | { state: 'docker_unavailable'; reason: string };

/**
 * The lookup of another container (PublishingContainerState) after the server check (backup-run.ts `planBackup`):
 * a container found by its port is used only once it is shown to be the same PostgreSQL server that DATABASE_URL
 * reaches (`proven`); `unproven` says why it could not be. `found` itself is never enough, so it is not accepted here.
 */
export type SharedContainerCheck =
  | Exclude<PublishingContainerState, { state: 'found' }>
  | { state: 'proven'; container: PublishedContainer }
  | { state: 'unproven'; container: PublishedContainer; reason: string };

export type BackupRoute =
  /** pg_dump inside this checkout's container: DATABASE_URL leads to it. */
  | { kind: 'container' }
  /**
   * pg_dump inside a container that another folder started (`docker exec`): it publishes DATABASE_URL's port, and
   * the server it runs has the same identity as the one DATABASE_URL reaches (sameServer).
   */
  | { kind: 'shared'; container: PublishedContainer }
  /** The pg_dump on this computer, connecting to DATABASE_URL. `why` is set when the URL looked like the bundled database but is not. */
  | { kind: 'host'; why?: string }
  | { kind: 'refuse'; message: string; fix: string[] };

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
/** A container published on every address also serves the loopback one. */
const ANY_OR_LOOPBACK = new Set([...LOOPBACK, '0.0.0.0', '::']);

/** True when DATABASE_URL's host is this computer's own address. */
export function isLoopbackHost(host: string): boolean {
  return LOOPBACK.has(host);
}

/**
 * The official PostgreSQL image (`postgres`, `library/postgres`, `docker.io/library/postgres`, with any tag or
 * digest). Its pg_dump is the server's own version, and its local connections reach that server. Any other
 * image is not taken to be PostgreSQL, whatever its name.
 */
export function isPostgresImage(image: string): boolean {
  const withoutDigest = image.trim().toLowerCase().split('@')[0] ?? '';
  const lastSlash = withoutDigest.lastIndexOf('/');
  const colon = withoutDigest.indexOf(':', lastSlash + 1);
  const repository = colon === -1 ? withoutDigest : withoutDigest.slice(0, colon);
  return ['postgres', 'library/postgres', 'docker.io/library/postgres', 'index.docker.io/library/postgres', 'registry-1.docker.io/library/postgres']
    .includes(repository);
}

/** The host addresses a published port may be bound to and still serve DATABASE_URL's host. */
function bindingServes(hostIp: string, urlHost: string): boolean {
  const ip = hostIp.replace(/^\[|\]$/g, '');
  const ipv4 = ['127.0.0.1', '0.0.0.0', ''];
  const ipv6 = ['::1', '::', ''];
  if (urlHost === '127.0.0.1') return ipv4.includes(ip);
  if (urlHost === '::1' || urlHost === '[::1]') return ipv6.includes(ip);
  if (urlHost === 'localhost') return ipv4.includes(ip) || ipv6.includes(ip);
  return false;
}

/**
 * From `docker inspect` (a JSON array) of the running containers `docker ps --filter publish=<port>` listed:
 * the one that serves DATABASE_URL. A container counts only when it runs and publishes exactly the URL's port
 * (TCP) on this computer's own address or on every address; so a port that only looks alike (published on
 * another address, or a container port of the same number) never counts. Then: none, more than one, or one
 * that is not the PostgreSQL image are each said as such; one PostgreSQL container is the answer. Pure.
 */
export function publishingContainerFrom(inspected: unknown, target: Pick<DatabaseTarget, 'host' | 'port'>): PublishingContainerState {
  type Inspected = {
    Id?: string; Name?: string; State?: { Running?: boolean };
    Config?: { Image?: string; Labels?: Record<string, string> | null };
    NetworkSettings?: { Ports?: Record<string, { HostIp?: string; HostPort?: string }[] | null> | null };
  };
  const list = Array.isArray(inspected) ? inspected as Inspected[] : [];
  const serving = list.filter(item => item?.State?.Running === true && typeof item.Id === 'string' && item.Id
    && Object.entries(item.NetworkSettings?.Ports ?? {}).some(([containerPort, bindings]) => containerPort.endsWith('/tcp')
      && (bindings ?? []).some(b => b?.HostPort === String(target.port) && bindingServes(b.HostIp ?? '', target.host))));
  const nameOf = (item: Inspected) => (item.Name ?? '').replace(/^\//, '') || (item.Id ?? '').slice(0, 12);
  if (!serving.length) return { state: 'none' };
  if (serving.length > 1) return { state: 'several', names: serving.map(nameOf) };
  const only = serving[0]!;
  const image = only.Config?.Image ?? '';
  if (!isPostgresImage(image)) return { state: 'not_postgres', name: nameOf(only), image: image || 'an unknown image' };
  const labels = only.Config?.Labels ?? {};
  return {
    state: 'found',
    container: {
      id: only.Id!, name: nameOf(only), image,
      folder: labels['com.docker.compose.project.working_dir']?.trim() || null,
      service: labels['com.docker.compose.service']?.trim() || null,
    },
  };
}

/** The route in plain words, for pnpm backup, pnpm doctor and the Status page. */
export function sharedContainerLabel(container: PublishedContainer): string {
  if (container.folder && container.service === COMPOSE_SERVICE) {
    return `through the database container started by another Soldeck folder (${container.folder}, container ${container.name})`;
  }
  return `through the PostgreSQL container ${container.name}, which serves this address`;
}

/**
 * What tells one PostgreSQL server from another, read the same way through DATABASE_URL and inside a container:
 * the server's `system_identifier` (chosen at `initdb`, unique per data folder) and the time it started (so two
 * servers started from copies of one data folder are told apart too). The one row is `<identifier> <start time
 * in UTC to the microsecond>`. Any user may read both. Read-only.
 */
export const SERVER_IDENTITY_SQL = "SELECT system_identifier::text || ' ' || "
  + "to_char(pg_postmaster_start_time() AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US') AS identity FROM pg_control_system()";

/** The identity line SERVER_IDENTITY_SQL returns, or null when the answer is not one. Pure. */
export function parseServerIdentity(text: string): string | null {
  const line = text.split(/\r?\n/).map(l => l.trim()).find(Boolean) ?? '';
  return /^\d+ \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}$/.test(line) ? line : null;
}

/** What one side of the server check answered. */
export type ServerIdentityAnswer = { ok: true; identity: string } | { ok: false; reason: string };

/**
 * Whether the container's server is the one DATABASE_URL reaches: both answered, with the same identity.
 * The container side connects to the database named in DATABASE_URL, so a match also shows that database is there. Pure.
 */
export function sameServer(viaUrl: ServerIdentityAnswer, inContainer: ServerIdentityAnswer): { same: true } | { same: false; reason: string } {
  if (!viaUrl.ok) return { same: false, reason: `the server could not be identified through DATABASE_URL: ${viaUrl.reason}` };
  if (!inContainer.ok) return { same: false, reason: `the server could not be identified inside the container: ${inContainer.reason}` };
  if (viaUrl.identity !== inContainer.identity) return { same: false, reason: 'it runs a different PostgreSQL server from the one DATABASE_URL reaches' };
  return { same: true };
}

/**
 * The read-only `psql` that reads SERVER_IDENTITY_SQL inside a container (`docker exec`), connected to the
 * database and user from DATABASE_URL. The password, when there is one, reaches it through the environment as
 * for the dump, never through the arguments. Null when the database name would be read as a connection string
 * (it holds `=` or starts with postgres://): psql would not take it as a plain name. Pure.
 */
export function serverIdentityCommand(containerId: string, target: Pick<DatabaseTarget, 'user' | 'password' | 'database'>): { args: string[]; env: Record<string, string> } | null {
  const psql = identityPsql(target);
  if (!psql) return null;
  return {
    args: ['exec', ...(target.password ? ['-e', 'PGPASSWORD'] : []), containerId, ...psql],
    env: target.password ? { PGPASSWORD: target.password } : {},
  };
}

/**
 * The same read in this checkout's own Compose container (`docker compose exec -T postgres psql ...`), the way the
 * dump itself runs there: over the container's local socket, which needs no password in the bundled image. Pure.
 */
export function ownServerIdentityCommand(rootDir: string, target: Pick<DatabaseTarget, 'user' | 'database'>): { args: string[]; env: Record<string, string> } | null {
  const psql = identityPsql(target);
  if (!psql) return null;
  return { args: ['compose', '--project-directory', rootDir, 'exec', '-T', COMPOSE_SERVICE, ...psql], env: {} };
}

function identityPsql(target: Pick<DatabaseTarget, 'user' | 'database'>): string[] | null {
  if (target.database.includes('=') || /^postgres(ql)?:\/\//i.test(target.database)) return null;
  return ['psql', '--no-psqlrc', '--no-password', '--tuples-only', '--no-align', '--set', 'ON_ERROR_STOP=1',
    '--username', target.user, '--dbname', target.database, '--command', SERVER_IDENTITY_SQL];
}

/** True when this checkout's own container runs and publishes exactly DATABASE_URL's port on this computer. Pure. */
export function ownContainerServes(container: ComposeContainerState | null, target: Pick<DatabaseTarget, 'host' | 'port'>): boolean {
  return container?.state === 'running' && container.port === target.port && ANY_OR_LOOPBACK.has(container.host) && LOOPBACK.has(target.host);
}

/**
 * Which pg_dump backs up the database in DATABASE_URL. The one inside the Compose container is used
 * only when the URL leads to this checkout's own container: it runs and publishes exactly the port in
 * the URL, on this computer only. When this checkout's container is not running, a container that another
 * folder started may serve the URL (a second Soldeck folder that uses the first one's database,
 * docs/multiple-installs.md): its pg_dump is used only when it is the one running PostgreSQL container that
 * publishes exactly that port AND its server was shown to be the one DATABASE_URL reaches (`proven`, see
 * sameServer). Both that container and the pg_dump on this computer then reach the same server; the container
 * is preferred because its pg_dump is always the server's own version. A container that is not proven is never
 * used: the pg_dump on this computer is (it connects through DATABASE_URL itself), or the backup is refused.
 * With your own PostgreSQL (not the bundled port), the pg_dump on this computer stays first, as it always was. Pure.
 *
 * `shared` is null or absent when it was not asked (Docker not found, or not needed).
 */
export function chooseBackupRoute(input: {
  composeDb: boolean; target: DatabaseTarget; container: ComposeContainerState | null; pgDumpFound: boolean;
  shared?: SharedContainerCheck | null;
  /**
   * This checkout's own container publishes the port, but the server inside it was read and is not the one
   * DATABASE_URL reaches (an actual mismatch). Not set when either side could not be read: then the container is
   * used as before, so a database that is down or slow never blocks a start here.
   */
  ownMismatch?: boolean;
}): BackupRoute {
  const { target, container } = input;
  const shared = input.shared ?? null;
  const where = `${target.host}:${target.port}`;
  if (!input.composeDb) {
    if (input.pgDumpFound) return { kind: 'host' };
    if (shared?.state === 'proven') return { kind: 'shared', container: shared.container };
    const fix = sharedFix(shared, where);
    return {
      kind: 'refuse',
      message: `pg_dump was not found. Your DATABASE_URL points at your own PostgreSQL (${where}/${target.database}), so the backup needs the PostgreSQL client tools on this machine`
        + (shared && shared.state !== 'none' ? `. ${capitalize(sharedProblem(shared, where))}` : '') + '.',
      fix: fix.some(step => step.includes(INSTALL_PG_DUMP)) ? fix : [...fix, capitalize(INSTALL_PG_DUMP)],
    };
  }
  const ownMismatch = !!input.ownMismatch && ownContainerServes(container, target);
  if (ownContainerServes(container, target) && !ownMismatch) {
    return { kind: 'container' };
  }
  if (shared?.state === 'proven') return { kind: 'shared', container: shared.container };
  const own = ownMismatch
    ? `this checkout's database container publishes ${where}, but it runs a different PostgreSQL server from the one DATABASE_URL reaches `
      + '(docker may be talking to another Docker engine)'
    : !container ? 'Docker was not found'
    : container.state === 'docker_unavailable' ? `Docker did not answer (${container.reason})`
    : container.state === 'not_running' ? "this checkout's database container is not running"
    : container.port === null ? "this checkout's database container publishes no port"
    : `this checkout's database container publishes ${container.host}:${container.port}, not ${where}`;
  const why = shared ? `${own}, and ${sharedProblem(shared, where)}` : own;
  if (input.pgDumpFound) {
    return { kind: 'host', why: `${why}. Backing it up with the pg_dump on this computer, which connects to ${where} itself.` };
  }
  const fromShared = sharedFix(shared, where);
  const fix = ownMismatch
    ? [
        `${capitalize(INSTALL_PG_DUMP)}. pg_dump on this computer connects through DATABASE_URL, so it needs no such check`,
        'Check that docker talks to the Docker engine on this computer (docker context ls; DOCKER_HOST unset) and that nothing else listens on '
          + `${where}, then try again`,
      ]
    : container?.state === 'running'
    ? [
        'If DATABASE_URL or SOLDECK_DB_PORT changed since the container was created: run pnpm setup:local to recreate it on the port in .env, then try again',
        `If ${where} is another PostgreSQL: ${INSTALL_PG_DUMP}`,
      ]
    : [
        ...fromShared,
        "If it is this checkout's database: start Docker and the container (pnpm setup:local), then try again",
        ...(shared?.state === 'unproven' ? [] : ["If another Soldeck folder's database container serves it: start Docker, then run pnpm setup:local in that folder, then try again"]),
        ...(fromShared.some(step => step.includes(INSTALL_PG_DUMP)) ? [] : [`If ${where} is a PostgreSQL installed on this computer: ${INSTALL_PG_DUMP}`]),
      ];
  return {
    kind: 'refuse',
    message: `Soldeck's database is ${where}/${target.database}, but ${why}. Soldeck will not guess which database that is, and pg_dump was not found on this computer.`,
    fix,
  };
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** What the lookup of another container found, as part of a sentence (no secrets). */
function sharedProblem(shared: SharedContainerCheck, where: string): string {
  switch (shared.state) {
    case 'proven': return `the PostgreSQL container ${shared.container.name} publishes ${where} and runs the same server`;
    case 'unproven': return `the PostgreSQL container ${shared.container.name} publishes ${where}, but it could not be shown to be the database server `
      + `Soldeck connects to (${shared.reason})`;
    case 'none': return `no other running container publishes ${where}`;
    case 'several': return `${shared.names.length} running containers publish ${where} (${shared.names.join(', ')}), so it is not known which one holds the database`;
    case 'not_postgres': return `the container that publishes ${where} (${shared.name}) runs ${shared.image}, which is not the official PostgreSQL image, so Soldeck does not run pg_dump in it`;
    case 'docker_unavailable': return `Docker could not list the containers that publish ${where} (${shared.reason})`;
  }
}

/** The fix lines the lookup of another container adds, most useful first. */
function sharedFix(shared: SharedContainerCheck | null, where: string): string[] {
  if (shared?.state === 'several') {
    return [`Stop the containers that should not publish ${where} (docker ps shows them; docker stop <name>), so only the database container is left, then try again`];
  }
  if (shared?.state === 'not_postgres') {
    // A PostgreSQL image with extensions (pgvector, PostGIS, TimescaleDB) is the usual case: it holds the database,
    // so stopping it is the wrong advice. pg_dump on this computer backs it up through DATABASE_URL.
    return [
      `If ${shared.name} holds Soldeck's database (a PostgreSQL image with extensions, for example): ${INSTALL_PG_DUMP}`,
      `If ${shared.name} is not a database and should not use port ${where.split(':').pop()}: stop it (docker stop ${shared.name}), start the database container, then try again`,
    ];
  }
  if (shared?.state === 'unproven') {
    return [
      `${capitalize(INSTALL_PG_DUMP)}. pg_dump on this computer connects through DATABASE_URL, so it needs no such check`,
      `Check that ${shared.container.name} is the container that holds Soldeck's database (docker ps), and that docker talks to the Docker engine on this computer (docker context ls; DOCKER_HOST unset), then try again`,
    ];
  }
  return [];
}

const INSTALL_PG_DUMP = 'install the PostgreSQL client tools in the same major version as the server, or newer (for example `winget install PostgreSQL.PostgreSQL`, `brew install libpq`, `apt install postgresql-client`), then try again';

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
 * Windows path before docker sees it. A container that another folder started (`container`, its name)
 * is restored the same way with `docker exec` and `docker cp` instead of `docker compose`.
 */
export function restoreInstructions(input: {
  composeDb: boolean; target: DatabaseTarget; file: string; shell: 'powershell' | 'posix'; container?: string;
}): string[] {
  const { target, file } = input;
  const db = target.database;
  const user = target.user;
  const restoreFlags = '--no-owner --single-transaction';
  if (input.composeDb || input.container) {
    const exec = input.container ? `docker exec ${input.container}` : `docker compose exec -T ${COMPOSE_SERVICE}`;
    const execStdin = input.container ? `docker exec -i ${input.container}` : exec;
    const copy = input.container ? `docker cp ${file} ${input.container}:/tmp/restore.dump` : `docker compose cp ${file} ${COMPOSE_SERVICE}:/tmp/restore.dump`;
    const recreate = [
      `${exec} dropdb --username ${user} --force --if-exists ${db}`,
      `${exec} createdb --username ${user} ${db}`,
    ];
    return input.shell === 'powershell'
      ? [
        copy,
        ...recreate,
        `${exec} pg_restore --username ${user} --dbname ${db} ${restoreFlags} /tmp/restore.dump`,
      ]
      : [...recreate, `${execStdin} pg_restore --username ${user} --dbname ${db} ${restoreFlags} < ${file}`];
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
