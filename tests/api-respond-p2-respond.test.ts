import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { jobDetailHandler } from '../apps/web/src/jobs-api';
import { legacyOperatorRoutes } from '../apps/web/src/legacy-operator-api';
import { managedExtrasRoute } from '../apps/web/src/managed-extras-api';
import { listServices, upsertService } from '../apps/web/src/managed-resources-api';
import { deleteService } from '../apps/web/src/managed-services-api';
import { listOperationsHandler } from '../apps/web/src/operations-api';
import { projectAccessRoute } from '../apps/web/src/project-access-api';
import { projectCreationRoutes } from '../apps/web/src/project-creation-api';
import { projectDeletionRoutes } from '../apps/web/src/project-deletion-api';
import { listProjectManagedResources } from '../apps/web/src/project-resources-api';
import { handleOwnershipRequest } from '../apps/web/src/resource-adoption-api';
import { listDeletedDatabaseBackups } from '../apps/web/src/retained-backups-api';
import { createServiceDomainHandlers } from '../apps/web/src/service-domains-api';
import { stateLocationRoute } from '../apps/web/src/state-location-api';
import { GET as trafficControlsGet, POST as trafficControlsPost } from '../apps/web/src/app/api/services/[origin]/[id]/traffic-controls/route';
import { GET as observeManagedGet } from '../apps/web/src/app/api/environments/[id]/observe/route';
import { linkedRequest } from './access-cookie';

const { getRuntime } = vi.hoisted(() => ({ getRuntime: vi.fn() }));
vi.mock('../apps/web/src/runtime', async importOriginal => ({
  ...(await importOriginal<typeof import('../apps/web/src/runtime')>()),
  getRuntime,
}));

const SECRET = 'secret internal text';
const UUID = '10000000-0000-4000-8000-000000000001';
const UUID_2 = '10000000-0000-4000-8000-000000000002';

