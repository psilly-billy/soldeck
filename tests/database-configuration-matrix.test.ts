import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { GcpDatabaseAdminAdapter } from '../packages/gcp/src/gcp-database-admin';
import { GcpUserTokenProvider } from '../packages/gcp/src/gcp-token-provider';
import { databaseUserName, iamUserGrantSql } from '../packages/core/src/database-admin';
import { databaseAvailabilityTypes, databaseDefaults, databaseTiers, parseDatabaseSpec } from '../packages/core/src/managed-extras';
import { applications, DEFAULT_ORGANIZATION_ID as org } from '../packages/db/src/index';
import { managedExtras } from '../packages/db/src/managed-extras';
import { createHarness } from './harness';

const primary = { name: 'main-pg', postgresVersion: 'POSTGRES_16', tierPreset: 'small', storageGb: 20 };
const replica = { name: 'reader', tierPreset: 'medium', storageGb: 20 };

const configurations = [13, 14, 15, 16, 17, 18].flatMap(version =>
  databaseTiers.flatMap(tierPreset => databaseAvailabilityTypes.flatMap(availabilityType =>
    [false, true].flatMap(backupEnabled => [false, true].map(pointInTimeRecovery => ({
      postgresVersion: 'POSTGRES_' + version, tierPreset, availabilityType, backupEnabled, pointInTimeRecovery,
    }))),
  )));
test.each(configurations)('validates $postgresVersion $tierPreset $availabilityType backups=$backupEnabled PITR=$pointInTimeRecovery', config => {
  const validate = () => parseDatabaseSpec({ ...primary, ...config });
  if (config.availabilityType === 'REGIONAL' && (config.tierPreset === 'micro' || !config.pointInTimeRecovery)) {
    expect(validate).toThrow('Regional availability requires a dedicated tier and point-in-time recovery.');
  } else if (config.pointInTimeRecovery && !config.backupEnabled) {
    expect(validate).toThrow('Point-in-time recovery requires automated backups.');
  } else {
    expect(validate()).toMatchObject(config);
  }
});

test('supplies database defaults and normalizes the backup retention alias', () => {
  expect(parseDatabaseSpec(primary)).toEqual({
    ...primary, ...databaseDefaults, privateNetworking: true, boundWorkloads: [], readReplicas: [],
    // A new database grows on its own up to twice its size, at least 100 GB.
    diskAutoresizeLimitGb: 100,
  });
  expect(parseDatabaseSpec({ ...primary, backupRetention: 1 })).toMatchObject({ backupRetentionCount: 1 });
  expect(parseDatabaseSpec({ ...primary, backupRetention: 365, backupRetentionCount: 365 }))
    .toMatchObject({ backupRetentionCount: 365 });
});

test.each([
  { databaseFlags: { work_mem: '64', maintenance_work_mem: '2147483647' } },
  { deletionProtection: false }, { deletionProtection: true },
  { storageGb: 10 }, { storageGb: 65536 }, { storageGb: 20, diskAutoresizeLimitGb: 20 },
  { diskAutoresizeLimitGb: 21 }, { diskAutoresize: false, diskAutoresizeLimitGb: 0 },
  { backupStartTime: '00:00' }, { backupStartTime: '23:59' },
  { maxConnections: 14, logMinDurationMs: -1, pgStatStatements: true, iamAuthEnabled: true },
  { maxConnections: 262140, logMinDurationMs: 2147483647, pgStatStatements: false, iamAuthEnabled: false },
])('accepts database settings at their supported boundaries %j', fields => {
  expect(parseDatabaseSpec({ ...primary, ...fields })).toMatchObject(fields);
});

