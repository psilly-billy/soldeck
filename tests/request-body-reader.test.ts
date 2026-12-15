/**
 * One reader for request bodies in apps/web: `requestJson` / `readJsonBody` (json-body.ts).
 *
 * Six modules used to parse bodies themselves (`request.json()`, or `JSON.parse(await request.text())`).
 * Those read bytes that are not UTF-8 as the replacement character "�" and went on with a value the
 * person never sent. Through the shared reader such a body is not JSON, and each module gives its own
 * answer for a body it cannot read. The guard keeps every module on the shared reader.
 */
import { afterEach, beforeEach, describe, expect, test, vi, type MockInstance } from 'vitest';
import { updateDiscoverySchedule } from '../apps/web/src/drift-review-api';
import { installRoute } from '../apps/web/src/install-api';
import { legacyOperatorRoutes } from '../apps/web/src/legacy-operator-api';
import { managedExtrasRoute } from '../apps/web/src/managed-extras-api';
import { deleteService } from '../apps/web/src/managed-services-api';
import { createServiceDomainHandlers } from '../apps/web/src/service-domains-api';

const ID = '10000000-0000-4000-8000-000000000001';
const ID_2 = '10000000-0000-4000-8000-000000000002';
const BASE = 'http://127.0.0.1:4100';

/** `before` + one byte that is not UTF-8 (0xFF) + `after`: valid JSON only if read loosely. */
const notUtf8 = (before: string, after: string): Uint8Array<ArrayBuffer> => new Uint8Array([
  ...new TextEncoder().encode(before), 0xff, ...new TextEncoder().encode(after),
]);
const bodyRequest = (path: string, body: Uint8Array<ArrayBuffer>, method = 'POST') => new Request(`${BASE}${path}`, {
  method, headers: { 'content-type': 'application/json' }, body,
});
const unused = async (): Promise<never> => {
  throw new Error('the service must not be called for a body that is not JSON');
};
const answerOf = async (response: Response) => ({ status: response.status, ...await response.json() as { error: string; code?: string } });

let errorSpy: MockInstance<typeof console.error>;
beforeEach(() => { errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined); });
afterEach(() => { errorSpy.mockRestore(); });

describe('a body that is not UTF-8 is not JSON, in each of the six modules', () => {
  test('drift-review-api: "A JSON object is required."', async () => {
    const response = await updateDiscoverySchedule(ID, bodyRequest(`/api/cloud-targets/${ID}/discovery-schedule`,
      notUtf8('{"enabled":true,"x":"', '"}'), 'PATCH'), unused);
    expect(await answerOf(response)).toMatchObject({ status: 400, error: 'A JSON object is required.' });
  });

  test('install-api: "Invalid JSON body."', async () => {
    const answerCopy = vi.fn();
    const response = await installRoute(async () => ({ answerCopy }) as never)
      .copyAnswer(bodyRequest('/api/install/copy-answer', notUtf8('{"answer":"copy', '"}')));
    expect(await answerOf(response)).toMatchObject({ status: 400, error: 'Invalid JSON body.' });
    expect(answerCopy).not.toHaveBeenCalled();
  });

  test('legacy-operator-api: "Invalid JSON body."', async () => {
    const response = await legacyOperatorRoutes(unused).REMOVE(bodyRequest(`/api/cloud-targets/${ID}/legacy-operator`,
      notUtf8('{"confirm":true,"x":"', '"}'), 'DELETE'), { params: Promise.resolve({ id: ID }) });
    expect(await answerOf(response)).toMatchObject({ status: 400, error: 'Invalid JSON body.' });
  });

  test('managed-services-api: the service id in an unreadable body is not used', async () => {
    const response = await deleteService(ID, bodyRequest(`/api/environments/${ID}/services`, notUtf8('{"serviceId":"', '"}'), 'DELETE'), unused);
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
    const response = await createServiceDomainHandlers(unused).POST(
      bodyRequest(`/api/services/managed/${ID}/domains`, notUtf8('{"confirmed":true,"domain":"', '.example.com"}')),
      { params: Promise.resolve({ origin: 'managed', id: ID }) },
    );
    expect(await answerOf(response)).toMatchObject({ status: 400, code: 'invalid_request', error: 'Provide a JSON object body.' });
  });
});

describe('source guard: apps/web reads request bodies only through json-body.ts', () => {
  const sources = import.meta.glob<string>('../apps/web/src/**/*.{ts,tsx}', { query: '?raw', import: 'default', eager: true });
  const stripComments = (source: string) => source
    .replace(/\/\*[\s\S]*?\*\//g, block => block.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
  /** `request.json(` in any form, or JSON parsed straight from `request.text()`. */
  const OWN_READ = /\brequest\.json\(|JSON\.parse\(\s*await\s+request\.text\(\)/;
  const offenders = (files: Record<string, string>) => Object.entries(files).flatMap(([file, source]) =>
    stripComments(source).split(/\r?\n/).flatMap((line, index) => OWN_READ.test(line) ? [`${file}:${index + 1}  ${line.trim()}`] : []));

  test('no module parses a request body itself', () => {
    expect(Object.keys(sources).length).toBeGreaterThan(100);
    expect(offenders(sources), 'use requestJson(request) or readJsonBody(request) from json-body.ts').toEqual([]);
  });

  test('the guard catches both forms and ignores comments', () => {
    expect(offenders({
      'a.ts': 'const a = await request.json().catch(() => null);',
      'b.ts': 'body = JSON.parse(await request.text());',
      'c.ts': '// request.json() in a comment\nconst c = await requestJson(request);\nconst d = await response.json();',
    }).map(line => line.split(':')[0])).toEqual(['a.ts', 'b.ts']);
  });
});
