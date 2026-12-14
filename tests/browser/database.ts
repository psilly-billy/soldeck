// Creates and drops the browser smoke test's own database. It connects only to the server's maintenance
// database (`postgres`) for that, never to the database of the Soldeck you use day to day.
import { createRequire } from 'node:module';
import path from 'node:path';
import type pg from 'pg';
import { ROOT_DIR, type BrowserSmokeSettings } from './settings';

function pgModule(): typeof pg {
  const required = createRequire(path.join(ROOT_DIR, 'packages/db/package.json'))('pg') as typeof pg & { default?: typeof pg };
  return required.default ?? required;
}

async function withAdmin<T>(settings: BrowserSmokeSettings, run: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new (pgModule().Client)({ connectionString: settings.adminUrl, application_name: 'soldeck-browser-smoke' });
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}

/** Drops what is left of an earlier run and creates the database empty: Soldeck migrates it on its first request. */
export async function createSmokeDatabase(settings: BrowserSmokeSettings): Promise<void> {
  await withAdmin(settings, async client => {
    await client.query(`DROP DATABASE IF EXISTS "${settings.database}" WITH (FORCE)`);
    await client.query(`CREATE DATABASE "${settings.database}"`);
  });
}

export async function dropSmokeDatabase(settings: BrowserSmokeSettings): Promise<void> {
  await withAdmin(settings, client => client.query(`DROP DATABASE IF EXISTS "${settings.database}" WITH (FORCE)`));
}
