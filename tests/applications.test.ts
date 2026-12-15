import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createApplication, createEnvironment, listApplications, listEnvironments,
  renameApplication, requestApplicationDeletion, setProtectionTier, viewApplication, viewEnvironment,
} from '../apps/web/src/applications-api';
import type { Application, Environment } from '../packages/core/src/applications';
import { applications } from '../packages/db/src/applications';
import { applicationDeletions } from '../packages/db/src/application-deletion';
import { DEFAULT_ORGANIZATION_ID } from '../packages/db/src/index';
import { createHarness } from './harness';
import { withoutDefaultEnvironment } from './project-registration-fixtures';

/** A 409 "Are you sure?" answer naming exactly this warning (packages/core/src/overrides.ts). */
const needs = (code: string) => expect.objectContaining({
  code: 'confirmation_required', warnings: [expect.objectContaining({ code })],
});

function json(body: unknown) {
  return new Request('http://localhost', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
}

/** `DELETE /api/applications/{id}` with a JSON body. */
function deleteRequest(body: unknown) {
  return new Request('http://localhost', {
    method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
}

describe('Applications and Environments', () => {
  let harness: Awaited<ReturnType<typeof createHarness>>;
  const otherOrganizationId = randomUUID();
  const get = async () => applications(harness.pool, DEFAULT_ORGANIZATION_ID);
  const getOther = async () => applications(harness.pool, otherOrganizationId);
  const getDeletions = async () => applicationDeletions(harness.pool, harness.boss, DEFAULT_ORGANIZATION_ID);

  /** A project with no environment yet: these tests add the groupings and environments themselves. */
  async function registerTarget(projectId: string, targets = harness.targets) {
    const target = await targets.register({ projectId, displayName: projectId, defaultRegion: 'us-central1' });
    await withoutDefaultEnvironment(harness.pool, target.id);
    return target;
  }

  async function addApplication(name: string, service = get) {
    const response = await createApplication(json({ name }), service);
    expect(response.status).toBe(201);
    return await response.json() as Application;
  }

  async function addEnvironment(applicationId: string, name: string, cloudTargetId: string, protectionTier = 'standard', extra: object = {}) {
    const response = await createEnvironment(applicationId, json({ name, cloudTargetId, protectionTier, ...extra }), get);
    expect(response.status).toBe(201);
    return await response.json() as Environment;
  }

  beforeAll(async () => {
    harness = await createHarness();
    await registerTarget('foundation-target');
    await harness.pool.query('INSERT INTO organizations (id, name) VALUES ($1, $2)', [otherOrganizationId, 'Other Organization']);
  });

  afterAll(async () => {
    await harness?.close();
  });

  it('creates, lists, views and renames Applications within their Organization', async () => {
    const app = await addApplication('  Payments  ');
    const other = await addApplication('Payments', getOther);
    expect(app.name).toBe('Payments');
    expect((await createApplication(json({ name: 'Payments' }), get)).status).toBe(409);
    expect((await createApplication(json({ name: ' ' }), get)).status).toBe(400);
    expect(await (await viewApplication(app.id, get)).json()).toEqual(app);
    expect(await (await listApplications(getOther)).json()).toEqual([other]);
    expect((await viewApplication(other.id, get)).status).toBe(404);
    expect((await renameApplication(app.id, json({ name: 'Unauthorized' }), getOther)).status).toBe(404);
    expect(await (await renameApplication(app.id, json({ name: 'Billing' }), get)).json()).toEqual({
      ...app, name: 'Billing',
    });
    expect(await (await listApplications(get)).json()).toEqual([{ ...app, name: 'Billing' }]);
    const audit = await harness.pool.query(
      'SELECT action, details FROM audit_log WHERE organization_id = $1 AND application_id = $2 ORDER BY id',
      [DEFAULT_ORGANIZATION_ID, app.id],
    );
    expect(audit.rows).toEqual([
      { action: 'application_created', details: { name: 'Payments' } },
      { action: 'application_renamed', details: { previousName: 'Payments', name: 'Billing' } },
    ]);
    expect(await harness.targets.auditLog()).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: 'registered', details: { projectId: 'foundation-target', displayName: 'foundation-target', defaultRegion: 'us-central1' } }),
    ]));
  });

  it('shares or isolates Cloud Targets and rejects cross-Organization and disconnected bindings', async () => {
    const app = await addApplication('Store');
    const shared = await registerTarget('shared-target');
    const isolated = await registerTarget('isolated-target');
    const foreign = await registerTarget('foreign-target', harness.forOrganization(otherOrganizationId));

    const dev = await addEnvironment(app.id, 'dev', shared.id);
    const staging = await addEnvironment(app.id, 'staging', shared.id);
    const prod = await addEnvironment(app.id, 'prod', isolated.id, 'protected');
    expect(await (await listEnvironments(app.id, get)).json()).toEqual([
      expect.objectContaining({ id: dev.id, cloudTargetId: shared.id, protectionTier: 'standard' }),
      expect.objectContaining({ id: prod.id, cloudTargetId: isolated.id, protectionTier: 'protected' }),
      expect.objectContaining({ id: staging.id, cloudTargetId: shared.id, protectionTier: 'standard' }),
    ]);
    const input = (cloudTargetId: string) => json({ name: 'preview', cloudTargetId, protectionTier: 'standard' });
    expect((await createEnvironment(app.id, input(foreign.id), get)).status).toBe(400);
    expect((await createEnvironment(app.id, input(foreign.id), getOther)).status).toBe(404);
    expect((await listEnvironments(app.id, getOther)).status).toBe(404);
    expect((await viewEnvironment(prod.id, getOther)).status).toBe(404);
    expect((await setProtectionTier(prod.id, json({ protectionTier: 'standard' }), getOther)).status).toBe(404);
    expect((await createEnvironment(app.id, json({ name: 'dev', cloudTargetId: shared.id, protectionTier: 'standard' }), get)).status).toBe(409);

    await harness.targets.disconnect(shared.id);
    expect((await createEnvironment(app.id, input(shared.id), get)).status).toBe(400);
    expect(await (await viewEnvironment(dev.id, get)).json()).toMatchObject({
      cloudTarget: { id: shared.id, disconnectedAt: expect.any(String) },
    });
  });

  it('blocks application deletion during post-teardown audit after resource pruning', async () => {
    const app = await addApplication('Auditing application');
    const target = await registerTarget('auditing-delete-target');
    const environment = await addEnvironment(app.id, 'staging', target.id);
    await harness.pool.query(`INSERT INTO environment_teardowns (organization_id, environment_id, status)
      VALUES ($1, $2, 'auditing')`, [DEFAULT_ORGANIZATION_ID, environment.id]);

    const response = await requestApplicationDeletion(app.id, deleteRequest({ confirmOverrides: ['permanent_delete'] }), getDeletions);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'deletion_blocked', error: expect.stringContaining('Something is still running in staging') });
    expect((await viewEnvironment(environment.id, get)).status).toBe(200);
  });

  it('deletes an Application with nothing in Google Cloud, and its Environment teardown history, after a simple confirmation', async () => {
    const app = await addApplication('Torn down');
    const target = await registerTarget('teardown-target');
    const environment = await addEnvironment(app.id, 'staging', target.id);
    const keys = [DEFAULT_ORGANIZATION_ID, environment.id];
    await harness.pool.query(`INSERT INTO environment_teardowns (organization_id, environment_id, status)
      VALUES ($1, $2, 'destroyed')`, keys);
    const { rows: [resource] } = await harness.pool.query<{ id: string }>(`
      INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, spec, status)
      VALUES ($1, $2, 'service', 'removed-service', '{}', 'healthy') RETURNING id`, keys);
    const resourceKeys = [...keys, resource.id];
    await harness.pool.query(`INSERT INTO deployment_sources (organization_id, environment_id, managed_resource_id, config)
      VALUES ($1, $2, $3, '{}')`, resourceKeys);
    await harness.pool.query(`INSERT INTO deployments
      (organization_id, environment_id, managed_resource_id, source_config, commit_sha, actor, status)
      VALUES ($1, $2, $3, '{}', 'commit', 'local operator', 'succeeded')`, resourceKeys);

    // A bare request never deletes anything.
    const bare = await requestApplicationDeletion(app.id, deleteRequest({}), getDeletions);
    expect(bare.status).toBe(409);
    expect(await bare.json()).toMatchObject({ code: 'confirmation_required', warnings: [expect.objectContaining({ code: 'permanent_delete' })] });
    expect((await viewApplication(app.id, get)).status).toBe(200);

    const response = await requestApplicationDeletion(app.id, deleteRequest({ confirmOverrides: ['permanent_delete'] }), getDeletions);
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ deleted: true, deletion: null });
    expect((await viewApplication(app.id, get)).status).toBe(404);
    const history = await harness.pool.query('SELECT 1 FROM environment_teardowns WHERE environment_id = $1', [environment.id]);
    expect(history.rowCount).toBe(0);
  });

  it('preserves ownership and audit history after a released adoption', async () => {
    const app = await addApplication('Released adoption');
    const target = await registerTarget('released-target');
    const environment = await addEnvironment(app.id, 'staging', target.id);
    const keys = [DEFAULT_ORGANIZATION_ID, environment.id];
    const { rows: [{ id }] } = await harness.pool.query<{ id: string }>(`
      INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, spec, applied_spec, status, compute_driver, adoption, released_at)
      VALUES ($1, $2, 'service', 'adopted', '{}', '{}', 'healthy', 'cloud_run', $3, now()) RETURNING id`,
    [...keys, { identity: { projectId: target.projectId, region: target.defaultRegion, nativeName: 'adopted' } }]);
    const store = await getDeletions();
    const confirmed = new Set(['permanent_delete']);
    const { rows: [{ id: changeId }] } = await harness.pool.query<{ id: string }>(`
      INSERT INTO resource_ownership_changes (organization_id, environment_id, cloud_target_id, actor, request_id,
        request_digest, action, status, project_id, region, native_name, managed_resource_id)
      VALUES ($1, $2, $3, 'operator', $4, 'digest', 'release', 'planning', $5, $6, 'adopted', $7) RETURNING id`,
    [...keys, target.id, randomUUID(), target.projectId, target.defaultRegion, id]);
    // An ownership change in progress is a hard refusal (one operation at a time), not a warning.
    await expect(store.request(app.id, {}, confirmed)).rejects.toMatchObject({ code: 'deletion_blocked', status: 409 });
    await harness.pool.query("UPDATE resource_ownership_changes SET status = 'succeeded' WHERE id = $1", [changeId]);
    await expect(store.request(app.id, {}, confirmed)).resolves.toEqual({ deleted: true, deletion: null });
    await expect(harness.pool.query('SELECT environment_id, status FROM resource_ownership_changes WHERE id = $1', [changeId]))
      .resolves.toMatchObject({ rows: [{ environment_id: null, status: 'succeeded' }] });
    await expect(harness.pool.query('SELECT action FROM audit_log WHERE application_id = $1 ORDER BY id', [app.id]))
      .resolves.toMatchObject({ rows: [{ action: 'application_created' }, { action: 'environment_created' }, { action: 'application_deletion_completed' }] });
  });

  it('never removes only the records of an Application that still has resources in Google Cloud', async () => {
    const app = await addApplication('In use');
    const target = await registerTarget('in-use-target');
    const environment = await addEnvironment(app.id, 'staging', target.id);
    await harness.pool.query(`INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, spec, applied_spec, status)
      VALUES ($1, $2, 'service', 'live', '{}', '{}', 'healthy')`, [DEFAULT_ORGANIZATION_ID, environment.id]);
    const store = await getDeletions();
    // The simple confirmation is not enough: the typed name is needed, and nothing is deleted without it.
    await expect(store.request(app.id, {}, new Set(['permanent_delete', 'in_use'])))
      .rejects.toMatchObject({ code: 'application_name_required', status: 400 });
    expect((await viewApplication(app.id, get)).status).toBe(200);
    expect((await viewEnvironment(environment.id, get)).status).toBe(200);
  });

  it('propagates a live resource query failure and preserves the application', async () => {
    const app = await addApplication('Query failure');
    const target = await registerTarget('failed-query-target');
    await addEnvironment(app.id, 'staging', target.id);
    await harness.pool.query('ALTER TABLE managed_resources RENAME TO unavailable_managed_resources');
    try {
      await expect((await getDeletions()).request(app.id, {}, new Set(['permanent_delete']))).rejects.toMatchObject({ code: '42P01' });
      expect((await viewApplication(app.id, get)).status).toBe(200);
    } finally {
      await harness.pool.query('ALTER TABLE unavailable_managed_resources RENAME TO managed_resources');
    }
  });

  it('reviews the changes of a new environment unless the request turns it off, which asks first', async () => {
    const app = await addApplication('Review default');
    const target = await registerTarget('review-default-target');
    // A missing field means on: a change then waits at its preview.
    expect(await addEnvironment(app.id, 'unsaid', target.id)).toMatchObject({ protectionTier: 'standard', reviewChanges: true });

    // Off at creation asks the same question as turning it off in Settings, before anything is saved.
    const asked = await createEnvironment(app.id, json({ name: 'unreviewed', cloudTargetId: target.id, protectionTier: 'standard', reviewChanges: false }), get);
    expect(asked.status).toBe(409);
    const body = await asked.json();
    expect(body).toMatchObject(needs('review_changes_off'));
    expect(body.warnings[0].message).toBe('Changes in unreviewed will apply as soon as their preview is ready, without waiting for you.');
    expect((await harness.pool.query('SELECT 1 FROM environments WHERE application_id = $1 AND name = $2', [app.id, 'unreviewed'])).rowCount).toBe(0);

    const off = await addEnvironment(app.id, 'unreviewed', target.id, 'standard', { reviewChanges: false, confirmOverrides: ['review_changes_off'] });
    expect(off.reviewChanges).toBe(false);
    const { rows: [created] } = await harness.pool.query(
      `SELECT details FROM audit_log WHERE environment_id = $1 AND action = 'environment_created'`, [off.id]);
    expect(created.details).toEqual({ name: 'unreviewed', protectionTier: 'standard', reviewChanges: false, acceptedOverrides: ['review_changes_off'] });

    // A Protected environment always reviews, whatever the request says, and asks nothing.
    expect(await addEnvironment(app.id, 'guarded', target.id, 'protected', { reviewChanges: false })).toMatchObject({ reviewChanges: true });
  });

  it('shows Environment overview data and audits both protection transitions', async () => {
    const app = await addApplication('Accounts');
    const target = await registerTarget('accounts-target');
    const environment = await addEnvironment(app.id, 'production', target.id, 'standard',
      { reviewChanges: false, confirmOverrides: ['review_changes_off'] });
    expect((await setProtectionTier(environment.id, json({ protectionTier: 'invalid' }), get)).status).toBe(400);

    // Turning protection off is an "Are you sure?" warning: nothing changes until it is accepted.
    expect((await setProtectionTier(environment.id, json({ protectionTier: 'protected' }), get)).status).toBe(200);
    const unconfirmed = await setProtectionTier(environment.id, json({ protectionTier: 'standard' }), get);
    expect(unconfirmed.status).toBe(409);
    expect(await unconfirmed.json()).toMatchObject(needs('protected_environment'));
    expect(await (await viewEnvironment(environment.id, get)).json()).toMatchObject({
      environment: { protectionTier: 'protected' },
    });

    // Lowering a Protected Environment keeps reviewing its changes on: it always reviewed them.
    for (const [protectionTier, reviewChanges] of [['protected', false], ['standard', true], ['standard', true]] as const) {
      const response = await setProtectionTier(environment.id, json({ protectionTier, confirmOverrides: ['protected_environment'] }), get);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ...environment, protectionTier, reviewChanges });
      expect(await (await viewEnvironment(environment.id, get)).json()).toMatchObject({
        environment: { ...environment, protectionTier, reviewChanges },
      });
    }

    const overview = await (await viewEnvironment(environment.id, get)).json();
    expect(overview).toMatchObject({
      environment: { ...environment, reviewChanges: true },
      cloudTarget: { id: target.id, projectId: 'accounts-target', defaultRegion: 'us-central1', status: 'verifying' },
      managedResources: [],
      recentDeployments: [],
      recentOperations: [],
      recentAuditEntries: [
        { actor: 'local operator', action: 'environment_review_changed', outcome: 'succeeded',
          details: { previous: false, reviewChanges: true } },
        { actor: 'local operator', action: 'environment_protection_changed', outcome: 'succeeded',
          details: { previousTier: 'protected', protectionTier: 'standard', acceptedOverrides: ['protected_environment'] } },
        { action: 'environment_protection_changed', details: { previousTier: 'standard', protectionTier: 'protected' } },
        { action: 'environment_created' },
      ],
    });
    await expect(harness.pool.query('DELETE FROM audit_log WHERE environment_id = $1', [environment.id]))
      .rejects.toThrow('Audit Log is append-only');
  });
});
