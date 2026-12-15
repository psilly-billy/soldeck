import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ProjectApiError } from '../packages/core/src/apis';
import { BillingError } from '../packages/core/src/billing';
import { BucketError } from '../packages/core/src/buckets';
import { IamError } from '../packages/core/src/iam';
import { JobError } from '../packages/core/src/jobs';
import { ServiceDomainError } from '../packages/core/src/service-domains';
import { GcpApiError } from '../packages/gcp/src/gcp-api-error';
import { GcpBillingAdapter } from '../packages/gcp/src/gcp-billing';
import { GcpBucketsAdapter } from '../packages/gcp/src/gcp-buckets';
import { GcpIamAdapter } from '../packages/gcp/src/gcp-iam';
import { GcpJobsAdapter } from '../packages/gcp/src/gcp-jobs';
import { GcpServiceDomainsAdapter } from '../packages/gcp/src/gcp-service-domains';
import { GcpServiceUsageAdapter } from '../packages/gcp/src/gcp-service-usage';
import { GcpUserTokenProvider } from '../packages/gcp/src/gcp-token-provider';
import { readGoogleBody, readGoogleError, readGoogleJson, GoogleInvalidAnswerError } from '../packages/gcp/src/google-json';

/**
 * Every Google client reads Google's answers through one reader (packages/gcp/src/google-json.ts),
 * so an empty body, a web page instead of JSON and Google's error envelope mean the same thing in
 * every module.
 *
 * The answers are modelled on what really arrives:
 * - an empty body: Cloud Storage answers 204 with no body to a delete, and some APIs answer 200
 *   with an empty body; a proxy can also cut a body off;
 * - a web page: a company proxy or captive portal between this computer and Google answers with
 *   its own HTML page, with status 200 (a sign-in page) or 502 (a "bad gateway" page);
 * - Google's error envelope: `{"error":{"code":403,"message":"...","status":"PERMISSION_DENIED",
 *   "details":[{"@type":"type.googleapis.com/google.rpc.ErrorInfo","reason":"SERVICE_DISABLED",...}]}}`,
 *   as Google sends it for an API that is off (copied from a real answer, project id replaced).
 */

const project = 'example-project';
const html = (status: number) => new Response('<!DOCTYPE html><html><body><h1>Sign in to the network</h1></body></html>',
  { status, headers: { 'content-type': 'text/html; charset=utf-8' } });
const empty = (status = 200) => new Response(status === 204 ? null : '', { status, headers: { 'content-type': 'application/json' } });
const serviceDisabled = (service: string, title: string) => Response.json({ error: {
  code: 403,
  message: `${title} has not been used in project 123456789 before or it is disabled. Enable it by visiting `
    + `https://console.developers.google.com/apis/api/${service}/overview?project=123456789 then retry. `
    + 'If you enabled this API recently, wait a few minutes for the action to propagate to our systems and retry.',
  status: 'PERMISSION_DENIED',
  details: [
    { '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'SERVICE_DISABLED', domain: 'googleapis.com',
      metadata: { service, serviceTitle: title, consumer: 'projects/123456789',
        activationUrl: `https://console.developers.google.com/apis/api/${service}/overview?project=123456789` } },
    { '@type': 'type.googleapis.com/google.rpc.Help', links: [{ description: 'Google developers console API activation',
      url: `https://console.developers.google.com/apis/api/${service}/overview?project=123456789` }] },
  ],
} }, { status: 403 });

const noWait = { sleep: async () => {} };

interface Client {
  name: string;
  errorClass: new (...args: never[]) => Error;
  /** Calls one read whose first request gets `answer` (later requests get the same kind of answer again). */
  read: (answer: () => Response) => Promise<unknown>;
  service: [string, string];
}

