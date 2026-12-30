import { describe, expect, it, vi } from 'vitest';
import {
  databaseEngine, databaseEngineLabel, databasePort, databaseVersion, databaseVersionLabel, DATABASE_ENGINE_CHANGE_MESSAGE,
  DEFAULT_DATABASE_VERSIONS, engineOfDatabaseVersion, iamServiceAccountUserName, MYSQL_VERSION_OPTIONS, mysqlMajorVersion,
  bindableExternalDatabaseVersion,
} from '../packages/core/src/database-engines';
import { parseDatabaseSpec, type DatabaseSpec } from '../packages/core/src/managed-extras';
import { parseJobSpec } from '../packages/core/src/managed-extras';
import type { OpenTofuEnvironment, PlannedResource } from '../packages/core/src/managed-resources';
import {
  connectionUrlTemplate, databaseCharset, databaseCollation, databaseUserToCreate, defaultAdminUser, iamUserGrantSql,
  isSystemDatabaseObjectName, builtInUserHost, type DatabaseTarget,
} from '../packages/core/src/database-admin';
import { buildOpenTofuVariables } from '../apps/worker/src/opentofu-variables';
import { soldeckFlagNames } from '../apps/worker/src/outside-settings';
import { describePlannedSettings } from '../apps/worker/src/plan-setting-changes';
import { computeDesiredRuntimeSqlUsers } from '../packages/gcp/src/runtime-sql-user-reconciler';
import { fakeCreateLines, fakeSettingLines } from '../packages/core/src/fakes/plan-setting-lines';
import { GcpDatabaseAdminAdapter } from '../packages/gcp/src/gcp-database-admin';
import { GcpUserTokenProvider } from '../packages/gcp/src/gcp-token-provider';
import { GcpDatabaseMetricsAdapter, metricDefinitionsFor } from '../packages/gcp/src/gcp-database-metrics';
import { FakeDatabaseAdminAdapter } from '../packages/gcp/src/fakes/gcp-database-admin';
import { estimateResourceCost } from '../packages/core/src/cost-estimate';
import { costConfirmationWarning } from '../packages/core/src/cost-confirmation';
import { sanitizeAuditDetails } from '../packages/core/src/audit-log';
import { database, change } from './plan-json-fixtures';

const mysql = { name: 'shop', mysqlVersion: 'MYSQL_8_4', tierPreset: 'small', storageGb: 20 };
const postgres = { name: 'orders', postgresVersion: 'POSTGRES_16', tierPreset: 'small', storageGb: 20 };

