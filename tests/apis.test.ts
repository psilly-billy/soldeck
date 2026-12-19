import { randomUUID } from 'node:crypto';
import { expect, test, vi } from 'vitest';
import { FakeBillingAdapter } from '../packages/gcp/src/fakes/gcp-billing';
import { FakeServiceUsageAdapter } from '../packages/gcp/src/fakes/gcp-service-usage';
import {
  parseDisableApiRequest, parseEnableApiRequest, ProjectApiError, projectApiLocks, SOLDECK_REQUIRED_APIS, type ProjectApiUsage,
} from '../packages/core/src/apis';
import { requiredGcpApis } from '../packages/core/src';
import { applications, billing, DEFAULT_ORGANIZATION_ID, projectApis } from '../packages/db/src';
import { createHarness } from './harness';

const actor = { actor: 'api-admin', organizationId: DEFAULT_ORGANIZATION_ID };
const projectId = 'service-usage-project';
const serviceName = 'translate.googleapis.com';
const input = { serviceName };
const targetInput = { projectId, displayName: 'Service Usage', defaultRegion: 'us-central1' };

test('validates service names, strict fields, exact disable confirmation and unique UUIDs', () => {
  const environmentId = randomUUID();
  const confirmation = { environmentId, confirmationText: 'Production' };
  expect(parseEnableApiRequest({ ...input, protectedEnvironmentConfirmations: [confirmation] }))
    .toEqual({ ...input, protectedEnvironmentConfirmations: [confirmation] });
  for (const invalid of [
    null, [], {}, { ...input, extra: true }, { serviceName: 'https://run.googleapis.com' },
    { serviceName: serviceName + '\n' },
    { ...input, protectedEnvironmentConfirmations: [{ ...confirmation, environmentId: 'bad' }] },
    { ...input, protectedEnvironmentConfirmations: [{ ...confirmation, confirmationText: '  ' }] },
    { ...input, protectedEnvironmentConfirmations: [{ ...confirmation, extra: true }] },
    { ...input, protectedEnvironmentConfirmations: [confirmation, { ...confirmation, environmentId: environmentId.toUpperCase() }] },
  ]) expect(() => parseEnableApiRequest(invalid)).toThrow(ProjectApiError);
  expect(() => parseDisableApiRequest({ ...input, serviceNameConfirmation: serviceName + ' ' })).toThrow(ProjectApiError);
  expect(parseDisableApiRequest({ ...input, serviceNameConfirmation: serviceName })).toEqual({ ...input, serviceNameConfirmation: serviceName });
});

test('scopes targets to the organization, has no role check, and asks before turning off an API Soldeck needs', async () => {
  const harness = await createHarness();
  try {
    const target = await harness.targets.register(targetInput);
    const outsider = randomUUID();
    await harness.pool.query("INSERT INTO organizations (id, name) VALUES ($1,'Other')", [outsider]);
    const port = new FakeServiceUsageAdapter();
    const disable = vi.spyOn(port, 'disableService');
    // Soldeck has no roles of its own: the signed-in account lists and enables.
    const service = projectApis(harness.pool, actor, port);
    await expect(service.list(target.id)).resolves.toMatchObject({ projectId, complete: true });
    await expect(service.enable(target.id, input)).resolves.toMatchObject({ status: 'succeeded' });
    await expect(projectApis(harness.pool, { ...actor, organizationId: outsider }, port).list(target.id))
      .rejects.toMatchObject({ code: 'not_found' });
    for (const requiredApi of Object.keys(SOLDECK_REQUIRED_APIS)) {
      const body = { serviceName: requiredApi, serviceNameConfirmation: requiredApi };
      await expect(service.disable(target.id, body)).rejects.toMatchObject({
        code: 'confirmation_required', status: 409,
        warnings: [{ code: 'api_in_use', message: expect.stringContaining(SOLDECK_REQUIRED_APIS[requiredApi]) }],
      });
    }
    expect(disable).not.toHaveBeenCalled();
    const iamApi = 'iam.googleapis.com';
    await expect(service.disable(target.id, { serviceName: iamApi, serviceNameConfirmation: iamApi, confirmOverrides: ['api_in_use'] }))
      .resolves.toMatchObject({ status: 'succeeded' });
    expect(disable).toHaveBeenCalledWith(projectId, iamApi);
    const audit = await harness.pool.query("SELECT details FROM audit_log WHERE action = 'gcp_api_disable_requested'");
    expect(audit.rows).toEqual([{ details: expect.objectContaining({ serviceName: iamApi, confirmedWarnings: ['api_in_use'] }) }]);
    // IAM Credentials is no longer an API Soldeck needs: it acts as the signed-in Google account itself.
    expect(SOLDECK_REQUIRED_APIS).not.toHaveProperty(['iamcredentials.googleapis.com']);
    await harness.targets.disconnect(target.id);
    await expect(service.list(target.id)).rejects.toMatchObject({ code: 'target_disconnected' });
  } finally { await harness.close(); }
});

