import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { applications } from '../packages/db/src/applications';
import { DEFAULT_ORGANIZATION_ID } from '../packages/db/src/index';
import {
  IMAGE_CLEANUP_QUEUE, imageCleanupForRepository, imageCleanupStore, imageRepositoriesToCheck, revisionCleanupScope, runImageCleanupJob,
  withImageRepositoryLock, type ImageCleanupApplyPort, type ImageCleanupJob,
} from '../packages/db/src/image-cleanup';
import { applyImageCleanupRequest, getImageCleanup, saveImageCleanup, type ImageCleanupGoogle } from '../apps/web/src/image-cleanup-api';
import type { ImageCleanupPreview } from '../packages/gcp/src/image-cleanup';
import { locationPolicyCheck } from '../packages/gcp/src/gcp-location-policy';
import { NO_LOCATION_POLICY } from './location-policy-answers';
import type { ActorContext } from '../packages/core/src/actor';
import { createHarness } from './harness';
import { FIRST_GITHUB_DEPLOY_SETUP_NOTE } from '../packages/db/src/managed-resources';
import { withoutDefaultEnvironment } from './project-registration-fixtures';

const actor: ActorContext = { actor: 'person@example.com', organizationId: DEFAULT_ORGANIZATION_ID };
vi.mock('../apps/web/src/auth', async original => ({
  ...await original<typeof import('../apps/web/src/auth')>(),
  authorizeRequest: async () => actor,
}));

const json = (body: unknown, method = 'POST') => new Request('http://127.0.0.1:3000/api/environments/x/image-cleanup', {
  method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});