test.each([
  { postgresVersion: 'POSTGRES_12' }, { postgresVersion: 'POSTGRES_19' }, { postgresVersion: null },
  { storageGb: 9 }, { storageGb: 65537 }, { storageGb: 20.5 }, { storageGb: '20' }, { storageGb: NaN },
  { storageGb: Infinity }, { storageGb: null }, { tierPreset: null }, { backupEnabled: 1 }, { pointInTimeRecovery: null },
  { diskAutoresizeLimitGb: 19 }, { diskAutoresizeLimitGb: 65537 }, { diskAutoresize: false, diskAutoresizeLimitGb: 20 },
  { diskAutoresize: 'false' }, { backupRetentionCount: 0 }, { backupRetentionCount: 366 }, { backupRetentionCount: 2.5 },
  { backupRetention: 1, backupRetentionCount: 2 }, { backupStartTime: '24:00' }, { backupStartTime: '03:60' },
  { backupStartTime: '03:00Z' }, { backupStartTime: '3:00' }, { backupStartTime: '03:00+02:00' },
  { maxConnections: 13 }, { maxConnections: 262141 }, { maxConnections: '14; SELECT 1' },
  { logMinDurationMs: -2 }, { logMinDurationMs: 2147483648 }, { logMinDurationMs: Infinity },
  { pgStatStatements: 'on' }, { iamAuthEnabled: null }, { databaseFlags: { max_connections: '20' } },
  { deletionProtection: 'false' }, { deletionProtection: null },
  { databaseFlags: null }, { databaseFlags: [] }, { databaseFlags: { work_mem: 64 } },
  ...['064', '64 ', '+64', '63', '2147483648'].map(work_mem => ({ databaseFlags: { work_mem } })),
  ...['__proto__', 'constructor', 'prototype', 'cloudsql.iam_authentication',
    'log_min_duration_statement', 'pg_stat_statements.track', 'cloudsql.enable_pg_stat_statements']
    .map(key => ({ databaseFlags: { [key]: '1024' } })),
   { charset: 'UTF8' }, { collation: 'en_US' }, { extra: true },
  ...['__proto__', 'constructor', 'prototype'].map(key => JSON.parse('{"' + key + '":{}}') as object),
])('rejects invalid database settings %j', fields => {
  expect(() => parseDatabaseSpec({ ...primary, ...fields })).toThrow();
});

test('normalizes replicas across default, same and cross-region placements', () => {
  const reader = { ...replica, availabilityType: 'ZONAL' };
  expect(parseDatabaseSpec({ ...primary, pointInTimeRecovery: true, readReplicas: [replica] }).readReplicas)
    .toEqual([reader]);
  const readReplicas = [reader, { ...reader, name: 'same', region: 'us-central1' },
    { ...reader, name: 'distant', region: 'us-east1', availabilityType: 'REGIONAL' }];
  expect(parseDatabaseSpec({ ...primary, pointInTimeRecovery: true, readReplicas }).readReplicas).toEqual(readReplicas);
});

let harness: Awaited<ReturnType<typeof createHarness>>;
beforeAll(async () => { harness = await createHarness(); }, 30_000);
afterAll(async () => { await harness?.close(); }, 20_000);

test('checks primary and replica names against active discovery records for the same project', async () => {
  const projectId = 'database-config-matrix';
  const target = await harness.targets.register({ projectId, displayName: 'Matrix project', defaultRegion: 'us-central1' });
  const otherOrg = randomUUID();
  await harness.pool.query('INSERT INTO organizations (id, name) VALUES ($1, $2)', [otherOrg, 'Other matrix tenant']);
  const alias = await harness.forOrganization(otherOrg).register({
    projectId, displayName: 'Private alias', defaultRegion: 'us-east1',
  });
  const apps = applications(harness.pool, org);
  const app = await apps.createApplication({ name: 'config-matrix' });
  const env = await apps.createEnvironment(app.id, { name: 'staging', cloudTargetId: target.id, protectionTier: 'standard' });
  await harness.pool.query(`INSERT INTO external_resources (organization_id, cloud_target_id, resource_type, native_name, region)
    VALUES ($1,$2,'database','local-external','us-central1'), ($3,$4,'database','remote-external','us-east1')`,
  [org, target.id, otherOrg, alias.id]);
  const service = managedExtras(harness.pool, harness.boss, org);
  for (const name of ['local-external', 'remote-external']) {
    for (const config of [{ ...primary, name }, { ...primary, pointInTimeRecovery: true, readReplicas: [{ ...replica, name }] }]) {
      await expect(service.upsertDatabase(env.id, config)).rejects.toMatchObject({
        message: 'Cloud SQL instance names must be unique within the project.',
      });
    }
  }
  await harness.pool.query('UPDATE cloud_targets SET disconnected_at=clock_timestamp() WHERE id=$1', [alias.id]);
  await expect(service.upsertDatabase(env.id, { ...primary, name: 'remote-external' }))
    .resolves.toMatchObject({ change: { status: 'planning' } });
});