test('Protected Environments in the project (any organization) are one warning; typed names still count', async () => {
  const harness = await createHarness();
  const { pool, targets } = harness;
  try {
    const original = await targets.register(targetInput);
    const apps = applications(pool, actor);
    const app = await apps.createApplication({ name: 'app' });
    const first = await apps.createEnvironment(app.id, { name: 'Production', cloudTargetId: original.id, protectionTier: 'protected' });
    await targets.disconnect(original.id);
    const target = await targets.register(targetInput);
    const second = await apps.createEnvironment(app.id, { name: 'Staging', cloudTargetId: target.id, protectionTier: 'protected' });
    const port = new FakeServiceUsageAdapter();
    const enable = vi.spyOn(port, 'enableService');
    const service = projectApis(pool, actor, port);
    const confirmations = [first, second].map(environment => ({ environmentId: environment.id, confirmationText: environment.name }));
    await expect(service.list(target.id)).resolves.toMatchObject({
      protectedEnvironments: expect.arrayContaining([first, second].map(({ id, name }) => ({ id, name }))),
    });
    for (const partial of [
      input,
      { ...input, protectedEnvironmentConfirmations: [confirmations[0]] },
      { ...input, protectedEnvironmentConfirmations: [{ ...confirmations[0], confirmationText: 'production' }, confirmations[1]] },
    ]) {
      await expect(service.enable(target.id, partial)).rejects.toMatchObject({
        code: 'confirmation_required', warnings: [expect.objectContaining({ code: 'protected_environment' })],
      });
    }
    await expect(service.enable(target.id, { ...input, protectedEnvironmentConfirmations: confirmations }))
      .resolves.toMatchObject({ status: 'succeeded' });
    await expect(service.enable(target.id, { ...input, confirmOverrides: ['protected_environment'] }))
      .resolves.toMatchObject({ status: 'succeeded' });
    const otherOrg = randomUUID();
    await pool.query("INSERT INTO organizations (id, name) VALUES ($1,'Other')", [otherOrg]);
    const alias = await harness.forOrganization(otherOrg).register(targetInput);
    const otherApps = applications(pool, { ...actor, organizationId: otherOrg });
    const otherApp = await otherApps.createApplication({ name: 'other' });
    const hidden = await otherApps.createEnvironment(otherApp.id, {
      name: 'Private alias', cloudTargetId: alias.id, protectionTier: 'protected',
    });
    const withHidden = { ...input, protectedEnvironmentConfirmations: [
      ...confirmations, { environmentId: hidden.id, confirmationText: hidden.name },
    ] };
    await expect(service.enable(target.id, withHidden)).rejects.toMatchObject({
      code: 'confirmation_required', warnings: [expect.objectContaining({ code: 'protected_environment' })],
    });
    await expect(service.enable(target.id, { ...withHidden, confirmOverrides: ['protected_environment'] }))
      .resolves.toMatchObject({ status: 'succeeded' });
    expect((await service.list(target.id)).protectedEnvironments).toHaveLength(2);
    expect(enable).toHaveBeenCalledTimes(3);
  } finally { await harness.close(); }
});

