// pnpm backup — writes a backup of Soldeck's own database to backups/ (pg_dump, custom format). Read-only:
// it never changes the database. Prints the file, its size and how to restore it by hand.
// Run it before every upgrade (docs/upgrading.md). There is deliberately no restore command.
import { spawn } from 'node:child_process';
import { createWriteStream, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { loadRootEnv } from './env.mjs';
import { describeDatabaseUrl, findExecutable, rootDirFrom, runCommand, usesComposeDatabase } from './checks';
import {
  backupPath, COMPOSE_SERVICE, databaseTarget, displayPath, dumpCommand, formatSize, restoreInstructions, type DatabaseTarget, type DumpCommand,
} from './backup-commands';
import { databaseUrlFromEnv } from '../../packages/db/src/local-database-url';

const USAGE = [
  'Usage: pnpm backup',
  '',
  '  Writes backups/soldeck-<database>-<date>-<time>.dump of the database in DATABASE_URL',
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
const connectionString = databaseUrlFromEnv(env);
const composeDb = usesComposeDatabase(env);
let target: DatabaseTarget;
try {
  target = databaseTarget(connectionString);
} catch (error) {
  fail((error as Error).message, ['Fix DATABASE_URL in .env, or remove it to use the bundled database.']);
}
const file = backupPath(rootDir, target.database, new Date());
// Written under a temporary name first, so a failed run never leaves a file that looks like a backup.
const partial = `${file}.partial`;
const command = dumpCommand({ composeDb, rootDir, target, file: partial });

let program: string;
if (composeDb) {
  const docker = findExecutable('docker', env);
  if (!docker) fail('Docker was not found, and the database runs in Docker.', ['Install Docker, or set DATABASE_URL to your own PostgreSQL.']);
  // One call answers both "is Docker running" and "is this checkout's database container running".
  // A busy Docker Desktop can take well over 15 s to answer, so wait longer than the doctor checks do.
  const running = await runCommand(docker, ['compose', '--project-directory', rootDir, 'ps', '--status', 'running', '-q', COMPOSE_SERVICE], 90_000);
  if (!running.ok) {
    const said = running.timedOut ? 'it did not answer within 90 seconds' : (running.stderr.split(/\r?\n/)[0] || 'no details');
    fail(`Docker did not answer (${said}). Is Docker running?`, ['Start Docker Desktop (or the Docker service), then run pnpm backup again.']);
  }
  if (!running.stdout) {
    fail('the Soldeck database container is not running.', ['Start it with pnpm setup:local (or docker compose up -d --wait), then run pnpm backup again.']);
  }
  program = docker;
} else {
  const pgDump = findExecutable('pg_dump', env);
  if (!pgDump) {
    fail(`pg_dump was not found. Your DATABASE_URL points at your own PostgreSQL (${describeDatabaseUrl(connectionString)}), so pnpm backup needs the PostgreSQL client tools on this machine.`,
      ['Install them in the same major version as the server, or newer (for example `winget install PostgreSQL.PostgreSQL`, `brew install libpq`, `apt install postgresql-client`), then run pnpm backup again.']);
  }
  program = pgDump;
}

console.log(`Backing up ${describeDatabaseUrl(connectionString)}${composeDb ? ' (the bundled PostgreSQL container)' : ''}...`);
mkdirSync(dirname(file), { recursive: true });
const started = Date.now();
const stderr = await runDump(program, command, partial).catch((error: Error) => {
  rmSync(partial, { force: true });
  fail(error.message);
});
const size = statSync(partial).size;
if (size === 0) {
  rmSync(partial, { force: true });
  fail(`pg_dump wrote nothing.${stderr ? ` It said: ${stderr}` : ''}`);
}
renameSync(partial, file);

const shown = displayPath(rootDir, file);
const version = await schemaVersion(connectionString);
console.log(`\nBackup written: ${shown}`);
console.log(`Size: ${formatSize(size)}, took ${((Date.now() - started) / 1000).toFixed(1)} s${version === null ? '' : `, schema version ${version}`}.`);
if (version !== null) console.log(`Restore it with a Soldeck version that uses schema version ${version} (the one you have now), not an older one.`);
console.log('\nTo restore it later (this REPLACES the whole database): stop Soldeck, then run from this folder:');
const shells: ('powershell' | 'posix')[] = !composeDb ? ['posix'] : process.platform === 'win32' ? ['powershell', 'posix'] : ['posix'];
for (const shell of shells) {
  if (shells.length > 1) console.log(shell === 'powershell' ? '  In PowerShell:' : '  In bash (Git Bash):');
  for (const line of restoreInstructions({ composeDb, target, file: shown, shell })) console.log(`    ${line}`);
}
console.log('If pg_restore reports an error, nothing was loaded: do not start Soldeck, fix the cause and restore again.');
console.log('Then start Soldeck. A restored database counts as a copy: confirm with pnpm doctor --take-over');
console.log('(or the banner in Settings) that this install replaces the original. Details: docs/upgrading.md.');

function runDump(executable: string, dump: DumpCommand, out: string): Promise<string> {
  const viaShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(executable);
  return new Promise((resolve, reject) => {
    const child = spawn(viaShell ? `"${executable}"` : executable, dump.args.map(arg => viaShell && /\s/.test(arg) ? `"${arg}"` : arg), {
      cwd: rootDir, env: { ...process.env, ...dump.env }, stdio: ['ignore', dump.stdoutToFile ? 'pipe' : 'ignore', 'pipe'],
      windowsHide: true, shell: viaShell,
    });
    let errors = '';
    child.stderr!.on('data', chunk => { errors += String(chunk); });
    const sink = dump.stdoutToFile ? createWriteStream(out) : null;
    if (sink) child.stdout!.pipe(sink);
    child.on('error', error => reject(new Error(`could not run ${dump.program}: ${error.message}`)));
    child.on('close', code => {
      const said = errors.trim().split(/\r?\n/).filter(Boolean).slice(-3).join(' ');
      const done = () => code === 0
        ? resolve(said)
        : reject(new Error(`${dump.program === 'docker' ? 'pg_dump in the database container' : 'pg_dump'} exited with code ${code}.${said ? ` It said: ${said}` : ''}`));
      if (sink) sink.end(done); else done();
    });
  });
}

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
