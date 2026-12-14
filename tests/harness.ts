import { inject } from 'vitest';
import { FakeCloudExecutionAdapter } from '../packages/core/src/fakes/index';
import {
  cloudTargets, createDatabase, DEFAULT_ORGANIZATION_ID,
  migrate, runVerificationWorker, startQueue,
} from '../packages/db/src/index';
import { ensureInstallIdentity } from '../packages/db/src/install-identity';
import { createTestDatabase } from './test-database';

/**
 * A migrated throw-away database plus pg-boss, dropped again by `close()`. Never the dev database.
 * The database is a copy of the template the global setup migrated once (tests/test-database.ts);
 * when there is no template it is migrated here.
 */
export async function createHarness() {
  const database = await createTestDatabase({ template: inject('soldeckTemplateDatabase') });
  const pool = createDatabase(database.url);
  pool.options.max = 2;
  let boss: Awaited<ReturnType<typeof startQueue>> | undefined;
  const fake = new FakeCloudExecutionAdapter();

  async function close() {
    try {
      await boss?.stop({ close: true });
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
      // A copy of the template carries the template's install id and fingerprint, which Soldeck would
      // rightly treat as a copied database. Give it the identity a freshly migrated database has: a
      // new install id, then the same last step migrate() ends with.
      await pool.query(`UPDATE soldeck_install SET install_id = gen_random_uuid(), db_fingerprint = NULL,
        created_at = clock_timestamp(), updated_at = clock_timestamp() WHERE singleton`);
      // Likewise its database instance id (records-copy writer): every test database is its own instance.
      await pool.query(`UPDATE soldeck_install_instance SET instance_id = gen_random_uuid(), db_fingerprint = NULL,
        others_stopped_at = NULL, updated_at = clock_timestamp() WHERE singleton`);
      await ensureInstallIdentity(pool);
    } else {
      await migrate(pool);
    }
    boss = await startQueue(database.url, 2);
    const queue = boss;
    pollQueuesFaster(queue);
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

/**
 * Soldeck's workers ask the queue for work once a second (two seconds for some). Under test that
 * wait is most of the run time of the worker tests, so the harness lowers it to pg-boss's minimum.
 * Only how soon a queued job is picked up changes; what a worker does with it does not.
 */
const TEST_POLLING_INTERVAL_SECONDS = 0.5;

function pollQueuesFaster(queue: Awaited<ReturnType<typeof startQueue>>) {
  type Work = (name: string, ...rest: unknown[]) => Promise<string>;
  const work = (queue.work as unknown as Work).bind(queue);
  (queue as unknown as { work: Work }).work = (name, ...rest) => (typeof rest[0] === 'function'
    ? work(name, { pollingIntervalSeconds: TEST_POLLING_INTERVAL_SECONDS }, rest[0])
    : work(name, { ...(rest[0] as object), pollingIntervalSeconds: TEST_POLLING_INTERVAL_SECONDS }, rest[1]));
}
