/**
 * The Cloud Run read of "Add to an Environment" and "This is mine", with the real reader: where the
 * token is sent, and what the user reads when Google refuses.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ getUserAccessToken: vi.fn() }));
vi.mock('../packages/gcp/src/gcp-user-credentials', async original => ({
  ...(await original<typeof import('../packages/gcp/src/gcp-user-credentials')>()),
  getUserAccessToken: mocks.getUserAccessToken,
}));

import { readCloudRunService } from '../apps/worker/src/gcp-adoption-reader';
import { GoogleCallError } from '../packages/gcp/src/gcp-denied';

const identity = { projectId: 'example-project', region: 'us-central1', nativeName: 'web' };
const SERVICE = 'projects/example-project/locations/us-central1/services/web';
const TOKEN = 'ya29.reader-made-up-token';

interface Sent { url: string; init: RequestInit }
let sent: Sent[];
let answer: (url: string) => Response | Promise<Response>;

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const live = {
  name: SERVICE, uid: 'uid', etag: 'etag', ingress: 'INGRESS_TRAFFIC_ALL',
  template: {
    containers: [{
      image: 'example/image', resources: { limits: { cpu: '1', memory: '512Mi' } }, ports: [{ containerPort: 8080 }],
      env: [{ valueSource: { secretKeyRef: { secret: 'api-key' } } }],
    }],
    volumes: [
      { secret: { secret: 'projects/example-other/secrets/shared' } },
      { cloudSqlInstance: { instances: ['example-project:us-central1:main'] } },
    ],
    scaling: { minInstanceCount: 0, maxInstanceCount: 10 }, maxInstanceRequestConcurrency: 80, timeout: '300s',
  },
};

beforeEach(() => {
  sent = [];
  answer = () => json(200, live);
  mocks.getUserAccessToken.mockReset().mockResolvedValue(TOKEN);
  vi.stubGlobal('fetch', async (input: string | URL | Request, init: RequestInit = {}) => {
    sent.push({ url: String(input), init });
    return answer(String(input));
  });
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('where the reader sends the token', () => {
  it('sends it to the address asked for only: a redirect is an error, on the service read and on every dependency read', async () => {
    const service = await readCloudRunService(identity, true);

    expect(sent.map(request => request.url)).toEqual([
      `https://run.googleapis.com/v2/${SERVICE}`,
      'https://secretmanager.googleapis.com/v1/projects/example-project/secrets/api-key',
      'https://secretmanager.googleapis.com/v1/projects/example-other/secrets/shared',
      'https://sqladmin.googleapis.com/sql/v1beta4/projects/example-project/instances/main',
    ]);
    for (const request of sent) {
      expect(request.init.redirect, request.url).toBe('error');
      // The signed-in account and nothing else: no quota project.
      expect(request.init.headers, request.url).toEqual({ Authorization: `Bearer ${TOKEN}` });
      expect(request.init.method ?? 'GET', request.url).toBe('GET');
      expect(request.init.signal, request.url).toBeInstanceOf(AbortSignal);
    }
    expect(service.dependencies.map(dependency => dependency.resolution)).toEqual(['resolved', 'resolved', 'resolved']);
  });

  it('reports a redirect as "did not answer", never following it', async () => {
    // What `fetch` does with `redirect: 'error'` when the address redirects.
    answer = () => { throw new TypeError('fetch failed', { cause: new Error('unexpected redirect') }); };
    const error = await readCloudRunService(identity).then(() => null, failure => failure as Error);
    expect(error).toBeInstanceOf(GoogleCallError);
    expect(error?.message).toBe('Soldeck could not read the Cloud Run service web in us-central1. Cloud Run did not answer. Check the internet connection and try again.');
    expect(sent).toHaveLength(1);
  });
});

describe('what the reader says when Google refuses', () => {
  const info = (reason: string, metadata: Record<string, string>) =>
    ({ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason, domain: 'googleapis.com', metadata });
  const lead = 'Soldeck could not read the Cloud Run service web in us-central1. ';
  const cases: [string, number, unknown, string][] = [
    ['no permission, and which one', 403,
      { error: { code: 403, status: 'PERMISSION_DENIED', message: `Permission 'run.services.get' denied on resource '${SERVICE}' (or resource may not exist).`,
        details: [info('IAM_PERMISSION_DENIED', { permission: 'run.services.get', resource: SERVICE })] } },
      `Your Google account doesn't have run.services.get on ${SERVICE}.`],
    ['no permission, named in the text only', 403,
      { error: { code: 403, status: 'PERMISSION_DENIED', message: `Permission 'run.services.get' denied on resource '${SERVICE}' (or resource may not exist).` } },
      `Your Google account doesn't have run.services.get on ${SERVICE}.`],
    ['the API is not enabled', 403,
      { error: { code: 403, status: 'PERMISSION_DENIED', message: 'Cloud Run Admin API has not been used in project example-project before or it is disabled.',
        details: [info('SERVICE_DISABLED', { service: 'run.googleapis.com', consumer: 'projects/example-project' })] } },
      'The run.googleapis.com API is turned off in example-project. Turn it on in APIs, then try again.'],
    ['the service does not exist', 404,
      { error: { code: 404, status: 'NOT_FOUND', message: 'Resource \'web\' of kind \'SERVICE\' in region \'us-central1\' in project \'example-project\' does not exist.' } },
      'Resource \'web\' of kind \'SERVICE\' in region \'us-central1\' in project \'example-project\' does not exist.'],
    ['the quota project cannot be used', 403,
      { error: { code: 403, status: 'PERMISSION_DENIED', message: 'Caller does not have required permission to use project example-quota.',
        details: [info('USER_PROJECT_DENIED', { consumer: 'projects/example-quota' })] } },
      'Your Google account can\'t use example-quota for API quota (it doesn\'t have serviceusage.services.use there).'],
    ['an organization policy', 400,
      { error: { code: 400, status: 'FAILED_PRECONDITION', message: 'Constraint constraints/gcp.resourceLocations violated for projects/example-project.' } },
      'An organization policy (constraints/gcp.resourceLocations) does not allow this. Google said: Constraint constraints/gcp.resourceLocations violated for projects/example-project.'],
    // (A 503 is tried again first: tests/google-read-retry.test.ts.)
    ['an answer that is not JSON', 400, 'Bad Request', 'Google Cloud answered HTTP 400.'],
  ];

  it.each(cases)('%s', async (_name, status, body, said) => {
    answer = () => typeof body === 'string' ? new Response(body, { status }) : json(status, body);
    const error = await readCloudRunService(identity, true).then(() => null, failure => failure as GoogleCallError);
    expect(error).toBeInstanceOf(GoogleCallError);
    expect(error?.message).toBe(lead + said);
    expect(error?.status).toBe(status);
    // A refused service read asks for nothing else.
    expect(sent).toHaveLength(1);
  });

  it('keeps a dependency that could not be read as "unread" and one that does not exist as "missing"', async () => {
    answer = url => url.includes('run.googleapis.com') ? json(200, live)
      : url.includes('/secrets/shared') ? json(403, { error: { code: 403, status: 'PERMISSION_DENIED', message: 'denied' } })
        : url.includes('sqladmin') ? json(404, { error: { code: 404, message: 'not found' } })
          : json(200, {});
    const service = await readCloudRunService(identity, true);
    expect(Object.fromEntries(service.dependencies.map(dependency => [dependency.nativeName, dependency.resolution]))).toEqual({
      'projects/example-project/secrets/api-key': 'resolved',
      'projects/example-other/secrets/shared': 'unread',
      'example-project:us-central1:main': 'missing',
    });
  });
});

describe('how the reader reads CPU allocation', () => {
  // As Cloud Run v2 answers: `cpuIdle: true` for CPU only during requests; with `resources` set, a missing
  // value is false (CPU always allocated), the same rule a deploy keeps (gcp-ops-adapter.test.ts).
  const withCpu = (resources: Record<string, unknown>) => ({
    ...live, template: { ...live.template, volumes: [], containers: [{ ...live.template.containers[0], env: [], resources }] },
  });

  it('reads CPU always allocated, so the adopted service plans no change to it', async () => {
    answer = () => json(200, withCpu({ limits: { cpu: '1', memory: '512Mi' } }));
    expect((await readCloudRunService(identity)).spec).toMatchObject({ cpuAlwaysAllocated: true });
  });

  it('reads CPU only during requests as the default, stored as nothing', async () => {
    answer = () => json(200, withCpu({ limits: { cpu: '1', memory: '512Mi' }, cpuIdle: true }));
    expect((await readCloudRunService(identity)).spec).not.toHaveProperty('cpuAlwaysAllocated');
  });
});
