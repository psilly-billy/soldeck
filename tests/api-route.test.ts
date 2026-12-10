/**
 * The route wrapper and the shared error responder (apps/web/src/api-route.ts), and the security
 * headers every answer carries (apps/web/src/security-headers.ts).
 */
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, test, vi, type MockInstance } from 'vitest';
import { AuthorizationError, NotVisibleToAccountError, SignInRequiredError } from '../packages/core/src/actor';
import { apiRoute, currentRequestId, isApiRoute, REQUEST_ID_HEADER, respond } from '../apps/web/src/api-route';
import { jsonNoStore } from '../apps/web/src/auth';
import { DEFAULT_BODY_LIMIT_BYTES, MAX_BODY_LIMIT_BYTES, readJsonBody } from '../apps/web/src/json-body';
import {
  API_CONTENT_SECURITY_POLICY, applySecurityHeaders, hasSecurityHeaders, pageContentSecurityPolicy, withFrameAncestorsNone,
} from '../apps/web/src/security-headers';
import { forgetCachedAccessKey } from '../packages/core/src/local-access-key';
import { accessCookie } from './access-cookie';

const URL_BASE = 'http://127.0.0.1:3000';

function request(method = 'GET', init: { headers?: Record<string, string>; body?: BodyInit; path?: string; cookie?: boolean } = {}) {
  const headers: Record<string, string> = { host: '127.0.0.1:3000', ...(init.cookie === false ? {} : { cookie: accessCookie() }), ...init.headers };
  return new Request(`${URL_BASE}${init.path ?? '/api/things'}`, {
    method, headers, body: init.body, ...(init.body instanceof ReadableStream ? { duplex: 'half' } : {}),
  } as RequestInit);
}

/** A body stream that says whether anybody asked it for a byte. */
function watchedBody(chunks: string[]) {
  const state = { pulled: 0, cancelled: 0 };
  const encoder = new TextEncoder();
  let index = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      state.pulled++;
      if (index < chunks.length) controller.enqueue(encoder.encode(chunks[index++]));
      else controller.close();
    },
    cancel() {
      state.cancelled++;
    },
  }, { highWaterMark: 0 });
  return { stream, state };
}

let errors: MockInstance<typeof console.error>;

beforeEach(() => {
  errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  forgetCachedAccessKey();
});

const ok = () => apiRoute(() => Response.json({ ok: true }));

