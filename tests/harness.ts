import type { Pool, PoolClient } from 'pg';
import { inject } from 'vitest';
import { FakeCloudExecutionAdapter } from '../packages/core/src/fakes/index';
import {
  cloudTargets, createDatabase, DEFAULT_ORGANIZATION_ID,
  migrate, runVerificationWorker, startQueue,
} from '../packages/db/src/index';
import { createTestDatabase, resetCopiedTemplateIdentity } from './test-database';

type Queue = Awaited<ReturnType<typeof startQueue>>;

/**
 * A migrated throw-away database plus pg-boss, dropped again by `close()`. Never the dev database.
 * The database is a copy of the template the global setup migrated once (tests/test-database.ts);
 * when there is no template it is migrated here.
 *
 * When copied from the migrated template (which already holds the `pgboss` schema and queues),
 * pg-boss starts lazily on the first queue call so database tests that only use `pool` do not pay
 * to start and stop pg-boss.
 */
export async function createHarness() {
  const database = await createTestDatabase({ template: inject('soldeckTemplateDatabase'), resetIdentity: false });
  const pool = createDatabase(database.url);
  pool.options.max = 2;
  let bossPromise: Promise<Queue> | undefined;
  let startedBoss: Queue | undefined;
  let bossStopped = false;
  const pendingListeners: Array<{ method: 'on' | 'once' | 'addListener'; args: unknown[] }> = [];
  const fake = new FakeCloudExecutionAdapter();

  function notifyQueue(name: string) {
    if (bossStopped || !startedBoss) return;
    for (const worker of startedBoss.getWipData()) {
      if (worker.name === name && worker.state !== 'stopping' && worker.state !== 'stopped') {
        startedBoss.notifyWorker(worker.id);
      }
    }
  }

  const commitWake = installCommitWake(pool, notifyQueue);

  function ensureBoss(): Promise<Queue> {
    return bossPromise ??= (async () => {
      const real = await startQueue(database.url, 2);
      const stop = real.stop.bind(real);
      real.stop = (async (...args: Parameters<Queue['stop']>) => {
        bossStopped = true;
        return stop(...args);
      }) as Queue['stop'];
      pollQueuesFaster(real, notifyQueue, commitWake);
      for (const { method, args } of pendingListeners.splice(0)) {
        (real[method] as (...a: unknown[]) => unknown)(...args);
      }
      startedBoss = real;
      return real;
    })();
  }

  async function close() {
    try {
      if (bossPromise) {
        const real = await bossPromise.catch(() => undefined);
        await real?.stop({ close: true });
      }
    } finally {
      try {
        await pool.end();
      } finally {
        await database.drop();
      }
    }
  }

  try {
    if (database.migrated) {
      await resetCopiedTemplateIdentity(pool);
    } else {
      await migrate(pool);
      // Without the template, `pgboss` tables do not exist until `startQueue()` runs.
      await ensureBoss();
    }
    const queue = createLazyBoss(ensureBoss, () => startedBoss, () => bossPromise, pendingListeners);
    const forOrganization = (id: string) => cloudTargets(pool, queue, id);
    return {
      pool, boss: queue, fake, close, forOrganization,
      targets: forOrganization(DEFAULT_ORGANIZATION_ID),
      startWorker: () => runVerificationWorker(pool, queue, fake),
    };
  } catch (error) {
    await close();
    throw error;
  }
}

const ASYNC_BOSS_METHODS = [
  'start', 'send', 'sendAfter', 'sendThrottled', 'update', 'upsert', 'sendDebounced', 'insert',
  'flow', 'fetch', 'work', 'offWork', 'drain', 'subscribe', 'unsubscribe', 'getSubscriptions',
  'publish', 'cancel', 'resume', 'retry', 'deleteJob', 'redrive', 'previewRedrive',
  'deleteQueuedJobs', 'deleteStoredJobs', 'deleteAllJobs', 'complete', 'fail', 'touch',
  'getJobById', 'findJobs', 'createQueue', 'getBlockedKeys', 'getDependencies', 'getDependents',
  'updateQueue', 'deleteQueue', 'getQueues', 'getQueue', 'getQueueStats', 'getInstances',
  'supervise', 'getReindexCommands', 'resolveFlow', 'isInstalled', 'schemaVersion',
  'detectSchemaDrift', 'schedule', 'unschedule', 'getSchedules', 'getSchedule', 'getBamStatus',
  'getBamEntries',
] as const;