describe('a MySQL database spec', () => {
  it('is accepted with the same defaults as PostgreSQL, the version right after the name', () => {
    const spec = parseDatabaseSpec(mysql);
    const pg = parseDatabaseSpec({ ...postgres, name: 'shop' });
    const { postgresVersion: _pg, ...pgRest } = pg;
    const { mysqlVersion, ...myRest } = spec;
    expect(mysqlVersion).toBe('MYSQL_8_4');
    expect(myRest).toEqual(pgRest);
    expect(spec).not.toHaveProperty('postgresVersion');
    expect(Object.keys(spec).indexOf('mysqlVersion')).toBe(Object.keys(pg).indexOf('postgresVersion'));
    expect(databaseEngine(spec)).toBe('mysql');
    expect(databaseVersion(spec)).toBe('MYSQL_8_4');
  });

  it('offers MySQL 8.0 and 8.4 only, 8.4 for a new database', () => {
    expect(MYSQL_VERSION_OPTIONS.map(option => option.value)).toEqual(['MYSQL_8_4', 'MYSQL_8_0']);
    expect(DEFAULT_DATABASE_VERSIONS.mysql).toBe('MYSQL_8_4');
    expect(parseDatabaseSpec({ ...mysql, mysqlVersion: 'MYSQL_8_0' })).toMatchObject({ mysqlVersion: 'MYSQL_8_0' });
    for (const version of ['MYSQL_5_7', 'MYSQL_8_0_31', 'MYSQL_9_0', 'POSTGRES_16', '', null, 8]) {
      expect(() => parseDatabaseSpec({ ...mysql, mysqlVersion: version })).toThrow('Choose MySQL version 8.0 or 8.4.');
    }
  });

  it('names exactly one engine', () => {
    expect(() => parseDatabaseSpec({ ...mysql, postgresVersion: 'POSTGRES_16' }))
      .toThrow('Choose either a PostgreSQL version or a MySQL version, not both.');
    expect(() => parseDatabaseSpec({ name: 'shop', tierPreset: 'small', storageGb: 20 }))
      .toThrow('Choose a database version: PostgreSQL 13 through 18, or MySQL 8.0 or 8.4.');
    expect(() => parseDatabaseSpec({ ...postgres, postgresVersion: 'POSTGRES_12' })).toThrow('Choose a PostgreSQL version from 13 through 18.');
  });

  it.each([
    [{ logMinDurationMs: 100 }, 'Slow query logging is a PostgreSQL setting. MySQL databases do not have it.'],
    [{ pgStatStatements: true }, 'Statement tracking is a PostgreSQL setting. MySQL databases do not have it.'],
    [{ databaseFlags: { work_mem: '64' } },
      'Custom memory flags (work_mem, maintenance_work_mem) is a PostgreSQL setting. MySQL databases do not have it.'],
  ])('refuses the PostgreSQL-only setting %j', (fields, message) => {
    expect(() => parseDatabaseSpec({ ...mysql, ...fields })).toThrow(message);
    expect(() => parseDatabaseSpec({ ...postgres, ...fields })).not.toThrow();
  });

  it('takes MySQL\'s connection limit range', () => {
    expect(parseDatabaseSpec({ ...mysql, maxConnections: 1 })).toMatchObject({ maxConnections: 1 });
    expect(parseDatabaseSpec({ ...mysql, maxConnections: 100000 })).toMatchObject({ maxConnections: 100000 });
    expect(() => parseDatabaseSpec({ ...mysql, maxConnections: 100001 })).toThrow('Enter a whole connection limit from 1 to 100000.');
    expect(() => parseDatabaseSpec({ ...postgres, maxConnections: 13 })).toThrow('Enter a whole connection limit from 14 to 262140.');
  });

  it('keeps the point-in-time recovery rules', () => {
    expect(() => parseDatabaseSpec({ ...mysql, pointInTimeRecovery: false, readReplicas: [{ name: 'shop-read', tierPreset: 'small', storageGb: 20 }] }))
      .toThrow('Read replicas require automated backups and point-in-time recovery.');
    expect(() => parseDatabaseSpec({ ...mysql, availabilityType: 'REGIONAL', pointInTimeRecovery: false }))
      .toThrow('Regional availability requires a dedicated tier and point-in-time recovery.');
    expect(() => parseDatabaseSpec({ ...mysql, backupEnabled: false, pointInTimeRecovery: true }))
      .toThrow('Point-in-time recovery requires automated backups.');
    expect(parseDatabaseSpec({ ...mysql, iamAuthEnabled: true, availabilityType: 'REGIONAL' }))
      .toMatchObject({ iamAuthEnabled: true, availabilityType: 'REGIONAL', pointInTimeRecovery: true });
  });

  it('has a plain refusal for an engine change', () => {
    expect(DATABASE_ENGINE_CHANGE_MESSAGE).toBe('A database keeps the engine it was created with. Create a new database to use the other engine.');
  });
});