describe('apiRoute: the order of the checks', () => {
  test('a wrapped handler is recognisable, a bare one is not', () => {
    expect(isApiRoute(ok())).toBe(true);
    expect(isApiRoute(() => Response.json({}))).toBe(false);
    expect(isApiRoute(undefined)).toBe(false);
  });

  test('a foreign Host is refused (403) before the access key is looked at', async () => {
    const handler = vi.fn(() => Response.json({}));
    for (const cookie of [true, false]) {
      const response = await apiRoute(handler)(request('GET', { headers: { host: 'evil.example' }, cookie }));
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'Open Soldeck at http://127.0.0.1 or http://localhost on this computer.' });
    }
    expect(handler).not.toHaveBeenCalled();
  });

  test('a request without the access key is refused (401) before the handler and before its body is read', async () => {
    const handler = vi.fn(() => Response.json({}));
    const body = watchedBody(['{}']);
    const response = await apiRoute(handler)(request('POST', { cookie: false, body: body.stream }));
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ code: 'access_link_required' });
    expect(handler).not.toHaveBeenCalled();
    expect(body.state.pulled).toBe(0);
  });

  test('no address is an exception: a handler placed at the access address needs the key like any other', async () => {
    // The address that needs no key is answered in front of the server. Behind it the wrapper never
    // takes an exemption from the address a request names.
    const handler = vi.fn(() => Response.json({ secret: 'reached' }));
    for (const path of ['/api/access', '/api/access?link=x', '/api/access?proof=x', '/api/access/', '/api/access/x']) {
      for (const method of ['GET', 'HEAD', 'POST']) {
        const response = await apiRoute(handler)(request(method, { cookie: false, path }));
        expect(response.status, `${method} ${path}`).toBe(401);
        if (method !== 'HEAD') expect(await response.json(), `${method} ${path}`).toMatchObject({ code: 'access_link_required' });
      }
    }
    expect(handler).not.toHaveBeenCalled();
    // With the key it is a handler like any other.
    expect((await apiRoute(handler)(request('GET', { path: '/api/access?link=x' }))).status).toBe(200);
    // The wrapper's own file says nothing about that address.
    expect(readFileSync('apps/web/src/api-route.ts', 'utf8')).not.toMatch(/needsNoKey|ACCESS_LINK_PATH|isAccessLinkPath|api\/access/);
  });

  test('a request another page started is refused (403) with or without the key, whatever its method, before the handler', async () => {
    const handler = vi.fn(() => Response.json({}));
    for (const cookie of [true, false]) {
      for (const method of ['GET', 'POST', 'DELETE']) {
        for (const headers of [{ origin: 'https://attacker.example' }, { origin: 'http://127.0.0.1:8080' }, { 'sec-fetch-site': 'same-site' }, { 'sec-fetch-site': 'cross-site' }] as Record<string, string>[]) {
          const body = method === 'POST' ? watchedBody(['{}']) : null;
          const response = await apiRoute(handler)(request(method, { cookie, headers, ...(body ? { body: body.stream } : {}) }));
          expect(response.status, `${method} ${JSON.stringify(headers)}`).toBe(403);
          expect(await response.json()).toEqual({ error: 'Cross-site request rejected.' });
          if (body) expect(body.state.pulled).toBe(0);
        }
      }
    }
    expect(handler).not.toHaveBeenCalled();
  });

  test('a cross-site POST is refused (403) before one byte of its body is read', async () => {
    const handler = vi.fn(() => Response.json({}));
    for (const headers of [{ origin: 'https://attacker.example' }, { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site' }] as Record<string, string>[]) {
      const body = watchedBody(['{"a":1}']);
      const response = await apiRoute(handler)(request('POST', { headers, body: body.stream }));
      expect(response.status, JSON.stringify(headers)).toBe(403);
      expect(await response.json()).toEqual({ error: 'Cross-site request rejected.' });
      expect(body.state.pulled, JSON.stringify(headers)).toBe(0);
    }
    expect(handler).not.toHaveBeenCalled();
  });

  test('a setup that could reach beyond this computer is refused (503)', async () => {
    vi.stubEnv('SOLDECK_LOCAL_BIND_ADDRESS', '0.0.0.0');
    const response = await ok()(request());
    expect(response.status).toBe(503);
    expect(hasSecurityHeaders(response.headers)).toBe(true);
  });

  test('when the access key cannot be read, the request is refused (503)', async () => {
    const cookie = accessCookie();
    vi.stubEnv('SOLDECK_ACCESS_DIR', `${import.meta.filename}/no-such-folder`);
    forgetCachedAccessKey();
    const handler = vi.fn(() => Response.json({}));
    const response = await apiRoute(handler)(request('GET', { cookie: false, headers: { cookie } }));
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: 'access_key_unavailable' });
    expect(handler).not.toHaveBeenCalled();
  });
});

