// Taking a backup of Soldeck's own database, for every caller: `pnpm backup` (by hand), `pnpm start` (before a
// schema upgrade) and the worker (daily). One route choice (backup-commands.ts `chooseBackupRoute`), one dump,
// one way of writing the file: under a temporary name, checked not to be empty, then renamed, so a failed run
// never leaves a file that looks like a backup. Read-only towards the database.
import { spawn } from 'node:child_process';
import { createWriteStream, renameSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import {
  checkDatabaseUrlSetting, composeContainerState, findExecutable, findPublishingContainer, readServerIdentityInContainer, readServerIdentityInOwnContainer,
  usesComposeDatabase,
} from './local-tools';
import {
  backupFileName, backupInstallTag, chooseBackupRoute, formatSize, databaseTarget, dumpCommand, isLoopbackHost, ownContainerServes, parseServerIdentity, sameServer,
  SERVER_IDENTITY_SQL, sharedContainerLabel, type BackupNaming, type BackupRoute, type ComposeContainerState, type DatabaseTarget, type DumpCommand,
  type PublishedContainer, type PublishingContainerState, type ServerIdentityAnswer, type SharedContainerCheck,
} from './backup-commands';
import {
  BackupFolderError, backupDirectory, ensurePrivateBackupFolder, listBackups, makeFilePrivate, partialName, pruneBackups, writeInstallNote,
  writeLastAttempt, type PrivacyCommands,
} from './backup-files';
import {
  formatAge, migrationBackupDecision, recentPreMigrationBackup, SKIP_BACKUP_SETTING, type AutomaticAttempt, type MigrationBackupDecision,
  type SchemaState,
} from './backup-policy';
import { databaseUrlFromEnv } from '../../packages/db/src/local-database-url';
import { DATABASE_SCHEMA_VERSION } from '../../packages/db/src/schema-version';

type Env = Record<string, string | undefined>;

/** A backup that could not be taken: the reason (no secrets) and what to do. */
export class BackupFailed extends Error {
  constructor(message: string, readonly fix: string[] = []) {
    super(message);
    this.name = 'BackupFailed';
  }
}

/** Everything a backup does outside this file; tests give fakes. */
export interface BackupDeps {
  findExecutable(name: string, env: Env): string | null;
  composeContainerState(docker: string, rootDir: string): Promise<ComposeContainerState>;
  /**
   * The running container that publishes DATABASE_URL's port, when this checkout's own does not serve it
   * (local-tools.ts `findPublishingContainer`). Absent: no other container is looked for.
   */
  findPublishingContainer?(docker: string, target: DatabaseTarget): Promise<PublishingContainerState>;
  /**
   * The two reads that show a container found by its port is the server DATABASE_URL reaches (backup-commands.ts
   * `sameServer`): through DATABASE_URL with the same `pg` driver and connection string Soldeck uses, and inside the
   * container with `docker exec ... psql`. Absent: a container found by its port is never used (not proven).
   */
  serverIdentity?: {
    viaUrl(connectionString: string, rootDir: string): Promise<ServerIdentityAnswer>;
    inContainer(docker: string, container: PublishedContainer, target: DatabaseTarget): Promise<ServerIdentityAnswer>;
    /**
     * The same read in this checkout's own Compose container. Absent: the own container is used unchecked (as before
     * this check existed); only an actual mismatch ever stops it being used.
     */
    inOwnContainer?(docker: string, rootDir: string, target: DatabaseTarget): Promise<ServerIdentityAnswer>;
  };
  /** Runs the dump into `out`; resolves with the last lines pg_dump printed, rejects with the reason. */
  runDump(executable: string, dump: DumpCommand, out: string, rootDir: string, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<string>;
  privacy?: PrivacyCommands;
}

export const systemBackupDeps = (): BackupDeps => ({
  findExecutable: (name, env) => findExecutable(name, env),
  composeContainerState: (docker, rootDir) => composeContainerState(docker, rootDir),
  findPublishingContainer: (docker, target) => findPublishingContainer(docker, target),
  serverIdentity: {
    viaUrl: (connectionString, rootDir) => readServerIdentityViaUrl(connectionString, rootDir),
    inContainer: (docker, container, target) => readServerIdentityInContainer(docker, container.id, target),
    inOwnContainer: (docker, rootDir, target) => readServerIdentityInOwnContainer(docker, rootDir, target),
  },
  runDump,
});

export interface BackupPlan {
  connectionString: string;
  target: DatabaseTarget;
  route: Exclude<BackupRoute, { kind: 'refuse' }>;
  program: string;
}

/** Which database, and which pg_dump backs it up (the container's or this computer's). Throws BackupFailed. */
export async function planBackup(rootDir: string, env: Env, deps: BackupDeps): Promise<BackupPlan> {
  const emptyUrl = checkDatabaseUrlSetting(env);
  if (emptyUrl) throw new BackupFailed(`DATABASE_URL ${emptyUrl.detail}, so it is not clear which database Soldeck uses.`, emptyUrl.fix ?? []);
  const connectionString = databaseUrlFromEnv(env);
  let target: DatabaseTarget;
  try {
    target = databaseTarget(connectionString);
  } catch (error) {
    throw new BackupFailed((error as Error).message, ['Fix DATABASE_URL in .env, or remove it to use the bundled database.']);
  }
  const composeDb = usesComposeDatabase(env);
  const loopback = isLoopbackHost(target.host);
  const pgDump = deps.findExecutable('pg_dump', env);
  // Docker is asked only about a database on this computer, and for your own PostgreSQL only when there is no
  // pg_dump here (so a working setup is backed up as before, with no Docker call).
  const askDocker = composeDb || (loopback && !pgDump);
  const docker = askDocker ? deps.findExecutable('docker', env) : null;
  const container = composeDb && docker ? await deps.composeContainerState(docker, rootDir) : null;
  const ownMismatch = composeDb && docker && ownContainerServes(container, target)
    ? await ownContainerMismatch({ docker, target, connectionString, rootDir, deps })
    : false;
  // Another folder's container is looked for only when this checkout's own has nothing running: a container of
  // this checkout that runs on another port is a setting to fix (the refusal says how), not a reason to look elsewhere.
  const lookElsewhere = !!docker && loopback && !!deps.findPublishingContainer && (composeDb ? container?.state === 'not_running' : true);
  const found = lookElsewhere ? await deps.findPublishingContainer!(docker!, target) : null;
  const shared = found ? await checkSharedContainer(found, { docker: docker!, target, connectionString, rootDir, deps }) : null;
  const route = chooseBackupRoute({ composeDb, target, container, pgDumpFound: !!pgDump, shared, ownMismatch });
  if (route.kind === 'refuse') throw new BackupFailed(route.message, route.fix);
  return { connectionString, target, route, program: route.kind === 'host' ? pgDump! : docker! };
}

/**
 * A container found by its port is used only when it is shown to run the server DATABASE_URL reaches: the server
 * identity read through DATABASE_URL and the one read inside the container (connected to the database named in the
 * URL) must both be read and be equal (backup-commands.ts `sameServer`). Anything else leaves it unproven.
 */
async function checkSharedContainer(found: PublishingContainerState, input: {
  docker: string; target: DatabaseTarget; connectionString: string; rootDir: string; deps: BackupDeps;
}): Promise<SharedContainerCheck> {
  if (found.state !== 'found') return found;
  const identity = input.deps.serverIdentity;
  if (!identity) return { state: 'unproven', container: found.container, reason: 'its server identity was not checked' };
  const [viaUrl, inContainer] = await Promise.all([
    identity.viaUrl(input.connectionString, input.rootDir).catch((error: Error): ServerIdentityAnswer => ({ ok: false, reason: error.message })),
    identity.inContainer(input.docker, found.container, input.target).catch((error: Error): ServerIdentityAnswer => ({ ok: false, reason: error.message })),
  ]);
  const verdict = sameServer(viaUrl, inContainer);
  return verdict.same ? { state: 'proven', container: found.container } : { state: 'unproven', container: found.container, reason: verdict.reason };
}

/**
 * This checkout's own container publishes DATABASE_URL's port: is it a different server from the one the URL
 * reaches? True only on an actual mismatch, both sides read and different. When either side cannot be read (the
 * database is down, Docker is slow, the check is not available), false: the own container is used as before, so
 * this check never blocks a start that worked without it.
 */
async function ownContainerMismatch(input: { docker: string; target: DatabaseTarget; connectionString: string; rootDir: string; deps: BackupDeps }): Promise<boolean> {
  const identity = input.deps.serverIdentity;
  if (!identity?.inOwnContainer) return false;
  const unread = (error: Error): ServerIdentityAnswer => ({ ok: false, reason: error.message });
  const [viaUrl, inOwn] = await Promise.all([
    identity.viaUrl(input.connectionString, input.rootDir).catch(unread),
    identity.inOwnContainer(input.docker, input.rootDir, input.target).catch(unread),
  ]);
  return viaUrl.ok && inOwn.ok && viaUrl.identity !== inOwn.identity;
}

/**
 * The identity of the server DATABASE_URL reaches (backup-commands.ts SERVER_IDENTITY_SQL), read-only with one short
 * connection through the same `pg` driver and connection string Soldeck uses. Never says the password.
 */
export async function readServerIdentityViaUrl(connectionString: string, rootDir: string): Promise<ServerIdentityAnswer> {
  const hide = (text: string) => {
    let password: string;
    try {
      password = decodeURIComponent(new URL(connectionString).password);
    } catch {
      password = '';
    }
    return password ? text.replaceAll(password, '***') : text;
  };
  let client: import('pg').Client;
  try {
    client = new (loadPg(rootDir).Client)({ connectionString, connectionTimeoutMillis: 5_000, statement_timeout: 5_000 });
  } catch (error) {
    return { ok: false, reason: hide((error as Error).message.split(/\r?\n/)[0] ?? 'no details') };
  }
  try {
    await client.connect();
    const row = (await client.query<{ identity: string | null }>(SERVER_IDENTITY_SQL)).rows[0];
    const identity = parseServerIdentity(row?.identity ?? '');
    return identity ? { ok: true, identity } : { ok: false, reason: 'the server did not answer with its identity' };
  } catch (error) {
    return { ok: false, reason: hide((error as Error).message.split(/\r?\n/)[0] || 'no details') };
  } finally {
    await client.end().catch(() => undefined);
  }
}

/**
 * How the backup is taken, in plain words ("through the database container started by another Soldeck folder
 * (...)"), when it is not the usual way (this checkout's own container, or your own PostgreSQL); else undefined.
 */
export function backupRouteNote(route: BackupPlan['route']): string | undefined {
  return route.kind === 'shared' ? sharedContainerLabel(route.container) : undefined;
}

export interface WrittenBackup {
  file: string;
  size: number;
  seconds: number;
  plan: BackupPlan;
  /** Something to know about a backup that worked (the folder's privacy could not be told). */
  warning?: string;
}

/**
 * Writes one backup into `dir` (default `backups/`), named for its kind. The folder is made private first
 * (backup-files.ts). The dump goes to `<file>.<pid>.partial`, is checked not to be empty, and is renamed to
 * its name only then. Throws BackupFailed and leaves no partial file.
 */
export async function writeBackup(input: {
  rootDir: string; env: Env; naming: BackupNaming; now?: Date; dir?: string; deps?: BackupDeps; plan?: BackupPlan; signal?: AbortSignal;
}): Promise<WrittenBackup> {
  input.signal?.throwIfAborted();
  const deps = input.deps ?? systemBackupDeps();
  const plan = input.plan ?? await planBackup(input.rootDir, input.env, deps);
  input.signal?.throwIfAborted();
  const dir = input.dir ?? backupDirectory(input.rootDir);
  let warning: string | undefined;
  try {
    warning = (await ensurePrivateBackupFolder(dir, deps.privacy)).warning;
  } catch (error) {
    if (error instanceof BackupFolderError) throw new BackupFailed(error.message, error.fix);
    throw error;
  }
  input.signal?.throwIfAborted();
  const file = join(dir, backupFileName(plan.target.database, input.now ?? new Date(), input.naming));
  const partial = partialName(file);
  const command = dumpCommand({
    composeDb: plan.route.kind === 'container', rootDir: input.rootDir, target: plan.target, file: partial,
    ...(plan.route.kind === 'shared' ? { execContainer: plan.route.container.id } : {}),
  });
  const started = Date.now();
  try {
    const said = input.signal
      ? await deps.runDump(plan.program, command, partial, input.rootDir, { signal: input.signal })
      : await deps.runDump(plan.program, command, partial, input.rootDir);
    input.signal?.throwIfAborted();
    let size = 0;
    try {
      size = statSync(partial).size;
    } catch {
      size = 0;
    }
    if (size === 0) throw new BackupFailed(`pg_dump wrote nothing.${said ? ` It said: ${said}` : ''}`);
    makeFilePrivate(partial);
    renameSync(partial, file);
    writeInstallNote(dir, plan.target.database, input.naming.installId);
    return { file, size, seconds: (Date.now() - started) / 1000, plan, ...(warning ? { warning } : {}) };
  } catch (error) {
    rmSync(partial, { force: true });
    if (input.signal?.aborted) throw error;
    if (error instanceof BackupFailed) throw error;
    throw new BackupFailed((error as Error).message);
  }
}

/**
 * The longest a dump may take. Soldeck's database is small (megabytes), so a dump that runs this long is stuck
 * (a Docker Desktop that hangs, a lock pg_dump waits for): it is stopped and the backup fails with that reason,
 * instead of a start that waits for ever with nothing on screen.
 */
export const DUMP_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Runs pg_dump (directly or through `docker compose exec`); the dump goes to `out`. Resolves with the last lines
 * pg_dump printed; rejects (never throws out of the process) when it cannot run, exits with an error, the file
 * cannot be written (disk full, access denied, a file another program holds) or it runs longer than `timeoutMs`.
 * In the last two cases the dump is stopped.
 */
export function runDump(
  executable: string, dump: DumpCommand, out: string, rootDir: string, options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<string> {
  if (options.signal?.aborted) {
    return Promise.reject(options.signal.reason ?? new DOMException('Backup cancelled', 'AbortError'));
  }
  const viaShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(executable);
  const timeoutMs = options.timeoutMs ?? DUMP_TIMEOUT_MS;
  const label = dump.program === 'docker' ? 'pg_dump in the database container' : 'pg_dump';
  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (error: Error | null, said = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      if (error) reject(error); else resolve(said);
    };
    const child = spawn(viaShell ? `"${executable}"` : executable, dump.args.map(arg => viaShell && /\s/.test(arg) ? `"${arg}"` : arg), {
      cwd: rootDir, env: { ...process.env, ...dump.env }, stdio: ['ignore', dump.stdoutToFile ? 'pipe' : 'ignore', 'pipe'],
      windowsHide: true, shell: viaShell,
    });
    const stop = () => {
      try {
        child.kill();
      } catch {
        // Already gone.
      }
    };
    const onAbort = () => {
      stop();
      const reason = options.signal?.reason;
      settle(reason instanceof Error ? reason : new DOMException('Backup cancelled', 'AbortError'));
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      stop();
      settle(new Error(`${label} did not finish within ${formatAge(timeoutMs)}, so it was stopped. Docker or the database may not be answering, `
        + 'or another session holds a lock on a table.'));
    }, timeoutMs);
    let errors = '';
    child.stderr!.on('data', chunk => { errors += String(chunk); });
    const sink = dump.stdoutToFile ? createWriteStream(out, { mode: 0o600 }) : null;
    if (sink) {
      // Without this handler a file that cannot be opened or written ends the whole process (the worker).
      sink.on('error', error => {
        stop();
        settle(new Error(`the backup file could not be written (${error.message})`));
      });
      child.stdout!.pipe(sink);
    }
    child.on('error', error => settle(new Error(`could not run ${dump.program}: ${error.message}`)));
    child.on('close', code => {
      const said = errors.trim().split(/\r?\n/).filter(Boolean).slice(-3).join(' ');
      const done = () => code === 0
        ? settle(null, said)
        : settle(new Error(`${label} exited with code ${code}.${said ? ` It said: ${said}` : ''}`));
      if (sink) sink.end(done); else done();
    });
  });
}