const clients: Client[] = [
  {
    name: 'gcp-iam', errorClass: IamError, service: ['cloudresourcemanager.googleapis.com', 'Cloud Resource Manager API'],
    read: answer => new GcpIamAdapter({ getAccessToken: async () => 'token' }, vi.fn<typeof fetch>(async () => answer()), noWait)
      .readApiStates(project, ['iam.googleapis.com']),
  },
  {
    name: 'gcp-buckets', errorClass: BucketError, service: ['storage.googleapis.com', 'Cloud Storage JSON API'],
    read: answer => new GcpBucketsAdapter({ getAccessToken: async () => 'token' }, vi.fn<typeof fetch>(async () => answer()), noWait)
      .readBucket({ projectId: project, bucketName: 'example-bucket' } as never),
  },
  {
    name: 'gcp-billing', errorClass: BillingError, service: ['cloudbilling.googleapis.com', 'Cloud Billing API'],
    // Google names the project an API is off in by its number; Soldeck looks the number up (here: the viewed project).
    read: answer => new GcpBillingAdapter({ getAccessToken: async () => 'token' }, vi.fn<typeof fetch>(async (input) => (
      String(input).startsWith('https://cloudresourcemanager.googleapis.com/v3/projects/123456789')
        ? Response.json({ projectId: project }) : answer())), noWait)
      .readBillingInfo({ projectId: project }),
  },
  {
    name: 'gcp-jobs', errorClass: JobError, service: ['run.googleapis.com', 'Cloud Run Admin API'],
    read: answer => new GcpJobsAdapter({ getAccessToken: () => 'token', fetchImpl: vi.fn<typeof fetch>(async () => answer()), readRetry: noWait })
      .readJob({ projectId: project, region: 'us-central1', jobName: 'cleanup' }),
  },
  {
    name: 'gcp-service-domains', errorClass: ServiceDomainError, service: ['run.googleapis.com', 'Cloud Run Admin API'],
    read: answer => new GcpServiceDomainsAdapter({
      fetchImpl: vi.fn<typeof fetch>(async () => answer()), now: () => 0, getAccessToken: async () => 'token', readRetry: noWait,
    }).list({ organizationId: 'org', projectId: project, region: 'us-central1', serviceName: 'backend' } as never),
  },
  {
    name: 'gcp-service-usage', errorClass: ProjectApiError, service: ['cloudresourcemanager.googleapis.com', 'Cloud Resource Manager API'],
    read: answer => new GcpServiceUsageAdapter({ getAccessToken: async () => 'token' }, vi.fn<typeof fetch>(async () => answer()), noWait)
      .listEnabledServices(project),
  },
  {
    name: 'requestJson', errorClass: GcpApiError, service: ['run.googleapis.com', 'Cloud Run Admin API'],
    read: answer => new GcpUserTokenProvider({ accessToken: 'token', fetchImpl: vi.fn<typeof fetch>(async () => answer()), readRetry: noWait })
      .requestJson(project, `https://run.googleapis.com/v2/projects/${project}/locations/us-central1/services/web`),
  },
];

async function outcome(promise: Promise<unknown>) {
  try {
    return { value: await promise };
  } catch (error) {
    return { error: error as Error };
  }
}

describe('one reader for Google answers', () => {
  for (const client of clients) {
    describe(client.name, () => {
      it('a web page with status 200 (a proxy sign-in page) is the module\'s own "invalid answer" error, never a raw parse error', async () => {
        const { error } = await outcome(client.read(() => html(200)));
        expect(error).toBeInstanceOf(client.errorClass);
        expect(error?.message).not.toMatch(/Unexpected token|JSON\.parse|is not valid JSON|SyntaxError/);
      });

      it('a web page with status 502 (a proxy error page) is the read message, as a Google 502 would be', async () => {
        const { error } = await outcome(client.read(() => html(502)));
        expect(error).toBeInstanceOf(client.errorClass);
        expect(error?.message).toMatch(/HTTP 502/);
      });

      it('an empty 200 body is an invalid answer (Google sends {} when it has nothing to say), never a raw error or "nothing there"', async () => {
        const { error } = await outcome(client.read(() => empty()));
        expect(error).toBeInstanceOf(client.errorClass);
        expect(error?.name).not.toMatch(/^(TypeError|SyntaxError)$/);
      });

      it("Google's error envelope for an API that is off says so in plain words", async () => {
        const [service, title] = client.service;
        const { error } = await outcome(client.read(() => serviceDisabled(service, title)));
        expect(error).toBeInstanceOf(client.errorClass);
        expect(error?.message).toMatch(/turned off|Enable the Service Usage API/);
      });
    });
  }
});

describe('the reader', () => {
  it('reads an empty body, JSON, a web page and a JSON value that is not an object', async () => {
    await expect(readGoogleBody(empty())).resolves.toEqual({ kind: 'empty' });
    await expect(readGoogleBody(empty(204))).resolves.toEqual({ kind: 'empty' });
    await expect(readGoogleBody(new Response('  \n'))).resolves.toEqual({ kind: 'empty' });
    await expect(readGoogleBody(Response.json({ a: 1 }))).resolves.toEqual({ kind: 'json', value: { a: 1 } });
    await expect(readGoogleBody(html(200))).resolves.toEqual({ kind: 'not-json' });
    await expect(readGoogleBody(new Response('[1,2]'))).resolves.toEqual({ kind: 'not-json' });
    await expect(readGoogleBody(new Response('null'))).resolves.toEqual({ kind: 'not-json' });
  });

  it('a successful answer: an object, {} for 204, and a plain error for an empty 200 or anything that is not a JSON object', async () => {
    await expect(readGoogleJson(Response.json({ name: 'x' }))).resolves.toEqual({ name: 'x' });
    await expect(readGoogleJson(Response.json({}))).resolves.toEqual({});
    await expect(readGoogleJson(empty(204))).resolves.toEqual({});
    await expect(readGoogleJson(empty())).rejects.toThrow(/HTTP 200 with an empty answer/);
    await expect(readGoogleJson(new Response('[]'))).rejects.toBeInstanceOf(GoogleInvalidAnswerError);
    const error = await readGoogleJson(html(200)).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(GoogleInvalidAnswerError);
    expect((error as Error).message).toMatch(/not JSON/);
    expect((error as Error).message).not.toMatch(/Sign in to the network/);
  });

  it("a failed answer: Google's envelope, or nothing for an empty body, a web page or JSON without an error object", async () => {
    const envelope = await readGoogleError(serviceDisabled('run.googleapis.com', 'Cloud Run Admin API'));
    expect(envelope?.error?.status).toBe('PERMISSION_DENIED');
    expect(envelope?.error?.details?.[0]?.reason).toBe('SERVICE_DISABLED');
    await expect(readGoogleError(empty(503))).resolves.toBeUndefined();
    await expect(readGoogleError(html(502))).resolves.toBeUndefined();
    await expect(readGoogleError(Response.json({ message: 'proxy said no' }, { status: 403 }))).resolves.toBeUndefined();
    await expect(readGoogleError(Response.json({ error: 'a string' }, { status: 400 }))).resolves.toBeUndefined();
  });

  it('a body that cannot be read (the connection dropped) is no envelope for a failure, and an error for a success', async () => {
    const broken = () => new Response(new ReadableStream({ start(controller) { controller.error(new TypeError('terminated')); } }), { status: 200 });
    await expect(readGoogleError(broken())).resolves.toBeUndefined();
    await expect(readGoogleJson(broken())).rejects.toThrow();
  });
});

