// The rules of Soldeck's automatic backups (docs/backup-and-restore.md), with no I/O so tests can check them
// directly and the web app can use them: the settings, when a backup is due, which old ones go, and what
// `pnpm doctor` and the Status page say about them. The files themselves: backup-files.ts and backup-run.ts.
import type { BackupFileInfo, BackupKind } from './backup-commands';

type Env = Record<string, string | undefined>;

/** `.env`: `SOLDECK_AUTO_BACKUP=off` turns the automatic backups off (daily and before a schema change). Default on. */
export const AUTO_BACKUP_SETTING = 'SOLDECK_AUTO_BACKUP';
/** For one start only: start without the backup before a schema change (when that backup cannot be taken). */
export const SKIP_BACKUP_SETTING = 'SOLDECK_SKIP_BACKUP';
/**
 * Set by `pnpm start` for the worker it starts: the backup before a schema change was already decided there
 * (taken, not needed, skipped or turned off), so the worker does not take a second one.
 */
export const MIGRATION_BACKUP_CHECKED_SETTING = 'SOLDECK_MIGRATION_BACKUP_CHECKED';

export const KEEP_DAILY = 7;
/** Backups before a schema upgrade are kept for this many schema versions (the newest ones). */
export const KEEP_PRE_MIGRATION = 5;
/**
 * A start that retries an upgrade within this time takes no second backup of the same schema version: the one
 * just taken holds the same database (the failed upgrade changed nothing, or the retry backs up what it left).
 */
export const RECENT_PRE_MIGRATION_MS = 10 * 60 * 1000;
/**
 * A backup whose name is dated more than this ahead of the clock (a wrong clock when it was taken, a copied or
 * renamed file) is not counted as the newest and never deleted: it would stop the daily backups until that date.
 */
export const FUTURE_TOLERANCE_MS = 60 * 60 * 1000;
export const DAY_MS = 24 * 60 * 60 * 1000;
/** The newest backup is older than this: doctor and the Status page warn. */
export const STALE_AFTER_MS = 2 * DAY_MS;
/** How often the worker looks whether a daily backup is due. */
export const DAILY_CHECK_INTERVAL_MS = 60 * 60 * 1000;
/** After a failed daily backup, the next try waits this long (one try per check, so once an hour). */
export const DAILY_RETRY_AFTER_MS = DAILY_CHECK_INTERVAL_MS;
/** The worker's first look, a little after it started, so it does not dump while the schema is being changed. */
export const FIRST_CHECK_DELAY_MS = 2 * 60 * 1000;

const OFF = new Set(['off', '0', 'false', 'no']);
const YES = new Set(['1', 'true', 'yes', 'on']);

/** Whether the automatic backups are on: anything but off/0/false/no (any case) is on. */
export function autoBackupEnabled(env: Env): boolean {
  return !OFF.has((env[AUTO_BACKUP_SETTING] ?? '').trim().toLowerCase());
}

export function skipBackupRequested(env: Env): boolean {
  return YES.has((env[SKIP_BACKUP_SETTING] ?? '').trim().toLowerCase());
}

/** What the database looks like before a start applies migrations. */
export type SchemaState =
  | { state: 'empty' }
  | { state: 'not_soldeck'; tables: number }
  /** `installId`: the database's install id, when its table is there. */
  | { state: 'version'; version: number; installId?: string | null }
  | { state: 'unreachable'; reason: string };

export type MigrationBackupDecision =
  | { take: true; fromVersion: number }
  | { take: false; why: 'empty' | 'current' | 'newer' | 'not_soldeck' | 'unreachable' | 'off' | 'skip_requested' | 'recent'; detail: string };

/**
 * Before a start that changes the schema: is a backup needed? Only when Soldeck's schema is there and older
 * than this checkout's. A new, empty database has nothing to lose; a current one is not changed; a newer one
 * or one Soldeck never set up is refused by the migration itself before anything changes; an unreachable one
 * cannot be migrated either (the web app and worker say why).
 */
