import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { applications, cloudTargets, DEFAULT_ORGANIZATION_ID } from '../packages/db/src/index';
import type { ActorContext } from '../packages/core/src/actor';
import { DISCONNECT_CONFIRMATION_CODE, type ProjectDisconnectPreview } from '../packages/core/src/project-disconnect';
import { auditLogExplorer } from '../packages/db/src/audit-log';
import { changeCloudTarget, previewDisconnect } from '../apps/web/src/cloud-target-api';
import { createHarness } from './harness';

// Requests are built and handed to the route functions directly: no server is involved.
const BASE = 'http://127.0.0.1:3999';

let harness: Awaited<ReturnType<typeof createHarness>>;
beforeAll(async () => { harness = await createHarness(); }, 30_000);
afterAll(async () => { await harness?.close(); }, 30_000);

let serial = 0;
async function newProject() {
  const projectId = `disconnect-project-${String(++serial).padStart(4, '0')}`;
  const target = await harness.targets.register({ projectId, displayName: `Disconnect ${serial}`, defaultRegion: 'europe-west1' });
  return { target, projectId };
}

async function newEnvironment(targetId: string, name: string) {
  return applications(harness.pool, DEFAULT_ORGANIZATION_ID).createProjectEnvironment(targetId, { name, protectionTier: 'standard' });
}

const get = (actor?: Partial<ActorContext>) => async (signedIn: ActorContext) =>
  cloudTargets(harness.pool, harness.boss, { ...signedIn, ...actor });

function disconnect(targetId: string, body?: unknown, init: RequestInit = {}, actor?: Partial<ActorContext>) {
  const request = new Request(`${BASE}/api/cloud-targets/${targetId}`, {
    method: 'DELETE',
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    ...init,
  });
  return changeCloudTarget(targetId, 'disconnect', request, get(actor));
}

function preview(targetId: string, actor?: Partial<ActorContext>) {
  return previewDisconnect(targetId, new Request(`${BASE}/api/cloud-targets/${targetId}/disconnection`), get(actor));
}

async function connected(targetId: string) {
  const { rows: [row] } = await harness.pool.query<{ connected: boolean }>(
    'SELECT disconnected_at IS NULL AS connected FROM cloud_targets WHERE id = $1', [targetId]);
  return row?.connected;
}

async function disconnectEntries(cloudTargetId: string) {
  return (await auditLogExplorer(harness.pool, DEFAULT_ORGANIZATION_ID).query({ cloudTargetId, limit: 100 })).entries
    .filter(entry => entry.action === 'disconnected');
}

describe('disconnecting a project Soldeck still manages resources in', () => {
  test('a bare request is refused with what keeps running and billing; a wrong project ID is refused; the typed project ID disconnects it and Activity records it', async () => {
    const { target, projectId } = await newProject();
    const prod = await newEnvironment(target.id, 'prod');
    const staging = await newEnvironment(target.id, 'staging');
    await harness.pool.query(`INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, spec, applied_spec, status)
      VALUES ($1, $2, 'service', 'web', '{}', '{}', 'healthy'), ($1, $2, 'service', 'api', '{}', '{}', 'healthy'),
        ($1, $3, 'database', 'main', '{}', '{}', 'healthy')`, [DEFAULT_ORGANIZATION_ID, prod.id, staging.id]);
    // Never applied, so not in Google Cloud: not counted.
    await harness.pool.query(`INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, spec, status)
      VALUES ($1, $2, 'bucket', 'never-made', '{}', 'healthy')`, [DEFAULT_ORGANIZATION_ID, staging.id]);

    const expected: ProjectDisconnectPreview = {
      cloudTargetId: target.id, projectId, displayName: target.displayName,
      managed: [{ resourceType: 'database', count: 1 }, { resourceType: 'service', count: 2 }],
      waitingChanges: 0, confirmationRequired: true,
      message: `Soldeck manages 1 Cloud SQL database and 2 Cloud Run services in ${projectId}. Disconnecting deletes nothing in ` +
        'Google Cloud: they keep running there and Google keeps billing for them, but Soldeck no longer syncs, deploys or ' +
        `changes them. Type the project ID ${projectId} to disconnect it anyway.`,
    };
    const shown = await preview(target.id);
    expect(shown.status).toBe(200);
    expect(await shown.json()).toEqual(expected);

    const bare = await disconnect(target.id);
    expect(bare.status).toBe(409);
    expect(await bare.json()).toEqual({ error: expected.message, code: DISCONNECT_CONFIRMATION_CODE, disconnect: expected });
    expect(await connected(target.id)).toBe(true);

    const wrong = await disconnect(target.id, { confirmProjectId: 'disconnect-project-9999' });
    expect(wrong.status).toBe(400);
    expect(await wrong.json()).toEqual({ error: 'Type the project ID exactly to confirm.' });
    // A generic "I accept the warnings" is not a confirmation that names the project.
    const generic = await disconnect(target.id, { confirmOverrides: ['in_use'] });
    expect(generic.status).toBe(400);
    const notJson = await disconnect(target.id, undefined, { body: projectId, headers: { 'Content-Type': 'text/plain' } });
    expect(notJson.status).toBe(400);
    expect(await connected(target.id)).toBe(true);
    expect(await disconnectEntries(target.id)).toEqual([]);

    const confirmed = await disconnect(target.id, { confirmProjectId: projectId });
    expect(confirmed.status).toBe(204);
    expect(await connected(target.id)).toBe(false);
    const [entry] = await disconnectEntries(target.id);
    expect(entry).toMatchObject({
      outcome: 'succeeded',
      details: { projectId, leftRunning: { database: 1, service: 2 }, waitingChanges: 0, confirmedByProjectId: true },
    });
    // Nothing in Soldeck's records of the resources changed: they are still there for a reconnect.
    const { rows: [left] } = await harness.pool.query<{ count: number }>(`SELECT count(*)::int AS count FROM managed_resources
      WHERE environment_id IN ($1, $2) AND released_at IS NULL`, [prod.id, staging.id]);
    expect(left.count).toBe(4);
  });

  test('changes still running or waiting need the confirmation too, even with no resource yet', async () => {
    const { target, projectId } = await newProject();
    await harness.pool.query(`INSERT INTO operations (organization_id, resource_id, resource_name, operation_type, ownership, cloud_target_id, status, parameters)
      VALUES ($1, gen_random_uuid(), 'job-a', 'job_run', 'external', $2, 'queued', '{}')`, [DEFAULT_ORGANIZATION_ID, target.id]);
    const refused = await disconnect(target.id);
    expect(refused.status).toBe(409);
    const body = await refused.json() as { disconnect: ProjectDisconnectPreview };
    expect(body.disconnect).toMatchObject({ managed: [], waitingChanges: 1, confirmationRequired: true });
    expect(body.disconnect.message).toContain(`1 change is still running or waiting in ${projectId}.`);
    expect((await disconnect(target.id, { confirmProjectId: projectId })).status).toBe(204);
  });

  test('the store refuses it as well, so no caller can skip the question', async () => {
    const { target, projectId } = await newProject();
    const environment = await newEnvironment(target.id, 'dev');
    await harness.pool.query(`INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, spec, applied_spec, status)
      VALUES ($1, $2, 'secret', 'token', '{}', '{}', 'healthy')`, [DEFAULT_ORGANIZATION_ID, environment.id]);
    const store = cloudTargets(harness.pool, harness.boss, DEFAULT_ORGANIZATION_ID);
    await expect(store.disconnect(target.id)).rejects.toMatchObject({ code: DISCONNECT_CONFIRMATION_CODE });
    expect(await connected(target.id)).toBe(true);
    await store.disconnect(target.id, { confirmProjectId: projectId });
    expect(await connected(target.id)).toBe(false);
  });
});

