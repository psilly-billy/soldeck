import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { GcpOpenTofuStructuralAdapter } from '../apps/worker/src/opentofu-runner';
import { buildOpenTofuVariables } from '../apps/worker/src/opentofu-variables';
import { InMemoryStructuralArtifactStore } from '../packages/gcp/src/fakes/structural-artifact-store';
import { parseDatabaseSpec, postgresMajorVersion } from '../packages/core/src/managed-extras';

const database = { name: 'db-primary', postgresVersion: 'POSTGRES_16', tierPreset: 'small', storageGb: 20 };
const environment = { organizationId: 'org', environmentId: 'env', projectId: 'project', region: 'us-central1' };

function planEvents(...messages: unknown[]) {
  return messages.map(message => JSON.stringify(message)).join('\n');
}

describe('Cloud SQL structural settings', () => {
  it('applies defaults to database specs created by existing callers', () => {
    expect(parseDatabaseSpec(database)).toMatchObject({
      availabilityType: 'ZONAL', backupEnabled: true, backupStartTime: '03:00', backupRetentionCount: 7,
      pointInTimeRecovery: true, diskAutoresize: true, diskAutoresizeLimitGb: 100,
      privateNetworking: true, iamAuthEnabled: false, boundWorkloads: [], deletionProtection: true,
    });
    expect(parseDatabaseSpec({ ...database, backupRetention: 37 }).backupRetentionCount).toBe(37);
    expect(parseDatabaseSpec({ ...database, backupRetention: 14, backupRetentionCount: 14 }).backupRetentionCount).toBe(14);
  });

  it('extracts valid PostgreSQL major versions and rejects unsupported ones', () => {
    expect(postgresMajorVersion('POSTGRES_13')).toBe(13);
    expect(postgresMajorVersion('POSTGRES_18')).toBe(18);
    expect(postgresMajorVersion('POSTGRES_12')).toBeNull();
    expect(postgresMajorVersion('POSTGRES_19')).toBeNull();
    expect(postgresMajorVersion(16)).toBeNull();
  });

  it.each([
    { label: 'ZONAL micro with backups disabled', input: { tierPreset: 'micro', storageGb: 10, backupEnabled: false, pointInTimeRecovery: false, diskAutoresize: false, diskAutoresizeLimitGb: 0 } },
    { label: 'ZONAL micro with PITR and short retention', input: { tierPreset: 'micro', storageGb: 10, backupEnabled: true, backupRetentionCount: 3, pointInTimeRecovery: true } },
    { label: 'ZONAL small with exact boundary values', input: { postgresVersion: 'POSTGRES_13', tierPreset: 'small', storageGb: 10, backupStartTime: '00:00', backupRetentionCount: 1, diskAutoresize: true, diskAutoresizeLimitGb: 10, maxConnections: 14, logMinDurationMs: -1, pgStatStatements: true } },
    { label: 'REGIONAL medium with max boundary values', input: { postgresVersion: 'POSTGRES_18', tierPreset: 'medium', storageGb: 65536, availabilityType: 'REGIONAL', preferredZone: 'us-central1-c', backupEnabled: true, backupStartTime: '23:59', backupRetentionCount: 365, pointInTimeRecovery: true, diskAutoresize: true, diskAutoresizeLimitGb: 65536, iamAuthEnabled: true, maxConnections: 262140, logMinDurationMs: 2147483647, pgStatStatements: false } },
    { label: 'REGIONAL small with logMinDurationMs=0 and unlimited autoresize', input: { tierPreset: 'small', storageGb: 20, availabilityType: 'REGIONAL', pointInTimeRecovery: true, backupEnabled: true, diskAutoresize: true, diskAutoresizeLimitGb: 0, logMinDurationMs: 0 } },
  ])('accepts valid structural combination: $label', ({ input }) => {
    const parsed = parseDatabaseSpec({ ...database, ...input });
    expect(parsed.name).toBe('db-primary');
    expect(parsed.privateNetworking).toBe(true);
  });

  it.each([
    { postgresVersion: 'POSTGRES_12' },
    { postgresVersion: 'POSTGRES_19' },
    { tierPreset: 'large' },
    { storageGb: 9 },
    { storageGb: 65537 },
    { storageGb: 20.5 },
    { privateNetworking: false },
    { availabilityType: 'REGIONAL', pointInTimeRecovery: false },
    { availabilityType: 'REGIONAL', tierPreset: 'micro', pointInTimeRecovery: true },
    { availabilityType: 'REGIONAL', tierPreset: 'small', backupEnabled: false, pointInTimeRecovery: true },
    { availabilityType: 'MULTI_REGION' },
    { preferredZone: 'us-central1' },
    { preferredZone: '' },
    { preferredZone: 'us-central1-a ' },
    { backupStartTime: '24:00' },
    { backupStartTime: '3:00' },
    { backupStartTime: '03:60' },
    { backupStartTime: '03:00:00' },
    { backupRetentionCount: 0 },
    { backupRetentionCount: 366 },
    { backupRetentionCount: 6.5 },
    { backupRetention: 7, backupRetentionCount: 14 },
    { backupEnabled: false, pointInTimeRecovery: true },
    { diskAutoresizeLimitGb: 19 },
    { diskAutoresizeLimitGb: -1 },
    { diskAutoresizeLimitGb: 65537 },
    { diskAutoresizeLimitGb: 25.5 },
    { diskAutoresize: false, diskAutoresizeLimitGb: 40 },
    { maxConnections: 13 },
    { maxConnections: 262141 },
    { maxConnections: 100.5 },
    { maxConnections: null },
    { logMinDurationMs: -2 },
    { logMinDurationMs: 2147483648 },
    { logMinDurationMs: 1.5 },
    { logMinDurationMs: null },
    { iamAuthEnabled: 'true' },
    { pgStatStatements: 'none' },
    { pgStatStatements: null },
    { diskAutoresize: 'false' },
    { backupEnabled: 'true' },
    { pointInTimeRecovery: 1 },
  ])('rejects invalid settings %o', settings => {
    expect(() => parseDatabaseSpec({ ...database, ...settings })).toThrow();
  });

  it('maps custom settings and Protected Environment deletion protection to OpenTofu', () => {
    const parsed = parseDatabaseSpec({
      ...database, availabilityType: 'REGIONAL', preferredZone: 'us-central1-a',
      backupStartTime: '04:10', backupRetentionCount: 60, pointInTimeRecovery: true,
      diskAutoresize: true, diskAutoresizeLimitGb: 40, iamAuthEnabled: true,
      maxConnections: 150, logMinDurationMs: 0, pgStatStatements: false,
    });
    expect(buildOpenTofuVariables({ ...environment, protectionTier: 'protected' }, [
      { id: 'db', resourceType: 'database', spec: parsed },
    ])).toMatchObject({
      database_deletion_protection: true,
      databases: {
        db: {
          availability_type: 'REGIONAL', preferred_zone: 'us-central1-a',
          backup_enabled: true, backup_start_time: '04:10', backup_retention_count: 60,
          point_in_time_recovery: true, disk_autoresize: true, disk_autoresize_limit_gb: 40,
          iam_auth_enabled: true, max_connections: 150, log_min_duration_ms: 0, pg_stat_statements: false,
        },
      },
    });
  });

  it('omits deletion protection on Standard downgrade and zeros disk limit when autoresize is disabled', () => {
    const parsed = parseDatabaseSpec({
      ...database, availabilityType: 'ZONAL', backupEnabled: false, pointInTimeRecovery: false,
      diskAutoresize: false, diskAutoresizeLimitGb: 0,
    });
    const vars = buildOpenTofuVariables({ ...environment, protectionTier: 'standard' }, [
      { id: 'db', resourceType: 'database', spec: parsed },
    ]);
    expect(vars).not.toHaveProperty('database_deletion_protection');
    expect(vars.databases).toMatchObject({
      db: {
        backup_enabled: false,
        point_in_time_recovery: false,
        disk_autoresize: false,
        disk_autoresize_limit_gb: 0,
      },
    });

    // Legacy unparsed spec with disabled autoresize and stale limit is also normalized to 0.
    const legacyVars = buildOpenTofuVariables(environment, [
      {
        id: 'db',
        resourceType: 'database',
        spec: { ...parsed, diskAutoresize: false, diskAutoresizeLimitGb: 80 },
      },
    ]);
    expect(legacyVars.databases).toMatchObject({
      db: { disk_autoresize: false, disk_autoresize_limit_gb: 0 },
    });
  });

  it('blocks Protected database destroy and database replacement during plan, and allows destroy after Standard downgrade', async () => {
    const root = await mkdtemp(join(dirname(fileURLToPath(import.meta.url)), '.db-structure-test-'));
    try {
      const makeAdapter = (planStdout: string) => new GcpOpenTofuStructuralAdapter({
        stateBucket: 'soldeck-state',
        workDirectory: join(root, 'runs'),
        artifactStore: new InMemoryStructuralArtifactStore(),
        accessToken: async () => 'token',
        execute: async (args, { cwd }) => {
          if (args[0] === 'init') {
            await writeFile(join(cwd, '.terraform.lock.hcl'), 'lock');
            return '';
          }
          if (args[0] === 'plan') {
            await writeFile(join(cwd, 'approved.tfplan'), 'plan');
            return planStdout;
          }
          if (args[0] === 'show' && args[1] === '-json') {
            return JSON.stringify({
              format_version: '1.2',
              planned_values: { root_module: { resources: [] } },
              resource_changes: [],
            });
          }
          return '';
        },
      });

      const deletePlan = planEvents(
        { type: 'planned_change', change: { action: 'delete', resource: { resource_key: 'db', resource_type: 'google_sql_database_instance', resource_name: 'databases' } } },
        { type: 'change_summary', changes: { add: 0, change: 0, remove: 1 } },
      );
      const replacePlan = planEvents(
        { type: 'planned_change', change: { action: 'replace', resource: { resource_key: 'db', resource_type: 'google_sql_database_instance', resource_name: 'databases' } } },
        { type: 'change_summary', changes: { add: 1, change: 0, remove: 1 } },
      );

      // Protected Environment cannot destroy a Cloud SQL instance without downgrading first.
      await expect(makeAdapter(deletePlan).planEnvironment({
        ...environment, changeId: 'c-del-prot', resourceId: 'db', action: 'destroy', protectionTier: 'protected',
      }, [])).rejects.toThrow('Switch the Environment to Standard');

      // Standard Environment (after downgrade) is allowed to plan database deletion.
      const standardDelete = await makeAdapter(deletePlan).planEnvironment({
        ...environment, changeId: 'c-del-std', resourceId: 'db', action: 'destroy', protectionTier: 'standard',
      }, []);
      expect(standardDelete.diffSummary).toEqual({ toAdd: 0, toChange: 0, toDestroy: 1 });

      // Replacement is always blocked to preserve database data.
      await expect(makeAdapter(replacePlan).planEnvironment({
        ...environment, changeId: 'c-rep', resourceId: 'db', action: 'plan_apply', protectionTier: 'standard',
      }, [{ id: 'db', resourceType: 'database', spec: parseDatabaseSpec(database) }]))
        .rejects.toThrow('would replace a Cloud SQL instance');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

it('rejects unknown database settings rather than silently discarding them', () => {
  expect(() => parseDatabaseSpec({ ...database, unexpected: true })).toThrow('unknown field');
});
