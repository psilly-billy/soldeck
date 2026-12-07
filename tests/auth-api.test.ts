import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import {
  applications,
  cloudTargets,
  createDatabase,
  DATABASE_SCHEMA_VERSION,
  DEFAULT_ORGANIZATION_ID,
  externalResources,
  migrate,
} from '../packages/db/src/index';
import { createTestDatabase, type TestDatabase } from './test-database';
import { auditLogExplorer } from '../packages/db/src/audit-log';
import { databaseAdministration } from '../packages/db/src/database-admin';
import { day2Operations } from '../packages/db/src/operations';
import { FakeDay2OperationsAdapter } from '../packages/core/src/operations';
import { FakeDatabaseAdminAdapter } from '../apps/worker/src/gcp-database-admin';
import type { ActorContext } from '../packages/core/src/actor';
import type { AdminMutationRecord, AdminMutationResult } from '../packages/core/src/database-admin';
import {
  createMemoryGoogleSessionStore, setGoogleSessionDependencies,
} from '../apps/web/src/google-session';
import { FakeAccountAccessAdapter } from '../packages/core/src/gcp-permissions';
import {
  createApplication,
  requestApplicationDeletion,
  listApplications,
  setProtectionTier,
  viewApplication,
  viewEnvironment,
} from '../apps/web/src/applications-api';
import { queryAuditLog } from '../apps/web/src/audit-log-api';
import { requestEnvironmentTeardown } from '../apps/web/src/audit-teardown-api';
import { registerCloudTarget } from '../apps/web/src/cloud-target-api';
import {
  databaseAdminHandler,
  getDatabaseMutationHandler,
  listDatabaseMutationsHandler,
  reconcileDatabaseMutationHandler,
} from '../apps/web/src/database-admin-api';
import { postDeployment } from '../apps/web/src/deployments-api';
import { triggerDiscovery } from '../apps/web/src/external-resources-api';
import * as runtime from '../apps/web/src/runtime';
import { managedExtrasRoute } from '../apps/web/src/managed-extras-api';
import { upsertService } from '../apps/web/src/managed-resources-api';
import {
  confirmOperationHandler,
  createOperationHandler,
  listOperationsHandler,
} from '../apps/web/src/operations-api';

const ORG_A = DEFAULT_ORGANIZATION_ID;
/** Another organization's rows in the same database: never visible to this install's requests. */
const ORG_B = randomUUID();
const OTHER_ORG: ActorContext = { actor: 'someone-else@example.com', organizationId: ORG_B };

/** The Google account the default test session is signed in as (FakeAccountAccessAdapter). */
const SIGNED_IN = 'you@example.com';

afterEach(() => {
  vi.unstubAllEnvs();
  setGoogleSessionDependencies(null);
});

