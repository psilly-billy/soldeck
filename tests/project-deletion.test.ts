import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import {
  applications, cloudTargets, DEFAULT_ORGANIZATION_ID, enqueueDiscoveryRun, markDeletedOutside, projectDeletions,
  runDiscoverySchedulerTick, runDiscoveryWorker,
} from '../packages/db/src/index';
import { FakeExternalResourceDiscoveryAdapter } from '../packages/core/src/fakes/external-resources';
import type { ActorContext } from '../packages/core/src/actor';
import {
  PROJECT_DELETE_PERMISSION, PROJECT_UNDELETE_PERMISSION, type DeletedProject, type ProjectDeletionPreview,
} from '../packages/core/src/project-deletion';
import { ALL_CHECKED_PERMISSIONS } from '../packages/core/src/gcp-permissions';
import { auditLogExplorer } from '../packages/db/src/audit-log';
import { GcpApiError } from '../packages/gcp/src/gcp-api-error';
import { GcpProjectLifecycleAdapter } from '../packages/gcp/src/gcp-project-lifecycle';
import { reconnectCloudTarget } from '../apps/web/src/cloud-target-api';
import { projectDeletionRoutes } from '../apps/web/src/project-deletion-api';
import { refreshDeletedProjectTimes, type ProjectContentsReader } from '../packages/db/src/project-deletion';
import type { GoogleProjectLifecycle } from '../packages/core/src/project-deletion';
import { createHarness } from './harness';
import { withoutDefaultEnvironment } from './project-registration-fixtures';
import { WAIT_TIME_MS } from './wait-time';

const ACCOUNT = 'you@example.com';
// Requests are built and handed to the route functions directly: no server is involved, on any port.
const BASE = 'http://127.0.0.1:3999';
const DAY_MS = 24 * 60 * 60_000;

let harness: Awaited<ReturnType<typeof createHarness>>;
beforeAll(async () => { harness = await createHarness(); });
afterAll(async () => { await harness?.close(); });

interface Call { url: URL; method: string; quotaProject: string | null }

interface GoogleScript {
  /** What Google says about each project. A project not named here is ACTIVE. */
  states?: Record<string, { state: 'ACTIVE' | 'DELETE_REQUESTED'; deleteTime?: string } | Error>;
  /** Thrown by `DELETE v3/projects/{id}`. */
  deleteError?: Error;
  /** `error` of the delete operation. */
  deleteOperationError?: { code: number; message: string };
  /** Thrown by `POST v3/projects/{id}:undelete`. */
  restoreError?: Error;
  /** The permissions `testIamPermissions` grants on a project (default: undelete), or an error. */
  permissions?: string[] | Error;
  now?: () => Date;
}

/** Simulated Google: every request the adapter sends is answered here and recorded. Nothing leaves the process. */
function simulatedGoogle(script: GoogleScript = {}) {
  const calls: Call[] = [];
  const states = { ...script.states };
  const lifecycle = new GcpProjectLifecycleAdapter({
    pollIntervalMs: 1,
    sleep: async () => {},
    tokens: {
      async requestJson<T>(quotaProject: string | null, rawUrl: string, init: RequestInit = {}): Promise<T> {
        const url = new URL(rawUrl);
        const method = init.method ?? 'GET';
        calls.push({ url, method, quotaProject });
        const match = /^\/v3\/projects\/([a-z0-9-]+)(:undelete|:testIamPermissions)?$/.exec(url.pathname);
        if (url.hostname !== 'cloudresourcemanager.googleapis.com' || !match) {
          throw new Error(`Simulated Google has no answer for ${method} ${rawUrl}`);
        }
        const [, projectId, suffix] = match;
        if (method === 'GET' && !suffix) {
          const state = states[projectId!];
          if (state instanceof Error) throw state;
          return { projectId, state: state?.state ?? 'ACTIVE', ...(state?.deleteTime ? { deleteTime: state.deleteTime } : {}) } as T;
        }
        if (method === 'DELETE' && !suffix) {
          if (script.deleteError) throw script.deleteError;
          if (script.deleteOperationError) return { name: 'operations/dp.1', done: true, error: script.deleteOperationError } as T;
          states[projectId!] = { state: 'DELETE_REQUESTED', deleteTime: (script.now?.() ?? new Date()).toISOString() };
          return { name: 'operations/dp.1', done: true } as T;
        }
        if (method === 'POST' && suffix === ':undelete') {
          if (script.restoreError) throw script.restoreError;
          states[projectId!] = { state: 'ACTIVE' };
          return { name: 'operations/ud.1', done: true } as T;
        }
        if (method === 'POST' && suffix === ':testIamPermissions') {
          const granted = script.permissions ?? [PROJECT_UNDELETE_PERMISSION];
          if (granted instanceof Error) throw granted;
          return { permissions: granted } as T;
        }
        throw new Error(`Simulated Google has no answer for ${method} ${rawUrl}`);
      },
    },
  });
  return { lifecycle, calls, states };
}