describe('apiRoute: the request body', () => {
  test('the default limit is 64 KiB and no route may ask for more than 1 MiB', () => {
    expect(DEFAULT_BODY_LIMIT_BYTES).toBe(64 * 1024);
    expect(MAX_BODY_LIMIT_BYTES).toBe(1024 * 1024);
    expect(() => apiRoute(() => Response.json({}), { maxBodyBytes: MAX_BODY_LIMIT_BYTES + 1 })).toThrow('at most 1048576');
    expect(() => apiRoute(() => Response.json({}), { maxBodyBytes: -1 })).toThrow();
    expect(() => apiRoute(() => Response.json({}), { maxBodyBytes: 1.5 })).toThrow();
  });

  test('a body over the limit by its Content-Length is refused (413) without being read', async () => {
    const handler = vi.fn(() => Response.json({}));
    const body = watchedBody(['x']);
    const response = await apiRoute(handler)(request('POST', {
      headers: { 'content-length': String(DEFAULT_BODY_LIMIT_BYTES + 1), 'content-type': 'application/json' }, body: body.stream,
    }));
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: 'The request body is larger than 64 KiB, the most this address accepts.' });
    expect(body.state.pulled).toBe(0);
    expect(handler).not.toHaveBeenCalled();
    expect(hasSecurityHeaders(response.headers)).toBe(true);
  });

  test('a chunked body without Content-Length is counted, and reading stops at the limit', async () => {
    const handler = vi.fn(() => Response.json({}));
    const chunk = 'x'.repeat(16 * 1024);
    const body = watchedBody(Array.from({ length: 40 }, () => chunk));
    const sent = request('POST', { body: body.stream });
    expect(sent.headers.has('content-length')).toBe(false);
    const response = await apiRoute(handler)(sent);
    expect(response.status).toBe(413);
    expect(handler).not.toHaveBeenCalled();
    // 64 KiB is four chunks; the fifth goes over. The other 35 were never asked for.
    expect(body.state.pulled).toBe(5);
    expect(body.state.cancelled).toBe(1);
  });

  test('a body of exactly the limit passes; a route may raise or lower its limit', async () => {
    const echo = (limit?: number) => apiRoute(async received => Response.json({ length: (await received.text()).length }),
      limit === undefined ? {} : { maxBodyBytes: limit });
    const exact = await echo()(request('POST', { body: 'x'.repeat(DEFAULT_BODY_LIMIT_BYTES) }));
    expect(await exact.json()).toEqual({ length: DEFAULT_BODY_LIMIT_BYTES });
    expect((await echo()(request('POST', { body: 'x'.repeat(DEFAULT_BODY_LIMIT_BYTES + 1) }))).status).toBe(413);
    expect((await echo(256 * 1024)(request('POST', { body: 'x'.repeat(200 * 1024) }))).status).toBe(200);
    const small = await echo(8 * 1024)(request('POST', { body: 'x'.repeat(8 * 1024 + 1) }));
    expect(small.status).toBe(413);
    expect(await small.json()).toEqual({ error: 'The request body is larger than 8 KiB, the most this address accepts.' });
  });

  test('the handler can read the body any way it likes, and none can read more than arrived', async () => {
    const read = (how: (received: Request) => Promise<unknown>) => apiRoute(async received => Response.json({ value: await how(received) }));
    const json = { headers: { 'content-type': 'application/json' }, body: '{"name":"a"}' };
    expect(await (await read(received => received.json())(request('POST', json))).json()).toEqual({ value: { name: 'a' } });
    expect(await (await read(received => received.text())(request('POST', json))).json()).toEqual({ value: '{"name":"a"}' });
    expect(await (await read(received => readJsonBody(received))(request('PUT', json))).json()).toEqual({ value: { name: 'a' } });
    const form = { headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'name=a&other=b' };
    expect(await (await read(async received => Object.fromEntries(await received.formData()))(request('POST', form))).json())
      .toEqual({ value: { name: 'a', other: 'b' } });
    const multipart = new FormData();
    multipart.set('name', 'a');
    expect(await (await read(async received => Object.fromEntries(await received.formData()))(request('POST', { body: multipart }))).json())
      .toEqual({ value: { name: 'a' } });
    // The handler sees the same method, address and headers.
    const seen = await apiRoute(received => Response.json({
      method: received.method, url: received.url, type: received.headers.get('content-type'), custom: received.headers.get('x-custom'),
    }))(request('PATCH', { path: '/api/things/7?x=1', headers: { 'content-type': 'application/json', 'x-custom': 'yes' }, body: '{}' }));
    expect(await seen.json()).toEqual({ method: 'PATCH', url: `${URL_BASE}/api/things/7?x=1`, type: 'application/json', custom: 'yes' });
  });

  test('a request without a body reaches the handler as it is', async () => {
    for (const method of ['GET', 'HEAD', 'DELETE', 'POST']) {
      const response = await apiRoute(received => Response.json({ body: received.body === null }))(request(method));
      expect(response.status, method).toBe(200);
    }
  });

  test('the context of a route with path parameters is passed on', async () => {
    const route = apiRoute(async (_request, context: { params: Promise<{ id: string }> }) => Response.json(await context.params));
    expect(await (await route(request(), { params: Promise.resolve({ id: '7' }) })).json()).toEqual({ id: '7' });
  });
});

