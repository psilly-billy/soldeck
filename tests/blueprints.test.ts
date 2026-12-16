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
    ['web', 'db', 'config', 'database-url'], ['api', 'worker', 'config'], ['etl', 'data', 'config'],
    ['admin', 'db', 'config', 'database-url'], ['n8n', 'db', 'encryption-key', 'db-password'],
    ['analytics', 'db', 'app-secret', 'database-url'], ['site', 'assets'], ['webhook', 'processor', 'signing-key'],
    ['api', 'db', 'documents', 'config', 'database-url'],
  ];
  expect(BLUEPRINT_CATALOG).toHaveLength(layouts.length);
  for (const [index, blueprint] of BLUEPRINT_CATALOG.entries()) {
    expect(blueprint).toMatchObject({ version: 1, provisioningScope: 'infrastructure' });
    expect(expandBlueprint(blueprint.id, { stackPrefix: 'x'.repeat(32) }).map(resource => resource.spec.name))
      .toEqual(layouts[index].map(key => 'x'.repeat(32) + '-' + key + (['data', 'assets', 'documents'].includes(key) ? '-' + suffix : '')));
  }
  expect(expandBlueprint('api-async-worker', { stackPrefix: 'p', ingress: 'public' })).toMatchObject([
    { resourceType: 'service', spec: { ingress: 'public' } }, { resourceType: 'service', spec: { ingress: 'public', invokers: ['p-api'] } },
    { resourceType: 'secret', spec: { hasValue: false, boundWorkloads: ['p-api', 'p-worker'] } },
  ]);
  expect(expandBlueprint('scheduled-etl', { stackPrefix: 'p' })[0]).toMatchObject({ spec: { schedule: '0 * * * *' } });
  expect(expandBlueprint('web-app-postgres', { stackPrefix: 'p', databaseTier: 'medium' })[1]).toMatchObject({
    resourceType: 'database', spec: { tierPreset: 'medium', boundWorkloads: ['p-web'] },
  });
});

