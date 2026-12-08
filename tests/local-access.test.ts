/**
 * "This computer, and this user" (apps/web/src/local-access.ts): the two checks every request
 * passes, the answers a refused request gets, and the address that links a browser.
 */
import { afterEach, beforeEach, describe, expect, test, vi, type MockInstance } from 'vitest';
import { GET as accessRoute } from '../apps/web/src/app/api/access/route';
import {
  ACCESS_KEY_UNAVAILABLE_MESSAGE, ACCESS_LINK_REQUIRED_CODE, assertLocalOnlyConfiguration, AuthConfigurationError, BROWSER_RETURN_PATHS,
  checkThisComputerAndUser, forgetPrintedAccessLink, forgetReportedKeyProblem, isAccessLinkPath, isDocumentNavigation, isLocalHost,
  localRefusalResponse, notLinkedPage, ownOrigin, rememberServerAddress, startedByAnotherPage,
} from '../apps/web/src/local-access';
import { ACCESS_LINK_REQUIRED_CODE as CLIENT_CODE } from '../apps/web/src/lib/change-queue';
import { hasSecurityHeaders } from '../apps/web/src/security-headers';
import {
  ACCESS_LINK_TTL_MS, createAccessLinkTicket, forgetCachedAccessKey, readOrCreateAccessKey, useAccessLinkTicket,
} from '../packages/core/src/local-access-key';
import { accessCookie } from './access-cookie';

