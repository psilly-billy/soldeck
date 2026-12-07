import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { cloudTargets, createDatabase, DEFAULT_ORGANIZATION_ID, migrate } from '../packages/db/src/index';
import type { LegacyOperatorDescription, LegacyOperatorRemoval } from '../apps/worker/src/gcp-legacy-operator';
import { GcpApiError } from '../apps/worker/src/gcp-ops-adapter';
import { legacyOperatorRoutes } from '../apps/web/src/legacy-operator-api';
import { GET as describeRoute } from '../apps/web/src/app/api/cloud-targets/[id]/legacy-operator/route';
import { POST as removeRoute } from '../apps/web/src/app/api/cloud-targets/[id]/legacy-operator/remove/route';
import { createTestDatabase, type TestDatabase } from './test-database';

let database: TestDatabase;
let pool: ReturnType<typeof createDatabase>;
const boss = { createQueue: async () => undefined, send: async () => 'job' } as never;
let targetId = '';

beforeAll(async () => {
  database = await createTestDatabase();
  pool = createDatabase(database.url);
  pool.options.max = 2;
  await migrate(pool);
  const target = await cloudTargets(pool, boss, DEFAULT_ORGANIZATION_ID)
    .register({ projectId: 'legacy-proj', displayName: 'Legacy', defaultRegion: 'us-central1' });
  targetId = target.id;
});

afterAll(async () => {
  try {
    await pool?.end();
  } finally {
    await database?.drop();
  }
});

const EMAIL = 'soldeck-operator@legacy-proj.iam.gserviceaccount.com';
const description: LegacyOperatorDescription = {
  projectId: 'legacy-proj', email: EMAIL, member: `serviceAccount:${EMAIL}`, exists: true, disabled: false,
  projectRoles: [{ role: 'roles/run.admin', member: `serviceAccount:${EMAIL}` }], stateBuckets: [], canActAs: [],
  removalCommands: [`gcloud iam service-accounts delete ${EMAIL} --project=legacy-proj`], notes: [],
};
const removal: LegacyOperatorRemoval = {
  projectId: 'legacy-proj', email: EMAIL, projectRolesRemoved: ['roles/run.admin'], bucketRolesRemoved: [], deleted: true,
};

function routes(overrides: { remove?: () => Promise<LegacyOperatorRemoval>; sharedStateBucket?: string | null } = {}) {
  const describeFn = vi.fn(async (_projectId: string, _buckets: readonly string[]) => description);
  const removeFn = vi.fn(async (_projectId: string, _buckets: readonly string[]) => (overrides.remove ? overrides.remove() : removal));
  return {
    describeFn, removeFn,
    ...legacyOperatorRoutes(async () => ({
      pool, describe: describeFn, remove: removeFn, sharedStateBucket: () => overrides.sharedStateBucket ?? null,
    })),
  };
}

const context = (id: string) => ({ params: Promise.resolve({ id }) });
const removeRequest = (body: unknown, contentType = 'application/json') => new Request(
  `http://127.0.0.1/api/cloud-targets/${targetId}/legacy-operator/remove`,
  { method: 'POST', headers: { 'content-type': contentType }, body: typeof body === 'string' ? body : JSON.stringify(body) },
);

async function auditRows() {
  const { rows } = await pool.query<{ action: string; outcome: string; actor: string; details: Record<string, unknown> }>(
    `SELECT action, outcome, actor, details FROM audit_log WHERE cloud_target_id = $1 AND action = 'legacy_operator_removed' ORDER BY id`,
    [targetId],
  );
  return rows;
}