describe('Sign-in before service/provider execution (Soldeck has no roles)', () => {
  test('requests made while Soldeck is not signed in to Google return 401 sign_in_required before any service factory or provider', async () => {
    // gcloud is signed in, but nobody confirmed the account in Soldeck.
    setGoogleSessionDependencies({ accounts: new FakeAccountAccessAdapter(), store: createMemoryGoogleSessionStore(null) });
    const factorySpy = vi.fn();
    const portSpy = vi.fn();

    const checks: Array<Promise<Response>> = [
      databaseAdminHandler(
        randomUUID(),
        'logical-databases',
        new Request('http://127.0.0.1/api/databases/x/logical-databases', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'appdb' }),
        }),
        factorySpy,
      ),
      createOperationHandler(
        new Request('http://127.0.0.1/api/operations', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ operationType: 'db_backup', ownership: 'managed', resourceId: randomUUID() }),
        }),
        factorySpy,
        portSpy,
      ),
      createOperationHandler(
        new Request('http://127.0.0.1/api/operations', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            operationType: 'db_backup_delete', ownership: 'managed', resourceId: randomUUID(),
            externalBackupId: '101', confirmation: '101',
          }),
        }),
        factorySpy,
        portSpy,
      ),
      confirmOperationHandler(
        randomUUID(),
        new Request('http://127.0.0.1/api/operations/x/confirm', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ confirmationText: 'prod' }),
        }),
        factorySpy,
      ),
      createApplication(
        new Request('http://127.0.0.1/api/applications', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'web' }),
        }),
        factorySpy,
      ),
      requestApplicationDeletion(
        randomUUID(),
        new Request('http://127.0.0.1/api/applications/x', {
          method: 'DELETE',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({}),
        }),
        factorySpy,
      ),
      registerCloudTarget(
        new Request('http://127.0.0.1/api/cloud-targets', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ projectId: 'p', displayName: 'd', defaultRegion: 'us-central1' }),
        }),
        factorySpy,
      ),
      upsertService(
        randomUUID(),
        new Request('http://127.0.0.1/api/environments/x/services', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'api' }),
        }),
        factorySpy,
      ),
      managedExtrasRoute('database', factorySpy).POST(
        new Request('http://127.0.0.1/api/environments/x/databases', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'db' }),
        }),
        { params: Promise.resolve({ id: randomUUID() }) },
      ),
      postDeployment(
        randomUUID(),
        new Request('http://127.0.0.1/api/environments/x/deployments', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'deploy', managedResourceId: randomUUID() }),
        }),
        factorySpy,
      ),
      requestEnvironmentTeardown(
        randomUUID(),
        factorySpy,
        new Request('http://127.0.0.1/api/environments/x/teardown', {
          method: 'POST',
        }),
      ),
      triggerDiscovery(
        randomUUID(),
        new Request('http://127.0.0.1/api/cloud-targets/x/discover', {
          method: 'POST',
        }),
        factorySpy,
      ),
    ];

    const responses = await Promise.all(checks);
    for (const res of responses) {
      expect(res.status).toBe(401);
      expect(await res.json()).toMatchObject({ code: 'sign_in_required', gcloudAccount: SIGNED_IN, sessionAccount: null });
    }
    expect(factorySpy).not.toHaveBeenCalled();
    expect(portSpy).not.toHaveBeenCalled();
  });

  test('an old Authorization header is ignored: the request reaches the service as the signed-in Google account', async () => {
    const factorySpy = vi.fn(async () => ({ createApplication: vi.fn(async () => ({ id: 'app' })) }) as never);
    const response = await createApplication(new Request('http://127.0.0.1/api/applications', {
      method: 'POST',
      headers: { authorization: 'Bearer tok-viewer', 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'web' }),
    }), factorySpy);
    expect(response.status).toBe(201);
    expect(factorySpy).toHaveBeenCalledWith({ actor: SIGNED_IN, googleEmail: SIGNED_IN, organizationId: ORG_A });
  });

  test('reconcile and pending admin mutations return 202 without false completion', async () => {
    const dbId = randomUUID();
    const mutationId = randomUUID();

    // Running status returns 202.
    const pendingMutation: AdminMutationRecord = {
      id: mutationId,
      databaseId: dbId,
      kind: 'rotate_password',
      name: 'appuser',
      status: 'running',
      stage: 'polling',
      secretId: 'db-pass',
      secretRollout: 'not_applicable',
    };
    const reconcileSpy = vi.fn().mockResolvedValue(pendingMutation);
    const adminRes = await reconcileDatabaseMutationHandler(
      dbId,
      mutationId,
      new Request(`http://127.0.0.1/api/databases/${dbId}/mutations/${mutationId}/reconcile`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      }),
      async () => ({ reconcileMutation: reconcileSpy }) as never,
    );
    expect(adminRes.status).toBe(202);
    expect(await adminRes.json()).toEqual(pendingMutation);
    expect(reconcileSpy).toHaveBeenCalledTimes(1);

    // Pending createUser response returns 202 with AdminMutationResult.
    const pendingResult: AdminMutationResult = {
      name: 'appuser',
      type: 'BUILT_IN',
      secretId: 'db-pass',
      secretRollout: 'not_applicable',
      mutation: pendingMutation,
    };
    const createRes = await databaseAdminHandler(
      dbId,
      'users',
      new Request(`http://127.0.0.1/api/databases/${dbId}/users`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'appuser', secretId: 'db-pass' }),
      }),
      async () => ({ rotatePassword: vi.fn().mockResolvedValue(pendingResult) }) as never,
    );
    expect(createRes.status).toBe(202);
    expect(await createRes.json()).toEqual(pendingResult);
  });
});

