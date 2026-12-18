import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { accountDiscoveryRoutes } from '../apps/web/src/account-discovery-api';
import { queryActivity } from '../apps/web/src/activity-api';
import { apisRoute } from '../apps/web/src/apis-api';
import { createApplication, listApplications } from '../apps/web/src/applications-api';
import { queryAuditLog } from '../apps/web/src/audit-log-api';
import { listCloudTargetAudits } from '../apps/web/src/audit-teardown-api';
import { billingRoute } from '../apps/web/src/billing-api';
import { previewBlueprint } from '../apps/web/src/blueprints-api';
import { bucketsRoute } from '../apps/web/src/buckets-api';
import { listCloudTargets } from '../apps/web/src/cloud-target-api';
import { databaseAdminHandler } from '../apps/web/src/database-admin-api';
import { listDeployments, postDeployment, rollbackDeployment } from '../apps/web/src/deployments-api';
import { getDiscoverySchedule } from '../apps/web/src/drift-review-api';
import { getDiscoveryStatus, listExternalResources } from '../apps/web/src/external-resources-api';
import { githubAppPicker } from '../apps/web/src/github-app-api';
import { postGitHubDeploy } from '../apps/web/src/github-deploy-api';
import { iamRoute } from '../apps/web/src/iam-api';
import { jobDetailHandler } from '../apps/web/src/jobs-api';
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
const ID = '10000000-0000-4000-8000-000000000001';
const ID_2 = '10000000-0000-4000-8000-000000000002';
const BASE = 'http://127.0.0.1:3000';