test('rejects invalid names, unsupported parameters and out-of-range schedules', () => {
  for (const fields of [{ stackPrefix: 'x'.repeat(33) }, { stackPrefix: 'a-' }, { stackPrefix: ' a' },
    { image: 'example' }, { value: 'example' }, { databaseTier: 'micro' }, { ingress: 'public' },
    { schedule: '60 * * * *' }, { schedule: '0 24 * * *' }, { schedule: '0 0 0 * *' },
    { schedule: '*/0 * * * *' }, { schedule: '* * * 13 *' }, { schedule: '* * * * 9' }]) {
    expect(() => expandBlueprint('scheduled-etl', { stackPrefix: 'p', ...fields })).toThrow();
  }
  expect(() => expandBlueprint('internal-admin-tool', { stackPrefix: 'p', ingress: 'public' })).toThrow();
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

  // Public is a real choice; the background worker stays Authenticated without public access, whatever the main
  // service is; the admin tool has no choice and is Authenticated.
  const [api, worker] = expandBlueprint('api-async-worker', { stackPrefix: 'p', exposure: 'public' });
  expect(api.spec).toMatchObject({ ingress: 'public', allowUnauthenticated: true });
  expect(serviceExposure(worker.spec)).toBe('authenticated');
  expect(blueprintHasPublicService([api, worker])).toBe(true);
  expect(blueprintHasPublicService(expandBlueprint('api-async-worker', { stackPrefix: 'p' }))).toBe(false);
  expect(serviceExposure(expandBlueprint('internal-admin-tool', { stackPrefix: 'p' })[0].spec)).toBe('authenticated');
  expect(() => expandBlueprint('internal-admin-tool', { stackPrefix: 'p', exposure: 'public' })).toThrow();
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

test('no blueprint offers a database engine Soldeck cannot create', () => {
  // Soldeck creates PostgreSQL only. WordPress needs MySQL or MariaDB, so its starter is gone.
  expect(BLUEPRINT_CATALOG.map(blueprint => blueprint.id)).not.toContain('wordpress-cms');
  expect(BLUEPRINT_CATALOG.some(blueprint => /wordpress|mysql|mariadb/i.test(JSON.stringify(blueprint)))).toBe(false);
  expect(() => parseBlueprintPreviewRequest({ blueprintId: 'wordpress-cms', params: { stackPrefix: 'wp' } }))
    .toThrow(expect.objectContaining({ code: 'blueprint_not_found' }));
});

test('bucket names are unique per launch, stable for one launch, and valid in Google Cloud', () => {
  const bucketName = (id: BlueprintId, requestId: string, stackPrefix = 'wp') =>
    expandFor(id, { stackPrefix }, requestId).find(resource => resource.resourceType === 'bucket')!.spec.name;
  const first = randomUUID();
  for (const id of ['scheduled-etl', 'static-site-spa', 'ai-rag-service'] as const) {
    // The same launch (a preview, then the launch, then a repeated request) names the same bucket.
    expect(bucketName(id, first)).toBe(bucketName(id, first.toUpperCase()));
    expect(bucketName(id, first)).toMatch(/^wp-[a-z]+-[0-9a-z]{5}$/);
    // A second launch, in this project or another, gets another name.
    expect(bucketName(id, randomUUID())).not.toBe(bucketName(id, first));
  }
  // Many launches with the same prefix, even with requestIds one apart: no two share a bucket name.
  const requestIds = Array.from({ length: 1000 }, (_, i) => '00000000-0000-4000-8000-' + i.toString(16).padStart(12, '0'));
  expect(new Set(requestIds.map(requestId => bucketName('static-site-spa', requestId))).size).toBe(1000);
  // The longest prefix with the longest bucket key still fits Soldeck's 48 characters.
  expect(bucketName('ai-rag-service', first, 'x'.repeat(32))).toHaveLength(48);
  // Only the bucket gets an ending: services, databases and secrets keep the names shown in the docs.
  expect(expandFor('ai-rag-service', { stackPrefix: 'wp' }, first).filter(r => r.resourceType !== 'bucket').map(r => r.spec.name))
    .toEqual(['wp-api', 'wp-db', 'wp-config', 'wp-database-url']);
  // Google refuses names starting with "goog" or containing "google": refused before anything is created.
  for (const stackPrefix of ['goog', 'googly', 'my-google', 'g00gle-app']) {
    expect(() => expandFor('static-site-spa', { stackPrefix }, first)).toThrow(expect.objectContaining({ code: 'invalid_blueprint_params' }));
  }
  expect(() => expandFor('web-app-postgres', { stackPrefix: 'googly' }, first)).not.toThrow();
  expect(() => expandFor('static-site-spa', { stackPrefix: 'p' }, 'not-a-uuid')).toThrow();
  // A preview may name its launch; the launch request keeps requiring one.
  expect(parseBlueprintPreviewRequest({ blueprintId: 'static-site-spa', params: { stackPrefix: 'p' }, requestId: first.toUpperCase() }))
    .toMatchObject({ requestId: first });
  expect(() => parseBlueprintPreviewRequest({ blueprintId: 'static-site-spa', params: { stackPrefix: 'p' }, requestId: 'x' })).toThrow();
});

test('each blueprint asks for the permission to create what it creates, and to grant a service leave to call another', () => {
  const kindPermission = {
    service: 'run.services.create', job: 'run.jobs.create', database: 'cloudsql.instances.create',
    bucket: 'storage.buckets.create', secret: 'secretmanager.secrets.create',
  };
  for (const blueprint of BLUEPRINT_CATALOG) {
    const resources = expandBlueprint(blueprint.id, { stackPrefix: 'p' });
    const kinds = new Set(resources.map(resource => resource.resourceType));
    const grants = resources.some(resource => resource.resourceType === 'service' && (resource.spec as { invokers?: string[] }).invokers?.length);
    // A database setup also sets the user's password and adds the secrets' versions.
    const setup = blueprint.setup ? ['cloudsql.users.update', 'secretmanager.versions.add'] : [];
    expect([...new Set(blueprint.requiredPermissions)].sort())
      .toEqual([...[...kinds].map(kind => kindPermission[kind]), ...(grants ? ['run.services.setIamPolicy'] : []), ...setup].sort());
  }
  for (const id of ['api-async-worker', 'webhook-receiver'] as const) {
    expect(BLUEPRINT_CATALOG.find(blueprint => blueprint.id === id)!.requiredPermissions).toContain('run.services.setIamPolicy');
  }
  expect(BLUEPRINT_CATALOG.find(blueprint => blueprint.id === 'scheduled-etl')!.requiredPermissions).not.toContain('run.services.create');
});

test('every blueprint service can be reached by someone, and the text says who', () => {
  for (const blueprint of BLUEPRINT_CATALOG) {
    const [main, ...rest] = expandBlueprint(blueprint.id, { stackPrefix: 'p' });
    // A main service nobody outside the project's network can open (Internal by force) would not work as launched.
    if (main.resourceType === 'service' && !blueprint.parameters.some(parameter => parameter.key === 'exposure')) {
      expect(serviceExposure(main.spec)).not.toBe('internal');
    }
    const second = rest.find(resource => resource.resourceType === 'service');
    if (second) {
      // Reachable by the main service, and by nobody without permission: Authenticated, never Public, and
      // the main service is the one service given the invoker role on it.
      expect(serviceExposure(second.spec)).toBe('authenticated');
      expect(second.resourceType === 'service' && second.spec.invokers).toEqual([main.spec.name]);
      expect(blueprint.limitations.join(' ')).toMatch(/only the main service may call it/);
      expect(blueprint.postDeploySteps.join(' ')).toMatch(/SOLDECK_SERVICE_URL_<PREFIX>_(WORKER|PROCESSOR).*ID token/);
    }
  }
});
