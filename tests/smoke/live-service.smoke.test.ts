/**
 * Run with vitest.live.config.ts and SOLDECK_LIVE_SERVICE_SMOKE=true.
 * Set SOLDECK_LIVE_SMOKE_PROJECT_ID=example-sandbox-project, SOLDECK_LIVE_SMOKE_REGION=europe-west1,
 * and SOLDECK_LIVE_SERVICE_IMAGE to a reviewed immutable digest of Cloud Run's hello image.
 * Runs as the signed-in Google account and creates a random, internal-only Service.
 * Set SOLDECK_LIVE_PROTECTED_SERVICE_SMOKE=true to also test protected traffic via
 * the API handlers and worker, with a disposable database on local test Postgres.
 */
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { expect, test, vi } from 'vitest';
import { confirmOperationHandler, createOperationHandler, type GetOperationsService } from '../../apps/web/src/operations-api';
import { GcpApiError } from '../../packages/gcp/src/gcp-api-error';
import { GcpDay2OperationsAdapter } from '../../packages/gcp/src/gcp-day2-operations-adapter';
import { GcpDeploymentExecutionAdapter } from '../../packages/gcp/src/gcp-deployment-adapter';
import { GcpUserTokenProvider } from '../../packages/gcp/src/gcp-token-provider';
import { parseApprovedImageDigest, type ServiceRolloutCheckpoint } from '../../packages/core/src/deployments';
import { desiredTrafficConfigurationsMatch, effectiveTrafficMatches, OperationDeferredError, type DurableServiceTrafficExecutionContext, type OperationRecord, type ServiceTrafficTarget } from '../../packages/core/src/operations';
import { applications, DEFAULT_ORGANIZATION_ID, LOCAL_DATABASE_URL } from '../../packages/db/src/index';
import { day2Operations, runOperationsWorker } from '../../packages/db/src/operations';
import { createHarness } from '../harness';
import { createAdminConnection } from '../test-database';
import { ALLOWED_LIVE_PROJECT_ID, ALLOWED_LIVE_REGION } from './live-database-guard';

const enabled = process.env.SOLDECK_LIVE_SMOKE_CONFIG === 'true' && process.env.SOLDECK_LIVE_SERVICE_SMOKE === 'true';

test.skipIf(!enabled)('stages an isolated Service candidate, serves a canary split, and restores its exact baseline', () => (
  smokeServiceTraffic(false)
), 240_000);

test.skipIf(!enabled || process.env.SOLDECK_LIVE_PROTECTED_SERVICE_SMOKE !== 'true')(
  'requires protected Service traffic approval and restores the baseline through the real worker',
  () => smokeServiceTraffic(true), 300_000,
);