function setup(script: GoogleScript = {}, options: { now?: () => Date; readContents?: ProjectContentsReader | null } = {}) {
  const google = simulatedGoogle(script);
  const deletions = (actor: ActorContext | string = DEFAULT_ORGANIZATION_ID) =>
    projectDeletions(harness.pool, harness.boss, actor, { lifecycle: google.lifecycle, now: options.now });
  const raw = projectDeletionRoutes(async () => ({
    deletions: async actor => {
      expect(actor.organizationId).toBe(DEFAULT_ORGANIZATION_ID);
      return deletions(actor);
    },
    lifecycle: google.lifecycle,
    readContents: options.readContents ?? null,
  }));
  // The route files pass the `{id}` of the path; here it is read from the request's URL.
  const idOf = (request: Request) => /\/cloud-targets\/([^/]+)\//.exec(new URL(request.url).pathname)?.[1] ?? '';
  const routes = {
    PREVIEW: (request: Request) => raw.PREVIEW(request, idOf(request)),
    CONTENTS: (request: Request) => raw.CONTENTS(request, idOf(request)),
    DELETE_PROJECT: (request: Request) => raw.DELETE_PROJECT(request, idOf(request)),
    RESTORE: (request: Request) => raw.RESTORE(request, idOf(request)),
    DISMISS: (request: Request) => raw.DISMISS(request, idOf(request)),
    LIST: raw.LIST,
  };
  /** The changing calls only: reads never delete or restore anything. */
  const changes = () => google.calls.filter(call => call.method === 'DELETE' || call.url.pathname.endsWith(':undelete'))
    .map(call => `${call.method} ${call.url.pathname}`);
  return { ...google, routes, deletions, changes };
}

let serial = 0;
/** A project nothing else in this file uses (the throwaway database is shared by the file). */
async function newProject(prefix = 'example-project') {
  const projectId = `${prefix}-${String(++serial).padStart(4, '0')}`;
  const target = await harness.targets.register({ projectId, displayName: `Example ${serial}`, defaultRegion: 'europe-west1' });
  // These tests add the environments themselves (an older Soldeck's project had none until opened).
  await withoutDefaultEnvironment(harness.pool, target.id);
  return { target, projectId };
}

async function newEnvironment(targetId: string, name = 'dev') {
  return applications(harness.pool, DEFAULT_ORGANIZATION_ID).createProjectEnvironment(targetId, { name, protectionTier: 'standard' });
}

const url = (targetId: string, suffix = '') => `${BASE}/api/cloud-targets/${targetId}/deletion${suffix}`;
const previewRequest = (targetId: string) => new Request(url(targetId));
const deleteRequest = (targetId: string, body: unknown) => new Request(url(targetId), {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});
const postRequest = (targetId: string, suffix: string) => new Request(url(targetId, suffix), { method: 'POST' });
const listRequest = () => new Request(`${BASE}/api/deleted-projects`);

async function row(targetId: string) {
  const { rows: [found] } = await harness.pool.query(`SELECT disconnected_at, google_deleted_at, google_deleted_from, google_deleted_by,
    google_purged_at, deleted_dismissed_at, status, state_bucket, state_bucket_source FROM cloud_targets WHERE id = $1`, [targetId]);
  return found;
}

async function entriesFor(cloudTargetId: string) {
  return (await auditLogExplorer(harness.pool, DEFAULT_ORGANIZATION_ID).query({ cloudTargetId, limit: 100 })).entries;
}

async function managedIds() {
  return (await harness.targets.list()).map(target => target.id);
}

async function listed(routes: ReturnType<typeof setup>['routes']) {
  const response = await routes.LIST(listRequest());
  expect(response.status).toBe(200);
  return (await response.json() as { projects: DeletedProject[] }).projects;
}

describe('what the dialog shows', () => {
  test('an empty project can be deleted; the row asks Google nothing (what goes with the project is read when the dialog opens)', async () => {
    const { routes, calls } = setup();
    const { target, projectId } = await newProject();
    await newEnvironment(target.id);
    const response = await routes.PREVIEW(previewRequest(target.id));
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toContain('no-store');
    const preview = await response.json() as ProjectDeletionPreview;
    expect(preview).toEqual({ cloudTargetId: target.id, projectId, displayName: target.displayName, blockers: [], restoreDays: 30 });
    expect(calls).toEqual([]);
  });

  test('an unknown project is not found', async () => {
    const { routes } = setup();
    expect((await routes.PREVIEW(previewRequest('00000000-0000-4000-8000-00000000dead'))).status).toBe(404);
    expect((await routes.PREVIEW(previewRequest('not-an-id'))).status).toBe(404);
  });

  test('"resourcemanager.projects.delete" is one of the permissions Soldeck asks Google about', () => {
    expect(PROJECT_DELETE_PERMISSION).toBe('resourcemanager.projects.delete');
    expect(ALL_CHECKED_PERMISSIONS).toContain(PROJECT_DELETE_PERMISSION);
  });
});

