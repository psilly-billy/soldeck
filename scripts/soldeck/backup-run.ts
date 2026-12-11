// Taking a backup of Soldeck's own database, for every caller: `pnpm backup` (by hand), `pnpm start` (before a
// schema upgrade) and the worker (daily). One route choice (backup-commands.ts `chooseBackupRoute`), one dump,
// one way of writing the file: under a temporary name, checked not to be empty, then renamed, so a failed run
// never leaves a file that looks like a backup. Read-only towards the database.
import { spawn } from 'node:child_process';
import { createWriteStream, renameSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { checkDatabaseUrlSetting, composeContainerState, findExecutable, usesComposeDatabase } from './local-tools';
import {
  backupFileName, backupInstallTag, chooseBackupRoute, formatSize, databaseTarget, dumpCommand, type BackupNaming, type BackupRoute, type ComposeContainerState,
  type DatabaseTarget, type DumpCommand,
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
  /** Runs the dump into `out`; resolves with the last lines pg_dump printed, rejects with the reason. */
  runDump(executable: string, dump: DumpCommand, out: string, rootDir: string): Promise<string>;
  privacy?: PrivacyCommands;
}

export const systemBackupDeps = (): BackupDeps => ({
  findExecutable: (name, env) => findExecutable(name, env),
  composeContainerState: (docker, rootDir) => composeContainerState(docker, rootDir),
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
  const docker = composeDb ? deps.findExecutable('docker', env) : null;
  const container = composeDb && docker ? await deps.composeContainerState(docker, rootDir) : null;
  const pgDump = deps.findExecutable('pg_dump', env);
  const route = chooseBackupRoute({ composeDb, target, container, pgDumpFound: !!pgDump });
  if (route.kind === 'refuse') throw new BackupFailed(route.message, route.fix);
  return { connectionString, target, route, program: route.kind === 'container' ? docker! : pgDump! };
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
  rootDir: string; env: Env; naming: BackupNaming; now?: Date; dir?: string; deps?: BackupDeps; plan?: BackupPlan;
}): Promise<WrittenBackup> {
  const deps = input.deps ?? systemBackupDeps();
  const plan = input.plan ?? await planBackup(input.rootDir, input.env, deps);
  const dir = input.dir ?? backupDirectory(input.rootDir);
  let warning: string | undefined;
  try {
    warning = (await ensurePrivateBackupFolder(dir, deps.privacy)).warning;
  } catch (error) {
    if (error instanceof BackupFolderError) throw new BackupFailed(error.message, error.fix);
    throw error;
  }
  const file = join(dir, backupFileName(plan.target.database, input.now ?? new Date(), input.naming));
  const partial = partialName(file);
  const inContainer = plan.route.kind === 'container';
  const command = dumpCommand({ composeDb: inContainer, rootDir: input.rootDir, target: plan.target, file: partial });
  const started = Date.now();
  try {
    const said = await deps.runDump(plan.program, command, partial, input.rootDir);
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
export function runDump(executable: string, dump: DumpCommand, out: string, rootDir: string, options: { timeoutMs?: number } = {}): Promise<string> {
  const viaShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(executable);
  const timeoutMs = options.timeoutMs ?? DUMP_TIMEOUT_MS;
  const label = dump.program === 'docker' ? 'pg_dump in the database container' : 'pg_dump';
  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (error: Error | null, said = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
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
    let password = '';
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
  let existing: ReturnType<typeof listBackups> = [];
  try {
    existing = listBackups(dir, database);
  } catch {
    existing = [];
  }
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
  input.announce?.(`Backing up the database before upgrading its schema from version ${decision.fromVersion} to ${DATABASE_SCHEMA_VERSION}...`);
  try {
    const backup = await writeBackup({
      rootDir: input.rootDir, env: input.env, naming: { kind: 'pre-migration', schemaVersion: decision.fromVersion, installId }, now: now(), dir, deps: input.deps,
    });
    recordAttempt(dir, database, {
      kind: 'pre-migration', at: now().toISOString(), ok: true, file: backup.file.replace(/^.*[\\/]/, ''), ...(backup.warning ? { warning: backup.warning } : {}),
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
    return [`Backed up the database before upgrading its schema from version ${outcome.fromVersion} to ${DATABASE_SCHEMA_VERSION}: ${shown} `
      + `(${formatSize(outcome.backup.size)}, ${outcome.backup.seconds.toFixed(1)} s).`,
    ...(outcome.backup.warning ? [`Warning: ${outcome.backup.warning}`] : [])];
  }
  const d = outcome.decision;
  if (d.why === 'off' || d.why === 'skip_requested') return [`Warning: no backup before the schema upgrade: ${d.detail}.`];
  if (d.why === 'recent') return [`No new backup before the schema upgrade: ${d.detail}.`];
  return [];
}
