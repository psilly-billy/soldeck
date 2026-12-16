// What pnpm start does with the first Ctrl-C while the worker is changing something in Google Cloud.
// Stopping the worker in the middle of an OpenTofu apply or teardown (or a deployment, a database change, an
// operation, a deletion) can leave that work half-done, and it then needs recovery in Soldeck. So the first
// Ctrl-C looks in the database for such work (ACTIVE_WORK_QUERIES), and when there is some, warns, and:
// - macOS/Linux: does not stop yet. Soldeck stops by itself once that work is done; Ctrl-C again stops now.
// - Windows: the children share the console, so the Ctrl-C has reached them already and they are stopping.
//   A teardown stops at once (its worker kills OpenTofu: process-tree.ts) and carries on at the next start.
//   For the rest (an apply, ...) Soldeck waits, without forcing the children after the usual grace period;
//   they may still need recovery. Ctrl-C again forces it.
// When the look fails, Soldeck stops as before, with a general warning.
import { createRequire } from 'node:module';
import { join } from 'node:path';

/** The label of a teardown, which Windows does not wait for (see above). */
export const TEARDOWN_LABEL = 'tearing down an Environment';

/** How long after a stop signal a second one counts as the same press (pnpm forwards Ctrl-C, and the terminal sends it too). */
export const SIGNAL_REPEAT_MS = 750;

/** Is a stop signal at `now` the same press as the one at `last`? */
export const isRepeatSignal = (now: number, last: number | undefined, windowMs = SIGNAL_REPEAT_MS) =>
  last !== undefined && now - last >= 0 && now - last < windowMs;

/**
 * Running work, in the words the warning uses. Each is read on its own. Most is work a worker holds right
 * now (an unexpired worker lease on a row still running). Deployments hold no lease: one still building,
 * migrating or rolling out, started in the last day (longer and the queue gave its job up), counts.
 */
export const ACTIVE_WORK_QUERIES: readonly { label: string; sql: string }[] = [
  {
    // 'applying' is an apply; 'recovery_required' with a lease is a recovery that runs (structural-worker-lease.ts).
    label: 'applying a change to an Environment',
    sql: `SELECT count(*)::int AS n FROM structural_changes
      WHERE status IN ('applying', 'recovery_required') AND worker_lease_expires_at > clock_timestamp()`,
  },
  {
    // 'recovery_required' with a lease is the teardown worker reconciling it (audit-teardown-worker.ts).
    label: TEARDOWN_LABEL,
    sql: `SELECT count(*)::int AS n FROM environment_teardowns
      WHERE status IN ('destroying', 'recovery_required') AND worker_lease_expires_at > clock_timestamp()`,
  },
  {
    label: 'deploying a Service or Job',
    sql: `SELECT count(*)::int AS n FROM deployments
      WHERE status IN ('building', 'migrating', 'rolling_out') AND completed_at IS NULL
        AND created_at > clock_timestamp() - interval '1 day'`,
  },
  {
    label: 'deleting an Application',
    sql: `SELECT count(*)::int AS n FROM application_deletions
      WHERE status = 'running' AND worker_lease_expires_at > clock_timestamp()`,
  },
  {
    label: 'changing a database',
    sql: `SELECT count(*)::int AS n FROM database_admin_mutations
      WHERE status = 'running' AND worker_lease_expires_at > clock_timestamp()`,
  },
  {
    label: 'running an operation',
    sql: `SELECT count(*)::int AS n FROM operations
      WHERE status = 'running' AND worker_lease_expires_at > clock_timestamp()`,
  },
  {
    label: 'creating a Google Cloud project',
    sql: `SELECT count(*)::int AS n FROM project_creations
      WHERE status = 'running' AND worker_lease_expires_at > clock_timestamp()`,
  },
];

/** What the look found: the running work (none: an empty list), or that it could not tell, and why. */
export type ActiveWork = { ok: true; labels: string[] } | { ok: false; reason: string };

/** The little of a `pg` client the look uses. */
export interface ActiveWorkClient {
  connect(): Promise<unknown>;
  query<R>(sql: string): Promise<{ rows: R[] }>;
  end(): Promise<unknown>;
}

const firstLine = (error: unknown) => ((error as Error)?.message ?? String(error)).split(/\r?\n/)[0] || 'no details';

/**
 * Asks the database for the work in ACTIVE_WORK_QUERIES, with one short connection. A table that cannot be
 * read is skipped; when none could be read, or the connection fails, the answer is that it could not tell.
 * Never says the password (`hide`).
 */