const boom = () => new Error(SECRET);
const throwing = async (): Promise<never> => { throw boom(); };
const jsonPost = (url: string, body: unknown) => new Request(url, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

interface ModuleCase {
  name: string;
  invoke: () => Promise<Response>;
  failure: string;
  code?: string;
  /** Default 500. */
  status?: number;
}

const cases: ModuleCase[] = [
  {
    name: 'jobs-api',
    invoke: () => jobDetailHandler(
      new Request(`http://127.0.0.1/api/jobs/managed/${UUID}`),
      { origin: 'managed', id: UUID },
      throwing,
    ),
    failure: 'The Job request failed.',
    code: 'internal_error',
  },
  {
    name: 'legacy-operator-api (GET)',
    invoke: () => legacyOperatorRoutes(throwing).GET(
      new Request(`http://127.0.0.1/api/cloud-targets/${UUID}/legacy-operator`),
      { params: Promise.resolve({ id: UUID }) },
    ),
    failure: 'Soldeck could not check for the old service account. Try again.',
  },
  {
    name: 'legacy-operator-api (REMOVE)',
    invoke: () => legacyOperatorRoutes(throwing).REMOVE(
      jsonPost(`http://127.0.0.1/api/cloud-targets/${UUID}/legacy-operator/remove`, { confirm: true }),
      { params: Promise.resolve({ id: UUID }) },
    ),
    failure: 'Soldeck could not finish removing the old service account. Check it in Google Cloud, then try again.',
  },
  {
    name: 'managed-extras-api (GET)',
    invoke: () => managedExtrasRoute('secret', throwing).GET(
      new Request(`http://127.0.0.1/api/environments/${UUID}/secrets`),
      { params: Promise.resolve({ id: UUID }) },
    ),
    failure: 'Managed Resource request failed. Try again.',
  },
  {
    name: 'managed-extras-api (POST)',
    invoke: () => managedExtrasRoute('secret', throwing).POST(
      jsonPost(`http://127.0.0.1/api/environments/${UUID}/secrets`, { name: 'example-secret' }),
      { params: Promise.resolve({ id: UUID }) },
    ),
    failure: 'Managed Resource request failed. Try again.',
  },
  {
    name: 'managed-resources-api (read)',
    invoke: () => listServices(UUID, throwing, new Request(`http://127.0.0.1/api/environments/${UUID}/services`)),
    failure: 'Managed Resource request failed. Try again.',
  },
  {
    name: 'managed-resources-api (write)',
    invoke: () => upsertService(UUID, jsonPost(`http://127.0.0.1/api/environments/${UUID}/services`, { name: 'example-svc' }), throwing),
    failure: 'Managed Resource request failed. Try again.',
  },
  {
    name: 'managed-services-api',
    invoke: () => deleteService(
      UUID,
      new Request(`http://127.0.0.1/api/environments/${UUID}/services?serviceId=${UUID_2}`, { method: 'DELETE' }),
      throwing,
    ),
    failure: 'Managed Service deletion failed. Try again.',
  },
  {
    name: 'operations-api',
    invoke: () => listOperationsHandler(new Request('http://127.0.0.1/api/operations'), throwing),
    failure: 'Day-2 Operation request failed. Check the Soldeck configuration and try again.',
  },
  {
    name: 'project-access-api',
    invoke: () => projectAccessRoute(throwing).GET(
      new Request(`http://127.0.0.1/api/cloud-targets/${UUID}/access`),
      { params: Promise.resolve({ id: UUID }) },
    ),
    failure: 'Soldeck could not check what your Google account can do in this project. Try again.',
  },
  {
    name: 'project-creation-api (OPTIONS_GET)',
    invoke: () => projectCreationRoutes(throwing).OPTIONS_GET(
      new Request('http://127.0.0.1/api/account/project-creation/options'),
    ),
    failure: 'Soldeck could not ask Google Cloud where a project can be created. Try again in a minute.',
    // Nearly always Google not answering: the status it had before the shared responder.
    status: 503,
  },
  {
    name: 'project-creation-api (POST)',
    invoke: () => projectCreationRoutes(throwing).POST(
      jsonPost('http://127.0.0.1/api/account/project-creation', {
        displayName: 'Example project',
        projectId: 'example-project-001',
        parent: null,
        billingAccount: null,
        defaultRegion: 'us-central1',
      }),
    ),
    failure: 'Soldeck could not start creating the project. Check your project list before you try again.',
  },
  {
    name: 'project-deletion-api',
    invoke: () => projectDeletionRoutes(throwing).PREVIEW(
      new Request(`http://127.0.0.1/api/cloud-targets/${UUID}/deletion`),
      UUID,
    ),
    failure: 'Soldeck could not read what is in this project. Try again.',
  },
  {
    name: 'project-resources-api',
    invoke: () => listProjectManagedResources(
      UUID,
      new Request(`http://127.0.0.1/api/cloud-targets/${UUID}/managed-resources`),
      { listEnvironments: throwing, listManaged: throwing, databaseDetails: throwing },
    ),
    failure: 'Project resources request failed. Try again.',
  },
  {
    name: 'resource-adoption-api',
    invoke: () => handleOwnershipRequest('read', UUID, new Request(`http://127.0.0.1/api/ownership-changes/${UUID}`), throwing),
    failure: 'The ownership change request failed.',
  },
  {
    name: 'retained-backups-api',
    invoke: () => listDeletedDatabaseBackups(
      UUID,
      new Request(`http://127.0.0.1/api/cloud-targets/${UUID}/deleted-database-backups`),
      throwing,
    ),
    failure: 'Soldeck could not reach Google Cloud to read Cloud SQL backups. Check that you are signed in with Google, then try again.',
    status: 502,
  },
  {
    name: 'service-domains-api',
    invoke: () => createServiceDomainHandlers(throwing).GET(
      new Request(`http://127.0.0.1/api/services/managed/${UUID}/domains`),
      { params: Promise.resolve({ origin: 'managed', id: UUID }) },
    ),
    failure: 'The service domain request could not be completed.',
  },
  {
    name: 'state-location-api',
    invoke: () => stateLocationRoute(throwing).detail(
      new Request(`http://127.0.0.1/api/cloud-targets/${UUID}/state-location`),
      { params: Promise.resolve({ id: UUID }) },
    ),
    failure: 'State location request failed. Try again.',
    code: 'internal_error',
  },
  {
    name: 'traffic-controls route (GET)',
    invoke: () => trafficControlsGet(
      linkedRequest(`http://127.0.0.1/api/services/managed/${UUID}/traffic-controls`),
      { params: Promise.resolve({ origin: 'managed', id: UUID }) },
    ),
    failure: 'Service traffic control request failed. Check the Soldeck configuration and try again.',
  },
  {
    name: 'traffic-controls route (POST)',
    invoke: () => trafficControlsPost(
      linkedRequest(`http://127.0.0.1/api/services/managed/${UUID}/traffic-controls`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'resume_auto_promotion' }),
      }),
      { params: Promise.resolve({ origin: 'managed', id: UUID }) },
    ),
    failure: 'Service traffic control request failed. Check the Soldeck configuration and try again.',
  },
  {
    name: 'environments/[id]/observe route (GET)',
    invoke: () => observeManagedGet(
      linkedRequest(`http://127.0.0.1/api/environments/${UUID}/observe?resourceId=${UUID_2}`),
      { params: Promise.resolve({ id: UUID }) },
    ),
    failure: 'Could not observe Managed Resource. Check GCP connectivity and try again.',
  },
];

let errorSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.resetAllMocks();
  getRuntime.mockRejectedValue(boom());
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  errorSpy.mockRestore();
});

test.each(cases)('$name answers an unforeseen error with a request id, hides internal error text, and logs once', async ({ invoke, failure, code, status }) => {
  const response = await invoke();
  expect(response.status).toBe(status ?? 500);
  const raw = await response.text();
  expect(raw).not.toContain(SECRET);
  const body = JSON.parse(raw) as { error: string; code?: string; requestId?: string };
  expect(body).toMatchObject({
    error: failure,
    ...(code ? { code } : {}),
    requestId: expect.any(String),
  });
  expect(body.requestId!.length).toBeGreaterThanOrEqual(8);
  expect(errorSpy).toHaveBeenCalledTimes(1);
  const logged = errorSpy.mock.calls[0].map(String).join(' ');
  expect(logged).toContain(body.requestId!);
  expect(logged).toContain(SECRET);
});