describe('apiRoute: every answer', () => {
  const expectFinished = (response: Response, label: string) => {
    expect(hasSecurityHeaders(response.headers), label).toBe(true);
    expect(response.headers.get('x-request-id'), label).toMatch(/^[A-Za-z0-9_-]{8}$/);
    expect(response.headers.get('cache-control'), label).toBeTruthy();
  };

  test('carries the security headers, a request id and no-store: answers, refusals, redirects and failures alike', async () => {
    const answers: [string, Response][] = [
      ['200', await ok()(request())],
      ['404', await apiRoute(() => Response.json({ error: 'Not found.' }, { status: 404 }))(request())],
      ['redirect', await apiRoute(() => Response.redirect(`${URL_BASE}/elsewhere`, 303))(request())],
      ['thrown', await apiRoute(() => { throw new Error('boom'); })(request())],
      ['known error', await apiRoute(() => { throw new SignInRequiredError(null, null); })(request())],
      ['403 host', await ok()(request('GET', { headers: { host: 'evil.example' } }))],
      ['401 no key', await ok()(request('GET', { cookie: false }))],
      ['403 cross-site', await ok()(request('POST', { headers: { origin: 'https://attacker.example' }, body: '{}' }))],
      ['413', await ok()(request('POST', { body: 'x'.repeat(DEFAULT_BODY_LIMIT_BYTES + 1) }))],
      ['not a Response', await apiRoute((() => ({ not: 'a response' })) as unknown as () => Response)(request())],
    ];
    for (const [label, response] of answers) {
      expectFinished(response, label);
      expect(response.headers.get('content-security-policy'), label).toBe(API_CONTENT_SECURITY_POLICY);
      expect(response.headers.get('x-frame-options'), label).toBe('DENY');
      expect(response.headers.get('x-content-type-options'), label).toBe('nosniff');
      expect(response.headers.get('referrer-policy'), label).toBe('no-referrer');
      expect(response.headers.get('cache-control'), label).toBe('no-store');
    }
    expect(answers.map(([, response]) => response.status)).toEqual([200, 404, 303, 500, 401, 403, 401, 403, 413, 500]);
    expect(answers[2][1].headers.get('location')).toBe(`${URL_BASE}/elsewhere`);
  });

  test('a handler\'s own Cache-Control, stricter policy and referrer policy are kept; frames stay forbidden', async () => {
    const response = await apiRoute(() => new Response('<p>page</p>', {
      headers: {
        'Cache-Control': 'private, max-age=60', 'Referrer-Policy': 'same-origin',
        'Content-Security-Policy': "default-src 'none'; script-src 'nonce-abc'; frame-ancestors https://evil.example",
      },
    }))(request());
    expect(response.headers.get('cache-control')).toBe('private, max-age=60');
    expect(response.headers.get('referrer-policy')).toBe('same-origin');
    expect(response.headers.get('content-security-policy')).toBe("default-src 'none'; script-src 'nonce-abc'; frame-ancestors 'none'");
    // A referrer policy that would send addresses to other sites is replaced.
    const loose = await apiRoute(() => new Response('x', { headers: { 'Referrer-Policy': 'unsafe-url' } }))(request());
    expect(loose.headers.get('referrer-policy')).toBe('no-referrer');
  });

  test('the request id is the one the proxy made, when it looks like one', async () => {
    const seen: (string | undefined)[] = [];
    const route = apiRoute(() => {
      seen.push(currentRequestId());
      return Response.json({});
    });
    const fromProxy = await route(request('GET', { headers: { [REQUEST_ID_HEADER]: 'AbC123_-' } }));
    expect(fromProxy.headers.get('x-request-id')).toBe('AbC123_-');
    const invented = await route(request('GET', { headers: { [REQUEST_ID_HEADER]: '<script>alert(1)</script>' } }));
    expect(invented.headers.get('x-request-id')).toMatch(/^[A-Za-z0-9_-]{8}$/);
    expect(seen[0]).toBe('AbC123_-');
    expect(seen[1]).toBe(invented.headers.get('x-request-id'));
    expect(currentRequestId()).toBeUndefined();
    // Two requests never share an id.
    const [a, b] = await Promise.all([ok()(request()), ok()(request())]);
    expect(a.headers.get('x-request-id')).not.toBe(b.headers.get('x-request-id'));
  });
});

