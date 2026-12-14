import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  createDatabase, DEFAULT_ORGANIZATION_ID, pruneWorkerHeartbeats, renewWorkerHeartbeat,
  startWorkerHeartbeat, stopWorkerHeartbeat,
} from '@soldeck/db';
import { redactSensitiveText } from './tofu-command';

/** How often the worker renews its heartbeat. */
export const HEARTBEAT_INTERVAL_MS = 15_000;
/** While renewing keeps failing, the reason is printed at most this often. */
export const HEARTBEAT_FAILURE_LOG_INTERVAL_MS = 60_000;

export interface HeartbeatOptions {
  intervalMs?: number;
  log?: (line: string) => void;
  now?: () => number;
}

export async function startHeartbeat(connectionString: string, provisioningConfigured = false, options: HeartbeatOptions = {}) {
  const pool = createDatabase(connectionString, {
    max: 1, connectionTimeoutMillis: 3000, statement_timeout: 3000, query_timeout: 4000,
  });
  const workerId = randomUUID();
  const organizationId = DEFAULT_ORGANIZATION_ID;
  try {
    await startWorkerHeartbeat(pool, organizationId, workerId, provisioningConfigured);
  } catch (error) {
    try {
      await stopWorkerHeartbeat(pool, organizationId, workerId);
    } finally {
      await pool.end();
    }
    throw error;
  }

  const failures = heartbeatFailureLog({
    connectionString, log: options.log ?? (line => console.error(line)), now: options.now,
  });
  const intervalMs = options.intervalMs ?? HEARTBEAT_INTERVAL_MS;
  const stop = new AbortController();
  const loop = (async () => {
    let pruneIn = 1;
    while (!stop.signal.aborted) {
      await delay(intervalMs, undefined, { signal: stop.signal }).catch(error => {
        if (!stop.signal.aborted) throw error;
      });
      if (stop.signal.aborted) break;
      try {
        const renewed = await renewWorkerHeartbeat(pool, organizationId, workerId);
        if (!renewed.rowCount) await startWorkerHeartbeat(pool, organizationId, workerId, provisioningConfigured);
        if (--pruneIn <= 0) {
          await pruneWorkerHeartbeats(pool, organizationId);
          pruneIn = 240;
        }
        failures.succeeded();
      } catch (error) {
        failures.failed(error);
      }
    }
  })();

  return async () => {
    stop.abort();
    try {
      await loop;
      await stopWorkerHeartbeat(pool, organizationId, workerId);
    } finally {
      await pool.end();
    }
  };
}

/**
 * What the worker prints when its heartbeat cannot be renewed: the reason (from the error, without
 * the connection string or its password), at most once a minute while it keeps failing, and one
 * line when it works again.
 */
export function heartbeatFailureLog(input: {
  connectionString: string;
  log: (line: string) => void;
  now?: () => number;
  everyMs?: number;
}) {
  return repeatedFailureLog({
    ...input, failure: 'Worker heartbeat could not be updated', recovered: 'Worker heartbeat is updated again',
  });
}

/**
 * For any background step that runs again and again: prints `<failure>: <reason>` the first time it
 * fails, then at most once every `everyMs` while it keeps failing (with for how long), and
 * `<recovered> (...)` once when it works again. The reason never carries the connection string,
 * its password or another secret.
 */
export function repeatedFailureLog(input: {
  failure: string;
  recovered: string;
  connectionString: string;
  log: (line: string) => void;
  now?: () => number;
  everyMs?: number;
}) {
  const now = input.now ?? Date.now;
  const everyMs = input.everyMs ?? HEARTBEAT_FAILURE_LOG_INTERVAL_MS;
  let failingSince: number | null = null;
  let lastLogged = 0;
  let count = 0;
  return {
    failed(error: unknown) {
      const at = now();
      count += 1;
      if (failingSince === null) failingSince = at;
      else if (at - lastLogged < everyMs) return;
      lastLogged = at;
      const repeat = count > 1 ? ` (failing for ${Math.round((at - failingSince) / 1000)} s, ${count} attempts)` : '';
      input.log(`${input.failure}: ${heartbeatErrorReason(error, input.connectionString)}${repeat}`);
    },
    succeeded() {
      if (failingSince === null) return;
      const seconds = Math.round((now() - failingSince) / 1000);
      input.log(`${input.recovered} (it failed ${count} time${count === 1 ? '' : 's'} over ${seconds} s).`);
      failingSince = null;
      count = 0;
    },
  };
}

/** The error's first line, without the connection string, its password or any other secret. */
export function heartbeatErrorReason(error: unknown, connectionString: string): string {
  const code = (error as { code?: unknown } | null)?.code;
  const raw = error instanceof Error
    ? error.message || (typeof code === 'string' ? code : '') || error.name
    : String(error);
  let password: string;
  try {
    password = decodeURIComponent(new URL(connectionString).password);
  } catch {
    password = '';
  }
  let text = raw.split(/\r?\n/).map(line => line.trim()).find(Boolean) ?? 'no details';
  if (connectionString) text = text.replaceAll(connectionString, '[connection string]');
  text = text.replace(/\bpostgres(?:ql)?:\/\/[^\s'"]+/gi, '[connection string]');
  text = redactSensitiveText(text, { keepPaths: true, ...(password.length >= 4 ? { token: password } : {}) });
  return text.slice(0, 300);
}