/**
 * Guard: Google Cloud answers are read only through google-json.ts. A module that reads a body
 * itself (`.json()`, `.text()`) is listed here with the reason, so a reviewer sees it.
 */
const SCANNED = ['packages/gcp/src', 'apps/worker/src', 'packages/core/src'];
const BODY_READERS: Record<string, { reads: number; why: string }> = {
  'packages/gcp/src/google-json.ts': { reads: 1, why: 'the reader itself' },
  'packages/gcp/src/transient-read.ts': { reads: 1, why: 'reads a failed answer once for all its tries, then parses it with parseGoogleError' },
  'packages/gcp/src/gcp-user-credentials.ts': { reads: 5, why: 'the sign-in itself: OAuth token endpoint, metadata server, userinfo (not Google Cloud API answers; their own formats)' },
  'packages/core/src/deployments.ts': { reads: 1, why: 'GitHub API' },
  'packages/core/src/github-app.ts': { reads: 1, why: 'GitHub API' },
  'packages/gcp/src/oci-registry.ts': { reads: 1, why: 'public container registries (Docker Hub, ghcr.io, quay.io: tokens, manifests, tags): not Google answers; their own formats, read as a stream and stopped at 1 MB (readBodyText)' },
  'packages/gcp/src/github-app-build-source.ts': { reads: 1, why: 'GitHub source archive download: not a Google answer; read as a stream with a size limit' },
};

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' || entry.name === 'fakes' ? [] : sources(full);
    return /\.ts$/.test(entry.name) && !/\.test\.ts$/.test(entry.name) ? [full.replace(/\\/g, '/')] : [];
  });
}

/** `.json()`, `.text()` and `.getReader()` calls in code (comments removed: a comment may name them). A stream read is a body read too. */
export function bodyReads(source: string): number {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/([;,{}()])\s*\/\/.*$/gm, '$1');
  return [...code.matchAll(/\.(?:json|text|getReader)\(\s*\)/g)].length;
}

describe('every Google answer is read through google-json.ts', () => {
  const found = Object.fromEntries(SCANNED.flatMap(sources)
    .map(file => [file, bodyReads(fs.readFileSync(file, 'utf8'))] as const).filter(([, reads]) => reads > 0));

  it('no module reads an answer body itself, except the ones listed with a reason', () => {
    const unexpected = Object.entries(found).filter(([file, reads]) => reads > (BODY_READERS[file]?.reads ?? 0))
      .map(([file, reads]) => `${file}: ${reads} body read(s). Read Google answers with readGoogleJson / readGoogleError (google-json.ts).`);
    expect(unexpected).toEqual([]);
  });

  it('the list holds no stale entries', () => {
    const stale = Object.entries(BODY_READERS).filter(([file, { reads }]) => (found[file] ?? 0) !== reads)
      .map(([file, { reads }]) => `${file}: listed with ${reads}, found ${found[file] ?? 0}`);
    expect(stale).toEqual([]);
  });

  it('the scan finds the reads it must refuse and ignores comments', () => {
    expect(bodyReads('const body = await response.json();')).toBe(1);
    expect(bodyReads('const payload = await response.clone().json().catch(() => undefined);')).toBe(1);
    expect(bodyReads('const text = await response.text( );')).toBe(1);
    expect(bodyReads('const reader = response.body.getReader();')).toBe(1);
    expect(bodyReads('// await response.json() in a comment\nawait readGoogleJson(response);')).toBe(0);
    expect(bodyReads('/* response.text() */ const x = JSON.stringify(value);')).toBe(0);
  });
});