function createLazyBoss(
  ensureBoss: () => Promise<Queue>,
  getStarted: () => Queue | undefined,
  getPromise: () => Promise<Queue> | undefined,
  pendingListeners: Array<{ method: 'on' | 'once' | 'addListener'; args: unknown[] }>,
): Queue {
  const proxy: Record<string, unknown> = {
    async stop(...args: unknown[]) {
      const pending = getPromise();
      if (!pending) return;
      const real = await pending;
      return (real.stop as (...a: unknown[]) => Promise<void>)(...args);
    },
    notifyWorker(workerId: string) {
      getStarted()?.notifyWorker(workerId);
    },
    getWipData(options?: { includeInternal?: boolean }) {
      const real = getStarted();
      return real ? real.getWipData(options) : [];
    },
    on(...args: unknown[]) {
      const real = getStarted();
      if (real) (real.on as (...a: unknown[]) => unknown)(...args);
      else pendingListeners.push({ method: 'on', args });
      return proxy;
    },
    once(...args: unknown[]) {
      const real = getStarted();
      if (real) (real.once as (...a: unknown[]) => unknown)(...args);
      else pendingListeners.push({ method: 'once', args });
      return proxy;
    },
    addListener(...args: unknown[]) {
      const real = getStarted();
      if (real) (real.addListener as (...a: unknown[]) => unknown)(...args);
      else pendingListeners.push({ method: 'addListener', args });
      return proxy;
    },
    off(...args: unknown[]) {
      const real = getStarted();
      if (real) (real.off as (...a: unknown[]) => unknown)(...args);
      return proxy;
    },
    removeListener(...args: unknown[]) {
      const real = getStarted();
      if (real) (real.removeListener as (...a: unknown[]) => unknown)(...args);
      return proxy;
    },
  };
  for (const name of ASYNC_BOSS_METHODS) {
    proxy[name] = async (...args: unknown[]) => {
      const real = await ensureBoss();
      return (real[name] as (...a: unknown[]) => unknown)(...args);
    };
  }
  return proxy as unknown as Queue;
}

/**
 * Soldeck's workers ask the queue for work once a second (two seconds for some). Under test that
 * wait is most of the run time of the worker tests, so the harness lowers the fallback poll to
 * pg-boss's minimum and wakes registered workers via `boss.notifyWorker()` as soon as a job is
 * committed. Only how soon a queued job is picked up changes; what a worker does with it does not.
 */
const TEST_POLLING_INTERVAL_SECONDS = 0.5;

type CommitWake = (
  db: { executeSql: (sql: string, values?: unknown[]) => unknown },
  queueName: string,
  onCaptured: () => void,
) => { executeSql: (sql: string, values?: unknown[]) => unknown };

/**
 * Most Soldeck enqueues pass `{ db: { executeSql: (sql, values) => client.query(sql, values) } }`
 * inside an open PostgreSQL transaction on `pool`. Waking a worker before COMMIT would see 0 rows
 * and sleep until the next poll, so we record which PoolClient ran `executeSql` and notify right
 * after that client's COMMIT resolves.
 */
