/**
 * Account-scoping tests for groupings (Applications), grouping deletion runs, the change queue,
 * and Activity / Audit Log (ADR 0006: a hidden project never appears in any answer, and naming
 * something in it answers 404).
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import type { Pool } from 'pg';
import type { ActorContext } from '../packages/core/src/actor';
import type { ApplicationDeletionPreview, ApplicationDeletionRun } from '../packages/core/src/application-deletion';
import { FakeCloudAuditAdapter, FakeEnvironmentDestroyAdapter } from '../packages/core/src/fakes/audit-teardown';
import { FakeGoogleResourceDeletionAdapter } from '../packages/core/src/fakes/external-resources';
import { FakeAccountAccessAdapter } from '../packages/core/src/fakes/gcp-permissions';
import type { GoogleProjectLifecycle } from '../packages/core/src/project-deletion';
import type { getRuntime } from '../apps/web/src/runtime';
import { createTestDatabase, type TestDatabase } from './test-database';
import { linkedRequest } from './access-cookie';
import { withoutDefaultEnvironment } from './project-registration-fixtures';

// Each test walks every grouping route against a real database; a slow machine needs more than the default 5 s.
vi.setConfig({ testTimeout: 30_000 });

const BASE = 'http://127.0.0.1:3999';
const VISIBLE_PROJECT = 'example-vis-apps-0001';
const HIDDEN_PROJECT = 'example-hid-apps-0001';
const EMPTY_HIDDEN_PROJECT = 'example-hid-empty-0002';

let database: TestDatabase;
let pool: Pool;
let boss: Awaited<ReturnType<typeof getRuntime>>['boss'];
let stop: () => Promise<void>;
let organizationId: string;

const auditAdapter = new FakeCloudAuditAdapter();
const destroyAdapter = new FakeEnvironmentDestroyAdapter();
const googleDeletes = new FakeGoogleResourceDeletionAdapter();

interface Seeded {
  targetId: string;
  environmentId: string;
  applicationId: string;
}

let visible: Seeded;
let hidden: Seeded;
let emptyHiddenTargetId: string;

/** Google's reach answer per project for the currently active test account. */
const googleStates = new Map<string, GoogleProjectLifecycle['state']>();
let currentAccount = 'restricted@example.com';

async function switchAccount(account: string, visibleProjects: readonly string[]) {
  currentAccount = account;
  googleStates.clear();
  for (const projectId of [VISIBLE_PROJECT, HIDDEN_PROJECT, EMPTY_HIDDEN_PROJECT]) {
    googleStates.set(projectId, visibleProjects.includes(projectId) ? 'ACTIVE' : 'NOT_VISIBLE');
  }
  const { invalidateGoogleSessionCache } = await import('../apps/web/src/google-session');
  const { expireProjectReach } = await import('../packages/db/src/project-reach');
  const { resetProjectScopeRechecks } = await import('../apps/web/src/project-scope');
  invalidateGoogleSessionCache();
  await expireProjectReach(pool, account);
  resetProjectScopeRechecks();
}

async function setRestrictedAccount() {
  await switchAccount('restricted@example.com', [VISIBLE_PROJECT]);
}

async function setFullAccessAccount() {
  await switchAccount('full@example.com', [VISIBLE_PROJECT, HIDDEN_PROJECT, EMPTY_HIDDEN_PROJECT]);
}

function restrictedActor(hiddenCloudTargetIds = [hidden.targetId, emptyHiddenTargetId]): ActorContext {
  return {
    actor: 'restricted@example.com',
    googleEmail: 'restricted@example.com',
    organizationId,
    hiddenCloudTargetIds,
  };
}