describe('image cleanup settings and apply', () => {
  let harness: Awaited<ReturnType<typeof createHarness>>;
  let cloudTargetId: string;
  let otherTargetId: string;
  const store = async (scope: ActorContext) => imageCleanupStore(harness.pool, scope);

  async function environment(name: string, protectionTier: 'standard' | 'protected' = 'standard', target = () => cloudTargetId) {
    const app = applications(harness.pool, DEFAULT_ORGANIZATION_ID);
    const application = await app.createApplication({ name: 'App ' + name });
    return app.createEnvironment(application.id, { name, protectionTier, cloudTargetId: target() });
  }

  beforeAll(async () => {
    harness = await createHarness();
    cloudTargetId = (await harness.targets.register({ projectId: 'acme-images', displayName: 'Images', defaultRegion: 'europe-west1' })).id;
    otherTargetId = (await harness.targets.register({ projectId: 'acme-other', displayName: 'Other', defaultRegion: 'europe-west1' })).id;
    // The environments are the ones each test adds.
    await withoutDefaultEnvironment(harness.pool, cloudTargetId);
    await withoutDefaultEnvironment(harness.pool, otherTargetId);
  });

  afterAll(async () => {
    await harness?.close();
  });

  it('every environment starts with 10 images and 30 days; environments sharing a repository follow the most careful choice', async () => {
    const dev = await environment('dev');
    const stage = await environment('stage');
    await environment('elsewhere', 'standard', () => otherTargetId);
    const images = await store(actor);
    expect((await images.get(dev.id)).settings).toEqual({ keepCount: 10, keepDays: 30, dryRun: false });
    await images.save(stage.id, { keepCount: 25, dryRun: true });
    await images.save(dev.id, { keepDays: 90 });
    const view = await images.get(dev.id);
    expect(view).toMatchObject({
      settings: { keepCount: 10, keepDays: 90, dryRun: false },
      effective: { keepCount: 25, keepDays: 90, dryRun: true },
      sharedWith: ['stage'],
      projectId: 'acme-images', region: 'europe-west1',
    });
    expect(await imageCleanupForRepository(harness.pool, 'acme-images', 'europe-west1')).toEqual({ keepCount: 25, keepDays: 90, dryRun: true });
    expect(await imageCleanupForRepository(harness.pool, 'acme-other', 'europe-west1')).toEqual({ keepCount: 10, keepDays: 30, dryRun: false });
    const { rows } = await harness.pool.query(`SELECT actor, details FROM audit_log WHERE action = 'environment_image_cleanup_changed' AND environment_id = $1`, [dev.id]);
    expect(rows).toEqual([{ actor: 'person@example.com', details: {
      previous: { keepCount: 10, keepDays: 30, dryRun: false }, settings: { keepCount: 10, keepDays: 90, dryRun: false },
    } }]);
    // The database refuses numbers outside the range even when written directly.
    await expect(harness.pool.query('UPDATE environments SET image_keep_count = 0 WHERE id = $1', [dev.id])).rejects.toThrow(/check constraint/);
  });

  it('the API saves, previews, and queues the apply only with the token of the preview; Protected needs the typed name; the worker records each step', async () => {
    const prod = await environment('prod', 'protected', () => otherTargetId);
    const preview: ImageCleanupPreview = {
      repositoryExists: true, repository: 'soldeck', projectId: 'acme-other', region: 'europe-west1', current: null,
      settings: { keepCount: 10, keepDays: 30, dryRun: false }, plan: null,
      revisions: { deleteCount: 1, keptCount: 3, dryRun: false, remaining: 0, deletions: [] },
      dryRunAfterApply: false, dryRunKept: false, problems: [], skippedRegions: [], previewToken: 'token-1',
    };
    const google: ImageCleanupGoogle = { preview: vi.fn(async () => preview) };
    const sent: unknown[] = [];
    const boss = { send: vi.fn(async (_queue: string, data: unknown) => { sent.push(data); return 'job-1'; }) };
    const deps = { store, google: () => google, boss: async () => boss as never };

    const bad = await saveImageCleanup(prod.id, json({ keepCount: 1000 }, 'PATCH'), deps);
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toBe('The number of images to keep must be a whole number from 1 to 100.');

    const got = await getImageCleanup(prod.id, new Request('http://127.0.0.1:3000/x'), deps);
    expect(await got.json()).toMatchObject({ environmentName: 'prod', preview: { previewToken: 'token-1' } });
    expect(google.preview).toHaveBeenCalledWith({ projectId: 'acme-other', region: 'europe-west1' }, { keepCount: 10, keepDays: 30, dryRun: false },
      { services: [], references: [] });

    const unnamed = await applyImageCleanupRequest(prod.id, json({ previewToken: 'token-1' }), deps);
    expect(unnamed.status).toBe(409);
    expect(await unnamed.json()).toMatchObject({ code: 'confirmation_required' });

    const stale = await applyImageCleanupRequest(prod.id, json({ previewToken: 'token-0', confirmationText: 'prod' }), deps);
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: 'preview_changed' });
    expect(boss.send).not.toHaveBeenCalled();

    // The apply is queued for the worker, not run inside the request.
    const done = await applyImageCleanupRequest(prod.id, json({ previewToken: 'token-1', confirmationText: 'prod' }), deps);
    expect(done.status).toBe(202);
    expect(await done.json()).toEqual({ queued: true, revisionsToDelete: 1 });
    expect(boss.send).toHaveBeenCalledWith(IMAGE_CLEANUP_QUEUE, { organizationId: DEFAULT_ORGANIZATION_ID, environmentId: prod.id, actor: actor.actor, previewToken: 'token-1' });
    const audits = async (action: string) => (await harness.pool.query(`SELECT outcome, details FROM audit_log WHERE action = $1 AND environment_id = $2 ORDER BY id`,
      [action, prod.id])).rows;
    expect((await audits('image_cleanup_apply_requested')).map(row => row.outcome)).toEqual(['queued']);

    // The worker runs it: each deleted revision, then the outcome, in Activity.
    const deleted = { projectId: 'acme-other', region: 'europe-west1', service: 'api', revision: 'api-00001-abc', createTime: '2026-01-01T00:00:00Z', finished: true };
    const port: ImageCleanupApplyPort = vi.fn(async input => {
      await input.onRevisionDeleted(deleted);
      return { marked: 2, unmarked: 0, revisionsDeleted: [deleted], revisionsKept: [], plan: { deleteCount: 3 }, revisions: { remaining: 0 } };
    });
    // While another run holds the repository, it does not start, and Activity says so.
    await withImageRepositoryLock(harness.pool, 'acme-other', 'europe-west1', () => runImageCleanupJob(harness.pool, port, sent[0] as ImageCleanupJob));
    expect(port).not.toHaveBeenCalled();
    await runImageCleanupJob(harness.pool, port, sent[0] as ImageCleanupJob);
    const applied = await audits('image_cleanup_applied');
    expect(applied.map(row => row.outcome)).toEqual(['failed', 'succeeded']);
    expect(applied[0].details.errorMessage).toContain('Another image cleanup of this repository was running');
    expect(applied[1].details).toMatchObject({ projectId: 'acme-other', region: 'europe-west1', marked: 2, unmarked: 0, revisionsDeleted: 1 });
    expect(await audits('cloud_run_revision_deleted')).toEqual([{ outcome: 'succeeded', details: deleted }]);

    // An apply whose reads were incomplete set the rules and marked nothing: Activity says it ended with problems.
    const problem = 'Cloud Run did not list the services of us-east1: The service is currently unavailable.';
    const incomplete: ImageCleanupApplyPort = vi.fn(async () => ({
      marked: 0, unmarked: 0, revisionsDeleted: [], revisionsKept: [], plan: { deleteCount: 0 }, revisions: null, problems: [problem],
    }));
    await runImageCleanupJob(harness.pool, incomplete, sent[0] as ImageCleanupJob);
    const last = (await audits('image_cleanup_applied')).at(-1)!;
    expect(last.outcome).toBe('partial');
    expect(last.details.problems).toEqual([problem]);
  });

  it('the location policy the request read goes with the queued apply, so the apply does not read it again', async () => {
    const prod = await environment('prod-policy', 'standard', () => otherTargetId);
    const preview: ImageCleanupPreview = {
      repositoryExists: true, repository: 'soldeck', projectId: 'acme-other', region: 'europe-west1', current: null,
      settings: { keepCount: 10, keepDays: 30, dryRun: false }, plan: null, revisions: null,
      dryRunAfterApply: false, dryRunKept: false, problems: [], skippedRegions: ['me-central2'], previewToken: 'token-p',
    };
    let reads = 0;
    const google: ImageCleanupGoogle = {
      // The preview meets a closed region and asks the policy, as the real one does.
      preview: vi.fn(async (_location, _settings, _scope, policy) => { await policy?.(); await policy?.(); return preview; }),
      locationPolicy: () => locationPolicyCheck({ requestJson: async <T,>() => { reads++; return NO_LOCATION_POLICY as T; } }, 'acme-other'),
    };
    const sent: unknown[] = [];
    const boss = { send: vi.fn(async (_queue: string, data: unknown) => { sent.push(data); return 'job-p'; }) };
    const done = await applyImageCleanupRequest(prod.id, json({ previewToken: 'token-p' }), { store, google: () => google, boss: async () => boss as never });
    expect(done.status).toBe(202);
    expect(reads).toBe(1);
    expect(sent).toEqual([expect.objectContaining({ previewToken: 'token-p', locationPolicy: { kind: 'none' } })]);
    const port: ImageCleanupApplyPort = vi.fn(async () => ({
      marked: 0, unmarked: 0, revisionsDeleted: [], revisionsKept: [], plan: { deleteCount: 0 }, revisions: null,
    }));
    await runImageCleanupJob(harness.pool, port, sent[0] as ImageCleanupJob);
    expect(port).toHaveBeenCalledWith(expect.objectContaining({ locationPolicy: { kind: 'none' } }));
  });

  it('a shared repository: an apply deletes revisions of its own Environment only, and every sharing Environment sees it in Activity', async () => {
    const staging = await environment('staging-shared', 'standard', () => cloudTargetId);
    const prodShared = await environment('prod-shared', 'protected', () => cloudTargetId);
    const q = (sql: string, values: unknown[]) => harness.pool.query(sql, values);
    const resource = async (env: string, name: string, released = false) => q(`INSERT INTO managed_resources
        (organization_id, environment_id, resource_type, name, spec, status, compute_driver, adoption, released_at)
      VALUES ($1, $2, 'service', $3, '{}', 'healthy', 'cloud_run', $4, $5)`,
    [DEFAULT_ORGANIZATION_ID, env, name,
      released ? { identity: { projectId: 'acme-other', region: 'europe-west1', nativeName: name } } : null,
      released ? new Date() : null]);
    await resource(staging.id, 'staging-api');
    await resource(staging.id, 'staging-old', true);
    await resource(prodShared.id, 'prod-api');
    const images = await store(actor);
    const env = await images.get(staging.id);
    expect((await images.revisionScope(env)).services).toEqual(['staging-api']);
    const port: ImageCleanupApplyPort = vi.fn(async input => {
      expect(input.scope.services).toEqual(['staging-api']);
      return { marked: 0, unmarked: 0, revisionsDeleted: [], revisionsKept: [], plan: { deleteCount: 0 }, revisions: { remaining: 0 } };
    });
    await runImageCleanupJob(harness.pool, port, { organizationId: DEFAULT_ORGANIZATION_ID, environmentId: staging.id, actor: actor.actor, previewToken: 't' });
    expect(port).toHaveBeenCalledTimes(1);
    const { rows } = await q(`SELECT outcome, details FROM audit_log WHERE action = 'image_cleanup_applied' AND environment_id = $1`, [prodShared.id]);
    expect(rows).toEqual([{ outcome: 'succeeded', details: expect.objectContaining({ appliedFrom: 'staging-shared' }) }]);
  });

  it("the revision cleanup touches only Soldeck's services and keeps every revision that pending work names", async () => {
    const env = await environment('revisions', 'standard', () => cloudTargetId);
    const q = (sql: string, values: unknown[]) => harness.pool.query(sql, values);
    const resource = async (type: string, name: string) => (await q(`INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, spec, status)
      VALUES ($1, $2, $3, $4, '{}', 'healthy') RETURNING id`, [DEFAULT_ORGANIZATION_ID, env.id, type, name])).rows[0].id as string;
    const api = await resource('service', 'shop-api');
    await resource('job', 'shop-migrate');
    const deployment = (status: string, revision: string, active = false) => q(`INSERT INTO deployments (organization_id, environment_id, managed_resource_id,
      source_config, commit_sha, actor, status, revision_name, active) VALUES ($1, $2, $3, '{}', 'abc', 'person@example.com', $4, $5, $6)`,
    [DEFAULT_ORGANIZATION_ID, env.id, api, status, revision, active]);
    await deployment('succeeded', 'shop-api-00007-act', true);
    await deployment('succeeded', 'shop-api-00003-old');
    await deployment('rolling_out', 'shop-api-00008-new');
    const operation = (status: string, revision: string) => q(`INSERT INTO operations (organization_id, operation_type, ownership, resource_id, resource_name,
      cloud_target_id, environment_id, status, parameters) VALUES ($1, 'service_rollback', 'managed', $2, 'shop-api', $3, $4, $5, $6)`,
    [DEFAULT_ORGANIZATION_ID, api, cloudTargetId, env.id, status, { projectId: 'acme-images', region: 'europe-west1', revision }]);
    await operation('awaiting_confirmation', 'shop-api-00002-rbk');
    await operation('succeeded', 'shop-api-00001-don');

    // An Environment in another project deploys an image of this repository; a waiting deploy there names another.
    const elsewhere = await environment('elsewhere-deploys', 'standard', () => otherTargetId);
    const other = (await q(`INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, spec, status)
      VALUES ($1, $2, 'service', 'other-api', '{}', 'healthy') RETURNING id`, [DEFAULT_ORGANIZATION_ID, elsewhere.id])).rows[0].id as string;
    const digest = (n: number) => 'sha256:' + String(n).padStart(64, '0');
    const image = (n: number) => `europe-west1-docker.pkg.dev/acme-images/soldeck/shop-api@${digest(n)}`;
    const otherDeploy = (status: string, n: number, active = false) => q(`INSERT INTO deployments (organization_id, environment_id, managed_resource_id,
      source_config, commit_sha, actor, status, image, active) VALUES ($1, $2, $3, $4, 'abc', 'person@example.com', $5, $6, $7)`,
    [DEFAULT_ORGANIZATION_ID, elsewhere.id, other, { sourceType: 'image', image: image(n) }, status, status === 'queued' ? null : image(n), active]);
    await otherDeploy('succeeded', 1, true);
    await otherDeploy('queued', 2);
    await otherDeploy('succeeded', 3);

    const scope = await revisionCleanupScope(harness.pool, env.id, 'acme-images', 'europe-west1');
    expect(scope.services).toEqual(['shop-api']);
    const named = (revision: string) => scope.references.some(text => text.includes(revision));
    expect(['shop-api-00007-act', 'shop-api-00008-new', 'shop-api-00002-rbk'].filter(named)).toHaveLength(3);
    expect(['shop-api-00003-old', 'shop-api-00001-don'].filter(named)).toEqual([]);
    expect([image(1), image(2), image(3)].filter(named)).toEqual([image(1), image(2)]);
    expect(await revisionCleanupScope(harness.pool, env.id, 'acme-images', 'us-central1')).toMatchObject({ services: [] });

    // The regular check reads connected, verified projects the account can reach.
    expect(await imageRepositoriesToCheck(harness.pool, [])).not.toContainEqual({ projectId: 'acme-images', region: 'europe-west1' });
    await q(`UPDATE cloud_targets SET status = 'healthy' WHERE id = $1`, [cloudTargetId]);
    expect(await imageRepositoriesToCheck(harness.pool, [])).toEqual(expect.arrayContaining([{ projectId: 'acme-images', region: 'europe-west1' }]));
    expect(await imageRepositoriesToCheck(harness.pool, [cloudTargetId])).not.toContainEqual({ projectId: 'acme-images', region: 'europe-west1' });
  });

  it('the waiting preview of a first deploy from GitHub names the image cleanup rules a new repository gets', () => {
    expect(FIRST_GITHUB_DEPLOY_SETUP_NOTE).toContain('creates its Artifact Registry repository in this region if it is missing (with image cleanup rules');
    expect(FIRST_GITHUB_DEPLOY_SETUP_NOTE).toContain('after the days set in Settings, Image cleanup');
  });

  it('an environment of a project the account cannot reach is not found', async () => {
    const hidden = await environment('hidden', 'standard', () => otherTargetId);
    const scoped: ActorContext = { ...actor, hiddenCloudTargetIds: [otherTargetId] };
    const response = await getImageCleanup(hidden.id, new Request('http://127.0.0.1:3000/x'), {
      store: () => store(scoped), google: () => { throw new Error('Google must not be asked'); },
    });
    expect(response.status).toBe(404);
  });
});
