import { afterEach, expect, test, vi } from 'vitest';
import {
  listProjectDatabaseStates, listProjectManagedResources, MAX_DATABASE_STATES, type ProjectResourcesDeps,
} from '../apps/web/src/project-resources-api';
import { EnvironmentNotFound, type ManagedResource } from '../packages/core/src';
import { DEFAULT_ORGANIZATION_ID } from '../packages/db/src';

const organizationId = DEFAULT_ORGANIZATION_ID;
const targetId = '11111111-1111-4111-8111-111111111111';

function request(path = '/') {
  return new Request(`http://localhost${path}`);
}

const row = (environmentId: string, resourceType: ManagedResource['resourceType'], name: string) =>
  ({ id: `${environmentId}-${name}`, environmentId, resourceType, name }) as ManagedResource;

function deps(overrides: Partial<ProjectResourcesDeps> = {}): ProjectResourcesDeps {
  return {
    listEnvironments: vi.fn(async () => [{ id: 'env-a' }, { id: 'env-b' }]),
    listManaged: vi.fn(async (_actor, environmentId: string) => [
      row(environmentId, 'bucket', 'assets'), row(environmentId, 'database', 'db'), row(environmentId, 'service', 'web'),
    ]),
    databaseDetails: vi.fn(async (_actor, id: string) => {
      if (id === 'broken') throw new Error('Cloud SQL unavailable');
      return { state: 'RUNNABLE', activationPolicy: 'ALWAYS', diskSizeGb: 10, name: id };
    }),
    ...overrides,
  };
}

afterEach(() => vi.unstubAllEnvs());

test('returns every Environment of the project in one response, in the per-Environment list order', async () => {
  const services = deps();
  const response = await listProjectManagedResources(targetId, request(), services);
  expect(response.status).toBe(200);
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  const body = await response.json() as { resources: ManagedResource[]; failedEnvironments: unknown[] };
  expect(body.resources.map(resource => resource.id)).toEqual([
    'env-a-web', 'env-a-db', 'env-a-assets', 'env-b-web', 'env-b-db', 'env-b-assets',
  ]);
  expect(body.failedEnvironments).toEqual([]);
  expect(services.listEnvironments).toHaveBeenCalledWith(expect.objectContaining({ organizationId }), targetId);

  const missing = deps({ listEnvironments: vi.fn(async () => { throw new EnvironmentNotFound('Project not found.'); }) });
  expect((await listProjectManagedResources(targetId, request(), missing)).status).toBe(404);
});

test('returns the Environments it could read and reports each one it could not', async () => {
  const services = deps({
    listEnvironments: vi.fn(async () => [{ id: 'env-a' }, { id: 'env-b' }, { id: 'env-c' }]),
    listManaged: vi.fn(async (_actor, environmentId: string) => {
      if (environmentId === 'env-b') throw new Error('connection reset by peer');
      if (environmentId === 'env-c') throw new EnvironmentNotFound('gone');
      return [row(environmentId, 'service', 'web')];
    }),
  });
  const response = await listProjectManagedResources(targetId, request(), services);
  expect(response.status).toBe(200);
  const body = await response.json() as { resources: ManagedResource[]; failedEnvironments: unknown[] };
  expect(body.resources.map(resource => resource.id)).toEqual(['env-a-web']);
  // The raw cause stays on the server.
  expect(body.failedEnvironments).toEqual([
    { environmentId: 'env-b', error: "Soldeck couldn't read this environment's resources. Try again." },
    { environmentId: 'env-c', error: 'This environment no longer exists.' },
  ]);
});

test('reads only the listed Environments, to retry the ones that failed', async () => {
  const services = deps();
  const response = await listProjectManagedResources(targetId, request('/?environments=env-b'), services);
  const body = await response.json() as { resources: ManagedResource[] };
  expect(body.resources.map(resource => resource.environmentId)).toEqual(['env-b', 'env-b', 'env-b']);
  expect(services.listManaged).toHaveBeenCalledTimes(1);
  expect((await listProjectManagedResources(targetId, request('/?environments='), services)).status).toBe(400);
  expect((await listProjectManagedResources(targetId, request('/?environments=../x'), services)).status).toBe(400);
});

test('returns the live state of every requested database in one response, leaving out the ones it cannot read', async () => {
  const services = deps();
  const response = await listProjectDatabaseStates(targetId, request('/?ids=db-1,broken,db-1,db-2'), services);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ states: {
    'db-1': { state: 'RUNNABLE', activationPolicy: 'ALWAYS', diskSizeGb: 10 },
    'db-2': { state: 'RUNNABLE', activationPolicy: 'ALWAYS', diskSizeGb: 10 },
  } });
  expect(services.databaseDetails).toHaveBeenCalledTimes(3);

  const tooMany = Array.from({ length: MAX_DATABASE_STATES + 1 }, (_, index) => `db-${index}`).join(',');
  expect((await listProjectDatabaseStates(targetId, request(`/?ids=${tooMany}`), services)).status).toBe(400);
  expect((await listProjectDatabaseStates(targetId, request('/?ids=../x'), services)).status).toBe(400);
  expect(await (await listProjectDatabaseStates(targetId, request('/'), services)).json()).toEqual({ states: {} });
});