export async function readActiveWork(client: ActiveWorkClient, hide: (text: string) => string = text => text): Promise<ActiveWork> {
  try {
    await client.connect();
  } catch (error) {
    await client.end().catch(() => undefined);
    return { ok: false, reason: hide(firstLine(error)) };
  }
  try {
    const labels: string[] = [];
    let read = 0;
    let lastError: unknown;
    for (const { label, sql } of ACTIVE_WORK_QUERIES) {
      try {
        const { rows: [row] } = await client.query<{ n: number }>(sql);
        read += 1;
        if (Number(row?.n ?? 0) > 0) labels.push(label);
      } catch (error) {
        lastError = error;
      }
    }
    if (!labels.length && read < ACTIVE_WORK_QUERIES.length) {
      return { ok: false, reason: hide(firstLine(lastError)) };
    }
    return { ok: true, labels };
  } finally {
    await client.end().catch(() => undefined);
  }
}

/** The look at DATABASE_URL through the `pg` driver Soldeck uses, given up after `timeoutMs`. */
export async function readActiveWorkViaUrl(connectionString: string, rootDir: string, timeoutMs = 4_000): Promise<ActiveWork> {
  const hide = (text: string) => {
    let password = '';
    try {
      password = decodeURIComponent(new URL(connectionString).password);
    } catch {
      // Not a URL: there is no password to hide in it.
    }
    return password ? text.replaceAll(password, '***') : text;
  };
  let client: ActiveWorkClient;
  try {
    const required = createRequire(join(rootDir, 'packages/db/package.json'))('pg') as typeof import('pg') & { default?: typeof import('pg') };
    const pg = required.default ?? required;
    client = new pg.Client({ connectionString, connectionTimeoutMillis: 3_000, statement_timeout: 2_000 }) as unknown as ActiveWorkClient;
  } catch (error) {
    return { ok: false, reason: hide(firstLine(error)) };
  }
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<ActiveWork>(resolve => {
    timer = setTimeout(() => {
      client.end().catch(() => undefined);
      resolve({ ok: false, reason: 'the database did not answer in time' });
    }, timeoutMs);
    timer.unref();
  });
  try {
    return await Promise.race([readActiveWork(client, hide), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** What to do with the first Ctrl-C, and what to print. */
export interface FirstStopDecision {
  /** wait: do not stop yet (macOS/Linux). stop: stop as usual. stop-patiently: stop, but do not force it after the grace period (Windows). */
  action: 'wait' | 'stop' | 'stop-patiently';
  lines: string[];
}

const joined = (labels: string[]) => labels.length < 2 ? labels.join('') : `${labels.slice(0, -1).join(', ')} and ${labels.at(-1)}`;

export function firstStopDecision(work: ActiveWork, isWindows: boolean): FirstStopDecision {
  if (!work.ok) {
    return {
      action: 'stop',
      lines: [
        `Soldeck could not check whether it is changing something in Google Cloud right now (${work.reason}).`,
        'If it is, stopping may leave that change half-done, and it would then need recovery in Soldeck.',
      ],
    };
  }
  if (!work.labels.length) return { action: 'stop', lines: [] };
  const what = `Soldeck is in the middle of a change in Google Cloud (${joined(work.labels)}).`;
  if (isWindows) {
    const others = work.labels.filter(label => label !== TEARDOWN_LABEL);
    return {
      action: others.length ? 'stop-patiently' : 'stop',
      lines: [
        `Warning: ${what}`,
        'On Windows, Ctrl-C reaches that work directly, so it is stopping now.',
        ...(others.length < work.labels.length
          ? ['The teardown stops at once and carries on the next time you start Soldeck.'] : []),
        ...(others.length
          ? [`Soldeck waits, without forcing anything, for ${others.length < work.labels.length ? `the rest (${joined(others)})` : 'it'} to stop at a safe point. It may still need recovery in Soldeck afterwards.`,
            'Press Ctrl-C again to stop at once. That makes it more likely the change is left half-done and needs recovery.']
          : []),
      ],
    };
  }
  return {
    action: 'wait',
    lines: [
      `Warning: ${what}`,
      'Stopping now could leave that change half-done, and it would then need recovery in Soldeck.',
      'Soldeck keeps running and stops by itself as soon as the change is done. Press Ctrl-C again to stop now anyway.',
    ],
  };
}

/** The line printed about once a minute while macOS/Linux wait for a change to be done. */
export function waitingLine(work: ActiveWork): string {
  return work.ok
    ? `Still waiting for the change in Google Cloud to be done (${joined(work.labels)}). Press Ctrl-C to stop now anyway.`
    : `Still waiting, but Soldeck cannot reach its database to see whether the change is done (${work.reason}). Press Ctrl-C to stop now anyway.`;
}