describe('a stored PostgreSQL spec', () => {
  // As a database created before MySQL was offered stores it: no engine field anywhere.
  const stored: DatabaseSpec = {
    databaseFlags: { work_mem: '128' }, deletionProtection: true,
    readReplicas: [{ name: 'orders-read', tierPreset: 'small', storageGb: 20, availabilityType: 'ZONAL' }],
    name: 'orders', postgresVersion: 'POSTGRES_15', tierPreset: 'small', storageGb: 20, privateNetworking: true,
    boundWorkloads: ['web'], availabilityType: 'ZONAL', preferredZone: 'us-central1-a', backupEnabled: true,
    backupStartTime: '03:00', backupRetentionCount: 7, pointInTimeRecovery: true, diskAutoresize: true,
    diskAutoresizeLimitGb: 100, iamAuthEnabled: true, maxConnections: 200, logMinDurationMs: 500, pgStatStatements: true,
  };

  it('normalises to the identical object, byte for byte', () => {
    const again = parseDatabaseSpec(JSON.parse(JSON.stringify(stored)));
    expect(again).toEqual(stored);
    expect(JSON.stringify(again)).toBe(JSON.stringify(stored));
    expect(databaseEngine(stored)).toBe('postgres');
  });

  it('gives OpenTofu the same database inputs, under the neutral version name', () => {
    const variables = buildOpenTofuVariables({ organizationId: 'org', environmentId: 'env', projectId: 'project', region: 'us-central1' },
      [{ id: 'db', resourceType: 'database', spec: stored }]);
    const db = variables.databases.db as Record<string, unknown>;
    expect(db).toMatchObject({ database_version: 'POSTGRES_15', iam_auth_enabled: true, log_min_duration_ms: 500, pg_stat_statements: true });
    expect(db).not.toHaveProperty('postgres_version');
  });
});

describe('the engine helpers', () => {
  it('read Cloud SQL versions and name the engines', () => {
    expect(engineOfDatabaseVersion('MYSQL_8_0_31')).toBe('mysql');
    expect(engineOfDatabaseVersion('POSTGRES_17')).toBe('postgres');
    expect(engineOfDatabaseVersion('SQLSERVER_2022_STANDARD')).toBeNull();
    expect(databaseEngineLabel('mysql')).toBe('MySQL');
    expect(databasePort('mysql')).toBe(3306);
    expect(databasePort('postgres')).toBe(5432);
    expect(databaseVersionLabel('MYSQL_8_0_31')).toBe('MySQL 8.0.31');
    expect(databaseVersionLabel('POSTGRES_16')).toBe('PostgreSQL 16');
    expect(mysqlMajorVersion('MYSQL_8_4')! > mysqlMajorVersion('MYSQL_8_0')!).toBe(true);
    expect(iamServiceAccountUserName('app@project.iam.gserviceaccount.com', 'mysql')).toBe('app');
    expect(iamServiceAccountUserName('app@project.iam.gserviceaccount.com', 'postgres')).toBe('app@project.iam');
    expect(['POSTGRES_16', 'MYSQL_8_0', 'MYSQL_8_0_31', 'MYSQL_8_4', 'MYSQL_5_7'].every(bindableExternalDatabaseVersion)).toBe(true);
    expect(['POSTGRES_12', 'SQLSERVER_2019_STANDARD', 'MYSQL_5_6'].some(bindableExternalDatabaseVersion)).toBe(false);
  });
});

const environment = (bindings: NonNullable<OpenTofuEnvironment['externalDatabaseBindings']>): OpenTofuEnvironment => ({
  organizationId: 'org', environmentId: 'env', projectId: 'project', changeId: 'change', resourceId: 'job', region: 'us-central1',
  externalDatabaseBindings: bindings,
});

