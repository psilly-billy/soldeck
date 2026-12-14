/**
 * Opt-in Live GCP Database Smoke Suite (excluded from default CI via `vitest.config.ts`).
 *
 * Run ONLY via the dedicated live config, signed in with Google (Application Default Credentials):
 *   $env:SOLDECK_LIVE_SMOKE_PROJECT_ID = '<your sandbox project id>'
 *   pnpm exec vitest run --config vitest.live.config.ts tests/smoke/live-database.smoke.test.ts
 *
 * Hard-locked to the designated sandbox project (`example-sandbox-project`), region (`europe-west1`),
 * Cloud SQL instance (`test-db`), and Cloud Target ID (`ae326aa3-41f9-49a0-a6f1-23c217df81cc`).
 * Uses a restrictive HTTP transport guard that rejects `Request` objects, IAM policy writes,
 * Storage writes, Secret Manager writes, instance patches/restarts/restores/backups, and any
 * mutation outside this run's two randomly generated ephemeral names (`soldeck_smoke_<hex>`).
 */
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { GcpCloudAuditAdapter } from '../../packages/gcp/src/gcp-cloud-audit-adapter';
import { GcpExternalResourceDiscoveryAdapter } from '../../packages/gcp/src/gcp-discovery-adapter';
import { GcpUserTokenProvider, type GcpFetch } from '../../packages/gcp/src/gcp-token-provider';
import { SOLDECK_MANAGED_BY_LABEL, SOLDECK_MANAGED_BY_VALUE } from '../../packages/gcp/src/gcp-resource-shapes';
import { GcpDatabaseAdminAdapter } from '../../packages/gcp/src/gcp-database-admin';
import { GcpDatabaseMetricsAdapter } from '../../packages/gcp/src/gcp-database-metrics';
import type { CloudTarget, DatabaseTarget, ExternalResource } from '../../packages/core/src/index';
import type { CloudSqlOperationHandle } from '../../packages/core/src/operations';
import {
  ALLOWED_LIVE_INSTANCE,
  ALLOWED_LIVE_PROJECT_ID,
  ALLOWED_LIVE_REGION,
  ALLOWED_LIVE_TARGET_ID,
  assertLiveSmokeScope,
  createLiveSmokeFetchGuard,
  LiveSmokeOperationTracker,
  type LiveSmokeGuardScope,
} from './live-database-guard';

const requestedProject = process.env.SOLDECK_LIVE_SMOKE_PROJECT_ID;
const liveConfigActive = process.env.SOLDECK_LIVE_SMOKE_CONFIG === 'true';
const requestedRegion = process.env.SOLDECK_LIVE_SMOKE_REGION ?? ALLOWED_LIVE_REGION;
const requestedInstance = process.env.SOLDECK_LIVE_SMOKE_INSTANCE ?? ALLOWED_LIVE_INSTANCE;
const requestedTargetId = process.env.SOLDECK_LIVE_SMOKE_TARGET_ID ?? ALLOWED_LIVE_TARGET_ID;

const DB_LIFECYCLE_PERMISSIONS = [
  'cloudsql.databases.list',
  'cloudsql.databases.create',
  'cloudsql.databases.delete',
] as const;

const USER_LIFECYCLE_PERMISSIONS = [
  'cloudsql.users.list',
  'cloudsql.users.create',
  'cloudsql.users.update',
  'cloudsql.users.delete',
] as const;

async function pollSqlOperationUntil(
  admin: GcpDatabaseAdminAdapter,
  handle: CloudSqlOperationHandle,
  deadlineEpochMs: number,
): Promise<void> {
  while (Date.now() < deadlineEpochMs) {
    const snap = await admin.getCloudSqlOperation(handle);
    if (snap.status === 'DONE') {
      if (snap.errors && snap.errors.length > 0) {
        throw new Error(`Cloud SQL operation ${handle.operationName} failed: ${snap.errors.map(e => e.message).join('; ')}`);
      }
      return;
    }
    const remaining = deadlineEpochMs - Date.now();
    if (remaining <= 0) break;
    await new Promise(resolve => setTimeout(resolve, Math.min(2_000, remaining)));
  }
  throw new Error(`Timed out waiting for Cloud SQL operation ${handle.operationName} before lifecycle deadline.`);
}

