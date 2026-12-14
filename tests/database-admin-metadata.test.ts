import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import {
  databaseCharset,
  databaseCollation,
  LOGICAL_DATABASE_CHARSETS,
  type DatabaseAdminMutationInput,
  type DatabaseTarget,
} from '../packages/core/src/database-admin';
import {
  applications,
  databaseAdministration,
  DEFAULT_ORGANIZATION_ID,
  reconcileDatabaseAdminMutations,
} from '../packages/db/src/index';
import { GcpDatabaseAdminAdapter } from '../packages/gcp/src/gcp-database-admin';
import { FakeDatabaseAdminAdapter } from '../packages/gcp/src/fakes/gcp-database-admin';
import { GcpUserTokenProvider } from '../packages/gcp/src/gcp-token-provider';
import { createHarness } from './harness';

test('staging secret inspection stops on a repeated Secret Manager page token', async () => {
  const mutationId = randomUUID();
  const target: DatabaseTarget = {
    organizationId: DEFAULT_ORGANIZATION_ID, id: randomUUID(), name: 'db',
    projectId: 'staging-pagination', region: 'us-central1', cloudTargetId: randomUUID(),
    applicationId: null, environmentId: null, environmentName: null, protectionTier: null,
  };
  const pageTokens: (string | null)[] = [];
  const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/versions')) {
      pageTokens.push(url.searchParams.get('pageToken'));
      if (pageTokens.length > 2) throw new Error('Unexpected extra page');
      return Response.json({ nextPageToken: 'same-token', versions: [{ name: 'versions/1', state: 'ENABLED' }] });
    }
    return Response.json({ labels: {
      'managed-by': 'soldeck', 'soldeck-org': target.organizationId, 'soldeck-stage': mutationId,
    } });
  });
  const tokens = new GcpUserTokenProvider({ fetchImpl, accessToken: 'runtime-token' });
  const adapter = new GcpDatabaseAdminAdapter({ fetchImpl }, tokens);
  await expect(adapter.inspectStagingSecret(target, mutationId)).rejects.toMatchObject({ definitive: false });
  expect(pageTokens).toEqual([null, 'same-token']);
});