test('commits audit intent before dispatch and invalidates IAM and the billing cache of that project for accepted writes', async () => {
  const harness = await createHarness();
  const { pool, targets } = harness;
  try {
    const target = await targets.register(targetInput);
    const billedTarget = await targets.register({ ...targetInput, projectId: 'different-project' });
    const billingService = billing(pool, actor, new FakeBillingAdapter());
    await billingService.refresh(target.id);
    await billingService.refresh(billedTarget.id);
    await pool.query(`INSERT INTO target_capability_checks
      (organization_id, cloud_target_id, execution_principal, catalog_version, refresh_token, refresh_expires_at)
      VALUES ($1,$2,'test-principal',1,$3,now()+interval '1 minute')`,
    [actor.organizationId, target.id, randomUUID()]);
    const port = new FakeServiceUsageAdapter();
    const enable = vi.spyOn(port, 'enableService').mockImplementationOnce(async () => {
      const audit = await pool.query("SELECT action, outcome FROM audit_log WHERE action = 'gcp_api_enable_requested'");
      expect(audit.rows).toEqual([{ action: 'gcp_api_enable_requested', outcome: 'requested' }]);
      return { status: 'pending', operationName: 'operations/test' };
    });
    const service = projectApis(pool, actor, port);
    const result = await service.enable(target.id, input);
    expect(result).toMatchObject({ status: 'pending', serviceName, operationName: 'operations/test' });
    expect(enable).toHaveBeenCalledOnce();
    const iam = await pool.query('SELECT invalidated_at, refresh_token, refresh_expires_at FROM target_capability_checks');
    expect(iam.rows).toEqual([{ invalidated_at: expect.any(Date), refresh_token: null, refresh_expires_at: null }]);
    const snapshot = async (id: string) => (await pool.query(
      'SELECT observed_at, next_refresh_at, refresh_token, connection FROM billing_cost_snapshots WHERE cloud_target_id = $1', [id])).rows[0];
    expect(await snapshot(target.id)).toMatchObject({
      observed_at: null, next_refresh_at: null, refresh_token: null, connection: { stale: true },
    });
    // Another project's billing is left as it was.
    expect(await snapshot(billedTarget.id)).toMatchObject({ observed_at: expect.any(Date), connection: { stale: false } });
    await expect(billingService.refresh(target.id)).resolves.toMatchObject({ connection: { stale: false } });
    const audit = await pool.query("SELECT outcome, details FROM audit_log WHERE action = 'gcp_api_enable'");
    expect(audit.rows).toEqual([expect.objectContaining({ outcome: 'queued',
      details: expect.objectContaining({ correlationId: result.correlationId }),
    })]);
  } finally { await harness.close(); }
});

test('a refusal for Google\'s terms or for billing is recorded with its own code and plain sentence (Activity reads them)', async () => {
  const harness = await createHarness();
  const { pool, targets } = harness;
  try {
    const target = await targets.register(targetInput);
    const service = projectApis(pool, actor, new FakeServiceUsageAdapter(undefined, { newAccount: true }));
    const terms = await service.enable(target.id, { serviceName: 'serviceusage.googleapis.com' }).catch((error: unknown) => error);
    expect(terms).toMatchObject({ code: 'terms_not_accepted', details: { termsUrl: 'https://console.developers.google.com/terms/cloud' } });
    const billingRefusal = await service.enable(target.id, { serviceName: 'run.googleapis.com' }).catch((error: unknown) => error);
    expect(billingRefusal).toMatchObject({ code: 'billing_required' });
    await expect(service.enable(target.id, { serviceName: 'serviceusage.googleapis.com' })).resolves.toMatchObject({ status: 'succeeded' });
    const audit = await pool.query("SELECT outcome, details FROM audit_log WHERE action = 'gcp_api_enable' ORDER BY id");
    expect(audit.rows.map(row => [row.outcome, row.details.code ?? null, row.details.serviceName])).toEqual([
      ['failed', 'terms_not_accepted', 'serviceusage.googleapis.com'],
      ['failed', 'billing_required', 'run.googleapis.com'],
      ['succeeded', null, 'serviceusage.googleapis.com'],
    ]);
    expect(audit.rows[0].details).toMatchObject({
      errorMessage: (terms as Error).message, termsUrl: 'https://console.developers.google.com/terms/cloud',
    });
    expect(audit.rows[1].details.errorMessage).toMatch(/^Billing is turned off for service-usage-project/);
  } finally { await harness.close(); }
});