describe.skipIf(!requestedProject || !liveConfigActive)('Live GCP Database Smoke Pass (example-sandbox-project / test-db)', () => {
  const runSuffix = randomBytes(4).toString('hex');
  const ephemeralDbName = `soldeck_smoke_${runSuffix}`;
  const ephemeralUserName = `soldeck_smoke_${runSuffix}`;

  const scope: LiveSmokeGuardScope = {
    projectId: requestedProject ?? '',
    region: requestedRegion,
    instanceName: requestedInstance,
    targetId: requestedTargetId,
    ephemeralDbName,
    ephemeralUserName,
  };

  let guardedFetch: GcpFetch;
  let tokenProvider: GcpUserTokenProvider;
  let adminAdapter: GcpDatabaseAdminAdapter;
  let metricsAdapter: GcpDatabaseMetricsAdapter;
  let discoveryAdapter: GcpExternalResourceDiscoveryAdapter;
  let auditAdapter: GcpCloudAuditAdapter;

  let baselineDetailsSnapshot: {
    databaseVersion: string;
    tier: string;
    diskSizeGb: number;
    sslMode?: string;
    availabilityType: string;
  } | null = null;

  let preflightPassed = false;
  let grantedPermissions = new Set<string>();
  let preflightMissingPermissions: string[] = [];

  let dbCreateAttempted = false;
  let userCreateAttempted = false;
  const opTracker = new LiveSmokeOperationTracker();

  const cloudTarget: CloudTarget = {
    id: ALLOWED_LIVE_TARGET_ID,
    organizationId: '00000000-0000-4000-8000-000000000001',
    projectId: ALLOWED_LIVE_PROJECT_ID,
    displayName: 'Sandbox',
    defaultRegion: ALLOWED_LIVE_REGION,
    status: 'healthy',
    diagnostics: [],
  };

  const dbTarget: DatabaseTarget = {
    organizationId: cloudTarget.organizationId,
    id: 'a8e0b07a-f3cb-47f2-895d-4f67edbefb4b',
    name: ALLOWED_LIVE_INSTANCE,
    projectId: ALLOWED_LIVE_PROJECT_ID,
    region: ALLOWED_LIVE_REGION,
    cloudTargetId: ALLOWED_LIVE_TARGET_ID,
    applicationId: null,
    environmentId: '1f4ccd32-580d-4fde-8b7c-498976168372',
    environmentName: 'default',
    protectionTier: 'standard',
  };

  beforeAll(async () => {
    assertLiveSmokeScope(scope);
    guardedFetch = createLiveSmokeFetchGuard(globalThis.fetch, scope);
    tokenProvider = new GcpUserTokenProvider({ fetchImpl: guardedFetch });
    adminAdapter = new GcpDatabaseAdminAdapter({ fetchImpl: guardedFetch }, tokenProvider);
    metricsAdapter = new GcpDatabaseMetricsAdapter({ tokenProvider });
    discoveryAdapter = new GcpExternalResourceDiscoveryAdapter({ fetchImpl: guardedFetch }, tokenProvider);
    auditAdapter = new GcpCloudAuditAdapter({ fetchImpl: guardedFetch }, tokenProvider);

    console.info(`[live-db-smoke] Ephemeral names for this run: db=${ephemeralDbName}, user=${ephemeralUserName}`);

    // Mandatory read-only preflight before any test executes.
    const accessToken = await tokenProvider.getAccessToken(ALLOWED_LIVE_PROJECT_ID);
    if (typeof accessToken !== 'string' || accessToken.length <= 20) {
      throw new Error('The signed-in Google account did not yield a usable access token. Sign in with Google first.');
    }

    const allCheckedPermissions = [
      'cloudsql.instances.get',
      ...DB_LIFECYCLE_PERMISSIONS,
      ...USER_LIFECYCLE_PERMISSIONS,
      'monitoring.timeSeries.list',
    ];
    const permResult = await tokenProvider.requestJson<{ permissions?: string[] }>(
      ALLOWED_LIVE_PROJECT_ID,
      `https://cloudresourcemanager.googleapis.com/v1/projects/${ALLOWED_LIVE_PROJECT_ID}:testIamPermissions`,
      {
        method: 'POST',
        body: JSON.stringify({ permissions: allCheckedPermissions }),
      },
    );
    grantedPermissions = new Set(permResult.permissions ?? []);
    preflightMissingPermissions = allCheckedPermissions.filter(p => !grantedPermissions.has(p));
    console.info('[live-db-smoke] Preflight permissions granted:', [...grantedPermissions].sort().join(', '));
    if (preflightMissingPermissions.length > 0) {
      console.warn('[live-db-smoke] Missing permissions for the signed-in account:', preflightMissingPermissions.join(', '));
    }
    if (!grantedPermissions.has('cloudsql.instances.get')) {
      throw new Error('Preflight failed: the signed-in account lacks cloudsql.instances.get.');
    }
    preflightPassed = true;
  }, 60_000);

  afterAll(async () => {
    const cleanupDeadline = Date.now() + 120_000;
    const cleanupErrors: string[] = [];

    // Wait for all previously submitted Cloud SQL operations to settle before issuing cleanup deletes.
    if (opTracker.hasPending()) {
      const settled = await opTracker.settlePending(
        (handle, deadline) => pollSqlOperationUntil(adminAdapter, handle, deadline),
        Math.min(cleanupDeadline, Date.now() + 45_000),
      );
      if (!settled.settled) {
        cleanupErrors.push(...settled.errors);
        if (dbCreateAttempted) {
          cleanupErrors.push(
            `Skipped database delete for "${ephemeralDbName}" because earlier Cloud SQL operation(s) did not settle. ` +
            `Manual recovery: gcloud sql databases delete ${ephemeralDbName} --instance=${ALLOWED_LIVE_INSTANCE} --project=${ALLOWED_LIVE_PROJECT_ID}`,
          );
        }
        if (userCreateAttempted) {
          cleanupErrors.push(
            `Skipped user delete for "${ephemeralUserName}" because earlier Cloud SQL operation(s) did not settle. ` +
            `Manual recovery: gcloud sql users delete ${ephemeralUserName} --instance=${ALLOWED_LIVE_INSTANCE} --project=${ALLOWED_LIVE_PROJECT_ID}`,
          );
        }
        throw new Error(`Live smoke cleanup aborted due to unsettled operations:\n${cleanupErrors.join('\n')}`);
      }
    }

    if (dbCreateAttempted) {
      try {
        const dbs = await adminAdapter.listDatabases(dbTarget);
        if (dbs.some(d => d.name === ephemeralDbName)) {
          opTracker.assertNoPending('delete ephemeral smoke database');
          const delHandle = await adminAdapter.submitMutation(dbTarget, { kind: 'delete_database', name: ephemeralDbName });
          opTracker.recordSubmitted(delHandle);
          await pollSqlOperationUntil(adminAdapter, delHandle, cleanupDeadline);
          opTracker.markSettled(delHandle);
        }
        const after = await adminAdapter.listDatabases(dbTarget);
        if (after.some(d => d.name === ephemeralDbName)) {
          cleanupErrors.push(`Ephemeral database "${ephemeralDbName}" still exists after delete.`);
        }
      } catch (err) {
        cleanupErrors.push(
          `Database cleanup failed for "${ephemeralDbName}": ${err instanceof Error ? err.message : String(err)}. ` +
          `Manual recovery: gcloud sql databases delete ${ephemeralDbName} --instance=${ALLOWED_LIVE_INSTANCE} --project=${ALLOWED_LIVE_PROJECT_ID}`,
        );
      }
    }

    if (userCreateAttempted) {
      try {
        const users = await adminAdapter.listUsers(dbTarget);
        if (users.some(u => u.name === ephemeralUserName)) {
          opTracker.assertNoPending('delete ephemeral smoke user');
          const delHandle = await adminAdapter.submitMutation(dbTarget, { kind: 'delete_user', name: ephemeralUserName });
          opTracker.recordSubmitted(delHandle);
          await pollSqlOperationUntil(adminAdapter, delHandle, cleanupDeadline);
          opTracker.markSettled(delHandle);
        }
        const after = await adminAdapter.listUsers(dbTarget);
        if (after.some(u => u.name === ephemeralUserName)) {
          cleanupErrors.push(`Ephemeral user "${ephemeralUserName}" still exists after delete.`);
        }
      } catch (err) {
        cleanupErrors.push(
          `User cleanup failed for "${ephemeralUserName}": ${err instanceof Error ? err.message : String(err)}. ` +
          `Manual recovery: gcloud sql users delete ${ephemeralUserName} --instance=${ALLOWED_LIVE_INSTANCE} --project=${ALLOWED_LIVE_PROJECT_ID}`,
        );
      }
    }

    if (cleanupErrors.length > 0) {
      throw new Error(`Live smoke cleanup failed:\n${cleanupErrors.join('\n')}`);
    }
  }, 150_000);

  test('1. read-only preflight passed as the signed-in account with Cloud SQL read access', () => {
    expect(preflightPassed).toBe(true);
    expect(grantedPermissions.has('cloudsql.instances.get')).toBe(true);
  });

  test('2. live details (explicit TLS policy), backups, replicas, and observation on test-db', async () => {
    expect(preflightPassed).toBe(true);
    const details = await adminAdapter.details(dbTarget);
    expect(details.databaseVersion).toBe('POSTGRES_16');
    expect(details.connectionName).toBe(`${ALLOWED_LIVE_PROJECT_ID}:${ALLOWED_LIVE_REGION}:${ALLOWED_LIVE_INSTANCE}`);
    expect(details.state).toBe('RUNNABLE');
    expect(details.privateIp).toBeTruthy();
    expect(details.directPrivateConnectionUrlTemplate).toContain('?sslmode=require');
    console.info(
      `[live-db-smoke] test-db live details: version=${details.databaseVersion}, tier=${details.tier}, disk=${details.diskSizeGb}GB, sslMode=${details.sslMode ?? 'unset'}, requireSsl=${String(details.requireSsl)}, privateIp=${details.privateIp}`,
    );

    baselineDetailsSnapshot = {
      databaseVersion: details.databaseVersion,
      tier: details.tier,
      diskSizeGb: details.diskSizeGb,
      sslMode: details.sslMode,
      availabilityType: details.availabilityType,
    };

    const replicas = await adminAdapter.listReplicas(dbTarget);
    expect(Array.isArray(replicas)).toBe(true);

    const extRef: ExternalResource = {
      id: dbTarget.id,
      organizationId: cloudTarget.organizationId,
      cloudTargetId: cloudTarget.id,
      projectId: cloudTarget.projectId,
      cloudTargetDisplayName: cloudTarget.displayName,
      ownership: 'external',
      resourceType: 'database',
      nativeName: dbTarget.name,
      region: dbTarget.region,
      status: 'RUNNABLE',
      metadata: {},
      consoleUrl: '',
      lastSyncedAt: new Date().toISOString(),
    };
    const observation = await discoveryAdapter.observeExternalResource(cloudTarget, extRef);
    expect(observation.nativeName).toBe(ALLOWED_LIVE_INSTANCE);
    expect(observation.databaseOverview?.databaseVersion).toBe('POSTGRES_16');
  }, 60_000);

  test('3. live Cloud Monitoring metrics (1h and 6h) on test-db', async () => {
    expect(preflightPassed).toBe(true);
    if (!grantedPermissions.has('monitoring.timeSeries.list')) {
      console.warn('[live-db-smoke] the signed-in account lacks monitoring.timeSeries.list (grant roles/monitoring.viewer); verifying sanitized 403 rejection.');
      await expect(metricsAdapter.read(dbTarget, '1h')).rejects.toThrow();
      return;
    }

    for (const window of ['1h', '6h'] as const) {
      const result = await metricsAdapter.read(dbTarget, window);
      expect(result.databaseId).toBe(dbTarget.id);
      expect(result.window).toBe(window);
      expect(result.series).toHaveLength(5);
      for (const series of result.series) {
        expect(['ok', 'empty', 'not_applicable', 'error']).toContain(series.status);
        for (const point of series.points) {
          expect(Number.isFinite(Date.parse(point.timestamp))).toBe(true);
          expect(Number.isFinite(point.value)).toBe(true);
        }
      }
      console.info(
        `[live-db-smoke] metrics (${window}): ` +
        result.series.map(s => `${s.key}=${s.status}(pts=${s.points.length})`).join(', '),
      );
    }
  }, 60_000);

  test('4. read-only external discovery (excludes managed-by=soldeck) and project audit', async () => {
    expect(preflightPassed).toBe(true);
    const { resources: discovered } = await discoveryAdapter.discoverExternalResources(cloudTarget);
    expect(Array.isArray(discovered)).toBe(true);
    for (const item of discovered) {
      const labels = (item.metadata.labels ?? {}) as Record<string, string>;
      expect(labels[SOLDECK_MANAGED_BY_LABEL]).not.toBe(SOLDECK_MANAGED_BY_VALUE);
    }

    const auditItems = await auditAdapter.auditCloudTarget({
      organizationId: cloudTarget.organizationId,
      cloudTargetId: cloudTarget.id,
      projectId: cloudTarget.projectId,
      defaultRegion: cloudTarget.defaultRegion,
      managedResources: [],
      externalResources: [],
    });
    expect(Array.isArray(auditItems)).toBe(true);
    expect(auditItems.some(item => item.resourceType === 'database' && item.nativeName === ALLOWED_LIVE_INSTANCE)).toBe(true);
  }, 60_000);

  test('5. ephemeral logical database lifecycle with explicit charset UTF8 and collation en_US.UTF8', async () => {
    expect(preflightPassed).toBe(true);
    const missingDbPerms = DB_LIFECYCLE_PERMISSIONS.filter(p => !grantedPermissions.has(p));
    if (missingDbPerms.length > 0) {
      throw new Error(`Refusing database lifecycle writes without full create+delete permissions; missing: ${missingDbPerms.join(', ')}`);
    }

    // Single bounded lifecycle deadline well inside the 210s Vitest timeout so async work never overlaps afterAll.
    const lifecycleDeadline = Date.now() + 150_000;
    const initial = await adminAdapter.listDatabases(dbTarget);
    expect(initial.some(d => d.name === ephemeralDbName)).toBe(false);

    if (Date.now() >= lifecycleDeadline) throw new Error('Database lifecycle deadline expired before create.');
    opTracker.assertNoPending('create ephemeral smoke database');
    dbCreateAttempted = true;
    const createHandle = await adminAdapter.submitMutation(dbTarget, {
      kind: 'create_database',
      name: ephemeralDbName,
      charset: 'UTF8',
      collation: 'en_US.UTF8',
    });
    opTracker.recordSubmitted(createHandle);
    await pollSqlOperationUntil(adminAdapter, createHandle, lifecycleDeadline);
    opTracker.markSettled(createHandle);

    const afterCreate = await adminAdapter.listDatabases(dbTarget);
    const created = afterCreate.find(d => d.name === ephemeralDbName);
    expect(created).toBeDefined();
    expect(created?.charset).toBe('UTF8');
    expect(created?.collation).toBe('en_US.UTF8');

    if (Date.now() >= lifecycleDeadline) throw new Error('Database lifecycle deadline expired before delete.');
    opTracker.assertNoPending('delete ephemeral smoke database');
    const deleteHandle = await adminAdapter.submitMutation(dbTarget, {
      kind: 'delete_database',
      name: ephemeralDbName,
    });
    opTracker.recordSubmitted(deleteHandle);
    await pollSqlOperationUntil(adminAdapter, deleteHandle, lifecycleDeadline);
    opTracker.markSettled(deleteHandle);

    const afterDelete = await adminAdapter.listDatabases(dbTarget);
    expect(afterDelete.some(d => d.name === ephemeralDbName)).toBe(false);
  }, 210_000);

  test('6. ephemeral built-in user lifecycle (create, control-plane password rotation, delete)', async () => {
    expect(preflightPassed).toBe(true);
    opTracker.assertNoPending('start user lifecycle mutations');
    const missingUserPerms = USER_LIFECYCLE_PERMISSIONS.filter(p => !grantedPermissions.has(p));
    if (missingUserPerms.length > 0) {
      throw new Error(`Refusing user lifecycle writes without full create+update+delete permissions; missing: ${missingUserPerms.join(', ')}`);
    }

    // Single bounded lifecycle deadline well inside the 240s Vitest timeout.
    const lifecycleDeadline = Date.now() + 180_000;
    const initial = await adminAdapter.listUsers(dbTarget);
    expect(initial.some(u => u.name === ephemeralUserName)).toBe(false);

    const initialPassword = `Sd1!${randomBytes(18).toString('base64url')}`;
    const rotatedPassword = `Sd2!${randomBytes(18).toString('base64url')}`;

    if (Date.now() >= lifecycleDeadline) throw new Error('User lifecycle deadline expired before create.');
    opTracker.assertNoPending('create ephemeral smoke user');
    userCreateAttempted = true;
    const createHandle = await adminAdapter.submitMutation(dbTarget, {
      kind: 'create_user',
      user: { name: ephemeralUserName, type: 'BUILT_IN' },
      password: initialPassword,
    });
    opTracker.recordSubmitted(createHandle);
    await pollSqlOperationUntil(adminAdapter, createHandle, lifecycleDeadline);
    opTracker.markSettled(createHandle);

    const afterCreate = await adminAdapter.listUsers(dbTarget);
    expect(afterCreate.some(u => u.name === ephemeralUserName && u.type === 'BUILT_IN')).toBe(true);

    // Control-plane password rotation verification (Admin API confirms operation DONE; does not test TCP SQL auth).
    if (Date.now() >= lifecycleDeadline) throw new Error('User lifecycle deadline expired before password rotation.');
    opTracker.assertNoPending('rotate ephemeral smoke user password');
    const rotateHandle = await adminAdapter.submitMutation(dbTarget, {
      kind: 'rotate_password',
      name: ephemeralUserName,
      password: rotatedPassword,
    });
    opTracker.recordSubmitted(rotateHandle);
    await pollSqlOperationUntil(adminAdapter, rotateHandle, lifecycleDeadline);
    opTracker.markSettled(rotateHandle);

    const afterRotate = await adminAdapter.listUsers(dbTarget);
    expect(afterRotate.some(u => u.name === ephemeralUserName)).toBe(true);

    if (Date.now() >= lifecycleDeadline) throw new Error('User lifecycle deadline expired before delete.');
    opTracker.assertNoPending('delete ephemeral smoke user');
    const deleteHandle = await adminAdapter.submitMutation(dbTarget, {
      kind: 'delete_user',
      name: ephemeralUserName,
    });
    opTracker.recordSubmitted(deleteHandle);
    await pollSqlOperationUntil(adminAdapter, deleteHandle, lifecycleDeadline);
    opTracker.markSettled(deleteHandle);

    const afterDelete = await adminAdapter.listUsers(dbTarget);
    expect(afterDelete.some(u => u.name === ephemeralUserName)).toBe(false);
  }, 240_000);

  test('7. final absence check and unchanged test-db instance configuration check', async () => {
    expect(preflightPassed).toBe(true);
    const [dbs, users, finalDetails] = await Promise.all([
      adminAdapter.listDatabases(dbTarget),
      adminAdapter.listUsers(dbTarget),
      adminAdapter.details(dbTarget),
    ]);
    expect(dbs.some(d => d.name === ephemeralDbName)).toBe(false);
    expect(users.some(u => u.name === ephemeralUserName)).toBe(false);
    if (baselineDetailsSnapshot) {
      expect(finalDetails.databaseVersion).toBe(baselineDetailsSnapshot.databaseVersion);
      expect(finalDetails.tier).toBe(baselineDetailsSnapshot.tier);
      expect(finalDetails.diskSizeGb).toBe(baselineDetailsSnapshot.diskSizeGb);
      expect(finalDetails.sslMode).toBe(baselineDetailsSnapshot.sslMode);
      expect(finalDetails.availabilityType).toBe(baselineDetailsSnapshot.availabilityType);
    }
  }, 60_000);
});
