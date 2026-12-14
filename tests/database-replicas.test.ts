import { expect, test, vi } from 'vitest';
import { GcpDatabaseAdminAdapter } from '../packages/gcp/src/gcp-database-admin';
import { GcpApiError } from '../packages/gcp/src/gcp-api-error';
import { GcpUserTokenProvider } from '../packages/gcp/src/gcp-token-provider';
import { buildOpenTofuVariables } from '../apps/worker/src/opentofu-variables';
import type { DatabaseTarget } from '../packages/core/src/database-admin';
import { parseDatabaseSpec } from '../packages/core/src/managed-extras';

const primary = { name: 'main', postgresVersion: 'POSTGRES_16', tierPreset: 'small', storageGb: 20, pointInTimeRecovery: true };
const replica = { name: 'reader', tierPreset: 'medium', storageGb: 24 };
const target: DatabaseTarget = {
  organizationId: 'org', id: 'db', name: 'main', projectId: 'project', region: 'us-central1', cloudTargetId: 'cloud',
  applicationId: null, environmentId: null, environmentName: null, protectionTier: null,
};

test.each([
  { name: 'main' }, { name: 'Bad' }, { region: 'us-central1-a' }, { region: 'us-central10' },
  { tierPreset: 'micro' }, { storageGb: 19 }, { storageGb: 24.5 }, { storageGb: 65537 }, { extra: true },
])('rejects invalid replica settings %j', overrides => {
  expect(() => parseDatabaseSpec({ ...primary, readReplicas: [{ ...replica, ...overrides }] })).toThrow();
});

test('validates replica prerequisites and emits the Terraform variable contract', () => {
  expect(parseDatabaseSpec(primary).readReplicas).toEqual([]);
  expect(() => parseDatabaseSpec({ ...primary, pointInTimeRecovery: false, readReplicas: [replica] })).toThrow(/requires?|require/);
  expect(() => parseDatabaseSpec({ ...primary, backupEnabled: false, readReplicas: [replica] })).toThrow(/requires?/);
  expect(() => parseDatabaseSpec({ ...primary, readReplicas: [replica, replica] })).toThrow('unique');
  const spec = parseDatabaseSpec({ ...primary, deletionProtection: true, databaseFlags: { work_mem: '64' }, readReplicas: [replica, {
    ...replica, name: 'regional-reader', region: 'us-east1', availabilityType: 'REGIONAL',
  }] });
  const variables = buildOpenTofuVariables({ organizationId: 'org', environmentId: 'env', projectId: 'project', region: 'us-central1' }, [
    { id: 'db', resourceType: 'database', spec },
  ]);
  expect(variables.databases).toMatchObject({ db: { deletion_protection: true, database_flags: { work_mem: '64' }, read_replicas: [
    { name: 'reader', region: null, tier: 'medium', storage_gb: 24, availability_type: 'ZONAL' },
    { name: 'regional-reader', region: 'us-east1', tier: 'medium', storage_gb: 24, availability_type: 'REGIONAL' },
  ] } });
});

test('lists only verified children and builds connection templates from the child', async () => {
  const tokens = new GcpUserTokenProvider();
  const read = vi.spyOn(tokens, 'requestJson').mockResolvedValueOnce({ replicaNames: ['reader', 'unrelated', 'reader'] })
    .mockResolvedValueOnce({
      instanceType: 'READ_REPLICA_INSTANCE', masterInstanceName: 'project:main', region: 'us-east1',
      connectionName: 'project:us-east1:reader', ipAddresses: [{ type: 'PRIVATE', ipAddress: '10.0.0.5' }],
      settings: { userLabels: { 'managed-by': 'soldeck' } },
    }).mockResolvedValueOnce({ instanceType: 'READ_REPLICA_INSTANCE', masterInstanceName: 'different' });
  const adapter = new GcpDatabaseAdminAdapter({}, tokens);
  await expect(adapter.listReplicas(target)).resolves.toMatchObject([{
    name: 'reader', region: 'us-east1', masterInstanceName: 'main', management: 'managed', readOnly: true, privateIp: '10.0.0.5',
    directPrivateConnectionUrlTemplate: 'postgresql://<USER>:<PASSWORD>@10.0.0.5:5432/<DATABASE>?sslmode=require',
    cloudSqlProxyCommand: 'cloud-sql-proxy project:us-east1:reader --private-ip',
  }]);
  expect(read.mock.calls.map(([, url]) => url.split('/').at(-1))).toEqual(['main', 'reader', 'unrelated']);
});

test('reports unknown bounds on optional provider failure and propagates authorization errors', async () => {
  const tokens = new GcpUserTokenProvider();
  const settings = { backupConfiguration: { enabled: true, pointInTimeRecoveryEnabled: true, transactionLogRetentionDays: 7 } };
  const read = vi.spyOn(tokens, 'requestJson').mockResolvedValueOnce({ settings })
    .mockRejectedValueOnce(new GcpApiError('unsupported', 404, 'recovery'))
    .mockResolvedValueOnce({ settings }).mockRejectedValueOnce(new GcpApiError('forbidden', 403, 'recovery'))
    .mockResolvedValueOnce({ settings: { backupConfiguration: { enabled: true, pointInTimeRecoveryEnabled: false } } });
  const adapter = new GcpDatabaseAdminAdapter({}, tokens);
  await expect(adapter.details(target)).resolves.toMatchObject({ recoveryWindow: {
    enabled: true, transactionLogRetentionDays: 7, earliestRecoveryTime: null, latestRecoveryTime: null, boundsSource: 'unknown',
  } });
  await expect(adapter.details(target)).rejects.toMatchObject({ status: 403 });
  await expect(adapter.details(target)).resolves.toMatchObject({ recoveryWindow: { enabled: false, boundsSource: 'unknown' } });
  expect(read).toHaveBeenCalledTimes(5);
});
