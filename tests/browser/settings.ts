// Where the browser smoke test runs Soldeck: its own web port, its own database and its own access key
// folder, never the ones of the Soldeck you use day to day. Read by the Playwright config, the server
// launcher and the test, so all three agree. No side effects here: Playwright loads this file in every
// process it starts.
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readEnvFile } from '../../scripts/soldeck/env.mjs';
import { localDatabaseUrl, parsePort } from '../../packages/db/src/local-database-url';

export const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** The port and database name of the Soldeck people use day to day: the smoke test refuses both. */
const EVERYDAY_PORT = 3000;
const EVERYDAY_DATABASE = 'soldeck';

export const DEFAULT_PORT = 3129;
export const DEFAULT_DATABASE = 'soldeck_browser_smoke';

export interface BrowserSmokeSettings {
  port: number;
  baseUrl: string;
  /** The throw-away database the smoke test creates, uses and drops. */
  database: string;
  /** Connection string for that database. */
  databaseUrl: string;
  /** The server's maintenance database (`postgres`), used only to create and drop the database above. */
  adminUrl: string;
  /** `start` serves the production build (CI builds it first); `dev` runs the development server. */
  server: 'dev' | 'start';
  /** A folder of its own for the access key, so the test never reads or changes yours. */
  accessDir: string;
  /** An empty gcloud folder: the fake cloud mode needs no Google sign-in, and must not find yours. */
  gcloudDir: string;
}

type Env = Record<string, string | undefined>;

/**
 * The settings from the environment:
 *
 *   SOLDECK_BROWSER_PORT      web port (default 3129; 3000 is refused)
 *   SOLDECK_BROWSER_DATABASE  database name (default soldeck_browser_smoke; "soldeck" is refused)
 *   SOLDECK_BROWSER_SERVER    dev (default) or start (needs `pnpm --filter @soldeck/web build` first)
 *   TEST_DATABASE_URL         the PostgreSQL server, as for the test suite (default: the bundled one,
 *                             with SOLDECK_DB_PORT and SOLDECK_DB_PASSWORD from the environment or .env)
 */
export function browserSmokeSettings(env: Env = process.env): BrowserSmokeSettings {
  const rawPort = env.SOLDECK_BROWSER_PORT?.trim();
  const port = rawPort ? parsePort(rawPort) : DEFAULT_PORT;
  if (!port) throw new Error(`SOLDECK_BROWSER_PORT must be a port number, not "${rawPort}".`);
  if (port === EVERYDAY_PORT) {
    throw new Error(`The browser smoke test does not use port ${EVERYDAY_PORT}: that is where Soldeck runs day to day. Choose another SOLDECK_BROWSER_PORT.`);
  }

  const database = env.SOLDECK_BROWSER_DATABASE?.trim() || DEFAULT_DATABASE;
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(database)) {
    throw new Error(`SOLDECK_BROWSER_DATABASE must be lower-case letters, digits and underscores, not "${database}".`);
  }
  if (database === EVERYDAY_DATABASE || database === 'postgres' || database.startsWith('template')) {
    throw new Error(`The browser smoke test creates and drops its own database; it does not use "${database}". Choose another SOLDECK_BROWSER_DATABASE.`);
  }

  const server = env.SOLDECK_BROWSER_SERVER?.trim() || 'dev';
  if (server !== 'dev' && server !== 'start') throw new Error(`SOLDECK_BROWSER_SERVER must be "dev" or "start", not "${server}".`);

  // The same server the test suite uses (vitest.config.ts reads .env the same way).
  const rootEnv = readEnvFile(path.join(ROOT_DIR, '.env'));
  const serverEnv: Env = {
    SOLDECK_DB_PORT: env.SOLDECK_DB_PORT ?? rootEnv.SOLDECK_DB_PORT,
    SOLDECK_DB_PASSWORD: env.SOLDECK_DB_PASSWORD ?? rootEnv.SOLDECK_DB_PASSWORD,
  };
  const serverUrl = new URL(env.TEST_DATABASE_URL?.trim() || localDatabaseUrl(serverEnv));
  const adminUrl = new URL(serverUrl.href);
  adminUrl.pathname = '/postgres';
  const databaseUrl = new URL(serverUrl.href);
  databaseUrl.pathname = `/${database}`;

  const scratch = path.join(os.tmpdir(), `soldeck-browser-smoke-${port}`);
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    database,
    databaseUrl: databaseUrl.href,
    adminUrl: adminUrl.href,
    server,
    accessDir: path.join(scratch, 'access'),
    gcloudDir: path.join(scratch, 'gcloud'),
  };
}

/** Where serve.ts writes its process id, so the global teardown can stop Soldeck before it drops the database. */
export function serverPidFile(settings: BrowserSmokeSettings): string {
  return path.join(path.dirname(settings.accessDir), 'server.pid');
}

/** The environment of the web app under test: the fake cloud, the database and folders above, no browser opened. */
export function serverEnvironment(settings: BrowserSmokeSettings, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    ...env,
    SOLDECK_USE_FAKE_CLOUD: 'true',
    DATABASE_URL: settings.databaseUrl,
    SOLDECK_ACCESS_DIR: settings.accessDir,
    SOLDECK_OPEN_BROWSER: '0',
    // A fresh database has nothing to back up, and the backup would need Docker.
    SOLDECK_AUTO_BACKUP: 'off',
    GOOGLE_APPLICATION_CREDENTIALS: '',
    CLOUDSDK_CONFIG: settings.gcloudDir,
    GCE_METADATA_HOST: '127.0.0.1:9',
    NEXT_TELEMETRY_DISABLED: '1',
    // The web app's wrapper (scripts/soldeck/next-dev.mjs) leaves the repo-root .env out: a developer's own
    // settings there (a GitHub App, for instance) never reach the app under test.
    SOLDECK_ROOT_ENV: 'off',
  };
}
