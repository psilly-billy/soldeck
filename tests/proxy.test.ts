/**
 * The proxy (apps/web/src/proxy.ts), called as a function: the first stop of every request,
 * pages, API addresses and files alike.
 */
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { NextRequest } from '../apps/web/node_modules/next/server.js';
import * as proxyModule from '../apps/web/src/proxy';
import { proxy } from '../apps/web/src/proxy';
import { forgetPrintedAccessLink } from '../apps/web/src/local-access';
import { API_CONTENT_SECURITY_POLICY, hasSecurityHeaders } from '../apps/web/src/security-headers';
import { accessCookie, pretendFrontCheck } from './access-cookie';

const ORIGIN = 'http://127.0.0.1:3000';
const NAVIGATION = { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document', accept: 'text/html' };

function call(path: string, options: { headers?: Record<string, string>; method?: string; cookie?: boolean } = {}) {
  const headers = { host: '127.0.0.1:3000', ...(options.cookie === false ? {} : { cookie: accessCookie() }), ...options.headers };
  return proxy(new NextRequest(`${ORIGIN}${path}`, { method: options.method ?? 'GET', headers }));
}

/** True when the proxy let the request go on to the page or route. */
const passed = (response: Response) => response.headers.get('x-middleware-next') === '1';
/** A request header as the code behind the proxy will see it. */
const forwarded = (response: Response, name: string) => response.headers.get(`x-middleware-request-${name}`);

const expectFinished = (response: Response, label: string) => {
  expect(hasSecurityHeaders(response.headers), label).toBe(true);
  expect(response.headers.get('x-request-id'), label).toMatch(/^[A-Za-z0-9_-]{8}$/);
};

beforeEach(() => {
  forgetPrintedAccessLink();
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const EVERY_KIND_OF_PATH = ['/', '/projects/abc', '/api/health', '/api/cloud-targets', '/api/github/app/start', '/api/access',
  '/_next/static/chunks/main.js', '/_next/image', '/icon.svg', '/favicon.ico', '/no-such-page'];

describe('the proxy runs for every path', () => {
  test('there is no matcher that could leave a path out', () => {
    expect('config' in proxyModule).toBe(false);
  });

  test('a Host that is not this computer is refused (403) on every path, with or without the key', async () => {
    for (const path of EVERY_KIND_OF_PATH) {
      for (const cookie of [true, false]) {
        const response = call(path, { headers: { host: 'evil.example', ...NAVIGATION }, cookie });
        expect(response.status, path).toBe(403);
        expect(passed(response), path).toBe(false);
        expectFinished(response, path);
        const text = await response.text();
        if (path.startsWith('/api/')) expect(JSON.parse(text), path).toEqual({ error: 'Open Soldeck at http://127.0.0.1 or http://localhost on this computer.' });
        else expect(text, path).toBe('Open Soldeck at http://127.0.0.1 or http://localhost on this computer.\n');
      }
    }
  });

  test('without the access key: a page view gets the "link this browser" page, everything else the JSON error (401)', async () => {
    // Every path, the access address included: the proxy has no address that needs no key.
    for (const path of EVERY_KIND_OF_PATH) {
      const page = call(path, { cookie: false, headers: NAVIGATION });
      expect(page.status, path).toBe(401);
      expect(passed(page), path).toBe(false);
      expectFinished(page, path);
      expect(page.headers.get('content-type'), path).toBe('text/html; charset=utf-8');
      expect(await page.text(), path).toContain('<h1>Link this browser to Soldeck</h1>');

      const fetched = call(path, { cookie: false, headers: { 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' } });
      expect(fetched.status, path).toBe(401);
      expect(passed(fetched), path).toBe(false);
      expectFinished(fetched, path);
      expect(await fetched.json(), path).toMatchObject({ code: 'access_link_required' });
    }
    // A wrong key is no key.
    expect(call('/', { cookie: false, headers: { cookie: 'soldeck_access=wrong' } }).status).toBe(401);
  });

  test('no address passes without the key: the access address is answered in front of the proxy, never by it', () => {
    for (const path of ['/api/access', '/api/access?link=x', '/api/access?proof=x', '/api/access/x', '/api/accessx', '/access']) {
      for (const headers of [NAVIGATION, {}] as Record<string, string>[]) {
        const response = call(path, { cookie: false, headers });
        expect(passed(response), path).toBe(false);
        expect(response.status, path).toBe(401);
      }
    }
    expect(readFileSync('apps/web/src/proxy.ts', 'utf8')).not.toMatch(/needsNoKey|ACCESS_LINK_PATH|isAccessLinkPath/);
  });

  test('the two GitHub return addresses reload themselves once instead of showing the "link this browser" page', async () => {
    for (const path of ['/api/github/app/setup', '/api/github/app/callback']) {
      const response = call(`${path}?state=abc`, { cookie: false, headers: NAVIGATION });
      expect(response.status).toBe(401);
      expectFinished(response, path);
      const html = await response.text();
      expect(html).toContain('location.replace(');
      expect(html).toContain(`${path}?state=abc&amp;soldeck_return=1`);
      // The page's own policy, with its script nonce, is what goes out.
      expect(response.headers.get('content-security-policy')).toMatch(/^default-src 'none'; style-src 'nonce-[^']+'; script-src 'nonce-[^']+'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'$/);
      expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    }
    const other = await call('/api/github/app/start?environmentId=x', { cookie: false, headers: NAVIGATION }).text();
    expect(other).not.toContain('location.replace(');
  });
});

describe('a request that passes', () => {
  test('a page gets a policy with a nonce of its own, and Next.js is handed the same policy', () => {
    const response = call('/projects/abc?tab=resources', { headers: NAVIGATION });
    expect(passed(response)).toBe(true);
    expectFinished(response, 'page');
    const policy = response.headers.get('content-security-policy')!;
    const nonce = /script-src 'self' 'nonce-([A-Za-z0-9+/=]{20,})' 'strict-dynamic'/.exec(policy)?.[1];
    expect(nonce, policy).toBeTruthy();
    expect(policy).toContain("default-src 'self'");
    expect(policy).toContain("object-src 'none'");
    expect(policy).toContain("base-uri 'self'");
    expect(policy).toContain("form-action 'self'");
    expect(policy).toContain("frame-ancestors 'none'");
    expect(response.headers.get('x-frame-options')).toBe('DENY');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('referrer-policy')).toBe('same-origin');
    // What the page code and Next.js see.
    expect(forwarded(response, 'content-security-policy')).toBe(policy);
    expect(forwarded(response, 'x-nonce')).toBe(nonce);
    expect(forwarded(response, 'x-soldeck-path')).toBe('/projects/abc?tab=resources');
    expect(forwarded(response, 'x-soldeck-request-id')).toBe(response.headers.get('x-request-id'));
    // The proxy never sets Cache-Control: a header set here would replace the handler's own.
    expect(response.headers.get('cache-control')).toBeNull();
    // Each request has its own nonce.
    expect(call('/').headers.get('content-security-policy')).not.toContain(nonce!);
  });

  test('what a browser sends under the names the proxy sets is never used', () => {
    const response = call('/settings', {
      headers: {
        'x-nonce': 'attacker', 'x-soldeck-path': '/projects/hidden', 'x-soldeck-request-id': 'attacker1',
        'content-security-policy': "script-src 'unsafe-inline'",
      },
    });
    expect(forwarded(response, 'x-nonce')).not.toBe('attacker');
    expect(forwarded(response, 'x-soldeck-path')).toBe('/settings');
    expect(forwarded(response, 'x-soldeck-request-id')).not.toBe('attacker1');
    expect(forwarded(response, 'content-security-policy')).toBe(response.headers.get('content-security-policy'));
    expect(forwarded(response, 'content-security-policy')).not.toMatch(/script-src[^;]*'unsafe-inline'/);
    const api = call('/api/cloud-targets', { headers: { 'x-nonce': 'attacker', 'x-soldeck-path': '/x', 'content-security-policy': 'x' } });
    for (const name of ['x-nonce', 'x-soldeck-path', 'content-security-policy']) expect(forwarded(api, name), name).toBeNull();
    expect(api.headers.get('x-middleware-override-headers')).not.toMatch(/x-nonce|x-soldeck-path|content-security-policy/);
  });

  test('eval and the hot-reload socket are allowed only by the development server', () => {
    vi.stubEnv('NODE_ENV', 'development');
    const undo = pretendFrontCheck();
    const development = call('/').headers.get('content-security-policy')!;
    undo();
    expect(development).toContain("'unsafe-eval'");
    expect(development).toContain('ws://127.0.0.1:3000');
    vi.stubEnv('NODE_ENV', 'test');
    const other = call('/').headers.get('content-security-policy')!;
    expect(other).not.toContain("'unsafe-eval'");
    expect(other).not.toContain('ws:');
  });

  test('an API address gets the API policy and the request id, whatever the method', () => {
    for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD']) {
      const response = call('/api/cloud-targets', { method });
      expect(passed(response), method).toBe(true);
      expectFinished(response, method);
      expect(response.headers.get('content-security-policy'), method).toBe(API_CONTENT_SECURITY_POLICY);
      expect(response.headers.get('referrer-policy'), method).toBe('no-referrer');
      expect(forwarded(response, 'x-soldeck-request-id'), method).toBe(response.headers.get('x-request-id'));
      expect(response.headers.get('cache-control'), method).toBeNull();
    }
  });

  test('an API address that answers with its own page keeps that page\'s policy: the proxy sets none', () => {
    const response = call('/api/github/app/start?environmentId=x');
    expect(passed(response)).toBe(true);
    expect(response.headers.get('content-security-policy')).toBeNull();
    expect(response.headers.get('referrer-policy')).toBeNull();
    expect(response.headers.get('x-frame-options')).toBe('DENY');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('x-request-id')).toMatch(/^[A-Za-z0-9_-]{8}$/);
  });

  test('files and icons pass with the same headers as pages', () => {
    for (const path of ['/_next/static/chunks/main.js', '/icon.svg']) {
      const response = call(path, { headers: { 'sec-fetch-dest': 'script', 'sec-fetch-mode': 'no-cors' } });
      expect(passed(response), path).toBe(true);
      expectFinished(response, path);
    }
  });

  test('only API addresses take a request body: everything else accepts GET and HEAD only', async () => {
    for (const path of ['/', '/projects/abc', '/_next/static/chunks/main.js', '/icon.svg']) {
      expect(passed(call(path, { method: 'HEAD' })), path).toBe(true);
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
        const response = call(path, { method });
        expect(response.status, `${method} ${path}`).toBe(405);
        expect(response.headers.get('allow')).toBe('GET, HEAD');
        expect(passed(response), `${method} ${path}`).toBe(false);
        expectFinished(response, `${method} ${path}`);
      }
    }
  });
});

describe('the access address, at the proxy', () => {
  test('needs the key like every address, under every method and however the address is written', () => {
    // `nextUrl` reads `/_next/data/<anything>/api/access.json` as `/api/access`.
    for (const path of ['/_next/data/zz/api/access.json', '/_next/data/build-id/api/access.json?link=x']) {
      const request = new NextRequest(`${ORIGIN}${path}`, { headers: { host: '127.0.0.1:3000', ...NAVIGATION } });
      expect(request.nextUrl.pathname, path).toBe('/api/access');
      const response = proxy(request);
      expect(passed(response), path).toBe(false);
      expect(response.status, path).toBe(401);
    }
    expect(passed(call('/_next/data/zz/api/access.json'))).toBe(true);
    for (const method of ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
      const response = call('/api/access?link=x', { cookie: false, method });
      expect(passed(response), method).toBe(false);
      expect(response.status, method).toBe(401);
    }
  });
});

describe('a request another page started, at the proxy', () => {
  test('is refused with the key: 403 for a request, a page with one link to follow for a page view', async () => {
    for (const from of [{ 'sec-fetch-site': 'same-site' }, { 'sec-fetch-site': 'cross-site' }, { origin: 'http://127.0.0.1:8080' }] as Record<string, string>[]) {
      for (const [path, method] of [['/api/cloud-targets', 'GET'], ['/api/cloud-targets', 'POST'], ['/_next/static/chunks/main.js', 'GET'], ['/', 'GET']]) {
        const response = call(path, { method, headers: from });
        expect(passed(response), `${method} ${path}`).toBe(false);
        expect(response.status, `${method} ${path} ${JSON.stringify(from)}`).toBe(403);
        expectFinished(response, path);
      }
      const view = call('/settings', { headers: { ...NAVIGATION, ...from } });
      expect(view.status).toBe(401);
      expect(await view.text()).toContain('<a class="button" href="/settings">Continue</a>');
    }
    expect(passed(call('/api/cloud-targets', { method: 'POST', headers: { origin: ORIGIN, 'sec-fetch-site': 'same-origin' } }))).toBe(true);
  });
});

describe('the API address that answers with its own page', () => {
  test('keeps its page\'s policy only for the page itself: every other method gets the policy of an API answer', () => {
    for (const method of ['GET', 'HEAD']) {
      expect(call('/api/github/app/start?environmentId=x', { method }).headers.get('content-security-policy'), method).toBeNull();
    }
    // Exactly that address: one that only begins like it is an API address like any other.
    for (const path of ['/api/github/app/start-anything', '/api/github/app/start/x', '/api/github/app/starter', '/api/github/app/start/']) {
      expect(call(path).headers.get('content-security-policy'), path).toBe(API_CONTENT_SECURITY_POLICY);
    }
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
      const response = call('/api/github/app/start?environmentId=x', { method });
      expect(passed(response), method).toBe(true);
      expectFinished(response, method);
      expect(response.headers.get('content-security-policy'), method).toBe(API_CONTENT_SECURITY_POLICY);
      expect(response.headers.get('referrer-policy'), method).toBe('no-referrer');
    }
  });
});
