import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import {
  BLUEPRINT_CATALOG, blueprintHasPublicService, expandBlueprint, parseBlueprintLaunchRequest, parseServiceSpec, serviceExposure,
} from '../packages/core/src';

test('version 1 catalog expands all stacks in order', () => {
  const layouts = [
    ['web', 'db', 'config'], ['api', 'worker', 'config'], ['etl', 'data', 'config'],
    ['admin', 'db', 'config'], ['cms', 'db', 'media', 'config'], ['n8n', 'db', 'encryption-key'],
    ['analytics', 'db', 'config'], ['site', 'assets'], ['webhook', 'processor', 'signing-key'],
    ['api', 'db', 'documents', 'config'],
  ];
  expect(BLUEPRINT_CATALOG).toHaveLength(layouts.length);
  for (const [index, blueprint] of BLUEPRINT_CATALOG.entries()) {
    expect(blueprint).toMatchObject({ version: 1, provisioningScope: 'infrastructure' });
    expect(expandBlueprint(blueprint.id, { stackPrefix: 'x'.repeat(32) }).map(resource => resource.spec.name))
      .toEqual(layouts[index].map(key => 'x'.repeat(32) + '-' + key));
  }
  expect(expandBlueprint('api-async-worker', { stackPrefix: 'p', ingress: 'public' })).toMatchObject([
    { resourceType: 'service', spec: { ingress: 'public' } }, { resourceType: 'service', spec: { ingress: 'private' } },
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

  // Public is a real choice; the background worker stays Internal; the admin tool has no choice and stays Internal.
  const [api, worker] = expandBlueprint('api-async-worker', { stackPrefix: 'p', exposure: 'public' });
  expect(api.spec).toMatchObject({ ingress: 'public', allowUnauthenticated: true });
  expect(serviceExposure(worker.spec)).toBe('internal');
  expect(blueprintHasPublicService([api, worker])).toBe(true);
  expect(blueprintHasPublicService(expandBlueprint('api-async-worker', { stackPrefix: 'p' }))).toBe(false);
  expect(serviceExposure(expandBlueprint('internal-admin-tool', { stackPrefix: 'p' })[0].spec)).toBe('internal');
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
