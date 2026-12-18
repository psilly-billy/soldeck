import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import {
  BLUEPRINT_CATALOG, blueprintBucketSuffix, blueprintHasPublicService, expandBlueprint as expandFor, parseBlueprintLaunchRequest,
  parseBlueprintPreviewRequest, parseServiceSpec, serviceExposure, type BlueprintId,
} from '../packages/core/src';

const launchId = randomUUID();
const expandBlueprint = (id: BlueprintId, input: unknown) => expandFor(id, input, launchId);
const suffix = blueprintBucketSuffix(launchId);

test('version 1 catalog expands all stacks in order', () => {
  const layouts = [
    ['web', 'db', 'config', 'database-url'],
    ['etl', 'data', 'config'],
    ['n8n', 'db', 'encryption-key', 'db-password'],
    ['analytics', 'db', 'app-secret', 'database-url'],
  ];
  expect(BLUEPRINT_CATALOG).toHaveLength(layouts.length);
  for (const [index, blueprint] of BLUEPRINT_CATALOG.entries()) {
    expect(blueprint).toMatchObject({ version: 1, provisioningScope: 'infrastructure' });
    expect(expandBlueprint(blueprint.id, { stackPrefix: 'x'.repeat(32) }).map(resource => resource.spec.name))
      .toEqual(layouts[index].map(key => 'x'.repeat(32) + '-' + key + (key === 'data' ? '-' + suffix : '')));
  }
  expect(expandBlueprint('scheduled-etl', { stackPrefix: 'p' })[0]).toMatchObject({ spec: { schedule: '0 * * * *' } });
  expect(expandBlueprint('web-app-postgres', { stackPrefix: 'p', databaseTier: 'medium' })[1]).toMatchObject({
    resourceType: 'database', spec: { tierPreset: 'medium', boundWorkloads: ['p-web'] },
  });
});

test('rejects invalid names, unsupported parameters and out-of-range schedules', () => {
  for (const fields of [{ stackPrefix: 'x'.repeat(33) }, { stackPrefix: 'a-' }, { stackPrefix: ' a' },
    { image: 'example' }, { value: 'example' }, { databaseTier: 'micro' }, { ingress: 'public' }, { keepRunning: true },
    { schedule: '60 * * * *' }, { schedule: '0 24 * * *' }, { schedule: '0 0 0 * *' },
    { schedule: '*/0 * * * *' }, { schedule: '* * * 13 *' }, { schedule: '* * * * 9' }]) {
    expect(() => expandBlueprint('scheduled-etl', { stackPrefix: 'p', ...fields })).toThrow();
  }
  expect(() => expandBlueprint('web-app-postgres', { stackPrefix: 'p', keepRunning: true })).toThrow();
  expect(() => expandBlueprint('n8n-automation', { stackPrefix: 'p', keepRunning: 'yes' })).toThrow();
  expect(() => parseBlueprintLaunchRequest({ blueprintId: 'scheduled-etl', params: { stackPrefix: 'p' }, requestId: 'no' })).toThrow();
  expect(parseBlueprintLaunchRequest({
    blueprintId: 'scheduled-etl', params: { stackPrefix: 'p', schedule: ' */5  2-4 * * 1,3 ' }, requestId: randomUUID(),
  }).params.schedule).toBe('*/5 2-4 * * 1,3');
});


test('the main service defaults to Authenticated; older ingress requests keep their meaning', () => {
  const authenticated = expandBlueprint('web-app-postgres', { stackPrefix: 'p' })[0];
  expect(authenticated.spec).toMatchObject({ ingress: 'public' });
  expect(authenticated.spec).not.toHaveProperty('allowUnauthenticated');
  expect(serviceExposure(authenticated.spec)).toBe('authenticated');
  expect(BLUEPRINT_CATALOG.find(blueprint => blueprint.id === 'web-app-postgres')!.parameters)
    .toContainEqual(expect.objectContaining({ key: 'exposure', default: 'authenticated', options: ['internal', 'authenticated', 'public'] }));

  // A request in the older `ingress` form expands to exactly the spec it always did.
  const legacyPrivate = expandBlueprint('web-app-postgres', { stackPrefix: 'p', ingress: 'private' })[0].spec;
  expect(legacyPrivate).toEqual(expandBlueprint('web-app-postgres', { stackPrefix: 'p', exposure: 'internal' })[0].spec);
  expect(legacyPrivate).toMatchObject({ ingress: 'private' });
  expect(legacyPrivate).not.toHaveProperty('allowUnauthenticated');
  expect(serviceExposure(expandBlueprint('web-app-postgres', { stackPrefix: 'p', ingress: 'public' })[0].spec)).toBe('authenticated');
  expect(() => expandBlueprint('web-app-postgres', { stackPrefix: 'p', ingress: 'public', exposure: 'public' })).toThrow();
  expect(() => expandBlueprint('web-app-postgres', { stackPrefix: 'p', exposure: 'everyone' })).toThrow();

  const pub = expandBlueprint('web-app-postgres', { stackPrefix: 'p', exposure: 'public' });
  expect(pub[0].spec).toMatchObject({ ingress: 'public', allowUnauthenticated: true });
  expect(blueprintHasPublicService(pub)).toBe(true);
  expect(blueprintHasPublicService(expandBlueprint('web-app-postgres', { stackPrefix: 'p' }))).toBe(false);
});

