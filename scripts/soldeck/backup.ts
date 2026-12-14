// pnpm backup — writes a backup of Soldeck's own database to backups/ (pg_dump, custom format). Read-only:
// it never changes the database. Prints the file, its size and how to restore it by hand.
// Run it before every upgrade (docs/upgrading.md). There is deliberately no restore command.
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { loadRootEnv } from './env.mjs';
import { describeDatabaseUrl, rootDirFrom } from './checks';
import { displayPath, formatSize, restoreInstructions } from './backup-commands';
import { BackupFailed, backupRouteNote, planBackup, readInstallId, systemBackupDeps, writeBackup } from './backup-run';

const USAGE = [
  'Usage: pnpm backup',
  '',
  '  Writes backups/soldeck-<database>-<date>-<time>[-install-<id>].dump of the database in DATABASE_URL',
  '  (or the bundled PostgreSQL container). Read-only. See docs/upgrading.md.',
].join('\n');

function fail(message: string, fix?: string[]): never {
  console.error(`Backup failed: ${message}`);
  for (const step of fix ?? []) console.error(`  ${step}`);
  process.exit(1);
}

const argv = process.argv.slice(2);
if (argv.includes('--help') || argv.includes('-h')) {
  console.log(USAGE);
  process.exit(0);
}
if (argv.length) {
  console.error(USAGE);
  process.exit(2);
}

const rootDir = rootDirFrom(import.meta.url);
const env = loadRootEnv(rootDir);
const deps = systemBackupDeps();
let written: Awaited<ReturnType<typeof writeBackup>>;
try {
  // The same route choice and the same writing as the automatic backups (backup-run.ts).
  const plan = await planBackup(rootDir, env, deps);
  if (plan.route.kind === 'host' && plan.route.why) console.log(`Note: ${plan.route.why}`);
  const how = plan.route.kind === 'container' ? " (this checkout's PostgreSQL container)" : plan.route.kind === 'shared' ? ` ${backupRouteNote(plan.route)}` : '';
  console.log(`Backing up ${describeDatabaseUrl(plan.connectionString)}${how}...`);
  // Named with the database's install id, so the backups of a database set up again under the same name are
  // told apart (backup-commands.ts). Without it (no install id yet) the name has none.
  const installId = await readInstallId(plan.connectionString, rootDir);
  written = await writeBackup({ rootDir, env, naming: { kind: 'manual', installId }, deps, plan });
} catch (error) {
  if (error instanceof BackupFailed) fail(error.message, error.fix);
  fail((error as Error).message);
}
const { file, size, plan } = written;
const { target, connectionString } = plan;
const inContainer = plan.route.kind === 'container';
const sharedContainer = plan.route.kind === 'shared' ? plan.route.container : null;

const shown = displayPath(rootDir, file);
const version = await schemaVersion(connectionString);
console.log(`\nBackup written: ${shown}`);
if (written.warning) console.log(`Warning: ${written.warning}`);
console.log(`Size: ${formatSize(size)}, took ${written.seconds.toFixed(1)} s${version === null ? '' : `, schema version ${version}`}.`);
if (version !== null) console.log(`Restore it with a Soldeck version that uses schema version ${version} (the one you have now), not an older one.`);
console.log('\nTo restore it later (this REPLACES the whole database): stop Soldeck, then run from this folder:');
if (sharedContainer) {
  // The container belongs to another folder, which may use the same database name: that Soldeck must be stopped too.
  console.log(`  (The database is in the container ${sharedContainer.name}${sharedContainer.folder ? `, started from ${sharedContainer.folder}` : ''}. `
    + 'Stop every Soldeck that uses this database first, also the one in that folder when it uses the same database name.)');
}
const viaDocker = inContainer || !!sharedContainer;
const shells: ('powershell' | 'posix')[] = !viaDocker ? ['posix'] : process.platform === 'win32' ? ['powershell', 'posix'] : ['posix'];
for (const shell of shells) {
  if (shells.length > 1) console.log(shell === 'powershell' ? '  In PowerShell:' : '  In bash (Git Bash):');
  const steps = restoreInstructions({ composeDb: inContainer, target, file: shown, shell, ...(sharedContainer ? { container: sharedContainer.name } : {}) });
  for (const line of steps) console.log(`    ${line}`);
}
console.log('If pg_restore reports an error, nothing was loaded: do not start Soldeck, fix the cause and restore again.');
console.log('Then start Soldeck. A restored database counts as a copy: confirm with pnpm doctor --take-over');
console.log('(or the banner in Settings) that this install replaces the original. Details: docs/upgrading.md.');

async function schemaVersion(url: string): Promise<number | null> {
  try {
    const required = createRequire(join(rootDir, 'packages/db/package.json'))('pg') as typeof import('pg') & { default?: typeof import('pg') };
    const pg = required.default ?? required;
    const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3_000 });
    await client.connect();
    try {
      const { rows } = await client.query<{ v: number | null }>(
        "SELECT CASE WHEN to_regclass('soldeck_migrations') IS NULL THEN NULL ELSE (SELECT max(version) FROM soldeck_migrations) END AS v");
      return rows[0]?.v ?? null;
    } finally {
      await client.end();
    }
  } catch {
    return null;
  }
}
