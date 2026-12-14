// The backups folder (`backups/` in the Soldeck folder): which backups of a database are there, the record of
// the last automatic attempt, deleting old automatic backups, and keeping the folder private. Files only (no
// database, no Docker), so the web app's Status page can read it too. The rules: backup-policy.ts.
import { chmodSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BACKUP_DIR, backupInstallTag, databaseTarget, parseBackupFileName, safeDatabaseName, type BackupFileInfo } from './backup-commands';
import {
  autoBackupEnabled, backupStatusReport, backupsToDelete, isFutureDated, newestOwnBackup, ownBackups, type AutomaticAttempt,
  type BackupStatusReport, type OtherInstallBackups,
} from './backup-policy';
import { databaseUrlFromEnv } from '../../packages/db/src/local-database-url';
import { makePathPrivate, PathNotPrivateError, systemPrivacyCommands, type PrivacyCommands } from './private-path';

export function backupDirectory(rootDir: string): string {
  return join(rootDir, BACKUP_DIR);
}

/** The backups of one database in the folder, newest first, with their sizes. A missing folder has none. */
export function listBackups(dir: string, database: string): (BackupFileInfo & { size: number })[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const found: (BackupFileInfo & { size: number })[] = [];
  for (const name of names) {
    const info = parseBackupFileName(name, database);
    if (!info) continue;
    try {
      const stat = statSync(join(dir, name));
      // An empty file is not a backup (pg_dump never writes one: Soldeck checks that before naming it).
      if (stat.isFile() && stat.size > 0) found.push({ ...info, size: stat.size });
    } catch {
      // Deleted while we looked.
    }
  }
  return found.sort((a, b) => b.takenAt.getTime() - a.takenAt.getTime() || b.name.localeCompare(a.name));
}

/** `.soldeck-<database>-automatic.json`: starts with a dot and does not end in .dump, so it never looks like a backup. */
export function attemptFile(dir: string, database: string): string {
  return join(dir, `.soldeck-${safeDatabaseName(database)}-automatic.json`);
}

export function readLastAttempt(dir: string, database: string): AutomaticAttempt | null {
  try {
    const value = JSON.parse(readFileSync(attemptFile(dir, database), 'utf8')) as Partial<AutomaticAttempt>;
    if ((value.kind !== 'daily' && value.kind !== 'pre-migration') || typeof value.at !== 'string' || typeof value.ok !== 'boolean') return null;
    return {
      kind: value.kind, at: value.at, ok: value.ok,
      ...(typeof value.file === 'string' ? { file: value.file } : {}),
      ...(typeof value.reason === 'string' ? { reason: value.reason } : {}),
      ...(Array.isArray(value.fix) ? { fix: value.fix.filter((s): s is string => typeof s === 'string') } : {}),
      ...(typeof value.warning === 'string' ? { warning: value.warning } : {}),
      ...(typeof value.via === 'string' ? { via: value.via } : {}),
    };
  } catch {
    return null;
  }
}

/** Whole or not at all: written under a temporary name, then renamed. */
export function writeLastAttempt(dir: string, database: string, attempt: AutomaticAttempt): void {
  const file = attemptFile(dir, database);
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(attempt, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, file);
}

/**
 * `.soldeck-<database>-install.json`: the install id (its first 8 characters) of the database the last backup
 * read. pnpm doctor and the Status page read no database for the backup line, so they tell this install's
 * backups from an earlier database's by it. The worker writes it at each hourly look.
 */
export function installNoteFile(dir: string, database: string): string {
  return join(dir, `.soldeck-${safeDatabaseName(database)}-install.json`);
}

export function readInstallNote(dir: string, database: string): string | null {
  try {
    const value = JSON.parse(readFileSync(installNoteFile(dir, database), 'utf8')) as { install?: unknown };
    return typeof value.install === 'string' ? backupInstallTag(value.install) : null;
  } catch {
    return null;
  }
}

/**
 * Writes the note when the install id is known and differs from the one noted, into an existing folder only
 * (the folder is created, and made private, by the first backup). Never throws.
 */