export function migrationBackupDecision(schema: SchemaState, expectedVersion: number, env: Env): MigrationBackupDecision {
  if (schema.state === 'empty') return { take: false, why: 'empty', detail: 'the database is new and empty' };
  if (schema.state === 'not_soldeck') return { take: false, why: 'not_soldeck', detail: 'the database was never set up by Soldeck' };
  if (schema.state === 'unreachable') return { take: false, why: 'unreachable', detail: `the database could not be read (${schema.reason})` };
  if (schema.version === expectedVersion) return { take: false, why: 'current', detail: `the schema is current (version ${schema.version})` };
  if (schema.version > expectedVersion) return { take: false, why: 'newer', detail: `the schema (version ${schema.version}) is newer than this checkout` };
  if (!autoBackupEnabled(env)) {
    return { take: false, why: 'off', detail: `automatic backups are off (${AUTO_BACKUP_SETTING}=off), so the schema is upgraded from version ${schema.version} without a backup` };
  }
  if (skipBackupRequested(env)) {
    return { take: false, why: 'skip_requested', detail: `${SKIP_BACKUP_SETTING} is set, so the schema is upgraded from version ${schema.version} without a backup` };
  }
  return { take: true, fromVersion: schema.version };
}

/** What the last automatic attempt did. Kept in a file next to the backups, so it survives a lost database. */
export interface AutomaticAttempt {
  kind: 'daily' | 'pre-migration';
  /** ISO time. */
  at: string;
  ok: boolean;
  /** The file written (name only), when it worked. */
  file?: string;
  /** Why it failed, without secrets. */
  reason?: string;
  /** What to do about it. */
  fix?: string[];
  /** A backup that worked but with something to know (the folder's privacy could not be told). */
  warning?: string;
  /**
   * How a backup that worked was taken, in plain words, when it is not the usual way: through the database
   * container another Soldeck folder started (backup-run.ts `backupRouteNote`). Absent in older records.
   */
  via?: string;
}

/** A backup named for a time more than FUTURE_TOLERANCE_MS ahead of `now`. */
export function isFutureDated(file: Pick<BackupFileInfo, 'takenAt'>, now: Date): boolean {
  return file.takenAt.getTime() - now.getTime() > FUTURE_TOLERANCE_MS;
}

/**
 * The backups that count as this install's: those named with its install id, and those with no install id in
 * their name (taken before names carried one, or when it could not be read). With no known install id, all.
 * Another install's backups (a database that was lost and set up again under the same name) are not.
 */
export function ownBackups<T extends BackupFileInfo>(files: T[], install: string | null): T[] {
  return install ? files.filter(f => !f.install || f.install === install) : files;
}

/** The newest of this install's backups that is not dated in the future. */
export function newestOwnBackup<T extends BackupFileInfo>(files: T[], install: string | null, now: Date): T | null {
  return ownBackups(files, install).filter(f => !isFutureDated(f, now))
    .sort((a, b) => b.takenAt.getTime() - a.takenAt.getTime() || b.name.localeCompare(a.name))[0] ?? null;
}

/**
 * Before a schema upgrade: a backup of this install at the same schema version taken in the last
 * RECENT_PRE_MIGRATION_MS (a start that is retried), or null.
 */
export function recentPreMigrationBackup<T extends BackupFileInfo>(files: T[], install: string | null, version: number, now: Date): T | null {
  if (!install) return null;
  return files.find(f => f.kind === 'pre-migration' && f.install === install && f.schemaVersion === version
    && now.getTime() - f.takenAt.getTime() >= 0 && now.getTime() - f.takenAt.getTime() < RECENT_PRE_MIGRATION_MS) ?? null;
}

/**
 * Whether the worker takes a daily backup now: automatic backups are on, and the newest backup of this
 * install (any kind, `pnpm backup` included; `newestOwnBackup`) is a day old or older, or there is none. A
 * newest backup dated in the future does not count. After a failed attempt it waits `DAILY_RETRY_AFTER_MS`
 * before the next.
 */