describe('a hard refusal while Soldeck still manages something', () => {
  test('a managed resource blocks it, with a link to the environment; nothing can confirm it away and Google is never asked', async () => {
    const { routes, calls } = setup();
    const { target, projectId } = await newProject();
    const environment = await newEnvironment(target.id, 'prod');
    await harness.pool.query(`INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, spec, applied_spec, status)
      VALUES ($1, $2, 'service', 'api', '{}', '{}', 'healthy'), ($1, $2, 'bucket', 'uploads', '{}', '{}', 'healthy')`,
    [DEFAULT_ORGANIZATION_ID, environment.id]);

    const preview = await (await routes.PREVIEW(previewRequest(target.id))).json() as ProjectDeletionPreview;
    expect(preview.blockers).toEqual([{
      kind: 'resources',
      message: 'The environment prod still has 2 resources that Soldeck manages. Tear the environment down first.',
      href: `/projects/${target.id}/environments/${environment.id}?tab=settings&section=danger`,
      linkLabel: 'Open prod',
    }]);

    const refused = await routes.DELETE_PROJECT(deleteRequest(target.id, { confirmProjectId: projectId }));
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({
      error: 'This project still has things Soldeck manages. Remove them first, then delete the project.',
      code: 'project_not_empty', blockers: preview.blockers,
    });
    // It is not an "Are you sure?": a request that tries to confirm it is not accepted at all.
    const overridden = await routes.DELETE_PROJECT(deleteRequest(target.id, { confirmProjectId: projectId, confirmOverrides: ['project_not_empty'] }));
    expect(overridden.status).toBe(400);
    expect(calls).toEqual([]);
    expect(await row(target.id)).toMatchObject({ disconnected_at: null, google_deleted_at: null });
    expect(await managedIds()).toContain(target.id);
  });

  test('a resource that was removed again (nothing applied) does not block', async () => {
    const { routes } = setup();
    const { target } = await newProject();
    const environment = await newEnvironment(target.id);
    await harness.pool.query(`INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, spec, status)
      VALUES ($1, $2, 'secret', 'gone', '{}', 'healthy')`, [DEFAULT_ORGANIZATION_ID, environment.id]);
    const preview = await (await routes.PREVIEW(previewRequest(target.id))).json() as ProjectDeletionPreview;
    expect(preview.blockers).toEqual([]);
  });

  test('queued or running work blocks it, per environment and for the project', async () => {
    const { routes, calls } = setup();
    const { target, projectId } = await newProject();
    const environment = await newEnvironment(target.id, 'staging');
    const { rows: [resource] } = await harness.pool.query<{ id: string }>(`INSERT INTO managed_resources
      (organization_id, environment_id, resource_type, name, spec, status) VALUES ($1, $2, 'service', 'web', '{}', 'healthy') RETURNING id`,
    [DEFAULT_ORGANIZATION_ID, environment.id]);
    await harness.pool.query(`INSERT INTO deployment_sources (organization_id, environment_id, managed_resource_id, config)
      VALUES ($1, $2, $3, '{}')`, [DEFAULT_ORGANIZATION_ID, environment.id, resource.id]);
    const { rows: [deployment] } = await harness.pool.query<{ id: string }>(`INSERT INTO deployments
      (organization_id, environment_id, managed_resource_id, source_config, commit_sha, actor, status)
      VALUES ($1, $2, $3, '{}', 'commit', 'local operator', 'queued') RETURNING id`, [DEFAULT_ORGANIZATION_ID, environment.id, resource.id]);
    // A project-wide operation: deleting a bucket made outside Soldeck, waiting in the queue.
    const { rows: [operation] } = await harness.pool.query<{ id: string }>(`INSERT INTO operations
      (organization_id, resource_id, resource_name, operation_type, ownership, cloud_target_id, status, parameters)
      VALUES ($1, gen_random_uuid(), 'job-a', 'job_run', 'external', $2, 'queued', '{}') RETURNING id`,
    [DEFAULT_ORGANIZATION_ID, target.id]);

    const preview = await (await routes.PREVIEW(previewRequest(target.id))).json() as ProjectDeletionPreview;
    expect(preview.blockers).toEqual([
      {
        kind: 'work',
        message: '1 change in this project is still running or waiting. Wait until it has finished, or cancel it in Activity.',
        href: `/activity?projectId=${target.id}`, linkLabel: 'Open Activity',
      },
      {
        kind: 'work',
        message: '1 change in the environment staging is still running or waiting. Wait until it has finished, or cancel it in Activity.',
        href: `/projects/${target.id}/environments/${environment.id}?tab=activity`, linkLabel: 'Open Activity',
      },
    ]);
    expect((await routes.DELETE_PROJECT(deleteRequest(target.id, { confirmProjectId: projectId }))).status).toBe(409);
    expect(calls).toEqual([]);

    // Once the work is over, nothing blocks any more.
    await harness.pool.query(`UPDATE deployments SET status = 'failed' WHERE id = $1`, [deployment.id]);
    await harness.pool.query(`UPDATE operations SET status = 'failed' WHERE id = $1`, [operation.id]);
    expect((await (await routes.PREVIEW(previewRequest(target.id))).json() as ProjectDeletionPreview).blockers).toEqual([]);
  });

  test('while a change holds the project, the request waits (409 waiting_for_change) and Google is not asked', async () => {
    const { routes, calls } = setup();
    const { target, projectId } = await newProject();
    const holder = await harness.pool.connect();
    try {
      // What a running change does for its whole transaction.
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM cloud_targets WHERE id = $1 FOR SHARE', [target.id]);
      const waiting = await routes.DELETE_PROJECT(deleteRequest(target.id, { confirmProjectId: projectId }));
      expect(waiting.status).toBe(409);
      expect(await waiting.json()).toMatchObject({ code: 'waiting_for_change' });
      expect(calls).toEqual([]);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    expect(await row(target.id)).toMatchObject({ google_deleted_at: null });
  });
});

describe('deleting', () => {
  test('the typed project ID must match; a wrong one, a missing one and a non-JSON body change nothing', async () => {
    const { routes, calls } = setup();
    const { target, projectId } = await newProject();
    const wrong = await routes.DELETE_PROJECT(deleteRequest(target.id, { confirmProjectId: `${projectId}-x` }));
    expect(wrong.status).toBe(400);
    expect(await wrong.json()).toEqual({ error: 'Type the project ID exactly to confirm.' });
    expect((await routes.DELETE_PROJECT(deleteRequest(target.id, {}))).status).toBe(400);
    expect((await routes.DELETE_PROJECT(deleteRequest(target.id, [projectId]))).status).toBe(400);
    expect((await routes.DELETE_PROJECT(new Request(url(target.id), { method: 'POST', body: projectId }))).status).toBe(415);
    expect((await routes.DELETE_PROJECT(deleteRequest('00000000-0000-4000-8000-00000000dead', { confirmProjectId: projectId }))).status).toBe(404);
    expect(calls).toEqual([]);
    expect(await managedIds()).toContain(target.id);
  });

  test('deletes exactly that project in Google, as the account, and keeps it in Soldeck as deleted and restorable', async () => {
    const deletedAt = new Date('2026-12-07T09:30:00.000Z');
    const { routes, calls, changes } = setup({ now: () => deletedAt });
    const other = await newProject();
    const { target, projectId } = await newProject();
    const environment = await newEnvironment(target.id);
    await harness.pool.query(`UPDATE cloud_targets SET status = 'healthy', state_bucket = $2, state_bucket_source = 'project',
      state_bucket_ensured_at = now() WHERE id = $1`, [target.id, `${projectId}-soldeck-state`]);
    await harness.pool.query(`INSERT INTO external_resources (organization_id, cloud_target_id, resource_type, native_name, region, metadata)
      VALUES ($1, $2, 'bucket', 'uploads', 'eu', '{}'), ($1, $2, 'database', 'orders', 'europe-west1', $3)`,
    [DEFAULT_ORGANIZATION_ID, target.id, { labels: { 'managed-by': 'soldeck', 'soldeck-install': '11111111-1111-4111-8111-111111111111' } }]);

    const response = await routes.DELETE_PROJECT(deleteRequest(target.id, { confirmProjectId: projectId }));
    expect(response.status).toBe(200);
    const { deleted } = await response.json() as { deleted: DeletedProject };
    expect(deleted).toEqual({
      id: target.id, projectId, displayName: target.displayName, status: 'restorable',
      deletedAt: deletedAt.toISOString(), deletedFrom: 'soldeck', deletedBy: ACCOUNT,
      restorableUntil: new Date(deletedAt.getTime() + 30 * DAY_MS).toISOString(),
      restoreDisabledReason: null, note: null,
    });

    // One changing call, for this project and no other, with no quota project.
    expect(changes()).toEqual([`DELETE /v3/projects/${projectId}`]);
    expect(calls.every(call => call.quotaProject === null)).toBe(true);
    expect(calls.some(call => call.url.pathname.includes(other.projectId))).toBe(false);

    // In Soldeck: not among the managed projects, not among the disconnected ones, and its records bucket is forgotten.
    expect(await row(target.id)).toMatchObject({
      disconnected_at: expect.any(Date), google_deleted_at: deletedAt, google_deleted_from: 'soldeck', google_deleted_by: ACCOUNT,
      google_purged_at: null, deleted_dismissed_at: null, state_bucket: null, state_bucket_source: null,
    });
    expect(await managedIds()).not.toContain(target.id);
    expect(await managedIds()).toContain(other.target.id);
    const disconnected = await applications(harness.pool, DEFAULT_ORGANIZATION_ID).listDisconnectedProjectEnvironments();
    expect(disconnected.map(project => project.id)).not.toContain(target.id);
    expect(environment.id).toEqual(expect.any(String));

    // Activity keeps who did it and what else went with the project.
    const entries = await entriesFor(target.id);
    const entry = entries.find(item => item.action === 'project_deleted')!;
    expect(entry).toMatchObject({ actor: ACCOUNT, outcome: 'succeeded', cloudTargetId: target.id });
    expect(entry.details).toMatchObject({
      projectId, recordsBuckets: [`${projectId}-soldeck-state`], madeByOtherInstalls: { database: 1 }, notCreatedBySoldeck: { bucket: 1 },
      restorableUntil: new Date(deletedAt.getTime() + 30 * DAY_MS).toISOString(),
      startedBy: { kind: 'operator', name: ACCOUNT },
    });

    // A second request does not ask Google again.
    const again = await routes.DELETE_PROJECT(deleteRequest(target.id, { confirmProjectId: projectId }));
    expect(again.status).toBe(409);
    expect(changes()).toHaveLength(1);
    // And it cannot be reconnected like a disconnected project: it has to be restored.
    const reconnect = await reconnectCloudTarget(target.id, new Request(`${BASE}/api/cloud-targets/${target.id}/reconnect`, { method: 'POST' }),
      async () => cloudTargets(harness.pool, harness.boss, DEFAULT_ORGANIZATION_ID));
    expect(reconnect.status).toBe(409);
    expect(await reconnect.json()).toEqual({ error: 'This project was deleted in Google Cloud. Restore it from the list of deleted projects.' });
  });

  test('background work for a deleted project stops: no scheduled sync, and a queued sync is skipped', async () => {
    const { deletions } = setup();
    const { target, projectId } = await newProject();
    await harness.pool.query(`UPDATE cloud_targets SET status = 'healthy' WHERE id = $1`, [target.id]);
    await harness.pool.query(`UPDATE target_discovery_schedules SET enabled = true, next_run_at = now() - interval '1 hour'
      WHERE cloud_target_id = $1`, [target.id]);
    // A sync that was already queued when the project is deleted.
    const client = await harness.pool.connect();
    let discoveryId: string;
    try {
      await client.query('BEGIN');
      discoveryId = await enqueueDiscoveryRun(client, harness.boss, DEFAULT_ORGANIZATION_ID, target.id);
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    await deletions().deleteFromGoogle(target.id, projectId).catch(error => {
      // The queued sync is read-only and does not block the deletion.
      throw error;
    });

    const adapter = new FakeExternalResourceDiscoveryAdapter();
    await runDiscoveryWorker(harness.pool, harness.boss, adapter);
    await expect.poll(async () => (await harness.pool.query(`SELECT inventory->>'status' AS status FROM discovery_runs
      WHERE discovery_id = $1`, [discoveryId])).rows[0]?.status, { timeout: WAIT_TIME_MS }).toBe('skipped');
    expect(adapter.discoveryCalls).toEqual([]);

    await runDiscoverySchedulerTick(harness.pool, harness.boss);
    const { rows } = await harness.pool.query(`SELECT 1 FROM discovery_runs WHERE cloud_target_id = $1 AND discovery_id <> $2`,
      [target.id, discoveryId]);
    expect(rows).toEqual([]);
  });

  test('Google refuses for a missing permission: 403 with the reason, the project stays as it was, Activity records the refusal', async () => {
    const reason = `Your Google account doesn't have resourcemanager.projects.delete in example.`;
    const { routes, changes } = setup({ deleteError: new GcpApiError(reason, 403, 'x') });
    const { target, projectId } = await newProject();
    const response = await routes.DELETE_PROJECT(deleteRequest(target.id, { confirmProjectId: projectId }));
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: reason, code: 'gcp_permission_denied', kind: 'permission' });
    expect(changes()).toEqual([`DELETE /v3/projects/${projectId}`]);
    expect(await row(target.id)).toMatchObject({ disconnected_at: null, google_deleted_at: null });
    expect(await managedIds()).toContain(target.id);
    const refused = (await entriesFor(target.id)).find(item => item.action === 'project_deleted')!;
    expect(refused).toMatchObject({ actor: ACCOUNT, outcome: 'refused' });
    expect(refused.details).toMatchObject({ reason });
  });

  test('a lien on the project: Google\'s refusal is explained and nothing changes in Soldeck', async () => {
    const { routes } = setup({
      deleteOperationError: { code: 9, message: 'A lien to prevent deletion was placed on the project by [xpn.googleapis.com]. Remove the lien to allow deletion.' },
    });
    const { target, projectId } = await newProject();
    const response = await routes.DELETE_PROJECT(deleteRequest(target.id, { confirmProjectId: projectId }));
    expect(response.status).toBe(400);
    const body = await response.json() as { error: string; code: string; kind: string };
    expect(body).toMatchObject({ code: 'project_deletion_refused', kind: 'lien' });
    expect(body.error).toContain('holds a lien on it');
    expect(body.error).toContain('Google said: A lien to prevent deletion was placed on the project');
    expect(await managedIds()).toContain(target.id);
  });

  test('Google does not answer: 503, and the project stays', async () => {
    const { routes } = setup({ deleteError: new GcpApiError('backend error', 503, 'x') });
    const { target, projectId } = await newProject();
    const response = await routes.DELETE_PROJECT(deleteRequest(target.id, { confirmProjectId: projectId }));
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: 'Google Cloud did not answer. Try again in a minute.', kind: 'unavailable' });
    expect(await managedIds()).toContain(target.id);
  });
});

