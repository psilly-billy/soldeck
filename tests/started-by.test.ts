import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { postDeployment } from '../apps/web/src/deployments-api';
import { createOperationHandler } from '../apps/web/src/operations-api';
import type { ActorContext } from '../packages/core/src/actor';
import { type Deployment } from '../packages/core/src/deployments';
import { FakeGitProviderAdapter } from '../packages/core/src/fakes/deployments';
import type { OperationRecord } from '../packages/core/src/operations';
import { applications } from '../packages/db/src/applications';
import { deployments, ensureDeploymentQueue } from '../packages/db/src/deployments';
import { DEFAULT_ORGANIZATION_ID } from '../packages/db/src/index';
import { day2Operations, ensureOperationsQueue } from '../packages/db/src/operations';
import { createHarness } from './harness';

const organizationId = DEFAULT_ORGANIZATION_ID;
const operator = { organizationId, actor: 'operator@example.test' } as const;
/** Requests act as the signed-in Google account (the default test session). */
const signedIn = 'you@example.com';
const commit = 'c'.repeat(40);

function post(url: string, body: unknown) {
  return new Request(url, {
    method: 'POST', body: JSON.stringify(body),
    headers: { 'content-type': 'application/json' },
  });
}

describe('who started an Operation or Deployment', () => {
  let harness: Awaited<ReturnType<typeof createHarness>>;
  let environmentId: string;
  let serviceId: string;
  let databaseId: string;
  const git = new FakeGitProviderAdapter('started-by-secret');

  beforeAll(async () => {
    harness = await createHarness();
    await ensureDeploymentQueue(harness.boss);
    await ensureOperationsQueue(harness.boss);
    const target = await harness.targets.register({ projectId: 'started-by-test', displayName: 'Started by', defaultRegion: 'us-central1' });
    const apps = applications(harness.pool, organizationId);
    const app = await apps.createApplication({ name: 'started-by' });
    const environment = await apps.createEnvironment(app.id, { name: 'dev', protectionTier: 'standard', cloudTargetId: target.id });
    environmentId = environment.id;
    const { rows } = await harness.pool.query<{ id: string }>(
      `INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, spec, applied_spec, status)
       VALUES ($1, $2, 'service', 'web', '{}', '{}', 'healthy'), ($1, $2, 'database', 'orders', '{}', '{}', 'healthy')
       RETURNING id`, [organizationId, environmentId]);
    [serviceId, databaseId] = rows.map(row => row.id);
    await deployments(harness.pool, harness.boss, organizationId).configureGitSource(serviceId,
      { sourceType: 'git_cloud_build', repo: 'acme/web', branch: 'main', buildStrategy: 'buildpacks' });
    git.commits.set('acme/web:main', commit);
  });

  afterAll(async () => {
    await harness?.close();
  });

  const stored = async (table: 'operations' | 'deployments', id: string) => (await harness.pool.query(
    `SELECT started_by_kind AS kind, started_by_details AS details FROM ${table} WHERE id = $1`, [id])).rows[0];

  it('records the signed-in operator on an Operation, from the session and never the body', async () => {
    const service = async (actor: ActorContext) => day2Operations(harness.pool, harness.boss, actor);
    const injected = await createOperationHandler(post('http://localhost/api/operations', {
      operationType: 'db_backup', ownership: 'managed', resourceId: databaseId, startedBy: { kind: 'system' },
    }), service);
    expect(injected.status).toBe(400);

    const response = await createOperationHandler(post('http://localhost/api/operations', {
      operationType: 'db_backup', ownership: 'managed', resourceId: databaseId,
    }), service);
    expect(response.status).toBe(202);
    const created = await response.json() as OperationRecord;
    expect(created.startedBy).toEqual({ kind: 'operator', name: signedIn });
    await expect(stored('operations', created.id)).resolves.toEqual({ kind: 'operator', details: { name: signedIn } });
    await expect((await service(operator)).getOperation(created.id)).resolves.toMatchObject({
      startedBy: { kind: 'operator', name: signedIn },
    });
    // Finished, so it no longer locks the Environment for the Deployments below.
    await harness.pool.query(`UPDATE operations SET status = 'succeeded', completed_at = now() WHERE id = $1`, [created.id]);
  });

  it('records the signed-in operator on a Deployment, ignoring an actor in the body', async () => {
    const get = async (actor: ActorContext) => deployments(harness.pool, harness.boss, actor);
    const response = await postDeployment(environmentId, post('http://localhost', {
      action: 'deploy', managedResourceId: serviceId, actor: 'mallory', startedBy: { kind: 'github_push', login: 'mallory' },
    }), get, git);
    const deployment = await response.json() as Deployment;
    expect(response.status, JSON.stringify(deployment)).toBe(202);
    expect(deployment).toMatchObject({ actor: signedIn, startedBy: { kind: 'operator', name: signedIn } });
    await expect(stored('deployments', deployment.id)).resolves.toEqual({ kind: 'operator', details: { name: signedIn } });
    await expect((await get(operator)).getDeployment(deployment.id)).resolves.toMatchObject({
      startedBy: { kind: 'operator', name: signedIn },
    });
    // Activity reads it from the request entry.
    const { rows: [audit] } = await harness.pool.query(`SELECT actor, details->'startedBy' AS "startedBy" FROM audit_log
      WHERE action = 'deployment_requested' AND details->>'deploymentId' = $1`, [deployment.id]);
    expect(audit).toEqual({ actor: signedIn, startedBy: { kind: 'operator', name: signedIn } });
  });

  it('records a GitHub push with its sender, repository and branch', async () => {
    const store = deployments(harness.pool, harness.boss, { actor: 'github-webhook', organizationId });
    const push = 'd'.repeat(40);
    git.commits.set('acme/web:main', push);
    const [deployment] = await store.handleGitWebhook(new Headers(), new Uint8Array(), {
      resolveCommit: async () => push,
      verifyPush: async () => ({ repo: 'acme/web', branch: 'main', commitSha: push, actor: 'github:octocat', sender: 'octocat' }),
    });
    expect(deployment).toMatchObject({
      actor: 'github:octocat', startedBy: { kind: 'github_push', login: 'octocat', repository: 'acme/web', branch: 'main' },
    });
    await expect(stored('deployments', deployment.id)).resolves.toEqual({
      kind: 'github_push', details: { login: 'octocat', repository: 'acme/web', branch: 'main' },
    });
  });

  it('reads Operations stored without an initiator from the requesting operator, else as unknown', async () => {
    const insert = async (requestedBy: string | null, parameters: object) => (await harness.pool.query<{ id: string }>(
      `INSERT INTO operations (organization_id, operation_type, ownership, resource_id, resource_name, cloud_target_id,
         status, parameters, requested_by) SELECT $1, 'db_start', 'managed', $2, 'orders', cloud_target_id, 'succeeded', $3, $4
       FROM environments WHERE id = $5 RETURNING id`,
      [organizationId, databaseId, parameters, requestedBy, environmentId])).rows[0].id;
    const service = day2Operations(harness.pool, harness.boss, operator);
    await expect(service.getOperation(await insert('legacy@example.test', {}))).resolves.toMatchObject({
      startedBy: { kind: 'operator', name: 'legacy@example.test' },
    });
    await expect(service.getOperation(await insert(null, { authorization: { actor: 'bucket@example.test' } })))
      .resolves.toMatchObject({ startedBy: { kind: 'operator', name: 'bucket@example.test' } });
    await expect(service.getOperation(await insert(null, {}))).resolves.toMatchObject({ startedBy: null });
  });

  it('rejects an unknown kind or non-object details at the database', async () => {
    await expect(harness.pool.query(`UPDATE deployments SET started_by_kind = 'admin' WHERE managed_resource_id = $1`, [serviceId]))
      .rejects.toMatchObject({ code: '23514' });
    await expect(harness.pool.query(`UPDATE deployments SET started_by_details = '"text"' WHERE managed_resource_id = $1`, [serviceId]))
      .rejects.toMatchObject({ code: '23514' });
    await expect(harness.pool.query(`UPDATE operations SET started_by_kind = 'admin' WHERE resource_id = $1`, [databaseId]))
      .rejects.toMatchObject({ code: '23514' });
  });
});
