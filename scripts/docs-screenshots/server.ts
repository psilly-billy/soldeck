// The Soldeck the screenshots are taken from: the web app and the worker in the fake cloud mode, as
// `pnpm start` runs them, on a port and with a database of their own. Modelled on the browser smoke
// test's server (tests/browser/serve.ts), which a script may not import.
//
// Never the Soldeck you use: port 3000 and the database `soldeck` are refused, the access key and the
// gcloud folder are empty folders of this run, the repo-root .env is left out, and nothing asks Google.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type pg from 'pg';
import { localDatabaseUrl } from '../../packages/db/src/local-database-url';
import { readEnvFile } from '../soldeck/env.mjs';

export const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** The port and database of the Soldeck people use day to day: refused here. */
const EVERYDAY_PORT = 3000;
const EVERYDAY_DATABASE = 'soldeck';

export interface ShotServerSettings {
  port: number;
  baseUrl: string;
  /** The database this run creates, uses and drops. */
  database: string;
  databaseUrl: string;
  /** The server's maintenance database (`postgres`), used only to create and drop the one above. */
  adminUrl: string;
  /** `dev` (default) or `start` (the production build: run `pnpm build` first). */
  server: 'dev' | 'start';
  /** Play a brand-new Google Cloud user (`SOLDECK_FAKE_NEW_ACCOUNT=true`): no billing at first, terms refused on the first API. */
  fakeNewAccount: boolean;
  /** Empty folders of this run: Soldeck's access key, and gcloud (the fake cloud needs no sign-in). */
  accessDir: string;
  gcloudDir: string;
}

/**
 * The settings: `port` and `database` as given, `server` from the command line (`--server start` serves
 * the production build), and the PostgreSQL server as for the tests (TEST_DATABASE_URL, else the bundled
 * one with SOLDECK_DB_PORT and SOLDECK_DB_PASSWORD from the environment or .env).
 */
export function shotServerSettings(
  port: number,
  database: string,
  server: string = 'dev',
  env: NodeJS.ProcessEnv = process.env,
  options: { fakeNewAccount?: boolean } = {},
): ShotServerSettings {
  if (port === EVERYDAY_PORT) throw new Error(`Port ${EVERYDAY_PORT} is where Soldeck runs day to day: the screenshots use another.`);
  if (database === EVERYDAY_DATABASE || database === 'postgres' || !/^[a-z_][a-z0-9_]{0,62}$/.test(database)) {
    throw new Error(`The screenshots create and drop their own database; "${database}" is not one they may use.`);
  }
  if (server !== 'dev' && server !== 'start') throw new Error(`--server must be "dev" or "start", not "${server}".`);
  const rootEnv = readEnvFile(path.join(ROOT_DIR, '.env'));
  const serverUrl = new URL(env.TEST_DATABASE_URL?.trim() || localDatabaseUrl({
    SOLDECK_DB_PORT: env.SOLDECK_DB_PORT ?? rootEnv.SOLDECK_DB_PORT,
    SOLDECK_DB_PASSWORD: env.SOLDECK_DB_PASSWORD ?? rootEnv.SOLDECK_DB_PASSWORD,
  }));
  const adminUrl = new URL(serverUrl.href);
  adminUrl.pathname = '/postgres';
  const databaseUrl = new URL(serverUrl.href);
  databaseUrl.pathname = `/${database}`;
  const scratch = path.join(os.tmpdir(), `soldeck-docs-screenshots-${port}`);
  return {
    port, baseUrl: `http://127.0.0.1:${port}`, database, databaseUrl: databaseUrl.href, adminUrl: adminUrl.href, server,
    fakeNewAccount: options.fakeNewAccount ?? false,
    accessDir: path.join(scratch, 'access'), gcloudDir: path.join(scratch, 'gcloud'),
  };
}

function pgModule(): typeof pg {
  const required = createRequire(path.join(ROOT_DIR, 'packages/db/package.json'))('pg') as typeof pg & { default?: typeof pg };
  return required.default ?? required;
}

async function withAdmin(settings: ShotServerSettings, sql: string[]): Promise<void> {
  const client = new (pgModule().Client)({ connectionString: settings.adminUrl, application_name: 'soldeck-docs-screenshots' });
  await client.connect();
  try {
    for (const statement of sql) await client.query(statement);
  } finally {
    await client.end();
  }
}

/**
 * The variables of the caller's environment passed on to Soldeck: what Node.js, Next.js and Windows need
 * to run (the search path, the system and temporary folders, the home folder). Compared without regard to
 * case, as Windows names them `Path`, `SystemRoot` and so on.
 */
const PASSED_VARIABLES = new Set([
  'path', 'pathext', 'systemroot', 'systemdrive', 'windir', 'comspec', 'temp', 'tmp', 'tmpdir', 'home', 'userprofile',
  'appdata', 'localappdata', 'programdata', 'programfiles', 'programfiles(x86)', 'commonprogramfiles', 'number_of_processors',
  'processor_architecture', 'os', 'lang', 'lc_all', 'display', 'wayland_display', 'xdg_runtime_dir', 'dbus_session_bus_address',
]);

export function passedEnvironment(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(Object.entries(env)
    .filter((entry): entry is [string, string] => entry[1] !== undefined && PASSED_VARIABLES.has(entry[0].toLowerCase())));
}

