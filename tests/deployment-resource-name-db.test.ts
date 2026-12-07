import { afterAll, beforeAll, expect, test } from 'vitest';
import { applications, DEFAULT_ORGANIZATION_ID, deployments } from '../packages/db/src/index';
import { createHarness } from './harness';

// N14: a Deployment keeps the name of its Service after the Service is removed from Soldeck.
let harness: Awaited<ReturnType<typeof createHarness>>;
beforeAll(async () => { harness = await createHarness(); }, 30_000);
afterAll(async () => { await harness?.close(); }, 20_000);

test('lists and reads a Deployment with the recorded resource name, also once the resource is removed', async () => {
  const target = await harness.targets.register({ projectId: 'deploy-names', displayName: 'Names', defaultRegion: 'us-central1' });
  const apps = applications(harness.pool, DEFAULT_ORGANIZATION_ID);
  const application = await apps.createApplication({ name: 'Names app' });
  const environment = await apps.createEnvironment(application.id, { name: 'names', protectionTier: 'standard', cloudTargetId: target.id });
  const { rows: [service] } = await harness.pool.query<{ id: string }>(
    `INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, spec, applied_spec, status)
     VALUES ($1, $2, 'service', 'web', '{}'::jsonb, '{}'::jsonb, 'healthy') RETURNING id`,
    [DEFAULT_ORGANIZATION_ID, environment.id],
  );
  const { rows: [deployment] } = await harness.pool.query<{ id: string }>(`INSERT INTO deployments
    (organization_id, environment_id, managed_resource_id, source_config, commit_sha, actor, status)
    VALUES ($1, $2, $3, '{}', 'fe0822bcafe', 'local operator', 'succeeded') RETURNING id`, [DEFAULT_ORGANIZATION_ID, environment.id, service.id]);
  const service_ = deployments(harness.pool, harness.boss, DEFAULT_ORGANIZATION_ID);
  // Removed from Soldeck: the row stays, healthy with nothing applied.
  await harness.pool.query('UPDATE managed_resources SET applied_spec = NULL WHERE id = $1', [service.id]);
  const [listed] = await service_.listDeployments(environment.id);
  expect(listed).toMatchObject({ id: deployment.id, resourceName: 'web' });
  expect(await service_.getDeployment(deployment.id)).toMatchObject({ resourceName: 'web' });
});