const boom = () => new Error(SECRET);
const throwing = async (): Promise<never> => { throw boom(); };
const get = (path: string) => new Request(`${BASE}${path}`);
const jsonPost = (path: string, body: unknown) => new Request(`${BASE}${path}`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

interface ModuleCase {
  name: string;
  call: () => Promise<Response>;
  failure: string;
  code?: string;
  /** Default 500. */
  status?: number;
}

const CASES: readonly ModuleCase[] = [
  {
    name: 'account-discovery-api',
    call: () => accountDiscoveryRoutes(throwing).GET(get('/api/account/discovery')),
    failure: 'Soldeck could not list your Google Cloud projects. Try again in a minute.',
    status: 503,
  },
  {
    name: 'activity-api',
    call: () => queryActivity(get('/api/activity'), throwing),
    failure: 'Activity request failed. Try again.',
  },
  {
    name: 'apis-api',
    call: () => apisRoute(throwing).list(get(`/api/cloud-targets/${ID}/apis`), { params: Promise.resolve({ id: ID }) }),
    failure: 'Google Cloud did not answer the request to list or change APIs. Try again.',
    code: 'provider_error',
  },
  {
    name: 'applications-api (read)',
    call: () => listApplications(throwing, get('/api/applications')),
    failure: 'Environment request failed. Try again.',
  },
  {
    name: 'applications-api (write)',
    call: () => createApplication(jsonPost('/api/applications', { name: 'app' }), throwing),
    failure: 'Environment request failed. Try again.',
  },
  {
    name: 'audit-log-api',
    call: () => queryAuditLog(get('/api/audit-log'), throwing),
    failure: 'Audit Log request failed. Try again.',
  },
  {
    name: 'audit-teardown-api',
    call: () => listCloudTargetAudits(ID, throwing, get(`/api/cloud-targets/${ID}/audits`)),
    failure: 'Audit or teardown Operation failed. Try again.',
  },
  {
    name: 'billing-api',
    call: () => billingRoute(throwing).detail(get(`/api/cloud-targets/${ID}/billing`), { params: Promise.resolve({ id: ID }) }),
    failure: 'Billing request failed. Try again.',
    code: 'internal_error',
  },
  {
    name: 'blueprints-api',
    call: () => previewBlueprint(
      ID,
      jsonPost(`/api/environments/${ID}/blueprints/preview`, { blueprintId: 'scheduled-etl', params: { stackPrefix: 'demo' } }),
      throwing,
    ),
    failure: 'Blueprint request failed. Try again.',
    code: 'internal_error',
  },
  {
    name: 'buckets-api',
    call: () => bucketsRoute(throwing).detail(get(`/api/buckets/managed/${ID}`), { params: Promise.resolve({ origin: 'managed', id: ID }) }),
    failure: 'Bucket request failed. Try again.',
    code: 'internal_error',
  },
  {
    name: 'cloud-target-api',
    call: () => listCloudTargets(throwing, get('/api/cloud-targets')),
    failure: 'Project request failed. Try again.',
  },
  {
    name: 'database-admin-api',
    call: () => databaseAdminHandler(ID, 'details', get(`/api/databases/${ID}`), throwing),
    failure: 'Database administration request failed.',
  },
  {
    name: 'deployments-api (list)',
    call: () => listDeployments(ID, get(`/api/environments/${ID}/deployments`), throwing),
    failure: 'Deployment request failed. Try again.',
  },
  {
    name: 'deployments-api (post)',
    call: () => postDeployment(
      ID,
      jsonPost(`/api/environments/${ID}/deployments`, { managedResourceId: ID, action: 'deploy' }),
      throwing,
    ),
    failure: 'Deployment request failed. Try again.',
  },
  {
    name: 'deployments-api (rollback)',
    call: () => rollbackDeployment(ID, jsonPost(`/api/deployments/${ID}/rollback`, { expectedEtag: 'etag-1' }), throwing),
    failure: 'Deployment request failed. Try again.',
  },
  {
    name: 'drift-review-api',
    call: () => getDiscoverySchedule(ID, get(`/api/cloud-targets/${ID}/discovery-schedule`), throwing),
    failure: 'Outside-change review request failed. Try again.',
  },
  {
    name: 'external-resources-api',
    call: () => listExternalResources(get('/api/external-resources'), throwing),
    failure: 'External Resource request failed. Try again.',
  },
  {
    name: 'external-resources-api (discovery status)',
    call: () => getDiscoveryStatus(ID, ID_2, get(`/api/cloud-targets/${ID}/discovery/${ID_2}`), throwing),
    failure: 'Discovery status could not be loaded.',
  },
  {
    name: 'github-app-api',
    call: () => githubAppPicker(get(`/api/github/app/installations?serviceId=${ID}`)),
    failure: 'GitHub App request failed. Try again.',
  },
  {
    name: 'github-deploy-api',
    call: () => postGitHubDeploy(ID, jsonPost(`/api/environments/${ID}/github-deploy`, {}), throwing),
    failure: 'GitHub deployment request failed. Try again.',
  },
  {
    name: 'iam-api',
    call: () => iamRoute(throwing).detail(get(`/api/cloud-targets/${ID}/iam`), { params: Promise.resolve({ id: ID }) }),
    failure: 'IAM request failed.',
    code: 'internal_error',
  },
  {
    name: 'jobs-api',
    call: () => jobDetailHandler(
      get(`/api/jobs/managed/${ID}`),
      { origin: 'managed', id: ID },
      throwing,
    ),
    failure: 'The Job request failed.',
    code: 'internal_error',
  },
  {
    name: 'managed-extras-api (GET)',
    call: () => managedExtrasRoute('secret', throwing).GET(
      get(`/api/environments/${ID}/secrets`),
      { params: Promise.resolve({ id: ID }) },
    ),
    failure: 'Managed Resource request failed. Try again.',
  },
  {
    name: 'managed-extras-api (POST)',
    call: () => managedExtrasRoute('secret', throwing).POST(
      jsonPost(`/api/environments/${ID}/secrets`, { name: 'example-secret' }),
      { params: Promise.resolve({ id: ID }) },
    ),
    failure: 'Managed Resource request failed. Try again.',
  },
  {
    name: 'managed-resources-api (read)',
    call: () => listServices(ID, throwing, get(`/api/environments/${ID}/services`)),
    failure: 'Managed Resource request failed. Try again.',
  },
  {
    name: 'managed-resources-api (write)',
    call: () => upsertService(ID, jsonPost(`/api/environments/${ID}/services`, { name: 'example-svc' }), throwing),
    failure: 'Managed Resource request failed. Try again.',
  },
  {
    name: 'managed-services-api',
    call: () => deleteService(
      ID,
      new Request(`${BASE}/api/environments/${ID}/services?serviceId=${ID_2}`, { method: 'DELETE' }),
      throwing,
    ),
    failure: 'Managed Service deletion failed. Try again.',
  },
  {
    name: 'operations-api',
    call: () => listOperationsHandler(get('/api/operations'), throwing),
    failure: 'Operation request failed. Try again.',
  },
  {
    name: 'project-access-api',
    call: () => projectAccessRoute(throwing).GET(
      get(`/api/cloud-targets/${ID}/access`),
      { params: Promise.resolve({ id: ID }) },
    ),
    failure: 'Soldeck could not check what your Google account can do in this project. Try again.',
  },
  {
    name: 'project-creation-api (OPTIONS_GET)',
    call: () => projectCreationRoutes(throwing).OPTIONS_GET(get('/api/account/project-creation/options')),
    failure: 'Soldeck could not ask Google Cloud where a project can be created. Try again in a minute.',
    // Nearly always Google not answering: the status it had before the shared responder.
    status: 503,
  },
  {
    name: 'project-creation-api (POST)',
    call: () => projectCreationRoutes(throwing).POST(
      jsonPost('/api/account/project-creation', {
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
    call: () => projectDeletionRoutes(throwing).PREVIEW(
      get(`/api/cloud-targets/${ID}/deletion`),
      ID,
    ),
    failure: 'Soldeck could not read what is in this project. Try again.',
  },
  {
    name: 'project-resources-api',
    call: () => listProjectManagedResources(
      ID,
      get(`/api/cloud-targets/${ID}/managed-resources`),
      { listEnvironments: throwing, listManaged: throwing, databaseDetails: throwing },
    ),
    failure: 'Project resources request failed. Try again.',
  },
  {
    name: 'resource-adoption-api',
    call: () => handleOwnershipRequest('read', ID, get(`/api/ownership-changes/${ID}`), throwing),
    failure: 'The ownership change request failed.',
  },
  {
    name: 'retained-backups-api',
    call: () => listDeletedDatabaseBackups(
      ID,
      get(`/api/cloud-targets/${ID}/deleted-database-backups`),
      throwing,
    ),
    failure: 'Soldeck could not reach Google Cloud to read Cloud SQL backups. Check that you are signed in with Google, then try again.',
    status: 502,
  },
  {
    name: 'service-domains-api',
    call: () => createServiceDomainHandlers(throwing).GET(
      get(`/api/services/managed/${ID}/domains`),
      { params: Promise.resolve({ origin: 'managed', id: ID }) },
    ),
    failure: 'The service domain request could not be completed.',
  },
  {
    name: 'state-location-api',
    call: () => stateLocationRoute(throwing).detail(
      get(`/api/cloud-targets/${ID}/state-location`),
      { params: Promise.resolve({ id: ID }) },
    ),
    failure: 'State location request failed. Try again.',
    code: 'internal_error',
  },
  {
    name: 'traffic-controls route (GET)',
    call: () => trafficControlsGet(
      linkedRequest(`${BASE}/api/services/managed/${ID}/traffic-controls`),
      { params: Promise.resolve({ origin: 'managed', id: ID }) },
    ),
    failure: 'Service traffic request failed. Try again.',
  },
  {
    name: 'traffic-controls route (POST)',
    call: () => trafficControlsPost(
      linkedRequest(`${BASE}/api/services/managed/${ID}/traffic-controls`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'resume_auto_promotion' }),
      }),
      { params: Promise.resolve({ origin: 'managed', id: ID }) },
    ),
    failure: 'Service traffic request failed. Try again.',
  },
  {
    name: 'environments/[id]/observe route (GET)',
    call: () => observeManagedGet(
      linkedRequest(`${BASE}/api/environments/${ID}/observe?resourceId=${ID_2}`),
      { params: Promise.resolve({ id: ID }) },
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

describe('shared respond error envelope across API modules', () => {
  test.each(CASES)('$name answers an unforeseen error with a request id, hides internal error text, and logs once', async entry => {
    const response = await entry.call();
    expect(response.status).toBe(entry.status ?? 500);
    const raw = await response.text();
    expect(raw).not.toContain(SECRET);
    const body = JSON.parse(raw) as { error: string; code?: string; requestId?: string };
    expect(body).toMatchObject({
      error: entry.failure,
      ...(entry.code ? { code: entry.code } : {}),
      requestId: expect.any(String),
    });
    expect(body.requestId!.length).toBeGreaterThanOrEqual(8);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    const logged = errorSpy.mock.calls[0].map(String).join(' ');
    expect(logged).toContain(body.requestId!);
    expect(logged).toContain(SECRET);
  });
});