export function listening(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const socket = net.connect({ host: '127.0.0.1', port });
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', () => resolve(false));
  });
}

/** Stops a process with everything it started (on Windows, killing the wrapper alone would leave Next.js running). */
function stopTree(child: ChildProcess) {
  if (child.exitCode !== null || child.pid === undefined) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  else child.kill('SIGTERM');
}

export class ShotServer {
  private children: ChildProcess[] = [];
  /** Set once this run owns the port, the database and the folders: only then does stop() clean them up. */
  private started = false;
  /** The last lines Soldeck printed, to show when a step fails. */
  readonly log: string[] = [];

  constructor(readonly settings: ShotServerSettings) {}

  /** A fresh database and empty folders, then the web app and the worker. Resolves once the web app answers. */
  async start(): Promise<void> {
    const { settings } = this;
    if (await listening(settings.port)) throw new Error(`Port ${settings.port} is in use. Stop what listens there (an earlier run?) and try again.`);
    this.started = true;
    fs.rmSync(path.dirname(settings.accessDir), { recursive: true, force: true });
    fs.mkdirSync(settings.gcloudDir, { recursive: true });
    await withAdmin(settings, [`DROP DATABASE IF EXISTS "${settings.database}" WITH (FORCE)`, `CREATE DATABASE "${settings.database}"`]);

    const env: NodeJS.ProcessEnv = {
      // Only what Node.js and the operating system need: no other setting of your shell (a GitHub App,
      // a state bucket) reaches this Soldeck.
      ...passedEnvironment(process.env),
      NODE_ENV: settings.server === 'start' ? 'production' : 'development',
      SOLDECK_USE_FAKE_CLOUD: 'true',
      ...(settings.fakeNewAccount ? { SOLDECK_FAKE_NEW_ACCOUNT: 'true' } : {}),
      DATABASE_URL: settings.databaseUrl,
      SOLDECK_ACCESS_DIR: settings.accessDir,
      // SOLDECK_OPEN_BROWSER is left unset, so the "Link this browser" page shows its button as a desktop
      // install does. The script never presses it, and Soldeck opens no browser on its own.
      // A fresh database has nothing to back up, and the backup would write into the repo's backups folder.
      SOLDECK_AUTO_BACKUP: 'off',
      // Ask GitHub nothing during screenshot runs; the update screenshots supply their own demo release.
      SOLDECK_UPDATE_CHECK: 'off',
      GOOGLE_APPLICATION_CREDENTIALS: '',
      CLOUDSDK_CONFIG: settings.gcloudDir,
      GCE_METADATA_HOST: '127.0.0.1:9',
      NEXT_TELEMETRY_DISABLED: '1',
      // Your own settings in the repo-root .env (a GitHub App, for instance) stay out.
      SOLDECK_ROOT_ENV: 'off',
      // The times on the pages do not depend on the computer's time zone.
      TZ: 'UTC',
    };
    const guard = ['--import', pathToFileURL(path.join(ROOT_DIR, 'scripts', 'soldeck', 'parent-guard.mjs')).href];
    const keep = (chunk: Buffer) => {
      this.log.push(...chunk.toString().split('\n').filter(Boolean));
      this.log.splice(0, Math.max(0, this.log.length - 60));
    };
    this.children = [
      spawn(process.execPath, [...guard, path.join(ROOT_DIR, 'scripts', 'soldeck', 'next-dev.mjs'), settings.server, '--port', String(settings.port)], {
        cwd: path.join(ROOT_DIR, 'apps', 'web'), env, stdio: ['ignore', 'pipe', 'pipe'],
      }),
      spawn(process.execPath, [...guard, '--import', 'tsx', 'src/main.ts'], {
        cwd: path.join(ROOT_DIR, 'apps', 'worker'), env, stdio: ['ignore', 'pipe', 'pipe'],
      }),
    ];
    for (const child of this.children) {
      child.stdout?.on('data', keep);
      child.stderr?.on('data', keep);
    }

    const deadline = Date.now() + 5 * 60_000;
    while (Date.now() < deadline) {
      const stopped = this.children.find(child => child.exitCode !== null);
      if (stopped) throw new Error(`Soldeck stopped while starting (exit code ${stopped.exitCode}).`);
      try {
        // Answers 401 until a request carries the access key: enough to know the server is up.
        await fetch(`${settings.baseUrl}/api/health`);
        return;
      } catch {
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
    }
    throw new Error(`Soldeck did not answer on ${settings.baseUrl} within five minutes.`);
  }

  /** Stops Soldeck, drops the database and removes the folders of this run. */
  async stop(): Promise<void> {
    const { settings } = this;
    if (!this.started) return;
    // Once only, also when Ctrl+C comes while a stop is already under way.
    this.started = false;
    for (const child of this.children) stopTree(child);
    for (let attempt = 0; attempt < 30 && await listening(settings.port); attempt++) await new Promise(resolve => setTimeout(resolve, 500));
    await withAdmin(settings, [`DROP DATABASE IF EXISTS "${settings.database}" WITH (FORCE)`]);
    fs.rmSync(path.dirname(settings.accessDir), { recursive: true, force: true });
  }
}