const none = { services: 0, jobs: 0 };
const idle: ProjectApiUsage = {
  workloads: none, scheduledJobs: 0, builtFromSource: none, registryImages: none, databases: 0, privateNetworkDatabases: 0,
  vpcEgress: none, vpcConnector: none, secrets: 0, buckets: 0, stateBucketInProject: false, hostsGithubWebhookReceiver: false,
};

test('warns for every API Soldeck itself calls, including everything the project verification requires', () => {
  for (const api of [...requiredGcpApis, 'iam.googleapis.com']) expect(SOLDECK_REQUIRED_APIS).toHaveProperty([api]);
  const locks = projectApiLocks(idle);
  expect(Object.keys(locks).sort()).toEqual(Object.keys(SOLDECK_REQUIRED_APIS).sort());
  expect(locks['run.googleapis.com']).toBe("Soldeck's connection check needs this API, so the check would fail without it.");
  for (const free of ['cloudbuild.googleapis.com', 'artifactregistry.googleapis.com', 'cloudscheduler.googleapis.com',
    'compute.googleapis.com', 'servicenetworking.googleapis.com', 'vpcaccess.googleapis.com', 'pubsub.googleapis.com']) {
    expect(locks).not.toHaveProperty([free]);
  }
});

test('warns for the APIs resources in the project depend on, with a specific reason', () => {
  const locks = projectApiLocks({
    ...idle,
    workloads: { services: 2, jobs: 1 }, scheduledJobs: 1, builtFromSource: { services: 1, jobs: 0 },
    registryImages: { services: 2, jobs: 0 }, databases: 1, privateNetworkDatabases: 1, vpcEgress: { services: 0, jobs: 1 },
    vpcConnector: { services: 1, jobs: 0 }, secrets: 3, buckets: 1, stateBucketInProject: true,
  });
  expect(locks).toMatchObject({
    'run.googleapis.com': 'Used by 2 services and 1 job in this project.',
    'cloudscheduler.googleapis.com': 'Runs the schedule of 1 job in this project.',
    'cloudbuild.googleapis.com': 'Soldeck builds 1 service in this project from source with Cloud Build.',
    'artifactregistry.googleapis.com': 'Holds the container images of 2 services in this project.',
    'sqladmin.googleapis.com': 'Used by 1 database in this project.',
    'servicenetworking.googleapis.com': 'Connects 1 database in this project to its private network.',
    'compute.googleapis.com': 'Hosts the private network of 1 database in this project. Carries the VPC traffic of 1 job in this project.',
    'vpcaccess.googleapis.com': 'Used by the VPC connector of 1 service in this project.',
    'secretmanager.googleapis.com': 'Used by 3 secrets in this project.',
    'storage.googleapis.com': "Soldeck stores this project's state in Cloud Storage. Used by 1 bucket in this project.",
  });
  expect(projectApiLocks({ ...idle, hostsGithubWebhookReceiver: true })).toMatchObject({
    'pubsub.googleapis.com': "Carries GitHub pushes from Soldeck's GitHub webhook receiver to Soldeck.",
    'run.googleapis.com': "Soldeck's GitHub webhook receiver runs on Cloud Run in this project.",
    'secretmanager.googleapis.com': "Holds the signing secret of Soldeck's GitHub webhook receiver.",
  });
});