test.each([
  ['10.0.0.5', '10.0.0.5'],
  ['fd00::9', '[fd00::9]'],
  [null, null],
])('builds credential-free connection templates for private address %s', async (privateIp, host) => {
  const tokens = new GcpUserTokenProvider();
  vi.spyOn(tokens, 'requestJson').mockResolvedValue({
    ipAddresses: privateIp ? [{ type: 'PRIVATE', ipAddress: privateIp }] : [],
  });
  const details = await new GcpDatabaseAdminAdapter({}, tokens).details({
    organizationId: org, id: 'db', name: 'main-pg', projectId: 'test-project', region: 'us-central1',
    cloudTargetId: 'target', applicationId: null, environmentId: null, environmentName: null, protectionTier: null,
  });
  expect(details).toMatchObject({
    privateIp,
    cloudSqlProxyCommand: 'cloud-sql-proxy test-project:us-central1:main-pg --private-ip',
    connectionUrlTemplate: 'postgresql://<USER>:<PASSWORD>@127.0.0.1:5432/<DATABASE>',
    directPrivateConnectionUrlTemplate: host ? 'postgresql://<USER>:<PASSWORD>@' + host + ':5432/<DATABASE>?sslmode=require' : null,
  });
});

test('normalizes IAM service account names and quotes SQL roles and owners', () => {
  expect(databaseUserName('worker@example-project.iam.gserviceaccount.com', 'CLOUD_IAM_SERVICE_ACCOUNT'))
    .toBe('worker@example-project.iam');
  expect(iamUserGrantSql('role"with"quotes', 'migrations', 'owner"role').split('\n'))
    .toEqual(expect.arrayContaining([
      'GRANT USAGE, CREATE ON SCHEMA public TO "role""with""quotes";',
      'ALTER DEFAULT PRIVILEGES FOR ROLE "owner""role" IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO "role""with""quotes";',
    ]));
});

test('validates version, storage and replica changes against the applied configuration', async () => {
  const target = await harness.targets.register({
    projectId: 'matrix-applied-config', displayName: 'Applied configuration', defaultRegion: 'us-central1',
  });
  const apps = applications(harness.pool, org);
  const app = await apps.createApplication({ name: 'applied-config' });
  const env = await apps.createEnvironment(app.id, { name: 'staging', cloudTargetId: target.id, protectionTier: 'standard' });
  const service = managedExtras(harness.pool, harness.boss, org);
  const applied = { ...primary, pointInTimeRecovery: true, readReplicas: [{ ...replica, storageGb: 25 }] };
  await harness.pool.query(`INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, spec, applied_spec, status)
    VALUES ($1,$2,'database',$3,$4,$4,'healthy')`, [org, env.id, primary.name, parseDatabaseSpec(applied)]);
  await expect(service.upsertDatabase(env.id, { ...applied, postgresVersion: 'POSTGRES_15' })).rejects.toThrow('cannot be downgraded');
  await expect(service.upsertDatabase(env.id, { ...applied, storageGb: 19 })).rejects.toThrow('storage cannot be reduced');
  await expect(service.upsertDatabase(env.id, {
    ...applied, readReplicas: [{ ...replica, storageGb: 24 }],
  })).rejects.toThrow('read replica storage cannot be reduced');
  await expect(service.upsertDatabase(env.id, {
    ...applied, readReplicas: [{ ...replica, storageGb: 25, region: 'us-east1' }],
  })).rejects.toThrow('cannot change region');
  await expect(service.upsertDatabase(env.id, {
    ...applied, storageGb: 25, postgresVersion: 'POSTGRES_18',
    readReplicas: [{ ...replica, storageGb: 25, region: 'us-central1' }],
  })).resolves.toMatchObject({ resource: { spec: { postgresVersion: 'POSTGRES_18', storageGb: 25 } } });
});
