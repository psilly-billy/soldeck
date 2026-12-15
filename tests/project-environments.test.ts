import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ActorContext } from '../packages/core/src/actor';
import {
  createProjectEnvironment, deleteEnvironment, listProjectEnvironments, renameEnvironment,
} from '../apps/web/src/applications-api';
import type { Environment, ProjectEnvironment } from '../packages/core/src/applications';
import { applications } from '../packages/db/src/applications';
import { DEFAULT_ORGANIZATION_ID } from '../packages/db/src/index';
import { createHarness } from './harness';
import { withoutDefaultEnvironment } from './project-registration-fixtures';

function json(body: unknown, method = 'POST') {
  return new Request('http://localhost', {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
}

/** A 409 "Are you sure?" answer naming exactly this warning (packages/core/src/overrides.ts). */
const needs = (code: string) => expect.objectContaining({
  code: 'confirmation_required', warnings: [expect.objectContaining({ code })],
});
const actor = (name: string): ActorContext => ({ actor: `${name}@example.com`, organizationId: DEFAULT_ORGANIZATION_ID });

describe('Project environments', () => {
  let harness: Awaited<ReturnType<typeof createHarness>>;
  const get = async () => applications(harness.pool, DEFAULT_ORGANIZATION_ID);
  const as = (name: string) => async () => applications(harness.pool, actor(name));

  async function registerTarget(projectId: string) {
    const target = await harness.targets.register({ projectId, displayName: projectId, defaultRegion: 'us-central1' });
    // These tests add the environments themselves (an older Soldeck's project had none until opened).
    await withoutDefaultEnvironment(harness.pool, target.id);
    return target;
  }

  async function create(targetId: string, name: string, protectionTier = 'standard', service = get) {
    const response = await createProjectEnvironment(targetId, json({ name, protectionTier }), service);
    expect(response.status).toBe(201);
    return await response.json() as Environment;
  }

  async function list(targetId: string) {
    const response = await listProjectEnvironments(targetId, get);
    expect(response.status).toBe(200);
    return (await response.json() as { environments: ProjectEnvironment[] }).environments;
  }

  async function audit(environmentId: string) {
    const { rows } = await harness.pool.query<{ action: string; details: Record<string, unknown> }>(
      'SELECT action, details FROM audit_log WHERE environment_id = $1 ORDER BY id', [environmentId]);
    return rows;
  }

  beforeAll(async () => {
    harness = await createHarness();
  });

  afterAll(async () => {
    await harness?.close();
  });

  it('lists every environment of a project across groupings, default first, also when disconnected', async () => {
    const target = await registerTarget('list-project');
    const service = await get();
    const other = await service.createApplication({ name: 'aaa-other-grouping' });
    const foreign = await service.createEnvironment(other.id, { name: 'default', cloudTargetId: target.id, protectionTier: 'protected' });
    const staging = await create(target.id, 'staging');
    expect((await list(target.id)).map(env => [env.id, env.isDefault])).toEqual([[staging.id, true], [foreign.id, false]]);

    const primaryDefault = await (await get()).createEnvironment(staging.applicationId,
      { name: 'default', cloudTargetId: target.id, protectionTier: 'standard' });
    const environments = await list(target.id);
    expect(environments[0]).toMatchObject({ id: primaryDefault.id, applicationName: 'list-project', isDefault: true });
    expect(environments.map(env => env.id).sort()).toEqual([primaryDefault.id, foreign.id, staging.id].sort());
    expect(environments.find(env => env.id === foreign.id)).toMatchObject({ applicationName: 'aaa-other-grouping', isDefault: false });

    await harness.targets.disconnect(target.id);
    expect((await list(target.id)).map(env => env.id)).toEqual(environments.map(env => env.id));
    expect(await service.findDefaultProjectEnvironment(target.id)).toMatchObject({ id: primaryDefault.id });
    const disconnected = await service.listDisconnectedProjectEnvironments();
    expect(disconnected).toContainEqual(expect.objectContaining({
      id: target.id, projectId: 'list-project', disconnectedAt: expect.any(Date),
      environments: expect.arrayContaining([expect.objectContaining({ id: foreign.id })]),
    }));

    expect((await listProjectEnvironments(randomUUID(), get)).status).toBe(404);
    expect((await listProjectEnvironments('not-a-uuid', get)).status).toBe(404);
  });

  it('creates environments under the project grouping with project-wide unique names', async () => {
    const target = await registerTarget('create-project');
    const first = await create(target.id, '  preview  ');
    expect(first).toMatchObject({ name: 'preview', cloudTargetId: target.id, protectionTier: 'standard' });
    const { rows: [grouping] } = await harness.pool.query('SELECT name FROM applications WHERE id = $1', [first.applicationId]);
    expect(grouping.name).toBe('create-project');
    expect(await audit(first.id)).toEqual([{ action: 'environment_created', details: { name: 'preview', protectionTier: 'standard', reviewChanges: true } }]);

    // A name already used in another grouping of the same project is rejected too.
    const other = await (await get()).createApplication({ name: 'create-other' });
    await (await get()).createEnvironment(other.id, { name: 'qa', cloudTargetId: target.id, protectionTier: 'standard' });
    const duplicate = await createProjectEnvironment(target.id, json({ name: 'qa', protectionTier: 'standard' }), get);
    expect(duplicate.status).toBe(409);
    expect((await duplicate.json() as { error: string }).error).not.toMatch(/application/i);
    expect((await createProjectEnvironment(target.id, json({ name: '', protectionTier: 'standard' }), get)).status).toBe(400);
    expect((await createProjectEnvironment(target.id, json({ name: 'x', protectionTier: 'bogus' }), get)).status).toBe(400);
    expect((await createProjectEnvironment(randomUUID(), json({ name: 'x' }), get)).status).toBe(404);

    // Reviewing off for a new environment asks first, as in Settings; nothing is saved until it is accepted.
    const unasked = await createProjectEnvironment(target.id, json({ name: 'fast', reviewChanges: false }), get);
    expect(unasked.status).toBe(409);
    expect((await unasked.json() as { warnings: { code: string }[] }).warnings.map(warning => warning.code)).toEqual(['review_changes_off']);
    expect((await harness.pool.query('SELECT 1 FROM environments WHERE cloud_target_id = $1 AND name = $2', [target.id, 'fast'])).rowCount).toBe(0);
    const fast = await createProjectEnvironment(target.id, json({ name: 'fast', reviewChanges: false, confirmOverrides: ['review_changes_off'] }), get);
    expect(fast.status).toBe(201);
    expect(await fast.json()).toMatchObject({ name: 'fast', reviewChanges: false });

    // Any signed-in account may create a protected Environment: Soldeck has no roles of its own.
    expect((await createProjectEnvironment(target.id, json({ name: 'locked', protectionTier: 'protected' }), as('operator'))).status).toBe(201);
    expect((await createProjectEnvironment(target.id, json({ name: 'viewer', protectionTier: 'standard' }), as('viewer'))).status).toBe(201);
    await create(target.id, 'operator-made', 'standard', as('operator'));
    expect(await create(target.id, 'prod', 'protected', as('admin'))).toMatchObject({ protectionTier: 'protected' });

    await harness.targets.disconnect(target.id);
    expect((await createProjectEnvironment(target.id, json({ name: 'late' }), get)).status).toBe(400);
  });

  it('renames environments with project-wide uniqueness, teardown and protection gates', async () => {
    const target = await registerTarget('rename-project');
    const dev = await create(target.id, 'dev');
    await create(target.id, 'qa');
    const prod = await create(target.id, 'prod', 'protected');

    const renamed = await renameEnvironment(dev.id, json({ name: 'development' }, 'PATCH'), get);
    expect(renamed.status).toBe(200);
    expect(await renamed.json()).toEqual({ ...dev, name: 'development' });
    expect(await audit(dev.id)).toContainEqual({ action: 'environment_renamed', details: { previousName: 'dev', name: 'development' } });

    expect((await renameEnvironment(dev.id, json({ name: 'qa' }, 'PATCH'), get)).status).toBe(409);
    expect((await renameEnvironment(dev.id, json({ name: ' ' }, 'PATCH'), get)).status).toBe(400);
    expect((await renameEnvironment(randomUUID(), json({ name: 'x' }, 'PATCH'), get)).status).toBe(404);
    // Any signed-in account may rename a protected Environment.
    expect((await renameEnvironment(prod.id, json({ name: 'production' }, 'PATCH'), as('operator'))).status).toBe(200);
    expect((await renameEnvironment(dev.id, json({ name: 'dev-2' }, 'PATCH'), as('viewer'))).status).toBe(200);

    await harness.pool.query(`INSERT INTO environment_teardowns (organization_id, environment_id, status)
      VALUES ($1, $2, 'destroying')`, [DEFAULT_ORGANIZATION_ID, dev.id]);
    expect((await renameEnvironment(dev.id, json({ name: 'dev-3' }, 'PATCH'), get)).status).toBe(409);
  });

  it('deletes one environment only after typed confirmation and every safety gate', async () => {
    const target = await registerTarget('delete-project');
    const keep = await create(target.id, 'default');
    const doomed = await create(target.id, 'staging');
    const keys = [DEFAULT_ORGANIZATION_ID, doomed.id];
    const remove = (id: string, confirmationText: string, service = get) =>
      deleteEnvironment(id, json({ confirmationText }, 'DELETE'), service);

    expect((await remove(doomed.id, 'wrong')).status).toBe(400);
    expect((await remove(randomUUID(), 'x')).status).toBe(404);

    // Active teardown.
    const { rows: [teardown] } = await harness.pool.query<{ id: string }>(`INSERT INTO environment_teardowns
      (organization_id, environment_id, status) VALUES ($1, $2, 'auditing') RETURNING id`, keys);
    expect((await remove(doomed.id, 'staging')).status).toBe(409);
    await harness.pool.query(`UPDATE environment_teardowns SET status = 'destroyed' WHERE id = $1`, [teardown.id]);

    // Live Managed Resource: an "Are you sure?" warning, and nothing is deleted without it.
    const { rows: [resource] } = await harness.pool.query<{ id: string }>(`INSERT INTO managed_resources
      (organization_id, environment_id, resource_type, name, spec, applied_spec, status)
      VALUES ($1, $2, 'service', 'live-service', '{}', '{}', 'healthy') RETURNING id`, keys);
    const live = await remove(doomed.id, 'staging');
    expect(live.status).toBe(409);
    expect(await live.json()).toMatchObject(needs('in_use'));
    expect((await list(target.id)).map(env => env.id)).toContain(doomed.id);

    // Active structural change.
    await harness.pool.query('UPDATE managed_resources SET applied_spec = NULL WHERE id = $1', [resource.id]);
    const { rows: [change] } = await harness.pool.query<{ id: string }>(`INSERT INTO structural_changes
      (organization_id, environment_id, resource_id, action, status) VALUES ($1, $2, $3, 'destroy', 'planning') RETURNING id`,
    [...keys, resource.id]);
    expect((await remove(doomed.id, 'staging')).status).toBe(409);
    await harness.pool.query(`UPDATE structural_changes SET status = 'succeeded' WHERE id = $1`, [change.id]);

    // Active ownership change.
    const { rows: [ownership] } = await harness.pool.query<{ id: string }>(`INSERT INTO resource_ownership_changes
      (organization_id, environment_id, cloud_target_id, actor, request_id, request_digest, action, status,
       project_id, region, native_name, managed_resource_id)
      VALUES ($1, $2, $3, 'operator', $4, 'digest', 'release', 'planning', $5, 'us-central1', 'live-service', $6) RETURNING id`,
    [...keys, target.id, randomUUID(), target.projectId, resource.id]);
    const owned = await remove(doomed.id, 'staging');
    expect(owned.status).toBe(409);
    expect((await owned.json() as { error: string }).error).toMatch(/ownership/);
    await harness.pool.query(`UPDATE resource_ownership_changes SET status = 'succeeded' WHERE id = $1`, [ownership.id]);

    const deleted = await remove(doomed.id, 'staging');
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toEqual({ deleted: true });
    expect(await audit(doomed.id)).toContainEqual({ action: 'environment_deleted', details: { name: 'staging', protectionTier: 'standard' } });
    expect((await list(target.id)).map(env => env.id)).toEqual([keep.id]);
    const { rowCount } = await harness.pool.query('SELECT 1 FROM applications WHERE id = $1', [doomed.applicationId]);
    expect(rowCount).toBe(1);

    // The only environment of a connected project: asked first (it used to be refused), deleted once confirmed.
    const last = await remove(keep.id, 'default');
    expect(last.status).toBe(409);
    expect(await last.json()).toMatchObject({
      code: 'confirmation_required',
      warnings: [{
        code: 'only_environment',
        message: 'default is the only environment of this project. The project page then offers to create a new empty one named default.',
      }],
    });
    expect((await list(target.id)).map(env => env.id)).toEqual([keep.id]);
    const confirmed = await deleteEnvironment(keep.id,
      json({ confirmationText: 'default', confirmOverrides: ['only_environment'] }, 'DELETE'), get);
    expect(confirmed.status).toBe(200);
    expect(await list(target.id)).toEqual([]);
    expect(await audit(keep.id)).toContainEqual({
      action: 'environment_deleted', details: { name: 'default', protectionTier: 'standard', acceptedOverrides: ['only_environment'] },
    });
    // The project is still connected and takes a fresh environment (what opening the project does).
    expect(await (await get()).findDefaultProjectEnvironment(target.id)).toBeNull();
    const fresh = await create(target.id, 'default');

    // A disconnected project loses its last environment without the question.
    await harness.targets.disconnect(target.id);
    expect((await remove(fresh.id, 'default')).status).toBe(200);
    expect(await list(target.id)).toEqual([]);
  });

  it('lets any signed-in account delete a Protected environment after typing its name', async () => {
    const target = await registerTarget('delete-protected');
    await create(target.id, 'default');
    const prod = await create(target.id, 'prod', 'protected');
    expect((await deleteEnvironment(prod.id, json({ confirmationText: 'prod' }, 'DELETE'), as('viewer'))).status).toBe(200);
  });

  it('deletes an environment that still has Managed Resources once the warning is accepted, and records the override', async () => {
    const target = await registerTarget('delete-in-use');
    await create(target.id, 'default');
    const busy = await create(target.id, 'busy');
    await harness.pool.query(`INSERT INTO managed_resources
      (organization_id, environment_id, resource_type, name, spec, applied_spec, status)
      VALUES ($1, $2, 'service', 'still-running', '{}', '{}', 'healthy')`, [DEFAULT_ORGANIZATION_ID, busy.id]);
    const deleted = await deleteEnvironment(busy.id, json({ confirmationText: 'busy', confirmOverrides: ['in_use'] }, 'DELETE'), get);
    expect(deleted.status).toBe(200);
    expect(await audit(busy.id)).toContainEqual({ action: 'environment_deleted',
      details: { name: 'busy', protectionTier: 'standard', acceptedOverrides: ['in_use'] } });
    expect((await list(target.id)).map(env => env.id)).not.toContain(busy.id);
  });
});