describe('what a bound workload gets', () => {
  const id = 'e367b975-f1dc-459f-862b-c2a78c32973f';
  const job = parseJobSpec({ name: 'job', cpuPreset: '1', memoryPreset: '512Mi', externalDatabaseIds: [id] });
  const json = (env: OpenTofuEnvironment) =>
    JSON.parse((buildOpenTofuVariables(env, [{ id: 'job', resourceType: 'job', spec: job }]).jobs.job as { external_database_json: string })
      .external_database_json);

  it('an external MySQL database: port 3306, the engine, and MySQL\'s IAM user name', () => {
    expect(json(environment([{ id, projectId: 'project', region: 'us-central1', instanceName: 'shop', iamAuthEnabled: true,
      connectionMode: 'private_tcp', privateIp: '10.0.0.9', connectionName: 'project:us-central1:shop', databaseVersion: 'MYSQL_8_0_31' }])))
      .toEqual({ [id]: { connectionName: 'project:us-central1:shop', connectionMode: 'private_tcp', privateHost: '10.0.0.9', port: 3306,
        iamUsername: expect.stringMatching(/^sdw-[0-9a-f]{26}$/), engine: 'mysql' } });
  });

  it('an external PostgreSQL database: exactly what it got before', () => {
    expect(json(environment([{ id, projectId: 'project', region: 'us-central1', instanceName: 'orders', iamAuthEnabled: true,
      connectionMode: 'cloudsql_socket', connectionName: 'project:us-central1:orders' }])))
      .toEqual({ [id]: { connectionName: 'project:us-central1:orders', connectionMode: 'cloudsql_socket',
        socketPath: '/cloudsql/project:us-central1:orders', port: 5432, iamUsername: expect.stringMatching(/^sdw-[0-9a-f]{26}@project\.iam$/) } });
  });

  it('a managed MySQL database with IAM login: the runtime user is created from the email and listed by the part before @', () => {
    const spec = parseDatabaseSpec({ ...mysql, iamAuthEnabled: true, boundWorkloads: ['job'] });
    const resources: PlannedResource[] = [{ id: 'db', resourceType: 'database', spec }, { id: 'job', resourceType: 'job', spec: job }];
    const [user] = computeDesiredRuntimeSqlUsers(environment([]), resources);
    expect(user.name).toMatch(/^sdw-[0-9a-f]{26}$/);
    expect(user.email).toBe(`${user.name}@project.iam.gserviceaccount.com`);
    const pg = computeDesiredRuntimeSqlUsers(environment([]), [{ id: 'db', resourceType: 'database',
      spec: parseDatabaseSpec({ ...postgres, iamAuthEnabled: true, boundWorkloads: ['job'] }) }, { id: 'job', resourceType: 'job', spec: job }]);
    expect(pg[0]).not.toHaveProperty('email');
    expect(pg[0].name).toMatch(/@project\.iam$/);
  });

  it('flags Soldeck sets are named per engine, so the other spelling set outside Soldeck is kept', () => {
    expect(soldeckFlagNames(parseDatabaseSpec({ ...mysql, iamAuthEnabled: true, maxConnections: 300 })))
      .toEqual(['cloudsql_iam_authentication', 'max_connections']);
    expect(soldeckFlagNames(parseDatabaseSpec({ ...postgres, iamAuthEnabled: true }))).toEqual(['cloudsql.iam_authentication']);
  });

  it('the MySQL OpenTofu inputs carry the version and none of the PostgreSQL-only settings', () => {
    const variables = buildOpenTofuVariables({ organizationId: 'org', environmentId: 'env', projectId: 'project', region: 'us-central1' },
      [{ id: 'db', resourceType: 'database', spec: parseDatabaseSpec({ ...mysql, maxConnections: 500 }) }]);
    expect(variables.databases.db).toMatchObject({ database_version: 'MYSQL_8_4', max_connections: 500, point_in_time_recovery: true,
      database_flags: undefined, log_min_duration_ms: undefined, pg_stat_statements: undefined });
  });
});