describe('disconnecting a project with nothing managed in it', () => {
  test('needs no confirmation; a typed project ID is accepted too; Activity records a plain disconnect', async () => {
    const { target, projectId } = await newProject();
    await newEnvironment(target.id, 'dev');
    expect(await (await preview(target.id)).json()).toMatchObject({ managed: [], waitingChanges: 0, confirmationRequired: false, message: null });
    expect((await disconnect(target.id)).status).toBe(204);
    expect(await connected(target.id)).toBe(false);
    const [entry] = await disconnectEntries(target.id);
    expect(entry?.details).toEqual({ projectId });

    const other = await newProject();
    expect((await disconnect(other.target.id, { confirmProjectId: other.projectId })).status).toBe(204);
  });

  test('a project the account cannot reach is not found, for the preview and the disconnect', async () => {
    const { target, projectId } = await newProject();
    const hidden = { hiddenCloudTargetIds: [target.id] };
    expect((await preview(target.id, hidden)).status).toBe(404);
    expect((await disconnect(target.id, { confirmProjectId: projectId }, {}, hidden)).status).toBe(404);
    expect(await connected(target.id)).toBe(true);
    expect((await preview('not-an-id')).status).toBe(404);
  });
});

describe('a deletion that also covers a project the account cannot reach', () => {
  test('counts once among the changes still waiting, though the account is shown nothing of it', async () => {
    const { target } = await newProject();
    const { target: hidden } = await newProject();
    const store = applications(harness.pool, DEFAULT_ORGANIZATION_ID);
    const app = await store.createApplication({ name: `Out of reach ${serial}` });
    const here = await store.createEnvironment(app.id, { name: 'here', cloudTargetId: target.id, protectionTier: 'standard' });
    const there = await store.createEnvironment(app.id, { name: 'there', cloudTargetId: hidden.id, protectionTier: 'standard' });
    const part = (environment: { id: string; name: string }, project: { id: string; projectId: string; displayName: string }) => ({
      id: environment.id, name: environment.name, cloudTargetId: project.id, projectId: project.projectId, projectName: project.displayName,
      protectionTier: 'standard', disconnected: false, state: 'waiting', reason: null, hasCloudResources: false, recordsRemoved: false,
      attempt: 1, teardownId: null, items: [], databases: [], buckets: [],
    });
    await harness.pool.query(`INSERT INTO application_deletions
        (id, organization_id, application_id, application_name, status, requested_by, scope_digest, plan)
      VALUES (gen_random_uuid(), $1, $2, $3, 'running', 'other@example.com', 'digest-reach', $4::jsonb)`,
    [DEFAULT_ORGANIZATION_ID, app.id, app.name, JSON.stringify({ environments: [part(here, target), part(there, hidden)] })]);

    // Seen whole, it is one waiting change; seen without the other project, it still is.
    expect(await (await preview(target.id)).json()).toMatchObject({ waitingChanges: 1 });
    expect(await (await preview(target.id, { hiddenCloudTargetIds: [hidden.id] })).json()).toMatchObject({ waitingChanges: 1 });
  });
});