describe('an error nobody foresaw', () => {
  class SecretError extends Error {}

  test('is logged once with the request id, the method, the path and the stack; the answer has the id and not the error', async () => {
    const route = apiRoute(() => respond(() => {
      throw new SecretError('relation "environments" does not exist; password=hunter2');
    }, { failure: 'Thing request failed. Try again.', code: 'internal_error' }));
    const response = await route(request('POST', { path: '/api/things/7?token=one-time-code', body: '{}' }));
    expect(response.status).toBe(500);
    const body = await response.json();
    const id = response.headers.get('x-request-id');
    expect(body).toEqual({ error: 'Thing request failed. Try again.', code: 'internal_error', requestId: id });
    expect(JSON.stringify(body)).not.toMatch(/environments|hunter2|SecretError|at /);

    expect(errors).toHaveBeenCalledTimes(1);
    const line = String(errors.mock.calls[0][0]);
    expect(line).toContain(`Request ${id} failed (POST /api/things/7)`);
    expect(line).toContain('relation "environments" does not exist');
    expect(line).toContain('SecretError');
    expect(line).toMatch(/api-route\.test\.ts/);
    // The query can hold a one-time code: it is not logged.
    expect(line).not.toContain('one-time-code');
  });

  test('thrown past `respond`, the wrapper answers the same way', async () => {
    const response = await apiRoute(() => { throw new SecretError('database is on fire'); })(request('DELETE', { path: '/api/things/9' }));
    expect(response.status).toBe(500);
    const body = await response.json();
    expect(body).toEqual({ error: 'Soldeck could not answer this request. Try again.', requestId: response.headers.get('x-request-id') });
    expect(errors).toHaveBeenCalledTimes(1);
    expect(String(errors.mock.calls[0][0])).toContain(`Request ${body.requestId} failed (DELETE /api/things/9)`);
    expect(String(errors.mock.calls[0][0])).toContain('database is on fire');
  });

  test('outside the wrapper (a unit test calling a module function) it still logs and still answers an id', async () => {
    const response = await respond(() => { throw new SecretError('no wrapper here'); }, { failure: 'Thing request failed.' });
    expect(response.status).toBe(500);
    const body = await response.json();
    expect(body).toEqual({ error: 'Thing request failed.', requestId: expect.stringMatching(/^[A-Za-z0-9_-]{8}$/) });
    expect(errors).toHaveBeenCalledTimes(1);
    expect(String(errors.mock.calls[0][0])).toContain(`Request ${body.requestId} failed (outside a request)`);
    expect(String(errors.mock.calls[0][0])).toContain('no wrapper here');
  });
});