describe('the change preview names the engine of the version', () => {
  const ADDRESS = 'google_sql_database_instance.databases["db-1"]';
  const instance = (version: string, pitr: boolean) => {
    const base = database();
    const backup = base.settings[0].backup_configuration[0];
    const mysqlInstance = version.startsWith('MYSQL_');
    return { ...base, database_version: version, settings: [{ ...base.settings[0], database_flags: [], backup_configuration: [{
      ...backup, point_in_time_recovery_enabled: mysqlInstance ? false : pitr, binary_log_enabled: mysqlInstance ? pitr : false,
    }] }] };
  };

  // The preview helpers take a loose record, as the stored spec reaches them.
  const specOf = (input: Record<string, unknown>) => parseDatabaseSpec(input) as unknown as Record<string, unknown>;

  it('in the fake cloud and the real preview alike', () => {
    const before = specOf({ ...mysql, mysqlVersion: 'MYSQL_8_0' });
    const after = specOf({ ...mysql, pointInTimeRecovery: false });
    expect(fakeSettingLines('database', before, after)).toEqual(['  MySQL version: 8.0 → 8.4', '  Point-in-time recovery: on → off']);
    const real = describePlannedSettings(change(ADDRESS, 'google_sql_database_instance', 'db-1', 'databases', ['update'],
      instance('MYSQL_8_0', true), instance('MYSQL_8_4', false)));
    expect(real).toEqual(expect.arrayContaining(['  MySQL version: 8.0 → 8.4', '  Point-in-time recovery: on → off']));
    expect(fakeSettingLines('database', specOf({ ...postgres, postgresVersion: 'POSTGRES_15' }), specOf(postgres)))
      .toEqual(['  PostgreSQL version: 15 → 16']);
  });

  it('when a MySQL database is created', () => {
    const [line] = fakeCreateLines('database', specOf(mysql));
    expect(line).toContain('MySQL version: 8.4');
    expect(line).toContain('Point-in-time recovery: on');
    expect(line).not.toContain('PostgreSQL');
    const [real] = describePlannedSettings(change(ADDRESS, 'google_sql_database_instance', 'db-1', 'databases', ['create'],
      null, instance('MYSQL_8_4', true)));
    expect(real).toContain('MySQL version: 8.4');
    expect(real.match(/Point-in-time recovery: on/g)).toHaveLength(1);
    const [pg] = describePlannedSettings(change(ADDRESS, 'google_sql_database_instance', 'db-1', 'databases', ['create'],
      null, instance('POSTGRES_16', true)));
    expect(pg).toContain('PostgreSQL version: 16');
    expect(pg.match(/Point-in-time recovery/g)).toHaveLength(1);
  });
});

const target = (engine?: 'mysql' | 'postgres' | null): DatabaseTarget => ({
  organizationId: 'org', id: 'db', name: 'shop', projectId: 'project', region: 'us-central1', cloudTargetId: 'cloud',
  applicationId: null, environmentId: null, environmentName: null, protectionTier: null, ...(engine === undefined ? {} : { engine }),
});

