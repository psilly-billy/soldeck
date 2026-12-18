import {
  createDatabase, DATABASE_SCHEMA_VERSION, DEFAULT_ORGANIZATION_ID, workerHeartbeatDetails,
  databaseUrlFromEnv, WORKER_FRESHNESS_THRESHOLD_SECONDS,
} from '@soldeck/db';
import { respond } from './api-route';
import { assertLocalOnlyConfiguration, jsonNoStore } from './auth';
import { readGoogleSessionState } from './google-session';

type HealthPool = ReturnType<typeof createDatabase>;
let pool: HealthPool | undefined;

/** Someone is signed in to Google in Soldeck: then Soldeck can provision, as that account. Null: not known. */
async function googleSignedIn(): Promise<boolean | null> {
  try {
    return (await readGoogleSessionState()).signedIn;
  } catch {
    return null;
  }
}

/**
 * Readiness, statuses only. `authentication` is `misconfigured` when Soldeck is started in a way
 * that could reach beyond this computer (see `assertLocalOnlyConfiguration`). `provisioning` is
 * `configured` while a Google account is signed in (Soldeck acts as that account), and `unknown` while the
 * sign-in, kept in the database, cannot be read.
 */
export async function checkHealth(
  db: HealthPool,
  env: NodeJS.ProcessEnv = process.env,
  isSignedIn: () => Promise<boolean | null> = googleSignedIn,
) {
  let authentication: 'configured' | 'misconfigured' = 'misconfigured';
  try {
    assertLocalOnlyConfiguration(env);
    authentication = 'configured';
  } catch {
    // Report only the status.
  }

  let database: 'up' | 'down' = 'down';
  let schema: 'current' | 'mismatch' | 'unknown' = 'unknown';
  let actualVersion: number | null = null;
  let worker: 'fresh' | 'stale' | 'missing' | 'unknown' = 'unknown';
  try {
    const { rows } = await db.query<{ migrations: string | null }>(
      "SELECT to_regclass('soldeck_migrations') AS migrations",
    );
    database = 'up';
    if (!rows[0].migrations) {
      schema = 'mismatch';
      actualVersion = 0;
    } else {
      const versions = (await db.query<{ version: number }>(
        'SELECT version FROM soldeck_migrations ORDER BY version',
      )).rows.map(row => row.version);
      actualVersion = versions.at(-1) ?? 0;
      schema = versions.length === DATABASE_SCHEMA_VERSION && versions.every((version, index) => version === index + 1)
        ? 'current' : 'mismatch';
    }
    if (schema === 'current') {
      worker = (await workerHeartbeatDetails(db, DEFAULT_ORGANIZATION_ID)).status;
    }
  } catch {
    // Keep successful checks and leave the failed component unknown.
  }

  // The sign-in is kept in the database: while it is down, whether somebody is signed in is not known.
  const signedIn = database === 'up' ? await isSignedIn() : null;
  const ready = database === 'up' && schema === 'current' && worker === 'fresh' && authentication === 'configured';
  return jsonNoStore({
    status: ready ? 'ready' : 'not_ready',
    database: { status: database },
    schema: { status: schema, expectedVersion: DATABASE_SCHEMA_VERSION, actualVersion },
    worker: { status: worker, freshnessThresholdSeconds: WORKER_FRESHNESS_THRESHOLD_SECONDS },
    authentication: { status: authentication },
    provisioning: { status: signedIn === null ? 'unknown' : signedIn ? 'configured' : 'unconfigured' },
  }, { status: ready ? 200 : 503 });
}

export function getHealth() {
  return respond(() => {
    pool ??= createDatabase(databaseUrlFromEnv(), {
      max: 2, connectionTimeoutMillis: 2000, statement_timeout: 2000, query_timeout: 3000,
      idleTimeoutMillis: 10_000, allowExitOnIdle: true,
    });
    return checkHealth(pool);
  }, { failure: 'Soldeck could not check its own health. Try again.' });
}