export function writeInstallNote(dir: string, database: string, installId: string | null | undefined): void {
  const install = backupInstallTag(installId);
  if (!install || readInstallNote(dir, database) === install) return;
  try {
    const file = installNoteFile(dir, database);
    const temporary = `${file}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify({ install }, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, file);
  } catch {
    // Only the status line uses it; the next look writes it again.
  }
}

/** `<backup>.<pid>.partial`: what a backup is written to before it gets its name. */
export function partialName(file: string): string {
  return `${file}.${process.pid}.partial`;
}

/** A `.partial` file this old was left by a run that was killed: no backup takes this long. */
export const STALE_PARTIAL_MS = 6 * 60 * 60 * 1000;

/**
 * After an automatic backup: deletes the daily and pre-migration backups of install `install` beyond the ones
 * kept (backupsToDelete), and `.partial` files of this database that a killed run left behind. Never a backup
 * `pnpm backup` wrote, another install's, or one with no install id in its name. Returns the names deleted.
 */
export function pruneBackups(dir: string, database: string, now: Date, install: string | null): string[] {
  const deleted: string[] = [];
  for (const name of backupsToDelete(listBackups(dir, database), backupInstallTag(install), now)) {
    try {
      rmSync(join(dir, name), { force: true });
      deleted.push(name);
    } catch {
      // Left for the next run.
    }
  }
  const prefix = `soldeck-${safeDatabaseName(database)}-`;
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    names = [];
  }
  for (const name of names) {
    if (!name.startsWith(prefix) || !name.endsWith('.partial')) continue;
    try {
      if (now.getTime() - statSync(join(dir, name)).mtimeMs > STALE_PARTIAL_MS) {
        rmSync(join(dir, name), { force: true });
        deleted.push(name);
      }
    } catch {
      // Gone already.
    }
  }
  return deleted;
}

// The privacy steps are shared with the root .env (private-path.ts); re-exported for the callers of this file.
export { systemPrivacyCommands, windowsSystemProgram, type PrivacyCommands } from './private-path';

export class BackupFolderError extends Error {
  constructor(message: string, readonly fix: string[]) {
    super(message);
    this.name = 'BackupFolderError';
  }
}

/**
 * Makes the backups folder readable by this user only, the way the access key folder is kept private
 * (packages/core/src/local-access-key.ts), and refuses to write a backup into it when others are known to be
 * able to read it:
 * - macOS/Linux: created with mode 0700; a folder that other users can open is changed to 0700, and refused
 *   when it stays open.
 * - Windows: the access key relies on the user profile's protection, but `backups/` is in the Soldeck folder,
 *   which often inherits "Users: read" (a checkout on a second drive, for example). So the folder gets its own
 *   access list: this user, the folder's owner, SYSTEM and Administrators, nothing inherited
 *   (`icacls /inheritance:r /grant:r`), which also applies to the files already in it. Then it is checked again
 *   by security id, and refused when someone else can still read it (private-path.ts).
 * When who can read it cannot be told at all (a drive without access lists or modes: exFAT, FAT32, some network
 * shares), the backup is still written, with a warning: refusing would stop every backup and every start that
 * upgrades the schema, and the fix shown (Properties, Security) does not exist on such a drive.
 */
export async function ensurePrivateBackupFolder(dir: string, commands: PrivacyCommands = systemPrivacyCommands()): Promise<{ warning?: string }> {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch (error) {
    throw new BackupFolderError(`the backups folder ${dir} could not be created (${(error as Error).message})`, ['Check that the Soldeck folder is writable']);
  }
  try {
    await makePathPrivate(dir, { directory: true }, commands);
    return {};
  } catch (error) {
    if (error instanceof PathNotPrivateError && error.kind === 'cannot_tell') {
      return {
        warning: `Soldeck could not tell who can read the backups folder (${error.detail}). On a drive without access control (exFAT, FAT32, `
          + 'some network shares) anyone who can use the drive can read the backups: keep the Soldeck folder on your system drive or in your user folder.',
      };
    }
    throw new BackupFolderError(`the backups folder ${dir} is readable by other users of this computer and Soldeck could not make it private (${(error as Error).message})`, commands.platform === 'win32'
      ? [`Make the folder readable by you only (Properties, Security), or move the Soldeck folder into your user folder`]
      : [`chmod 700 "${dir}"`]);
  }
}

/** POSIX: a backup file readable by this user only (the folder already is). No-op on Windows (the folder's list applies). */
export function makeFilePrivate(file: string, platform: NodeJS.Platform = process.platform): void {
  if (platform === 'win32') return;
  try {
    chmodSync(file, 0o600);
  } catch {
    // The folder is private; this is a second fence.
  }
}

/** For pnpm doctor and the Status page: the newest backup of the database Soldeck uses, and what to warn about. */
export function readBackupStatus(input: { rootDir: string; env: Record<string, string | undefined>; now?: Date; dir?: string }): BackupStatusReport {
  const dir = input.dir ?? backupDirectory(input.rootDir);
  const now = input.now ?? new Date();
  let database = 'database';
  try {
    database = databaseTarget(databaseUrlFromEnv(input.env)).database;
  } catch {
    // Not a valid address: no backup can be named after it either.
  }
  let newest: (BackupFileInfo & { size: number }) | null = null;
  let folderError: string | undefined;
  let otherInstalls: OtherInstallBackups[] = [];
  let futureDated: string[] = [];
  try {
    const all = listBackups(dir, database);
    const install = readInstallNote(dir, database);
    newest = newestOwnBackup(all, install, now);
    otherInstalls = otherInstallBackups(all, install);
    futureDated = ownBackups(all, install).filter(f => isFutureDated(f, now)).map(f => f.name);
  } catch (error) {
    folderError = (error as Error).message;
  }
  return backupStatusReport({
    enabled: autoBackupEnabled(input.env), newest, lastAttempt: readLastAttempt(dir, database), folderError, otherInstalls, futureDated, now,
  });
}

/** Backups named with another install id than `install`, per install, newest install first. */
export function otherInstallBackups(files: BackupFileInfo[], install: string | null): OtherInstallBackups[] {
  if (!install) return [];
  const byInstall = new Map<string, OtherInstallBackups>();
  for (const file of files) {
    if (!file.install || file.install === install) continue;
    const seen = byInstall.get(file.install);
    if (!seen) byInstall.set(file.install, { install: file.install, count: 1, newestAt: file.takenAt });
    else byInstall.set(file.install, { ...seen, count: seen.count + 1, newestAt: file.takenAt > seen.newestAt ? file.takenAt : seen.newestAt });
  }
  return [...byInstall.values()].sort((a, b) => b.newestAt.getTime() - a.newestAt.getTime());
}
