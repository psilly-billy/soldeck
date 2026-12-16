/**
 * Automatic backups of Soldeck's own database, taken by the worker (docs/backup-and-restore.md):
 *
 * - Before the worker upgrades the schema (`pnpm worker` on its own): the same backup `pnpm start` takes
 *   first. When `pnpm start` started this worker it already decided (SOLDECK_MIGRATION_BACKUP_CHECKED), so
 *   nothing is done twice. A failed backup stops the worker before it migrates.
 * - A daily backup while the worker runs: a few minutes after it starts, then every hour it looks whether the
 *   newest backup of this install is a day old (backup-policy.ts `dailyBackupDue`). At each look it reads the
 *   database's install id: backups are named with it, and old automatic backups are deleted after each one among
 *   this install's own only. `pnpm backup` files and an earlier database's backups (one that was lost and set up
 *   again under the same name has a new install id) are never deleted.
 *
 * A daily backup that fails is logged with its reason (`repeatedFailureLog`), recorded next to the backups for
 * pnpm doctor and the Status page, and tried again an hour later. It never stops the worker. It needs no
 * Google sign-in and is not paused when nobody is signed in: it reads only the local database.
 * The backup state lives in files next to the backups, not in the database, so it survives a lost database.
 */
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { loadRootEnv } from '../../../scripts/soldeck/env.mjs';
import { databaseTarget, formatSize } from '../../../scripts/soldeck/backup-commands';
import {
  backupDirectory, listBackups, pruneBackups, readLastAttempt, writeInstallNote, writeLastAttempt,
} from '../../../scripts/soldeck/backup-files';
import {
  autoBackupEnabled, dailyBackupDue, DAILY_CHECK_INTERVAL_MS, FIRST_CHECK_DELAY_MS, MIGRATION_BACKUP_CHECKED_SETTING, newestOwnBackup,
} from '../../../scripts/soldeck/backup-policy';
import {
  BackupFailed, backupBeforeMigration, backupRouteNote, failedMigrationBackupLines, migrationBackupLines, readInstallId, writeBackup, type BackupDeps,
} from '../../../scripts/soldeck/backup-run';
import { backupInstallTag } from '../../../scripts/soldeck/backup-commands';
import { databaseUrlFromEnv } from '../../../packages/db/src/local-database-url';
import { repeatedFailureLog } from './heartbeat';
import { unknownSettingLines } from '../../../scripts/soldeck/known-settings';

type Env = Record<string, string | undefined>;

/** The Soldeck folder (this file is apps/worker/src/automatic-backups.ts). */
export const SOLDECK_ROOT = fileURLToPath(new URL('../../..', import.meta.url));

export interface DailyBackupContext {
  rootDir: string;
  env: Env;
  dir: string;
  database: string;
  now: () => Date;
  deps?: BackupDeps;
  /** The database's install id (read-only); null when it cannot be read. */
  readInstallId: () => Promise<string | null>;
  log: (line: string) => void;
  failures: { failed(error: unknown): void; succeeded(): void };
  signal?: AbortSignal;
}

/**
 * One look: takes the daily backup when it is due. Returns what happened. Never throws: a failure is logged
 * (through `failures`) and recorded next to the backups.
 */
export async function dailyBackupTick(context: DailyBackupContext): Promise<'off' | 'not_due' | 'taken' | 'failed' | 'cancelled'> {
  if (context.signal?.aborted) return 'cancelled';
  const enabled = autoBackupEnabled(context.env);
  if (!enabled) return 'off';
  const now = context.now();
  const installId = await context.readInstallId().catch(() => null);
  if (context.signal?.aborted) return 'cancelled';
  // Kept current for pnpm doctor and the Status page, which tell this install's backups apart by it.
  writeInstallNote(context.dir, context.database, installId);
  let newestAt: Date | null;
  try {
    newestAt = newestOwnBackup(listBackups(context.dir, context.database), backupInstallTag(installId), now)?.takenAt ?? null;
  } catch {
    newestAt = null;
  }
  if (!dailyBackupDue({ enabled, newestAt, lastAttempt: readLastAttempt(context.dir, context.database), now })) return 'not_due';
  try {
    const backup = await writeBackup({
      rootDir: context.rootDir, env: context.env, naming: { kind: 'daily', installId }, now, dir: context.dir, deps: context.deps,
      ...(context.signal ? { signal: context.signal } : {}),
    });
    const name = backup.file.replace(/^.*[\\/]/, '');
    // Through another Soldeck folder's database container (docs/multiple-installs.md): said in the record and the log.
    const via = backupRouteNote(backup.plan.route);
    record(context, {
      kind: 'daily', at: context.now().toISOString(), ok: true, file: name, ...(backup.warning ? { warning: backup.warning } : {}), ...(via ? { via } : {}),
    });
    const deleted = pruneBackups(context.dir, context.database, context.now(), installId);
    context.failures.succeeded();
    context.log(`Daily backup written: backups/${name} (${formatSize(backup.size)}, ${backup.seconds.toFixed(1)} s)`
      + (via ? ` ${via}` : '')
      + (deleted.length ? `; deleted ${deleted.length} older automatic backup${deleted.length === 1 ? '' : 's'}` : ''));
    if (backup.warning) context.log(`Warning: ${backup.warning}`);
    return 'taken';
  } catch (error) {
    if (context.signal?.aborted) return 'cancelled';
    const failed = error instanceof BackupFailed ? error : new BackupFailed(error instanceof Error ? error.message : String(error));
    record(context, { kind: 'daily', at: context.now().toISOString(), ok: false, reason: failed.message, fix: failed.fix });
    context.failures.failed(failed);
    return 'failed';
  }
}

