import { describe, expect, test, vi } from 'vitest';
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

const SECRET = 'secret internal text';
const boom = async (): Promise<never> => { throw new Error(SECRET); };

vi.mock('../apps/web/src/runtime', async () => {
  const actual = await vi.importActual<typeof import('../apps/web/src/runtime')>('../apps/web/src/runtime');
  return {
    ...actual,
    getRuntime: vi.fn(async () => { throw new Error('secret internal text'); }),
  };
});

const ID = '11111111-1111-4111-8111-111111111111';
const ID_2 = '22222222-2222-4222-8222-222222222222';
const BASE = 'http://127.0.0.1:3000';

const get = (path: string) => new Request(`${BASE}${path}`);
const jsonPost = (path: string, body: unknown) => new Request(`${BASE}${path}`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

interface Case {
  name: string;
  call: () => Promise<Response>;
  failure: string;
  status?: number;
  code?: string;
}

const CASES: readonly Case[] = [
  {
    name: 'account-discovery-api',
    call: () => accountDiscoveryRoutes(boom).GET(get('/api/account/discovery')),
    failure: 'Soldeck could not list your Google Cloud projects. Try again in a minute.',
    status: 503,
  },
  {
    name: 'activity-api',
    call: () => queryActivity(get('/api/activity'), boom),
    failure: 'Activity request failed. Try again.',
  },
  {
    name: 'apis-api',
    call: () => apisRoute(boom).list(get(`/api/cloud-targets/${ID}/apis`), { params: Promise.resolve({ id: ID }) }),
    failure: 'Google Cloud did not answer the request to list or change APIs. Try again.',
    code: 'provider_error',
  },
  {
    name: 'applications-api (read)',
    call: () => listApplications(boom, get('/api/applications')),
    failure: 'Environment request failed. Try again.',
  },
  {
    name: 'applications-api (write)',
    call: () => createApplication(jsonPost('/api/applications', { name: 'app' }), boom),
    failure: 'Environment request failed. Try again.',
  },
  {
    name: 'audit-log-api',
    call: () => queryAuditLog(get('/api/audit-log'), boom),
    failure: 'Audit Log request failed. Try again.',
  },
  {
    name: 'audit-teardown-api',
    call: () => listCloudTargetAudits(ID, boom, get(`/api/cloud-targets/${ID}/audits`)),
    failure: 'Audit or teardown Operation failed. Try again.',
  },
  {
    name: 'billing-api',
    call: () => billingRoute(boom).detail(get(`/api/cloud-targets/${ID}/billing`), { params: Promise.resolve({ id: ID }) }),
    failure: 'Billing request failed. Try again.',
    code: 'internal_error',
  },
  {
    name: 'blueprints-api',
    call: () => previewBlueprint(
      ID,
      jsonPost(`/api/environments/${ID}/blueprints/preview`, { blueprintId: 'scheduled-etl', params: { stackPrefix: 'demo' } }),
      boom,
    ),
    failure: 'Blueprint request failed. Try again.',
    code: 'internal_error',
  },
  {
    name: 'buckets-api',
    call: () => bucketsRoute(boom).detail(get(`/api/buckets/managed/${ID}`), { params: Promise.resolve({ origin: 'managed', id: ID }) }),
    failure: 'Bucket request failed. Try again.',
    code: 'internal_error',
  },
  {
    name: 'cloud-target-api',
    call: () => listCloudTargets(boom, get('/api/cloud-targets')),
    failure: 'Project request failed. Check the Soldeck configuration and try again.',
  },
  {
    name: 'database-admin-api',
    call: () => databaseAdminHandler(ID, 'details', get(`/api/databases/${ID}`), boom),
    failure: 'Database administration request failed.',
  },
  {
    name: 'deployments-api (list)',
    call: () => listDeployments(ID, get(`/api/environments/${ID}/deployments`), boom),
    failure: 'Deployment request failed. Try again.',
  },
  {
    name: 'deployments-api (post)',
    call: () => postDeployment(
      ID,
      jsonPost(`/api/environments/${ID}/deployments`, { managedResourceId: ID, action: 'deploy' }),
      boom,
    ),
    failure: 'Deployment request failed. Try again.',
  },
  {
    name: 'deployments-api (rollback)',
    call: () => rollbackDeployment(ID, jsonPost(`/api/deployments/${ID}/rollback`, { expectedEtag: 'etag-1' }), boom),
    failure: 'Deployment request failed. Try again.',
  },
  {
    name: 'drift-review-api',
    call: () => getDiscoverySchedule(ID, get(`/api/cloud-targets/${ID}/discovery-schedule`), boom),
    failure: 'Outside-change review request failed. Try again.',
  },
  {
    name: 'external-resources-api',
    call: () => listExternalResources(get('/api/external-resources'), boom),
    failure: 'External Resource request failed. Check the Soldeck configuration and try again.',
  },
  {
    name: 'external-resources-api (discovery status)',
    call: () => getDiscoveryStatus(ID, ID_2, get(`/api/cloud-targets/${ID}/discovery/${ID_2}`), boom),
    failure: 'Discovery status could not be loaded.',
  },
  {
    name: 'github-app-api',
    call: () => githubAppPicker(get(`/api/github/app/installations?serviceId=${ID}`)),
    failure: 'GitHub App request failed. Try again.',
  },
  {
    name: 'github-deploy-api',
    call: () => postGitHubDeploy(ID, jsonPost(`/api/environments/${ID}/github-deploy`, {}), boom),
    failure: 'GitHub deployment request failed. Try again.',
  },
  {
    name: 'iam-api',
    call: () => iamRoute(boom).detail(get(`/api/cloud-targets/${ID}/iam`), { params: Promise.resolve({ id: ID }) }),
    failure: 'IAM request failed.',
    code: 'internal_error',
  },
];

describe('shared respond error handling across p1-respond modules', () => {
  test.each(CASES)('$name logs unexpected errors with a request id and hides internal text', async entry => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const response = await entry.call();
      expect(response.status).toBe(entry.status ?? 500);
      const raw = await response.text();
      expect(raw).not.toContain(SECRET);
      const body = JSON.parse(raw) as { error: string; code?: string; requestId?: string };
      expect(body.error).toBe(entry.failure);
      if (entry.code) expect(body.code).toBe(entry.code);
      expect(typeof body.requestId).toBe('string');
      expect(body.requestId!.length).toBeGreaterThan(0);
      expect(logged).toHaveBeenCalledTimes(1);
      expect(String(logged.mock.calls[0]?.[0] ?? '')).toContain(body.requestId);
      expect(String(logged.mock.calls[0]?.[0] ?? '')).toContain(SECRET);
    } finally {
      logged.mockRestore();
    }
  });
});
