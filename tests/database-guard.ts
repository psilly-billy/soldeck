import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Vitest setup file: refuses every PostgreSQL connection a test opens to anything but a throw-away
 * `soldeck_test_*` database. Wired in vitest.config.ts and vitest.live.config.ts; it patches the `pg`
 * client inside the test worker only, so the web app and worker are untouched.
 *
 * The one exception is the admin connection from `createAdminConnection()` (tests/test-database.ts),
 * which may reach the server's main database but only to run CREATE/DROP DATABASE and read `pg_database`.
 */

// Kept free of imports from packages/db so this setup file stays cheap for every test file.

/** Every database a test may open a normal connection to starts with this. */
export const TEST_DATABASE_PREFIX = 'soldeck_test_';

/**
 * `application_name` of the one connection a test may open to the server's main database. The guard
 * only lets it run CREATE DATABASE, DROP DATABASE and catalog reads of `pg_database`.
 */
export const ADMIN_APPLICATION_NAME = 'soldeck-test-admin';

const HELP = 'Tests must use a throw-away database: call createHarness() from tests/harness.ts or '
  + 'createTestDatabase() from tests/test-database.ts. Tests never read, write or migrate the dev database.';

/** Why a test may not open this connection, or null when it may. */
export function testConnectionProblem(target: { database?: string | null; applicationName?: string | null }): string | null {
  const database = target.database ?? '';
  if (database.startsWith(TEST_DATABASE_PREFIX)) return null;
  if (target.applicationName === ADMIN_APPLICATION_NAME) return null;
  return `Refusing to connect to database "${database}" from a test. ${HELP}`;
}

const ADMIN_STATEMENTS = [
  /^\s*(CREATE|DROP)\s+DATABASE\s/i,
  /^\s*SELECT\b[\s\S]*\bFROM\s+pg_database\b/i,
];

/** Why the admin connection may not run this statement, or null when it may. */
export function adminQueryProblem(text: string): string | null {
  if (ADMIN_STATEMENTS.some(pattern => pattern.test(text))) return null;
  return `Refusing to run "${text.trim().slice(0, 80)}" on the admin connection to the server's main database. `
    + `It may only create, drop or list databases. ${HELP}`;
}

const PATCHED = Symbol.for('soldeck.testDatabaseGuard');
const ADMIN_ONLY = Symbol.for('soldeck.testDatabaseGuard.adminOnly');

type Callback = (error: Error) => void;
interface GuardedClient {
  database?: string;
  connectionParameters?: { application_name?: string };
  [ADMIN_ONLY]?: boolean;
}

function fail(error: Error, callback: unknown) {
  if (typeof callback === 'function') {
    process.nextTick(() => (callback as Callback)(error));
    return undefined;
  }
  return Promise.reject(error);
}

/** Patches the `pg` Client used by packages/db and pg-boss (a single pnpm copy). Idempotent. */
export function installDatabaseGuard() {
  // Plain paths only: under jsdom the global URL class is jsdom's, which createRequire rejects.
  const root = import.meta.url.startsWith('file:') ? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..') : process.cwd();
  const from = path.join(root, 'packages', 'db', 'package.json');
  const pg = createRequire(from)('pg') as {
    Client: { prototype: Record<string | symbol, unknown> };
  };
  const proto = pg.Client.prototype;
  if (proto[PATCHED]) return;
  const connect = proto.connect as (this: GuardedClient, callback?: unknown) => unknown;
  const query = proto.query as (this: GuardedClient, config: unknown, values?: unknown, callback?: unknown) => unknown;

  proto.connect = function guardedConnect(this: GuardedClient, callback?: unknown) {
    const problem = testConnectionProblem({
      database: this.database, applicationName: this.connectionParameters?.application_name,
    });
    if (problem) return fail(new Error(problem), callback);
    this[ADMIN_ONLY] = !(this.database ?? '').startsWith(TEST_DATABASE_PREFIX);
    return connect.call(this, callback);
  };

  proto.query = function guardedQuery(this: GuardedClient, config: unknown, values?: unknown, callback?: unknown) {
    if (this[ADMIN_ONLY]) {
      const text = typeof config === 'string' ? config : (config as { text?: unknown } | null)?.text;
      const problem = adminQueryProblem(typeof text === 'string' ? text : '');
      if (problem) {
        const done = typeof values === 'function' ? values : callback ?? (config as { callback?: unknown } | null)?.callback;
        return fail(new Error(problem), done);
      }
    }
    return query.call(this, config, values, callback);
  };
  proto[PATCHED] = true;
}

installDatabaseGuard();

const UNDROPPED = Symbol.for('soldeck.testDatabaseGuard.undropped');

/**
 * The throw-away databases this test file made and has not dropped yet, by name, each with a way to
 * drop it. `createTestDatabase()` (tests/test-database.ts) adds every database it makes and takes it
 * off again when its `drop()` worked; `tests/test-database-cleanup.ts` (a setup file) drops what is
 * left when the file ends. Kept on the process, so every copy of these modules sees the same list.
 */
export function undroppedTestDatabases(): Map<string, () => Promise<void>> {
  const store = globalThis as { [UNDROPPED]?: Map<string, () => Promise<void>> };
  return store[UNDROPPED] ??= new Map();
}

/**
 * Drops every database still on `undroppedTestDatabases()` and empties the list. Returns the names
 * that were on it and, for any that could not be dropped, why. Called when a test file ends.
 */
export async function dropUndroppedTestDatabases(): Promise<{ names: string[]; problems: string[] }> {
  const undropped = undroppedTestDatabases();
  const names = [...undropped.keys()];
  const problems: string[] = [];
  for (const [name, drop] of undropped) {
    await drop().catch((error: unknown) => problems.push(`${name}: ${String((error as Error)?.message ?? error)}`));
  }
  undropped.clear();
  return { names, problems };
}
