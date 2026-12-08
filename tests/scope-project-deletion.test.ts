import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { applications, DEFAULT_ORGANIZATION_ID } from '../packages/db/src/index';
import { projectDeletionBlockers } from '../packages/db/src/project-deletion';
import { createHarness } from './harness';

let harness: Awaited<ReturnType<typeof createHarness>>;
beforeAll(async () => { harness = await createHarness(); }, 30_000);
afterAll(async () => { await harness?.close(); }, 30_000);

async function seedProject(suffix: string) {
  const projectId = `example-pdel-${suffix}-${randomUUID().slice(0, 6)}`;
  return harness.targets.register({ projectId, displayName: `Project ${suffix}`, defaultRegion: 'europe-west1' });
}

describe('projectDeletionBlockers and scoped application deletions', () => {
  test('a running application deletion whose plan only covers another project does not block deleting this project', async () => {
    const projectA = await seedProject('a');
    const projectB = await seedProject('b');
    const store = applications(harness.pool, DEFAULT_ORGANIZATION_ID);
    const mixedApp = await store.createApplication({ name: `MixedApp-${randomUUID().slice(0, 6)}` });
    await store.createEnvironment(mixedApp.id, { name: 'env-a', cloudTargetId: projectA.id, protectionTier: 'standard' });
    const envB = await store.createEnvironment(mixedApp.id, { name: 'env-b', cloudTargetId: projectB.id, protectionTier: 'standard' });

    const deletionId = randomUUID();
    const plan = {
      environments: [{
        id: envB.id,
        name: envB.name,
        cloudTargetId: projectB.id,
        projectId: projectB.projectId,
        projectName: projectB.displayName,
        protectionTier: 'standard',
        disconnected: false,
        state: 'waiting',
        reason: null,
        hasCloudResources: false,
        recordsRemoved: false,
        attempt: 1,
        teardownId: null,
        items: [],
        databases: [],
        buckets: [],
      }],
      outOfScopeCloudTargetIds: [projectA.id],
    };
    await harness.pool.query(
      `INSERT INTO application_deletions
         (id, organization_id, application_id, application_name, status, requested_by, scope_digest, plan)
       VALUES ($1, $2, $3, $4, 'running', 'other@example.com', 'digest-b', $5::jsonb)`,
      [deletionId, DEFAULT_ORGANIZATION_ID, mixedApp.id, mixedApp.name, JSON.stringify(plan)],
    );

    // Project A is not in the deletion plan, so it must not be blocked.
    expect(await projectDeletionBlockers(harness.pool, DEFAULT_ORGANIZATION_ID, projectA.id)).toEqual([]);

    // Project B IS in the deletion plan, so it must still be blocked.
    expect(await projectDeletionBlockers(harness.pool, DEFAULT_ORGANIZATION_ID, projectB.id)).toEqual([
      expect.objectContaining({
        kind: 'work',
        message: expect.stringContaining('1 change in this project is still running or waiting'),
      }),
    ]);

    // Even after envB's row is removed while the run is incomplete, Project B remains blocked by its plan entry.
    await harness.pool.query('DELETE FROM environments WHERE id = $1', [envB.id]);
    await harness.pool.query(`UPDATE application_deletions SET status = 'incomplete' WHERE id = $1`, [deletionId]);
    expect(await projectDeletionBlockers(harness.pool, DEFAULT_ORGANIZATION_ID, projectB.id)).toHaveLength(1);
    expect(await projectDeletionBlockers(harness.pool, DEFAULT_ORGANIZATION_ID, projectA.id)).toEqual([]);
  });
});