describe('legacy soldeck-operator routes', () => {
  test('the route files use the real handlers', () => {
    expect(typeof describeRoute).toBe('function');
    expect(typeof removeRoute).toBe('function');
  });

  test('GET describes what the old account still holds, and only reads', async () => {
    const { GET, describeFn, removeFn } = routes();
    const response = await GET(new Request(`http://127.0.0.1/api/cloud-targets/${targetId}/legacy-operator`), context(targetId));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      project: { cloudTargetId: targetId, projectId: 'legacy-proj' },
      legacyOperator: { exists: true, projectRoles: [{ role: 'roles/run.admin' }] },
    });
    expect(describeFn).toHaveBeenCalledWith('legacy-proj', []);
    expect(removeFn).not.toHaveBeenCalled();
  });

  test('GET answers 404 for a project the Organization does not manage', async () => {
    const { GET, describeFn } = routes();
    expect((await GET(new Request('http://127.0.0.1/x'), context('33333333-3333-4333-8333-333333333333'))).status).toBe(404);
    expect((await GET(new Request('http://127.0.0.1/x'), context('not-a-uuid'))).status).toBe(404);
    expect(describeFn).not.toHaveBeenCalled();
  });

  test('remove needs exactly {"confirm": true} as JSON', async () => {
    const { REMOVE, removeFn } = routes();
    expect((await REMOVE(removeRequest({}), context(targetId))).status).toBe(400);
    expect((await REMOVE(removeRequest({ confirm: 'true' }), context(targetId))).status).toBe(400);
    expect((await REMOVE(removeRequest({ confirm: true, project: 'other' }), context(targetId))).status).toBe(400);
    expect((await REMOVE(removeRequest('confirm=true', 'application/x-www-form-urlencoded'), context(targetId))).status).toBe(415);
    expect((await REMOVE(removeRequest('{bad'), context(targetId))).status).toBe(400);
    expect(removeFn).not.toHaveBeenCalled();
    expect(await auditRows()).toEqual([]);
  });

  test('remove runs for the connected project only and is recorded in the audit log', async () => {
    const { REMOVE, removeFn } = routes();
    const response = await REMOVE(removeRequest({ confirm: true }), context(targetId));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ removal: { deleted: true, projectRolesRemoved: ['roles/run.admin'] } });
    expect(removeFn).toHaveBeenCalledWith('legacy-proj', []);
    const rows = await auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: 'legacy_operator_removed', outcome: 'succeeded', actor: 'you@example.com' });
    expect(rows[0]!.details).toMatchObject({ projectRolesRemoved: ['roles/run.admin'], deleted: true });
  });

  test('describe and remove are given every state bucket recorded for the project, and the configured shared one', async () => {
    await pool.query(`UPDATE cloud_targets SET state_bucket = 'legacy-proj-soldeck-state', state_bucket_source = 'project',
      state_bucket_previous = 'old-shared-tfstate' WHERE id = $1`, [targetId]);
    try {
      const moved = routes();
      await moved.GET(new Request(`http://127.0.0.1/api/cloud-targets/${targetId}/legacy-operator`), context(targetId));
      expect(moved.describeFn).toHaveBeenCalledWith('legacy-proj', ['legacy-proj-soldeck-state', 'old-shared-tfstate']);

      // Still on the shared bucket (recorded as legacy), and the install is configured with one too.
      await pool.query(`UPDATE cloud_targets SET state_bucket = 'old-shared-tfstate', state_bucket_source = 'legacy',
        state_bucket_previous = NULL WHERE id = $1`, [targetId]);
      const legacy = routes({ sharedStateBucket: 'configured-shared-tfstate' });
      const response = await legacy.REMOVE(removeRequest({ confirm: true }), context(targetId));
      expect(response.status).toBe(200);
      expect(legacy.removeFn).toHaveBeenCalledWith('legacy-proj', ['old-shared-tfstate', 'configured-shared-tfstate']);

      // Another project's buckets are never passed.
      const other = await cloudTargets(pool, boss, DEFAULT_ORGANIZATION_ID)
        .register({ projectId: 'other-proj', displayName: 'Other', defaultRegion: 'us-central1' });
      await pool.query(`UPDATE cloud_targets SET state_bucket = 'other-proj-soldeck-state', state_bucket_source = 'project' WHERE id = $1`, [other.id]);
      const again = routes();
      await again.GET(new Request(`http://127.0.0.1/api/cloud-targets/${targetId}/legacy-operator`), context(targetId));
      expect(again.describeFn).toHaveBeenCalledWith('legacy-proj', ['old-shared-tfstate']);
    } finally {
      await pool.query(`UPDATE cloud_targets SET state_bucket = NULL, state_bucket_source = NULL, state_bucket_previous = NULL`);
    }
  });

  test('when Google refuses, the reason is passed on and the failure is recorded', async () => {
    const { REMOVE } = routes({
      remove: async () => { throw new GcpApiError('Permission iam.serviceAccounts.delete denied.', 403, 'iam.googleapis.com'); },
    });
    const response = await REMOVE(removeRequest({ confirm: true }), context(targetId));
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'gcp_permission_denied' });
    const rows = await auditRows();
    expect(rows.at(-1)).toMatchObject({ outcome: 'failed' });
  });
});