describe('the list of deleted projects', () => {
  test('restorable until 30 days after the deletion; Restore is disabled only when Google says the account may not', async () => {
    const deletedAt = new Date('2026-12-01T00:00:00.000Z');
    const allowed = setup({ now: () => deletedAt }, { now: () => new Date('2026-12-10T00:00:00.000Z') });
    const { target, projectId } = await newProject();
    await allowed.deletions().deleteFromGoogle(target.id, projectId);
    const mine = (projects: DeletedProject[]) => projects.find(project => project.id === target.id)!;

    expect(mine(await listed(allowed.routes))).toMatchObject({
      status: 'restorable', restorableUntil: '2026-12-31T00:00:00.000Z', restoreDisabledReason: null, note: null, deletedFrom: 'soldeck',
    });

    const state = { [projectId]: { state: 'DELETE_REQUESTED' as const, deleteTime: deletedAt.toISOString() } };
    const denied = setup({ states: state, permissions: [] }, { now: () => new Date('2026-12-10T00:00:00.000Z') });
    expect(mine(await listed(denied.routes))).toMatchObject({
      status: 'restorable',
      restoreDisabledReason: `Your Google account doesn't have resourcemanager.projects.undelete in ${target.displayName}.`,
    });
    // The permission check itself failed: Restore stays enabled and Google decides.
    const unknown = setup({ states: state, permissions: new GcpApiError('backend error', 503, 'x') }, { now: () => new Date('2026-12-10T00:00:00.000Z') });
    expect(mine(await listed(unknown.routes)).restoreDisabledReason).toBeNull();
    // Listing never changes anything in Google.
    expect([...allowed.changes(), ...denied.changes(), ...unknown.changes()]).toEqual([`DELETE /v3/projects/${projectId}`]);
  });

  test('gone for good only after the 30 days; before that, a project Google does not show is "not visible to this account" and nothing is written', async () => {
    const deletedAt = new Date('2026-12-01T00:00:00.000Z');
    const first = setup({ now: () => deletedAt });
    const { target, projectId } = await newProject();
    await first.deletions().deleteFromGoogle(target.id, projectId);
    const mine = (projects: DeletedProject[]) => projects.find(project => project.id === target.id)!;
    const stored = async () => JSON.stringify(await row(target.id));
    const before = await stored();

    // Google cannot be asked: inside the 30 days it still counts as restorable; afterwards Soldeck says it has no answer,
    // and neither Restore nor Remove is offered until Google answers.
    const offline = { [projectId]: new GcpApiError('backend error', 503, 'x') };
    const early = setup({ states: offline }, { now: () => new Date('2026-12-20T00:00:00.000Z') });
    expect(mine(await listed(early.routes))).toMatchObject({
      status: 'restorable', note: 'Soldeck could not ask Google Cloud about this project just now.',
    });
    const late = setup({ states: offline }, { now: () => new Date('2027-01-05T00:00:00.000Z') });
    expect(mine(await listed(late.routes))).toMatchObject({
      status: 'unknown', note: 'Soldeck could not ask Google Cloud about this project just now, so it cannot tell whether Google has '
        + 'deleted it for good. Reload the page to ask again.',
    });
    const unanswered = await late.routes.DISMISS(postRequest(target.id, '/dismiss'));
    expect(unanswered.status).toBe(409);
    expect((await unanswered.json()).error).toContain('It stays on the list.');

    // Google answers 403 alike for a project that no longer exists and for one this account lost its role in.
    // Inside the 30 days Soldeck cannot tell which: it says so, for this account only, and records nothing.
    const hidden = { [projectId]: new GcpApiError('The caller does not have permission', 403, 'x') };
    const lostRole = setup({ states: hidden }, { now: () => new Date('2026-12-20T00:00:00.000Z') });
    const shown = mine(await listed(lostRole.routes));
    expect(shown).toMatchObject({ status: 'not_visible', restorableUntil: '2026-12-31T00:00:00.000Z' });
    expect(shown.note).toBe('Google Cloud does not show this project to your Google account. Google gives the same answer when '
      + 'the project was deleted for good and when your account no longer has a role in it, so Soldeck cannot tell which. '
      + 'Soldeck counts it as deleted for good from 31 December 2026 at 00:00 UTC.');
    expect(shown.restoreDisabledReason).toBe('Google Cloud does not show this project to your Google account, so your account cannot restore it. '
      + 'An account with a role in the project can restore it until 31 December 2026 at 00:00 UTC.');
    // Another account that still sees the project (Google keeps it) is not affected by that answer.
    const owner = setup({ states: { [projectId]: { state: 'DELETE_REQUESTED', deleteTime: deletedAt.toISOString() } } },
      { now: () => new Date('2026-12-20T00:00:00.000Z') });
    expect(mine(await listed(owner.routes))).toMatchObject({ status: 'restorable', restoreDisabledReason: null });
    // Removing it from the list is refused while it may still be restorable.
    const dismissed = await lostRole.routes.DISMISS(postRequest(target.id, '/dismiss'));
    expect(dismissed.status).toBe(409);
    expect((await dismissed.json()).error).toBe('Google Cloud does not show this project to your Google account, but it may still be '
      + 'restorable by an account that has a role in it. It stays on the list until 31 December 2026 at 00:00 UTC.');

    // After the 30 days, a project Google does not show is gone for good.
    const gone = setup({ states: hidden }, { now: () => new Date('2027-01-05T00:00:00.000Z') });
    expect(mine(await listed(gone.routes))).toMatchObject({ status: 'permanently_deleted', restoreDisabledReason: null, note: null });

    // None of these reads wrote anything about the project.
    expect(await stored()).toBe(before);
    expect((await row(target.id)).google_purged_at).toBeNull();
  });
});

