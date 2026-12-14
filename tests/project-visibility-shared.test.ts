/**
 * Account-scoping regression tests for shared lookups (ADR 0006):
 * - GAP-6: systemResourceConfig() and bucket responses / creation warnings
 * - GAP-9: billing resolveEnableTargets() guidance
 * - GAP-12: cross-project requestId conflict responses (IAM & state-location)
 * - GAP-5: countWaitingBackgroundWork() excluding jobs held back for hidden projects
 * - GAP-13: in-memory account-discovery and project-creation caches after access revocation
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import type { Pool } from 'pg';
import type { GoogleProjectLifecycle } from '../packages/core/src/project-deletion';
import { FakeAccountAccessAdapter } from '../packages/core/src/fakes/gcp-permissions';
import { FakeProjectCreationAdapter } from '../packages/core/src/fakes/project-creation';
import type { ProjectCreationDependencies } from '../apps/web/src/project-creation-api';
import { createTestDatabase, type TestDatabase } from './test-database';
import { linkedRequest } from './access-cookie';

const BASE = 'http://127.0.0.1:3999';
const VISIBLE_PROJECT = 'example-visible-0001';
const HIDDEN_PROJECT = 'example-hidden-0001';
const HIDDEN_ONLY_PROJECT = 'example-hidden-only-0002';
const CREATED_HIDDEN_PROJECT = 'example-created-hid-0003';
const HIDDEN_STATE_BUCKET = `${HIDDEN_PROJECT}-soldeck-state`;
const HIDDEN_ONLY_STATE_BUCKET = `${HIDDEN_ONLY_PROJECT}-soldeck-state`;
const HIDDEN_ONLY_OLD_BUCKET = 'only-in-hidden-old-state';
const SHARED_LEGACY_BUCKET = 'shared-legacy-soldeck-state';

const GENERIC_FORMER_REASON =
  'Soldeck kept its records in this bucket before it moved them. It keeps a copy, and Soldeck no longer writes here. Deleting it loses that copy.';

let database: TestDatabase;
let pool: Pool;
let stop: () => Promise<void>;
let organizationId: string;

interface Seeded {
  targetId: string;
  environmentId: string;
  applicationId: string;
}

let visible: Seeded;
let hidden: Seeded;
let hiddenOnly: Seeded;
const googleStates = new Map<string, GoogleProjectLifecycle['state']>();

async function seedProject(projectId: string, label: string): Promise<Seeded> {
  const { cloudTargets, applications } = await import('../packages/db/src/index');
  const { getRuntime } = await import('../apps/web/src/runtime');
  const { boss } = await getRuntime();
  const target = await cloudTargets(pool, boss, organizationId).register({
    projectId,
    displayName: `${label} Project`,
    defaultRegion: 'europe-west1',
  });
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

async function expireReachForSession() {
  const { expireProjectReach } = await import('../packages/db/src/project-reach');
  const { readGoogleSessionState } = await import('../apps/web/src/google-session');
  const { resetProjectScopeRechecks } = await import('../apps/web/src/project-scope');
  const session = await readGoogleSessionState();
  if (session.account) await expireProjectReach(pool, session.account);
  resetProjectScopeRechecks();
}

async function withProjectState<T>(
  projectId: string,
  state: GoogleProjectLifecycle['state'],
  run: () => Promise<T>,
): Promise<T> {
  const previous = googleStates.get(projectId);
  googleStates.set(projectId, state);
  await expireReachForSession();
  try {
    return await run();
  } finally {
    if (previous === undefined) googleStates.delete(projectId);
    else googleStates.set(projectId, previous);
    await expireReachForSession();
  }
}

beforeAll(async () => {
  database = await createTestDatabase();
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
  visible = await seedProject(VISIBLE_PROJECT, 'Visible');
  hidden = await seedProject(HIDDEN_PROJECT, 'Hidden');
  hiddenOnly = await seedProject(HIDDEN_ONLY_PROJECT, 'HiddenOnly');
  googleStates.set(VISIBLE_PROJECT, 'ACTIVE');
  googleStates.set(HIDDEN_PROJECT, 'NOT_VISIBLE');
  googleStates.set(HIDDEN_ONLY_PROJECT, 'NOT_VISIBLE');
  const { setProjectScopeDependencies } = await import('../apps/web/src/project-scope');
  setProjectScopeDependencies(async () => ({
    pool,
    probe: { readProject: async projectId => ({ state: googleStates.get(projectId) ?? 'NOT_VISIBLE', deleteTime: null }) },
  }));
}, 60_000);

afterAll(async () => {
  const { setProjectScopeDependencies } = await import('../apps/web/src/project-scope');
  const { setGoogleSessionDependencies } = await import('../apps/web/src/google-session');
  const { resetAccountDiscovery, setAccountDiscoveryDependencies } = await import('../apps/web/src/account-discovery-api');
  const { resetProjectCreations } = await import('../apps/web/src/project-creation-api');
  setProjectScopeDependencies(null);
  setGoogleSessionDependencies(null);
  setAccountDiscoveryDependencies(null);
  resetAccountDiscovery();
  resetProjectCreations();
  await stop?.();
  await database?.drop();
  vi.unstubAllEnvs();
}, 60_000);

describe('Account-scoping in shared lookups', () => {
  test('GAP-6: systemResourceConfig hides hidden state buckets while protecting shared former buckets generically', async () => {
    const extListRoute = await import('../apps/web/src/app/api/external-resources/route');
    const extGetRoute = await import('../apps/web/src/app/api/external-resources/[id]/route');
    const extDelRoute = await import('../apps/web/src/app/api/external-resources/[id]/delete/route');
    const bucketDetailRoute = await import('../apps/web/src/app/api/buckets/[origin]/[id]/route');
    const envBucketsRoute = await import('../apps/web/src/app/api/environments/[id]/buckets/route');
    const { systemResourceConfig } = await import('../packages/db/src/state-location');

    await pool.query(
      `UPDATE cloud_targets SET state_bucket = $2, state_bucket_source = 'project', state_bucket_previous = $3 WHERE id = $1`,
      [hidden.targetId, HIDDEN_STATE_BUCKET, SHARED_LEGACY_BUCKET],
    );
    await pool.query(
      `UPDATE cloud_targets SET state_bucket = $2, state_bucket_source = 'project', state_bucket_previous = $3 WHERE id = $1`,
      [hiddenOnly.targetId, HIDDEN_ONLY_STATE_BUCKET, HIDDEN_ONLY_OLD_BUCKET],
    );
    const { rows: [sharedBucket] } = await pool.query<{ id: string }>(
      `INSERT INTO external_resources (organization_id, cloud_target_id, resource_type, native_name, region)
       VALUES ($1, $2, 'bucket', $3, 'europe-west1') RETURNING id`,
      [organizationId, visible.targetId, SHARED_LEGACY_BUCKET],
    );

    try {
      // Direct DB check: hidden current and hidden-only previous buckets are omitted;
      // shared previous bucket in a visible project stays protected with movedTo = null.
      const scopedConfig = await systemResourceConfig(pool, {
        hiddenCloudTargetIds: [hidden.targetId, hiddenOnly.targetId],
        env: {},
      });
      expect(scopedConfig.stateBuckets).not.toContain(HIDDEN_STATE_BUCKET);
      expect(scopedConfig.stateBuckets).not.toContain(HIDDEN_ONLY_STATE_BUCKET);
      expect(scopedConfig.formerStateBuckets?.[SHARED_LEGACY_BUCKET]).toBeNull();
      expect(Object.prototype.hasOwnProperty.call(scopedConfig.formerStateBuckets ?? {}, HIDDEN_ONLY_OLD_BUCKET)).toBe(false);
      expect(scopedConfig.movedStateBuckets?.[HIDDEN_PROJECT]).toBeUndefined();

      // Worker / no-account caller keeps full visibility.
      const workerConfig = await systemResourceConfig(pool, { hiddenCloudTargetIds: null, env: {} });
      expect(workerConfig.stateBuckets).toContain(HIDDEN_STATE_BUCKET);
      expect(workerConfig.formerStateBuckets?.[SHARED_LEGACY_BUCKET]).toBe(HIDDEN_STATE_BUCKET);

      // Route checks when hidden: shared bucket stays protected with generic sentence, never names hidden project/bucket.
      const listRes = await extListRoute.GET(linkedRequest(`${BASE}/api/external-resources`));
      const listBody = await listRes.text();
      expect(listRes.status).toBe(200);
      expect(listBody).not.toContain(HIDDEN_STATE_BUCKET);
      expect(listBody).not.toContain(HIDDEN_PROJECT);
      expect(listBody).toContain(GENERIC_FORMER_REASON);

      const getRes = await extGetRoute.GET(
        linkedRequest(`${BASE}/api/external-resources/${sharedBucket.id}`),
        { params: Promise.resolve({ id: sharedBucket.id }) },
      );
      const getJson = await getRes.json() as { system: { role: string; reason: string } | null };
      expect(getRes.status).toBe(200);
      expect(getJson.system?.role).toBe('former_state_bucket');
      expect(getJson.system?.reason).toBe(GENERIC_FORMER_REASON);

      const bucketRes = await bucketDetailRoute.GET(
        linkedRequest(`${BASE}/api/buckets/external/${sharedBucket.id}`),
        { params: Promise.resolve({ origin: 'external', id: sharedBucket.id }) },
      );
      const bucketJson = await bucketRes.json() as {
        system: { role: string; reason: string } | null;
        capability: { warnings: Array<{ code: string; message: string }> };
      };
      expect(bucketRes.status).toBe(200);
      expect(bucketJson.system?.role).toBe('former_state_bucket');
      expect(bucketJson.system?.reason).toBe(GENERIC_FORMER_REASON);
      expect(bucketJson.capability.warnings).toContainEqual({ code: 'state_bucket', message: GENERIC_FORMER_REASON });

      const delRes = await extDelRoute.GET(
        linkedRequest(`${BASE}/api/external-resources/${sharedBucket.id}/delete`),
        { params: Promise.resolve({ id: sharedBucket.id }) },
      );
      const delJson = await delRes.json() as { warnings: Array<{ code: string; message: string }> };
      expect(delRes.status).toBe(200);
      expect(JSON.stringify(delJson)).not.toContain(HIDDEN_STATE_BUCKET);
      expect(delJson.warnings.some(w => w.code === 'state_bucket' && w.message.includes(GENERIC_FORMER_REASON))).toBe(true);

      // Creating a bucket under the hidden project's state bucket name must NOT trigger state_bucket warning.
      const createHiddenNameRes = await envBucketsRoute.POST(
        linkedRequest(`${BASE}/api/environments/${visible.environmentId}/buckets`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: HIDDEN_STATE_BUCKET, location: 'EUROPE-WEST1', storageClass: 'STANDARD' }),
        }),
        { params: Promise.resolve({ id: visible.environmentId }) },
      );
      const createHiddenNameBody = await createHiddenNameRes.text();
      expect(createHiddenNameRes.status).not.toBe(409);
      expect(createHiddenNameBody).not.toContain('state_bucket');

      // Clean up the queued structural change and managed bucket created above before the reachable check.
      await pool.query(`DELETE FROM structural_changes WHERE environment_id = $1`, [visible.environmentId]);
      await pool.query(`DELETE FROM managed_resources WHERE environment_id = $1 AND name = $2`, [visible.environmentId, HIDDEN_STATE_BUCKET]);

      // Reachable account (no over-hiding): gets the destination bucket name and the state_bucket warning.
      await withProjectState(HIDDEN_PROJECT, 'ACTIVE', async () => {
        const visibleGetRes = await extGetRoute.GET(
          linkedRequest(`${BASE}/api/external-resources/${sharedBucket.id}`),
          { params: Promise.resolve({ id: sharedBucket.id }) },
        );
        const visibleGetJson = await visibleGetRes.json() as { system: { role: string; reason: string } | null };
        expect(visibleGetRes.status).toBe(200);
        expect(visibleGetJson.system?.reason).toBe(
          `Soldeck kept its records in this bucket before it moved them to ${HIDDEN_STATE_BUCKET}. It keeps a copy, and Soldeck no longer writes here. Deleting it loses that copy.`,
        );

        const visibleCreateRes = await envBucketsRoute.POST(
          linkedRequest(`${BASE}/api/environments/${visible.environmentId}/buckets`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: HIDDEN_STATE_BUCKET, location: 'EUROPE-WEST1', storageClass: 'STANDARD' }),
          }),
          { params: Promise.resolve({ id: visible.environmentId }) },
        );
        const visibleCreateBody = await visibleCreateRes.text();
        expect(visibleCreateRes.status).toBe(409);
        expect(visibleCreateBody).toContain('state_bucket');
      });
    } finally {
      await pool.query(`DELETE FROM structural_changes WHERE environment_id = $1`, [visible.environmentId]);
      await pool.query(`DELETE FROM managed_resources WHERE environment_id = $1 AND name = $2`, [visible.environmentId, HIDDEN_STATE_BUCKET]);
      await pool.query(`DELETE FROM external_resources WHERE id = $1`, [sharedBucket.id]);
      await pool.query(`UPDATE cloud_targets SET state_bucket = NULL, state_bucket_source = NULL, state_bucket_previous = NULL WHERE id = ANY($1::uuid[])`,
        [[hidden.targetId, hiddenOnly.targetId]]);
    }
  });

  test('a records bucket a hidden project still writes to is never described as a copy Soldeck no longer writes to', async () => {
    const extGetRoute = await import('../apps/web/src/app/api/external-resources/[id]/route');
    const extDelRoute = await import('../apps/web/src/app/api/external-resources/[id]/delete/route');
    const { systemResourceConfig } = await import('../packages/db/src/state-location');
    const VISIBLE_OWN_BUCKET = `${VISIBLE_PROJECT}-soldeck-state`;
    const OTHER_BUCKET = 'records-of-someone-else';
    const UNSEEN_BUCKET = 'records-nobody-here-sees';
    const STILL_IN_USE = 'Soldeck still keeps records in this bucket, so deleting or emptying it would break Soldeck.';
    const MOVED_AND_IN_USE = `Soldeck's records for this project moved to ${VISIBLE_OWN_BUCKET}. ${STILL_IN_USE}`;

    // The visible project moved its records out of the shared bucket; a hidden project still keeps its own there.
    await pool.query(
      `UPDATE cloud_targets SET state_bucket = $2, state_bucket_source = 'project', state_bucket_previous = $3 WHERE id = $1`,
      [visible.targetId, VISIBLE_OWN_BUCKET, SHARED_LEGACY_BUCKET],
    );
    await pool.query(`UPDATE cloud_targets SET state_bucket = $2, state_bucket_source = 'legacy' WHERE id = $1`,
      [hidden.targetId, SHARED_LEGACY_BUCKET]);
    // Another hidden project keeps its records in a bucket that lives in the visible project, and a
    // third bucket (asked for, never created) only shares a name with a hidden project's records.
    await pool.query(`UPDATE cloud_targets SET state_bucket = $2, state_bucket_source = 'legacy', state_bucket_previous = $3 WHERE id = $1`,
      [hiddenOnly.targetId, OTHER_BUCKET, UNSEEN_BUCKET]);
    const insertBucket = async (name: string) => (await pool.query<{ id: string }>(
      `INSERT INTO external_resources (organization_id, cloud_target_id, resource_type, native_name, region)
       VALUES ($1, $2, 'bucket', $3, 'europe-west1') RETURNING id`,
      [organizationId, visible.targetId, name],
    )).rows[0].id;
    const sharedId = await insertBucket(SHARED_LEGACY_BUCKET);
    const otherId = await insertBucket(OTHER_BUCKET);
    const system = async (id: string) => {
      const response = await extGetRoute.GET(linkedRequest(`${BASE}/api/external-resources/${id}`), { params: Promise.resolve({ id }) });
      const text = await response.text();
      expect(response.status).toBe(200);
      return { text, system: (JSON.parse(text) as { system: { role: string; reason: string } | null }).system };
    };

    try {
      const scoped = await systemResourceConfig(pool, { hiddenCloudTargetIds: [hidden.targetId, hiddenOnly.targetId], env: {} });
      expect(scoped.stateBucketsStillInUse).toEqual([OTHER_BUCKET, SHARED_LEGACY_BUCKET].sort());
      expect(scoped.stateBuckets).toEqual([VISIBLE_OWN_BUCKET]);
      expect(scoped.formerStateBuckets).toEqual({});
      expect(JSON.stringify(scoped)).not.toContain(UNSEEN_BUCKET);
      expect(JSON.stringify(scoped)).not.toContain(HIDDEN_PROJECT);

      const shared = await system(sharedId);
      expect(shared.system).toMatchObject({ role: 'state_bucket', reason: MOVED_AND_IN_USE });
      expect(shared.text).not.toContain('no longer writes here');
      expect(shared.text).not.toContain('Other projects');
      expect(shared.text).not.toContain(HIDDEN_PROJECT);

      const other = await system(otherId);
      expect(other.system).toMatchObject({ role: 'state_bucket', reason: STILL_IN_USE });
      expect(other.text).not.toContain(HIDDEN_ONLY_PROJECT);

      const preview = await extDelRoute.GET(linkedRequest(`${BASE}/api/external-resources/${sharedId}/delete`),
        { params: Promise.resolve({ id: sharedId }) });
      const previewJson = await preview.json() as { warnings: Array<{ code: string; message: string }> };
      expect(preview.status).toBe(200);
      expect(previewJson.warnings).toContainEqual({ code: 'state_bucket', message: MOVED_AND_IN_USE });

      // An account that reaches both projects is told who else uses it, as before.
      await withProjectState(HIDDEN_PROJECT, 'ACTIVE', async () => {
        const full = await system(sharedId);
        expect(full.system?.reason).toBe(`Soldeck's records for this project moved to ${VISIBLE_OWN_BUCKET}. `
          + 'Other projects connected to Soldeck still keep their records in this bucket, so deleting or emptying it would break Soldeck for them.');
      });

      // Nobody signed in (worker, start-up checks): nothing is hidden, so nothing is listed here.
      const worker = await systemResourceConfig(pool, { hiddenCloudTargetIds: null, env: {} });
      expect(worker.stateBucketsStillInUse).toEqual([]);
      expect(worker.stateBuckets).toEqual([OTHER_BUCKET, SHARED_LEGACY_BUCKET, VISIBLE_OWN_BUCKET].sort());
    } finally {
      await pool.query(`DELETE FROM external_resources WHERE id = ANY($1::uuid[])`, [[sharedId, otherId]]);
      await pool.query(`UPDATE cloud_targets SET state_bucket = NULL, state_bucket_source = NULL, state_bucket_previous = NULL WHERE id = ANY($1::uuid[])`,
        [[visible.targetId, hidden.targetId, hiddenOnly.targetId]]);
    }
  });

  test('GAP-9: billing guidance omits cloudTargetId for a hidden billing project and includes it when reachable', async () => {
    const billingRoute = await import('../apps/web/src/app/api/cloud-targets/[id]/billing/route');
    const rev = randomUUID();
    await pool.query(
      `INSERT INTO billing_export_configs (organization_id, cloud_target_id, billing_project_id, dataset_id, table_name, revision, updated_at, updated_by)
       VALUES ($1, $2, $3, 'billing_ds', 'gcp_billing_export_v1_000000', $4, clock_timestamp(), 'someone@example.com')
       ON CONFLICT (organization_id, cloud_target_id) DO UPDATE SET billing_project_id = EXCLUDED.billing_project_id, revision = EXCLUDED.revision`,
      [organizationId, visible.targetId, HIDDEN_PROJECT, rev],
    );
    const costsPayload = {
      status: 'unavailable',
      data: null,
      stale: false,
      observedAt: null,
      error: {
        code: 'api_disabled',
        error: 'BigQuery API is disabled.',
        guidance: {
          title: 'Enable BigQuery API',
          steps: ['Enable BigQuery API in the billing export project.'],
          enableApi: { serviceName: 'bigquery.googleapis.com', projectId: HIDDEN_PROJECT },
        },
      },
    };
    await pool.query(
      `INSERT INTO billing_cost_snapshots
         (organization_id, cloud_target_id, config_revision, costs, observed_at, attempted_at)
       VALUES ($1, $2, $3, $4::jsonb, clock_timestamp(), clock_timestamp())
       ON CONFLICT (organization_id, cloud_target_id) DO UPDATE SET costs = EXCLUDED.costs, config_revision = EXCLUDED.config_revision, observed_at = clock_timestamp()`,
      [organizationId, visible.targetId, rev, JSON.stringify(costsPayload)],
    );

    try {
      // Hidden billing project: guidance is answered as for a project Soldeck does not store (no cloudTargetId).
      const hiddenRes = await billingRoute.GET(
        linkedRequest(`${BASE}/api/cloud-targets/${visible.targetId}/billing`),
        { params: Promise.resolve({ id: visible.targetId }) },
      );
      const hiddenBody = await hiddenRes.text();
      expect(hiddenRes.status).toBe(200);
      expect(hiddenBody).not.toContain(hidden.targetId);
      const hiddenJson = JSON.parse(hiddenBody) as {
        costs: { error?: { guidance?: { enableApi?: { projectId: string; serviceName: string; cloudTargetId?: string } } } };
      };
      expect(hiddenJson.costs.error?.guidance?.enableApi).toEqual({
        projectId: HIDDEN_PROJECT,
        serviceName: 'bigquery.googleapis.com',
      });

      // Reachable billing project (no over-hiding): includes cloudTargetId.
      await withProjectState(HIDDEN_PROJECT, 'ACTIVE', async () => {
        const visibleRes = await billingRoute.GET(
          linkedRequest(`${BASE}/api/cloud-targets/${visible.targetId}/billing`),
          { params: Promise.resolve({ id: visible.targetId }) },
        );
        const visibleJson = await visibleRes.json() as {
          costs: { error?: { guidance?: { enableApi?: { projectId: string; serviceName: string; cloudTargetId?: string } } } };
        };
        expect(visibleRes.status).toBe(200);
        expect(visibleJson.costs.error?.guidance?.enableApi?.cloudTargetId).toBe(hidden.targetId);
      });
    } finally {
      await pool.query(`DELETE FROM billing_cost_snapshots WHERE cloud_target_id = $1`, [visible.targetId]);
      await pool.query(`DELETE FROM billing_export_configs WHERE cloud_target_id = $1`, [visible.targetId]);
    }
  });

  test('GAP-12: cross-project requestId returns 409 without earlier request fields; same-project keeps correlationId', async () => {
    const iamBindingsRoute = await import('../apps/web/src/app/api/cloud-targets/[id]/iam/bindings/route');
    const stateMoveRoute = await import('../apps/web/src/app/api/cloud-targets/[id]/state-location/move/route');

    const hiddenIamReqId = randomUUID();
    const hiddenCorrelationId = randomUUID();
    const sameProjectReqId = randomUUID();
    const sameProjectCorrelationId = randomUUID();
    const hiddenStateReqId = randomUUID();

    await pool.query(
      `INSERT INTO iam_mutation_requests
         (id, organization_id, cloud_target_id, request_id, payload_hash, action, status, actor, execution_principal, protected_confirmations, correlation_id, created_at)
       VALUES
         ($1, $2, $3, $4, 'deadbeef', 'iam_binding_grant', 'succeeded', 'other@example.com', 'user:other@example.com', '[]'::jsonb, $5, clock_timestamp()),
         ($6, $2, $7, $8, 'cafebabe', 'iam_binding_grant', 'succeeded', 'you@example.com', 'user:you@example.com', '[]'::jsonb, $9, clock_timestamp())`,
      [randomUUID(), organizationId, hidden.targetId, hiddenIamReqId, hiddenCorrelationId,
        randomUUID(), visible.targetId, sameProjectReqId, sameProjectCorrelationId],
    );
    await pool.query(
      `INSERT INTO operations (organization_id, operation_type, ownership, resource_id, resource_name, cloud_target_id, status, parameters)
       VALUES ($1, 'state_bucket_move', 'managed', $2, $3, $2, 'succeeded', $4::jsonb)`,
      [organizationId, hidden.targetId, HIDDEN_PROJECT, JSON.stringify({ projectId: HIDDEN_PROJECT, requestId: hiddenStateReqId, sourceBucket: SHARED_LEGACY_BUCKET })],
    );

    const bindingPayload = (requestId: string) => ({
      requestId,
      member: 'user:test@example.com',
      role: 'roles/viewer',
      action: 'grant',
      expectedEtag: 'etag-1',
      confirmation: { member: 'user:test@example.com', role: 'roles/viewer' },
      protectedEnvironmentConfirmations: [],
    });

    try {
      // IAM requestId from a hidden project: 409 request_conflict with NO correlationId or other fields.
      const crossHiddenRes = await iamBindingsRoute.POST(
        linkedRequest(`${BASE}/api/cloud-targets/${visible.targetId}/iam/bindings`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(bindingPayload(hiddenIamReqId)),
        }),
        { params: Promise.resolve({ id: visible.targetId }) },
      );
      const crossHiddenBody = await crossHiddenRes.text();
      expect(crossHiddenRes.status).toBe(409);
      expect(crossHiddenBody).not.toContain(hiddenCorrelationId);
      const crossHiddenJson = JSON.parse(crossHiddenBody) as Record<string, unknown>;
      expect(crossHiddenJson).toEqual({
        error: 'Request ID is already in use.',
        code: 'request_conflict',
      });

      // IAM requestId from ANOTHER project that is visible: also omits correlationId.
      await withProjectState(HIDDEN_PROJECT, 'ACTIVE', async () => {
        const crossVisibleRes = await iamBindingsRoute.POST(
          linkedRequest(`${BASE}/api/cloud-targets/${visible.targetId}/iam/bindings`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(bindingPayload(hiddenIamReqId)),
          }),
          { params: Promise.resolve({ id: visible.targetId }) },
        );
        const crossVisibleJson = await crossVisibleRes.json() as Record<string, unknown>;
        expect(crossVisibleRes.status).toBe(409);
        expect(crossVisibleJson).toEqual({
          error: 'Request ID is already in use.',
          code: 'request_conflict',
        });
      });

      // IAM requestId from the SAME project (no over-hiding): keeps correlationId.
      const sameProjRes = await iamBindingsRoute.POST(
        linkedRequest(`${BASE}/api/cloud-targets/${visible.targetId}/iam/bindings`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(bindingPayload(sameProjectReqId)),
        }),
        { params: Promise.resolve({ id: visible.targetId }) },
      );
      const sameProjJson = await sameProjRes.json() as Record<string, unknown>;
      expect(sameProjRes.status).toBe(409);
      expect(sameProjJson).toEqual({
        error: 'Request ID is already in use.',
        code: 'request_conflict',
        correlationId: sameProjectCorrelationId,
      });

      // state-location move requestId from another project: 409 carries only error & code, nothing of the other project.
      const stateMoveRes = await stateMoveRoute.POST(
        linkedRequest(`${BASE}/api/cloud-targets/${visible.targetId}/state-location/move`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ requestId: hiddenStateReqId }),
        }),
        { params: Promise.resolve({ id: visible.targetId }) },
      );
      const stateMoveBody = await stateMoveRes.text();
      expect(stateMoveRes.status).toBe(409);
      expect(stateMoveBody).not.toContain(hidden.targetId);
      expect(stateMoveBody).not.toContain(HIDDEN_PROJECT);
      expect(JSON.parse(stateMoveBody)).toEqual({
        error: 'This request ID was already used for another project.',
        code: 'request_conflict',
      });
    } finally {
      await pool.query(`DELETE FROM iam_mutation_requests WHERE request_id = ANY($1::uuid[])`, [[hiddenIamReqId, sameProjectReqId]]);
      await pool.query(`DELETE FROM operations WHERE parameters->>'requestId' = $1`, [hiddenStateReqId]);
    }
  });

  test('GAP-5: countWaitingBackgroundWork leaves out hidden project jobs and keeps full count when reachable', async () => {
    const { getRuntime } = await import('../apps/web/src/runtime');
    const { countWaitingBackgroundWork } = await import('../packages/db/src/background-work');
    const { boss } = await getRuntime();

    const queue = 'test-visibility-waiting-count';
    await boss.createQueue(queue);
    const hiddenScope = {
      organizationId,
      hiddenCloudTargetIds: [hidden.targetId],
      hiddenProjectIds: [HIDDEN_PROJECT],
    };
    const hiddenScopeWithoutProjectIds = {
      organizationId,
      hiddenCloudTargetIds: [hidden.targetId],
    };

    // Adding a project queues its connection check. No worker runs here, so the checks of the
    // projects this file added would wait forever and count differently per account: take them out.
    await pool.query(`DELETE FROM pgboss.job WHERE name = 'verify-cloud-target' AND state IN ('created', 'retry')`);
    const baselineAll = await countWaitingBackgroundWork(pool);
    const baselineScoped = await countWaitingBackgroundWork(pool, hiddenScope);

    const hiddenByUuidJob = await boss.send(queue, {
      organizationId,
      cloudTargetId: hidden.targetId,
      discoveryId: randomUUID(),
    });
    const hiddenByProjectIdJob = await boss.send(queue, {
      organizationId,
      projectId: HIDDEN_PROJECT,
    });
    const visibleJob = await boss.send(queue, {
      organizationId,
      cloudTargetId: visible.targetId,
      discoveryId: randomUUID(),
    });
    expect(hiddenByUuidJob && hiddenByProjectIdJob && visibleJob).toBeTruthy();

    try {
      // With hidden list: only the visible job is counted; both hidden jobs are left out.
      expect(await countWaitingBackgroundWork(pool, hiddenScope)).toBe(baselineScoped + 1);
      // Also works when hiddenProjectIds is omitted (resolved from cloud_targets).
      expect(await countWaitingBackgroundWork(pool, hiddenScopeWithoutProjectIds)).toBe(baselineScoped + 1);
      // Without hidden list (or when reachable / empty list): full waiting count includes all 3 jobs.
      expect(await countWaitingBackgroundWork(pool)).toBe(baselineAll + 3);
      expect(await countWaitingBackgroundWork(pool, { organizationId, hiddenCloudTargetIds: [] })).toBe(baselineAll + 3);

      // The sign-in state a page reads (GET /api/auth/session), through the count the running app uses:
      // an account that cannot reach the hidden projects is told only about the job it can see.
      const { getGoogleSessionDependencies } = await import('../apps/web/src/runtime');
      const { createMemoryGoogleSessionStore, setGoogleSessionDependencies } = await import('../apps/web/src/google-session');
      const { FakeAccountAccessAdapter } = await import('../packages/core/src/fakes/gcp-permissions');
      const sessionRoute = await import('../apps/web/src/app/api/auth/session/route');
      const accounts = new FakeAccountAccessAdapter();
      const store = createMemoryGoogleSessionStore(accounts.account);
      store.countWaitingWork = getGoogleSessionDependencies().store.countWaitingWork;
      setGoogleSessionDependencies({ accounts, store });
      const waiting = async () => {
        const response = await sessionRoute.GET(linkedRequest(`${BASE}/api/auth/session`), {});
        const body = await response.json() as { signedIn: boolean; backgroundWork: { waiting: number } };
        return { signedIn: body.signedIn, waiting: body.backgroundWork.waiting };
      };
      try {
        await expireReachForSession();
        expect(await waiting()).toEqual({ signedIn: true, waiting: baselineScoped + 1 });
        // The same account once it can reach every project: all three jobs.
        await withProjectState(HIDDEN_PROJECT, 'ACTIVE', () => withProjectState(HIDDEN_ONLY_PROJECT, 'ACTIVE', async () => {
          expect(await waiting()).toEqual({ signedIn: true, waiting: baselineAll + 3 });
        }));
        // Nobody signed in: there is no account to hide anything from, and the number is the total.
        store.session = null;
        setGoogleSessionDependencies({ accounts, store });
        expect(await waiting()).toEqual({ signedIn: false, waiting: baselineAll + 3 });
      } finally {
        setGoogleSessionDependencies(null);
        await expireReachForSession();
      }
    } finally {
      await pool.query(`DELETE FROM pgboss.job WHERE id = ANY($1::uuid[])`, [[hiddenByUuidJob, hiddenByProjectIdJob, visibleJob]]);
    }
  });

  test('GAP-13: in-memory recentlyCreated, hierarchy cache, and finished project-creation runs leave out hidden projects', async () => {
    const {
      accountDiscoveryRoutes, noteCreatedProject, resetAccountDiscovery, setAccountDiscoveryDependencies,
    } = await import('../apps/web/src/account-discovery-api');
    const {
      projectCreationRoutes, resetProjectCreations, waitForProjectCreation,
    } = await import('../apps/web/src/project-creation-api');
    const { readGoogleSessionState } = await import('../apps/web/src/google-session');
    const { cloudTargets } = await import('../packages/db/src/index');
    const { getRuntime } = await import('../apps/web/src/runtime');

    const session = await readGoogleSessionState();
    const account = session.account!;
    const { boss } = await getRuntime();

    // Part 1: account-discovery recentlyCreated + 5-minute hierarchy cache
    resetAccountDiscovery();
    const fakeAccounts = new FakeAccountAccessAdapter();
    fakeAccounts.hierarchy = {
      account,
      organizations: [],
      folders: [],
      notes: [],
      projects: [
        { projectId: VISIBLE_PROJECT, projectNumber: '1001', displayName: 'Visible Project', parent: null },
        { projectId: HIDDEN_PROJECT, projectNumber: '1002', displayName: 'Hidden Project', parent: null },
      ],
    };
    const discoveryRoutes = accountDiscoveryRoutes(async () => ({
      pool,
      accounts: fakeAccounts,
      listTargets: async actor => (await cloudTargets(pool, boss, actor).list())
        .map(t => ({ id: t.id, projectId: t.projectId, displayName: t.displayName, status: t.status })),
    }));

    // Warm the 5-minute hierarchy cache while HIDDEN_PROJECT is reachable.
    await withProjectState(HIDDEN_PROJECT, 'ACTIVE', async () => {
      const warmRes = await discoveryRoutes.GET(linkedRequest(`${BASE}/api/account/discovery`));
      expect(warmRes.status).toBe(200);
      expect(await warmRes.text()).toContain(HIDDEN_PROJECT);
    });

    // Now HIDDEN_PROJECT is hidden again: cached hierarchy MUST NOT leak it.
    const cachedHierarchyRes = await discoveryRoutes.GET(linkedRequest(`${BASE}/api/account/discovery`));
    const cachedHierarchyBody = await cachedHierarchyRes.text();
    expect(cachedHierarchyRes.status).toBe(200);
    expect(cachedHierarchyBody).toContain(VISIBLE_PROJECT);
    expect(cachedHierarchyBody).not.toContain(HIDDEN_PROJECT);

    // Also test recentlyCreated when hierarchy itself does not list HIDDEN_PROJECT.
    fakeAccounts.hierarchy = {
      account,
      organizations: [],
      folders: [],
      notes: [],
      projects: [{ projectId: VISIBLE_PROJECT, projectNumber: '1001', displayName: 'Visible Project', parent: null }],
    };
    noteCreatedProject(account, {
      projectId: HIDDEN_PROJECT,
      projectNumber: null,
      displayName: 'Hidden Project',
      parent: null,
    });
    const recentHiddenRes = await discoveryRoutes.GET(linkedRequest(`${BASE}/api/account/discovery`));
    const recentHiddenBody = await recentHiddenRes.text();
    expect(recentHiddenRes.status).toBe(200);
    expect(recentHiddenBody).toContain(VISIBLE_PROJECT);
    expect(recentHiddenBody).not.toContain(HIDDEN_PROJECT);

    // When HIDDEN_PROJECT is reachable again (no over-hiding), recentlyCreated includes it.
    await withProjectState(HIDDEN_PROJECT, 'ACTIVE', async () => {
      const recentVisibleRes = await discoveryRoutes.GET(linkedRequest(`${BASE}/api/account/discovery`));
      const recentVisibleBody = await recentVisibleRes.text();
      expect(recentVisibleRes.status).toBe(200);
      expect(recentVisibleBody).toContain(HIDDEN_PROJECT);
    });

    // Part 2: finished project-creation runs kept in memory for 15 minutes
    resetProjectCreations();
    const creator = new FakeProjectCreationAdapter();
    const creationDeps: ProjectCreationDependencies = {
      pool,
      accounts: fakeAccounts,
      creator,
      targets: async actor => {
        const service = cloudTargets(pool, boss, actor);
        return {
          register: input => service.register(input),
          verify: async () => {},
        };
      },
      accessAttempts: 1,
      accessRetryDelayMs: 0,
      sleep: async () => {},
    };
    const creationRoutes = projectCreationRoutes(async () => creationDeps);

    let createdTargetId: string | null;
    try {
      // Create a project while reachable.
      googleStates.set(CREATED_HIDDEN_PROJECT, 'ACTIVE');
      await expireReachForSession();
      const postRes = await creationRoutes.POST(
        linkedRequest(`${BASE}/api/account/project-creation`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            displayName: 'Created Hidden',
            projectId: CREATED_HIDDEN_PROJECT,
            parent: null,
            billingAccount: null,
            defaultRegion: 'europe-west1',
          }),
        }),
      );
      expect(postRes.status).toBe(202);
      const { creation: started } = await postRes.json() as { creation: { id: string } };
      await waitForProjectCreation(account, CREATED_HIDDEN_PROJECT);

      const { rows: [createdTarget] } = await pool.query<{ id: string }>(
        `SELECT id FROM cloud_targets WHERE organization_id = $1 AND project_id = $2`,
        [organizationId, CREATED_HIDDEN_PROJECT],
      );
      createdTargetId = createdTarget?.id ?? null;
      expect(createdTargetId).toBeTruthy();

      // While reachable: GET returns the finished creation (both latest and by ?id=).
      const reachableLatest = await creationRoutes.GET(linkedRequest(`${BASE}/api/account/project-creation`));
      expect(reachableLatest.status).toBe(200);
      expect((await reachableLatest.json() as { creation: { projectId: string } | null }).creation?.projectId)
        .toBe(CREATED_HIDDEN_PROJECT);

      const reachableById = await creationRoutes.GET(linkedRequest(`${BASE}/api/account/project-creation?id=${started.id}`));
      expect(reachableById.status).toBe(200);
      expect((await reachableById.json() as { creation: { id: string } | null }).creation?.id).toBe(started.id);

      // Revoke access: finished creation is no longer returned (latest is null, ?id= is 404).
      googleStates.set(CREATED_HIDDEN_PROJECT, 'NOT_VISIBLE');
      await expireReachForSession();

      const hiddenLatest = await creationRoutes.GET(linkedRequest(`${BASE}/api/account/project-creation`));
      expect(hiddenLatest.status).toBe(200);
      expect(await hiddenLatest.json()).toEqual({ creation: null });

      const hiddenById = await creationRoutes.GET(linkedRequest(`${BASE}/api/account/project-creation?id=${started.id}`));
      expect(hiddenById.status).toBe(404);

      // Also verify a finished run whose cloudTargetId is null (auto-add failed) is still hidden by projectId.
      resetProjectCreations();
      const nullTargetRoutes = projectCreationRoutes(async () => ({
        ...creationDeps,
        targets: async () => ({
          register: async () => { throw new Error('register failed'); },
          verify: async () => {},
        }),
      }));
      await withProjectState(HIDDEN_PROJECT, 'ACTIVE', async () => {
        const res = await nullTargetRoutes.POST(
          linkedRequest(`${BASE}/api/account/project-creation`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              displayName: 'Hidden No Target',
              projectId: HIDDEN_PROJECT,
              parent: null,
              billingAccount: null,
              defaultRegion: 'europe-west1',
            }),
          }),
        );
        expect(res.status).toBe(202);
        await waitForProjectCreation(account, HIDDEN_PROJECT);
      });
      const nullTargetHiddenRes = await nullTargetRoutes.GET(linkedRequest(`${BASE}/api/account/project-creation`));
      expect(nullTargetHiddenRes.status).toBe(200);
      expect(await nullTargetHiddenRes.json()).toEqual({ creation: null });
    } finally {
      setAccountDiscoveryDependencies(null);
      resetAccountDiscovery();
      resetProjectCreations();
      googleStates.delete(CREATED_HIDDEN_PROJECT);
      await expireReachForSession();
    }
  });
});