function installCommitWake(pool: Pool, notifyQueue: (name: string) => void): CommitWake {
  const wrappedClients = new WeakSet<PoolClient>();
  const pendingByClient = new WeakMap<PoolClient, Set<string>>();
  let captureClient: ((client: PoolClient) => void) | null = null;

  const connect = pool.connect.bind(pool);
  (pool as unknown as { connect: (...args: unknown[]) => unknown }).connect = (...args: unknown[]) => {
    const result = (connect as (...a: unknown[]) => unknown)(...args);
    if (result && typeof (result as PromiseLike<PoolClient>).then === 'function') {
      return (result as Promise<PoolClient>).then(client => {
        instrumentClient(client);
        return client;
      });
    }
    return result;
  };

  function instrumentClient(client: PoolClient) {
    if (wrappedClients.has(client)) return;
    wrappedClients.add(client);
    // Delegate through the prototype dynamically so tests that `vi.spyOn(Object.getPrototypeOf(client), 'query')`
    // (e.g. database-cutover.test.ts) still intercept queries on pooled clients.
    const proto = Object.getPrototypeOf(client) as { query: (...args: unknown[]) => unknown };
    (client as unknown as { query: (...args: unknown[]) => unknown }).query = function (this: PoolClient, ...args: unknown[]) {
      if (captureClient) captureClient(client);
      const sql = typeof args[0] === 'string'
        ? args[0]
        : (args[0] as { text?: string } | undefined)?.text;
      const isCommit = typeof sql === 'string' && /^\s*COMMIT\b/i.test(sql);
      const isRollback = typeof sql === 'string' && /^\s*ROLLBACK\b/i.test(sql);
      if (isRollback) pendingByClient.delete(client);
      const res = proto.query.apply(this, args);
      if (isCommit && pendingByClient.has(client) && res && typeof (res as PromiseLike<unknown>).then === 'function') {
        return (res as Promise<unknown>).then(value => {
          const queues = pendingByClient.get(client);
          pendingByClient.delete(client);
          if (queues) for (const name of queues) notifyQueue(name);
          return value;
        });
      }
      return res;
    };
    const origRelease = client.release.bind(client);
    client.release = ((...args: Parameters<PoolClient['release']>) => {
      pendingByClient.delete(client);
      return origRelease(...args);
    }) as PoolClient['release'];
  }

  return function wrapDbForCommitWake(db, queueName, onCaptured) {
    const origExecuteSql = db.executeSql.bind(db);
    return {
      ...db,
      executeSql(sql: string, values?: unknown[]) {
        captureClient = client => {
          onCaptured();
          let queues = pendingByClient.get(client);
          if (!queues) {
            queues = new Set();
            pendingByClient.set(client, queues);
          }
          queues.add(queueName);
        };
        try {
          return origExecuteSql(sql, values);
        } finally {
          captureClient = null;
        }
      },
    };
  };
}

function pollQueuesFaster(queue: Queue, notifyQueue: (name: string) => void, wrapDbForCommitWake: CommitWake) {
  type Work = (name: string, ...rest: unknown[]) => Promise<string>;
  const work = (queue.work as unknown as Work).bind(queue);
  (queue as unknown as { work: Work }).work = (name, ...rest) => (typeof rest[0] === 'function'
    ? work(name, { pollingIntervalSeconds: TEST_POLLING_INTERVAL_SECONDS }, rest[0])
    : work(name, { ...(rest[0] as object), pollingIntervalSeconds: TEST_POLLING_INTERVAL_SECONDS }, rest[1]));

  type Send = (...args: unknown[]) => Promise<string | null>;
  const send = (queue.send as unknown as Send).bind(queue);
  (queue as unknown as { send: Send }).send = async (...args) => {
    const isRequestObject = typeof args[0] === 'object' && args[0] !== null;
    const requestObj = isRequestObject ? (args[0] as { name?: string; options?: Record<string, unknown> }) : undefined;
    const name = isRequestObject
      ? requestObj?.name
      : (typeof args[0] === 'string' ? args[0] : undefined);
    const options = isRequestObject
      ? requestObj?.options
      : (args[2] as Record<string, unknown> | undefined);
    const hasStartAfter = options?.startAfter != null;
    const db = options?.db as { executeSql?: (sql: string, values?: unknown[]) => unknown } | undefined;

    if (name && !hasStartAfter && db && typeof db.executeSql === 'function') {
      let captured = false;
      const wrappedDb = wrapDbForCommitWake(db as { executeSql: (sql: string, values?: unknown[]) => unknown }, name, () => {
        captured = true;
      });
      const nextArgs = isRequestObject
        ? [{ ...requestObj, options: { ...options, db: wrappedDb } }]
        : [args[0], args[1], { ...options, db: wrappedDb }];
      const id = await send(...nextArgs);
      if (id && !captured) notifyQueue(name);
      return id;
    }

    const id = await send(...args);
    if (id && name && !hasStartAfter) notifyQueue(name);
    return id;
  };

  type Insert = (name: string, jobs: unknown[], options?: Record<string, unknown>) => Promise<string[] | null>;
  const insert = (queue.insert as unknown as Insert).bind(queue);
  (queue as unknown as { insert: Insert }).insert = async (name, jobs, options) => {
    const db = options?.db as { executeSql?: (sql: string, values?: unknown[]) => unknown } | undefined;
    if (db && typeof db.executeSql === 'function') {
      let captured = false;
      const wrappedDb = wrapDbForCommitWake(db as { executeSql: (sql: string, values?: unknown[]) => unknown }, name, () => {
        captured = true;
      });
      const ids = await insert(name, jobs, { ...options, db: wrappedDb });
      if (ids?.length && !captured) notifyQueue(name);
      return ids;
    }
    const ids = await insert(name, jobs, options);
    if (ids?.length) notifyQueue(name);
    return ids;
  };
}
