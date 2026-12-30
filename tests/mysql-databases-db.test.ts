import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { DATABASE_ENGINE_CHANGE_MESSAGE } from '../packages/core/src/database-engines';
import { parseDatabaseSpec } from '../packages/core/src/managed-extras';
import { applications, DEFAULT_ORGANIZATION_ID as org } from '../packages/db/src/index';
import { managedExtras } from '../packages/db/src/managed-extras';
import { databaseAdministration } from '../packages/db/src/database-admin';
import { resolveDatabaseTarget } from '../packages/db/src/database-targets';
import { FakeDatabaseAdminAdapter } from '../packages/gcp/src/fakes/gcp-database-admin';
import { createHarness } from './harness';

let harness: Awaited<ReturnType<typeof createHarness>>;
beforeAll(async () => { harness = await createHarness(); });
afterAll(async () => { await harness?.close(); });

const mysql = { name: 'shop', mysqlVersion: 'MYSQL_8_0', tierPreset: 'small', storageGb: 20 };
const postgres = { name: 'orders', postgresVersion: 'POSTGRES_16', tierPreset: 'small', storageGb: 20 };

async function environment(projectId: string) {
  const target = await harness.targets.register({ projectId, displayName: projectId, defaultRegion: 'us-central1' });
  const apps = applications(harness.pool, org);
  const app = await apps.createApplication({ name: `${projectId}-app` });
  const env = await apps.createEnvironment(app.id, { name: 'staging', cloudTargetId: target.id, protectionTier: 'standard' });
  return { target, env };
}

/** A database as Soldeck stores one it created and applied. */
async function applied(environmentId: string, input: Record<string, unknown>) {
  const id = randomUUID();
  await harness.pool.query(`INSERT INTO managed_resources (organization_id, environment_id, id, resource_type, name, spec, applied_spec, status)
    VALUES ($1,$2,$3,'database',$4,$5,$5,'healthy')`, [org, environmentId, id, input.name, parseDatabaseSpec(input)]);
  return id;
}

test('a MySQL database keeps its engine and is never downgraded', async () => {
  const { env } = await environment('mysql-engine-fixed');
  const service = managedExtras(harness.pool, harness.boss, org);
  await applied(env.id, mysql);
  await applied(env.id, postgres);
  await expect(service.upsertDatabase(env.id, { ...mysql, mysqlVersion: undefined, postgresVersion: 'POSTGRES_16' }))
    .rejects.toThrow(DATABASE_ENGINE_CHANGE_MESSAGE);
  await expect(service.upsertDatabase(env.id, { name: 'shop', tierPreset: 'small', storageGb: 20 }))
    .rejects.toThrow('Choose a database version: PostgreSQL 13 through 18, or MySQL 8.0 or 8.4.');
  await expect(service.upsertDatabase(env.id, { ...postgres, postgresVersion: undefined, mysqlVersion: 'MYSQL_8_4' }))
    .rejects.toThrow(DATABASE_ENGINE_CHANGE_MESSAGE);
  await expect(service.upsertDatabase(env.id, { ...mysql, mysqlVersion: 'MYSQL_8_4' }))
    .resolves.toMatchObject({ resource: { spec: { mysqlVersion: 'MYSQL_8_4' } } });
});

test('a MySQL database applied at 8.4 cannot go back to 8.0', async () => {
  const { env } = await environment('mysql-no-downgrade');
  const service = managedExtras(harness.pool, harness.boss, org);
  await applied(env.id, { ...mysql, mysqlVersion: 'MYSQL_8_4' });
  await expect(service.upsertDatabase(env.id, mysql)).rejects.toThrow('MySQL version cannot be downgraded.');
});