export function dailyBackupDue(input: { enabled: boolean; newestAt: Date | null; lastAttempt: AutomaticAttempt | null; now: Date }): boolean {
  if (!input.enabled) return false;
  const now = input.now.getTime();
  const last = input.lastAttempt;
  if (last && !last.ok && last.kind === 'daily') {
    const at = Date.parse(last.at);
    if (Number.isFinite(at) && at <= now && now - at < DAILY_RETRY_AFTER_MS) return false;
  }
  if (!input.newestAt || isFutureDated({ takenAt: input.newestAt }, input.now)) return true;
  return now - input.newestAt.getTime() >= DAY_MS;
}

/**
 * Which backups to delete after an automatic one, among the automatic backups of install `install` only (named
 * with its id; backup-commands.ts). Never one `pnpm backup` wrote (manual), never another install's or one with
 * no install id in its name, never one dated in the future; with no known install id, none.
 * - daily: all but the newest `KEEP_DAILY`.
 * - before a schema upgrade: for each schema version the oldest (the database as it was before the first try)
 *   and the newest (the latest data at that version) are kept, for the newest `KEEP_PRE_MIGRATION` versions. So
 *   retries of an upgrade that fails never push out the backup of the version the older Soldeck can run.
 */
export function backupsToDelete(files: BackupFileInfo[], install: string | null, now: Date): string[] {
  if (!install) return [];
  const candidates = files.filter(f => f.install === install && !isFutureDated(f, now));
  const newestFirst = (kind: BackupKind) => candidates.filter(f => f.kind === kind)
    .sort((a, b) => b.takenAt.getTime() - a.takenAt.getTime() || b.name.localeCompare(a.name));
  const deleted = newestFirst('daily').slice(KEEP_DAILY).map(f => f.name);
  const byVersion = new Map<number, BackupFileInfo[]>();
  for (const file of newestFirst('pre-migration')) {
    const version = file.schemaVersion ?? -1;
    byVersion.set(version, [...(byVersion.get(version) ?? []), file]);
  }
  const versions = [...byVersion.keys()].sort((a, b) => b - a);
  versions.forEach((version, index) => {
    const group = byVersion.get(version)!; // newest first
    const keep = index < KEEP_PRE_MIGRATION ? new Set([group[0]!.name, group[group.length - 1]!.name]) : new Set<string>();
    for (const file of group) if (!keep.has(file.name)) deleted.push(file.name);
  });
  return deleted;
}

/** Backups in the folder of another install of the same database name (a database that was lost or replaced). */
export interface OtherInstallBackups {
  install: string;
  count: number;
  newestAt: Date;
}

export interface BackupStatusInput {
  enabled: boolean;
  /** The newest backup of this install (any kind) that is not dated in the future. */
  newest: (BackupFileInfo & { size: number }) | null;
  lastAttempt: AutomaticAttempt | null;
  /** The backups folder could not be read. */
  folderError?: string;
  /** Backups of other installs of this database name: kept, never deleted by Soldeck. */
  otherInstalls?: OtherInstallBackups[];
  /** Names of backups dated in the future. */
  futureDated?: string[];
  now: Date;
}

export interface BackupStatusReport {
  status: 'ok' | 'warn';
  enabled: boolean;
  newest: { file: string; kind: BackupKind; takenAt: string; ageMs: number; size: number; schemaVersion?: number } | null;
  lastAttempt: AutomaticAttempt | null;
  /** One line about the newest backup. */
  summary: string;
  /** Each a sentence; empty when all is well. */
  warnings: string[];
  /**
   * Plain notes that need nothing done and leave the status ok, each a sentence: backups of an
   * earlier database next to this database's own (after a restore, or a database set up again).
   * Optional, so a report from an older server still reads.
   */
  notes?: string[];
}

const KIND_LABEL: Record<BackupKind, string> = {
  manual: 'taken with pnpm backup', daily: 'daily automatic backup', 'pre-migration': 'automatic backup before a schema upgrade',
};