function loadPg(rootDir: string): typeof import('pg') {
  const required = createRequire(join(rootDir, 'packages/db/package.json'))('pg') as typeof import('pg') & { default?: typeof import('pg') };
  return required.default ?? required;
}

/** What the database looks like before migrations run (read-only, one short connection). */
export async function readSchemaState(connectionString: string, rootDir: string): Promise<SchemaState> {
  let client: import('pg').Client;
  try {
    client = new (loadPg(rootDir).Client)({ connectionString, connectionTimeoutMillis: 5_000, statement_timeout: 5_000 });
  } catch (error) {
    return { state: 'unreachable', reason: (error as Error).message };
  }
  try {
    await client.connect();
    const present = (await client.query<{ present: string | null }>("SELECT to_regclass('soldeck_migrations') AS present")).rows[0]?.present;
    if (!present) {
      const tables = (await client.query<{ n: number }>('SELECT count(*)::int AS n FROM pg_catalog.pg_tables WHERE schemaname = current_schema()')).rows[0]?.n ?? 0;
      return tables > 0 ? { state: 'not_soldeck', tables } : { state: 'empty' };
    }
    const version = (await client.query<{ v: number | null }>('SELECT max(version) AS v FROM soldeck_migrations')).rows[0]?.v ?? 0;
    return { state: 'version', version, installId: await installIdOf(client) };
  } catch (error) {
    const reason = (error as Error).message.split(/\r?\n/)[0] ?? 'no details';
    // Never the connection string or its password.
    let password: string;
    try {
      password = decodeURIComponent(new URL(connectionString).password);
    } catch {
      password = '';
    }
    return { state: 'unreachable', reason: password ? reason.replaceAll(password, '***') : reason };
  } finally {
    await client.end().catch(() => undefined);
  }
}

