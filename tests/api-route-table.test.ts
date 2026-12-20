/**
 * Walks the whole API route table (every `route.ts` under apps/web/src/app/api) and fails when a
 * route is not exported through `apiRoute` (apps/web/src/api-route.ts), or does not behave as
 * every route must:
 *
 * - a `Host` that is not this computer is answered 403;
 * - a request without the access key is answered 401 `access_link_required`, with no exception:
 *   the one address that needs no key is answered in front of the server and has no route;
 * - a state-changing request with a body over the largest limit is answered 413, with and without
 *   a `Content-Length`;
 * - those answers, and an ordinary one, carry the security headers and `X-Request-Id`.
 *
 * It also fails when the app has a route handler file this walk does not see (another folder,
 * another extension).
 *
 * So a new route cannot forget any of it. Nothing listens on a port and nothing is changed: the
 * refusals happen before any handler runs, and the ordinary answers are read as a signed-out user.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { FakeAccountAccessAdapter } from '../packages/core/src/fakes/gcp-permissions';
import { isApiRoute } from '../apps/web/src/api-route';
import { MAX_BODY_LIMIT_BYTES } from '../apps/web/src/json-body';
import { createMemoryGoogleSessionStore, setGoogleSessionDependencies } from '../apps/web/src/google-session';
import { hasSecurityHeaders } from '../apps/web/src/security-headers';
import { createAgentKey, revokeAgentKey } from '../packages/core/src/agent-keys';
import { accessCookie } from './access-cookie';

type Handler = (request: Request, context: { params: Promise<Record<string, string>> }) => Promise<Response> | Response;
type RouteModule = Record<string, unknown>;

const routeFiles = import.meta.glob<RouteModule>('../apps/web/src/app/api/**/route.ts');
const BASE = 'http://127.0.0.1:3999';
const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const;
const STATE_CHANGING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
/** What a route file may export besides its handlers (Next.js route segment settings). */
const SETTINGS = new Set(['dynamic', 'runtime', 'revalidate', 'maxDuration', 'fetchCache', 'preferredRegion', 'dynamicParams']);

interface Route { name: string; path: string; params: Record<string, string>; module: RouteModule }
let table: Route[] = [];
/** The agent address takes an agent key where every other route takes the access key (tests/agent-door.test.ts). */
const AGENT_DOOR = 'agent/mcp';
let agentKey: { id: string; key: string } | null = null;