async function smokeServiceTraffic(protectedTraffic: boolean) {
  if (process.env.SOLDECK_LIVE_SMOKE_PROJECT_ID !== ALLOWED_LIVE_PROJECT_ID ||
      process.env.SOLDECK_LIVE_SMOKE_REGION !== ALLOWED_LIVE_REGION) {
    throw new Error('Live Service smoke is limited to the dedicated Soldeck sandbox and region.');
  }
  const projectId = ALLOWED_LIVE_PROJECT_ID;
  const region = ALLOWED_LIVE_REGION;
  const image = parseApprovedImageDigest(process.env.SOLDECK_LIVE_SERVICE_IMAGE);
  if (!image.startsWith('us-docker.pkg.dev/cloudrun/container/hello@sha256:')) {
    throw new Error('Set SOLDECK_LIVE_SERVICE_IMAGE to the reviewed official Cloud Run hello image digest.');
  }

  const runId = randomUUID();
  const serviceName = 'sd-smoke-' + runId.replaceAll('-', '').slice(0, 16);
  const servicesUrl = `https://run.googleapis.com/v2/projects/${projectId}/locations/${region}/services`;
  const serviceUrl = `${servicesUrl}/${serviceName}`;
  const owner = { 'soldeck-smoke-run': runId };
  const tokenProvider = new GcpUserTokenProvider();
  const deploy = new GcpDeploymentExecutionAdapter({ maxPollAttempts: 45 }, tokenProvider);
  const traffic = new GcpDay2OperationsAdapter({}, tokenProvider);
  const read = () => traffic.readServiceTrafficState(projectId, region, serviceName);
  async function waitForRunOperation(operationName: string) {
    const parts = operationName.split('/');
    if (parts.length !== 6 || parts[0] !== 'projects' || (parts[1] !== projectId && !/^\d+$/.test(parts[1])) ||
        parts[2] !== 'locations' || parts[3] !== region || parts[4] !== 'operations' || !/^[\w-]+$/.test(parts[5])) {
      throw new Error('Cloud Run returned an unexpected operation identity.');
    }
    for (let attempt = 0; attempt < 45; attempt += 1) {
      const state = await traffic.pollCloudRunOperation({ projectId, operationName });
      if (state.error) throw new Error(state.error);
      if (state.done) return;
      await wait(1000);
    }
    throw new Error('Cloud Run smoke operation did not settle.');
  }

  const context: DurableServiceTrafficExecutionContext = {
    async runCloudRunTrafficStep(_key, step) {
      const prepared = await step.prepare();
      const handle = await step.submit(prepared);
      await waitForRunOperation(handle.operationName);
      for (let attempt = 0; attempt < 15; attempt += 1) {
        try {
          return { previousTraffic: prepared.preMutationTraffic, snapshot: await step.verifySettled(prepared) };
        } catch (error) {
          if (!(error instanceof OperationDeferredError)) {
            const live = await read();
            const redactEndpoints = (allocations: typeof live.effectiveTraffic) => allocations.map(({ type, revision, percent, tag }) =>
              ({ type, revision, percent, tag }));
            throw new Error(JSON.stringify({
              error: error instanceof Error ? error.message : String(error),
              approvedTraffic: prepared.finalTraffic,
              desiredTraffic: redactEndpoints(live.desiredTraffic),
              effectiveTraffic: redactEndpoints(live.effectiveTraffic),
              reconciling: live.reconciling,
              latestReadyRevision: live.latestReadyRevision,
            }, null, 2), { cause: error });
          }
          await wait(1000);
        }
      }
      throw new Error('Cloud Run smoke traffic did not settle after its operation completed.');
    },
  };
  async function assertOwned() {
    const resource = await tokenProvider.requestJson<{ labels?: Record<string, string>; ingress?: string }>(
      projectId, serviceUrl, { redirect: 'error' },
    );
    if (resource.labels?.['soldeck-smoke-run'] !== runId) throw new Error('The Service no longer has this smoke run ownership label.');
    expect(resource.ingress).toBe('INGRESS_TRAFFIC_INTERNAL_ONLY');
  }
  async function setTraffic(desiredTraffic: ServiceTrafficTarget[]) {
    await assertOwned();
    const live = await read();
    const result = await traffic.updateServiceTraffic({
      organizationId: runId, operationId: randomUUID(), ownership: 'managed',
      operationType: 'service_traffic_update', resourceId: serviceName,
      nativeName: serviceName, projectId, region, desiredTraffic, expectedTraffic: live.effectiveTraffic,
      expectedEtag: live.etag, expectedDesiredTraffic: live.desiredTraffic, preserveUnrelatedTags: false,
    }, context);
    expect(desiredTrafficConfigurationsMatch(desiredTraffic, result.desiredTraffic)).toBe(true);
    expect(effectiveTrafficMatches(desiredTraffic, result.effectiveTraffic)).toBe(true);
  }

  let submissionAttempted = false;
  try {
    // Refuse to mutate or clean up any service already using the generated name.
    await expect(tokenProvider.requestJson(projectId, serviceUrl, { redirect: 'error' })).rejects.toMatchObject({ status: 404 });
    submissionAttempted = true;
    const creation = await tokenProvider.requestJson<{ name?: string }>(projectId, `${servicesUrl}?serviceId=${serviceName}`, {
      method: 'POST', redirect: 'error',
      body: JSON.stringify({ ingress: 'INGRESS_TRAFFIC_INTERNAL_ONLY', labels: owner,
        template: { scaling: { minInstanceCount: 0, maxInstanceCount: 1 }, containers: [{ image }] } }),
    });
    if (!creation.name) throw new Error('Cloud Run Service creation did not return an operation.');
    await waitForRunOperation(creation.name);
    const first = await read();
    if (!first.latestReadyRevision) throw new Error('The smoke Service has no ready revision.');
    const baseline = [
      { type: 'revision' as const, revision: first.latestReadyRevision, percent: 100 },
      { type: 'revision' as const, revision: first.latestReadyRevision, percent: 0, tag: 'smoke-baseline' },
    ];
    await setTraffic(baseline);
    let checkpoint: ServiceRolloutCheckpoint | null = null;
    await assertOwned();
    const staged = await deploy.rolloutService({
      deploymentId: runId, organizationId: runId, environmentId: runId, projectId, region,
      managedResourceId: runId, resourceName: serviceName, resourceType: 'service',
      source: { sourceType: 'image_digest', image }, commitSha: '',
    }, image, async () => {}, {
      get checkpoint() { return checkpoint; },
      async save(value) { checkpoint = value; },
      async allowPromotion() { return false; },
    });
    expect(staged.promoted).toBe(false);
    const savedBaseline = (checkpoint as ServiceRolloutCheckpoint | null)?.baseline;
    expect(savedBaseline).toEqual(baseline);
    expect((await read()).effectiveTraffic.some(target => target.revision === staged.revisionName && target.percent > 0)).toBe(false);
    const canary: ServiceTrafficTarget[] = [
      { ...baseline[0], percent: 90 }, baseline[1], { type: 'revision', revision: staged.revisionName, percent: 10 },
    ];
    if (protectedTraffic) {
      await assertOwned();
      await verifyProtectedTraffic({ projectId, region, serviceName, traffic, read, canary, baseline });
    } else {
      await setTraffic(canary);
      await setTraffic(savedBaseline!);
    }
  } finally {
    if (submissionAttempted) {
      let existenceVerified = false;
      for (let attempt = 0; attempt < 12 && !existenceVerified; attempt += 1) {
        const resource = await tokenProvider.requestJson<{ labels?: Record<string, string> }>(projectId, serviceUrl, { redirect: 'error' })
          .catch(error => {
            if (error instanceof GcpApiError && error.status === 404) return null;
            throw error;
          });
        if (!resource) { await wait(1500); continue; }
        // eslint-disable-next-line no-unsafe-finally -- clean-up runs in finally on purpose: a smoke resource that could not be removed must fail the run, even if the test itself passed.
        if (resource.labels?.['soldeck-smoke-run'] !== runId) throw new Error('Refusing to clean up a Service without this run ownership label.');
        const deletion = await tokenProvider.requestJson<{ name?: string }>(projectId, serviceUrl, { method: 'DELETE', redirect: 'error' });
        // eslint-disable-next-line no-unsafe-finally -- clean-up runs in finally on purpose: a smoke resource that could not be removed must fail the run, even if the test itself passed.
        if (!deletion.name) throw new Error('Cloud Run Service cleanup did not return an operation.');
        await waitForRunOperation(deletion.name);
        await expect(tokenProvider.requestJson(projectId, serviceUrl, { redirect: 'error' })).rejects.toMatchObject({ status: 404 });
        console.info('Deleted smoke Service and verified HTTP 404', serviceName);
        existenceVerified = true;
      }
    }
  }
}