describe('a project restored outside Soldeck and deleted again', () => {
  test('is judged by the latest deletion: the time Google reports on the list (stored by nothing), then stored by the worker check', async () => {
    const first = new Date('2026-12-01T00:00:00.000Z');
    const second = '2026-12-21T09:30:00.000Z';
    const { deletions } = setup({ now: () => first });
    const { target, projectId } = await newProject();
    await deletions().deleteFromGoogle(target.id, projectId);
    const mine = (projects: DeletedProject[]) => projects.find(project => project.id === target.id)!;
    const stored = async () => JSON.stringify(await row(target.id));
    const before = await stored();
    // Restored in the Google Cloud console and deleted again there: Google answers DELETE_REQUESTED with the new deleteTime.
    const again = { [projectId]: { state: 'DELETE_REQUESTED' as const, deleteTime: second } };
    const day31 = { now: () => new Date('2027-01-01T12:00:00.000Z') };

    const owner = setup({ states: again }, day31);
    expect(mine(await listed(owner.routes))).toMatchObject({
      status: 'restorable', deletedAt: second, restorableUntil: '2027-01-20T09:30:00.000Z', deletedFrom: 'outside', deletedBy: null,
    });
    // Removing it is refused: it can still be restored.
    expect((await owner.routes.DISMISS(postRequest(target.id, '/dismiss'))).status).toBe(409);
    expect(await stored()).toBe(before);

    // An account Google does not show the project to has only the stored time: day 31 of the first deletion.
    const hidden = { [projectId]: new GcpApiError('The caller does not have permission', 403, 'x') };
    expect(mine(await listed(setup({ states: hidden }, day31).routes))).toMatchObject({ status: 'permanently_deleted' });

    // The worker's check, as the account that sees the project, stores Google's later time, once, with an Activity entry.
    // Other tests' deleted projects share this database: only this project is answered as deleted again.
    const only = (answer: GoogleProjectLifecycle) => ({ readProject: async (id: string): Promise<GoogleProjectLifecycle> =>
      id === projectId ? answer : { state: 'NOT_VISIBLE', deleteTime: null } });
    const lifecycle = only(again[projectId]);
    expect(await refreshDeletedProjectTimes(harness.pool, lifecycle)).toBe(1);
    expect(await refreshDeletedProjectTimes(harness.pool, lifecycle)).toBe(0);
    expect((await row(target.id)).google_deleted_at.toISOString()).toBe(second);
    const { rows: entries } = await harness.pool.query(`SELECT details FROM audit_log WHERE cloud_target_id = $1 AND action = 'project_deleted_outside'`,
      [target.id]);
    expect(entries).toMatchObject([{ details: { deletedAgain: true, deletedAt: second, restorableUntil: '2027-01-20T09:30:00.000Z' } }]);
    // Now the account that does not see it is judged by the latest deletion too.
    const notVisible = mine(await listed(setup({ states: hidden }, day31).routes));
    expect(notVisible).toMatchObject({ status: 'not_visible', restorableUntil: '2027-01-20T09:30:00.000Z', deletedFrom: 'outside' });
    expect((await setup({ states: hidden }, day31).routes.DISMISS(postRequest(target.id, '/dismiss'))).status).toBe(409);

    // An answer that names no later deletion (still the same one, active again, not shown, no answer) changes nothing.
    for (const answer of [{ state: 'DELETE_REQUESTED' as const, deleteTime: second }, { state: 'ACTIVE' as const, deleteTime: null },
      { state: 'NOT_VISIBLE' as const, deleteTime: null }]) {
      expect(await refreshDeletedProjectTimes(harness.pool, only(answer))).toBe(0);
    }
    expect(await refreshDeletedProjectTimes(harness.pool, { readProject: async () => { throw new Error('offline'); } })).toBe(0);
  });
});