beforeAll(async () => {
  for (const [file, load] of Object.entries(routeFiles)) {
    const name = file.replace(/^.*\/app\/api\//, '').replace(/\/route\.ts$/, '');
    const params: Record<string, string> = {};
    const path = name.split('/').map(segment => {
      const parameter = /^\[(.+)\]$/.exec(segment)?.[1];
      if (!parameter) return segment;
      params[parameter] = parameter === 'origin' ? 'managed' : '00000000-0000-4000-8000-00000000000a';
      return params[parameter];
    }).join('/');
    table.push({ name, path, params, module: await load() });
  }
  table = table.sort((a, b) => a.name.localeCompare(b.name));
  // Signed out, and no database within reach: an ordinary request is answered without doing anything.
  vi.stubEnv('DATABASE_URL', 'postgres://nobody:nothing@127.0.0.1:9/none');
  const accounts = new FakeAccountAccessAdapter();
  accounts.account = null;
  setGoogleSessionDependencies({ accounts, store: createMemoryGoogleSessionStore(null) });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  // The port of BASE, as the check in front of the server notes it: the key is this install's.
  (await import('../apps/web/src/local-access')).rememberServerAddress('127.0.0.1', 3999);
  const made = createAgentKey({ name: 'route table walk', projectId: '00000000-0000-4000-8000-00000000000b' }, 3999);
  agentKey = { id: made.record.id, key: made.key };
}, 120_000);

afterAll(() => {
  if (agentKey) revokeAgentKey(agentKey.id, 3999);
  setGoogleSessionDependencies(null);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function handlers(route: Route): [string, Handler][] {
  return METHODS.filter(method => typeof route.module[method] === 'function').map(method => [method, route.module[method] as Handler]);
}

function call(route: Route, method: string, handler: Handler, init: { headers?: Record<string, string>; body?: BodyInit; cookie?: boolean } = {}) {
  const credential: Record<string, string> = route.name === AGENT_DOOR ? { authorization: `Bearer ${agentKey!.key}` } : { cookie: accessCookie() };
  const headers: Record<string, string> = { host: '127.0.0.1:3999', ...(init.cookie === false ? {} : credential), ...init.headers };
  const request = new Request(`${BASE}/api/${route.path}`, {
    method, headers, body: init.body, ...(init.body instanceof ReadableStream ? { duplex: 'half' } : {}),
  } as RequestInit);
  return Promise.resolve(handler(request, { params: Promise.resolve(route.params) }));
}

function missingHeaders(response: Response): string | null {
  if (!hasSecurityHeaders(response.headers)) return 'lacks the security headers';
  if (!/^[A-Za-z0-9_-]{8,32}$/.test(response.headers.get('x-request-id') ?? '')) return 'lacks X-Request-Id';
  return null;
}

/** Runs `check` for every route and method, and fails with the list of those it returns a complaint for. */
async function walk(check: (route: Route, method: string, handler: Handler) => Promise<string | null>, only?: (method: string) => boolean) {
  const failures: string[] = [];
  let calls = 0;
  for (const route of table) {
    for (const [method, handler] of handlers(route)) {
      if (only && !only(method)) continue;
      calls++;
      const complaint = await check(route, method, handler).catch(error => `threw ${String(error).slice(0, 120)}`);
      if (complaint) failures.push(`${method} ${route.name}: ${complaint}`);
    }
  }
  expect(calls).toBeGreaterThan(0);
  expect(failures).toEqual([]);
}

describe('every API route', () => {
  test('the route table was found', () => {
    expect(table.length).toBeGreaterThan(100);
    for (const name of ['health', 'auth/session', 'install', 'cloud-targets']) {
      expect(table.some(route => route.name === name), name).toBe(true);
    }
  });

  test('no route answers the access address: it is answered in front of the server, and nothing behind that needs no key', () => {
    expect(table.filter(route => route.name === 'access' || route.name.startsWith('access/')).map(route => route.name)).toEqual([]);
    expect(existsSync('apps/web/src/app/api/access')).toBe(false);
    // The one place that may say "this address needs no key" is the check in front of the server.
    const says: string[] = [];
    const look = (folder: string) => {
      for (const entry of readdirSync(folder, { withFileTypes: true })) {
        const file = join(folder, entry.name);
        if (entry.isDirectory()) look(file);
        else if (/\.(ts|tsx|mjs)$/.test(entry.name) && /needsNoKey\s*:/.test(readFileSync(file, 'utf8'))) says.push(file.replace(/\\/g, '/'));
      }
    };
    look('apps/web/src');
    expect(says.sort()).toEqual(['apps/web/src/front-check.ts']);
  });

  test('exports its handlers through apiRoute, and nothing else but route settings', () => {
    const failures: string[] = [];
    for (const route of table) {
      for (const [name, value] of Object.entries(route.module)) {
        if (SETTINGS.has(name) && typeof value !== 'function') continue;
        if (typeof value !== 'function') failures.push(`${route.name}: exports ${name}, which is neither a handler nor a route setting`);
        else if (!isApiRoute(value)) failures.push(`${name} ${route.name}: not exported through apiRoute`);
        else if (!(METHODS as readonly string[]).includes(name)) failures.push(`${route.name}: exports a function named ${name}, which is not an HTTP method`);
      }
      if (!handlers(route).length) failures.push(`${route.name}: exports no handler`);
    }
    expect(failures).toEqual([]);
  });

  test('answers a Host that is not this computer with 403, with or without the access key', async () => {
    await walk(async (route, method, handler) => {
      for (const cookie of [true, false]) {
        const response = await call(route, method, handler, { headers: { host: 'evil.example' }, cookie });
        if (response.status !== 403) return `answered a foreign Host with ${response.status}`;
        const missing = missingHeaders(response);
        if (missing) return `its 403 ${missing}`;
      }
      return null;
    });
  }, 120_000);

  test('answers a request without the access key with 401 access_link_required', async () => {
    await walk(async (route, method, handler) => {
      for (const headers of [{}, { cookie: 'soldeck_access=wrong' }] as Record<string, string>[]) {
        const response = await call(route, method, handler, { cookie: false, headers });
        const body = await response.json().catch(() => null) as { code?: unknown } | null;
        // The agent address asks for an agent key, and refuses any cookie outright.
        const expected = route.name !== AGENT_DOOR ? [401, 'access_link_required']
          : headers.cookie ? [403, 'agent_door_browser'] : [401, 'agent_key_required'];
        if (response.status !== expected[0] || body?.code !== expected[1]) {
          return `answered a request without the access key with ${response.status} ${JSON.stringify(body)?.slice(0, 80)}`;
        }
        const missing = missingHeaders(response);
        if (missing) return `its 401 ${missing}`;
      }
      return null;
    });
  }, 120_000);

  test('answers a body over the limit with 413, with and without a Content-Length', async () => {
    const tooLarge = 'x'.repeat(MAX_BODY_LIMIT_BYTES + 1);
    const chunk = new TextEncoder().encode('x'.repeat(64 * 1024));
    await walk(async (route, method, handler) => {
      const counted = await call(route, method, handler, { headers: { 'content-type': 'application/json' }, body: tooLarge });
      if (counted.status !== 413) return `answered a ${tooLarge.length}-byte body with ${counted.status}`;
      const missing = missingHeaders(counted);
      if (missing) return `its 413 ${missing}`;
      // The same size in chunks, without a Content-Length.
      let sent = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent > MAX_BODY_LIMIT_BYTES) controller.close();
          else {
            sent += chunk.byteLength;
            controller.enqueue(chunk);
          }
        },
      }, { highWaterMark: 0 });
      const chunked = await call(route, method, handler, { headers: { 'content-type': 'application/json' }, body: stream });
      if (chunked.status !== 413) return `answered a chunked body over the limit with ${chunked.status}`;
      return missingHeaders(chunked) ? `its chunked 413 ${missingHeaders(chunked)}` : null;
    }, method => STATE_CHANGING.has(method));
  }, 240_000);

  test('puts the security headers and a request id on an ordinary answer', async () => {
    await walk(async (route, method, handler) => {
      const response = await call(route, method, handler);
      const missing = missingHeaders(response);
      return missing ? `its ordinary answer (${response.status}) ${missing}` : null;
    }, method => method === 'GET');
  }, 240_000);
});