/** "2026-12-01 03:00" (local time, as in the backup names). */
function formatLocal(when: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())} ${pad(when.getHours())}:${pad(when.getMinutes())}`;
}

/** "3 hours", "2 days" */
export function formatAge(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  if (minutes < 1) return 'less than a minute';
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'}`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} hour${hours === 1 ? '' : 's'}`;
  const days = Math.floor(hours / 24);
  return `${days} day${days === 1 ? '' : 's'}`;
}

/** What `pnpm doctor` and the Status page say about backups. Pure. */
export function backupStatusReport(input: BackupStatusInput): BackupStatusReport {
  const warnings: string[] = [];
  const newest = input.newest && {
    file: `backups/${input.newest.name}`, kind: input.newest.kind, takenAt: input.newest.takenAt.toISOString(),
    ageMs: Math.max(0, input.now.getTime() - input.newest.takenAt.getTime()), size: input.newest.size,
    ...(input.newest.schemaVersion === undefined ? {} : { schemaVersion: input.newest.schemaVersion }),
  };
  const summary = newest
    ? `newest backup ${newest.file}, ${formatAge(newest.ageMs)} old (${KIND_LABEL[newest.kind]})`
    : 'no backup of this database yet';
  if (!input.enabled) {
    warnings.push(`Automatic backups are off (${AUTO_BACKUP_SETTING}=off in .env). Soldeck takes no daily backup and none before a schema upgrade; run pnpm backup yourself, or remove the setting.`);
  }
  if (input.folderError) warnings.push(`The backups folder could not be read: ${input.folderError}.`);
  if (newest && newest.ageMs > STALE_AFTER_MS) {
    warnings.push(`The newest backup is ${formatAge(newest.ageMs)} old.${input.enabled ? ' The worker takes one a day while it runs: check that it runs (pnpm start), or run pnpm backup.' : ' Run pnpm backup.'}`);
  }
  if (!newest && !input.folderError) {
    warnings.push(input.enabled
      ? 'Without a backup, a lost database cannot be brought back. The worker takes the first a few minutes after it starts; or run pnpm backup now.'
      : 'Without a backup, a lost database cannot be brought back. Run pnpm backup.');
  }
  const notes: string[] = [];
  for (const other of input.otherInstalls ?? []) {
    const held = `backups/ also holds ${other.count} backup${other.count === 1 ? '' : 's'} of an earlier database with the same name (install ${other.install}), `
      + `the newest from ${formatLocal(other.newestAt)}. Soldeck never deletes them.`;
    // Next to backups of this database they are a note (a restore leaves them, and nothing needs doing);
    // when they are the only backups, this database may be a lost one set up again: a warning.
    if (newest) notes.push(`${held} Delete them when you no longer need them.`);
    else warnings.push(`${held} If that database was lost, restore one of them (docs/backup-and-restore.md); otherwise delete them when you no longer need them.`);
  }
  for (const name of input.futureDated ?? []) {
    warnings.push(`backups/${name} is dated in the future: the computer's clock was wrong when it was taken, or the file was renamed. `
      + 'Soldeck does not count it as the newest backup and never deletes it; rename or delete it.');
  }
  const last = input.lastAttempt;
  if (last?.ok && last.via) {
    notes.push(`The last automatic backup was taken ${last.via}. It works only while that container runs.`);
  }
  if (last?.ok && last.warning) warnings.push(last.warning);
  if (last && !last.ok) {
    const what = last.kind === 'daily' ? 'The last automatic daily backup' : 'The last automatic backup before a schema upgrade';
    warnings.push(`${what} failed (${formatAge(Math.max(0, input.now.getTime() - Date.parse(last.at)))} ago): ${last.reason ?? 'no reason was recorded'}`
      + (last.fix?.length ? ` To fix: ${last.fix.join('; ')}.` : ''));
  }
  return { status: warnings.length ? 'warn' : 'ok', enabled: input.enabled, newest, lastAttempt: last, summary, warnings, notes };
}