describe('restoring', () => {
  test('asks Google to restore it, connects it again with its environments and history, and queues the connection check', async () => {
    const { routes, changes, deletions } = setup();
    const { target, projectId } = await newProject();
    const environment = await newEnvironment(target.id);
    await deletions(({ organizationId: DEFAULT_ORGANIZATION_ID, actor: ACCOUNT, googleEmail: ACCOUNT }) as ActorContext)
      .deleteFromGoogle(target.id, projectId);
    expect(await managedIds()).not.toContain(target.id);

    const withBody = await routes.RESTORE(new Request(url(target.id, '/restore'), { method: 'POST', body: '{"x":1}' }));
    expect(withBody.status).toBe(400);
    const response = await routes.RESTORE(postRequest(target.id, '/restore'));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ project: { id: target.id, projectId, displayName: target.displayName, alreadyActive: false } });
    expect(changes()).toEqual([`DELETE /v3/projects/${projectId}`, `POST /v3/projects/${projectId}:undelete`]);

    expect(await row(target.id)).toMatchObject({
      disconnected_at: null, google_deleted_at: null, google_deleted_from: null, google_deleted_by: null, status: 'verifying',
    });
    expect(await managedIds()).toContain(target.id);
    expect(await listed(routes)).not.toContainEqual(expect.objectContaining({ id: target.id }));
    const environments = await applications(harness.pool, DEFAULT_ORGANIZATION_ID).listProjectEnvironments(target.id);
    expect(environments.map(item => item.id)).toEqual([environment.id]);

    const actions = (await entriesFor(target.id)).map(item => item.action);
    expect(actions).toEqual(expect.arrayContaining(['registered', 'project_deleted', 'project_restored']));
    const restored = (await entriesFor(target.id)).find(item => item.action === 'project_restored')!;
    expect(restored).toMatchObject({ actor: ACCOUNT, outcome: 'succeeded' });

    // Restoring twice is refused without asking Google again.
    expect((await routes.RESTORE(postRequest(target.id, '/restore'))).status).toBe(409);
    expect(changes()).toHaveLength(2);
  });

  test('Google refuses the restore: the reason is shown, the project stays in the deleted list, Activity records it', async () => {
    const first = setup();
    const { target, projectId } = await newProject();
    await first.deletions().deleteFromGoogle(target.id, projectId);
    const reason = `Your Google account doesn't have resourcemanager.projects.undelete in example.`;
    const refusing = setup({
      states: { [projectId]: { state: 'DELETE_REQUESTED', deleteTime: new Date().toISOString() } },
      restoreError: new GcpApiError(reason, 403, 'x'),
    });
    const response = await refusing.routes.RESTORE(postRequest(target.id, '/restore'));
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: reason, code: 'gcp_permission_denied', kind: 'permission' });
    expect(await row(target.id)).toMatchObject({ disconnected_at: expect.any(Date), google_deleted_at: expect.any(Date) });
    expect((await entriesFor(target.id)).find(item => item.action === 'project_restored')).toMatchObject({ outcome: 'refused' });

    // Past Google's 30 days: Google says it cannot be restored.
    const tooLate = setup({
      states: { [projectId]: new GcpApiError('not found', 404, 'x') },
      restoreError: new GcpApiError('Project not found or deleted.', 404, 'x'),
    });
    const late = await tooLate.routes.RESTORE(postRequest(target.id, '/restore'));
    expect(late.status).toBe(409);
    expect(await late.json()).toMatchObject({ code: 'project_restore_refused', kind: 'not_restorable' });
  });

  test('a project somebody already restored in Google Cloud is added back without asking Google to restore it', async () => {
    const first = setup();
    const { target, projectId } = await newProject();
    await first.deletions().deleteFromGoogle(target.id, projectId);
    const outside = setup({ states: { [projectId]: { state: 'ACTIVE' } } });
    expect((await listed(outside.routes)).find(project => project.id === target.id)).toMatchObject({ status: 'active_again' });
    const response = await outside.routes.RESTORE(postRequest(target.id, '/restore'));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ project: { alreadyActive: true } });
    expect(outside.changes()).toEqual([]);
    expect(await managedIds()).toContain(target.id);
  });
});

