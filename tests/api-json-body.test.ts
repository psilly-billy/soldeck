/**
 * Request JSON body parsing (apps/web/src/json-body.ts) and central `InvalidJsonBody` handling
 * (apps/web/src/api-route.ts):
 *
 * - A missing or non-JSON request body throws `InvalidJsonBody`, answered 400 centrally by
 *   `respond` and `apiRoute` without logging an unexpected failure.
 * - A plain `SyntaxError` thrown inside a handler (parsing stored data, a bad regular expression,
 *   a broken upstream JSON answer) is an unexpected error: logged once with the request id and
 *   answered with the module's failure sentence, never "Invalid JSON body.".
 * - Guard tests fail if any file under `apps/web/src` (outside `json-body.ts`) maps
 *   `instanceof SyntaxError` or calls `request.json()` without `.catch(` in the same expression.
 */
import { afterEach, beforeEach, describe, expect, test, vi, type MockInstance } from 'vitest';
import { apiRoute, respond } from '../apps/web/src/api-route';
import { createApplication } from '../apps/web/src/applications-api';
import { confirmEnvironmentTeardown, requestEnvironmentTeardown } from '../apps/web/src/audit-teardown-api';
import { billingRoute } from '../apps/web/src/billing-api';
import { launchBlueprint } from '../apps/web/src/blueprints-api';
import { registerCloudTarget } from '../apps/web/src/cloud-target-api';
import { databaseAdminHandler } from '../apps/web/src/database-admin-api';
import { postDeployment } from '../apps/web/src/deployments-api';
import { updateDiscoverySchedule } from '../apps/web/src/drift-review-api';
import { deleteExternalResource } from '../apps/web/src/external-resources-api';
import { postGitHubDeploy } from '../apps/web/src/github-deploy-api';
import { iamRoute } from '../apps/web/src/iam-api';
import { installRoute } from '../apps/web/src/install-api';
import { InvalidJsonBody, JsonBodyTooLarge, readJsonBody, requestJson } from '../apps/web/src/json-body';
import { managedExtrasRoute } from '../apps/web/src/managed-extras-api';
import { upsertService } from '../apps/web/src/managed-resources-api';
import { deleteService } from '../apps/web/src/managed-services-api';
import { projectCreationRoutes } from '../apps/web/src/project-creation-api';
import { projectDeletionRoutes } from '../apps/web/src/project-deletion-api';
import { handleOwnershipRequest } from '../apps/web/src/resource-adoption-api';
import { deleteDeletedDatabaseBackup } from '../apps/web/src/retained-backups-api';
import { hasSecurityHeaders } from '../apps/web/src/security-headers';
import { createServiceDomainHandlers } from '../apps/web/src/service-domains-api';
import { stateLocationRoute } from '../apps/web/src/state-location-api';
import { linkedRequest } from './access-cookie';

const ID = '10000000-0000-4000-8000-000000000001';
const ID_2 = '10000000-0000-4000-8000-000000000002';
const BASE = 'http://127.0.0.1:3000';
const SECRET = 'corrupt stored JSON secret-syntax-detail';

const throwSyntaxError = async (): Promise<never> => {
  throw new SyntaxError(SECRET);
};

const unusedService = async (): Promise<never> => {
  throw new Error('service should not be called for an invalid JSON body');
};

const jsonRequest = (path: string, body?: string, method = 'POST') => new Request(`${BASE}${path}`, {
  method,
  headers: { 'content-type': 'application/json' },
  ...(body === undefined ? {} : { body }),
});

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, block => block.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

function findSyntaxErrorMappers(sources: Record<string, string>, excluded: ReadonlySet<string>): string[] {
  return Object.entries(sources)
    .filter(([path]) => !excluded.has(path))
    .flatMap(([path, source]) => stripComments(source).split(/\r?\n/)
      .map((line, index) => ({ line, at: `${path}:${index + 1}` }))
      .filter(({ line }) => /\binstanceof\s+SyntaxError\b/.test(line))
      .map(({ at, line }) => `${at}  ${line.trim()}`));
}