/** The install id stored in the database (`soldeck_install`), or null when that table is not there yet. */
async function installIdOf(client: import('pg').Client): Promise<string | null> {
  const { rows: [row] } = await client.query<{ id: string | null }>(
    "SELECT CASE WHEN to_regclass('soldeck_install') IS NULL THEN NULL ELSE (SELECT install_id::text FROM soldeck_install LIMIT 1) END AS id");
  return row?.id ?? null;
}

/**
 * The database's install id, read-only with one short connection; null when it cannot be read. Backups are named
 * with it, so a database set up again under the same name never has its backups pruned with the lost one's.
 */
export async function readInstallId(connectionString: string, rootDir: string): Promise<string | null> {
  let client: import('pg').Client;
  try {
    client = new (loadPg(rootDir).Client)({ connectionString, connectionTimeoutMillis: 5_000, statement_timeout: 5_000 });
  } catch {
    return null;
  }
  try {
    await client.connect();
    return await installIdOf(client);
  } catch {
    return null;
  } finally {
    await client.end().catch(() => undefined);
  }
}

export type MigrationBackupOutcome =
  | { outcome: 'taken'; backup: WrittenBackup; fromVersion: number; deleted: string[] }
  | { outcome: 'not_needed'; decision: Extract<MigrationBackupDecision, { take: false }> }
  | { outcome: 'failed'; fromVersion: number; error: BackupFailed };