describe('removing a deleted project from the list', () => {
  test('refused while it can still be restored; allowed once it is gone; its history stays', async () => {
    const first = setup();
    const { target, projectId } = await newProject();
    await first.deletions().deleteFromGoogle(target.id, projectId);

    const early = await first.routes.DISMISS(postRequest(target.id, '/dismiss'));
    expect(early.status).toBe(409);
    expect(await early.json()).toEqual({
      error: 'This project can still be restored. It stays on the list until Google has deleted it for good.',
    });
    expect(await listed(first.routes)).toContainEqual(expect.objectContaining({ id: target.id }));

    // Gone for good: the 30 days are over and Google no longer shows it.
    const gone = setup({ states: { [projectId]: new GcpApiError('not found', 404, 'x') } }, { now: () => new Date(Date.now() + 31 * DAY_MS) });
    expect((await gone.routes.DISMISS(postRequest(target.id, '/dismiss'))).status).toBe(204);
    expect(await listed(gone.routes)).not.toContainEqual(expect.objectContaining({ id: target.id }));
    expect((await gone.routes.DISMISS(postRequest(target.id, '/dismiss'))).status).toBe(404);
    // The record and every Activity entry are still there.
    const actions = (await entriesFor(target.id)).map(item => item.action);
    expect(actions).toEqual(expect.arrayContaining(['registered', 'project_deleted', 'deleted_project_removed']));
    // Nothing was asked of Google besides reads and the one deletion.
    expect([...first.changes(), ...gone.changes()]).toEqual([`DELETE /v3/projects/${projectId}`]);
    // It does not come back as "disconnected" either.
    expect(await managedIds()).not.toContain(target.id);
  });

  test('a project that is not deleted cannot be removed this way', async () => {
    const { routes } = setup();
    const { target } = await newProject();
    expect((await routes.DISMISS(postRequest(target.id, '/dismiss'))).status).toBe(404);
    expect(await managedIds()).toContain(target.id);
  });
});