describe('Logical database charset/collation validation, migration 015 metadata durability, and TLS details', () => {
  test('validates allowed charsets and bounded collations while rejecting injection and unsupported values', () => {
    expect(databaseCharset(undefined)).toBeUndefined();
    expect(databaseCharset('')).toBeUndefined();
    for (const charset of LOGICAL_DATABASE_CHARSETS) {
      expect(databaseCharset(charset)).toBe(charset);
    }
    for (const bad of ['utf8', 'UTF8 ', ' WIN1252', 'WIN1252', 'UTF8; DROP TABLE x', 123, null, ['UTF8']]) {
      expect(() => databaseCharset(bad), String(bad)).toThrow();
    }

    expect(databaseCollation(undefined)).toBeUndefined();
    expect(databaseCollation('')).toBeUndefined();
    for (const valid of ['C', 'POSIX', 'C.UTF-8', 'en_US.UTF8', 'en_US.UTF-8', 'fr_FR.UTF8']) {
      expect(databaseCollation(valid)).toBe(valid);
    }
    for (const bad of [
      ' C',
      'C ',
      "en_US.UTF8'; DROP DATABASE x;--",
      'en_US.UTF8\n',
      'a'.repeat(65),
      'en/US.UTF8',
      '123_456',
      42,
      null,
    ]) {
      expect(() => databaseCollation(bad), String(bad)).toThrow();
    }
  });

  test('GcpDatabaseAdminAdapter sends charset/collation to databases.insert and parses explicit sslMode/requireSsl', async () => {
    const requests: Array<{ url: string; method?: string; body?: string }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      requests.push({ url, method: init?.method, body: typeof init?.body === 'string' ? init.body : undefined });
      if (url.endsWith('/instances/orders-db')) {
        return Response.json({
          connectionName: 'proj-1:europe-west1:orders-db',
          state: 'RUNNABLE',
          databaseVersion: 'POSTGRES_16',
          ipAddresses: [{ type: 'PRIVATE', ipAddress: '10.8.0.5' }],
          settings: {
            tier: 'db-custom-1-3840',
            dataDiskSizeGb: '20',
            ipConfiguration: { sslMode: 'ENCRYPTED_ONLY', requireSsl: true },
          },
        });
      }
      if (url.endsWith('/instances/orders-db/databases') && init?.method === 'POST') {
        return Response.json({ name: 'op-db-create-1', status: 'PENDING' });
      }
      return Response.json({});
    });

    const tokens = new GcpUserTokenProvider({
      fetchImpl: fetchMock,
      accessToken: 'rt-tok',
    });
    const adapter = new GcpDatabaseAdminAdapter({ fetchImpl: fetchMock }, tokens);
    const target: DatabaseTarget = {
      organizationId: DEFAULT_ORGANIZATION_ID,
      id: randomUUID(),
      name: 'orders-db',
      projectId: 'proj-1',
      region: 'europe-west1',
      cloudTargetId: randomUUID(),
      applicationId: null,
      environmentId: null,
      environmentName: null,
      protectionTier: 'standard',
    };

    const details = await adapter.details(target);
    expect(details.sslMode).toBe('ENCRYPTED_ONLY');
    expect(details.requireSsl).toBe(true);

    const handle = await adapter.submitMutation(target, {
      kind: 'create_database',
      name: 'analytics',
      charset: 'UTF8',
      collation: 'en_US.UTF8',
    });
    expect(handle.operationName).toBe('op-db-create-1');

    const insertReq = requests.find(r => r.url.endsWith('/databases') && r.method === 'POST');
    expect(insertReq).toBeDefined();
    expect(JSON.parse(insertReq!.body!)).toEqual({
      name: 'analytics',
      charset: 'UTF8',
      collation: 'en_US.UTF8',
    });
  });

  describe('PostgreSQL migration 015 metadata persistence and worker reconstruction', () => {
    let harness: Awaited<ReturnType<typeof createHarness>>;
    let dbId = '';

    beforeAll(async () => {
      harness = await createHarness();
      const target = await harness.targets.register({
        projectId: 'db-meta-015-test',
        displayName: 'Metadata 015 Test',
        defaultRegion: 'europe-west1',
      });
      const apps = applications(harness.pool, DEFAULT_ORGANIZATION_ID);
      const app = await apps.createApplication({ name: 'meta-app' });
      const env = await apps.createEnvironment(app.id, {
        name: 'dev',
        cloudTargetId: target.id,
        protectionTier: 'standard',
      });
      dbId = randomUUID();
      await harness.pool.query(
        `INSERT INTO managed_resources (organization_id, environment_id, id, resource_type, name, spec, applied_spec, status)
         VALUES ($1, $2, $3, 'database', 'meta-db', '{}'::jsonb, '{}'::jsonb, 'healthy')`,
        [DEFAULT_ORGANIZATION_ID, env.id, dbId],
      );
    }, 30_000);

    afterAll(async () => {
      await harness?.close();
    }, 20_000);

    test('persists validated charset/collation in database_admin_mutations.metadata and reconstructs them during worker reconciliation', async () => {
      const submitted: DatabaseAdminMutationInput[] = [];
      const fake = new FakeDatabaseAdminAdapter();
      const origSubmit = fake.submitMutation.bind(fake);
      vi.spyOn(fake, 'submitMutation').mockImplementation(async (t, input) => {
        submitted.push(input);
        return origSubmit(t, input);
      });

      const actor = { actor: 'op@soldeck.test', organizationId: DEFAULT_ORGANIZATION_ID };
      const svc = databaseAdministration(harness.pool, actor, fake);
      const created = await svc.createDatabase(dbId, {
        name: 'billing_eu',
        charset: 'UTF8',
        collation: 'C',
      });

      expect(created.mutation.status).toBe('succeeded');
      expect(submitted[0]).toEqual({
        kind: 'create_database',
        name: 'billing_eu',
        charset: 'UTF8',
        collation: 'C',
      });

      const { rows } = await harness.pool.query<{ metadata: Record<string, unknown> }>(
        'SELECT metadata FROM database_admin_mutations WHERE id = $1',
        [created.mutation.id],
      );
      expect(rows[0]?.metadata).toEqual({ charset: 'UTF8', collation: 'C' });

      const listed = await svc.listDatabases(dbId);
      expect(listed).toContainEqual({ name: 'billing_eu', charset: 'UTF8', collation: 'C' });

      // Simulate a reserved mutation persisted before crash and resumed purely by worker reconciliation
      const crashId = randomUUID();
      const { rows: [templateRow] } = await harness.pool.query(
        'SELECT cloud_target_id, application_id, environment_id, project_id, instance_name, region FROM database_admin_mutations WHERE id = $1',
        [created.mutation.id],
      );
      await harness.pool.query(
        `INSERT INTO database_admin_mutations
          (organization_id, id, database_id, cloud_target_id, application_id, environment_id,
           project_id, instance_name, region, kind, object_name, requested_by, requested_role,
           metadata, status, stage, worker_lease_expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'create_database','resumed_db','op@soldeck.test','operator',
           '{"charset":"LATIN1","collation":"POSIX"}'::jsonb,'running','reserved',clock_timestamp() - interval '1 minute')`,
        [
          DEFAULT_ORGANIZATION_ID,
          crashId,
          dbId,
          templateRow.cloud_target_id,
          templateRow.application_id,
          templateRow.environment_id,
          templateRow.project_id,
          templateRow.instance_name,
          templateRow.region,
        ],
      );

      await reconcileDatabaseAdminMutations(harness.pool, fake, harness.boss);
      expect(submitted).toContainEqual({
        kind: 'create_database',
        name: 'resumed_db',
        charset: 'LATIN1',
        collation: 'POSIX',
      });
    });
  });
});