describe('Audit attribution and row isolation (PostgreSQL)', () => {
  // A throw-away database: this suite must never write to the dev database.
  let database: TestDatabase;
  let pool: ReturnType<typeof createDatabase>;
  const boss = {
    createQueue: vi.fn().mockResolvedValue(undefined),
    send: vi.fn().mockResolvedValue(randomUUID()),
  } as unknown as Parameters<typeof day2Operations>[1];
  let orgATargetId = '';
  let orgAAppId = '';
  let orgAEnvId = '';
  let orgADbId = '';
  let orgAOpId = '';

  beforeAll(async () => {
    database = await createTestDatabase();
    pool = createDatabase(database.url);
    await migrate(pool);
    await pool.query(`INSERT INTO organizations (id, name) VALUES ($1, 'Org B') ON CONFLICT (id) DO NOTHING`, [ORG_B]);

    const targetsA = cloudTargets(pool, boss, ORG_A);
    const targetA = await targetsA.register({
      projectId: `org-a-proj-${randomUUID().slice(0, 8)}`,
      displayName: 'Org A Project',
      defaultRegion: 'us-central1',
    });
    orgATargetId = targetA.id;
    await pool.query(`UPDATE cloud_targets SET status = 'healthy' WHERE organization_id = $1 AND id = $2`, [ORG_A, orgATargetId]);

    const appsA = applications(pool, ORG_A);
    const appA = await appsA.createApplication({ name: `org-a-app-${randomUUID().slice(0, 6)}` });
    orgAAppId = appA.id;
    const envA = await appsA.createEnvironment(orgAAppId, {
      name: `prod-${randomUUID().slice(0, 6)}`,
      cloudTargetId: orgATargetId,
      protectionTier: 'protected',
    });
    orgAEnvId = envA.id;

    orgADbId = randomUUID();
    await pool.query(
      `INSERT INTO managed_resources (organization_id, id, environment_id, resource_type, name, spec, applied_spec, status)
       VALUES ($1, $2, $3, 'database', $4, '{"tier":"db-f1-micro"}'::jsonb, '{"tier":"db-f1-micro","region":"us-central1"}'::jsonb, 'healthy')`,
      [ORG_A, orgADbId, orgAEnvId, `org-a-db-${randomUUID().slice(0, 6)}`],
    );
  });

  afterAll(async () => {
    try {
      await pool?.end();
    } finally {
      await database?.drop();
    }
  });

  test('any signed-in account can change Environment protection through the API (Soldeck has no roles)', async () => {
    const env = await applications(pool, ORG_A).createEnvironment(orgAAppId, {
      name: 'protection-downgrade', cloudTargetId: orgATargetId, protectionTier: 'protected',
    });
    const get = vi.fn(async (actor: ActorContext) => applications(pool, actor));
    const request = (confirmOverrides?: string[]) => new Request('http://127.0.0.1/api/environments/protection', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ protectionTier: 'standard', ...(confirmOverrides ? { confirmOverrides } : {}) }),
    });

    // Lowering protection is an "Are you sure?" warning, never a role refusal.
    const unconfirmed = await setProtectionTier(env.id, request(), get);
    expect(unconfirmed.status).toBe(409);
    expect(await unconfirmed.json()).toMatchObject({
      code: 'confirmation_required', warnings: [expect.objectContaining({ code: 'protected_environment' })],
    });
    const response = await setProtectionTier(env.id, request(['protected_environment']), get);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ protectionTier: 'standard' });
    expect(get).toHaveBeenCalledWith(expect.objectContaining({ actor: SIGNED_IN }));
  });

  test('the default managed extras route records the authenticated actor on structural requests', async () => {
    const env = await applications(pool, ORG_A).createEnvironment(orgAAppId, {
      name: 'extras-audit', cloudTargetId: orgATargetId, protectionTier: 'standard',
    });
    const runtimeStub = vi.spyOn(runtime, 'getRuntime').mockResolvedValue({
      pool, boss, schemaVersion: DATABASE_SCHEMA_VERSION,
    });
    try {
      const response = await managedExtrasRoute('bucket').POST(new Request('http://127.0.0.1/api/buckets', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: `audit-attribution-${randomUUID().slice(0, 8)}`, storageClass: 'STANDARD' }),
      }), { params: Promise.resolve({ id: env.id }) });
      expect(response.status).toBe(202);
      await expect(pool.query(`SELECT actor FROM audit_log
        WHERE organization_id = $1 AND environment_id = $2 AND action = 'structural_plan_requested'`, [ORG_A, env.id]))
        .resolves.toMatchObject({ rows: [{ actor: SIGNED_IN }] });
    } finally {
      runtimeStub.mockRestore();
    }
  });

  test('rows of another organization stay out of reach, and the signed-in account reaches request/confirmation/completion audits', async () => {

    const fakeOpsPort = new FakeDay2OperationsAdapter();
    const getOps = async (actor: ActorContext) => day2Operations(pool, boss, actor, fakeOpsPort);
    const fakeAdminPort = new FakeDatabaseAdminAdapter();
    const getAdmin = async (actor: ActorContext) => databaseAdministration(pool, actor, fakeAdminPort, boss);
    // A request always acts in this install's one organization. These factories stand in for the
    // rows of another organization, to prove the row filters hold.
    const otherApps = async () => applications(pool, ORG_B);
    const otherAudit = async () => auditLogExplorer(pool, ORG_B);
    const otherOps = async () => day2Operations(pool, boss, OTHER_ORG, fakeOpsPort);
    const otherAdmin = async () => databaseAdministration(pool, OTHER_ORG, fakeAdminPort, boss);

    // 1. A Protected Environment db_stop is requested (awaiting_confirmation), then confirmed.
    const reqOpRes = await createOperationHandler(
      new Request('http://127.0.0.1/api/operations', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          operationType: 'db_stop',
          ownership: 'managed',
          resourceId: orgADbId,
        }),
      }),
      getOps,
      () => fakeOpsPort,
    );
    expect(reqOpRes.status).toBe(202);
    const op = await reqOpRes.json();
    expect(op.status).toBe('awaiting_confirmation');
    orgAOpId = op.id;

    // Another organization cannot confirm this operation.
    const envOverview = await applications(pool, ORG_A).getEnvironmentOverview(orgAEnvId);
    const crossConfirm = await confirmOperationHandler(
      orgAOpId,
      new Request(`http://127.0.0.1/api/operations/${orgAOpId}/confirm`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ confirmationText: envOverview.environment.name }),
      }),
      otherOps,
    );
    expect(crossConfirm.status).toBe(404);

    // The signed-in Google account is recorded as the confirmer.
    const confirmRes = await confirmOperationHandler(
      orgAOpId,
      new Request(`http://127.0.0.1/api/operations/${orgAOpId}/confirm`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ confirmationText: envOverview.environment.name }),
      }),
      getOps,
    );
    expect(confirmRes.status).toBe(202);
    expect(confirmRes.headers.get('cache-control')).toBe('no-store');

    const { rows: [opRow] } = await pool.query<{ requested_by: string; confirmed_by: string }>(
      `SELECT requested_by, confirmed_by FROM operations WHERE organization_id = $1 AND id = $2`,
      [ORG_A, orgAOpId],
    );
    expect(opRow.requested_by).toBe(SIGNED_IN);
    expect(opRow.confirmed_by).toBe(SIGNED_IN);

    // Clear the queued operation so database admin mutation can run on the instance.
    await pool.query(`UPDATE operations SET status = 'succeeded', completed_at = clock_timestamp() WHERE id = $1`, [orgAOpId]);

    // 2. Creating a logical database: the signed-in account reaches request + completion audits.
    const createDbRes = await databaseAdminHandler(
      orgADbId,
      'logical-databases',
      new Request(`http://127.0.0.1/api/databases/${orgADbId}/logical-databases`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'orders' }),
      }),
      getAdmin,
    );
    expect([201, 202]).toContain(createDbRes.status);
    const createDbBody = (await createDbRes.json()) as AdminMutationResult;
    const mutationId = createDbBody.mutation.id;

    // Verify real actor in audit_log for both operation request/confirm and database admin request/completion.
    const { rows: auditRows } = await pool.query<{ action: string; outcome: string; actor: string }>(
      `SELECT action, outcome, actor FROM audit_log WHERE organization_id = $1 AND action IN (
        'operation_requested', 'operation_confirmed', 'database_created'
      ) ORDER BY occurred_at ASC`,
      [ORG_A],
    );
    // Audit entries record the signed-in Google account as the actor.
    expect(auditRows.some(row => row.action === 'operation_requested' && row.actor === SIGNED_IN)).toBe(true);
    expect(auditRows.some(row => row.action === 'operation_confirmed' && row.actor === SIGNED_IN)).toBe(true);
    expect(auditRows.some(row => row.action === 'database_created' && row.outcome === 'requested' && row.actor === SIGNED_IN)).toBe(true);
    expect(auditRows.some(row => row.action === 'database_created' && row.outcome === 'succeeded' && row.actor === SIGNED_IN)).toBe(true);
    expect(auditRows.every(row => row.actor !== 'local operator')).toBe(true);

    // 3. Reads through another organization's rows return scoped 404 / empty results.
    const orgBApps = await listApplications(otherApps, new Request('http://127.0.0.1/api/applications'));
    expect(orgBApps.status).toBe(200);
    expect(await orgBApps.json()).toEqual([]);

    const orgBAppView = await viewApplication(orgAAppId, otherApps, new Request(`http://127.0.0.1/api/applications/${orgAAppId}`));
    expect(orgBAppView.status).toBe(404);

    const orgBEnvView = await viewEnvironment(orgAEnvId, otherApps, new Request(`http://127.0.0.1/api/environments/${orgAEnvId}`));
    expect(orgBEnvView.status).toBe(404);

    const orgBAudit = await queryAuditLog(new Request('http://127.0.0.1/api/audit-log'), otherAudit);
    expect(orgBAudit.status).toBe(200);
    expect((await orgBAudit.json()).entries).toEqual([]);

    const orgBOps = await listOperationsHandler(new Request('http://127.0.0.1/api/operations'), otherOps);
    expect(orgBOps.status).toBe(200);
    expect((await orgBOps.json()).operations).toEqual([]);

    const orgBDbDetails = await databaseAdminHandler(
      orgADbId,
      'details',
      new Request(`http://127.0.0.1/api/databases/${orgADbId}/details`),
      otherAdmin,
    );
    expect(orgBDbDetails.status).toBe(404);

    const orgBMutations = await listDatabaseMutationsHandler(
      orgADbId,
      new Request(`http://127.0.0.1/api/databases/${orgADbId}/mutations`),
      otherAdmin,
    );
    expect(orgBMutations.status).toBe(404);
    expect(orgBMutations.headers.get('cache-control')).toBe('no-store');

    const orgBMutationGet = await getDatabaseMutationHandler(
      orgADbId,
      mutationId,
      new Request(`http://127.0.0.1/api/databases/${orgADbId}/mutations/${mutationId}`),
      otherAdmin,
    );
    expect(orgBMutationGet.status).toBe(404);

    const orgAMutationGet = await getDatabaseMutationHandler(
      orgADbId,
      mutationId,
      new Request(`http://127.0.0.1/api/databases/${orgADbId}/mutations/${mutationId}`),
      getAdmin,
    );
    expect(orgAMutationGet.status).toBe(200);
    expect((await orgAMutationGet.json()).id).toBe(mutationId);

    // Unused helper import sanity check.
    expect(typeof externalResources).toBe('function');
  });

  test('registerCloudTarget connects any project, ignores an old allowlist, and records the signed-in account', async () => {
    const getTargets = async (actor: ActorContext) =>
      cloudTargets(pool, boss, actor);
    const allowedProjA = `org-a-reg-${randomUUID().slice(0, 6)}`;
    // A leftover allowlist from an older Soldeck that does not name this project changes nothing.
    vi.stubEnv('SOLDECK_ORG_ALLOWED_PROJECTS', JSON.stringify({ [ORG_A]: ['some-other-project'] }));

    const allowedRes = await registerCloudTarget(
      new Request('http://127.0.0.1/api/cloud-targets', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ projectId: allowedProjA, displayName: 'Org A Allowed', defaultRegion: 'us-central1' }),
      }),
      getTargets,
    );
    expect(allowedRes.status).toBe(201);
    const created = await allowedRes.json();

    // The audit log records the signed-in Google account.
    const { rows: targetAudit } = await pool.query<{ actor: string; action: string }>(
      `SELECT actor, action FROM audit_log WHERE organization_id = $1 AND cloud_target_id = $2`,
      [ORG_A, created.id],
    );
    expect(targetAudit).toEqual([{ actor: SIGNED_IN, action: 'registered' }]);
  });
});

