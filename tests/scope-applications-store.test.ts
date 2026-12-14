/**
 * The applications store refuses a project the account cannot reach by itself.
 *
 * The request check (apps/web/src/project-scope.ts) refuses such a request before any store is
 * asked. This store does not rely on that: called directly with the id of an Environment or a
 * project out of reach, it answers as if the id named nothing, and changes nothing.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { ActorContext } from '../packages/core/src/actor';
import { EnvironmentNotFound } from '../packages/core/src/applications';
import { applications, DEFAULT_ORGANIZATION_ID } from '../packages/db/src/index';
import { createHarness } from './harness';
import { withoutDefaultEnvironment } from './project-registration-fixtures';

let harness: Awaited<ReturnType<typeof createHarness>>;
beforeAll(async () => { harness = await createHarness(); }, 30_000);
afterAll(async () => { await harness?.close(); }, 30_000);

async function seed(label: string) {
  const target = await harness.targets.register({
    projectId: `example-store-${label}-${randomUUID().slice(0, 6)}`, displayName: `Store ${label}`, defaultRegion: 'europe-west1',
  });
  // These tests add the environments themselves (an older Soldeck's project had none until opened).
  await withoutDefaultEnvironment(harness.pool, target.id);
  const environment = await applications(harness.pool, DEFAULT_ORGANIZATION_ID).createProjectEnvironment(target.id, {
    name: `${label}-env`, protectionTier: 'standard',
  });
  return { target, environment };
}

describe('the applications store, asked directly about a project out of reach', () => {
  test('answers an Environment of that project as not found, for reading and for every change', async () => {
    const { target, environment } = await seed('hid');
    const restricted: ActorContext = { organizationId: DEFAULT_ORGANIZATION_ID, actor: 'restricted@example.com', hiddenCloudTargetIds: [target.id] };
    const store = applications(harness.pool, restricted);
    const notFound = { message: 'Environment not found.' };

    await expect(store.getEnvironmentOverview(environment.id)).rejects.toBeInstanceOf(EnvironmentNotFound);
    await expect(store.getEnvironmentOverview(environment.id)).rejects.toMatchObject(notFound);
    await expect(store.renameEnvironment(environment.id, { name: 'renamed-env' })).rejects.toMatchObject(notFound);
    await expect(store.setProtectionTier(environment.id, 'protected')).rejects.toMatchObject(notFound);
    await expect(store.deleteEnvironment(environment.id, { confirm: environment.name })).rejects.toMatchObject(notFound);
    // Exactly what an id that names nothing gets.
    await expect(store.getEnvironmentOverview(randomUUID())).rejects.toMatchObject(notFound);

    // Nothing changed, and an account that reaches the project reads it.
    const reaching = applications(harness.pool, { organizationId: DEFAULT_ORGANIZATION_ID, actor: 'reaching@example.com' });
    const overview = await reaching.getEnvironmentOverview(environment.id);
    expect(overview.environment).toMatchObject({ id: environment.id, name: environment.name, protectionTier: 'standard' });
    expect(overview.cloudTarget.id).toBe(target.id);
  });

  test('answers the project itself as not found: its Environments, its default Environment, a new Environment', async () => {
    const { target, environment } = await seed('prj');
    const restricted: ActorContext = { organizationId: DEFAULT_ORGANIZATION_ID, actor: 'restricted@example.com', hiddenCloudTargetIds: [target.id] };
    const store = applications(harness.pool, restricted);
    const notFound = { message: 'Project not found.' };

    await expect(store.listProjectEnvironments(target.id)).rejects.toMatchObject(notFound);
    await expect(store.findDefaultProjectEnvironment(target.id)).rejects.toMatchObject(notFound);
    await expect(store.createProjectEnvironment(target.id, { name: 'second-env', protectionTier: 'standard' })).rejects.toMatchObject(notFound);
    await expect(store.listProjectEnvironments(randomUUID())).rejects.toMatchObject(notFound);

    const reaching = applications(harness.pool, { organizationId: DEFAULT_ORGANIZATION_ID, actor: 'reaching@example.com' });
    expect((await reaching.listProjectEnvironments(target.id)).map(row => row.id)).toEqual([environment.id]);
    expect((await reaching.findDefaultProjectEnvironment(target.id))?.id).toBe(environment.id);
  });

  test('does not let that project be chosen for a new Environment of a grouping, exactly like an id that names nothing', async () => {
    const { target } = await seed('new');
    const restricted: ActorContext = { organizationId: DEFAULT_ORGANIZATION_ID, actor: 'restricted@example.com', hiddenCloudTargetIds: [target.id] };
    const store = applications(harness.pool, restricted);
    const grouping = await store.createApplication({ name: `grouping-${randomUUID().slice(0, 6)}` });
    const refused = { message: 'Select a connected project.' };

    await expect(store.createEnvironment(grouping.id, { name: 'out-of-reach', cloudTargetId: target.id, protectionTier: 'standard' }))
      .rejects.toMatchObject(refused);
    await expect(store.createEnvironment(grouping.id, { name: 'out-of-reach', cloudTargetId: randomUUID(), protectionTier: 'standard' }))
      .rejects.toMatchObject(refused);
    const { rows } = await harness.pool.query('SELECT 1 FROM environments WHERE application_id = $1', [grouping.id]);
    expect(rows).toHaveLength(0);

    // The same choice by an account that reaches the project is taken.
    const reaching = applications(harness.pool, { organizationId: DEFAULT_ORGANIZATION_ID, actor: 'reaching@example.com' });
    const created = await reaching.createEnvironment(grouping.id, { name: 'in-reach', cloudTargetId: target.id, protectionTier: 'standard' });
    expect(created.cloudTargetId).toBe(target.id);
  });
});