function jsonRequest(path: string, method: string, body?: unknown) {
  return linkedRequest(`${BASE}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
}

async function seedProject(projectId: string, label: string): Promise<Seeded> {
  const { cloudTargets, applications } = await import('../packages/db/src/index');
  const target = await cloudTargets(pool, boss, organizationId).register({
    projectId,
    displayName: `${label} Project`,
    defaultRegion: 'europe-west1',
  });
  // These tests add the environments themselves (an older Soldeck's project had none until opened).
  await withoutDefaultEnvironment(pool, target.id);
  const environment = await applications(pool, organizationId).createProjectEnvironment(target.id, {
    name: `${label.toLowerCase()}-env`,
    protectionTier: 'standard',
  });
  return {
    targetId: target.id,
    environmentId: environment.id,
    applicationId: environment.applicationId,
  };
}

async function addResource(environmentId: string, resourceType: string, name: string, appliedSpec: object = {}) {
  const { rows: [row] } = await pool.query<{ id: string }>(
    `INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, spec, applied_spec, status)
     VALUES ($1, $2, $3, $4, $5, $5, 'healthy') RETURNING id`,
    [organizationId, environmentId, resourceType, name, appliedSpec],
  );
  return row.id;
}

beforeAll(async () => {
  database = await createTestDatabase();
  vi.stubEnv('DATABASE_URL', database.url);
  vi.stubEnv('SOLDECK_USE_FAKE_CLOUD', 'true');
  const { getRuntime } = await import('../apps/web/src/runtime');
  const runtime = await getRuntime();
  pool = runtime.pool;
  boss = runtime.boss;
  stop = async () => {
    await boss.stop({ close: true }).catch(() => {});
    await pool.end().catch(() => {});
  };
  organizationId = (await import('../packages/db/src/index')).DEFAULT_ORGANIZATION_ID;

  const { setGoogleSessionDependencies } = await import('../apps/web/src/google-session');
  const fakeAccounts = new FakeAccountAccessAdapter();
  setGoogleSessionDependencies({
    accounts: {
      signedInAccount: async () => currentAccount,
      listHierarchy: () => fakeAccounts.listHierarchy(),
      checkProject: input => fakeAccounts.checkProject(input),
    },
    store: {
      read: async () => ({ account: currentAccount, signedInAt: new Date().toISOString() }),
      save: async account => ({ account, signedInAt: new Date().toISOString() }),
      clear: async () => currentAccount,
      forgetAccount: async () => {},
    },
  });

  const { setProjectScopeDependencies } = await import('../apps/web/src/project-scope');
  setProjectScopeDependencies(async () => ({
    pool,
    probe: { readProject: async projectId => ({ state: googleStates.get(projectId) ?? 'NOT_VISIBLE', deleteTime: null }) },
  }));

  visible = await seedProject(VISIBLE_PROJECT, 'Visible');
  hidden = await seedProject(HIDDEN_PROJECT, 'Hidden');
  const { cloudTargets } = await import('../packages/db/src/index');
  const emptyHidden = await cloudTargets(pool, boss, organizationId).register({
    projectId: EMPTY_HIDDEN_PROJECT,
    displayName: 'Empty Hidden Project',
    defaultRegion: 'europe-west1',
  });
  emptyHiddenTargetId = emptyHidden.id;
  await withoutDefaultEnvironment(pool, emptyHiddenTargetId);

  const { runAuditTeardownWorker } = await import('../packages/db/src/audit-teardown');
  const { runApplicationDeletionWorker } = await import('../packages/db/src/application-deletion');
  await runAuditTeardownWorker(pool, boss, auditAdapter, destroyAdapter);
  await runApplicationDeletionWorker(pool, boss, auditAdapter, googleDeletes, { pollSeconds: 1, maxUnexpectedFailures: 3 });

  await setRestrictedAccount();
}, 60_000);

afterAll(async () => {
  const { setProjectScopeDependencies } = await import('../apps/web/src/project-scope');
  const { setGoogleSessionDependencies } = await import('../apps/web/src/google-session');
  setProjectScopeDependencies(null);
  setGoogleSessionDependencies(null);
  await stop?.();
  await database?.drop();
  vi.unstubAllEnvs();
}, 60_000);

describe('GAP-4: empty grouping named after a hidden project', () => {
  test('is answered 404 on every grouping route for a restricted account, and remains visible to a full-access account', async () => {
    const { applications } = await import('../packages/db/src/index');
    const { cloudTargetsOfEntities, hiddenEntityIds } = await import('../packages/db/src/project-reach');
    const appListRoute = await import('../apps/web/src/app/api/applications/route');
    const appRoute = await import('../apps/web/src/app/api/applications/[id]/route');
    const appEnvRoute = await import('../apps/web/src/app/api/applications/[id]/environments/route');
    const appDelRoute = await import('../apps/web/src/app/api/applications/[id]/deletion/route');

    const emptyHiddenApp = await applications(pool, organizationId).createApplication({ name: EMPTY_HIDDEN_PROJECT });
    const unrelatedEmptyApp = await applications(pool, organizationId).createApplication({ name: 'UnrelatedEmptyApp' });

    try {
      await setRestrictedAccount();

      // Central lookup and hiddenEntityIds share the same rule as listApplications.
      const resolved = await cloudTargetsOfEntities(pool, organizationId, [emptyHiddenApp.id, unrelatedEmptyApp.id]);
      expect(resolved.get(emptyHiddenApp.id)).toEqual([emptyHiddenTargetId]);
      expect(resolved.has(unrelatedEmptyApp.id)).toBe(false);
      expect(await hiddenEntityIds(pool, organizationId, [emptyHiddenApp.id, unrelatedEmptyApp.id], [emptyHiddenTargetId]))
        .toEqual([emptyHiddenApp.id]);

      const listRes = await appListRoute.GET(linkedRequest(`${BASE}/api/applications`));
      const listBody = await listRes.text();
      expect(listRes.status).toBe(200);
      expect(listBody).not.toContain(EMPTY_HIDDEN_PROJECT);
      expect(listBody).toContain('UnrelatedEmptyApp');

      const routes: Array<() => Promise<Response>> = [
        () => appRoute.GET(linkedRequest(`${BASE}/api/applications/${emptyHiddenApp.id}`), { params: Promise.resolve({ id: emptyHiddenApp.id }) }),
        () => appRoute.PATCH(jsonRequest(`/api/applications/${emptyHiddenApp.id}`, 'PATCH', { name: 'Renamed' }), { params: Promise.resolve({ id: emptyHiddenApp.id }) }),
        () => appRoute.DELETE(jsonRequest(`/api/applications/${emptyHiddenApp.id}`, 'DELETE', {}), { params: Promise.resolve({ id: emptyHiddenApp.id }) }),
        () => appEnvRoute.GET(linkedRequest(`${BASE}/api/applications/${emptyHiddenApp.id}/environments`), { params: Promise.resolve({ id: emptyHiddenApp.id }) }),
        () => appDelRoute.GET(linkedRequest(`${BASE}/api/applications/${emptyHiddenApp.id}/deletion`), { params: Promise.resolve({ id: emptyHiddenApp.id }) }),
        () => appDelRoute.POST(jsonRequest(`/api/applications/${emptyHiddenApp.id}/deletion`, 'POST', {}), { params: Promise.resolve({ id: emptyHiddenApp.id }) }),
      ];
      for (const invoke of routes) {
        const res = await invoke();
        expect(res.status).toBe(404);
        expect(await res.json()).toEqual({ error: 'Not found.' });
      }

      // Unrelated empty grouping stays visible (no over-hiding).
      const unrelatedRes = await appRoute.GET(
        linkedRequest(`${BASE}/api/applications/${unrelatedEmptyApp.id}`),
        { params: Promise.resolve({ id: unrelatedEmptyApp.id }) },
      );
      expect(unrelatedRes.status).toBe(200);
      expect((await unrelatedRes.json()).name).toBe('UnrelatedEmptyApp');

      // An account that can reach the project sees the empty grouping normally.
      await setFullAccessAccount();
      const fullListRes = await appListRoute.GET(linkedRequest(`${BASE}/api/applications`));
      expect(await fullListRes.text()).toContain(EMPTY_HIDDEN_PROJECT);
      const fullGetRes = await appRoute.GET(
        linkedRequest(`${BASE}/api/applications/${emptyHiddenApp.id}`),
        { params: Promise.resolve({ id: emptyHiddenApp.id }) },
      );
      expect(fullGetRes.status).toBe(200);
      expect((await fullGetRes.json()).name).toBe(EMPTY_HIDDEN_PROJECT);
      const fullEnvRes = await appEnvRoute.GET(
        linkedRequest(`${BASE}/api/applications/${emptyHiddenApp.id}/environments`),
        { params: Promise.resolve({ id: emptyHiddenApp.id }) },
      );
      expect(fullEnvRes.status).toBe(200);
      expect(await fullEnvRes.json()).toEqual([]);
    } finally {
      await pool.query('DELETE FROM applications WHERE id = ANY($1::uuid[])', [[emptyHiddenApp.id, unrelatedEmptyApp.id]]);
      await setRestrictedAccount();
    }
  });
});

describe('GAP-2: grouping deletion runs whose plan names a hidden project', () => {
  function planEntry(targetId: string, projectId: string, envName: string, serviceName: string) {
    return {
      id: randomUUID(),
      name: envName,
      cloudTargetId: targetId,
      projectId,
      projectName: projectId,
      protectionTier: 'standard',
      hasCloudResources: true,
      state: 'deleted',
      reason: null,
      recordsRemoved: true,
      attempt: 1,
      teardownId: null,
      items: [{ id: randomUUID(), kind: 'service', name: serviceName, adopted: false, state: 'deleted', reason: null }],
    };
  }

  test('finished hidden-only and mixed deletion runs return 404 to a restricted account, while visible-only runs and full-access reads work', async () => {
    const deletionRoute = await import('../apps/web/src/app/api/application-deletions/[id]/route');
    const appsListRoute = await import('../apps/web/src/app/api/applications/route');
    const { applicationDeletions } = await import('../packages/db/src/application-deletion');
    const { cloudTargetsOfEntities, hiddenEntityIds } = await import('../packages/db/src/project-reach');

    const hiddenOnlyId = randomUUID();
    const mixedRunId = randomUUID();
    const visibleOnlyId = randomUUID();

    await pool.query(
      `INSERT INTO application_deletions
         (id, organization_id, application_id, application_name, status, requested_by, scope_digest, plan, completed_at)
       VALUES
         ($1, $4, $5, 'DeletedHiddenApp', 'completed', 'full@example.com', 'd-hid', $8::jsonb, clock_timestamp()),
         ($2, $4, $6, 'DeletedMixedApp', 'completed', 'full@example.com', 'd-mix', $9::jsonb, clock_timestamp()),
         ($3, $4, $7, 'DeletedVisibleApp', 'completed', 'full@example.com', 'd-vis', $10::jsonb, clock_timestamp())`,
      [
        hiddenOnlyId, mixedRunId, visibleOnlyId, organizationId,
        randomUUID(), randomUUID(), randomUUID(),
        JSON.stringify({ environments: [planEntry(hidden.targetId, HIDDEN_PROJECT, 'hid-del-env', 'hid-del-svc')] }),
        JSON.stringify({
          environments: [
            planEntry(visible.targetId, VISIBLE_PROJECT, 'mix-vis-env', 'mix-vis-svc'),
            planEntry(hidden.targetId, HIDDEN_PROJECT, 'mix-hid-env', 'mix-hid-svc'),
          ],
        }),
        JSON.stringify({ environments: [planEntry(visible.targetId, VISIBLE_PROJECT, 'vis-del-env', 'vis-del-svc')] }),
      ],
    );

    try {
      await setRestrictedAccount();

      // Central lookup resolves plan cloud targets, and hiddenEntityIds treats deletion runs as all-or-nothing.
      const resolved = await cloudTargetsOfEntities(pool, organizationId, [hiddenOnlyId, mixedRunId, visibleOnlyId]);
      expect(resolved.get(hiddenOnlyId)).toEqual([hidden.targetId]);
      expect(resolved.get(mixedRunId)?.sort()).toEqual([visible.targetId, hidden.targetId].sort());
      expect(resolved.get(visibleOnlyId)).toEqual([visible.targetId]);
      expect((await hiddenEntityIds(pool, organizationId, [hiddenOnlyId, mixedRunId, visibleOnlyId], [hidden.targetId])).sort())
        .toEqual([hiddenOnlyId, mixedRunId].sort());

      for (const blockedId of [hiddenOnlyId, mixedRunId]) {
        const res = await deletionRoute.GET(
          linkedRequest(`${BASE}/api/application-deletions/${blockedId}`),
          { params: Promise.resolve({ id: blockedId }) },
        );
        expect(res.status).toBe(404);
        expect(await res.json()).toEqual({ error: 'Not found.' });

        // Naming the deletion id in a query parameter on any other route also returns 404.
        const queryRes = await appsListRoute.GET(linkedRequest(`${BASE}/api/applications?ref=${blockedId}`));
        expect(queryRes.status).toBe(404);
        expect(await queryRes.json()).toEqual({ error: 'Not found.' });

        // Direct DB get with restricted actor also refuses with 404.
        await expect(applicationDeletions(pool, boss, restrictedActor()).get(blockedId))
          .rejects.toMatchObject({ status: 404, code: 'deletion_not_found' });
      }

      // Visible-only completed deletion stays readable.
      const visRes = await deletionRoute.GET(
        linkedRequest(`${BASE}/api/application-deletions/${visibleOnlyId}`),
        { params: Promise.resolve({ id: visibleOnlyId }) },
      );
      expect(visRes.status).toBe(200);
      expect(await visRes.text()).toContain('vis-del-svc');

      // Full-access account sees all three runs completely.
      await setFullAccessAccount();
      const fullHidRes = await deletionRoute.GET(
        linkedRequest(`${BASE}/api/application-deletions/${hiddenOnlyId}`),
        { params: Promise.resolve({ id: hiddenOnlyId }) },
      );
      expect(fullHidRes.status).toBe(200);
      expect(await fullHidRes.text()).toContain('hid-del-svc');

      const fullMixRes = await deletionRoute.GET(
        linkedRequest(`${BASE}/api/application-deletions/${mixedRunId}`),
        { params: Promise.resolve({ id: mixedRunId }) },
      );
      expect(fullMixRes.status).toBe(200);
      const fullMixBody = await fullMixRes.text();
      expect(fullMixBody).toContain('mix-vis-svc');
      expect(fullMixBody).toContain('mix-hid-svc');
    } finally {
      await pool.query('DELETE FROM application_deletions WHERE id = ANY($1::uuid[])', [[hiddenOnlyId, mixedRunId, visibleOnlyId]]);
      await setRestrictedAccount();
    }
  });

  test('an open mixed deletion started by another account is hidden from preview, status, retry and cancel', async () => {
    const { applications } = await import('../packages/db/src/index');
    const appDelRoute = await import('../apps/web/src/app/api/applications/[id]/deletion/route');
    const retryRoute = await import('../apps/web/src/app/api/applications/[id]/deletion/retry/route');
    const cancelRoute = await import('../apps/web/src/app/api/applications/[id]/deletion/cancel/route');

    const app = await applications(pool, organizationId).createApplication({ name: `OpenMix-${randomUUID().slice(0, 6)}` });
    const visEnv = await applications(pool, organizationId).createEnvironment(app.id, {
      name: 'open-vis', cloudTargetId: visible.targetId, protectionTier: 'standard',
    });
    const hidEnv = await applications(pool, organizationId).createEnvironment(app.id, {
      name: 'open-hid', cloudTargetId: hidden.targetId, protectionTier: 'standard',
    });
    const openRunId = randomUUID();
    await pool.query(
      `INSERT INTO application_deletions
         (id, organization_id, application_id, application_name, status, requested_by, scope_digest, plan)
       VALUES ($1, $2, $3, $4, 'incomplete', 'full@example.com', 'd-open', $5::jsonb)`,
      [
        openRunId, organizationId, app.id, app.name,
        JSON.stringify({
          environments: [
            { ...planEntry(visible.targetId, VISIBLE_PROJECT, visEnv.name, 'open-vis-svc'), id: visEnv.id, state: 'deleted' },
            { ...planEntry(hidden.targetId, HIDDEN_PROJECT, hidEnv.name, 'open-hid-svc'), id: hidEnv.id, state: 'failed', recordsRemoved: false },
          ],
        }),
      ],
    );

    try {
      await setRestrictedAccount();
      const previewRes = await appDelRoute.GET(
        linkedRequest(`${BASE}/api/applications/${app.id}/deletion`),
        { params: Promise.resolve({ id: app.id }) },
      );
      expect(previewRes.status).toBe(200);
      const preview = await previewRes.json() as ApplicationDeletionPreview;
      expect(preview.deletion).toBeNull();
      expect(JSON.stringify(preview)).not.toContain('open-hid');

      const statusRes = await appDelRoute.GET(
        linkedRequest(`${BASE}/api/applications/${app.id}/deletion?view=status`),
        { params: Promise.resolve({ id: app.id }) },
      );
      expect(statusRes.status).toBe(200);
      expect(await statusRes.json()).toEqual({ deletion: null });

      const retryRes = await retryRoute.POST(
        jsonRequest(`/api/applications/${app.id}/deletion/retry`, 'POST', {}),
        { params: Promise.resolve({ id: app.id }) },
      );
      expect(retryRes.status).toBe(404);

      const cancelRes = await cancelRoute.POST(
        jsonRequest(`/api/applications/${app.id}/deletion/cancel`, 'POST', {}),
        { params: Promise.resolve({ id: app.id }) },
      );
      expect(cancelRes.status).toBe(404);

      // Full-access account still sees the open run.
      await setFullAccessAccount();
      const fullStatus = await appDelRoute.GET(
        linkedRequest(`${BASE}/api/applications/${app.id}/deletion?view=status`),
        { params: Promise.resolve({ id: app.id }) },
      );
      expect(fullStatus.status).toBe(200);
      expect((await fullStatus.json()).deletion.id).toBe(openRunId);
    } finally {
      await pool.query('DELETE FROM application_deletions WHERE id = $1', [openRunId]);
      await pool.query('DELETE FROM environments WHERE application_id = $1', [app.id]);
      await pool.query('DELETE FROM applications WHERE id = $1', [app.id]);
      await setRestrictedAccount();
    }
  });

  test('retrying a run tells the caller nothing about an Environment it cannot reach, whoever started the run', async () => {
    const { applications } = await import('../packages/db/src/index');
    const { applicationDeletions } = await import('../packages/db/src/application-deletion');
    const retryRoute = await import('../apps/web/src/app/api/applications/[id]/deletion/retry/route');

    const app = await applications(pool, organizationId).createApplication({ name: `RetryMix-${randomUUID().slice(0, 6)}` });
    const visEnv = await applications(pool, organizationId).createEnvironment(app.id, {
      name: 'retry-vis', cloudTargetId: visible.targetId, protectionTier: 'standard',
    });
    // The run was started by an account that reaches every project and stopped. Its plan holds the
    // one Environment there was. Then an Environment was added in a project the caller cannot reach.
    const runId = randomUUID();
    await pool.query(
      `INSERT INTO application_deletions
         (id, organization_id, application_id, application_name, status, requested_by, scope_digest, plan)
       VALUES ($1, $2, $3, $4, 'incomplete', 'full@example.com', 'd-retry', $5::jsonb)`,
      [runId, organizationId, app.id, app.name, JSON.stringify({
        environments: [{
          ...planEntry(visible.targetId, VISIBLE_PROJECT, visEnv.name, 'unused'), id: visEnv.id,
          hasCloudResources: false, state: 'failed', reason: 'Stopped.', recordsRemoved: false, items: [],
        }],
      })],
    );
    await applications(pool, organizationId).createEnvironment(app.id, {
      name: 'retry-hid', cloudTargetId: hidden.targetId, protectionTier: 'standard',
    });

    try {
      await setRestrictedAccount();
      const retryRes = await retryRoute.POST(
        jsonRequest(`/api/applications/${app.id}/deletion/retry`, 'POST', {}),
        { params: Promise.resolve({ id: app.id }) },
      );
      const retryText = await retryRes.text();
      // Not "has something new since you confirmed": for this account nothing is new.
      expect(retryRes.status, retryText).toBe(202);
      expect(retryText).not.toContain('retry-hid');
      expect(retryText).not.toContain(HIDDEN_PROJECT);
      // Let the worker finish its try before the rows are removed.
      await expect.poll(
        async () => (await applicationDeletions(pool, boss, organizationId).get(runId)).status,
        { timeout: 40_000, interval: 250 },
      ).not.toBe('running');
    } finally {
      await pool.query('DELETE FROM application_deletions WHERE id = $1', [runId]);
      await pool.query('DELETE FROM environments WHERE application_id = $1', [app.id]);
      await pool.query('DELETE FROM applications WHERE id = $1', [app.id]);
      await setRestrictedAccount();
    }
  });
});

describe('GAP-3: mixed-visibility grouping deletion and change queue', () => {
  test('preview and findRunningChange ignore hidden environments, warnings, blockers and running changes', async () => {
    const { applications } = await import('../packages/db/src/index');
    const { findRunningChange } = await import('../packages/db/src/change-queue');
    const appDelRoute = await import('../apps/web/src/app/api/applications/[id]/deletion/route');

    const app = await applications(pool, organizationId).createApplication({ name: `MixedPreview-${randomUUID().slice(0, 6)}` });
    const visEnv = await applications(pool, organizationId).createEnvironment(app.id, {
      name: 'mix-vis-env', cloudTargetId: visible.targetId, protectionTier: 'standard',
    });
    const hidEnv = await applications(pool, organizationId).createEnvironment(app.id, {
      name: 'mix-hid-env', cloudTargetId: hidden.targetId, protectionTier: 'protected',
    });
    const visSvc = await addResource(visEnv.id, 'service', 'mix-vis-svc');
    const hidSvc = await addResource(hidEnv.id, 'service', 'mix-hid-svc');
    await addResource(hidEnv.id, 'database', 'mix-hid-db', { deletionProtection: true });

    const hidChangeId = randomUUID();
    await pool.query(
      `INSERT INTO structural_changes (id, organization_id, environment_id, resource_id, action, status)
       VALUES ($1, $2, $3, $4, 'plan_apply', 'applying')`,
      [hidChangeId, organizationId, hidEnv.id, hidSvc],
    );

    try {
      await setRestrictedAccount();
      const previewRes = await appDelRoute.GET(
        linkedRequest(`${BASE}/api/applications/${app.id}/deletion`),
        { params: Promise.resolve({ id: app.id }) },
      );
      expect(previewRes.status).toBe(200);
      const preview = await previewRes.json() as ApplicationDeletionPreview;
      const serialized = JSON.stringify(preview);
      expect(serialized).not.toContain(HIDDEN_PROJECT);
      expect(serialized).not.toContain(hidden.targetId);
      expect(serialized).not.toContain('mix-hid-env');
      expect(serialized).not.toContain('mix-hid-svc');
      expect(serialized).not.toContain('mix-hid-db');
      expect(preview.environments.map(e => e.name)).toEqual(['mix-vis-env']);
      expect(preview.totals).toEqual({ environments: 1, resources: 1, byKind: { service: 1 } });
      expect(preview.blockers).toEqual([]);
      expect(preview.warnings.map(w => w.code)).toEqual(['permanent_delete']);
      expect(preview.requires).toEqual({ applicationName: true, databaseBackup: false, bucketObjects: false });

      // findRunningChange scoped by applicationId hides the hidden running change when given hiddenCloudTargetIds.
      const scoped = await findRunningChange(pool, {
        organizationId,
        applicationId: app.id,
        hiddenCloudTargetIds: [hidden.targetId],
      });
      expect(scoped.running).toBeNull();
      expect(scoped.project?.cloudTargetId).toBe(visible.targetId);

      // Without a hidden list (worker / full-access account), findRunningChange still sees it.
      const unscoped = await findRunningChange(pool, { organizationId, applicationId: app.id, hiddenCloudTargetIds: null });
      expect(unscoped.running?.id).toBe(hidChangeId);
      expect(unscoped.project?.cloudTargetId).toBe(hidden.targetId);

      // A running change in the visible environment IS still returned when hiddenCloudTargetIds is passed.
      const visChangeId = randomUUID();
      await pool.query(
        `INSERT INTO structural_changes (id, organization_id, environment_id, resource_id, action, status)
         VALUES ($1, $2, $3, $4, 'plan_apply', 'applying')`,
        [visChangeId, organizationId, visEnv.id, visSvc],
      );
      const scopedVisible = await findRunningChange(pool, {
        organizationId,
        applicationId: app.id,
        hiddenCloudTargetIds: [hidden.targetId],
      });
      expect(scopedVisible.running?.id).toBe(visChangeId);
      expect(scopedVisible.project?.cloudTargetId).toBe(visible.targetId);
      await pool.query('DELETE FROM structural_changes WHERE id = $1', [visChangeId]);

      // A running deletion of the grouping whose plan also covers the hidden project: asked about the
      // reachable project, the restricted account is told "another change", never the run it cannot see.
      await pool.query('DELETE FROM structural_changes WHERE id = $1', [hidChangeId]);
      const mixedRunId = randomUUID();
      await pool.query(
        `INSERT INTO application_deletions
           (id, organization_id, application_id, application_name, status, requested_by, scope_digest, plan)
         VALUES ($1, $2, $3, $4, 'running', 'full@example.com', 'd-running', $5::jsonb)`,
        [mixedRunId, organizationId, app.id, app.name, JSON.stringify({
          environments: [
            { id: visEnv.id, name: 'mix-vis-env', cloudTargetId: visible.targetId, projectId: VISIBLE_PROJECT },
            { id: hidEnv.id, name: 'mix-hid-env', cloudTargetId: hidden.targetId, projectId: HIDDEN_PROJECT },
          ],
        })],
      );
      try {
        for (const scope of [{ cloudTargetId: visible.targetId }, { environmentId: visEnv.id }, { applicationId: app.id }]) {
          const restricted = await findRunningChange(pool, { organizationId, ...scope, hiddenCloudTargetIds: [hidden.targetId] });
          expect(restricted.running, JSON.stringify(scope)).toBeNull();
          expect(restricted.project?.cloudTargetId).toBe(visible.targetId);
          const everything = await findRunningChange(pool, { organizationId, ...scope, hiddenCloudTargetIds: null });
          expect(everything.running, JSON.stringify(scope)).toMatchObject({ kind: 'application_deletion', id: mixedRunId });
        }
      } finally {
        await pool.query('DELETE FROM application_deletions WHERE id = $1', [mixedRunId]);
      }

      // Full-access account sees both environments, the protected warning, and blockers.
      await setFullAccessAccount();
      const fullRes = await appDelRoute.GET(
        linkedRequest(`${BASE}/api/applications/${app.id}/deletion`),
        { params: Promise.resolve({ id: app.id }) },
      );
      expect(fullRes.status).toBe(200);
      const fullPreview = await fullRes.json() as ApplicationDeletionPreview;
      expect(fullPreview.environments.map(e => e.name).sort()).toEqual(['mix-hid-env', 'mix-vis-env']);
      expect(fullPreview.warnings.map(w => w.code)).toContain('protected_environment');
      expect(fullPreview.blockers.length).toBeGreaterThan(0);
    } finally {
      await pool.query('DELETE FROM structural_changes WHERE environment_id = ANY($1::uuid[])', [[visEnv.id, hidEnv.id]]);
      await pool.query('DELETE FROM environments WHERE application_id = $1', [app.id]);
      await pool.query('DELETE FROM applications WHERE id = $1', [app.id]);
      await setRestrictedAccount();
    }
  });

  test('immediate empty-scope deletion of a mixed grouping removes only visible environments and keeps the Application and hidden environment', async () => {
    const { applications } = await import('../packages/db/src/index');
    const appsListRoute = await import('../apps/web/src/app/api/applications/route');
    const appRoute = await import('../apps/web/src/app/api/applications/[id]/route');
    const appEnvRoute = await import('../apps/web/src/app/api/applications/[id]/environments/route');
    const appDelRoute = await import('../apps/web/src/app/api/applications/[id]/deletion/route');

    const app = await applications(pool, organizationId).createApplication({ name: `MixEmptyVis-${randomUUID().slice(0, 6)}` });
    const emptyVisEnv = await applications(pool, organizationId).createEnvironment(app.id, {
      name: 'empty-vis-env', cloudTargetId: visible.targetId, protectionTier: 'standard',
    });
    const hidEnv = await applications(pool, organizationId).createEnvironment(app.id, {
      name: 'keep-hid-env', cloudTargetId: hidden.targetId, protectionTier: 'standard',
    });
    const hidSvcId = await addResource(hidEnv.id, 'service', 'keep-hid-svc');

    try {
      await setRestrictedAccount();
      const previewRes = await appDelRoute.GET(
        linkedRequest(`${BASE}/api/applications/${app.id}/deletion`),
        { params: Promise.resolve({ id: app.id }) },
      );
      const preview = await previewRes.json() as ApplicationDeletionPreview;
      expect(preview.empty).toBe(true);
      expect(preview.requires.applicationName).toBe(false);
      expect(preview.environments.map(e => e.name)).toEqual(['empty-vis-env']);

      const delRes = await appDelRoute.POST(
        jsonRequest(`/api/applications/${app.id}/deletion`, 'POST', { confirmOverrides: ['permanent_delete'] }),
        { params: Promise.resolve({ id: app.id }) },
      );
      expect(delRes.status).toBe(202);
      expect(await delRes.json()).toEqual({ deleted: true, deletion: null });

      // Visible environment is gone; hidden environment, its service, and Application row remain untouched.
      expect((await pool.query('SELECT 1 FROM environments WHERE id = $1', [emptyVisEnv.id])).rowCount).toBe(0);
      expect((await pool.query('SELECT 1 FROM environments WHERE id = $1', [hidEnv.id])).rowCount).toBe(1);
      expect((await pool.query('SELECT 1 FROM managed_resources WHERE id = $1', [hidSvcId])).rowCount).toBe(1);
      expect((await pool.query('SELECT 1 FROM applications WHERE id = $1', [app.id])).rowCount).toBe(1);

      // Audit entry mentions only the visible environment, with no hint of anything remaining.
      const { rows: [audit] } = await pool.query<{ details: Record<string, unknown> }>(
        `SELECT details FROM audit_log WHERE organization_id = $1 AND application_id = $2
           AND action = 'application_deletion_completed' ORDER BY id DESC LIMIT 1`,
        [organizationId, app.id],
      );
      expect(JSON.stringify(audit.details)).not.toContain('keep-hid-env');
      expect(JSON.stringify(audit.details)).not.toContain(HIDDEN_PROJECT);
      expect(audit.details.environments).toEqual([{ name: 'empty-vis-env', projectId: VISIBLE_PROJECT }]);

      // Restricted account no longer sees the grouping.
      expect(await (await appsListRoute.GET(linkedRequest(`${BASE}/api/applications`))).text()).not.toContain(app.name);
      expect((await appRoute.GET(
        linkedRequest(`${BASE}/api/applications/${app.id}`),
        { params: Promise.resolve({ id: app.id }) },
      )).status).toBe(404);

      // Full-access account still sees the grouping with its untouched hidden environment.
      await setFullAccessAccount();
      expect(await (await appsListRoute.GET(linkedRequest(`${BASE}/api/applications`))).text()).toContain(app.name);
      const fullEnvsRes = await appEnvRoute.GET(
        linkedRequest(`${BASE}/api/applications/${app.id}/environments`),
        { params: Promise.resolve({ id: app.id }) },
      );
      expect(fullEnvsRes.status).toBe(200);
      expect((await fullEnvsRes.json() as Array<{ name: string }>).map(e => e.name)).toEqual(['keep-hid-env']);
    } finally {
      await pool.query('DELETE FROM environments WHERE application_id = $1', [app.id]);
      await pool.query('DELETE FROM applications WHERE id = $1', [app.id]);
      await setRestrictedAccount();
    }
  });

  test('tracked deletion of a mixed grouping tears down only visible environments, supports retry, and leaves hidden records intact; all-visible grouping is deleted completely', async () => {
    const { applications } = await import('../packages/db/src/index');
    const { applicationDeletions } = await import('../packages/db/src/application-deletion');
    const appsListRoute = await import('../apps/web/src/app/api/applications/route');
    const appRoute = await import('../apps/web/src/app/api/applications/[id]/route');
    const appEnvRoute = await import('../apps/web/src/app/api/applications/[id]/environments/route');
    const appDelRoute = await import('../apps/web/src/app/api/applications/[id]/deletion/route');
    const retryRoute = await import('../apps/web/src/app/api/applications/[id]/deletion/retry/route');
    const deletionByIdRoute = await import('../apps/web/src/app/api/application-deletions/[id]/route');

    // 1. Mixed grouping with cloud visible env, empty visible env, and cloud hidden env.
    const mixed = await applications(pool, organizationId).createApplication({ name: `MixCloud-${randomUUID().slice(0, 6)}` });
    const visCloudEnv = await applications(pool, organizationId).createEnvironment(mixed.id, {
      name: 'vis-cloud-env', cloudTargetId: visible.targetId, protectionTier: 'standard',
    });
    const visEmptyEnv = await applications(pool, organizationId).createEnvironment(mixed.id, {
      name: 'vis-empty-env', cloudTargetId: visible.targetId, protectionTier: 'standard',
    });
    const hidCloudEnv = await applications(pool, organizationId).createEnvironment(mixed.id, {
      name: 'hid-cloud-env', cloudTargetId: hidden.targetId, protectionTier: 'standard',
    });
    const visSvcId = await addResource(visCloudEnv.id, 'service', 'vis-cloud-svc');
    const hidSvcId = await addResource(hidCloudEnv.id, 'service', 'hid-cloud-svc');

    // 2. All-visible grouping to verify complete removal still happens when no environment remains.
    const allVis = await applications(pool, organizationId).createApplication({ name: `AllVis-${randomUUID().slice(0, 6)}` });
    const allVisEnv = await applications(pool, organizationId).createEnvironment(allVis.id, {
      name: 'all-vis-env', cloudTargetId: visible.targetId, protectionTier: 'standard',
    });
    await addResource(allVisEnv.id, 'service', 'all-vis-svc');

    try {
      await setRestrictedAccount();

      // Cause one transient failure on visCloudEnv to prove retry works on a mixed grouping too.
      destroyAdapter.setFailure({ organizationId, id: visCloudEnv.id }, 'Transient teardown error');

      const preview = await (await appDelRoute.GET(
        linkedRequest(`${BASE}/api/applications/${mixed.id}/deletion`),
        { params: Promise.resolve({ id: mixed.id }) },
      )).json() as ApplicationDeletionPreview;
      expect(preview.environments.map(e => e.name).sort()).toEqual(['vis-cloud-env', 'vis-empty-env']);

      const reqRes = await appDelRoute.POST(
        jsonRequest(`/api/applications/${mixed.id}/deletion`, 'POST', {
          applicationName: mixed.name,
          previewDigest: preview.digest,
          confirmOverrides: ['permanent_delete'],
        }),
        { params: Promise.resolve({ id: mixed.id }) },
      );
      expect(reqRes.status).toBe(202);
      const { deleted, deletion } = await reqRes.json() as { deleted: boolean; deletion: ApplicationDeletionRun };
      expect(deleted).toBe(false);
      expect(deletion.environments.map(e => e.name).sort()).toEqual(['vis-cloud-env', 'vis-empty-env']);

      // Wait for incomplete, then clear failure and retry as the restricted account.
      await expect.poll(
        async () => (await applicationDeletions(pool, boss, restrictedActor()).get(deletion.id)).status,
        { timeout: 40_000, interval: 250 },
      ).toBe('incomplete');

      // An account that reaches every project can continue the run as it was confirmed: the
      // Environment the run left out is not "something new since you confirmed".
      await setFullAccessAccount();
      const fullRetryRes = await retryRoute.POST(
        jsonRequest(`/api/applications/${mixed.id}/deletion/retry`, 'POST', {}),
        { params: Promise.resolve({ id: mixed.id }) },
      );
      expect(fullRetryRes.status).toBe(202);
      await expect.poll(
        async () => (await applicationDeletions(pool, boss, restrictedActor()).get(deletion.id)).status,
        { timeout: 40_000, interval: 250 },
      ).toBe('incomplete');
      expect((await pool.query('SELECT 1 FROM environments WHERE id = $1', [hidCloudEnv.id])).rowCount).toBe(1);
      expect(destroyAdapter.destroyCalls.some(call => call.environmentId === hidCloudEnv.id)).toBe(false);
      await setRestrictedAccount();

      destroyAdapter.setFailure({ organizationId, id: visCloudEnv.id }, null);
      const retryRes = await retryRoute.POST(
        jsonRequest(`/api/applications/${mixed.id}/deletion/retry`, 'POST', {}),
        { params: Promise.resolve({ id: mixed.id }) },
      );
      expect(retryRes.status).toBe(202);

      await expect.poll(
        async () => (await applicationDeletions(pool, boss, restrictedActor()).get(deletion.id)).status,
        { timeout: 40_000, interval: 250 },
      ).toBe('completed');

      // Restricted account can still read its own completed deletion run (even though hid-cloud-env remains!).
      const viewDelRes = await deletionByIdRoute.GET(
        linkedRequest(`${BASE}/api/application-deletions/${deletion.id}`),
        { params: Promise.resolve({ id: deletion.id }) },
      );
      expect(viewDelRes.status).toBe(200);
      const completedRun = await viewDelRes.json() as ApplicationDeletionRun;
      expect(completedRun.status).toBe('completed');
      expect(completedRun.environments.map(e => e.name).sort()).toEqual(['vis-cloud-env', 'vis-empty-env']);
      expect(JSON.stringify(completedRun)).not.toContain('hid-cloud-env');
      expect(JSON.stringify(completedRun)).not.toContain(HIDDEN_PROJECT);

      // DB state: visible environments & resources gone; hidden environment, its service & Application row untouched.
      expect((await pool.query('SELECT 1 FROM environments WHERE id = ANY($1::uuid[])', [[visCloudEnv.id, visEmptyEnv.id]])).rowCount).toBe(0);
      expect((await pool.query('SELECT 1 FROM managed_resources WHERE id = $1', [visSvcId])).rowCount).toBe(0);
      expect((await pool.query('SELECT 1 FROM environments WHERE id = $1', [hidCloudEnv.id])).rowCount).toBe(1);
      expect((await pool.query('SELECT 1 FROM managed_resources WHERE id = $1', [hidSvcId])).rowCount).toBe(1);
      expect((await pool.query('SELECT 1 FROM applications WHERE id = $1', [mixed.id])).rowCount).toBe(1);
      expect(destroyAdapter.destroyCalls.some(call => call.environmentId === hidCloudEnv.id)).toBe(false);

      // Audit entry does not mention or hint at the remaining hidden environment.
      const { rows: [completedAudit] } = await pool.query<{ details: Record<string, unknown> }>(
        `SELECT details FROM audit_log WHERE organization_id = $1 AND application_id = $2
           AND action = 'application_deletion_completed' ORDER BY id DESC LIMIT 1`,
        [organizationId, mixed.id],
      );
      expect(JSON.stringify(completedAudit.details)).not.toContain('hid-cloud-env');
      expect(JSON.stringify(completedAudit.details)).not.toContain(HIDDEN_PROJECT);

      // Restricted account no longer sees the grouping; full-access account still sees it with hid-cloud-env.
      expect(await (await appsListRoute.GET(linkedRequest(`${BASE}/api/applications`))).text()).not.toContain(mixed.name);
      expect((await appRoute.GET(
        linkedRequest(`${BASE}/api/applications/${mixed.id}`),
        { params: Promise.resolve({ id: mixed.id }) },
      )).status).toBe(404);

      await setFullAccessAccount();
      expect(await (await appsListRoute.GET(linkedRequest(`${BASE}/api/applications`))).text()).toContain(mixed.name);
      const fullMixedEnvs = await appEnvRoute.GET(
        linkedRequest(`${BASE}/api/applications/${mixed.id}/environments`),
        { params: Promise.resolve({ id: mixed.id }) },
      );
      expect(fullMixedEnvs.status).toBe(200);
      expect((await fullMixedEnvs.json() as Array<{ name: string }>).map(e => e.name)).toEqual(['hid-cloud-env']);

      // Now delete the all-visible grouping as the restricted account: Application row MUST be deleted too.
      await setRestrictedAccount();
      const allVisPreview = await (await appDelRoute.GET(
        linkedRequest(`${BASE}/api/applications/${allVis.id}/deletion`),
        { params: Promise.resolve({ id: allVis.id }) },
      )).json() as ApplicationDeletionPreview;
      const allVisReq = await appDelRoute.POST(
        jsonRequest(`/api/applications/${allVis.id}/deletion`, 'POST', {
          applicationName: allVis.name,
          previewDigest: allVisPreview.digest,
          confirmOverrides: ['permanent_delete'],
        }),
        { params: Promise.resolve({ id: allVis.id }) },
      );
      expect(allVisReq.status).toBe(202);
      const { deletion: allVisDel } = await allVisReq.json() as { deletion: ApplicationDeletionRun };
      await expect.poll(
        async () => (await applicationDeletions(pool, boss, restrictedActor()).get(allVisDel.id)).status,
        { timeout: 40_000, interval: 250 },
      ).toBe('completed');
      expect((await pool.query('SELECT 1 FROM environments WHERE application_id = $1', [allVis.id])).rowCount).toBe(0);
      expect((await pool.query('SELECT 1 FROM applications WHERE id = $1', [allVis.id])).rowCount).toBe(0);

      // Activity reads the same for the grouping that lives on in the hidden project as for the one
      // that is gone: its entries carry no current name, and nothing that happens to it later shows.
      const auditRoute = await import('../apps/web/src/app/api/audit-log/route');
      const { auditLogExplorer } = await import('../packages/db/src/audit-log');
      type Entry = { id: string; action: string; applicationId: string | null; applicationName: string | null };
      const restrictedLog = auditLogExplorer(pool, organizationId, [hidden.targetId, emptyHiddenTargetId]);
      const entriesOf = async (log: ReturnType<typeof auditLogExplorer>, applicationId: string): Promise<Entry[]> =>
        (await log.query({ applicationId, limit: 100 })).entries;
      const mixedBefore = await entriesOf(restrictedLog, mixed.id);
      for (const own of [mixedBefore, await entriesOf(restrictedLog, allVis.id)]) {
        expect(own.map(entry => entry.action)).toEqual(expect.arrayContaining(
          ['application_created', 'application_deletion_requested', 'application_deletion_completed']));
        expect(own.map(entry => entry.applicationName)).toEqual(own.map(() => null));
      }
      // The same through the route: both "completed" entries read alike.
      const completedRes = await auditRoute.GET(linkedRequest(`${BASE}/api/audit-log?limit=100&action=application_deletion_completed`));
      expect(completedRes.status).toBe(200);
      const completed = (await completedRes.json() as { entries: Entry[] }).entries
        .filter(entry => entry.applicationId === mixed.id || entry.applicationId === allVis.id);
      expect(completed.map(entry => entry.applicationId).sort()).toEqual([mixed.id, allVis.id].sort());
      expect(completed.map(entry => entry.applicationName)).toEqual([null, null]);

      await setFullAccessAccount();
      const laterName = `Later-${randomUUID().slice(0, 6)}`;
      await applications(pool, organizationId).renameApplication(mixed.id, { name: laterName });
      const full = await entriesOf(auditLogExplorer(pool, organizationId, []), mixed.id);
      expect(full.map(entry => entry.action)).toContain('application_renamed');
      expect(full.map(entry => entry.applicationName)).toEqual(full.map(() => laterName));

      await setRestrictedAccount();
      const mixedAfter = await entriesOf(restrictedLog, mixed.id);
      expect(mixedAfter.map(entry => entry.id)).toEqual(mixedBefore.map(entry => entry.id));
      expect(mixedAfter.map(entry => entry.applicationName)).toEqual(mixedAfter.map(() => null));
      for (const address of ['/api/audit-log?limit=100', '/api/audit-log?limit=100&action=application_renamed']) {
        const response = await auditRoute.GET(linkedRequest(`${BASE}${address}`));
        expect(response.status).toBe(200);
        expect(await response.text()).not.toContain(laterName);
      }
    } finally {
      destroyAdapter.setFailure({ organizationId, id: visCloudEnv.id }, null);
      await pool.query('DELETE FROM application_deletions WHERE application_id = ANY($1::uuid[])', [[mixed.id, allVis.id]]);
      await pool.query('DELETE FROM environments WHERE application_id = ANY($1::uuid[])', [[mixed.id, allVis.id]]);
      await pool.query('DELETE FROM applications WHERE id = ANY($1::uuid[])', [[mixed.id, allVis.id]]);
      await setRestrictedAccount();
    }
  }, 90_000);
});

describe('an Environment added while a grouping is being deleted', () => {
  test('stops the run when it is in a project the account can see; one in a hidden project is left alone', async () => {
    const { applications } = await import('../packages/db/src/index');
    const { applicationDeletions } = await import('../packages/db/src/application-deletion');
    const appDelRoute = await import('../apps/web/src/app/api/applications/[id]/deletion/route');
    const workspace = applications(pool, organizationId);
    const app = await workspace.createApplication({ name: `LateEnv-${randomUUID().slice(0, 6)}` });
    const visEnv = await workspace.createEnvironment(app.id, { name: 'late-vis-env', cloudTargetId: visible.targetId, protectionTier: 'standard' });
    const hidEnv = await workspace.createEnvironment(app.id, { name: 'late-hid-env', cloudTargetId: hidden.targetId, protectionTier: 'standard' });
    await addResource(visEnv.id, 'service', 'late-vis-svc');
    const hidSvcId = await addResource(hidEnv.id, 'service', 'late-hid-svc');
    /** An Environment that appears in the grouping after the deletion was confirmed (another tab, another person). */
    const appear = async (name: string, cloudTargetId: string) => (await pool.query<{ id: string }>(
      `INSERT INTO environments (organization_id, application_id, name, protection_tier, cloud_target_id)
       VALUES ($1, $2, $3, 'standard', $4) RETURNING id`, [organizationId, app.id, name, cloudTargetId])).rows[0].id;

    try {
      await setRestrictedAccount();
      const preview = await (await appDelRoute.GET(
        linkedRequest(`${BASE}/api/applications/${app.id}/deletion`), { params: Promise.resolve({ id: app.id }) },
      )).json() as ApplicationDeletionPreview;
      expect(preview.environments.map(environment => environment.name)).toEqual(['late-vis-env']);
      const requested = await appDelRoute.POST(
        jsonRequest(`/api/applications/${app.id}/deletion`, 'POST', {
          applicationName: app.name, previewDigest: preview.digest, confirmOverrides: ['permanent_delete'],
        }), { params: Promise.resolve({ id: app.id }) });
      expect(requested.status).toBe(202);
      const { deletion } = await requested.json() as { deletion: ApplicationDeletionRun };
      // Both appear before the worker can finish (it needs the teardown, which runs on the queue).
      const lateHidden = await appear('later-hid-env', hidden.targetId);
      const lateVisible = await appear('later-vis-env', visible.targetId);

      const run = () => applicationDeletions(pool, boss, restrictedActor()).get(deletion.id);
      await expect.poll(async () => (await run()).status, { timeout: 40_000, interval: 250 }).toBe('incomplete');
      const stopped = await run();
      expect(stopped.errorMessage).toContain('has something new since you confirmed');
      // The answer names nothing of the hidden project.
      expect(JSON.stringify(stopped)).not.toContain('hid-env');
      expect(JSON.stringify(stopped)).not.toContain(HIDDEN_PROJECT);
      // Nothing that was not confirmed is removed: the grouping, the new Environment, and everything hidden.
      expect((await pool.query('SELECT 1 FROM applications WHERE id = $1', [app.id])).rowCount).toBe(1);
      expect((await pool.query('SELECT id FROM environments WHERE id = ANY($1::uuid[])', [[lateVisible, lateHidden, hidEnv.id]])).rowCount).toBe(3);
      expect((await pool.query('SELECT 1 FROM managed_resources WHERE id = $1', [hidSvcId])).rowCount).toBe(1);
      expect((await pool.query(
        `SELECT 1 FROM audit_log WHERE organization_id = $1 AND application_id = $2 AND action = 'application_deletion_completed'`,
        [organizationId, app.id])).rowCount).toBe(0);
    } finally {
      await pool.query('DELETE FROM application_deletions WHERE application_id = $1', [app.id]);
      await pool.query('DELETE FROM environment_teardowns WHERE environment_id IN (SELECT id FROM environments WHERE application_id = $1)', [app.id]).catch(() => {});
      await pool.query('DELETE FROM managed_resources WHERE environment_id IN (SELECT id FROM environments WHERE application_id = $1)', [app.id]).catch(() => {});
      await pool.query('DELETE FROM environments WHERE application_id = $1', [app.id]).catch(() => {});
      await pool.query('DELETE FROM applications WHERE id = $1', [app.id]).catch(() => {});
      await setRestrictedAccount();
    }
  }, 90_000);
});

describe('an Environment name that is already taken', () => {
  test('says "in this project" only when the other Environment is in this project', async () => {
    const { applications } = await import('../packages/db/src/index');
    const api = applications(pool, organizationId);
    const name = `taken-${randomUUID().slice(0, 6)}`;
    // Same grouping (the one named after the visible project), but in the hidden project.
    const elsewhere = await api.createEnvironment(visible.applicationId, { name, cloudTargetId: hidden.targetId, protectionTier: 'standard' });
    const here = await api.createProjectEnvironment(visible.targetId, { name: `${name}-here`, protectionTier: 'standard' });
    try {
      await expect(api.createProjectEnvironment(visible.targetId, { name, protectionTier: 'standard' }))
        .rejects.toThrow(`An environment named "${name}" already exists.`);
      await expect(api.renameEnvironment(here.id, { name })).rejects.toThrow(`An environment named "${name}" already exists.`);
      await expect(api.createProjectEnvironment(visible.targetId, { name: `${name}-here`, protectionTier: 'standard' }))
        .rejects.toThrow(`An environment named "${name}-here" already exists in this project.`);
    } finally {
      await pool.query('DELETE FROM environments WHERE id = ANY($1::uuid[])', [[elsewhere.id, here.id]]);
    }
  });
});

describe('GAP-11: Activity and Audit Log filter options and application-only entries', () => {
  test('listFilterOptions, audit-log list, single entry and Activity hide hidden-only apps and actions, and never over-hide visible or mixed entries', async () => {
    const auditRoute = await import('../apps/web/src/app/api/audit-log/route');
    const auditByIdRoute = await import('../apps/web/src/app/api/audit-log/[id]/route');
    const activityRoute = await import('../apps/web/src/app/api/activity/route');
    const { auditLogExplorer } = await import('../packages/db/src/audit-log');
    const { applications } = await import('../packages/db/src/index');

    const insertAudit = async (row: {
      applicationId?: string | null;
      environmentId?: string | null;
      cloudTargetId?: string | null;
      action: string;
      outcome: string;
      details: Record<string, unknown>;
    }) => {
      const { rows: [{ id }] } = await pool.query<{ id: string }>(
        `INSERT INTO audit_log (organization_id, application_id, environment_id, cloud_target_id, actor, action, outcome, details)
         VALUES ($1, $2, $3, $4, 'full@example.com', $5, $6, $7::jsonb) RETURNING id::text AS id`,
        [organizationId, row.applicationId ?? null, row.environmentId ?? null, row.cloudTargetId ?? null,
          row.action, row.outcome, JSON.stringify(row.details)],
      );
      return id;
    };

    // 1. Hidden-only and visible-only action/outcome rows for listFilterOptions.
    const hidOnlyActionAuditId = await insertAudit({
      cloudTargetId: hidden.targetId,
      action: 'hidden_only_audit_action_e1',
      outcome: 'hidden_only_outcome_e1',
      details: {},
    });
    await insertAudit({
      cloudTargetId: visible.targetId,
      action: 'visible_only_audit_action_e1',
      outcome: 'visible_only_outcome_e1',
      details: {},
    });

    // 2. Deleted hidden app tied via another audit_log row with cloud_target_id.
    const deletedViaAuditAppId = randomUUID();
    await insertAudit({
      applicationId: deletedViaAuditAppId,
      cloudTargetId: hidden.targetId,
      action: 'environment_created',
      outcome: 'succeeded',
      details: { name: 'gone-hid-env' },
    });
    const deletedViaAuditEntryId = await insertAudit({
      applicationId: deletedViaAuditAppId,
      action: 'application_created',
      outcome: 'succeeded',
      details: { name: 'DeletedHidViaAuditApp' },
    });

    // 3. Deleted hidden app tied via an application_deletions plan.
    const deletedViaPlanAppId = randomUUID();
    const deletedViaPlanId = randomUUID();
    await pool.query(
      `INSERT INTO application_deletions
         (id, organization_id, application_id, application_name, status, requested_by, scope_digest, plan, completed_at)
       VALUES ($1, $2, $3, 'DeletedHidViaPlanApp', 'completed', 'full@example.com', 'd-plan', $4::jsonb, clock_timestamp())`,
      [
        deletedViaPlanId, organizationId, deletedViaPlanAppId,
        JSON.stringify({
          environments: [{
            id: randomUUID(), name: 'plan-hid-env', cloudTargetId: hidden.targetId,
            projectId: HIDDEN_PROJECT, projectName: 'Hidden Project', protectionTier: 'standard',
            hasCloudResources: true, state: 'deleted', reason: null, recordsRemoved: true,
            attempt: 1, teardownId: null, items: [],
          }],
        }),
      ],
    );
    const deletedViaPlanEntryId = await insertAudit({
      applicationId: deletedViaPlanAppId,
      action: 'application_created',
      outcome: 'succeeded',
      details: { name: 'DeletedHidViaPlanApp' },
    });

    // 4. Empty application named after EMPTY_HIDDEN_PROJECT (GAP-4 tie), with an application-only audit row
    //    whose details do NOT repeat the project id.
    const emptyHidNamedApp = await applications(pool, organizationId).createApplication({ name: EMPTY_HIDDEN_PROJECT });
    const emptyHidNamedEntryId = await insertAudit({
      applicationId: emptyHidNamedApp.id,
      action: 'application_renamed',
      outcome: 'succeeded',
      details: { label: 'EmptyHidNameOnlyMarker' },
    });

    // 5. Mixed-visibility app (tied to both visible and hidden): its application-only rename entry stays visible.
    const mixedAuditApp = await applications(pool, organizationId).createApplication({ name: `MixAudit-${randomUUID().slice(0, 6)}` });
    await applications(pool, organizationId).createEnvironment(mixedAuditApp.id, {
      name: 'ma-vis', cloudTargetId: visible.targetId, protectionTier: 'standard',
    });
    await applications(pool, organizationId).createEnvironment(mixedAuditApp.id, {
      name: 'ma-hid', cloudTargetId: hidden.targetId, protectionTier: 'standard',
    });
    const mixedRenameEntryId = await insertAudit({
      applicationId: mixedAuditApp.id,
      action: 'application_renamed',
      outcome: 'succeeded',
      details: { previousName: 'OldMixAudit', name: 'VisibleMixedRenameMarker' },
    });

    // 6. Ordinary empty app (tied to no project at all): its application-only entry stays visible.
    const plainEmptyAppId = randomUUID();
    const plainEmptyEntryId = await insertAudit({
      applicationId: plainEmptyAppId,
      action: 'application_created',
      outcome: 'succeeded',
      details: { name: 'PlainEmptyOrgAppMarker' },
    });

    // 8. A hidden project's id hides an entry only as a whole word, in any letter case. A longer id
    //    that merely contains it belongs to something else and stays.
    const wordEntry = (details: Record<string, unknown>) => insertAudit({
      cloudTargetId: visible.targetId, action: 'visible_only_audit_action_e1', outcome: 'visible_only_outcome_e1', details,
    });
    const longerIdEntryId = await wordEntry({
      label: 'LongerIdMarker', service: `${HIDDEN_PROJECT}-prod`, other: `my-${HIDDEN_PROJECT}`, third: `${HIDDEN_PROJECT}_copy`,
    });
    const wholeWordEntryIds = [
      await wordEntry({ label: 'WholeWordMarker', image: `gcr.io/${HIDDEN_PROJECT}/web:1` }),
      await wordEntry({ label: 'UpperCaseWordMarker', note: `Copied from ${HIDDEN_PROJECT.toUpperCase()}.` }),
    ];

    // 7. Deletion-retried entry referencing a mixed deletion run (hidden because the run touches a hidden project).
    const mixedDelId = randomUUID();
    await pool.query(
      `INSERT INTO application_deletions
         (id, organization_id, application_id, application_name, status, requested_by, scope_digest, plan, completed_at)
       VALUES ($1, $2, $3, $4, 'completed', 'full@example.com', 'd-mix-retry', $5::jsonb, clock_timestamp())`,
      [
        mixedDelId, organizationId, mixedAuditApp.id, mixedAuditApp.name,
        JSON.stringify({
          environments: [
            { id: randomUUID(), name: 'v', cloudTargetId: visible.targetId, projectId: VISIBLE_PROJECT, projectName: 'Visible', protectionTier: 'standard', hasCloudResources: true, state: 'deleted', reason: null, recordsRemoved: true, attempt: 1, teardownId: null, items: [] },
            { id: randomUUID(), name: 'h', cloudTargetId: hidden.targetId, projectId: HIDDEN_PROJECT, projectName: 'Hidden', protectionTier: 'standard', hasCloudResources: true, state: 'deleted', reason: null, recordsRemoved: true, attempt: 1, teardownId: null, items: [] },
          ],
        }),
      ],
    );
    const mixedRetryEntryId = await insertAudit({
      applicationId: mixedAuditApp.id,
      action: 'application_deletion_retried',
      outcome: 'queued',
      details: { deletionId: mixedDelId, name: 'HiddenMixedRetryMarker', attempt: 2 },
    });

    try {
      await setRestrictedAccount();

      // listFilterOptions excludes hidden-only actions/outcomes and hidden empty apps.
      const restrictedOpts = await auditLogExplorer(pool, organizationId, [hidden.targetId, emptyHiddenTargetId]).listFilterOptions();
      expect(restrictedOpts.actions).not.toContain('hidden_only_audit_action_e1');
      expect(restrictedOpts.outcomes).not.toContain('hidden_only_outcome_e1');
      expect(restrictedOpts.actions).toContain('visible_only_audit_action_e1');
      expect(restrictedOpts.outcomes).toContain('visible_only_outcome_e1');
      expect(restrictedOpts.applications.map(a => a.name)).not.toContain(EMPTY_HIDDEN_PROJECT);

      // GET /api/audit-log & GET /api/activity hide all hidden-tied entries and keep visible/mixed/plain-empty ones.
      const logRes = await auditRoute.GET(linkedRequest(`${BASE}/api/audit-log?limit=100`));
      expect(logRes.status).toBe(200);
      const logBody = await logRes.text();
      for (const secret of ['hidden_only_audit_action_e1', 'DeletedHidViaAuditApp', 'DeletedHidViaPlanApp', 'EmptyHidNameOnlyMarker', 'HiddenMixedRetryMarker', 'WholeWordMarker', 'UpperCaseWordMarker']) {
        expect(logBody).not.toContain(secret);
      }
      for (const expected of ['visible_only_audit_action_e1', 'VisibleMixedRenameMarker', 'PlainEmptyOrgAppMarker', 'LongerIdMarker']) {
        expect(logBody).toContain(expected);
      }

      const actRes = await activityRoute.GET(linkedRequest(`${BASE}/api/activity?limit=100&raw=1`));
      expect(actRes.status).toBe(200);
      const actBody = await actRes.text();
      for (const secret of ['hidden_only_audit_action_e1', 'DeletedHidViaAuditApp', 'DeletedHidViaPlanApp', 'EmptyHidNameOnlyMarker', 'HiddenMixedRetryMarker', 'WholeWordMarker', 'UpperCaseWordMarker']) {
        expect(actBody).not.toContain(secret);
      }
      for (const expected of ['visible_only_audit_action_e1', 'VisibleMixedRenameMarker', 'PlainEmptyOrgAppMarker', 'LongerIdMarker']) {
        expect(actBody).toContain(expected);
      }

      // Single-entry lookup for hidden ids answers identically to a non-existent id.
      const nonexistentRes = await auditByIdRoute.GET(
        linkedRequest(`${BASE}/api/audit-log/999999999`),
        { params: Promise.resolve({ id: '999999999' }) },
      );
      const nonexistentBody = await nonexistentRes.json();
      expect(nonexistentRes.status).toBe(404);

      for (const hiddenEntryId of [hidOnlyActionAuditId, deletedViaAuditEntryId, deletedViaPlanEntryId, emptyHidNamedEntryId, mixedRetryEntryId, ...wholeWordEntryIds]) {
        const res = await auditByIdRoute.GET(
          linkedRequest(`${BASE}/api/audit-log/${hiddenEntryId}`),
          { params: Promise.resolve({ id: hiddenEntryId }) },
        );
        expect(res.status).toBe(nonexistentRes.status);
        expect(await res.json()).toEqual(nonexistentBody);
      }

      // Visible mixed & plain-empty single entries return 200.
      for (const visibleEntryId of [mixedRenameEntryId, plainEmptyEntryId, longerIdEntryId]) {
        const res = await auditByIdRoute.GET(
          linkedRequest(`${BASE}/api/audit-log/${visibleEntryId}`),
          { params: Promise.resolve({ id: visibleEntryId }) },
        );
        expect(res.status).toBe(200);
      }

      // Full-access account still gets every action, outcome, and entry (no over-hiding).
      await setFullAccessAccount();
      const fullOpts = await auditLogExplorer(pool, organizationId, []).listFilterOptions();
      expect(fullOpts.actions).toContain('hidden_only_audit_action_e1');
      expect(fullOpts.outcomes).toContain('hidden_only_outcome_e1');
      expect(fullOpts.applications.map(a => a.name)).toContain(EMPTY_HIDDEN_PROJECT);

      const fullLogBody = await (await auditRoute.GET(linkedRequest(`${BASE}/api/audit-log?limit=100`))).text();
      for (const marker of ['hidden_only_audit_action_e1', 'DeletedHidViaAuditApp', 'DeletedHidViaPlanApp', 'EmptyHidNameOnlyMarker', 'HiddenMixedRetryMarker', 'WholeWordMarker', 'UpperCaseWordMarker', 'LongerIdMarker']) {
        expect(fullLogBody).toContain(marker);
      }
      for (const entryId of [hidOnlyActionAuditId, deletedViaAuditEntryId, deletedViaPlanEntryId, emptyHidNamedEntryId, mixedRetryEntryId]) {
        const res = await auditByIdRoute.GET(
          linkedRequest(`${BASE}/api/audit-log/${entryId}`),
          { params: Promise.resolve({ id: entryId }) },
        );
        expect(res.status).toBe(200);
      }
    } finally {
      await pool.query('DELETE FROM application_deletions WHERE id = ANY($1::uuid[])', [[deletedViaPlanId, mixedDelId]]);
      await pool.query('DELETE FROM environments WHERE application_id = $1', [mixedAuditApp.id]);
      await pool.query('DELETE FROM applications WHERE id = ANY($1::uuid[])', [[emptyHidNamedApp.id, mixedAuditApp.id]]);
      await setRestrictedAccount();
    }
  });
});
