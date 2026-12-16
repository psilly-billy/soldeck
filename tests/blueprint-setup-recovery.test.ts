/**
 * A Blueprint's database setup when things go wrong (docs/blueprints.md, "When the setup cannot
 * finish"): the launch's image never deploys before the setup has made the database, the user and
 * the secrets, on every path; one environment that waits for a decision never stops the others; a
 * value you set by hand is kept; "Try setup again" requests a failed or discarded follow-up change
 * again with its image; tries end after a limit; a stopped try leaves no billed secret version.
 *
 * The Cloud SQL and Secret Manager fake answers as Google did in a real project
 * (packages/gcp/src/fakes/gcp-database-admin.ts); `versions.destroy` as Secret Manager documents it
 * (the payload is gone, the version is no longer billed).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ActorContext } from '../packages/core/src/actor';
import type { DatabaseAdminMutationInput, DatabaseTarget } from '../packages/core/src/database-admin';
import { FakeOpenTofuExecutionAdapter } from '../packages/core/src/fakes/managed-resources';
import { FakeDatabaseAdminAdapter } from '../packages/gcp/src/fakes/gcp-database-admin';
import { FakeImageRegistry } from '../packages/gcp/src/fakes/image-registry';
import { applications, DEFAULT_ORGANIZATION_ID, managedExtras, managedResources, runStructuralWorker } from '../packages/db/src/index';
import { recordInstallConflict } from '../packages/db/src/install-identity';
import { runBlueprintSetups, runBlueprintSetupWorker } from '../packages/db/src/internal/blueprint-setup';
import { BLUEPRINT_SETUP_MAX_TRIES, pendingBlueprintSetups } from '../packages/db/src/internal/blueprint-setup-records';
import { createHarness } from './harness';
import { WAIT_TIME_MS } from './wait-time';

class RecordingDatabaseAdmin extends FakeDatabaseAdminAdapter {
  readonly mutations: DatabaseAdminMutationInput[] = [];
  readonly written: { secretId: string; version: string }[] = [];
  readonly refuseNextWrite = new Set<string>();
  state = 'RUNNABLE';
  override async details(t: DatabaseTarget) { return { ...await super.details(t), state: this.state }; }
  override async submitMutation(t: DatabaseTarget, mutation: DatabaseAdminMutationInput) {
    this.mutations.push({ ...mutation, ...('password' in mutation ? { password: '[test]' } : {}) } as DatabaseAdminMutationInput);
    return super.submitMutation(t, mutation);
  }
  override async publishDestinationPassword(t: DatabaseTarget, secretId: string, password: string, confirmation?: unknown,
    options?: { createMissing?: boolean }) {
    if (this.refuseNextWrite.delete(secretId)) throw Object.assign(new Error('Permission denied on the secret.'), { name: 'GcpApiError' });
    const reference = await super.publishDestinationPassword(t, secretId, password, confirmation, options);
    this.written.push({ secretId, version: reference.secretVersion });
    return reference;
  }
}

describe('a Blueprint database setup that cannot finish at once', () => {
  let harness: Awaited<ReturnType<typeof createHarness>>;
  const actor: ActorContext = { organizationId: DEFAULT_ORGANIZATION_ID, actor: 'you@example.com', googleEmail: 'you@example.com' };
  const registry = new FakeImageRegistry({ anyImage: true });
  const tofu = new FakeOpenTofuExecutionAdapter();

  beforeAll(async () => {
    harness = await createHarness();
    await runStructuralWorker(harness.pool, harness.boss, tofu);
  });
  afterAll(async () => { vi.restoreAllMocks(); await harness?.close(); });

  async function environment(name: string) {
    const target = await harness.targets.register({ projectId: 'bp-recover-' + name, displayName: name, defaultRegion: 'us-central1' });
    const workspace = applications(harness.pool, actor);
    const app = await workspace.createApplication({ name });
    const env = await workspace.createEnvironment(app.id, { name, protectionTier: 'standard', cloudTargetId: target.id, reviewChanges: false },
      new Set(['review_changes_off']));
    return { ...env, projectId: 'bp-recover-' + name };
  }
  const store = () => managedResources(harness.pool, harness.boss, actor, { imageResolver: registry.resolver() });
  const status = (id: string) => store().getChange(id).then(change => change.status);
  const changes = async (environmentId: string) => (await harness.pool.query<{ id: string; status: string; github_deploy: Record<string, unknown> | null }>(
    'SELECT id, status, github_deploy FROM structural_changes WHERE environment_id = $1 ORDER BY created_at', [environmentId])).rows;
  const deployments = async (environmentId: string) =>
    (await harness.pool.query<{ image: string }>('SELECT image FROM deployments WHERE environment_id = $1', [environmentId])).rows;
  const row = async (environmentId: string, name: string) => (await harness.pool.query<{ id: string; spec: Record<string, unknown>;
    applied_spec: Record<string, unknown> | null; status: string }>(
    'SELECT id, spec, applied_spec, status FROM managed_resources WHERE environment_id = $1 AND name = $2', [environmentId, name])).rows[0]!;
  const audits = async (environmentId: string, action: string) => (await harness.pool.query<{ details: Record<string, unknown> }>(
    'SELECT details FROM audit_log WHERE environment_id = $1 AND action = $2 ORDER BY id', [environmentId, action])).rows.map(entry => entry.details);
  const launch = async (environmentId: string, blueprintId: string, stackPrefix: string) => store().launchBlueprint(environmentId,
    { blueprintId, params: { stackPrefix }, requestId: crypto.randomUUID(), confirmOverrides: ['high_cost'] });
  const settled = async (environmentId: string) => {
    for (const change of await changes(environmentId)) {
      await expect.poll(() => status(change.id), { timeout: WAIT_TIME_MS }).toMatch(/^(succeeded|failed|discarded)$/);
    }
  };
  const setupState = async (environmentId: string) => (await store().blueprintSetups(environmentId)).setups[0]!;

  it('a failed launch saved again service-first deploys no image until the setup has connected the service', async () => {
    const env = await environment('retry');
    const port = new RecordingDatabaseAdmin();
    const apply = vi.spyOn(tofu, 'applyEnvironment').mockRejectedValueOnce(new Error('Cloud SQL refused the instance.'));
    const launched = await launch(env.id, 'self-hosted-analytics', 'stats');
    await expect.poll(() => status(launched.change.id), { timeout: WAIT_TIME_MS }).toBe('failed');
    apply.mockRestore();
    expect((await setupState(env.id)).state).toBe('waiting_for_launch');
    // "Save the change again" on the main service: it applies alone, the database is still not made.
    const again = await store().upsertService(env.id, (await row(env.id, 'stats-analytics')).spec);
    expect(again.change.firstImage).toBeNull();
    await expect.poll(() => status(again.change.id), { timeout: WAIT_TIME_MS }).toBe('succeeded');
    expect(await deployments(env.id)).toEqual([]);
    // The preview of that change said so.
    expect((await store().getChange(again.change.id)).planOutput).toContain('applying this change deploys no image');
    // The launch keeps its image, waiting for the setup.
    expect((await changes(env.id))[0]!.github_deploy).not.toHaveProperty('ended');
    // Each remaining member saved again; the setup then follows and deploys the image.
    for (const name of ['stats-db', 'stats-database-url', 'stats-app-secret']) {
      const member = await row(env.id, name);
      const saved = name === 'stats-db'
        ? await managedExtras(harness.pool, harness.boss, actor).upsertDatabase(env.id, member.spec)
        : await managedExtras(harness.pool, harness.boss, actor).upsertSecret(env.id, member.spec);
      await expect.poll(() => status(saved.change!.id), { timeout: WAIT_TIME_MS }).toBe('succeeded');
      expect(await deployments(env.id)).toEqual([]);
    }
    expect((await setupState(env.id)).state).toBe('pending');
    await runBlueprintSetups(harness.pool, harness.boss, port);
    await settled(env.id);
    expect(await deployments(env.id)).toEqual([{ image: expect.stringMatching(/^docker\.io\/umamisoftware\/umami@sha256:/) }]);
    expect((await setupState(env.id)).state).toBe('done');
  });

  it('changing a setting of the main service while the setup waits keeps the image for the setup', async () => {
    const env = await environment('edit');
    const port = new RecordingDatabaseAdmin();
    const launched = await launch(env.id, 'n8n-automation', 'flow');
    await expect.poll(() => status(launched.change.id), { timeout: WAIT_TIME_MS }).toBe('succeeded');
    const edited = await store().upsertService(env.id, { ...(await row(env.id, 'flow-n8n')).spec, maxInstances: 2 });
    await expect.poll(() => status(edited.change.id), { timeout: WAIT_TIME_MS }).toBe('succeeded');
    expect(await deployments(env.id)).toEqual([]);
    expect((await changes(env.id))[0]!.github_deploy).not.toHaveProperty('ended');
    expect(await setupState(env.id)).toMatchObject({ state: 'pending', imageWaiting: true });
    await runBlueprintSetups(harness.pool, harness.boss, port);
    await settled(env.id);
    expect(await deployments(env.id)).toEqual([{ image: expect.stringMatching(/^docker\.io\/n8nio\/n8n@sha256:/) }]);
    // The setting the user changed stays.
    expect((await row(env.id, 'flow-n8n')).applied_spec).toMatchObject({ maxInstances: 2 });
  });

  it('a value you set on one secret is kept, and the setup goes on with the rest', async () => {
    const env = await environment('byhand');
    const port = new RecordingDatabaseAdmin();
    const launched = await launch(env.id, 'n8n-automation', 'own');
    await expect.poll(() => status(launched.change.id), { timeout: WAIT_TIME_MS }).toBe('succeeded');
    // As "Set value" records it once its change is applied (the encryption key of an older n8n).
    await harness.pool.query(`UPDATE managed_resources SET spec = spec || '{"hasValue":true,"version":"3"}'::jsonb,
      applied_spec = applied_spec || '{"hasValue":true,"version":"3"}'::jsonb WHERE environment_id = $1 AND name = 'own-encryption-key'`, [env.id]);
    expect(await pendingBlueprintSetups(harness.pool, { environmentId: env.id })).toHaveLength(1);
    await runBlueprintSetups(harness.pool, harness.boss, port);
    await settled(env.id);
    expect(port.mutations.map(mutation => mutation.kind)).toEqual(['create_database', 'create_user']);
    expect(port.written.map(write => write.secretId)).toEqual(['own-db-password']);
    expect((await row(env.id, 'own-encryption-key')).applied_spec).toMatchObject({ hasValue: true, version: '3' });
    expect(await deployments(env.id)).toHaveLength(1);
    const [completed] = await audits(env.id, 'blueprint_setup_completed');
    expect(completed).toMatchObject({ keptSecrets: ['own-encryption-key'] });
    expect(completed!.message).toContain('Kept the value already in own-encryption-key');
  });

  it('a password secret you set yourself: the user\'s password is left alone, and Activity says so', async () => {
    const env = await environment('ownpass');
    const port = new RecordingDatabaseAdmin();
    const launched = await launch(env.id, 'web-app-postgres', 'mine');
    await expect.poll(() => status(launched.change.id), { timeout: WAIT_TIME_MS }).toBe('succeeded');
    await harness.pool.query(`UPDATE managed_resources SET spec = spec || '{"hasValue":true,"version":"1"}'::jsonb,
      applied_spec = applied_spec || '{"hasValue":true,"version":"1"}'::jsonb WHERE environment_id = $1 AND name = 'mine-database-url'`, [env.id]);
    await runBlueprintSetups(harness.pool, harness.boss, port);
    await settled(env.id);
    expect(port.mutations.map(mutation => mutation.kind)).toEqual(['create_database']);
    expect(port.written).toEqual([]);
    expect((await audits(env.id, 'blueprint_setup_completed'))[0]!.message).toContain('did not set the password of the database user app');
  });

  it('a follow-up change that failed: Try setup again requests it again with the image, reusing the secrets', async () => {
    const env = await environment('followup');
    const port = new RecordingDatabaseAdmin();
    const launched = await launch(env.id, 'n8n-automation', 'flow');
    await expect.poll(() => status(launched.change.id), { timeout: WAIT_TIME_MS }).toBe('succeeded');
    const apply = vi.spyOn(tofu, 'applyEnvironment').mockRejectedValueOnce(new Error('Cloud Run refused the revision.'));
    await runBlueprintSetups(harness.pool, harness.boss, port);
    const followUp = (await changes(env.id))[1]!;
    await expect.poll(() => status(followUp.id), { timeout: WAIT_TIME_MS }).toBe('failed');
    apply.mockRestore();
    expect(await deployments(env.id)).toEqual([]);
    expect(await setupState(env.id)).toMatchObject({ state: 'follow_up_stopped', canRetry: true, imageWaiting: true });
    // A sweep does not request it again by itself.
    await runBlueprintSetups(harness.pool, harness.boss, port);
    expect(await changes(env.id)).toHaveLength(2);
    const writes = port.written.length;
    const asked = await store().retryBlueprintSetup(env.id, { launchId: launched.launchId });
    expect(asked.state).toBe('pending');
    expect((await audits(env.id, 'blueprint_setup_retry'))[0]).toMatchObject({ launchId: launched.launchId, previousState: 'follow_up_stopped' });
    await runBlueprintSetups(harness.pool, harness.boss, port);
    await settled(env.id);
    // No new versions, no new password: the values already in the secrets match the user.
    expect(port.written).toHaveLength(writes);
    expect(port.mutations.map(mutation => mutation.kind)).toEqual(['create_database', 'create_user']);
    expect(await deployments(env.id)).toEqual([{ image: expect.stringMatching(/^docker\.io\/n8nio\/n8n@sha256:/) }]);
    expect((await setupState(env.id)).state).toBe('done');
    await expect(store().retryBlueprintSetup(env.id, { launchId: launched.launchId })).rejects.toMatchObject({ code: 'setup_not_retryable' });
  });

  it('a discarded follow-up change: Try setup again requests it again with the image', async () => {
    const env = await environment('discarded');
    const port = new RecordingDatabaseAdmin();
    const launched = await launch(env.id, 'self-hosted-analytics', 'disc');
    await expect.poll(() => status(launched.change.id), { timeout: WAIT_TIME_MS }).toBe('succeeded');
    const apply = vi.spyOn(tofu, 'applyEnvironment').mockRejectedValueOnce(new Error('stop'));
    await runBlueprintSetups(harness.pool, harness.boss, port);
    const followUp = (await changes(env.id))[1]!;
    await expect.poll(() => status(followUp.id), { timeout: WAIT_TIME_MS }).toBe('failed');
    apply.mockRestore();
    // As `discardChange` records a discarded change that carried a first image.
    await harness.pool.query(`UPDATE structural_changes SET status = 'discarded', github_deploy = github_deploy || '{"ended":"discarded"}'::jsonb
      WHERE id = $1`, [followUp.id]);
    expect((await setupState(env.id)).message).toContain('was discarded');
    await store().retryBlueprintSetup(env.id, { launchId: launched.launchId });
    await runBlueprintSetups(harness.pool, harness.boss, port);
    await settled(env.id);
    expect(await deployments(env.id)).toEqual([{ image: expect.stringMatching(/^docker\.io\/umamisoftware\/umami@sha256:/) }]);
    // The values the first try wrote match the password it set: Activity says they were reused, and
    // never asks the user to create the database user by hand (as a live retry did).
    const [, retried] = await audits(env.id, 'blueprint_setup_completed');
    expect(retried).toMatchObject({ reusedSecrets: ['disc-database-url', 'disc-app-secret'] });
    expect(retried).not.toHaveProperty('keptSecrets');
    expect(retried).not.toHaveProperty('passwordKept');
    expect(retried!.message).toBe('Reused the values the earlier setup wrote in disc-database-url and disc-app-secret.');
  });

  it('a follow-up change held because it sets back an outside change: the setup says it waits for your approval', async () => {
    const env = await environment('heldfollow');
    const launched = await launch(env.id, 'self-hosted-analytics', 'hf');
    await expect.poll(() => status(launched.change.id), { timeout: WAIT_TIME_MS }).toBe('succeeded');
    // As a live run showed: a label removed outside Soldeck while the setup ran; the follow-up's plan sets it back.
    const sentence = 'Secret hf-database-url: the label soldeck-install is not set in Google Cloud, changed outside Soldeck.';
    const original = tofu.planEnvironment.bind(tofu);
    const plan = vi.spyOn(tofu, 'planEnvironment').mockImplementationOnce(async (environment, resources) => {
      const planned = await original(environment, resources);
      return { ...planned, planOutput: `${planned.planOutput}\n${sentence}`, outsideChanges: [sentence] };
    });
    await runBlueprintSetups(harness.pool, harness.boss, new RecordingDatabaseAdmin());
    const followUp = (await changes(env.id))[1]!;
    await expect.poll(() => status(followUp.id), { timeout: WAIT_TIME_MS }).toBe('awaiting_confirmation');
    plan.mockRestore();
    const state = await setupState(env.id);
    expect(state.state).toBe('connecting');
    expect(state.message).toContain('waits for your approval');
    expect(state.message).not.toContain('in progress');
    // Applying it finishes the setup.
    await store().confirmChange(followUp.id, { step: 'change', previewToken: (await store().getChange(followUp.id)).previewToken! });
    await settled(env.id);
    expect((await setupState(env.id)).state).toBe('done');
  });

  it('the launch preview says the image deploys once the database setup has connected the service, not on applying', async () => {
    const env = await environment('wording');
    const launched = await launch(env.id, 'self-hosted-analytics', 'word');
    await expect.poll(() => status(launched.change.id), { timeout: WAIT_TIME_MS }).toBe('succeeded');
    const preview = (await store().getChange(launched.change.id)).planOutput!;
    expect(preview).toMatch(/Once the database setup has connected word-analytics to its database, Soldeck deploys the image docker\.io\/umamisoftware\/umami:[^ ]+ \(digest sha256:[0-9a-f]+…\) to word-analytics and sends it all traffic\./);
    expect(preview).not.toContain('Applying this change also deploys the image');
    expect(await deployments(env.id)).toEqual([]);
    // The setup's follow-up change is the one that deploys it, and its preview says so plainly.
    await runBlueprintSetups(harness.pool, harness.boss, new RecordingDatabaseAdmin());
    await settled(env.id);
    const followUp = (await changes(env.id))[1]!;
    expect((await store().getChange(followUp.id)).planOutput).toContain('Applying this change also deploys the image');
    expect(await deployments(env.id)).toHaveLength(1);
  });

  it('a stopped try destroys the versions it wrote; a change applied since skips the wait; tries end after the limit', async () => {
    const env = await environment('limit');
    const port = new RecordingDatabaseAdmin();
    const launched = await launch(env.id, 'self-hosted-analytics', 'lim');
    await expect.poll(() => status(launched.change.id), { timeout: WAIT_TIME_MS }).toBe('succeeded');
    port.refuseNextWrite.add('lim-app-secret');
    await runBlueprintSetups(harness.pool, harness.boss, port);
    expect(port.written).toEqual([{ secretId: 'lim-database-url', version: '1' }]);
    expect(port.isSecretVersionDestroyed(env.projectId, 'lim-database-url', '1')).toBe(true);
    expect((await audits(env.id, 'blueprint_setup_failed'))[0]!.errorMessage).toContain('The secret versions this try wrote were destroyed.');
    // Within the minute nothing runs, unless a change was applied in the environment since.
    await runBlueprintSetups(harness.pool, harness.boss, port);
    expect(await audits(env.id, 'blueprint_setup_failed')).toHaveLength(1);
    port.state = 'STOPPED';
    const other = await managedExtras(harness.pool, harness.boss, actor).upsertSecret(env.id, { name: 'lim-other', boundWorkloads: [] });
    await expect.poll(() => status(other.change!.id), { timeout: WAIT_TIME_MS }).toBe('succeeded');
    await runBlueprintSetups(harness.pool, harness.boss, port);
    expect(await audits(env.id, 'blueprint_setup_failed')).toHaveLength(2);
    // The remaining tries, each after its wait.
    for (let failures = 2; failures < BLUEPRINT_SETUP_MAX_TRIES; failures += 1) {
      await runBlueprintSetups(harness.pool, harness.boss, port, { now: () => new Date(Date.now() + failures * 3_600_000) });
    }
    const failed = await audits(env.id, 'blueprint_setup_failed');
    expect(failed).toHaveLength(BLUEPRINT_SETUP_MAX_TRIES);
    expect(failed.at(-1)).toMatchObject({ final: true, nextAttemptInMinutes: null });
    expect(failed.at(-1)!.errorMessage).toContain(`Soldeck stopped trying after ${BLUEPRINT_SETUP_MAX_TRIES} tries`);
    expect(await setupState(env.id)).toMatchObject({ state: 'stopped', canRetry: true });
    await runBlueprintSetups(harness.pool, harness.boss, port, { now: () => new Date(Date.now() + 100 * 3_600_000) });
    expect(await audits(env.id, 'blueprint_setup_failed')).toHaveLength(BLUEPRINT_SETUP_MAX_TRIES);
    // Started again, and asked to try again: it finishes at once.
    port.state = 'RUNNABLE';
    await store().retryBlueprintSetup(env.id, { launchId: launched.launchId });
    await runBlueprintSetups(harness.pool, harness.boss, port);
    await settled(env.id);
    expect((await setupState(env.id)).state).toBe('done');
    expect(await deployments(env.id)).toHaveLength(1);
  });

  it('a secret deleted outside Soldeck is not made again beside OpenTofu: the try stops with a plain reason', async () => {
    const env = await environment('gone');
    const port = new RecordingDatabaseAdmin();
    const launched = await launch(env.id, 'web-app-postgres', 'gone');
    await expect.poll(() => status(launched.change.id), { timeout: WAIT_TIME_MS }).toBe('succeeded');
    port.deleteSecretOutside(env.projectId, 'gone-database-url');
    await runBlueprintSetups(harness.pool, harness.boss, port);
    expect(port.getSecretMetadata(env.projectId, 'gone-database-url')).toBeUndefined();
    expect((await audits(env.id, 'blueprint_setup_failed'))[0]!.errorMessage)
      .toContain('The secret gone-database-url does not exist in Google Cloud.');
  });

  it('a secret bound by hand under a variable the setup sets: the try stops with the clash, and destroys what it wrote', async () => {
    const env = await environment('clash');
    const port = new RecordingDatabaseAdmin();
    const launched = await launch(env.id, 'n8n-automation', 'cl');
    await expect.poll(() => status(launched.change.id), { timeout: WAIT_TIME_MS }).toBe('succeeded');
    const own = await managedExtras(harness.pool, harness.boss, actor)
      .upsertSecret(env.id, { name: 'cl-mine', boundWorkloads: ['cl-n8n'], variables: { 'cl-n8n': 'DB_TYPE' } });
    await expect.poll(() => status(own.change!.id), { timeout: WAIT_TIME_MS }).toBe('succeeded');
    await runBlueprintSetups(harness.pool, harness.boss, port);
    const [failed] = await audits(env.id, 'blueprint_setup_failed');
    expect(failed!.errorMessage).toContain('DB_TYPE');
    expect(await audits(env.id, 'blueprint_setup_completed')).toEqual([]);
    expect(port.written.length).toBeGreaterThan(0);
    for (const { secretId, version } of port.written) expect(port.isSecretVersionDestroyed(env.projectId, secretId, version)).toBe(true);
    expect(await deployments(env.id)).toEqual([]);
  });

  // Last: it leaves an environment whose sweep keeps waiting for a decision.
  it('one environment that waits for a decision ("copied database?") does not stop the others', async () => {
    const first = await environment('copied');
    const second = await environment('fine');
    const port = new RecordingDatabaseAdmin();
    const a = await launch(first.id, 'web-app-postgres', 'one');
    await expect.poll(() => status(a.change.id), { timeout: WAIT_TIME_MS }).toBe('succeeded');
    const b = await launch(second.id, 'web-app-postgres', 'two');
    await expect.poll(() => status(b.change.id), { timeout: WAIT_TIME_MS }).toBe('succeeded');
    await recordInstallConflict(harness.pool, { organizationId: DEFAULT_ORGANIZATION_ID, environmentId: first.id, kind: 'state_marker',
      otherInstallId: '0b1d2c3e-4f50-4a6b-8c7d-9e0f1a2b3c4d' });
    await runBlueprintSetups(harness.pool, harness.boss, port);
    await settled(second.id);
    expect((await setupState(second.id)).state).toBe('done');
    // The held one: one plain Activity line, written once, and the page says why.
    await runBlueprintSetups(harness.pool, harness.boss, port);
    const held = await audits(first.id, 'blueprint_setup_waiting');
    expect(held).toHaveLength(1);
    expect(held[0]!.message).toMatch(/^The database setup of one-web waits: The state marker of this environment names another Soldeck install/);
    expect(await setupState(first.id)).toMatchObject({ state: 'held' });
    expect(await audits(first.id, 'blueprint_setup_failed')).toEqual([]);
  });
});

describe('the setup sweep when the worker starts', () => {
  let harness: Awaited<ReturnType<typeof createHarness>>;
  const actor: ActorContext = { organizationId: DEFAULT_ORGANIZATION_ID, actor: 'you@example.com', googleEmail: 'you@example.com' };
  beforeAll(async () => {
    harness = await createHarness();
    await runStructuralWorker(harness.pool, harness.boss, new FakeOpenTofuExecutionAdapter());
  });
  afterAll(async () => { await harness?.close(); });
  const store = () => managedResources(harness.pool, harness.boss, actor, { imageResolver: new FakeImageRegistry({ anyImage: true }).resolver() });

  it('the worker starts without waiting for a try that waits for Cloud SQL', async () => {
    const target = await harness.targets.register({ projectId: 'bp-recover-slow', displayName: 'slow', defaultRegion: 'us-central1' });
    const workspace = applications(harness.pool, actor);
    const app = await workspace.createApplication({ name: 'slow' });
    const env = await workspace.createEnvironment(app.id, { name: 'slow', protectionTier: 'standard', cloudTargetId: target.id,
      reviewChanges: false }, new Set(['review_changes_off']));
    const launched = await store().launchBlueprint(env.id, { blueprintId: 'internal-admin-tool', params: { stackPrefix: 'slow' },
      requestId: crypto.randomUUID(), confirmOverrides: ['high_cost'] });
    await expect.poll(async () => (await store().getChange(launched.change.id)).status, { timeout: WAIT_TIME_MS }).toBe('succeeded');
    let answer!: () => void;
    const asked = new Promise<void>(resolve => { answer = resolve; });
    const slow = new class extends FakeDatabaseAdminAdapter {
      override async details(t: DatabaseTarget) { await asked; return super.details(t); }
    }();
    const started = await Promise.race([
      runBlueprintSetupWorker(harness.pool, harness.boss, slow).then(() => 'started'),
      new Promise(resolve => setTimeout(() => resolve('still waiting'), 5_000)),
    ]);
    expect(started).toBe('started');
    answer();
    // The queued first run then sets it up.
    await expect.poll(async () => (await store().blueprintSetups(env.id)).setups[0]!.state, { timeout: WAIT_TIME_MS }).toMatch(/^(connecting|done)$/);
  });
});