test('a new MySQL database is stored with its version and no PostgreSQL field', async () => {
  const { env } = await environment('mysql-create');
  const service = managedExtras(harness.pool, harness.boss, org);
  const { resource } = await service.upsertDatabase(env.id, { ...mysql, mysqlVersion: 'MYSQL_8_4', iamAuthEnabled: true }) as {
    resource: { spec: Record<string, unknown> };
  };
  expect(resource.spec).toMatchObject({ mysqlVersion: 'MYSQL_8_4', iamAuthEnabled: true, pointInTimeRecovery: true });
  expect(resource.spec).not.toHaveProperty('postgresVersion');
  await expect(service.upsertDatabase(env.id, { ...mysql, name: 'logs', pgStatStatements: true }))
    .rejects.toThrow('Statement tracking is a PostgreSQL setting. MySQL databases do not have it.');
});

test('day-2 administration knows a managed or external MySQL instance', async () => {
  const { target, env } = await environment('mysql-admin');
  const id = await applied(env.id, mysql);
  const pgId = await applied(env.id, postgres);
  const externalId = randomUUID();
  await harness.pool.query(`INSERT INTO external_resources (organization_id,id,cloud_target_id,resource_type,native_name,region,metadata)
    VALUES ($1,$2,$3,'database','legacy-mysql','us-central1',$4)`, [org, externalId, target.id, { databaseVersion: 'MYSQL_8_0_31' }]);
  expect((await resolveDatabaseTarget(harness.pool, org, id)).engine).toBe('mysql');
  expect((await resolveDatabaseTarget(harness.pool, org, pgId)).engine).toBe('postgres');
  expect((await resolveDatabaseTarget(harness.pool, org, externalId)).engine).toBe('mysql');

  const port = new FakeDatabaseAdminAdapter();
  const admin = databaseAdministration(harness.pool, { actor: 'test-admin', organizationId: org }, port);
  expect(await admin.details(id)).toMatchObject({ engine: 'mysql', connectionUrlTemplate: 'mysql://<USER>:<PASSWORD>@127.0.0.1:3306/<DATABASE>' });
  expect(await admin.details(externalId)).toMatchObject({ engine: 'mysql' });

  await admin.createUser(id, { name: 'app', password: 'a-long-password' });
  await admin.createUser(id, { name: 'worker@mysql-admin.iam.gserviceaccount.com', type: 'CLOUD_IAM_SERVICE_ACCOUNT' });
  expect(await admin.listUsers(id)).toEqual([
    { name: 'root', type: 'BUILT_IN', host: '%' },
    { name: 'app', type: 'BUILT_IN', host: '%' },
    { name: 'worker', type: 'CLOUD_IAM_SERVICE_ACCOUNT', host: '%' },
  ]);
  await expect(admin.createUser(id, { name: 'a'.repeat(33), password: 'a-long-password' })).rejects.toThrow('up to 32 characters');
  await expect(admin.createUser(id, { name: 'root', password: 'a-long-password' })).rejects.toThrow('built-in');
  await admin.deleteUser(id, { name: 'worker', type: 'CLOUD_IAM_SERVICE_ACCOUNT', host: '%' });
  expect((await admin.listUsers(id)).map(user => user.name)).toEqual(['root', 'app']);

  await expect(admin.createDatabase(id, { name: 'catalog', charset: 'UTF8' })).rejects.toThrow('utf8mb4');
  await expect(admin.createDatabase(id, { name: 'sys' })).rejects.toThrow('built-in');
  await admin.createDatabase(id, { name: 'catalog', charset: 'utf8mb4', collation: 'utf8mb4_0900_ai_ci' });
  expect(await admin.listDatabases(id)).toContainEqual({ name: 'catalog', charset: 'utf8mb4', collation: 'utf8mb4_0900_ai_ci' });

  // PostgreSQL keeps its own rules: `root` and `sys` are ordinary names there, UTF8 its charset.
  await admin.createDatabase(pgId, { name: 'sys', charset: 'UTF8' });
  await admin.createUser(pgId, { name: 'root', password: 'a-long-password' });
  expect(await admin.listUsers(pgId)).toEqual([{ name: 'postgres', type: 'BUILT_IN' }, { name: 'root', type: 'BUILT_IN' }]);
});
