/**
 * "This computer, and this user" (apps/web/src/local-access.ts): the two checks every request
 * passes, the answers a refused request gets, and the address that links a browser.
 */
import { afterEach, beforeEach, describe, expect, test, vi, type MockInstance } from 'vitest';
import { answerAccessGet } from '../apps/web/src/access-address';
import {
  ACCESS_KEY_UNAVAILABLE_MESSAGE, ACCESS_LINK_REQUIRED_CODE, assertLocalOnlyConfiguration, AuthConfigurationError, BROWSER_RETURN_PATHS,
  checkThisComputerAndUser, CONTINUE_SCRIPT, forgetPrintedAccessLink, forgetReportedKeyProblem, isAccessLinkPath, isDocumentNavigation, isLocalHost,
  localRefusalResponse, notLinkedPage, ownOrigin, rememberServerAddress, requestCarriesAccessKey, signedRequestConnection, startedByAnotherPage,
} from '../apps/web/src/local-access';
import { ACCESS_LINK_REQUIRED_CODE as CLIENT_CODE } from '../apps/web/src/lib/change-queue';
import { hasSecurityHeaders } from '../apps/web/src/security-headers';
import {
  forgetCachedAccessKey, readOrCreateAccessKey, signAccessRequest, useAccessLinkTicket,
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
    for (const env of [{ SOLDECK_LOCAL_BIND_ADDRESS: '0.0.0.0' }, { NODE_ENV: 'production' }] as NodeJS.ProcessEnv[]) {
      const refusal = checkThisComputerAndUser(request('/', { cookie: accessCookie() }), env);
      expect(refusal, JSON.stringify(env)).toMatchObject({ reason: 'configuration', status: 503 });
    }
  });

  test('the production server pnpm start runs passes every check exactly as the development server does', () => {
    const holder = globalThis as unknown as Record<symbol, unknown>;
    const marker = Symbol.for('soldeck.front-check');
    holder[marker] = true;
    try {
      for (const nodeEnv of ['production', 'development']) {
        const env = { NODE_ENV: nodeEnv, SOLDECK_LOCAL_BIND_ADDRESS: '127.0.0.1' } as NodeJS.ProcessEnv;
        expect(checkThisComputerAndUser(request('/api/anything', { cookie: accessCookie() }), env), nodeEnv).toBeNull();
        // The Host of another site (DNS rebinding), with the key: 403.
        expect(checkThisComputerAndUser(request('/api/anything', { host: 'evil.example:3000', cookie: accessCookie() }), env))
          .toMatchObject({ reason: 'host', status: 403 });
        // Without the key: 401.
        expect(checkThisComputerAndUser(request('/api/anything'), env)).toMatchObject({ reason: 'access_link_required', status: 401 });
        // Another site's page, and a page on another port of this computer, with the key: 403.
        for (const headers of [
          { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' },
          { origin: 'http://127.0.0.1:9999', 'sec-fetch-site': 'same-site' },
        ]) {
          expect(checkThisComputerAndUser(request('/api/anything', { ...headers, cookie: accessCookie() }, 'POST'), env))
            .toMatchObject({ reason: 'cross_site', status: 403 });
        }
        // A listening address beyond this computer: 503 for everything.
        expect(checkThisComputerAndUser(request('/', { cookie: accessCookie() }), { ...env, SOLDECK_LOCAL_BIND_ADDRESS: '0.0.0.0' }))
          .toMatchObject({ reason: 'configuration', status: 503 });
      }
    } finally {
      delete holder[marker];
    }
  });

  test('no address is exempt from the key by its own name: only the caller that answers the access address says so', () => {
    expect(isAccessLinkPath('/api/access')).toBe(true);
    for (const path of ['/api/access', '/api/access?link=anything', '/api/access/', '/api/access/x', '/api/accessx', '/api/Access', '/access', '/api/health', '/api/access%2f..']) {
      expect(checkThisComputerAndUser(request(path)), path).toMatchObject({ status: 401 });
      expect(checkThisComputerAndUser(request(path), process.env, {}), path).toMatchObject({ status: 401 });
      expect(checkThisComputerAndUser(request(path), process.env, { needsNoKey: false }), path).toMatchObject({ status: 401 });
    }
    // The check in front of the server passes this for the literal access address, and for nothing else.
    expect(checkThisComputerAndUser(request('/api/access?link=anything'), process.env, { needsNoKey: true })).toBeNull();
    // Anything but `true` is not a yes.
    expect(checkThisComputerAndUser(request('/api/access'), process.env, { needsNoKey: '/api/access' as unknown as boolean })).toMatchObject({ status: 401 });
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

  test('a page view gets a page that stands alone: nothing from the app or from anywhere else, its own strict policy', async () => {
    const response = localRefusalResponse(request('/projects/abc?tab=resources', NAVIGATION), refusal);
    expect(response.status).toBe(401);
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('referrer-policy')).toBe('same-origin');
    const policy = response.headers.get('content-security-policy')!;
    const nonce = /style-src 'nonce-([^']+)'/.exec(policy)![1];
    expect(policy).toBe(`default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`);
    const html = await response.text();
    // Nothing is loaded: no file of the app, no image, no stylesheet, no script from an address.
    expect(html).not.toMatch(/<link|<img|_next|src=|url\(|@import/i);
    // The one script is the theme choice, with the nonce of this answer; it reads no address and sends nothing.
    const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)];
    expect(scripts).toHaveLength(1);
    expect(scripts[0][0]).toContain(`<script nonce="${nonce}">`);
    expect(scripts[0][1]).toBe("try{var t=localStorage.getItem('soldeck-theme');if(t==='dark'||t==='light')document.documentElement.className=t;}catch(e){}");
    expect(html).toContain('<title>Link this browser to Soldeck</title>');
    expect(html).toContain('Soldeck acts as your Google account, so it answers only a browser you have linked. This browser is not linked yet.');
    expect(html).toContain('<code>pnpm access-link</code>');
    expect(html).toContain('terminal');
    // Where the browser was going is carried along, on this server.
    expect(html).toContain('<input type="hidden" name="next" value="/projects/abc?tab=resources">');
    // Every form goes to the access address and nowhere else.
    expect([...html.matchAll(/<form [^>]*>/g)].map(match => match[0])).toEqual(['<form method="post" action="/api/access">']);
  });

  test('where the page leads never leaves this server', async () => {
    for (const target of ['//evil.example/x', 'https://evil.example/', 'javascript:alert(1)', '', '/\\evil.example', '/api/access?link=x']) {
      const html = await notLinkedPage({ next: target }).text();
      expect(html, target).toContain('name="next" value="/"');
      expect(html, target).not.toContain('evil.example');
    }
    const escaped = await notLinkedPage({ next: '/x?a="><script>alert(1)</script>' }).text();
    expect(escaped).not.toContain('<script>');
    expect(escaped).toContain('name="next" value="/x?a=%22%3E%3Cscript%3Ealert(1)%3C/script%3E"');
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
      // The address holds what GitHub sent: it is told to nobody.
      expect(response.headers.get('referrer-policy')).toBe('no-referrer');
      const policy = response.headers.get('content-security-policy')!;
      const nonce = /script-src 'nonce-([^']+)'/.exec(policy)?.[1];
      expect(nonce, policy).toBeTruthy();
      expect(policy).toContain("default-src 'none'");
      expect(policy).toContain("frame-ancestors 'none'");
      const html = await response.text();
      // The script that loads the address again (next to the theme choice every such page has), with the
      // nonce, and a visible link to the same address with the marker.
      expect(html.match(/<script/g)).toHaveLength(2);
      expect(html.split(`<script nonce="${nonce}">`)).toHaveLength(3);
      expect(html).toContain(`<script nonce="${nonce}">location.replace(`);
      expect(html).toContain(`href="${path}?code=abc&amp;state=xyz&amp;soldeck_return=1">Continue</a>`);
    }
    expect(printedLinks()).toEqual([]);
  });

  test('the marker stops a loop: the second time it is the "not linked" page', async () => {
    const response = localRefusalResponse(request('/api/github/app/setup?code=abc&soldeck_return=1', NAVIGATION), refusal);
    const html = await response.text();
    expect(html).toContain('Link this browser to Soldeck');
    expect(html).not.toContain('location.replace');
    expect(html.match(/<script/g)).toHaveLength(1);
  });

  test('no other address does it, and neither does a request that is not a page view', async () => {
    for (const path of ['/api/github/app/start', '/api/github/app/setup/x', '/api/github/app', '/api/cloud-targets', '/']) {
      const html = await localRefusalResponse(request(path, NAVIGATION), refusal).text();
      expect(html, path).not.toContain('location.replace');
      expect(html, path).toContain('Link this browser to Soldeck');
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

  test('with the key it is still refused: 403 for a request, a page with one link to follow for a page view', async () => {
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
      const html = await page.text();
      expect(html).toContain('<h1>Continue to Soldeck</h1>');
      expect(html).toContain('<a class="button" href="/settings?x=1">Continue</a>');
      // It says where the link leads, so the choice is an informed one.
      expect(html).toContain('<p>It leads to <code>/settings?x=1</code>.</p>');
      // Its own address is told to nobody: it may hold a link that is not used yet.
      expect(page.headers.get('referrer-policy')).toBe('no-referrer');
      // Nothing follows the link for the user, and the page asks for nothing. Its one script besides the
      // theme waits for the link to be chosen, and then puts the next page in this page's place in the
      // browser history, so an address that holds a link is not kept there.
      const scripts = [...html.matchAll(/<script nonce="[^"]+">([\s\S]*?)<\/script>/g)].map(match => match[1]);
      expect(scripts).toHaveLength(2);
      expect(scripts[1]).toBe(CONTINUE_SCRIPT);
      expect(CONTINUE_SCRIPT).toMatch(/^document\.querySelector\('a\.button'\)\.addEventListener\('click',function\(event\)\{event\.preventDefault\(\);location\.replace\(this\.href\);\}\);$/);
      expect(html.split('<script')).toHaveLength(3);
      expect(html.split('class="button"')).toHaveLength(2);
      expect(html).not.toContain('<form');
      expect(html).not.toContain('http-equiv');
      // A one-time link that came this way is not used: it is the link to follow, and only a well-formed one is repeated.
      const ticket = 'T'.repeat(43);
      const link = request(`/api/access?link=${ticket}&next=%2Fprojects%2Fp1`, { ...NAVIGATION, ...from });
      const linkAnswer = localRefusalResponse(link, checkThisComputerAndUser(link, process.env, { needsNoKey: true })!);
      expect(linkAnswer.headers.get('referrer-policy')).toBe('no-referrer');
      const linkPage = await linkAnswer.text();
      expect(linkPage).toContain(`<a class="button" href="/api/access?link=${ticket}&amp;next=%2Fprojects%2Fp1">Continue</a>`);
      // What the link does is said in words. The ticket is in the link to follow and nowhere a person reads.
      expect(linkPage).toContain('<p>It links this browser to Soldeck, and then opens <code>/projects/p1</code>.</p>');
      expect(linkPage.split(ticket)).toHaveLength(2);
      expect(linkPage).not.toContain('<form');
      for (const odd of ['/api/access?link=%22%3E%3Cscript%3E', '/api/access?link=short', `/api/access?link=${ticket}&next=https%3A%2F%2Fevil.example%2F`, '/api/access?next=//evil.example']) {
        const sent = request(odd, { ...NAVIGATION, ...from });
        const text = await localRefusalResponse(sent, checkThisComputerAndUser(sent, process.env, { needsNoKey: true })!).text();
        expect(text, odd).toContain(odd.includes(ticket) ? `<a class="button" href="/api/access?link=${ticket}">Continue</a>` : '<a class="button" href="/">Continue</a>');
        expect(text, odd).not.toContain('evil.example');
        expect(text.split('<script'), odd).toHaveLength(3);
        expect(text, odd).toContain(`>${CONTINUE_SCRIPT}</script>`);
      }
    }
    // Such a page view needs no new link in the terminal: the link on the page starts from Soldeck's own page.
    expect(printedLinks()).toEqual([]);
  });

  test('the address that needs no key is no exception: another page cannot use it either', () => {
    for (const from of [{ 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site' }, { origin: 'https://attacker.example' }] as Record<string, string>[]) {
      for (const [method, path] of [['GET', '/api/access?link=x'], ['GET', '/api/access?proof=x'], ['POST', '/api/access']]) {
        expect(checkThisComputerAndUser(request(path, from, method), process.env, { needsNoKey: true }), `${method} ${path} ${JSON.stringify(from)}`)
          .toMatchObject({ reason: 'cross_site', status: 403 });
      }
      // A page view of it gets the page, like a page view of any other address.
      expect(checkThisComputerAndUser(request('/api/access?link=x', { ...NAVIGATION, ...from }), process.env, { needsNoKey: true }))
        .toMatchObject({ reason: 'access_link_required', status: 401 });
    }
  });
});

describe('a request a command-line tool signed instead of sending the key', () => {
  const connection = '127.0.0.1/3000<127.0.0.1/50123';
  const signed = (path: string, method = 'GET', now = Date.now(), target = path) => request(path, {
    'x-soldeck-signature': signAccessRequest(readOrCreateAccessKey(), { method, target, connection }, now),
  }, method);

  test('passes for exactly the request that was signed, and names its connection', () => {
    expect(checkThisComputerAndUser(signed('/api/health'))).toBeNull();
    expect(signedRequestConnection(signed('/api/health'))).toBe(connection);
    expect(requestCarriesAccessKey(signed('/api/health?x=1'))).toBe(true);
  });

  test('is refused for another address, another method, an old or a future time, another key, or a damaged header', () => {
    const key = readOrCreateAccessKey();
    const cases: [string, Request][] = [
      ['another address', signed('/api/projects', 'GET', Date.now(), '/api/health')],
      ['a query added', signed('/api/health?x=1', 'GET', Date.now(), '/api/health')],
      ['another method', request('/api/health', { 'x-soldeck-signature': signAccessRequest(key, { method: 'GET', target: '/api/health', connection }) }, 'DELETE')],
      ['a method that carries a body', signed('/api/health', 'POST')],
      ['31 seconds old', signed('/api/health', 'GET', Date.now() - 31_000)],
      ['31 seconds ahead', signed('/api/health', 'GET', Date.now() + 31_000)],
      ['another key', request('/api/health', { 'x-soldeck-signature': signAccessRequest('A'.repeat(43), { method: 'GET', target: '/api/health', connection }) })],
      ['no signature', request('/api/health', { 'x-soldeck-signature': `v1 ${Date.now()} ${connection} ` })],
      ['the key itself as the signature', request('/api/health', { 'x-soldeck-signature': `v1 ${Date.now()} ${connection} ${key}` })],
      ['an empty header', request('/api/health', { 'x-soldeck-signature': '' })],
    ];
    for (const [what, sent] of cases) {
      expect(checkThisComputerAndUser(sent), what).toMatchObject({ reason: 'access_link_required', status: 401 });
      expect(signedRequestConnection(sent), what).toBeNull();
    }
    // Another connection in the header is another text than the one that was signed.
    const moved = signAccessRequest(key, { method: 'GET', target: '/api/health', connection }).replace('50123', '50124');
    expect(checkThisComputerAndUser(request('/api/health', { 'x-soldeck-signature': moved }))).toMatchObject({ status: 401 });
  });

  test('a request another page started is refused with a signature as with the key', () => {
    const sent = request('/api/health', {
      'x-soldeck-signature': signAccessRequest(readOrCreateAccessKey(), { method: 'GET', target: '/api/health', connection }),
      'sec-fetch-site': 'cross-site',
    });
    expect(checkThisComputerAndUser(sent)).toMatchObject({ reason: 'cross_site', status: 403 });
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
    // A production server needs it too.
    vi.stubEnv('VITEST', 'true');
    expect(() => assertLocalOnlyConfiguration({ NODE_ENV: 'production' } as NodeJS.ProcessEnv)).toThrow('Soldeck was started without its request check');
    vi.stubEnv('VITEST', '');
    holder[marker] = true;
    try {
      for (const env of [{}, { NODE_ENV: 'test' }, { NODE_ENV: 'development' }, { NODE_ENV: 'production' }] as NodeJS.ProcessEnv[]) {
        expect(() => assertLocalOnlyConfiguration(env)).not.toThrow();
      }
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
    const linking = answerAccessGet(request('/api/access?link=x', NAVIGATION));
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
