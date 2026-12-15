// Setting a Managed Secret's value: Google holds the value from the moment it is written, so Soldeck
// records it at once and asks for no change that would have nothing to do; a refusal from Google
// reaches the user with Google's reason; and a value of the largest size Secret Manager takes fits
// through the API.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { managedExtrasRoute } from '../apps/web/src/managed-extras-api';
import { GcpDay2OperationsAdapter } from '../packages/gcp/src/gcp-day2-operations-adapter';
import { FakeSecretValueAdapter } from '../packages/core/src/fakes/managed-extras';
import { FakeOpenTofuExecutionAdapter } from '../packages/core/src/fakes/managed-resources';
import type { SecretValuePort } from '../packages/core/src/managed-extras';
import type { OpenTofuEnvironment, PlannedResource } from '../packages/core/src/managed-resources';
import { applications } from '../packages/db/src/applications';
import { DEFAULT_ORGANIZATION_ID } from '../packages/db/src/index';
import { managedExtras } from '../packages/db/src/managed-extras';
import { ensureStructuralQueue, managedResources, runStructuralWorker } from '../packages/db/src/managed-resources';
import { approvalOf } from './change-approval';
import { createHarness } from './harness';

const ORG = DEFAULT_ORGANIZATION_ID;

/** Keeps what each plan was asked to plan. */
class RecordingTofu extends FakeOpenTofuExecutionAdapter {
  readonly planned: PlannedResource[][] = [];
  override async planEnvironment(environment: OpenTofuEnvironment, resources: readonly PlannedResource[]) {
    this.planned.push([...resources]);
    return super.planEnvironment(environment, resources);
  }
}
const actor = { actor: 'person@example.test', organizationId: ORG } as const;
const plaintext = 'plaintext-' + randomUUID();

/**
 * Secret Manager as the web app reaches it: the real adapter and token provider, with `fetch`
 * answering what Google answers. The bodies are Google's own answers to
 * `POST .../secrets/{secret}:addVersion` (google.rpc.Status with an ErrorInfo detail).
 */
function secretManager(answer: (url: string) => { status: number; body: unknown }) {
  const calls: string[] = [];
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    const { status, body } = answer(url);
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  return { port: new GcpDay2OperationsAdapter({ accessToken: 'test-token', fetchImpl }) as SecretValuePort, calls };
}

const googleAnswers = {
  // The signed-in account lacks secretmanager.versions.add on the secret.
  permissionDenied: (project: string, secret: string) => ({ status: 403, body: { error: {
    code: 403, status: 'PERMISSION_DENIED',
    message: `Permission 'secretmanager.versions.add' denied for resource 'projects/${project}/secrets/${secret}' (or it may not exist).`,
    details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'IAM_PERMISSION_DENIED', domain: 'secretmanager.googleapis.com',
      metadata: { resource: `projects/${project}/secrets/${secret}`, permission: 'secretmanager.versions.add' } }],
  } } }),
  // The Secret Manager API is turned off in the project.
  serviceDisabled: (project: string) => ({ status: 403, body: { error: {
    code: 403, status: 'PERMISSION_DENIED',
    message: `Secret Manager API has not been used in project ${project} before or it is disabled. Enable it by visiting `
      + `https://console.developers.google.com/apis/api/secretmanager.googleapis.com/overview?project=${project} then retry. `
      + 'If you enabled this API recently, wait a few minutes for the action to propagate to our systems and retry.',
    details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'SERVICE_DISABLED', domain: 'googleapis.com',
      metadata: { service: 'secretmanager.googleapis.com', serviceTitle: 'Secret Manager API', consumer: `projects/${project}` } }],
  } } }),
  // The project's per-minute write quota of Secret Manager is used up.
  rateLimited: () => ({ status: 429, body: { error: {
    code: 429, status: 'RESOURCE_EXHAUSTED',
    message: "Quota exceeded for quota metric 'Write requests' and limit 'Write requests per minute' of service "
      + "'secretmanager.googleapis.com' for consumer 'project_number:123456789012'.",
    details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'RATE_LIMIT_EXCEEDED', domain: 'googleapis.com',
      metadata: { service: 'secretmanager.googleapis.com', quota_metric: 'secretmanager.googleapis.com/write_requests',
        quota_limit: 'WriteRequestsPerMinutePerProject', consumer: 'projects/123456789012' } }],
  } } }),
  // A version written: Google answers the SecretVersion.
  written: (project: string, secret: string, version: number) => ({ status: 200, body: {
    name: `projects/123456789012/secrets/${secret}/versions/${version}`, createTime: '2026-12-15T10:00:00.000000Z',
    state: 'ENABLED', replicationStatus: { automatic: {} }, etag: `"16${project.length}abc"`,
  } }),
};