const ORIGIN = 'http://127.0.0.1:3000';
const NAVIGATION = { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document', accept: 'text/html' };

function request(path: string, headers: Record<string, string> = {}, method = 'GET') {
  return new Request(`${ORIGIN}${path}`, { method, headers: { host: '127.0.0.1:3000', ...headers } });
}

let log: MockInstance<typeof console.log>;

beforeEach(() => {
  forgetPrintedAccessLink();
  forgetReportedKeyProblem();
  // Where the server listens, as the front check reports it for every request.
  rememberServerAddress('127.0.0.1', 3000);
  log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  forgetCachedAccessKey();
});

const printedLinks = () => log.mock.calls.map(call => String(call[0])).filter(line => line.includes('/api/access?link='));

describe('the two checks', () => {
  test('a request with the key, for this computer, may go on', () => {
    expect(checkThisComputerAndUser(request('/api/anything', { cookie: accessCookie() }))).toBeNull();
    expect(checkThisComputerAndUser(request('/', { cookie: `theme=dark; ${accessCookie()}` }))).toBeNull();
  });

  test('without the key: 401, whatever the path', () => {
    for (const path of ['/', '/projects/x', '/api/health', '/_next/static/chunk.js', '/icon.svg']) {
      expect(checkThisComputerAndUser(request(path)), path).toMatchObject({ reason: 'access_link_required', status: 401 });
    }
    expect(checkThisComputerAndUser(request('/', { cookie: 'soldeck_access=wrong' }))).toMatchObject({ status: 401 });
  });

  test('a Host that is not this computer is refused first, with or without the key', () => {
    for (const cookie of [undefined, accessCookie()]) {
      const refusal = checkThisComputerAndUser(request('/api/health', { host: 'evil.example', ...(cookie ? { cookie } : {}) }));
      expect(refusal).toMatchObject({ reason: 'host', status: 403 });
    }
    // The address that links a browser needs no key, and still answers this computer only.
    expect(checkThisComputerAndUser(request('/api/access?link=x', { host: 'evil.example' }))).toMatchObject({ status: 403 });
  });

  test('a setup that could reach beyond this computer is refused before anything else', () => {
    const refusal = checkThisComputerAndUser(request('/', { cookie: accessCookie() }), { NODE_ENV: 'production' });
    expect(refusal).toMatchObject({ reason: 'configuration', status: 503 });
  });

  test('exactly one address needs no key', () => {
    expect(checkThisComputerAndUser(request('/api/access?link=anything'))).toBeNull();
    expect(isAccessLinkPath('/api/access')).toBe(true);
    for (const path of ['/api/access/', '/api/access/x', '/api/accessx', '/api/Access', '/access', '/api/health', '/api/access%2f..']) {
      expect(isAccessLinkPath(path), path).toBe(false);
      expect(checkThisComputerAndUser(request(path)), path).toMatchObject({ status: 401 });
    }
  });

  test('when the key cannot be read, every request is refused (503), the linked browser too', () => {
    const cookie = accessCookie();
    // A folder that cannot exist: its parent is a file.
    vi.stubEnv('SOLDECK_ACCESS_DIR', `${import.meta.filename}/no-such-folder`);
    forgetCachedAccessKey();
    for (const path of ['/', '/api/health']) {
      const refusal = checkThisComputerAndUser(request(path, { cookie }));
      expect(refusal, path).toMatchObject({ reason: 'access_key_unavailable', status: 503 });
      const response = localRefusalResponse(request(path, { cookie }), refusal!);
      expect(response.status).toBe(503);
    }
  });
});

describe('what a refused request gets', () => {
  const refusal = { reason: 'access_link_required', status: 401, message: 'not linked' } as const;

  test('a page view gets a page that stands alone: no script, nothing from the app, its own strict policy', async () => {
    const response = localRefusalResponse(request('/projects/abc?tab=resources', NAVIGATION), refusal);
    expect(response.status).toBe(401);
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    const policy = response.headers.get('content-security-policy')!;
    expect(policy).toContain("default-src 'none'");
    expect(policy).toContain("frame-ancestors 'none'");
    expect(policy).toContain("form-action 'none'");
    expect(policy).not.toContain('script-src');
    const html = await response.text();
    expect(html).not.toMatch(/<script|<link|<img|_next|src=/i);
    expect(html).toContain('This browser is not linked to Soldeck');
    expect(html).toContain('pnpm access-link');
    expect(html).toContain('terminal');
    expect(html).toContain('other users and programs on this computer cannot use Soldeck as you');
    // The plain link goes to the same address, on this server.
    expect(html).toContain('<a class="continue" href="/projects/abc?tab=resources">Continue</a>');
  });

  test('the Continue link never leaves this server', async () => {
    for (const target of ['//evil.example/x', 'https://evil.example/', 'javascript:alert(1)', '']) {
      const html = await notLinkedPage(target).text();
      expect(html, target).toContain('href="/"');
      expect(html, target).not.toContain('evil.example');
    }
    const escaped = await notLinkedPage('/x?a="><script>alert(1)</script>').text();
    expect(escaped).not.toContain('<script>');
  });

  test('anything that is not a page view gets the JSON error with its code', async () => {
    for (const [path, headers] of [
      ['/api/health', {}], ['/api/health', { 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' }],
      ['/_next/static/chunk.js', { 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'script' }], ['/', {}],
    ] as [string, Record<string, string>][]) {
      const response = localRefusalResponse(request(path, headers), refusal);
      expect(response.status, path).toBe(401);
      expect(await response.json(), path).toEqual({ error: 'not linked', code: ACCESS_LINK_REQUIRED_CODE });
    }
    // A POST is never a page view, whatever it claims.
    const post = localRefusalResponse(request('/api/x', NAVIGATION, 'POST'), refusal);
    expect(post.headers.get('content-type')).toContain('application/json');
    // The page client looks for the same code.
    expect(CLIENT_CODE).toBe(ACCESS_LINK_REQUIRED_CODE);
  });

  test('a foreign Host gets plain text for a page and the JSON error for an API address', async () => {
    const host = { reason: 'host', status: 403, message: 'Open Soldeck at http://127.0.0.1 or http://localhost on this computer.' } as const;
    const page = localRefusalResponse(request('/', NAVIGATION), host);
    expect(page.status).toBe(403);
    expect(page.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(await page.text()).toBe(`${host.message}\n`);
    const api = localRefusalResponse(request('/api/health'), host);
    expect(api.status).toBe(403);
    expect(await api.json()).toEqual({ error: host.message });
  });

  test('what counts as a page view', () => {
    expect(isDocumentNavigation(request('/', NAVIGATION))).toBe(true);
    expect(isDocumentNavigation(request('/', { 'sec-fetch-mode': 'navigate' }))).toBe(true);
    // An old browser without Sec-Fetch headers asks for HTML.
    expect(isDocumentNavigation(request('/', { accept: 'text/html,application/xhtml+xml' }))).toBe(true);
    expect(isDocumentNavigation(request('/', { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'iframe' }))).toBe(false);
    expect(isDocumentNavigation(request('/', { 'sec-fetch-mode': 'cors', accept: 'text/html' }))).toBe(false);
    expect(isDocumentNavigation(request('/', {}))).toBe(false);
    expect(isDocumentNavigation(request('/', NAVIGATION, 'POST'))).toBe(false);
  });
});

describe('coming back from GitHub', () => {
  const refusal = { reason: 'access_link_required', status: 401, message: 'not linked' } as const;

  test('exactly the two GitHub return addresses reload themselves once', async () => {
    expect([...BROWSER_RETURN_PATHS].sort()).toEqual(['/api/github/app/callback', '/api/github/app/setup']);
    for (const path of BROWSER_RETURN_PATHS) {
      const response = localRefusalResponse(request(`${path}?code=abc&state=xyz`, NAVIGATION), refusal);
      expect(response.status).toBe(401);
      expect(response.headers.get('referrer-policy')).toBe('no-referrer');
      const policy = response.headers.get('content-security-policy')!;
      const nonce = /script-src 'nonce-([^']+)'/.exec(policy)?.[1];
      expect(nonce, policy).toBeTruthy();
      expect(policy).toContain("default-src 'none'");
      expect(policy).toContain("frame-ancestors 'none'");
      const html = await response.text();
      // One script, with the nonce, and a visible link to the same address with the marker.
      expect(html.match(/<script/g)).toHaveLength(1);
      expect(html).toContain(`<script nonce="${nonce}">location.replace(`);
      expect(html).toContain(`href="${path}?code=abc&amp;state=xyz&amp;soldeck_return=1">Continue</a>`);
    }
    expect(printedLinks()).toEqual([]);
  });

  test('the marker stops a loop: the second time it is the "not linked" page', async () => {
    const response = localRefusalResponse(request('/api/github/app/setup?code=abc&soldeck_return=1', NAVIGATION), refusal);
    const html = await response.text();
    expect(html).toContain('This browser is not linked to Soldeck');
    expect(html).not.toContain('<script');
  });

  test('no other address does it, and neither does a request that is not a page view', async () => {
    for (const path of ['/api/github/app/start', '/api/github/app/setup/x', '/api/github/app', '/api/cloud-targets', '/']) {
      const html = await localRefusalResponse(request(path, NAVIGATION), refusal).text();
      expect(html, path).not.toContain('<script');
      expect(html, path).toContain('This browser is not linked to Soldeck');
    }
    const fetched = localRefusalResponse(request('/api/github/app/setup'), refusal);
    expect(await fetched.json()).toMatchObject({ code: ACCESS_LINK_REQUIRED_CODE });
  });
});

describe('the link the server prints', () => {
  const refusal = { reason: 'access_link_required', status: 401, message: 'not linked' } as const;

  test('a refused page view prints one link; hammering the port prints no more', () => {
    for (let index = 0; index < 5; index++) localRefusalResponse(request(`/page-${index}`, NAVIGATION), refusal);
    expect(printedLinks()).toHaveLength(1);
    expect(printedLinks()[0]).toMatch(/^\s*Open this link once to use Soldeck in this browser: http:\/\/127\.0\.0\.1:3000\/api\/access\?link=[A-Za-z0-9_-]{43}\s*$/);
  });

  test('requests that are not page views print nothing', () => {
    localRefusalResponse(request('/api/health'), refusal);
    localRefusalResponse(request('/_next/static/x.js', { 'sec-fetch-dest': 'script', 'sec-fetch-mode': 'no-cors' }), refusal);
    expect(printedLinks()).toEqual([]);
  });

  test('once the printed link was used, the next refused page view prints a new one', () => {
    localRefusalResponse(request('/', NAVIGATION), refusal);
    const ticket = /link=([A-Za-z0-9_-]{43})/.exec(printedLinks()[0])![1];
    expect(useAccessLinkTicket(ticket)).toBe(true);
    localRefusalResponse(request('/', NAVIGATION), refusal);
    expect(printedLinks()).toHaveLength(2);
    expect(printedLinks()[1]).not.toContain(ticket);
  });
});

describe('GET /api/access: linking a browser', () => {
  const open = (ticket: string, headers: Record<string, string> = {}) => accessRoute(request(`/api/access?link=${ticket}`, { ...NAVIGATION, ...headers }));

  test('a good ticket sets the cookie and sends the browser to the start page', async () => {
    const { ticket } = createAccessLinkTicket();
    const response = await open(ticket);
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('/');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(hasSecurityHeaders(response.headers)).toBe(true);
    const cookie = response.headers.get('set-cookie')!;
    expect(cookie).toBe(`soldeck_access=${readOrCreateAccessKey()}; Path=/; HttpOnly; SameSite=Strict; Max-Age=34560000`);
    // The cookie it set is the one every other address asks for.
    expect(checkThisComputerAndUser(request('/', { cookie: cookie.split(';')[0] }))).toBeNull();
    // Logged without the ticket.
    const lines = log.mock.calls.map(call => String(call[0]));
    expect(lines).toContain('A browser was linked to Soldeck.');
    expect(lines.join('\n')).not.toContain(ticket);
  });

  test('a ticket works once: the second browser gets the "not linked" page and no cookie', async () => {
    const { ticket } = createAccessLinkTicket();
    expect((await open(ticket)).status).toBe(303);
    const again = await open(ticket);
    expect(again.status).toBe(401);
    expect(again.headers.get('set-cookie')).toBeNull();
    expect(await again.text()).toContain('This link was already used, or it is older than 10 minutes.');
    expect(hasSecurityHeaders(again.headers)).toBe(true);
  });

  test('two requests at the same moment: one wins', async () => {
    const { ticket } = createAccessLinkTicket();
    const statuses = (await Promise.all([open(ticket), open(ticket), open(ticket)])).map(response => response.status).sort();
    expect(statuses).toEqual([303, 401, 401]);
  });

  test('a ticket that ran out, a wrong one and none at all get the page and no cookie', async () => {
    const old = createAccessLinkTicket(undefined, Date.now() - ACCESS_LINK_TTL_MS - 1);
    for (const ticket of [old.ticket, 'A'.repeat(43), 'wrong', '']) {
      const response = await open(ticket);
      expect(response.status, ticket).toBe(401);
      expect(response.headers.get('set-cookie'), ticket).toBeNull();
    }
    const none = await accessRoute(request('/api/access', NAVIGATION));
    expect(none.status).toBe(401);
  });

  test('a browser that is linked already is sent to the start page, without a new cookie', async () => {
    const response = await open('wrong', { cookie: accessCookie() });
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('/');
    expect(response.headers.get('set-cookie')).toBeNull();
  });

  test('it answers this computer only', async () => {
    const { ticket } = createAccessLinkTicket();
    const response = await open(ticket, { host: 'evil.example' });
    expect(response.status).toBe(403);
    expect(response.headers.get('set-cookie')).toBeNull();
    // The ticket was not used up by the refused request.
    expect((await open(ticket)).status).toBe(303);
  });

  test('when the key cannot be read it refuses (503) and sets nothing', async () => {
    const { ticket } = createAccessLinkTicket();
    vi.stubEnv('SOLDECK_ACCESS_DIR', `${import.meta.filename}/no-such-folder`);
    forgetCachedAccessKey();
    const response = await open(ticket);
    expect(response.status).toBe(503);
    expect(response.headers.get('set-cookie')).toBeNull();
  });
});

describe('the Host a request names', () => {
  test('the three loopback names, in lower case, with or without a port, and nothing else', () => {
    for (const host of ['127.0.0.1', '127.0.0.1:3000', 'localhost', 'localhost:3000', '[::1]', '[::1]:3000', '127.0.0.1:1', '127.0.0.1:65535']) {
      expect(isLocalHost(host), host).toBe(true);
      expect(checkThisComputerAndUser(request('/api/health', { host, cookie: accessCookie() })), host).toBeNull();
    }
    for (const host of [
      // Other names, and names that only begin or end like this computer's.
      'evil.example', '0.0.0.0', '0.0.0.0:3000', '127.0.0.2', '10.0.0.5:3000', '[::]', '[::]:3000', '[::ffff:127.0.0.1]',
      'localhost.evil.example', '127.0.0.1.evil.example', 'evil.example.localhost', 'xlocalhost', 'localhost.',
      // Spellings a URL parser reads as this computer, which no browser sends.
      'evil.example@127.0.0.1', 'evil.example@127.0.0.1:3000', '127.0.0.1:3000/x', '127.0.0.1/x', '127.0.0.1?x', '127.0.0.1#x',
      '127.1', '2130706433', '0x7f.0.0.1', '017700000001', '[0:0:0:0:0:0:0:1]', '::1', 'LOCALHOST', 'Localhost:3000',
      'http://127.0.0.1', 'http://127.0.0.1:3000', '127.0.0.1, evil.example', '127.0.0.1 evil.example',
      // Ports that are none.
      '127.0.0.1:', '127.0.0.1:0', '127.0.0.1:65536', '127.0.0.1:99999', '127.0.0.1:03000', '127.0.0.1:3000:3000', '127.0.0.1:x', '',
    ]) {
      expect(isLocalHost(host), host).toBe(false);
      for (const cookie of [undefined, accessCookie()]) {
        const refusal = checkThisComputerAndUser(request('/api/health', { host, ...(cookie ? { cookie } : {}) }));
        expect(refusal, host).toMatchObject({ reason: 'host', status: 403 });
      }
    }
  });

  test('a header another proxy would add is never read as the name', () => {
    const headers = { host: 'evil.example', 'x-forwarded-host': '127.0.0.1:3000', forwarded: 'host=127.0.0.1:3000', cookie: accessCookie() };
    expect(checkThisComputerAndUser(request('/api/health', headers))).toMatchObject({ reason: 'host', status: 403 });
    const reverse = { host: '127.0.0.1:3000', 'x-forwarded-host': 'evil.example', cookie: accessCookie() };
    expect(checkThisComputerAndUser(request('/api/health', reverse))).toBeNull();
  });
});

describe('a request another page started', () => {
  const key = () => ({ cookie: accessCookie() });

  test('the browser says so in Sec-Fetch-Site or Origin; neither can be set by a page', () => {
    for (const headers of [
      { 'sec-fetch-site': 'same-site' }, { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'SAME-SITE' }, { 'sec-fetch-site': 'anything' },
      { origin: 'https://attacker.example' }, { origin: 'http://127.0.0.1:8080' }, { origin: 'http://localhost:3000' },
      { origin: 'https://127.0.0.1:3000' }, { origin: 'null' }, { origin: 'http://127.0.0.1:3000/' }, { origin: 'http://127.0.0.1' },
      { origin: 'http://127.0.0.1:3000', 'sec-fetch-site': 'same-site' },
    ] as Record<string, string>[]) {
      expect(startedByAnotherPage(request('/api/health', headers)), JSON.stringify(headers)).toBe(true);
    }
    for (const headers of [
      {}, { 'sec-fetch-site': 'same-origin' }, { 'sec-fetch-site': 'none' }, { origin: 'http://127.0.0.1:3000' },
      { origin: 'http://127.0.0.1:3000', 'sec-fetch-site': 'same-origin' }, { origin: 'http://localhost:3000', host: 'localhost:3000' },
      { origin: 'http://[::1]:3000', host: '[::1]:3000' },
    ] as Record<string, string>[]) {
      expect(startedByAnotherPage(request('/api/health', headers)), JSON.stringify(headers)).toBe(false);
    }
  });

  test('the server on the default port is one origin with and without the port in the Host', () => {
    const plain = (headers: Record<string, string>) => new Request('http://127.0.0.1/api/health', { headers });
    expect(startedByAnotherPage(plain({ host: '127.0.0.1:80', origin: 'http://127.0.0.1' }))).toBe(false);
    expect(startedByAnotherPage(plain({ host: '127.0.0.1', origin: 'http://127.0.0.1' }))).toBe(false);
    expect(startedByAnotherPage(plain({ host: '127.0.0.1', origin: 'http://127.0.0.1:3000' }))).toBe(true);
  });

  test('with the key it is still refused: 403 for a request, the "not linked" page for a page view', async () => {
    for (const from of [{ 'sec-fetch-site': 'same-site' }, { 'sec-fetch-site': 'cross-site' }, { origin: 'http://127.0.0.1:8080' }] as Record<string, string>[]) {
      for (const method of ['GET', 'POST', 'DELETE']) {
        for (const path of ['/api/health', '/__nextjs_attach-nodejs-inspector', '/_next/static/chunk.js', '/']) {
          const sent = request(path, { ...key(), ...from }, method);
          const refusal = checkThisComputerAndUser(sent);
          expect(refusal, `${method} ${path} ${JSON.stringify(from)}`).toMatchObject({ reason: 'cross_site', status: 403 });
          const response = localRefusalResponse(sent, refusal!);
          expect(response.status).toBe(403);
          expect(await response.text()).toContain('Cross-site request rejected.');
        }
      }
      const view = request('/settings?x=1', { ...key(), ...NAVIGATION, ...from });
      const refusal = checkThisComputerAndUser(view);
      expect(refusal).toMatchObject({ reason: 'access_link_required', status: 401 });
      const page = localRefusalResponse(view, refusal!);
      expect(page.status).toBe(401);
      expect(await page.text()).toContain('href="/settings?x=1"');
    }
    // Such a page view needs no new link: "Continue" loads the page from Soldeck's own page.
    expect(printedLinks()).toEqual([]);
  });

  test('the request that links a browser may come from anywhere: its ticket is what counts', () => {
    expect(checkThisComputerAndUser(request('/api/access?link=x', { ...NAVIGATION, 'sec-fetch-site': 'cross-site' }))).toBeNull();
  });
});

describe('the address that needs no key', () => {
  test('only as a GET or HEAD request', () => {
    for (const method of ['GET', 'HEAD']) expect(checkThisComputerAndUser(request('/api/access?link=x', {}, method)), method).toBeNull();
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
      expect(checkThisComputerAndUser(request('/api/access?link=x', {}, method)), method).toMatchObject({ reason: 'access_link_required', status: 401 });
      expect(checkThisComputerAndUser(request('/api/access', { cookie: accessCookie() }, method)), method).toBeNull();
    }
  });

  test('a caller that says the request is not that address gets no exemption', () => {
    expect(checkThisComputerAndUser(request('/api/access?link=x'), process.env, '')).toMatchObject({ status: 401 });
    expect(checkThisComputerAndUser(request('/anything'), process.env, '/api/access')).toBeNull();
  });
});

describe('a server needs the check in front of it', () => {
  const holder = globalThis as unknown as Record<symbol, unknown>;
  const marker = Symbol.for('soldeck.front-check');

  test('whatever NODE_ENV says: only a test runner runs app code without it', () => {
    expect(holder[marker]).toBeUndefined();
    // This process is a test runner.
    for (const env of [{}, { NODE_ENV: 'test' }, { NODE_ENV: ' TEST ' }] as NodeJS.ProcessEnv[]) expect(() => assertLocalOnlyConfiguration(env)).not.toThrow();
    expect(() => assertLocalOnlyConfiguration({ NODE_ENV: 'development' } as NodeJS.ProcessEnv)).toThrow(AuthConfigurationError);
    // The same settings in a process that is not one: `NODE_ENV=test next dev`.
    vi.stubEnv('VITEST', '');
    for (const env of [{}, { NODE_ENV: 'test' }, { NODE_ENV: ' TEST ' }, { NODE_ENV: 'development' }] as NodeJS.ProcessEnv[]) {
      expect(() => assertLocalOnlyConfiguration(env), JSON.stringify(env)).toThrow('Soldeck was started without its request check');
      expect(checkThisComputerAndUser(request('/', { cookie: accessCookie() }), env)).toMatchObject({ reason: 'configuration', status: 503 });
    }
    // A value passed in by the caller does not make the process a test runner.
    expect(() => assertLocalOnlyConfiguration({ NODE_ENV: 'test', VITEST: 'true' } as NodeJS.ProcessEnv)).toThrow(AuthConfigurationError);
    holder[marker] = true;
    try {
      for (const env of [{}, { NODE_ENV: 'test' }, { NODE_ENV: 'development' }] as NodeJS.ProcessEnv[]) expect(() => assertLocalOnlyConfiguration(env)).not.toThrow();
    } finally {
      delete holder[marker];
    }
  });
});

describe('the address in the printed link', () => {
  const refusal = { reason: 'access_link_required', status: 401, message: 'not linked' } as const;

  test('is the one the server listens on, whatever Host the caller sent', () => {
    rememberServerAddress('127.0.0.1', 3120);
    for (const host of ['127.0.0.1:9', 'localhost:4444', '[::1]:1', '127.0.0.1']) {
      forgetPrintedAccessLinkOnly();
      localRefusalResponse(request('/', { ...NAVIGATION, host }), refusal);
    }
    expect(printedLinks()).toHaveLength(4);
    for (const line of printedLinks()) {
      expect(line).toMatch(/^\s*Open this link once to use Soldeck in this browser: http:\/\/127\.0\.0\.1:3120\/api\/access\?link=[A-Za-z0-9_-]{43}\s*$/);
    }
  });

  test('comes from an accepted connection only: this computer, a real port', () => {
    forgetPrintedAccessLink();
    expect(ownOrigin()).toBeNull();
    for (const [address, port] of [['10.0.0.5', 3000], ['evil.example', 3000], ['0.0.0.0', 3000], ['127.0.0.1', 0], ['127.0.0.1', 70_000], ['127.0.0.1', 3000.5], [undefined, 3000], ['127.0.0.1', undefined]] as [string | undefined, number | undefined][]) {
      rememberServerAddress(address, port);
      expect(ownOrigin(), `${address}:${port}`).toBeNull();
    }
    rememberServerAddress('::ffff:127.0.0.1', 3001);
    expect(ownOrigin()).toBe('http://127.0.0.1:3001');
    rememberServerAddress('::1', 3002);
    expect(ownOrigin()).toBe('http://[::1]:3002');
  });

  test('a server that does not know its address prints no link (the page names pnpm access-link)', async () => {
    forgetPrintedAccessLink();
    const page = localRefusalResponse(request('/', { ...NAVIGATION, host: '127.0.0.1:9' }), refusal);
    expect(printedLinks()).toEqual([]);
    expect(await page.text()).toContain('pnpm access-link');
  });
});

describe('when the key cannot be read', () => {
  test('the answer does not say where the key is kept; the terminal does, once', async () => {
    const said = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const folder = `${import.meta.filename}/no-such-folder`;
    vi.stubEnv('SOLDECK_ACCESS_DIR', folder);
    forgetCachedAccessKey();
    for (const sent of [request('/'), request('/', NAVIGATION), request('/api/health', { cookie: 'soldeck_access=x' })]) {
      const refusal = checkThisComputerAndUser(sent);
      expect(refusal).toEqual({ reason: 'access_key_unavailable', status: 503, message: ACCESS_KEY_UNAVAILABLE_MESSAGE });
      const text = await localRefusalResponse(sent, refusal!).text();
      expect(text).not.toContain('no-such-folder');
      expect(text).not.toContain(import.meta.dirname);
      expect(text).toContain('The terminal where Soldeck runs says why.');
    }
    const linking = await accessRoute(request('/api/access?link=x', NAVIGATION));
    expect(linking.status).toBe(503);
    expect(await linking.text()).not.toContain('no-such-folder');
    expect(said).toHaveBeenCalledTimes(1);
    expect(String(said.mock.calls[0][0])).toContain(folder);
  });
});

/** Forgets the printed link but keeps the address the server remembered. */
function forgetPrintedAccessLinkOnly() {
  const address = ownOrigin();
  forgetPrintedAccessLink();
  const match = /^http:\/\/127\.0\.0\.1:(\d+)$/.exec(address ?? '');
  if (match) rememberServerAddress('127.0.0.1', Number(match[1]));
}
