/**
 * Real-database behavioural tests for `loadResourceWorkspace`: verifies that hidden-project
 * managed and external resources return `{ status: 'not_found' }` and visible-project resources
 * load normally without leaking anything from the hidden project.
 */
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, inject, test, vi } from 'vitest';
import type { ActorContext } from '../packages/core/src/actor';
import { createTestDatabase, type TestDatabase } from './test-database';

let database: TestDatabase;
let pool: Pool;
let stop: () => Promise<void>;
let organizationId: string;

interface Seeded {
  targetId: string;
  environmentId: string;
  managedServiceId: string;
  managedDatabaseId: string;
  externalDatabaseId: string;
  externalSecretId: string;
}

let visible: Seeded;
let hidden: Seeded;

async function seedProject(projectId: string, label: string): Promise<Seeded> {
  const { cloudTargets, applications } = await import('../packages/db/src/index');
  const { getRuntime } = await import('../apps/web/src/runtime');
  const { boss } = await getRuntime();
  const target = await cloudTargets(pool, boss, organizationId).register({
    projectId,
    displayName: `${label} Project`,
    defaultRegion: 'europe-west1',
  });
  const env = await applications(pool, organizationId).createProjectEnvironment(target.id, {
    name: `${label.toLowerCase()}-env`,
    protectionTier: 'standard',
  });
  const one = async (sql: string, values: unknown[]) => String((await pool.query<{ id: string }>(sql, values)).rows[0]!.id);
  const managedServiceId = await one(
    `INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, spec, applied_spec, status)
     VALUES ($1, $2, 'service', $3, '{}'::jsonb, '{}'::jsonb, 'healthy') RETURNING id`,
    [organizationId, env.id, `${label.toLowerCase()}-svc`],
  );
  const managedDatabaseId = await one(
    `INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, spec, applied_spec, status)
     VALUES ($1, $2, 'database', $3, '{}'::jsonb, '{}'::jsonb, 'healthy') RETURNING id`,
    [organizationId, env.id, `${label.toLowerCase()}-db`],
  );
  const externalDatabaseId = await one(
    `INSERT INTO external_resources (organization_id, cloud_target_id, resource_type, native_name, region)
     VALUES ($1, $2, 'database', $3, 'europe-west1') RETURNING id`,
    [organizationId, target.id, `${label.toLowerCase()}-ext-db`],
  );
  const externalSecretId = await one(
    `INSERT INTO external_resources (organization_id, cloud_target_id, resource_type, native_name, region)
     VALUES ($1, $2, 'secret', $3, 'global') RETURNING id`,
    [organizationId, target.id, `${label.toLowerCase()}-ext-sec`],
  );
  return {
    targetId: target.id,
    environmentId: env.id,
    managedServiceId,
    managedDatabaseId,
    externalDatabaseId,
    externalSecretId,
  };
}

beforeAll(async () => {
  database = await createTestDatabase({ template: inject('soldeckTemplateDatabase') });
  vi.stubEnv('DATABASE_URL', database.url);
  vi.stubEnv('SOLDECK_USE_FAKE_CLOUD', 'true');
  const { getRuntime } = await import('../apps/web/src/runtime');
  const runtime = await getRuntime();
  pool = runtime.pool;
  stop = async () => {
    await runtime.boss.stop({ close: true }).catch(() => {});
    await pool.end().catch(() => {});
  };
  organizationId = (await import('../packages/db/src/index')).DEFAULT_ORGANIZATION_ID;
  visible = await seedProject(`example-rw-vis-${randomUUID().slice(0, 6)}`, 'Visible');
  hidden = await seedProject(`example-rw-hid-${randomUUID().slice(0, 6)}`, 'Hidden');
});

afterAll(async () => {
  await stop?.();
  await database?.drop();
  vi.unstubAllEnvs();
});

describe('loadResourceWorkspace hidden-project enforcement', () => {
  test('returns not_found for hidden managed and external resources and loads visible ones without leaks', async () => {
    const { loadResourceWorkspace } = await import('../apps/web/src/components/resource-detail/load-resource-workspace');
    const restricted: ActorContext = {
      organizationId,
      actor: 'alice@example.com',
      googleEmail: 'alice@example.com',
      hiddenCloudTargetIds: [hidden.targetId],
    };

    expect(await loadResourceWorkspace(restricted, { kind: 'service', origin: 'managed', id: hidden.managedServiceId })).toEqual({ status: 'not_found' });
    expect(await loadResourceWorkspace(restricted, { kind: 'database', origin: 'managed', id: hidden.managedDatabaseId })).toEqual({ status: 'not_found' });
    expect(await loadResourceWorkspace(restricted, { kind: 'database', origin: 'external', id: hidden.externalDatabaseId })).toEqual({ status: 'not_found' });
    expect(await loadResourceWorkspace(restricted, { kind: 'secret', origin: 'external', id: hidden.externalSecretId })).toEqual({ status: 'not_found' });

    // Visible resources load normally and carry nothing of the hidden project.
    const visManaged = await loadResourceWorkspace(restricted, { kind: 'service', origin: 'managed', id: visible.managedServiceId });
    expect(visManaged.status).toBe('ok');
    expect(JSON.stringify(visManaged)).not.toContain(hidden.targetId);

    const visExternal = await loadResourceWorkspace(restricted, { kind: 'secret', origin: 'external', id: visible.externalSecretId });
    expect(visExternal.status).toBe('ok');
    expect(JSON.stringify(visExternal)).not.toContain(hidden.targetId);

    // Full-access actor can load the hidden project's resources.
    const full: ActorContext = { organizationId, actor: 'owner@example.com', googleEmail: 'owner@example.com' };
    expect((await loadResourceWorkspace(full, { kind: 'service', origin: 'managed', id: hidden.managedServiceId })).status).toBe('ok');
    expect((await loadResourceWorkspace(full, { kind: 'secret', origin: 'external', id: hidden.externalSecretId })).status).toBe('ok');
  });
});