function json(body: unknown) {
  return new Request('http://localhost', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
}
const context = (id: string) => ({ params: Promise.resolve({ id }) });

describe('setting a Managed Secret value', () => {
  let harness: Awaited<ReturnType<typeof createHarness>>;
  const tofu = new RecordingTofu();
  const values = new FakeSecretValueAdapter();
  const service = () => managedResources(harness.pool, harness.boss, actor);
  const extras = (port: SecretValuePort = values) => managedExtras(harness.pool, harness.boss, actor, port);

  async function environment(name: string, options: { protectionTier?: 'standard' | 'protected'; reviewChanges?: boolean } = {}) {
    const target = await harness.targets.register({ projectId: `secret-${name}`, displayName: name, defaultRegion: 'us-central1' });
    const created = await applications(harness.pool, ORG).createProjectEnvironment(target.id, {
      name, protectionTier: options.protectionTier ?? 'standard', ...(options.reviewChanges === undefined ? {} : { reviewChanges: options.reviewChanges }),
    // Reviewing off for a new environment is asked, as in Settings.
    }, new Set(options.reviewChanges === false ? ['review_changes_off'] : []));
    return { ...created, projectId: target.projectId };
  }
  async function settled(changeId: string) {
    await expect.poll(async () => {
      const status = (await service().getChange(changeId)).status;
      return ['planning', 'applying'].includes(status) ? 'busy' : 'settled';
    }, { timeout: 15000, interval: 100 }).toBe('settled');
    return service().getChange(changeId);
  }
  /** Applies a change, approving it first when the environment reviews it. */
  async function applied(changeId: string, environmentName?: string) {
    let change = await settled(changeId);
    if (change.status === 'awaiting_confirmation') {
      await service().confirmChange(changeId, await approvalOf(service(), changeId, environmentName));
      change = await settled(changeId);
    }
    expect(change.status).toBe('succeeded');
  }
  async function row(id: string) {
    const { rows: [found] } = await harness.pool.query(`SELECT spec, applied_spec AS "appliedSpec", status FROM managed_resources WHERE id = $1`, [id]);
    return found as { spec: Record<string, unknown>; appliedSpec: Record<string, unknown> | null; status: string };
  }
  const changeCount = async (environmentId: string) => (await service().listChangesForEnvironment(environmentId)).length;
  async function provisionedSecret(environmentId: string, name: string, boundWorkloads: string[] = [], environmentName?: string) {
    const created = await extras().upsertSecret(environmentId, { name, boundWorkloads });
    await applied(created.change!.id, environmentName);
    return created.resource;
  }

  beforeAll(async () => {
    harness = await createHarness();
    await ensureStructuralQueue(harness.boss);
    await runStructuralWorker(harness.pool, harness.boss, tofu);
  }, 60_000);
  afterAll(async () => { await harness?.close(); });

  describe('for a secret no service or job uses yet', () => {
    it('records the value at once and leaves no change waiting, in an environment that reviews its changes', async () => {
      const env = await environment('unbound-review', { reviewChanges: true });
      const secret = await provisionedSecret(env.id, 'api-token');
      const changes = await changeCount(env.id);
      const written = await extras().upsertSecret(env.id, { name: 'api-token', boundWorkloads: [], value: plaintext },
        new Set(['runs_before_review']));
      const version = values.versions.at(-1)!;
      expect(version).toMatchObject({ value: plaintext, target: { name: 'api-token', projectId: env.projectId } });
      expect(written.change).toBeNull();
      expect(await changeCount(env.id)).toBe(changes);
      // What Google holds is what Soldeck applied: there is nothing a discard could take back.
      const metadata = { name: 'api-token', boundWorkloads: [], hasValue: true, version: version.version };
      expect(await row(secret.id)).toEqual({ spec: metadata, appliedSpec: metadata, status: 'healthy' });
      // The environment is free: the next request is not refused for a change in progress.
      const next = await extras().upsertSecret(env.id, { name: 'other-token', boundWorkloads: [] });
      expect(next.change).not.toBeNull();
      // Activity records the write, without the value.
      const { rows: audits } = await harness.pool.query(`SELECT actor, outcome, details FROM audit_log
        WHERE environment_id = $1 AND action = 'secret_value_set'`, [env.id]);
      expect(audits).toEqual([{ actor: actor.actor, outcome: 'succeeded', details: {
        resourceId: secret.id, name: 'api-token', version: version.version, acceptedOverrides: ['runs_before_review'],
      } }]);
      const { rows: everything } = await harness.pool.query(`SELECT * FROM audit_log WHERE environment_id = $1`, [env.id]);
      expect(JSON.stringify(everything)).not.toContain(plaintext);
    }, 30000);

    it('says in a Protected environment that the value is written right away, with no change to review', async () => {
      const env = await environment('unbound-protected', { protectionTier: 'protected' });
      await provisionedSecret(env.id, 'api-token', [], env.name);
      const before = values.versions.length;
      await expect(extras().upsertSecret(env.id, { name: 'api-token', boundWorkloads: [], value: plaintext }))
        .rejects.toMatchObject({ warnings: [{ code: 'protected_environment', message: `${env.name} is a protected environment. `
          + 'This writes a new value for the secret api-token to Google Cloud right away. No service or job uses the secret yet, so no change follows it.' }] });
      expect(values.versions).toHaveLength(before);
      const written = await extras().upsertSecret(env.id, { name: 'api-token', boundWorkloads: [], value: plaintext },
        new Set(['protected_environment']));
      expect(written.change).toBeNull();
      expect(values.versions).toHaveLength(before + 1);
    }, 30000);

    it('counts a bound name that is no applied service or job as unused, and the value reaches it when it is created', async () => {
      const env = await environment('bound-later', { reviewChanges: false });
      const secret = await provisionedSecret(env.id, 'api-token', ['checkout']);
      const written = await extras().upsertSecret(env.id, { name: 'api-token', boundWorkloads: ['checkout'], value: plaintext });
      expect(written.change).toBeNull();
      const version = values.versions.at(-1)!.version;
      const created = await service().upsertService(env.id, {
        name: 'checkout', port: 8080, cpuPreset: '1', memoryPreset: '512Mi', minInstances: 0, maxInstances: 3, ingress: 'private',
      });
      await applied(created.change.id);
      // The service's change planned the secret as applied: with its value and version, so it is mounted.
      const planned = tofu.planned.at(-1)!.find(resource => resource.id === secret.id);
      expect(planned?.spec).toMatchObject({ hasValue: true, version });
    }, 30000);
  });

  describe('for a secret a service uses', () => {
    it('still prepares the change that gives the service the new version', async () => {
      const env = await environment('bound', { reviewChanges: false });
      const created = await service().upsertService(env.id, {
        name: 'checkout', port: 8080, cpuPreset: '1', memoryPreset: '512Mi', minInstances: 0, maxInstances: 3, ingress: 'private',
      });
      await applied(created.change.id);
      const secret = await provisionedSecret(env.id, 'api-token', ['checkout']);
      const written = await extras().upsertSecret(env.id, { name: 'api-token', boundWorkloads: ['checkout'], value: plaintext });
      expect(written.change).not.toBeNull();
      await applied(written.change!.id);
      const version = values.versions.at(-1)!.version;
      expect(await row(secret.id)).toMatchObject({ appliedSpec: { hasValue: true, version } });
    }, 30000);

    it('keeps that Google holds a value when the change for a bound service is discarded', async () => {
      const env = await environment('bound-discard', { reviewChanges: true });
      const created = await service().upsertService(env.id, {
        name: 'checkout', port: 8080, cpuPreset: '1', memoryPreset: '512Mi', minInstances: 0, maxInstances: 3, ingress: 'private',
      });
      await applied(created.change.id);
      const secret = await provisionedSecret(env.id, 'api-token', ['checkout']);
      const written = await extras().upsertSecret(env.id, { name: 'api-token', boundWorkloads: ['checkout'], value: plaintext },
        new Set(['runs_before_review']));
      const waiting = await settled(written.change!.id);
      expect(waiting.status).toBe('awaiting_confirmation');
      await service().discardChange(waiting.id, await approvalOf(service(), waiting.id));
      const version = values.versions.at(-1)!.version;
      // The value stays recorded; the service keeps running what was applied until the next change of this secret.
      expect(await row(secret.id)).toEqual({
        spec: { name: 'api-token', boundWorkloads: ['checkout'], hasValue: true, version },
        appliedSpec: { name: 'api-token', boundWorkloads: ['checkout'], hasValue: false },
        status: 'healthy',
      });
    }, 30000);

    it('takes back a binding but keeps the value when a change that did both is discarded', async () => {
      const env = await environment('rebind-discard', { reviewChanges: true });
      const created = await service().upsertService(env.id, {
        name: 'checkout', port: 8080, cpuPreset: '1', memoryPreset: '512Mi', minInstances: 0, maxInstances: 3, ingress: 'private',
      });
      await applied(created.change.id);
      const secret = await provisionedSecret(env.id, 'api-token');
      const written = await extras().upsertSecret(env.id, { name: 'api-token', boundWorkloads: ['checkout'], value: plaintext },
        new Set(['runs_before_review']));
      const waiting = await settled(written.change!.id);
      await service().discardChange(waiting.id, await approvalOf(service(), waiting.id));
      const version = values.versions.at(-1)!.version;
      expect((await row(secret.id)).spec).toEqual({ name: 'api-token', boundWorkloads: [], hasValue: true, version });
    }, 30000);

    it('prepares a change when the same request also changes the bindings', async () => {
      const env = await environment('rebind', { reviewChanges: false });
      const created = await service().upsertService(env.id, {
        name: 'checkout', port: 8080, cpuPreset: '1', memoryPreset: '512Mi', minInstances: 0, maxInstances: 3, ingress: 'private',
      });
      await applied(created.change.id);
      await provisionedSecret(env.id, 'api-token');
      const written = await extras().upsertSecret(env.id, { name: 'api-token', boundWorkloads: ['checkout'], value: plaintext });
      expect(written.change).not.toBeNull();
      await applied(written.change!.id);
    }, 30000);
  });

  describe('while a failed database password change still has to clean up the Secret', () => {
    /** A failed password change whose candidate value in `secretName` is still to be cleaned up. */
    async function pendingCleanup(environmentId: string, projectId: string, secretName: string) {
      const { rows: [{ cloudTargetId }] } = await harness.pool.query<{ cloudTargetId: string }>(
        'SELECT cloud_target_id AS "cloudTargetId" FROM environments WHERE id = $1', [environmentId]);
      await harness.pool.query(`INSERT INTO database_admin_mutations (organization_id, id, database_id, cloud_target_id,
          project_id, instance_name, region, kind, object_name, requested_by, requested_role, status, stage,
          destination_secret_id, cleanup_state, recovery_evidence)
        VALUES ($1, $2, $3, $4, $5, $6, 'us-central1', 'user_password_rotate', 'app', 'person', 'owner', 'failed', 'complete',
          $7, 'pending', jsonb_build_object('destinationCandidateCleanup', jsonb_build_object('eligible', true)))`,
      [ORG, randomUUID(), randomUUID(), cloudTargetId, projectId, `elsewhere-${randomUUID().slice(0, 8)}`, secretName]);
    }

    it('writes no value and queues no change, with or without a change after it', async () => {
      const env = await environment('cleanup', { reviewChanges: false });
      const secret = await provisionedSecret(env.id, 'db-password');
      await pendingCleanup(env.id, env.projectId, 'db-password');
      const before = values.versions.length;
      const changes = await changeCount(env.id);
      const message = 'A database password candidate cleanup for this Secret is in progress; retry once cleanup completes.';
      // Nothing uses the secret: the value would be recorded with no change.
      await expect(extras().upsertSecret(env.id, { name: 'db-password', boundWorkloads: [], value: plaintext })).rejects.toThrow(message);
      // A binding edit goes through a change.
      await expect(extras().upsertSecret(env.id, { name: 'db-password', boundWorkloads: ['checkout'] })).rejects.toThrow(message);
      expect(values.versions).toHaveLength(before);
      expect(await changeCount(env.id)).toBe(changes);
      expect((await row(secret.id)).spec).toEqual({ name: 'db-password', boundWorkloads: [], hasValue: false });
    }, 30000);

    it('writes no value when a service uses the Secret and the change is refused', async () => {
      const env = await environment('cleanup-bound', { reviewChanges: false });
      const created = await service().upsertService(env.id, {
        name: 'checkout', port: 8080, cpuPreset: '1', memoryPreset: '512Mi', minInstances: 0, maxInstances: 3, ingress: 'private',
      });
      await applied(created.change.id);
      const secret = await provisionedSecret(env.id, 'db-password', ['checkout']);
      await pendingCleanup(env.id, env.projectId, 'db-password');
      const before = values.versions.length;
      const changes = await changeCount(env.id);
      // A value for a secret a service uses goes through a change, which the cleanup refuses: Google must hold nothing new.
      await expect(extras().upsertSecret(env.id, { name: 'db-password', boundWorkloads: ['checkout'], value: plaintext }))
        .rejects.toThrow('A database password candidate cleanup for this Secret is in progress');
      expect(values.versions).toHaveLength(before);
      expect(await changeCount(env.id)).toBe(changes);
      expect((await row(secret.id)).spec).toEqual({ name: 'db-password', boundWorkloads: ['checkout'], hasValue: false });
    }, 30000);
  });

  describe("when Google refuses the write", () => {
    it.each([
      ['the account lacks the permission', (project: string) => googleAnswers.permissionDenied(project, 'api-token'), 403,
        { code: 'gcp_permission_denied', permission: 'secretmanager.versions.add', error: expect.stringContaining('secretmanager.versions.add') }],
      ['the Secret Manager API is off', (project: string) => googleAnswers.serviceDisabled(project), 403,
        { code: 'gcp_permission_denied', error: expect.stringContaining('Secret Manager API') }],
      ['the write quota is used up', () => googleAnswers.rateLimited(), 429,
        { code: 'gcp_rate_limited', error: expect.stringMatching(/Write requests per minute[\s\S]*Wait a minute, then try again\./) }],
    ])('answers with Google\'s reason when %s, and records nothing', async (_case, answer, status, body) => {
      const env = await environment(`refused-${status}-${randomUUID().slice(0, 4)}`, { reviewChanges: false });
      const secret = await provisionedSecret(env.id, 'api-token');
      const changes = await changeCount(env.id);
      const google = secretManager(() => answer(env.projectId));
      const response = await managedExtrasRoute('secret', async () => extras(google.port))
        .POST(json({ name: 'api-token', boundWorkloads: [], value: plaintext }), context(env.id));
      expect(google.calls).toEqual([`https://secretmanager.googleapis.com/v1/projects/${env.projectId}/secrets/api-token:addVersion`]);
      expect(response.status).toBe(status);
      const answered = await response.json();
      expect(answered).toMatchObject(body);
      expect(JSON.stringify(answered)).not.toContain(plaintext);
      expect(await row(secret.id)).toMatchObject({ spec: { hasValue: false }, appliedSpec: { hasValue: false }, status: 'healthy' });
      expect(await changeCount(env.id)).toBe(changes);
    }, 30000);

    it('says it cannot tell whether the value was written when Google does not answer, and a new Set value repairs it', async () => {
      const env = await environment('unanswered', { reviewChanges: false });
      const secret = await provisionedSecret(env.id, 'api-token');
      // The connection is lost after the request left (what fetch throws when the answer never comes).
      const lost = new GcpDay2OperationsAdapter({ accessToken: 'test-token',
        fetchImpl: (async () => { throw new TypeError('fetch failed'); }) as typeof fetch }) as SecretValuePort;
      const response = await managedExtrasRoute('secret', async () => extras(lost))
        .POST(json({ name: 'api-token', boundWorkloads: [], value: plaintext }), context(env.id));
      expect(response.status).toBe(502);
      const answered = await response.json() as { error: string };
      expect(answered.error).toBe('Google Cloud did not answer this request, so Soldeck cannot tell whether it was carried out. '
        + 'Check in Google Cloud before you try again.');
      expect(answered.error).not.toMatch(/could not be sent/);
      expect(JSON.stringify(answered)).not.toContain(plaintext);
      // Setting the value again writes a new version and records it.
      const google = secretManager(() => googleAnswers.written(env.projectId, 'api-token', 2));
      expect((await managedExtrasRoute('secret', async () => extras(google.port))
        .POST(json({ name: 'api-token', boundWorkloads: [], value: plaintext }), context(env.id))).status).toBe(202);
      expect(await row(secret.id)).toMatchObject({ spec: { hasValue: true, version: '2' } });
    }, 30000);

    it('reads the version from what Google answers when the write succeeds', async () => {
      const env = await environment('written', { reviewChanges: false });
      const secret = await provisionedSecret(env.id, 'api-token');
      const google = secretManager(() => googleAnswers.written(env.projectId, 'api-token', 7));
      const response = await managedExtrasRoute('secret', async () => extras(google.port))
        .POST(json({ name: 'api-token', boundWorkloads: [], value: plaintext }), context(env.id));
      expect(response.status).toBe(202);
      expect(await row(secret.id)).toMatchObject({ spec: { hasValue: true, version: '7' }, appliedSpec: { hasValue: true, version: '7' } });
    }, 30000);
  });
});