describe('respond: known answers', () => {
  class ThingError extends Error {
    readonly status = 422;
  }
  const options = {
    failure: 'Thing request failed.',
    errors: (error: unknown) => error instanceof ThingError ? jsonNoStore({ error: error.message, code: 'thing' }, { status: error.status }) : null,
  };

  test('a value is answered as JSON, a Response as it is', async () => {
    const value = await respond(async () => ({ id: 1 }), options);
    expect(value.status).toBe(200);
    expect(await value.json()).toEqual({ id: 1 });
    expect(value.headers.get('cache-control')).toBe('no-store');
    expect((await respond(() => ({ id: 1 }), { ...options, status: 201 })).status).toBe(201);
    const own = new Response(null, { status: 204 });
    expect(await respond(() => own, options)).toBe(own);
  });

  test('sign-in, hidden-project and other known errors come first, then the module\'s own; none is logged', async () => {
    const thrown = (error: unknown) => respond(() => { throw error; }, options);
    expect((await thrown(new SignInRequiredError(null, null))).status).toBe(401);
    const hiddenProject = await thrown(new NotVisibleToAccountError());
    expect(hiddenProject.status).toBe(404);
    expect(await hiddenProject.json()).toEqual({ error: 'Not found.' });
    expect((await thrown(new AuthorizationError('Cross-site request rejected.', 403))).status).toBe(403);
    const own = await thrown(new ThingError('That thing cannot be changed.'));
    expect(own.status).toBe(422);
    expect(await own.json()).toEqual({ error: 'That thing cannot be changed.', code: 'thing' });
    expect(errors).not.toHaveBeenCalled();
  });
});

describe('the security headers', () => {
  test('an API answer may load and run nothing', () => {
    const headers = new Headers();
    applySecurityHeaders(headers, 'api');
    expect(Object.fromEntries(headers)).toEqual({
      'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
      'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY',
    });
    expect(hasSecurityHeaders(headers)).toBe(true);
    expect(hasSecurityHeaders(new Headers({ 'X-Frame-Options': 'DENY' }))).toBe(false);
    expect(hasSecurityHeaders(new Headers({
      'Content-Security-Policy': "default-src 'self'", 'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
    }))).toBe(false);
  });

  test('a page runs scripts only with its nonce; eval and the hot-reload socket only in development', () => {
    const production = pageContentSecurityPolicy('N0NCE', { development: false, host: '127.0.0.1:3000' });
    expect(production.split('; ')).toEqual([
      "default-src 'self'", "script-src 'self' 'nonce-N0NCE' 'strict-dynamic'", "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob:", "font-src 'self' data:", "connect-src 'self'", "object-src 'none'", "base-uri 'self'",
      "form-action 'self'", "frame-ancestors 'none'",
    ]);
    const development = pageContentSecurityPolicy('N0NCE', { development: true, host: '127.0.0.1:3000' });
    expect(development).toContain("script-src 'self' 'nonce-N0NCE' 'strict-dynamic' 'unsafe-eval'");
    expect(development).toContain("connect-src 'self' ws://127.0.0.1:3000");
    // A Host that could smuggle a directive in is left out.
    expect(pageContentSecurityPolicy('N', { development: true, host: "x; script-src 'unsafe-inline'" })).toContain("connect-src 'self';");
    for (const policy of [production, development]) {
      expect(policy).not.toMatch(/script-src[^;]*'unsafe-inline'/);
      expect(policy).not.toMatch(/https?:|\*/);
    }
  });

  test('frames are forbidden in whatever policy goes out', () => {
    expect(withFrameAncestorsNone("default-src 'self'")).toBe("default-src 'self'; frame-ancestors 'none'");
    expect(withFrameAncestorsNone("frame-ancestors *; default-src 'self'")).toBe("default-src 'self'; frame-ancestors 'none'");
    expect(withFrameAncestorsNone("default-src 'self', frame-ancestors 'self'")).toBe("default-src 'self'; frame-ancestors 'none', frame-ancestors 'none'");
    // Directive names are read without regard to case, so a handler's own is removed in any spelling.
    expect(withFrameAncestorsNone("Frame-Ancestors *; default-src 'self'")).toBe("default-src 'self'; frame-ancestors 'none'");
    expect(withFrameAncestorsNone("default-src 'self'; FRAME-ANCESTORS https://evil.example")).toBe("default-src 'self'; frame-ancestors 'none'");
    expect(withFrameAncestorsNone('frame-ancestors')).toBe("frame-ancestors 'none'");
  });
});