test('asks before Disable on the server for an API a managed or existing resource in the project uses', async () => {
  const harness = await createHarness();
  const { pool, targets } = harness;
  vi.stubEnv('SOLDECK_GITHUB_WEBHOOK_PROJECT', '');
  try {
    const target = await targets.register(targetInput);
    const apps = applications(pool, actor);
    const app = await apps.createApplication({ name: 'api locks' });
    const environment = await apps.createEnvironment(app.id, { name: 'dev', cloudTargetId: target.id, protectionTier: 'standard' });
    const insert = (type: string, name: string, spec: object, status = 'healthy', applied: object | null = spec) => pool.query(
      `INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, compute_driver, spec, applied_spec, status)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [actor.organizationId, environment.id, type, name, type === 'service' || type === 'job' ? 'cloud_run' : null, spec, applied, status]);
    await insert('job', 'nightly', { name: 'nightly', schedule: '0 2 * * *' });
    // Destroyed (healthy, nothing applied) and never-created (failed) resources use nothing.
    await insert('database', 'gone-db', { name: 'gone-db' }, 'healthy', null);
    await insert('database', 'broken-db', { name: 'broken-db' }, 'failed', null);
    await pool.query(`INSERT INTO external_resources (organization_id, cloud_target_id, resource_type, native_name, region, metadata)
      VALUES ($1, $2, 'service', 'legacy-api', 'us-central1', $3), ($1, $2, 'secret', 'legacy-key', 'global', '{}')`,
    [actor.organizationId, target.id, { images: [`europe-west1-docker.pkg.dev/${projectId}/apps/legacy@sha256:abc`] }]);

    const port = new FakeServiceUsageAdapter();
    const disable = vi.spyOn(port, 'disableService');
    const service = projectApis(pool, actor, port);
    const { locks } = await service.list(target.id);
    expect(locks).toMatchObject({
      'run.googleapis.com': 'Used by 1 service and 1 job in this project.',
      'cloudscheduler.googleapis.com': 'Runs the schedule of 1 job in this project.',
      'artifactregistry.googleapis.com': 'Holds the container images of 1 service in this project.',
      'secretmanager.googleapis.com': 'Used by 1 secret in this project.',
    });
    expect(locks['sqladmin.googleapis.com']).toBe("Soldeck's connection check needs this API, so the check would fail without it.");
    expect(locks).not.toHaveProperty(['servicenetworking.googleapis.com']);
    expect(locks).not.toHaveProperty(['pubsub.googleapis.com']);

    for (const api of ['cloudscheduler.googleapis.com', 'artifactregistry.googleapis.com']) {
      await expect(service.disable(target.id, { serviceName: api, serviceNameConfirmation: api })).rejects.toMatchObject({
        code: 'confirmation_required', status: 409,
        warnings: [{ code: 'api_in_use', message: `${locks[api]} Turning off ${api} can stop it working.` }],
      });
    }
    expect(disable).not.toHaveBeenCalled();
    const audits = await pool.query("SELECT 1 FROM audit_log WHERE action LIKE 'gcp_api_disable%'");
    expect(audits.rowCount).toBe(0);
    // Confirmed: turned off, and the accepted warning is recorded.
    await expect(service.disable(target.id, { serviceName: 'cloudscheduler.googleapis.com',
      serviceNameConfirmation: 'cloudscheduler.googleapis.com', confirmOverrides: ['api_in_use'] })).resolves.toMatchObject({ status: 'succeeded' });
    expect(disable).toHaveBeenCalledWith(projectId, 'cloudscheduler.googleapis.com');

    // An API nothing uses can still be disabled.
    await expect(service.disable(target.id, { serviceName: 'translate.googleapis.com', serviceNameConfirmation: 'translate.googleapis.com' }))
      .resolves.toMatchObject({ status: 'succeeded' });
    expect(disable).toHaveBeenCalledWith(projectId, 'translate.googleapis.com');

    // The webhook receiver's project keeps the receiver's APIs.
    vi.stubEnv('SOLDECK_GITHUB_WEBHOOK_PROJECT', projectId);
    await expect(service.disable(target.id, { serviceName: 'pubsub.googleapis.com', serviceNameConfirmation: 'pubsub.googleapis.com' }))
      .rejects.toMatchObject({ code: 'confirmation_required', warnings: [expect.objectContaining({ code: 'api_in_use' })] });
  } finally {
    vi.unstubAllEnvs();
    await harness.close();
  }
});
