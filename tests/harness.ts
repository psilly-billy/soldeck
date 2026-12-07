import { FakeCloudExecutionAdapter } from '../packages/core/src/index';
import {
  cloudTargets, createDatabase, DEFAULT_ORGANIZATION_ID,
  migrate, runVerificationWorker, startQueue,
} from '../packages/db/src/index';
import { createTestDatabase } from './test-database';

/** A migrated throw-away database plus pg-boss, dropped again by `close()`. Never the dev database. */
export async function createHarness() {
  const database = await createTestDatabase();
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
    await migrate(pool);
    boss = await startQueue(database.url, 2);
    const queue = boss;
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