/**
 * Before a start applies migrations: takes a backup when the schema will change (migrationBackupDecision).
 * The outcome of an attempt is recorded next to the backups (pnpm doctor and the Status page show it).
 * A failed backup is returned, not thrown: the caller must not migrate then (failedMigrationBackupLines).
 */
export async function backupBeforeMigration(input: {
  rootDir: string; env: Env; now?: () => Date; dir?: string; deps?: BackupDeps; readSchema?: (connectionString: string) => Promise<SchemaState>;
  /** Told right before the dump starts, so a start does not sit silent while it runs. */
  announce?: (line: string) => void;
  /**
   * The start of a new version after an update from the app: the name of the backup the update took once the old
   * web app and worker had stopped, which is the backup before this upgrade whatever its age, and the only one
   * (null: the update took none, so a backup is taken here when one is needed).
   */
  updateBackup?: string | null;
}): Promise<MigrationBackupOutcome> {
  const now = input.now ?? (() => new Date());
  const connectionString = databaseUrlFromEnv(input.env);
  const schema = await (input.readSchema ?? (url => readSchemaState(url, input.rootDir)))(connectionString);
  const decision = migrationBackupDecision(schema, DATABASE_SCHEMA_VERSION, input.env);
  if (!decision.take) return { outcome: 'not_needed', decision };
  const installId = schema.state === 'version' ? schema.installId ?? null : null;
  const dir = input.dir ?? backupDirectory(input.rootDir);
  let database = 'database';
  try {
    database = databaseTarget(connectionString).database;
  } catch {
    // planBackup reports it.
  }
  // A start retried within minutes (an upgrade that failed) takes no second backup of the same version.
  let existing: ReturnType<typeof listBackups>;
  try {
    existing = listBackups(dir, database);
  } catch {
    existing = [];
  }
  if (input.updateBackup !== undefined) {
    const own = input.updateBackup === null ? undefined : existing.find(f => f.name === input.updateBackup && f.kind === 'pre-migration'
      && f.schemaVersion === decision.fromVersion && (!backupInstallTag(installId) || f.install === backupInstallTag(installId)));
    if (own) {
      return {
        outcome: 'not_needed',
        decision: {
          take: false, why: 'recent',
          detail: `backups/${own.name} was taken by the update, after the previous version stopped, at the same schema version (${decision.fromVersion}), so no second backup is taken`,
        },
      };
    }
  } else {
    const recent = recentPreMigrationBackup(existing, backupInstallTag(installId), decision.fromVersion, now());
    if (recent) {
      return {
        outcome: 'not_needed',
        decision: {
          take: false, why: 'recent',
          detail: `backups/${recent.name} was taken ${formatAge(now().getTime() - recent.takenAt.getTime())} ago at the same schema version (${decision.fromVersion}), so no second backup is taken`,
        },
      };
    }
  }
  input.announce?.(`Backing up the database before upgrading its schema from version ${decision.fromVersion} to ${DATABASE_SCHEMA_VERSION}...`);
  try {
    const backup = await writeBackup({
      rootDir: input.rootDir, env: input.env, naming: { kind: 'pre-migration', schemaVersion: decision.fromVersion, installId }, now: now(), dir, deps: input.deps,
    });
    const via = backupRouteNote(backup.plan.route);
    recordAttempt(dir, database, {
      kind: 'pre-migration', at: now().toISOString(), ok: true, file: backup.file.replace(/^.*[\\/]/, ''), ...(backup.warning ? { warning: backup.warning } : {}),
      ...(via ? { via } : {}),
    });
    return { outcome: 'taken', backup, fromVersion: decision.fromVersion, deleted: pruneBackups(dir, database, now(), installId) };
  } catch (error) {
    const failed = error instanceof BackupFailed ? error : new BackupFailed((error as Error).message);
    recordAttempt(dir, database, { kind: 'pre-migration', at: now().toISOString(), ok: false, reason: failed.message, fix: failed.fix });
    return { outcome: 'failed', fromVersion: decision.fromVersion, error: failed };
  }
}