/** `request.json(` in any form, or JSON parsed straight from `request.text()`. */
const OWN_BODY_READ = /\brequest\.json\(|JSON\.parse\(\s*await\s+request\.text\(\)/;

function findOwnBodyReads(sources: Record<string, string>, excluded: ReadonlySet<string>): string[] {
  return Object.entries(sources)
    .filter(([path]) => !excluded.has(path))
    .flatMap(([path, source]) => stripComments(source).split(/\r?\n/)
      .map((line, index) => ({ line, at: `${path}:${index + 1}` }))
      .filter(({ line }) => OWN_BODY_READ.test(line))
      .map(({ at, line }) => `${at}  ${line.trim()}`));
}

let errorSpy: MockInstance<typeof console.error>;

beforeEach(() => {
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  errorSpy.mockRestore();
});

describe('InvalidJsonBody, requestJson and readJsonBody', () => {
  test('requestJson parses valid JSON values and throws InvalidJsonBody (not SyntaxError) when missing or invalid', async () => {
    expect(await requestJson(jsonRequest('/api/test', '{"ok":true}'))).toEqual({ ok: true });
    expect(await requestJson(jsonRequest('/api/test', '[1,2]'))).toEqual([1, 2]);
    expect(await requestJson(jsonRequest('/api/test', 'null'))).toBeNull();

    for (const bad of [
      jsonRequest('/api/test'),
      jsonRequest('/api/test', ''),
      jsonRequest('/api/test', '{not json'),
    ]) {
      let caught: unknown;
      try {
        await requestJson(bad);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(InvalidJsonBody);
      expect(caught).not.toBeInstanceOf(SyntaxError);
      expect((caught as InvalidJsonBody).status).toBe(400);
      expect((caught as InvalidJsonBody).message).toBe('Invalid JSON body.');
    }
  });

  test('readJsonBody throws InvalidJsonBody when missing, malformed, or invalid UTF-8, and JsonBodyTooLarge over the limit', async () => {
    expect(await readJsonBody(jsonRequest('/api/test', '{"a":1}'))).toEqual({ a: 1 });

    const badUtf8 = new Request(`${BASE}/api/test`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: new Uint8Array([0xff, 0xfe]),
    });
    for (const bad of [
      jsonRequest('/api/test'),
      jsonRequest('/api/test', ''),
      jsonRequest('/api/test', '{bad'),
      badUtf8,
    ]) {
      let caught: unknown;
      try {
        await readJsonBody(bad);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(InvalidJsonBody);
      expect(caught).not.toBeInstanceOf(SyntaxError);
      expect((caught as InvalidJsonBody).message).toBe('Invalid JSON body.');
    }

    await expect(readJsonBody(jsonRequest('/api/test', '{"a":"1234567890"}'), 8)).rejects.toBeInstanceOf(JsonBodyTooLarge);
  });

  test('a body the handler already read is a mistake of the handler: an unexpected error that is logged, never "Invalid JSON body."', async () => {
    for (const read of [requestJson, readJsonBody] as ((request: Request) => Promise<unknown>)[]) {
      // Read to the end, and read only in part (the stream is then held by the first reader).
      const used = jsonRequest('/api/test', '{"ok":true}');
      await used.text();
      const held = jsonRequest('/api/test', '{"ok":true}');
      held.body!.getReader();
      for (const request of [used, held]) {
        let caught: unknown;
        try {
          await read(request);
        } catch (error) {
          caught = error;
        }
        expect(caught, read.name).toBeInstanceOf(Error);
        expect(caught, read.name).not.toBeInstanceOf(InvalidJsonBody);
        expect((caught as Error).message).toBe('The request body was already read. A handler can read the body only once.');
      }
    }
    // Through the wrapper: 500 with a request id, and one line in the log that says what went wrong.
    for (const read of [requestJson, readJsonBody] as ((request: Request) => Promise<unknown>)[]) {
      errorSpy.mockClear();
      const route = apiRoute(async request => {
        await request.text();
        return Response.json(await read(request));
      });
      const response = await route(linkedRequest(`${BASE}/api/things`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"ok":true}' }));
      expect(response.status, read.name).toBe(500);
      const body = await response.json() as { error: string; requestId?: string };
      expect(body).toEqual({ error: 'Soldeck could not answer this request. Try again.', requestId: response.headers.get('x-request-id') });
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(String(errorSpy.mock.calls[0][0])).toContain(body.requestId!);
      expect(String(errorSpy.mock.calls[0][0])).toContain('The request body was already read.');
    }
    // Read once, a body is still what it was: valid JSON passes and bad JSON is the caller's 400.
    expect(await requestJson(jsonRequest('/api/test', '{"ok":true}'))).toEqual({ ok: true });
    await expect(requestJson(jsonRequest('/api/test', '{'))).rejects.toBeInstanceOf(InvalidJsonBody);
  });

  test('both readers read a body the same way: bytes that are not UTF-8 are not JSON', async () => {
    const bytes = (...values: number[]) => new Request(`${BASE}/api/test`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: new Uint8Array(values) });
    // `"` 0xFF `"`: a string with a byte no UTF-8 text contains.
    for (const read of [requestJson, readJsonBody] as ((request: Request) => Promise<unknown>)[]) {
      await expect(read(bytes(0x22, 0xff, 0x22)), read.name).rejects.toBeInstanceOf(InvalidJsonBody);
      await expect(read(bytes(0x22, 0xc3, 0x22)), read.name).rejects.toBeInstanceOf(InvalidJsonBody);
      expect(await read(bytes(0x22, 0xc3, 0xa9, 0x22)), read.name).toBe('é');
      expect(await read(bytes(0x7b, 0x7d)), read.name).toEqual({});
    }
  });

  test('respond and apiRoute answer InvalidJsonBody centrally with 400 and no console log', async () => {
    const fromRespond = await respond(() => { throw new InvalidJsonBody(); }, { failure: 'Thing failed.' });
    expect(fromRespond.status).toBe(400);
    expect(fromRespond.headers.get('cache-control')).toBe('no-store');
    expect(await fromRespond.json()).toEqual({ error: 'Invalid JSON body.' });

    const route = apiRoute(async request => {
      await requestJson(request);
      return Response.json({ ok: true });
    });
    const fromRoute = await route(linkedRequest(`${BASE}/api/things`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not json',
    }));
    expect(fromRoute.status).toBe(400);
    expect(await fromRoute.json()).toEqual({ error: 'Invalid JSON body.' });
    expect(hasSecurityHeaders(fromRoute.headers)).toBe(true);
    expect(fromRoute.headers.get('x-request-id')).toMatch(/^[A-Za-z0-9_-]{8,}$/);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  test('a plain SyntaxError reaching respond or apiRoute is logged with a request id and answered as an unexpected failure', async () => {
    const fromRespond = await respond(() => { throw new SyntaxError(SECRET); }, { failure: 'Thing failed.' });
    expect(fromRespond.status).toBe(500);
    const respondBody = await fromRespond.json() as { error: string; requestId?: string };
    expect(respondBody).toEqual({ error: 'Thing failed.', requestId: expect.stringMatching(/^[A-Za-z0-9_-]{8,}$/) });
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(String(errorSpy.mock.calls[0][0])).toContain(respondBody.requestId!);
    expect(String(errorSpy.mock.calls[0][0])).toContain(SECRET);

    errorSpy.mockClear();

    const route = apiRoute(() => { throw new SyntaxError(SECRET); });
    const fromRoute = await route(linkedRequest(`${BASE}/api/things`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    }));
    expect(fromRoute.status).toBe(500);
    const routeBody = await fromRoute.json() as { error: string; requestId?: string };
    expect(routeBody).toEqual({
      error: 'Soldeck could not answer this request. Try again.',
      requestId: fromRoute.headers.get('x-request-id'),
    });
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(String(errorSpy.mock.calls[0][0])).toContain(routeBody.requestId!);
    expect(String(errorSpy.mock.calls[0][0])).toContain(SECRET);
  });
});

interface BadBodyCase {
  name: string;
  call: (rawBody: string | undefined) => Promise<Response>;
  error: string;
  code?: string;
}

const BAD_BODY_CASES: readonly BadBodyCase[] = [
  {
    name: 'applications-api',
    call: raw => createApplication(jsonRequest('/api/applications', raw), unusedService),
    error: 'Invalid JSON body.',
  },
  {
    name: 'audit-teardown-api (confirm)',
    call: raw => confirmEnvironmentTeardown(ID, jsonRequest(`/api/teardowns/${ID}/confirm`, raw), unusedService),
    error: 'Invalid JSON body.',
  },
  {
    name: 'audit-teardown-api (request)',
    call: raw => requestEnvironmentTeardown(ID, unusedService, jsonRequest(`/api/environments/${ID}/teardown`, raw)),
    error: 'Invalid JSON body.',
  },
  {
    name: 'billing-api',
    call: raw => billingRoute(unusedService).saveConfig(
      jsonRequest(`/api/cloud-targets/${ID}/billing-config`, raw, 'PUT'),
      { params: Promise.resolve({ id: ID }) },
    ),
    error: 'Invalid JSON body.',
    code: 'invalid_request',
  },
  {
    name: 'blueprints-api',
    call: raw => launchBlueprint(ID, jsonRequest(`/api/environments/${ID}/blueprints`, raw), unusedService),
    error: 'Invalid JSON body.',
    code: 'invalid_json',
  },
  {
    name: 'cloud-target-api',
    call: raw => registerCloudTarget(jsonRequest('/api/cloud-targets', raw), unusedService, { readProject: async () => ({ state: 'ACTIVE' as const, deleteTime: null }) }),
    error: 'Invalid JSON body.',
  },
  {
    name: 'database-admin-api',
    call: raw => databaseAdminHandler(ID, 'users', jsonRequest(`/api/databases/${ID}/users`, raw), unusedService),
    error: 'Invalid JSON body.',
  },
  {
    name: 'deployments-api',
    call: raw => postDeployment(ID, jsonRequest(`/api/environments/${ID}/deployments`, raw), unusedService),
    error: 'Invalid JSON body.',
  },
  {
    name: 'external-resources-api',
    call: raw => deleteExternalResource(ID, jsonRequest(`/api/external-resources/${ID}`, raw, 'DELETE'), unusedService),
    error: 'Invalid JSON body.',
  },
  {
    name: 'github-deploy-api',
    call: raw => postGitHubDeploy(ID, jsonRequest(`/api/environments/${ID}/github-deploy`, raw), unusedService),
    error: 'Invalid JSON body.',
  },
  {
    name: 'iam-api',
    call: raw => iamRoute(unusedService).mutateBinding(
      jsonRequest(`/api/cloud-targets/${ID}/iam/bindings`, raw),
      { params: Promise.resolve({ id: ID }) },
    ),
    error: 'Invalid JSON body.',
    code: 'invalid_request',
  },
  {
    name: 'managed-extras-api',
    call: raw => managedExtrasRoute('secret', unusedService).POST(
      jsonRequest(`/api/environments/${ID}/secrets`, raw),
      { params: Promise.resolve({ id: ID }) },
    ),
    error: 'Invalid JSON body.',
  },
  {
    name: 'managed-resources-api',
    call: raw => upsertService(ID, jsonRequest(`/api/environments/${ID}/services`, raw), unusedService),
    error: 'Invalid JSON body.',
  },
  {
    name: 'managed-services-api',
    call: raw => deleteService(ID, jsonRequest(`/api/environments/${ID}/services`, raw, 'DELETE'), unusedService),
    error: 'Choose a Managed Service to delete.',
  },
  {
    name: 'project-creation-api',
    call: raw => projectCreationRoutes(unusedService).POST(jsonRequest('/api/account/project-creation', raw)),
    error: 'Invalid JSON body.',
  },
  {
    name: 'project-deletion-api',
    call: raw => projectDeletionRoutes(unusedService).DELETE_PROJECT(
      jsonRequest(`/api/cloud-targets/${ID}/deletion`, raw),
      ID,
    ),
    error: 'Invalid JSON body.',
  },
  {
    name: 'resource-adoption-api',
    call: raw => handleOwnershipRequest('adopt', ID, jsonRequest(`/api/external-resources/${ID}/adopt`, raw), unusedService),
    error: 'Invalid JSON body.',
  },
  {
    name: 'retained-backups-api',
    call: raw => deleteDeletedDatabaseBackup(
      ID,
      '12345',
      jsonRequest(`/api/cloud-targets/${ID}/deleted-database-backups/12345`, raw, 'DELETE'),
      unusedService,
    ),
    error: 'Invalid JSON body.',
  },
  {
    name: 'state-location-api',
    call: raw => stateLocationRoute(unusedService).move(
      jsonRequest(`/api/cloud-targets/${ID}/state-location/move`, raw),
      { params: Promise.resolve({ id: ID }) },
    ),
    error: 'Invalid JSON body.',
    code: 'invalid_request',
  },
];

describe('a body that is not JSON gives 400 with the expected sentence on every converted module', () => {
  test.each(BAD_BODY_CASES)('$name answers 400 for malformed JSON without logging an unexpected error', async entry => {
    const response = await entry.call('{not json');
    expect(response.status).toBe(400);
    const body = await response.json() as { error: string; code?: string };
    expect(body.error).toBe(entry.error);
    if (entry.code) expect(body.code).toBe(entry.code);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  test('external-resources-api deleteExternalResource still allows an empty body', async () => {
    const request = vi.fn().mockResolvedValue({ operation: { id: ID_2 } });
    const response = await deleteExternalResource(
      ID,
      new Request(`${BASE}/api/external-resources/${ID}`, { method: 'DELETE' }),
      async () => ({ request }) as never,
    );
    expect(response.status).toBe(202);
    expect(request).toHaveBeenCalledWith(ID, undefined);
  });
});

interface InternalSyntaxErrorCase {
  name: string;
  call: () => Promise<Response>;
  failure: string;
  status?: number;
}

const INTERNAL_SYNTAX_ERROR_CASES: readonly InternalSyntaxErrorCase[] = [
  {
    name: 'applications-api',
    call: () => createApplication(jsonRequest('/api/applications', JSON.stringify({ name: 'example-app' })), throwSyntaxError),
    failure: 'Environment request failed. Try again.',
  },
  {
    name: 'audit-teardown-api',
    call: () => confirmEnvironmentTeardown(
      ID,
      jsonRequest(`/api/teardowns/${ID}/confirm`, JSON.stringify({ confirmationText: 'x', planDigest: 'y' })),
      throwSyntaxError,
    ),
    failure: 'Audit or teardown Operation failed. Try again.',
  },
  {
    name: 'cloud-target-api',
    call: () => registerCloudTarget(
      jsonRequest('/api/cloud-targets', JSON.stringify({ projectId: 'example-project-001', displayName: 'Example', defaultRegion: 'us-central1' })),
      throwSyntaxError,
      { readProject: async () => ({ state: 'ACTIVE' as const, deleteTime: null }) },
    ),
    failure: 'Project request failed. Try again.',
  },
  {
    name: 'deployments-api',
    call: () => postDeployment(
      ID,
      jsonRequest(`/api/environments/${ID}/deployments`, JSON.stringify({ managedResourceId: ID, action: 'deploy' })),
      throwSyntaxError,
    ),
    failure: 'Deployment request failed. Try again.',
  },
  {
    name: 'external-resources-api',
    call: () => deleteExternalResource(
      ID,
      jsonRequest(`/api/external-resources/${ID}`, JSON.stringify({ nameConfirmation: 'x' }), 'DELETE'),
      throwSyntaxError,
    ),
    failure: 'External Resource request failed. Try again.',
  },
  {
    name: 'github-deploy-api',
    call: () => postGitHubDeploy(ID, jsonRequest(`/api/environments/${ID}/github-deploy`, JSON.stringify({})), throwSyntaxError),
    failure: 'GitHub deployment request failed. Try again.',
  },
  {
    name: 'managed-extras-api',
    call: () => managedExtrasRoute('secret', throwSyntaxError).POST(
      jsonRequest(`/api/environments/${ID}/secrets`, JSON.stringify({ name: 'example-secret' })),
      { params: Promise.resolve({ id: ID }) },
    ),
    failure: 'Managed Resource request failed. Try again.',
  },
  {
    name: 'managed-resources-api',
    call: () => upsertService(ID, jsonRequest(`/api/environments/${ID}/services`, JSON.stringify({ name: 'example-svc' })), throwSyntaxError),
    failure: 'Managed Resource request failed. Try again.',
  },
  {
    name: 'managed-services-api',
    call: () => deleteService(ID, new Request(`${BASE}/api/environments/${ID}/services?serviceId=${ID_2}`, { method: 'DELETE' }), throwSyntaxError),
    failure: 'Managed Service deletion failed. Try again.',
  },
  {
    name: 'project-creation-api',
    call: () => projectCreationRoutes(throwSyntaxError).POST(
      jsonRequest('/api/account/project-creation', JSON.stringify({
        displayName: 'Example project',
        projectId: 'example-project-001',
        parent: null,
        billingAccount: null,
        defaultRegion: 'us-central1',
      })),
    ),
    failure: 'Soldeck could not start creating the project. Check your project list before you try again.',
  },
  {
    name: 'project-deletion-api',
    call: () => projectDeletionRoutes(throwSyntaxError).DELETE_PROJECT(
      jsonRequest(`/api/cloud-targets/${ID}/deletion`, JSON.stringify({ confirmProjectId: 'example-project-001' })),
      ID,
    ),
    failure: 'Soldeck could not finish deleting the project. Look at the project in Google Cloud before you try again.',
  },
  {
    name: 'resource-adoption-api',
    call: () => handleOwnershipRequest(
      'adopt',
      ID,
      jsonRequest(`/api/external-resources/${ID}/adopt`, JSON.stringify({ requestId: ID_2, environmentId: ID })),
      throwSyntaxError,
    ),
    failure: 'The ownership change request failed.',
  },
  {
    name: 'retained-backups-api',
    call: () => deleteDeletedDatabaseBackup(
      ID,
      '12345',
      jsonRequest(`/api/cloud-targets/${ID}/deleted-database-backups/12345`, JSON.stringify({ instanceNameConfirmation: 'example-db' }), 'DELETE'),
      throwSyntaxError,
    ),
    failure: 'Soldeck could not reach Google Cloud to read Cloud SQL backups. Check that you are signed in with Google, then try again.',
    status: 502,
  },
];

describe('an internal SyntaxError inside a handler is an unexpected error, not a bad JSON body', () => {
  test.each(INTERNAL_SYNTAX_ERROR_CASES)('$name answers with its failure sentence, a request id, and logs once', async entry => {
    const response = await entry.call();
    expect(response.status).toBe(entry.status ?? 500);
    const raw = await response.text();
    expect(raw).not.toContain(SECRET);
    const body = JSON.parse(raw) as { error: string; requestId?: string };
    expect(body.error).toBe(entry.failure);
    expect(body.requestId).toMatch(/^[A-Za-z0-9_-]{8,}$/);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    const logged = errorSpy.mock.calls[0].map(String).join(' ');
    expect(logged).toContain(body.requestId!);
    expect(logged).toContain(SECRET);
  });
});

describe('a body that is not UTF-8 is not JSON, in each of the five modules', () => {
  /** `before` + one byte that is not UTF-8 (0xFF) + `after`: valid JSON only if read loosely. */
  const notUtf8 = (before: string, after: string): Uint8Array<ArrayBuffer> => new Uint8Array([
    ...new TextEncoder().encode(before), 0xff, ...new TextEncoder().encode(after),
  ]);
  const bodyRequest = (path: string, body: Uint8Array<ArrayBuffer>, method = 'POST') => new Request(`${BASE}${path}`, {
    method, headers: { 'content-type': 'application/json' }, body,
  });
  const answerOf = async (response: Response) => ({ status: response.status, ...await response.json() as { error: string; code?: string } });

  test('drift-review-api: "A JSON object is required."', async () => {
    const response = await updateDiscoverySchedule(ID, bodyRequest(`/api/cloud-targets/${ID}/discovery-schedule`,
      notUtf8('{"enabled":true,"x":"', '"}'), 'PATCH'), unusedService);
    expect(await answerOf(response)).toMatchObject({ status: 400, error: 'A JSON object is required.' });
  });

  test('install-api: "Invalid JSON body."', async () => {
    const answerCopy = vi.fn();
    const response = await installRoute(async () => ({ answerCopy }) as never)
      .copyAnswer(bodyRequest('/api/install/copy-answer', notUtf8('{"answer":"copy', '"}')));
    expect(await answerOf(response)).toMatchObject({ status: 400, error: 'Invalid JSON body.' });
    expect(answerCopy).not.toHaveBeenCalled();
  });

  test('managed-services-api: the service id in an unreadable body is not used', async () => {
    const response = await deleteService(ID, bodyRequest(`/api/environments/${ID}/services`, notUtf8('{"serviceId":"', '"}'), 'DELETE'), unusedService);
    expect(await answerOf(response)).toMatchObject({ status: 400, error: 'Choose a Managed Service to delete.' });
  });

  test('managed-extras-api: warnings "accepted" in an unreadable body are not accepted', async () => {
    const removeManagedResource = vi.fn(async () => ({ operation: { id: ID_2 } }));
    const response = await managedExtrasRoute('secret', async () => ({ removeManagedResource }) as never).DELETE(
      bodyRequest(`/api/environments/${ID}/secrets?resourceId=${ID_2}`, notUtf8('{"confirmOverrides":["', '"]}'), 'DELETE'),
      { params: Promise.resolve({ id: ID }) },
    );
    expect(response.status).toBe(202);
    expect(removeManagedResource).toHaveBeenCalledTimes(1);
    const confirmed = (removeManagedResource.mock.calls[0] as unknown[])[4] as ReadonlySet<string>;
    expect([...confirmed]).toEqual([]);
  });

  test('service-domains-api: "Provide a JSON object body."', async () => {
    const response = await createServiceDomainHandlers(unusedService).POST(
      bodyRequest(`/api/services/managed/${ID}/domains`, notUtf8('{"confirmed":true,"domain":"', '.example.com"}')),
      { params: Promise.resolve({ origin: 'managed', id: ID }) },
    );
    expect(await answerOf(response)).toMatchObject({ status: 400, code: 'invalid_request', error: 'Provide a JSON object body.' });
  });
});

describe('source guards for apps/web/src', () => {
  const sources = import.meta.glob<string>('../apps/web/src/**/*.{ts,tsx}', {
    query: '?raw', import: 'default', eager: true,
  });
  const JSON_BODY_MODULE = new Set(['../apps/web/src/json-body.ts']);

  test('the source files under apps/web/src were found', () => {
    expect(Object.keys(sources).length).toBeGreaterThan(100);
    expect(Object.keys(sources)).toContain('../apps/web/src/json-body.ts');
    expect(Object.keys(sources)).toContain('../apps/web/src/api-route.ts');
  });

  test('no file under apps/web/src (outside json-body.ts) maps instanceof SyntaxError', () => {
    const offenders = findSyntaxErrorMappers(sources, JSON_BODY_MODULE);
    expect(offenders, 'parse request bodies through requestJson() or readJsonBody() instead of mapping SyntaxError').toEqual([]);
  });

  test('no file under apps/web/src (outside json-body.ts) parses a request body itself', () => {
    const offenders = findOwnBodyReads(sources, JSON_BODY_MODULE);
    expect(offenders, 'use requestJson(request) or readJsonBody(request) from json-body.ts').toEqual([]);
  });

  test('the source guards catch regressions and ignore comments', () => {
    const synthetic = {
      '../apps/web/src/bad-mapper.ts': 'if (error instanceof SyntaxError) return Response.json({ error: "Invalid JSON body." }, { status: 400 });\n',
      '../apps/web/src/bad-bare.ts': 'const body = await request.json();\n',
      '../apps/web/src/bad-catch.ts': 'const a = await request.json().catch(() => null);\n',
      '../apps/web/src/bad-text.ts': 'body = JSON.parse(await request.text());\n',
      '../apps/web/src/good.ts': [
        '// request.json() in a comment and instanceof SyntaxError in a comment',
        '/* block comment: request.json() and instanceof SyntaxError */',
        'const b = await requestJson(request);',
        'const c = await response.clone().json();',
      ].join('\n'),
    };
    expect(findSyntaxErrorMappers(synthetic, JSON_BODY_MODULE)).toHaveLength(1);
    expect(findSyntaxErrorMappers(synthetic, JSON_BODY_MODULE)[0]).toContain('bad-mapper.ts:1');
    expect(findOwnBodyReads(synthetic, JSON_BODY_MODULE).map(line => line.split(':')[0])).toEqual([
      '../apps/web/src/bad-bare.ts',
      '../apps/web/src/bad-catch.ts',
      '../apps/web/src/bad-text.ts',
    ]);
  });
});