function record(context: DailyBackupContext, attempt: Parameters<typeof writeLastAttempt>[2]) {
  try {
    writeLastAttempt(context.dir, context.database, attempt);
  } catch {
    // The folder cannot be written: the next backup fails and says so.
  }
}

/**
 * The daily loop: first look `FIRST_CHECK_DELAY_MS` after the start, then every `DAILY_CHECK_INTERVAL_MS`,
 * until `signal` aborts. Its timers do not keep the process alive.
 */
export async function runDailyBackups(context: DailyBackupContext & {
  signal: AbortSignal;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  firstDelayMs?: number;
  intervalMs?: number;
}): Promise<void> {
  const sleep = context.sleep ?? ((ms, signal) => delay(ms, undefined, { signal, ref: false }));
  let wait = context.firstDelayMs ?? FIRST_CHECK_DELAY_MS;
  while (!context.signal.aborted) {
    try {
      await sleep(wait, context.signal);
    } catch {
      return;
    }
    if (context.signal.aborted) return;
    await dailyBackupTick(context);
    wait = context.intervalMs ?? DAILY_CHECK_INTERVAL_MS;
  }
}

/**
 * Called once by the worker before it applies migrations. Takes the backup before a schema upgrade when
 * `pnpm start` did not decide that already, and throws (so the worker stops before it migrates) when that
 * backup fails. Then starts the daily loop in the background, stopped by `signal`.
 */
export async function startAutomaticBackups(input: {
  signal: AbortSignal;
  env?: Env;
  rootDir?: string;
  log?: (line: string) => void;
  error?: (line: string) => void;
  deps?: BackupDeps;
  /** Tests: what the database's schema looks like (default: read it). */
  readSchema?: Parameters<typeof backupBeforeMigration>[0]['readSchema'];
  /** Tests: the database's install id (default: read it at each daily look). */
  readInstallId?: () => Promise<string | null>;
}): Promise<{ daily: Promise<void> }> {
  const rootDir = input.rootDir ?? SOLDECK_ROOT;
  const env = input.env ?? loadRootEnv(rootDir);
  const log = input.log ?? (line => console.log(line));
  const error = input.error ?? (line => console.error(line));
  // Started on its own, not by pnpm start (which already warned): a SOLDECK_* name Soldeck does not read has no
  // effect, such as a made-up name meant to stop the daily backup (the real one is SOLDECK_AUTO_BACKUP=off).
  if (env[MIGRATION_BACKUP_CHECKED_SETTING] !== '1') for (const line of unknownSettingLines(env)) error(line);
  if (env[MIGRATION_BACKUP_CHECKED_SETTING] !== '1') {
    const outcome = await backupBeforeMigration({ rootDir, env, deps: input.deps, readSchema: input.readSchema, announce: log });
    if (outcome.outcome === 'failed') {
      const lines = failedMigrationBackupLines(outcome, 'pnpm worker');
      for (const line of lines) error(line);
      throw new Error(lines[0]);
    }
    for (const line of migrationBackupLines(outcome, rootDir)) log(line);
  }
  const connectionString = databaseUrlFromEnv(env);
  let database: string;
  try {
    database = databaseTarget(connectionString).database;
  } catch {
    // Not a valid address: the worker stops at its first query anyway.
    return { daily: Promise.resolve() };
  }
  if (!autoBackupEnabled(env)) log('Automatic backups are off (SOLDECK_AUTO_BACKUP=off): the worker takes no daily backup.');
  const failures = repeatedFailureLog({
    failure: 'Daily backup of the database failed', recovered: 'Daily backup works again', connectionString, log: error,
  });
  const daily = runDailyBackups({
    rootDir, env, dir: backupDirectory(rootDir), database, now: () => new Date(), deps: input.deps, log, failures, signal: input.signal,
    readInstallId: input.readInstallId ?? (() => readInstallId(connectionString, rootDir)),
  });
  return { daily };
}
