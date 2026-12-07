import { afterEach, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  createDatabase: vi.fn(() => ({ end: vi.fn() })),
  migrate: vi.fn(async () => {}),
  startQueue: vi.fn(async () => ({})),
  applications: vi.fn((_pool, orgId) => ({ orgId, kind: 'applications' })),
  cloudTargets: vi.fn((_pool, _boss, orgId) => ({ orgId, kind: 'cloudTargets' })),
  externalResources: vi.fn((_pool, _boss, orgId) => ({ orgId, kind: 'externalResources' })),
}));
vi.mock('../packages/db/src/index', () => ({
  ...mocks,
  DEFAULT_ORGANIZATION_ID: 'org',
  LOCAL_DATABASE_URL: 'postgres://unused',
  DATABASE_SCHEMA_VERSION: 44,
}));

afterEach(() => {
  delete (globalThis as Record<string, unknown>).__soldeckDevelopmentRuntime;
  delete (globalThis as Record<string, unknown>).__soldeckDevelopmentUpgrade;
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  vi.resetModules();
});

test('a running version-29 runtime upgrades its existing pool before serving new code', async () => {
  vi.stubEnv('NODE_ENV', 'development');
  const cached = { pool: { end: vi.fn() }, boss: {}, schemaVersion: 29 };
  (globalThis as Record<string, unknown>).__soldeckDevelopmentRuntime = Promise.resolve(cached);
  const { getRuntime } = await import('../apps/web/src/runtime');
  await Promise.all([getRuntime(), getRuntime()]);
  expect(mocks.migrate).toHaveBeenCalledExactlyOnceWith(cached.pool);
  expect(cached.schemaVersion).toBe(44);
  expect(mocks.createDatabase).not.toHaveBeenCalled();
});

test('development module reloads reuse pools and queue workers', async () => {
  vi.stubEnv('NODE_ENV', 'development');
  vi.stubEnv('SOLDECK_USE_FAKE_CLOUD', 'true');
  const first = await (await import('../apps/web/src/runtime')).getRuntime();
  vi.resetModules();
  const reloaded = await (await import('../apps/web/src/runtime')).getRuntime();
  expect(reloaded).toBe(first);
  expect(mocks.createDatabase).toHaveBeenCalledTimes(1);
  expect(mocks.startQueue).toHaveBeenCalledTimes(1);
});

test('failed development initialization can be retried', async () => {
  vi.stubEnv('NODE_ENV', 'development');
  mocks.migrate.mockRejectedValueOnce(new Error('database unavailable'));
  const { getRuntime } = await import('../apps/web/src/runtime');
  await expect(getRuntime()).rejects.toThrow('database unavailable');
  await expect(getRuntime()).resolves.toBeDefined();
  expect(mocks.createDatabase).toHaveBeenCalledTimes(2);
});

test('service factories are request-scoped by actor organizationId and do not cache default org singletons', async () => {
  vi.stubEnv('NODE_ENV', 'test');
  vi.stubEnv('SOLDECK_USE_FAKE_CLOUD', 'true');
  const runtimeMod = await import('../apps/web/src/runtime');

  const actorA = { actor: 'alice@example.com', organizationId: '11111111-1111-4111-8111-111111111111' };
  const actorB = { actor: 'bob@example.com', organizationId: '22222222-2222-4222-8222-222222222222' };

  const appsA = await runtimeMod.getApplicationsRuntime(actorA);
  const appsB = await runtimeMod.getApplicationsRuntime(actorB);
  const targetsA = await runtimeMod.getCloudTargets(actorA);
  const targetsB = await runtimeMod.getCloudTargets(actorB);
  const extA = await runtimeMod.getExternalResourcesRuntime(actorA);
  const extB = await runtimeMod.getExternalResourcesRuntime(actorB);

  expect(appsA).toEqual({ orgId: actorA, kind: 'applications' });
  expect(appsB).toEqual({ orgId: actorB, kind: 'applications' });
  expect(targetsA).toEqual({ orgId: actorA, kind: 'cloudTargets' });
  expect(targetsB).toEqual({ orgId: actorB, kind: 'cloudTargets' });
  expect(extA).toEqual({ orgId: actorA, kind: 'externalResources' });
  expect(extB).toEqual({ orgId: actorB, kind: 'externalResources' });
  expect(mocks.createDatabase).toHaveBeenCalledTimes(1);
});

test('stale cached development runtime missing schemaVersion is upgraded in-place', async () => {
  vi.stubEnv('NODE_ENV', 'development');
  const stalePool = { end: vi.fn() };
  const staleBoss = {};
  (globalThis as Record<string, unknown>).__soldeckDevelopmentRuntime = Promise.resolve({
    pool: stalePool,
    boss: staleBoss,
  });

  const runtimeMod = await import('../apps/web/src/runtime');
  const actor = { actor: 'alice@example.com', organizationId: '11111111-1111-4111-8111-111111111111' };
  await runtimeMod.getCloudTargets(actor);

  expect(mocks.migrate).toHaveBeenCalledTimes(1);
  expect(mocks.migrate).toHaveBeenCalledWith(stalePool);
  expect(mocks.cloudTargets).toHaveBeenCalledWith(stalePool, staleBoss, actor);
  expect(mocks.createDatabase).not.toHaveBeenCalled();

  // Subsequent call does not re-run migrate
  await runtimeMod.getCloudTargets(actor);
  expect(mocks.migrate).toHaveBeenCalledTimes(1);
});