test('an existing Blueprint service stored without an exposure keeps its access when it is planned again', () => {
  // Version 1 stored the old default (private ingress, no allowUnauthenticated); re-parsing never adds or changes access.
  const stored = { name: 'p-web', port: 8080, cpuPreset: '1', memoryPreset: '512Mi', minInstances: 0, maxInstances: 3,
    ingress: 'private', computeDriver: 'cloud_run' };
  expect(parseServiceSpec(stored)).toEqual(stored);
  expect(serviceExposure(parseServiceSpec(stored))).toBe('internal');
  const storedAuthenticated = { ...stored, ingress: 'public' };
  expect(parseServiceSpec(storedAuthenticated)).toEqual(storedAuthenticated);
});

test('a launch request may carry the Public confirmation, and nothing else extra', () => {
  const base = { blueprintId: 'web-app-postgres', params: { stackPrefix: 'p', exposure: 'public' }, requestId: randomUUID() };
  expect(parseBlueprintLaunchRequest(base)).not.toHaveProperty('confirmPublicAccess');
  expect(parseBlueprintLaunchRequest({ ...base, confirmPublicAccess: true })).toMatchObject({ confirmPublicAccess: true });
  expect(() => parseBlueprintLaunchRequest({ ...base, confirmPublicAccess: 'yes' })).toThrow();
});

test('removed blueprints are absent from the catalog and refused for new launches', () => {
  for (const removed of ['wordpress-cms', 'internal-admin-tool', 'api-async-worker', 'webhook-receiver', 'static-site-spa', 'ai-rag-service']) {
    expect(BLUEPRINT_CATALOG.map(blueprint => blueprint.id)).not.toContain(removed);
    expect(() => parseBlueprintPreviewRequest({ blueprintId: removed, params: { stackPrefix: 'p' } }))
      .toThrow(expect.objectContaining({ code: 'blueprint_not_found' }));
  }
  expect(BLUEPRINT_CATALOG.some(blueprint => /wordpress|mysql|mariadb/i.test(JSON.stringify(blueprint)))).toBe(false);
});

test('bucket names are unique per launch, stable for one launch, and valid in Google Cloud', () => {
  const bucketName = (id: BlueprintId, requestId: string, stackPrefix = 'wp') =>
    expandFor(id, { stackPrefix }, requestId).find(resource => resource.resourceType === 'bucket')!.spec.name;
  const first = randomUUID();
  // The same launch (a preview, then the launch, then a repeated request) names the same bucket.
  expect(bucketName('scheduled-etl', first)).toBe(bucketName('scheduled-etl', first.toUpperCase()));
  expect(bucketName('scheduled-etl', first)).toMatch(/^wp-data-[0-9a-z]{5}$/);
  // A second launch, in this project or another, gets another name.
  expect(bucketName('scheduled-etl', randomUUID())).not.toBe(bucketName('scheduled-etl', first));
  // Many launches with the same prefix, even with requestIds one apart: no two share a bucket name.
  const requestIds = Array.from({ length: 1000 }, (_, i) => '00000000-0000-4000-8000-' + i.toString(16).padStart(12, '0'));
  expect(new Set(requestIds.map(requestId => bucketName('scheduled-etl', requestId))).size).toBe(1000);
  // The longest prefix with the bucket key still fits Soldeck's 48 characters.
  expect(bucketName('scheduled-etl', first, 'x'.repeat(32)).length).toBeLessThanOrEqual(48);
  // Only the bucket gets an ending: jobs and secrets keep the names shown in the docs.
  expect(expandFor('scheduled-etl', { stackPrefix: 'wp' }, first).filter(r => r.resourceType !== 'bucket').map(r => r.spec.name))
    .toEqual(['wp-etl', 'wp-config']);
  // Google refuses names starting with "goog" or containing "google": refused before anything is created.
  for (const stackPrefix of ['goog', 'googly', 'my-google', 'g00gle-app']) {
    expect(() => expandFor('scheduled-etl', { stackPrefix }, first)).toThrow(expect.objectContaining({ code: 'invalid_blueprint_params' }));
  }
  expect(() => expandFor('web-app-postgres', { stackPrefix: 'googly' }, first)).not.toThrow();
  expect(() => expandFor('scheduled-etl', { stackPrefix: 'p' }, 'not-a-uuid')).toThrow();
  // A preview may name its launch; the launch request keeps requiring one.
  expect(parseBlueprintPreviewRequest({ blueprintId: 'scheduled-etl', params: { stackPrefix: 'p' }, requestId: first.toUpperCase() }))
    .toMatchObject({ requestId: first });
  expect(() => parseBlueprintPreviewRequest({ blueprintId: 'scheduled-etl', params: { stackPrefix: 'p' }, requestId: 'x' })).toThrow();
});

test('each blueprint asks for the permission to create what it creates', () => {
  const kindPermission = {
    service: 'run.services.create', job: 'run.jobs.create', database: 'cloudsql.instances.create',
    bucket: 'storage.buckets.create', secret: 'secretmanager.secrets.create',
  };
  for (const blueprint of BLUEPRINT_CATALOG) {
    const resources = expandBlueprint(blueprint.id, { stackPrefix: 'p' });
    const kinds = new Set(resources.map(resource => resource.resourceType));
    // A database setup also sets the user's password and adds the secrets' versions.
    const setup = blueprint.setup ? ['cloudsql.users.update', 'secretmanager.versions.add'] : [];
    expect([...new Set(blueprint.requiredPermissions)].sort())
      .toEqual([...[...kinds].map(kind => kindPermission[kind]), ...setup].sort());
  }
  expect(BLUEPRINT_CATALOG.find(blueprint => blueprint.id === 'scheduled-etl')!.requiredPermissions).not.toContain('run.services.create');
});