describe('day-2 administration of a MySQL instance', () => {
  it('connection templates use MySQL\'s scheme and port', () => {
    expect(connectionUrlTemplate('mysql')).toBe('mysql://<USER>:<PASSWORD>@127.0.0.1:3306/<DATABASE>');
    expect(connectionUrlTemplate('mysql', '10.0.0.9', true)).toBe('mysql://<USER>:<PASSWORD>@10.0.0.9:3306/<DATABASE>?ssl-mode=REQUIRED');
    expect(connectionUrlTemplate('postgres')).toBe('postgresql://<USER>:<PASSWORD>@127.0.0.1:5432/<DATABASE>');
  });

  it('logical databases take MySQL character sets and collations, or the server default', () => {
    expect(databaseCharset(undefined, 'mysql')).toBeUndefined();
    expect(databaseCharset('utf8mb4', 'mysql')).toBe('utf8mb4');
    expect(() => databaseCharset('UTF8', 'mysql')).toThrow('Choose a supported charset: utf8mb4, utf8mb3, latin1, ascii.');
    expect(databaseCollation('utf8mb4_0900_ai_ci', 'mysql', 'utf8mb4')).toBe('utf8mb4_0900_ai_ci');
    expect(() => databaseCollation('latin1_swedish_ci', 'mysql', 'utf8mb4')).toThrow('MySQL collation');
    expect(() => databaseCollation('en_US.UTF8', 'mysql')).toThrow('MySQL collation');
    expect(databaseCollation('en_US.UTF8')).toBe('en_US.UTF8');
  });

  it('users: a host for password users, IAM principals by the part before @, names MySQL can hold', () => {
    expect(builtInUserHost('mysql')).toBe('%');
    expect(builtInUserHost('postgres')).toBeUndefined();
    expect(databaseUserToCreate('app', 'BUILT_IN', 'mysql')).toEqual({ name: 'app' });
    expect(() => databaseUserToCreate('a'.repeat(33), 'BUILT_IN', 'mysql')).toThrow('up to 32 characters');
    expect(databaseUserToCreate('ada@example.com', 'CLOUD_IAM_USER', 'mysql')).toEqual({ name: 'ada', email: 'ada@example.com' });
    expect(databaseUserToCreate('worker@project.iam', 'CLOUD_IAM_SERVICE_ACCOUNT', 'mysql'))
      .toEqual({ name: 'worker', email: 'worker@project.iam.gserviceaccount.com' });
    expect(databaseUserToCreate('worker@project.iam.gserviceaccount.com', 'CLOUD_IAM_SERVICE_ACCOUNT', 'postgres'))
      .toEqual({ name: 'worker@project.iam' });
    expect(defaultAdminUser('mysql')).toBe('root');
    expect(isSystemDatabaseObjectName('mysql.sys', 'mysql')).toBe(true);
    expect(isSystemDatabaseObjectName('performance_schema', 'mysql')).toBe(true);
    expect(isSystemDatabaseObjectName('root', 'postgres')).toBe(false);
    expect(isSystemDatabaseObjectName('postgres', 'mysql')).toBe(false);
  });

  it('the GRANT helper writes MySQL statements for a MySQL user', () => {
    expect(iamUserGrantSql('worker', 'app', 'postgres', 'mysql')).toBe("GRANT SELECT, INSERT, UPDATE, DELETE ON `<DATABASE>`.* TO 'worker'@'%';");
    expect(iamUserGrantSql("o'brien", 'migrations', 'postgres', 'mysql')).toContain("CREATE, ALTER, DROP, INDEX");
    expect(iamUserGrantSql("o'brien", 'migrations', 'postgres', 'mysql')).toContain("'o''brien'@'%'");
    expect(iamUserGrantSql('worker')).toContain('GRANT USAGE ON SCHEMA public TO "worker";');
  });

  it('the Cloud SQL adapter reads the engine, the binary log and the underscore IAM flag', async () => {
    const tokens = new GcpUserTokenProvider();
    vi.spyOn(tokens, 'requestJson').mockImplementation(async (_project, url) => String(url).endsWith('/getLatestRecoveryTime')
      ? { earliestRecoveryTime: '2026-12-01T00:00:00Z', latestRecoveryTime: '2026-12-02T00:00:00Z' }
      : {
        databaseVersion: 'MYSQL_8_4', connectionName: 'project:us-central1:shop', state: 'RUNNABLE',
        ipAddresses: [{ type: 'PRIVATE', ipAddress: '10.0.0.9' }],
        settings: { backupConfiguration: { enabled: true, binaryLogEnabled: true, transactionLogRetentionDays: 7 },
          databaseFlags: [{ name: 'cloudsql_iam_authentication', value: 'on' }] },
      });
    const details = await new GcpDatabaseAdminAdapter({}, tokens).details(target('mysql'));
    expect(details).toMatchObject({
      engine: 'mysql', pointInTimeRecovery: true, iamAuthEnabled: true,
      connectionUrlTemplate: 'mysql://<USER>:<PASSWORD>@127.0.0.1:3306/<DATABASE>',
      directPrivateConnectionUrlTemplate: 'mysql://<USER>:<PASSWORD>@10.0.0.9:3306/<DATABASE>?ssl-mode=REQUIRED',
      cloudSqlProxyCommand: 'cloud-sql-proxy project:us-central1:shop --private-ip',
      recoveryWindow: { enabled: true, boundsSource: 'provider' },
    });
  });

  it('the fake models a MySQL instance: root@%, system schemas, IAM users by name and host', async () => {
    const fake = new FakeDatabaseAdminAdapter();
    const t = target('mysql');
    expect(await fake.details(t)).toMatchObject({ engine: 'mysql', databaseVersion: 'MYSQL_8_4', connectionUrlTemplate: expect.stringMatching(/^mysql:\/\//) });
    expect(await fake.listUsers(t)).toEqual([{ name: 'root', type: 'BUILT_IN', host: '%' }]);
    expect((await fake.listDatabases(t)).map(item => item.name)).toContain('mysql');
    await fake.submitMutation(t, { kind: 'create_user', user: { name: 'ada@example.com', type: 'CLOUD_IAM_USER' } });
    await fake.submitMutation(t, { kind: 'create_user', user: { name: 'app', type: 'BUILT_IN', host: '%' }, password: 'a-password' });
    expect(await fake.listUsers(t)).toEqual([
      { name: 'root', type: 'BUILT_IN', host: '%' }, { name: 'ada', type: 'CLOUD_IAM_USER', host: '%' }, { name: 'app', type: 'BUILT_IN', host: '%' },
    ]);
    await fake.submitMutation(t, { kind: 'delete_user', name: 'app', host: '%' });
    expect((await fake.listUsers(t)).map(user => user.name)).toEqual(['root', 'ada']);
    expect((await fake.details({ ...target(), id: 'other' })).connectionUrlTemplate).toBe('postgresql://<USER>:<PASSWORD>@127.0.0.1:5432/<DATABASE>');
  });

  it('metrics read MySQL\'s connections metric', async () => {
    expect(metricDefinitionsFor('mysql').find(item => item.key === 'connections')?.suffix).toBe('database/network/connections');
    expect(metricDefinitionsFor('postgres').find(item => item.key === 'connections')?.suffix).toBe('database/postgresql/num_backends');
    const filters: string[] = [];
    const adapter = new GcpDatabaseMetricsAdapter({ tokenProvider: { requestJson: async (_project: string, url: string) => {
      filters.push(new URL(url).searchParams.get('filter') ?? '');
      return { timeSeries: [] };
    } } as never });
    await adapter.read(target('mysql'), '1h');
    expect(filters.some(filter => filter.includes('cloudsql.googleapis.com/database/network/connections'))).toBe(true);
    expect(filters.some(filter => filter.includes('postgresql'))).toBe(false);
  });
});

describe('cost and activity', () => {
  it('a MySQL database costs what the same PostgreSQL database costs', () => {
    const my = estimateResourceCost({ resourceType: 'database', spec: parseDatabaseSpec({ ...mysql, availabilityType: 'REGIONAL' }) }, 'us-central1');
    const pg = estimateResourceCost({ resourceType: 'database', spec: parseDatabaseSpec({ ...postgres, name: 'shop', availabilityType: 'REGIONAL' }) }, 'us-central1');
    expect(my).toEqual(pg);
    expect(() => costConfirmationWarning([{ before: null, after: { resourceType: 'database', spec: parseDatabaseSpec(mysql) } }], 'us-central1', 1))
      .not.toThrow();
  });

  it('a MySQL connection string loses its password in Activity', () => {
    expect(sanitizeAuditDetails({ url: 'mysql://app:s3cret@10.0.0.9:3306/shop' }))
      .toEqual({ url: expect.not.stringContaining('s3cret') });
  });
});