describe('an error nobody foresaw', () => {
  // The source of the web app's server code: everything under apps/web/src except components and browser helpers.
  const sources = import.meta.glob<string>(['../apps/web/src/**/*.ts', '!../apps/web/src/components/**', '!../apps/web/src/lib/**'], {
    query: '?raw', import: 'default', eager: true,
  });
  /** The only places that build such an answer: the shared responder, and the check in front of the server. */
  const ANSWERS_IT = new Set(['../apps/web/src/api-route.ts', '../apps/web/src/front-check.ts']);
  /** `auth.ts` defines the mapper of known errors; it answers none that it does not know. */
  const MAPS_KNOWN_ERRORS_ONLY = new Set(['../apps/web/src/auth.ts']);

  test('the source of the server code was found', () => {
    expect(Object.keys(sources).length).toBeGreaterThan(100);
    expect(Object.keys(sources)).toContain('../apps/web/src/api-route.ts');
  });

  test('is answered with HTTP 500 by the shared responder only: no module builds a 500 of its own', () => {
    const offenders = Object.entries(sources)
      .filter(([path]) => !ANSWERS_IT.has(path))
      .flatMap(([path, source]) => source.split(/\r?\n/)
        .map((line, index) => ({ line, at: `${path}:${index + 1}` }))
        .filter(({ line }) => !/^\s*(\/\/|\*)/.test(line) && /\bstatus\s*[:=]\s*500\b|\b(?:json\w*|Response)\b[^;]*,\s*500\s*\)/i.test(line))
        .map(({ at, line }) => `${at}  ${line.trim()}`));
    expect(offenders, 'answer an unforeseen error through respond() or unexpectedErrorResponse() in api-route.ts, so it is logged with a request id').toEqual([]);
  });

  test('is logged with a request id by every module that maps known errors itself', () => {
    // A module that calls the mapper of known errors in a catch block of its own must hand what is
    // left to the shared responder; otherwise the error would be thrown away unlogged.
    const offenders = Object.entries(sources)
      .filter(([path, source]) => !ANSWERS_IT.has(path) && !MAPS_KNOWN_ERRORS_ONLY.has(path) && /\bauthErrorResponse\(/.test(source))
      .filter(([, source]) => !/\b(respond|unexpectedErrorResponse)\(/.test(source))
      .map(([path]) => path);
    expect(offenders).toEqual([]);
  });
});

describe('the files Next.js serves as route handlers', () => {
  /** Every file under `app/` that Next.js would take for a route handler, whatever its extension. */
  function routeHandlerFiles(folder: string, found: string[] = []): string[] {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const full = join(folder, entry.name);
      if (entry.isDirectory()) routeHandlerFiles(full, found);
      else if (/^route\.[cm]?[jt]sx?$/.test(entry.name)) found.push(full.replaceAll('\\', '/'));
    }
    return found;
  }

  test('are exactly the files this test walks: none outside app/api, none under another extension', () => {
    const app = join(import.meta.dirname, '..', 'apps', 'web', 'src', 'app');
    const onDisk = routeHandlerFiles(app).map(file => file.slice(file.indexOf('/apps/web/src/app/'))).sort();
    const walked = Object.keys(routeFiles).map(file => file.slice(file.indexOf('/apps/web/src/app/'))).sort();
    expect(walked.length).toBeGreaterThan(100);
    // A handler in `app/x/route.ts`, or in `route.tsx`, `route.js`, `route.jsx`, would be served by
    // Next.js and looked at by none of the tests above.
    expect(onDisk).toEqual(walked);
  });

  test('the walk finds each of those shapes', () => {
    const fake = mkdtempSync(join(tmpdir(), 'soldeck-route-shapes-'));
    try {
      const shapes = ['api/a/route.ts', 'api/b/route.tsx', 'api/c/route.js', 'api/d/route.jsx', 'other/route.ts', 'other/deep/[id]/route.mjs'];
      for (const shape of shapes) {
        mkdirSync(join(fake, shape, '..'), { recursive: true });
        writeFileSync(join(fake, shape), '');
      }
      writeFileSync(join(fake, 'api', 'a', 'router.ts'), '');
      writeFileSync(join(fake, 'api', 'a', 'route.test.ts'), '');
      writeFileSync(join(fake, 'api', 'a', 'page.tsx'), '');
      const prefix = fake.replaceAll('\\', '/');
      expect(routeHandlerFiles(fake).map(file => file.slice(prefix.length + 1)).sort()).toEqual([...shapes].sort());
    } finally {
      rmSync(fake, { recursive: true, force: true });
    }
  });
});