/** Never lets the record stop a backup or a start: a folder that cannot be written shows up in the backup itself. */
function recordAttempt(dir: string, database: string, attempt: AutomaticAttempt) {
  try {
    writeLastAttempt(dir, database, attempt);
  } catch {
    // Nothing more to do.
  }
}

/** What a start prints when the backup before a schema upgrade failed: the reason, the fix and how to go on without it. */
export function failedMigrationBackupLines(outcome: Extract<MigrationBackupOutcome, { outcome: 'failed' }>, program: string): string[] {
  return [
    `Soldeck did not start: it backs up its database before upgrading the schema (from version ${outcome.fromVersion} to ${DATABASE_SCHEMA_VERSION}), and that backup failed.`,
    `  Reason: ${outcome.error.message}`,
    ...(outcome.error.fix.length ? ['  To fix it:', ...outcome.error.fix.map(step => `    ${step}`)] : []),
    `  Then run ${program} again. Nothing was changed: the database is still at schema version ${outcome.fromVersion}.`,
    `  To start without this backup (only when you have another backup or accept the risk), set ${SKIP_BACKUP_SETTING}=1 for one start:`,
    `    PowerShell: $env:${SKIP_BACKUP_SETTING}=1; ${program}; Remove-Item Env:${SKIP_BACKUP_SETTING}`,
    `    bash:       ${SKIP_BACKUP_SETTING}=1 ${program}`,
    '  See docs/backup-and-restore.md.',
  ];
}

/** The lines a start prints for the outcome that went well. */
export function migrationBackupLines(outcome: Exclude<MigrationBackupOutcome, { outcome: 'failed' }>, rootDir: string): string[] {
  if (outcome.outcome === 'taken') {
    const shown = outcome.backup.file.startsWith(rootDir) ? outcome.backup.file.slice(rootDir.length).replace(/^[\\/]+/, '').replaceAll('\\', '/') : outcome.backup.file;
    const via = backupRouteNote(outcome.backup.plan.route);
    return [`Backed up the database before upgrading its schema from version ${outcome.fromVersion} to ${DATABASE_SCHEMA_VERSION}: ${shown} `
      + `(${formatSize(outcome.backup.size)}, ${outcome.backup.seconds.toFixed(1)} s)${via ? `, ${via}` : ''}.`,
    ...(outcome.backup.warning ? [`Warning: ${outcome.backup.warning}`] : [])];
  }
  const d = outcome.decision;
  if (d.why === 'off' || d.why === 'skip_requested') return [`Warning: no backup before the schema upgrade: ${d.detail}.`];
  if (d.why === 'recent') return [`No new backup before the schema upgrade: ${d.detail}.`];
  return [];
}