describe('a project deleted outside Soldeck', () => {
  test('the connection check finds it deleted: it joins the deleted projects instead of failing', async () => {
    const fresh = await createHarness();
    try {
      const target = await fresh.targets.register({ projectId: 'example-project-outside', displayName: 'Outside', defaultRegion: 'europe-west1' });
      fresh.fake.setVerification(target, {
        status: 'failed', diagnostics: ['The project example-project-outside was deleted in Google Cloud.'],
        projectDeleted: { deleteTime: '2026-12-02T08:00:00.000Z' },
      });
      await fresh.targets.verify(target.id);
      await fresh.startWorker();
      const google = simulatedGoogle({ states: { 'example-project-outside': { state: 'DELETE_REQUESTED', deleteTime: '2026-12-02T08:00:00.000Z' } } });
      const deletions = projectDeletions(fresh.pool, fresh.boss, DEFAULT_ORGANIZATION_ID, { lifecycle: google.lifecycle });
      await expect.poll(() => deletions.listDeleted(), { timeout: WAIT_TIME_MS }).toEqual([{
        id: target.id, projectId: 'example-project-outside', displayName: 'Outside',
        deletedAt: '2026-12-02T08:00:00.000Z', deletedFrom: 'outside', deletedBy: null,
        restorableUntil: '2027-01-01T08:00:00.000Z',
      }]);
      expect(await fresh.targets.list()).toEqual([]);
      const audit = (await fresh.targets.auditLog()).filter(entry => entry.cloudTargetId === target.id);
      expect(audit.map(entry => entry.action)).toContain('project_deleted_outside');
      // No "check failed" entry: the project is not reported as unreachable.
      expect(audit.map(entry => entry.action)).not.toContain('verified');
    } finally {
      await fresh.close();
    }
  });

  test('a sync finds it deleted: the project joins the deleted projects, the sync ends quietly and nothing is listed', async () => {
    const fresh = await createHarness();
    try {
      const target = await fresh.targets.register({ projectId: 'example-project-synced', displayName: 'Synced', defaultRegion: 'europe-west1' });
      const client = await fresh.pool.connect();
      let discoveryId: string;
      try {
        await client.query('BEGIN');
        discoveryId = await enqueueDiscoveryRun(client, fresh.boss, DEFAULT_ORGANIZATION_ID, target.id);
        await client.query('COMMIT');
      } finally {
        client.release();
      }
      const adapter = new FakeExternalResourceDiscoveryAdapter();
      const asked: string[] = [];
      await runDiscoveryWorker(fresh.pool, fresh.boss, adapter, undefined, async project => {
        asked.push(project.projectId);
        return { state: 'DELETE_REQUESTED', deleteTime: '2026-12-03T08:00:00.000Z' };
      });
      await expect.poll(async () => (await fresh.pool.query(`SELECT google_deleted_from FROM cloud_targets WHERE id = $1`, [target.id]))
        .rows[0]?.google_deleted_from, { timeout: WAIT_TIME_MS }).toBe('outside');
      await expect.poll(async () => (await fresh.pool.query(`SELECT inventory->>'status' AS status FROM discovery_runs
        WHERE discovery_id = $1`, [discoveryId])).rows[0]?.status, { timeout: WAIT_TIME_MS }).toBe('skipped');
      expect(asked).toEqual(['example-project-synced']);
      expect(adapter.discoveryCalls).toEqual([]);
      expect(await fresh.targets.list()).toEqual([]);
    } finally {
      await fresh.close();
    }
  });

  test('markDeletedOutside leaves a project alone that is no longer connected', async () => {
    const { target } = await newProject();
    await harness.targets.disconnect(target.id);
    expect(await markDeletedOutside(harness.pool, { organizationId: DEFAULT_ORGANIZATION_ID, id: target.id }, { deleteTime: null }, 'sync')).toBe(false);
    expect(await row(target.id)).toMatchObject({ google_deleted_at: null });
  });
});

test('migration 055: a deleted project must also be disconnected, and says where it was deleted from', async () => {
  const { target } = await newProject();
  await expect(harness.pool.query(`UPDATE cloud_targets SET google_deleted_at = now(), google_deleted_from = 'soldeck' WHERE id = $1`, [target.id]))
    .rejects.toMatchObject({ constraint: 'cloud_targets_google_deleted_shape' });
  await expect(harness.pool.query(`UPDATE cloud_targets SET disconnected_at = now(), google_deleted_at = now() WHERE id = $1`, [target.id]))
    .rejects.toMatchObject({ constraint: 'cloud_targets_google_deleted_shape' });
  await expect(harness.pool.query(`UPDATE cloud_targets SET disconnected_at = now(), google_deleted_at = now(), google_deleted_from = 'somewhere'
    WHERE id = $1`, [target.id])).rejects.toMatchObject({ constraint: expect.stringContaining('google_deleted_from') });
  expect((await harness.pool.query('SELECT 1 FROM soldeck_migrations WHERE version = 55')).rowCount).toBe(1);
});
