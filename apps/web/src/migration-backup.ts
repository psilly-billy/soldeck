// The backup the web app takes before it upgrades the database's schema (docs/backup-and-restore.md).
//
// `pnpm start` takes it itself before it starts the web app and the worker, and tells them so
// (SOLDECK_MIGRATION_BACKUP_CHECKED=1). Every other way of running the web app (`pnpm dev`, the
// development server) takes it here, with the same rules, wording and skip flag
// (SOLDECK_SKIP_BACKUP=1): when the schema will change and the backup fails, the web app does not
// migrate. The worker does the same for `pnpm worker` (apps/worker/src/automatic-backups.ts).
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { MIGRATION_BACKUP_CHECKED_SETTING } from '../../../scripts/soldeck/backup-policy';
import {
  backupBeforeMigration, failedMigrationBackupLines, migrationBackupLines, type MigrationBackupOutcome,
} from '../../../scripts/soldeck/backup-run';

type Env = Record<string, string | undefined>;

/** The Soldeck folder: the web app runs in apps/web (pnpm start, pnpm dev); tests run in the folder itself. */
export function soldeckFolder(here: string = process.cwd()): string {
  for (const candidate of [here, resolve(here, '..', '..')]) {
    if (existsSync(join(candidate, 'pnpm-workspace.yaml'))) return candidate;
  }
  return here;
}

/** The backup before a schema upgrade failed, so the web app did not migrate. Its message is the whole explanation. */
export class MigrationBackupRefused extends Error {
  constructor(readonly lines: string[]) {
    super(lines.join('\n'));
    this.name = 'MigrationBackupRefused';
  }
}

export interface WebMigrationBackupInput {
  env?: Env;
  rootDir?: string;
  /** How the user runs this web app, for the "run it again" line. */
  program?: string;
  log?: (line: string) => void;
  error?: (line: string) => void;
  /** Tests: the backup step (default: the one `pnpm start` and the worker use). */
  backup?: (input: { rootDir: string; env: Env; announce?: (line: string) => void }) => Promise<MigrationBackupOutcome>;
}

// A refusal is kept for the life of the process (and across the development server's module reloads): every
// request asks for the runtime again, and the backup is not tried, nor its explanation printed, once per request.
// The explanation says to start the web app again once it is fixed.
const kept = globalThis as typeof globalThis & {
  __soldeckMigrationBackupRefused?: MigrationBackupRefused;
  __soldeckMigrationBackupForTests?: WebMigrationBackupInput['backup'];
};

/** Tests: replaces the backup step the web app's runtime uses (null restores the real one) and forgets a refusal. */
export function setWebMigrationBackupForTests(backup: WebMigrationBackupInput['backup'] | null): void {
  kept.__soldeckMigrationBackupForTests = backup ?? undefined;
  kept.__soldeckMigrationBackupRefused = undefined;
}

/**
 * Called by the web app right before it applies migrations. Does nothing when `pnpm start` already decided.
 * Otherwise takes the backup when the schema will change, and throws MigrationBackupRefused when that
 * backup failed: the caller must not migrate then. An unreadable database is left to the migration,
 * which fails on it with its own reason.
 */
export async function backupBeforeWebMigration(input: WebMigrationBackupInput = {}): Promise<void> {
  const env = input.env ?? process.env;
  if (env[MIGRATION_BACKUP_CHECKED_SETTING] === '1') return;
  if (kept.__soldeckMigrationBackupRefused) throw kept.__soldeckMigrationBackupRefused;
  const rootDir = input.rootDir ?? soldeckFolder();
  const program = input.program ?? (env.NODE_ENV === 'development' ? 'pnpm dev' : 'pnpm start');
  const log = input.log ?? (line => console.log(line));
  const error = input.error ?? (line => console.error(line));
  const backup = input.backup ?? kept.__soldeckMigrationBackupForTests ?? backupBeforeMigration;
  const outcome = await backup({ rootDir, env, announce: log });
  if (outcome.outcome === 'failed') {
    const lines = failedMigrationBackupLines(outcome, program);
    for (const line of lines) error(line);
    throw (kept.__soldeckMigrationBackupRefused = new MigrationBackupRefused(lines));
  }
  for (const line of migrationBackupLines(outcome, rootDir)) log(line);
}
