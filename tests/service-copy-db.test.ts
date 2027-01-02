/**
 * "Copy to another environment" against a real database: the copy plan the store works out, the
 * route that answers it, and the two records that keep a copied image from being deleted before
 * the new service exists (a teardown of the source, and the image cleanup of the shared repository).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ActorContext } from '../packages/core/src/actor';
import { EnvironmentNotFound } from '../packages/core/src/applications';
import { ManagedResourceNotFound } from '../packages/core/src/managed-resources';
import { COPY_NO_IMAGE_REASON } from '../packages/core/src/service-copy';
import { applications } from '../packages/db/src/applications';
import { imageCleanupReferences } from '../packages/db/src/image-cleanup';
import { DEFAULT_ORGANIZATION_ID } from '../packages/db/src/index';
import { findOtherEnvironmentImageDigests } from '../packages/db/src/internal/teardown-artifacts';
import { serviceCopyPlan, ServiceCopyRefused } from '../packages/db/src/service-copy';
import { getServiceCopyPlan } from '../apps/web/src/service-copy-api';
import { createHarness } from './harness';
import { withoutDefaultEnvironment } from './project-registration-fixtures';

const actor: ActorContext = { actor: 'person@example.com', organizationId: DEFAULT_ORGANIZATION_ID };
vi.mock('../apps/web/src/auth', async original => ({
  ...await original<typeof import('../apps/web/src/auth')>(),
  authorizeRequest: async () => actor,
}));

const digest = (letter: string) => `sha256:${letter.repeat(64)}`;
const DEV_IMAGE = `europe-west1-docker.pkg.dev/acme-copy/soldeck/api-dev@${digest('a')}`;
const OLD_IMAGE = `europe-west1-docker.pkg.dev/acme-copy/soldeck/api-prod@${digest('b')}`;
const DEV_SPEC = {
  name: 'api-dev', port: 3000, cpuPreset: '2', memoryPreset: '1Gi', maxConcurrency: 40, cpuAlwaysAllocated: true, minInstances: 1,
  maxInstances: 5, ingress: 'public', allowUnauthenticated: true, computeDriver: 'cloud_run',
  env: [{ name: 'LOG_LEVEL', value: 'debug' }, { name: 'API_BASE', value: 'https://dev.example.com' }],
  invokers: ['worker-dev'], domains: ['dev.example.com'],
};
const PROD_SPEC = {
  name: 'api-prod', port: 3000, cpuPreset: '1', memoryPreset: '512Mi', minInstances: 0, maxInstances: 5, ingress: 'public',
  computeDriver: 'cloud_run', env: [{ name: 'LOG_LEVEL', value: 'warn' }], domains: ['example.com'],
};

describe('the copy plan of a service', () => {
  let harness: Awaited<ReturnType<typeof createHarness>>;
  let projectId: string;
  let otherProjectId: string;
  let dev: string;
  let prod: string;
  let elsewhere: string;
  let apiDev: string;

  async function service(environmentId: string, spec: Record<string, unknown>, options: { image?: string; reference?: string; adopted?: boolean; setUp?: boolean } = {}) {
    const { rows: [row] } = await harness.pool.query<{ id: string }>(
      `INSERT INTO managed_resources (organization_id, environment_id, resource_type, compute_driver, name, spec, applied_spec, status, adoption)
       VALUES ($1, $2, 'service', 'cloud_run', $3, $4::jsonb, $5::jsonb, 'healthy', $6::jsonb) RETURNING id`,
      [DEFAULT_ORGANIZATION_ID, environmentId, spec.name, JSON.stringify(spec), options.setUp === false ? null : JSON.stringify(spec),
        options.adopted ? JSON.stringify({ identity: { projectId: 'acme-copy', region: 'europe-west1', nativeName: spec.name } }) : null]);
    if (options.image) {
      await harness.pool.query(
        `INSERT INTO deployments (organization_id, environment_id, managed_resource_id, source_config, commit_sha, actor, status, active, image)
         VALUES ($1, $2, $3, $4::jsonb, 'image', 'someone', 'succeeded', true, $5)`,
        [DEFAULT_ORGANIZATION_ID, environmentId, row!.id,
          JSON.stringify({ sourceType: 'image_digest', ...(options.reference ? { imageReference: options.reference } : {}) }), options.image]);
    }
    return row!.id;
  }
  const plan = (...ids: [string, string, string?, (string | null)?]) => serviceCopyPlan(harness.pool, actor, ...ids);

  beforeAll(async () => {
    harness = await createHarness();
    projectId = (await harness.targets.register({ projectId: 'acme-copy', displayName: 'Copy', defaultRegion: 'europe-west1' })).id;
    otherProjectId = (await harness.targets.register({ projectId: 'acme-elsewhere', displayName: 'Elsewhere', defaultRegion: 'europe-west1' })).id;
    await withoutDefaultEnvironment(harness.pool, projectId);
    await withoutDefaultEnvironment(harness.pool, otherProjectId);
    const app = applications(harness.pool, DEFAULT_ORGANIZATION_ID);
    const application = await app.createApplication({ name: 'Shop' });
    dev = (await app.createEnvironment(application.id, { name: 'dev', protectionTier: 'standard', cloudTargetId: projectId })).id;
    prod = (await app.createEnvironment(application.id, { name: 'prod', protectionTier: 'protected', cloudTargetId: projectId })).id;
    elsewhere = (await app.createEnvironment(application.id, { name: 'elsewhere', protectionTier: 'standard', cloudTargetId: otherProjectId })).id;
    // Another Application's environment in the same project is no candidate.
    const unrelated = await app.createApplication({ name: 'Unrelated' });
    await app.createEnvironment(unrelated.id, { name: 'stage', protectionTier: 'standard', cloudTargetId: projectId });
    // The tag the person typed has moved on since; the copy takes what runs.
    apiDev = await service(dev, DEV_SPEC, { image: DEV_IMAGE, reference: 'europe-west1-docker.pkg.dev/acme-copy/soldeck/api-dev:latest' });
  });

  afterAll(async () => {
    await harness?.close();
  });

  it('names the image that runs, pinned to its digest, and every other environment of the Application with whether it can take the copy', async () => {
    const result = await plan(dev, apiDev);
    expect(result.source).toEqual({
      environmentId: dev, environmentName: 'dev', cloudTargetId: projectId, serviceId: apiDev, serviceName: 'api-dev', image: DEV_IMAGE,
    });
    expect(result.target).toBeNull();
    expect(result.candidates).toEqual([
      { environmentId: elsewhere, name: 'elsewhere', cloudTargetId: otherProjectId, project: 'Elsewhere', sameProject: false, protected: false,
        allowed: false, reason: 'Copying between Google Cloud projects is not supported yet.' },
      { environmentId: prod, name: 'prod', cloudTargetId: projectId, project: 'Copy', sameProject: true, protected: true, allowed: true, reason: null },
    ]);
  });

  it('an environment of the same project: a new service under a name of its own, with the portable settings and the plain variables', async () => {
    const { target } = await plan(dev, apiDev, prod);
    expect(target).toMatchObject({
      environmentId: prod, environmentName: 'prod', cloudTargetId: projectId, services: [], suggestedName: 'api-prod', service: null,
      imageDiffers: true, differences: [], editSpec: null,
    });
    expect(target!.newService).toEqual({
      variables: ['LOG_LEVEL', 'API_BASE'],
      spec: {
        name: 'api-prod', computeDriver: 'cloud_run', port: 3000, cpuPreset: '2', memoryPreset: '1Gi', maxConcurrency: 40, cpuAlwaysAllocated: true,
        minInstances: 1, maxInstances: 5, ingress: 'public', allowUnauthenticated: true,
        env: [{ name: 'LOG_LEVEL', value: 'debug' }, { name: 'API_BASE', value: 'https://dev.example.com' }],
      },
    });
    expect(target!.settings.find(row => row.setting === 'exposure')).toEqual({ setting: 'exposure', label: 'Who can reach it', value: 'Public' });
    expect(target!.notCopied[0]).toContain('copied with their values');
    expect(target!.notCopied[1]).toContain('Never copied: domains');
  });

  it('copies what the source runs: a setting saved there but not applied yet is left out', async () => {
    const before = (await plan(dev, apiDev, prod)).target!;
    const { rows: [saved] } = await harness.pool.query<{ spec: Record<string, unknown> }>('SELECT spec FROM managed_resources WHERE id = $1', [apiDev]);
    // Saved in dev, and its change still waits: dev keeps running with the settings applied before.
    await harness.pool.query('UPDATE managed_resources SET spec = $2::jsonb WHERE id = $1',
      [apiDev, JSON.stringify({ ...saved!.spec, cpuPreset: '4', memoryPreset: '4Gi', env: [{ name: 'LOG_LEVEL', value: 'trace' }] })]);
    try {
      const { target } = await plan(dev, apiDev, prod);
      expect(target!.newService).toEqual(before.newService);
      expect(target!.settings).toEqual(before.settings);
      // Never applied at all: the saved settings are all there is.
      await harness.pool.query('UPDATE managed_resources SET applied_spec = NULL WHERE id = $1', [apiDev]);
      const unapplied = (await plan(dev, apiDev, prod)).target!;
      expect(unapplied.newService!.spec).toMatchObject({ cpuPreset: '4', memoryPreset: '4Gi', env: [{ name: 'LOG_LEVEL', value: 'trace' }] });
    } finally {
      await harness.pool.query('UPDATE managed_resources SET spec = $2::jsonb, applied_spec = $2::jsonb WHERE id = $1', [apiDev, JSON.stringify(saved!.spec)]);
    }
  });

  it('a service that exists there: only what differs, its own variables and domains kept, and nothing at all once both match', async () => {
    const apiProd = await service(prod, PROD_SPEC, { image: OLD_IMAGE });
    const other = await service(prod, { ...PROD_SPEC, name: 'web-prod' }, { image: DEV_IMAGE });
    const pending = await service(prod, { ...PROD_SPEC, name: 'not-set-up' }, { setUp: false });
    // Left open, the service that already has the proposed name is the one meant.
    const { target } = await plan(dev, apiDev, prod);
    expect(target).toMatchObject({
      services: [{ id: apiProd, name: 'api-prod' }, { id: other, name: 'web-prod' }],
      service: { id: apiProd, name: 'api-prod', image: OLD_IMAGE }, newService: null, imageDiffers: true,
    });
    expect(target!.differences).toEqual([
      { setting: 'cpuPreset', label: 'CPU', current: '1', next: '2' },
      { setting: 'memoryPreset', label: 'Memory', current: '512Mi', next: '1Gi' },
      { setting: 'maxConcurrency', label: 'Maximum concurrency', current: 'Cloud Run default', next: '40' },
      { setting: 'cpuAlwaysAllocated', label: 'CPU always allocated', current: 'Off', next: 'On' },
      { setting: 'minInstances', label: 'Minimum instances', current: '0', next: '1' },
      { setting: 'exposure', label: 'Who can reach it', current: 'Authenticated', next: 'Public' },
    ]);
    expect(target!.editSpec).toEqual({
      name: 'api-prod', computeDriver: 'cloud_run', env: [{ name: 'LOG_LEVEL', value: 'warn' }], domains: ['example.com'],
      port: 3000, cpuPreset: '2', memoryPreset: '1Gi', maxConcurrency: 40, cpuAlwaysAllocated: true, minInstances: 1, maxInstances: 5,
      ingress: 'public', allowUnauthenticated: true,
    });
    expect(target!.notCopied[0]).toBe('Environment variables: the service there keeps its own.');

    // The person chose another service there, or a new one (whose proposed name api-prod is taken there).
    expect((await plan(dev, apiDev, prod, other)).target).toMatchObject({ service: { id: other, image: DEV_IMAGE }, imageDiffers: false });
    expect((await plan(dev, apiDev, prod, null)).target).toMatchObject({ service: null, suggestedName: null, newService: { spec: { name: '' } } });
    await expect(plan(dev, apiDev, prod, pending)).rejects.toThrow('not-set-up is not set up in Google Cloud yet');
    // A service of another environment is not found in this one.
    await expect(plan(dev, apiDev, prod, apiDev)).rejects.toBeInstanceOf(ManagedResourceNotFound);

    // Same image, same settings: nothing to do.
    await harness.pool.query(`UPDATE managed_resources SET spec = $2::jsonb WHERE id = $1`, [apiProd, JSON.stringify(target!.editSpec)]);
    await harness.pool.query(`UPDATE deployments SET image = $2 WHERE managed_resource_id = $1`, [apiProd, DEV_IMAGE]);
    expect((await plan(dev, apiDev, prod)).target).toMatchObject({ service: { id: apiProd }, imageDiffers: false, differences: [], editSpec: null });
  });

  it('refuses another project, the same environment, a service without an image, and an adopted service, each with its reason', async () => {
    await expect(plan(dev, apiDev, elsewhere)).rejects.toThrow(new ServiceCopyRefused('Copying between Google Cloud projects is not supported yet.'));
    await expect(plan(dev, apiDev, dev)).rejects.toThrow('Choose another environment than the one the service is in.');

    const noImage = await service(dev, { ...DEV_SPEC, name: 'empty-dev' });
    // Its page still learns that there is no image, for the menu item's reason.
    expect((await plan(dev, noImage)).source.image).toBeNull();
    await expect(plan(dev, noImage, prod)).rejects.toThrow(new ServiceCopyRefused(COPY_NO_IMAGE_REASON));

    const adopted = await service(dev, { ...DEV_SPEC, name: 'legacy' }, { image: DEV_IMAGE, adopted: true });
    await expect(plan(dev, adopted)).rejects.toThrow(new ServiceCopyRefused('Only a service Soldeck created can be copied to another environment.'));
    await expect(plan(dev, adopted, prod)).rejects.toBeInstanceOf(ServiceCopyRefused);

    // An environment of another Application, and ids that name nothing.
    const { rows: [stage] } = await harness.pool.query<{ id: string }>(`SELECT id FROM environments WHERE name = 'stage'`);
    await expect(plan(dev, apiDev, stage!.id)).rejects.toBeInstanceOf(EnvironmentNotFound);
    await expect(plan(dev, '00000000-0000-4000-8000-000000000000')).rejects.toBeInstanceOf(ManagedResourceNotFound);
    await expect(plan('not-an-id', apiDev)).rejects.toBeInstanceOf(EnvironmentNotFound);
  });

  it('a project the account cannot reach is no candidate, and is not found as a source or a target', async () => {
    const restricted: ActorContext = { ...actor, hiddenCloudTargetIds: [otherProjectId] };
    expect((await serviceCopyPlan(harness.pool, restricted, dev, apiDev)).candidates.map(candidate => candidate.name)).toEqual(['prod']);
    await expect(serviceCopyPlan(harness.pool, restricted, dev, apiDev, elsewhere)).rejects.toBeInstanceOf(EnvironmentNotFound);
    const there = await service(elsewhere, { ...DEV_SPEC, name: 'api-elsewhere' }, { image: DEV_IMAGE });
    await expect(serviceCopyPlan(harness.pool, restricted, elsewhere, there)).rejects.toBeInstanceOf(EnvironmentNotFound);
  });

  it('the route answers the plan, 404 for what is not there and 409 with the reason for a copy that cannot be made', async () => {
    const ask = async (environmentId: string, serviceId: string, query = '') => {
      const response = await getServiceCopyPlan(environmentId, serviceId,
        new Request(`http://127.0.0.1:3000/api/environments/${environmentId}/services/${serviceId}/copy-plan${query}`),
        (who, ...ids) => serviceCopyPlan(harness.pool, who, ...ids));
      return { status: response.status, body: await response.json() as Record<string, unknown>, cache: response.headers.get('cache-control') };
    };
    const listed = await ask(dev, apiDev);
    expect(listed).toMatchObject({ status: 200, cache: 'no-store', body: { source: { image: DEV_IMAGE }, target: null } });
    expect(await ask(dev, apiDev, `?targetEnvironmentId=${prod}&targetServiceId=new`)).toMatchObject({
      status: 200, body: { target: { environmentName: 'prod', service: null, suggestedName: null } },
    });
    expect(await ask(dev, apiDev, `?targetEnvironmentId=${prod}`)).toMatchObject({ status: 200, body: { target: { service: { name: 'api-prod' } } } });
    expect(await ask(dev, apiDev, `?targetEnvironmentId=${elsewhere}`)).toEqual({
      status: 409, body: { error: 'Copying between Google Cloud projects is not supported yet.' }, cache: 'no-store',
    });
    expect(await ask(dev, '00000000-0000-4000-8000-000000000000')).toMatchObject({ status: 404, body: { error: 'Service not found.' } });
    expect(await ask('00000000-0000-4000-8000-000000000000', apiDev)).toMatchObject({ status: 404, body: { error: 'Environment not found.' } });
    expect(await ask(dev, apiDev, '?targetEnvironmentId=nope')).toMatchObject({ status: 404, body: { error: 'Environment not found.' } });
  });

  it('a copied image is kept while a new service still waits to deploy it: by a teardown of the source and by the image cleanup', async () => {
    const waiting = `europe-west1-docker.pkg.dev/acme-copy/soldeck/api-dev@${digest('c')}`;
    const ended = `europe-west1-docker.pkg.dev/acme-copy/soldeck/api-dev@${digest('d')}`;
    const discarded = `europe-west1-docker.pkg.dev/acme-copy/soldeck/api-dev@${digest('e')}`;
    const fresh = await service(prod, { ...PROD_SPEC, name: 'fresh-prod' }, { setUp: false });
    const change = (status: string, deploy: Record<string, unknown>) => harness.pool.query(
      `INSERT INTO structural_changes (organization_id, environment_id, resource_id, action, status, github_deploy)
       VALUES ($1, $2, $3, 'plan_apply', $4, $5::jsonb)`, [DEFAULT_ORGANIZATION_ID, prod, fresh, status, JSON.stringify(deploy)]);
    // The change of a new service in prod carries its first image; no deployment exists before the service is set up.
    await change('awaiting_confirmation', { kind: 'image', image: waiting, promote: true });
    await change('failed', { kind: 'image', image: ended, ended: 'replaced' });
    await change('discarded', { kind: 'image', image: discarded });

    // Deleting dev keeps what prod runs (its deployments) and what prod still waits to deploy.
    const kept = await findOtherEnvironmentImageDigests(harness.pool, DEFAULT_ORGANIZATION_ID, dev, ['acme-copy']);
    expect(kept).toContain(waiting);
    expect(kept).toContain(DEV_IMAGE);
    expect(kept).not.toContain(ended);
    expect(kept).not.toContain(discarded);
    // Seen from prod, nothing of dev's own waiting work is needed.
    expect(await findOtherEnvironmentImageDigests(harness.pool, DEFAULT_ORGANIZATION_ID, prod, ['acme-copy'])).not.toContain(waiting);

    // The cleanup of the shared repository keeps an image that Soldeck's records name; the waiting first image is among them.
    const references = (await imageCleanupReferences(harness.pool, 'acme-copy', 'europe-west1')).join('\n');
    expect(references).toContain(waiting);
    expect(references).toContain(DEV_IMAGE);
    expect(references).not.toContain(discarded);
  });
});