async function verifyProtectedTraffic({
  projectId, region, serviceName, traffic, read, canary, baseline,
}: {
  projectId: string;
  region: string;
  serviceName: string;
  traffic: GcpDay2OperationsAdapter;
  read: () => ReturnType<GcpDay2OperationsAdapter['readServiceTrafficState']>;
  canary: ServiceTrafficTarget[];
  baseline: ServiceTrafficTarget[];
}) {
  vi.stubEnv('TEST_DATABASE_URL', LOCAL_DATABASE_URL);
  try {
    const harness = await createHarness();
    const { pool, boss } = harness;
    const database = new URL(pool.options.connectionString!).pathname.slice(1);
    try {
      const organizationId = DEFAULT_ORGANIZATION_ID;
      const cloud = await harness.targets.register({ projectId, displayName: serviceName, defaultRegion: region });
      const apps = applications(pool, organizationId);
      const app = await apps.createApplication({ name: 'traffic-smoke' });
      const environment = await apps.createEnvironment(app.id, {
        name: 'protected-smoke', cloudTargetId: cloud.id, protectionTier: 'protected',
      });
      const resourceId = randomUUID();
      await pool.query(`INSERT INTO managed_resources (id, organization_id, environment_id, resource_type, name, spec, applied_spec, status)
        VALUES ($1, $2, $3, 'service', $4, '{}', '{}', 'healthy')`, [resourceId, organizationId, environment.id, serviceName]);

      // Soldeck has no roles: both labels act as the signed-in Google account.
      type Role = 'operator' | 'admin';
      const adminActor = { actor: 'admin@smoke.test', organizationId };
      const get: GetOperationsService = async actor => day2Operations(pool, boss, actor, traffic);
      const admin = await get(adminActor);
      const post = (path: string, _role: Role, body: unknown) => new Request(`http://127.0.0.1/api/operations${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      await runOperationsWorker(pool, boss, traffic);

      async function approveAndVerify(before: ServiceTrafficTarget[], after: ServiceTrafficTarget[], restore: boolean) {
        const reviewed = await read();
        expect(desiredTrafficConfigurationsMatch(before, reviewed.desiredTraffic)).toBe(true);
        expect(effectiveTrafficMatches(before, reviewed.effectiveTraffic)).toBe(true);
        const response = await createOperationHandler(post('', 'operator', {
          ownership: 'managed', resourceId,
          expectedEtag: reviewed.etag, expectedDesiredTraffic: reviewed.desiredTraffic, expectedTraffic: reviewed.effectiveTraffic,
          ...(restore
            ? { operationType: 'service_rollback', mode: 'restore_previous', expectedPreviousTraffic: after }
            : { operationType: 'service_traffic_update', desiredTraffic: after }),
        }), get);
        const requested: OperationRecord = await response.json();
        expect(response.status, JSON.stringify(requested)).toBe(202);
        expect(requested.status).toBe('awaiting_confirmation');
        const confirm = (role: Role, confirmationText: string) => confirmOperationHandler(
          requested.id, post(`/${requested.id}/confirm`, role, { confirmationText }), get,
        );
        expect((await confirm('operator', environment.name)).status).toBe(403);
        expect((await confirm('admin', 'wrong-name')).status).toBe(400);
        expect((await admin.getOperation(requested.id)).status).toBe('awaiting_confirmation');
        const steps = () => pool.query<{ name: string | null; state: string }>(
          'SELECT provider_operation_name AS name, state FROM operation_provider_steps WHERE organization_id = $1 AND operation_id = $2',
          [organizationId, requested.id],
        );
        expect((await steps()).rows).toHaveLength(0);
        expect((await read()).etag).toBe(reviewed.etag);

        const confirmed = await confirm('admin', environment.name);
        const approval = await confirmed.json();
        expect(confirmed.status, JSON.stringify(approval)).toBe(202);
        expect(approval).toMatchObject({ status: 'queued' });
        const { rows: [record] } = await pool.query(
          'SELECT confirmed_by FROM operations WHERE organization_id = $1 AND id = $2',
          [organizationId, requested.id],
        );
        expect(record.confirmed_by).toBe(adminActor.actor);
        await expect.poll(async () => {
          const operation = await admin.getOperation(requested.id);
          return { status: operation.status, error: operation.errorMessage };
        }, { timeout: 90_000, interval: 1000 }).toMatchObject({ status: 'succeeded' });
        const live = await read();
        expect(desiredTrafficConfigurationsMatch(after, live.desiredTraffic)).toBe(true);
        expect(effectiveTrafficMatches(after, live.effectiveTraffic)).toBe(true);
        const { rows } = await steps();
        expect(rows).toEqual([{ name: expect.stringMatching(/\/operations\//), state: 'succeeded' }]);
        console.info('Protected traffic worker verified', { serviceName, operationId: requested.id, providerOperation: rows[0].name, after });
      }

      await approveAndVerify(baseline, canary, false);
      await approveAndVerify(canary, baseline, true);
    } finally {
      await harness.close();
      const adminPool = createAdminConnection();
      try {
        const { rowCount } = await adminPool.query('SELECT 1 FROM pg_database WHERE datname = $1', [database]);
        expect(rowCount).toBe(0);
        console.info('Dropped smoke fixture database and verified its absence', database);
      } finally {
        await adminPool.end();
      }
    }
  } finally {
    vi.unstubAllEnvs();
  }
}
