/**
 * The access address (apps/web/src/access-address.ts) and the page a browser without the key gets:
 * one page for every way such a browser arrives, one button, and a field for a link from the
 * terminal. Nothing here opens a real browser: a stand-in records what would have been opened.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, test, vi, type MockInstance } from 'vitest';
import { answerAccessGet, answerAccessPost, noticeAddress } from '../apps/web/src/access-address';
import { frontCheck } from '../apps/web/src/front-check';
import {
  checkThisComputerAndUser, forgetPrintedAccessLink, localRefusalResponse, NOT_LINKED_NOTICES, notLinkedPage, OPEN_QUIET_MS, OPEN_WAIT_MAX_MS,
  OPEN_WAIT_MS, openLinkInBrowser, rememberServerAddress, setBrowserOpenerForTests, type BrowserOpener,
} from '../apps/web/src/local-access';
import {
  ACCESS_LINK_TTL_MS, accessCookieHeader, browserWasLinked, createAccessLinkTicket, forgetCachedAccessKey, readOrCreateAccessKey, resetAccessKey,
  safeLocalPath, ticketFromPastedLink, redeemAccessLinkTicket,
} from '../packages/core/src/local-access-key';

const ORIGIN = 'http://127.0.0.1:3000';
const NAVIGATION = { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document', accept: 'text/html', 'sec-fetch-site': 'none' };

function get(target: string, headers: Record<string, string> = {}) {
  return new Request(`${ORIGIN}${target}`, { headers: { host: '127.0.0.1:3000', ...NAVIGATION, ...headers } });
}
function post(headers: Record<string, string> = {}) {
  return new Request(`${ORIGIN}/api/access`, { method: 'POST', headers: { host: '127.0.0.1:3000', 'sec-fetch-site': 'same-origin', ...headers } });
}
const form = (fields: Record<string, string>) => new URLSearchParams(fields);
const cookie = () => ({ cookie: accessCookieHeader(readOrCreateAccessKey()) });

/** A stand-in for the program that opens a browser: it remembers every address it was asked to open. */
function opener(options: { unavailable?: 'off' | 'no_desktop' | null; starts?: boolean } = {}) {
  const opened: string[] = [];
  const stand: BrowserOpener = {
    unavailable: () => options.unavailable ?? null,
    open: async url => {
      opened.push(url);
      return options.starts ?? true;
    },
  };
  setBrowserOpenerForTests(stand);
  return opened;
}

let folder: string;
let log: MockInstance<typeof console.log>;
const printedLinks = () => log.mock.calls.map(call => String(call[0])).filter(line => line.includes('/api/access?link='));

beforeEach(() => {
  // A key folder of this file's own: other test files link browsers in the shared one.
  folder = mkdtempSync(path.join(tmpdir(), 'soldeck-access-address-'));
  vi.stubEnv('SOLDECK_ACCESS_DIR', folder);
  forgetCachedAccessKey();
  forgetPrintedAccessLink();
  rememberServerAddress('127.0.0.1', 3000);
  log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  opener();
});

afterEach(() => {
  setBrowserOpenerForTests(null);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  forgetCachedAccessKey();
  forgetPrintedAccessLink();
  rmSync(folder, { recursive: true, force: true });
});

/** The page as text, with what must be true of every page a browser without the key gets. */
async function pageOf(response: Response): Promise<string> {
  expect(response.status).toBe(401);
  expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
  expect(response.headers.get('cache-control')).toBe('no-store');
  const policy = response.headers.get('content-security-policy')!;
  expect(policy).toMatch(/^default-src 'none'; style-src 'nonce-[^']+'; script-src 'nonce-[^']+'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'$/);
  // Under `no-referrer` a browser posts the page's own forms with `Origin: null`, which Soldeck refuses.
  expect(response.headers.get('referrer-policy')).toBe('same-origin');
  expect(response.headers.get('set-cookie')).toBeNull();
  const html = await response.text();
  expect(html).toContain('<h1>Link this browser to Soldeck</h1>');
  // Two short sentences that say what is happening.
  expect(html).toContain('<p>Soldeck acts as your Google account, so it answers only a browser you have linked. This browser is not linked yet.</p>');
  // The way that always works, with the exact command, and a field for the link.
  expect(html).toContain('<code>pnpm access-link</code>');
  expect(html).toMatch(/<input type="text" name="link" [^>]*required>/);
  expect(html.split('name="do" value="link"')).toHaveLength(2);
  // No key, no ticket and no link in it, whoever asked.
  expect(html).not.toContain(readOrCreateAccessKey());
  expect(html).not.toMatch(/link=[A-Za-z0-9_-]{43}/);
  return html;
}
/**
 * The page a browser ends on. An answer to a link that is no good sends the browser to the page's
 * own address, which holds no link; this follows it, as a browser does.
 */
function shown(response: Response): Response {
  if (response.status !== 303) return response;
  const location = response.headers.get('location')!;
  expect(location).toMatch(/^\/api\/access\?notice=used(&next=[^&]+)?$/);
  expect(response.headers.get('referrer-policy')).toBe('no-referrer');
  expect(response.headers.get('set-cookie')).toBeNull();
  return answerAccessGet(get(location));
}
const nextOf = (html: string) => [...html.matchAll(/name="next" value="([^"]*)"/g)].map(match => match[1]);
const hasButton = (html: string) => html.includes('<input type="hidden" name="do" value="open">')
  && html.includes('<button class="button" type="submit">Link this browser</button>');

describe('the page a browser without the key gets', () => {
  test('is the same page however the browser arrived, and remembers where it was going', async () => {
    const used = createAccessLinkTicket().ticket;
    expect(redeemAccessLinkTicket(used)).toBe(true);
    const deep = '/projects/p1/services?tab=logs';
    const arrivals: [string, Response, string][] = [
      ['the start page', localRefusalResponse(get('/'), checkThisComputerAndUser(get('/'))!), '/'],
      ['a page deep inside', localRefusalResponse(get(deep), checkThisComputerAndUser(get(deep))!), deep],
      ['the access address itself', answerAccessGet(get('/api/access')), '/'],
      ['a link that was used before', shown(answerAccessGet(get(`/api/access?link=${used}&next=%2Fsettings`))), '/settings'],
      ['a link that is not one', shown(answerAccessGet(get('/api/access?link=abc'))), '/'],
      ['a link with nothing in it', shown(answerAccessGet(get('/api/access?link='))), '/'],
      ['the page after the button', answerAccessGet(get('/api/access?notice=opened&next=%2Fsettings')), '/settings'],
      ['the page after a wait', answerAccessGet(get('/api/access?notice=wait')), '/'],
    ];
    const bodies: string[] = [];
    for (const [name, response, next] of arrivals) {
      const html = await pageOf(response);
      expect(hasButton(html), name).toBe(true);
      // Both forms carry where the browser was going.
      expect(nextOf(html), name).toEqual([next, next]);
      bodies.push(html.replace(/nonce="[^"]+"/g, 'nonce').replace(/<p class="notice"[^>]*>[^<]*<\/p>\n/, '')
        .replace(/name="next" value="[^"]*"/g, 'next').replace(/<meta http-equiv="refresh"[^>]*>\n/, ''));
    }
    // The same page, to the letter, but for the notice and the place to go.
    expect(new Set(bodies).size).toBe(1);
  });

  test('says in one sentence what just happened, and only sentences of its own', async () => {
    const used = createAccessLinkTicket().ticket;
    redeemAccessLinkTicket(used);
    expect(await pageOf(shown(answerAccessGet(get(`/api/access?link=${used}`))))).toContain(`<p class="notice" role="status">${NOT_LINKED_NOTICES.used}</p>`);
    for (const notice of Object.keys(NOT_LINKED_NOTICES) as (keyof typeof NOT_LINKED_NOTICES)[]) {
      const html = await pageOf(answerAccessGet(get(noticeAddress(notice, '/'))));
      expect(html, notice).toContain(`<p class="notice" role="status">${NOT_LINKED_NOTICES[notice]}</p>`);
    }
    // What a caller writes into the address is never shown.
    for (const odd of ['<script>alert(1)</script>', 'constructor', '__proto__', 'toString', 'USED', '']) {
      const html = await pageOf(answerAccessGet(get(`/api/access?notice=${encodeURIComponent(odd)}`)));
      expect(html, odd).not.toContain('class="notice"');
      expect(html.split('<script'), odd).toHaveLength(2);
    }
  });

  test('where the browser goes afterwards is a path inside Soldeck, or the start page', async () => {
    for (const [given, next] of [
      ['/settings', '/settings'], ['/projects/p1?tab=map&x=1', '/projects/p1?tab=map&x=1'], ['/', '/'],
      ['https://evil.example/', '/'], ['//evil.example/', '/'], ['/\\evil.example', '/'], ['javascript:alert(1)', '/'], ['settings', '/'],
      ['/api/access?link=x', '/'], ['/api/access', '/'], ['/x\r\nSet-Cookie: a=b', '/'], [`/${'a'.repeat(2_001)}`, '/'], ['/a/../../b', '/b'],
    ]) {
      expect(safeLocalPath(given), given).toBe(next);
      const html = await pageOf(answerAccessGet(get(`/api/access?next=${encodeURIComponent(given)}`)));
      expect(nextOf(html)[0], given).toBe(next.replace(/&/g, '&amp;'));
    }
    const markup = await pageOf(notLinkedPage({ next: '/x?a="><script>alert(1)</script>' }));
    expect(markup.split('<script')).toHaveLength(2);
    expect(nextOf(markup)[0]).toBe('/x?a=%22%3E%3Cscript%3Ealert(1)%3C/script%3E');
  });

  test('offers no button where no browser can be opened, and leads with the link from the terminal', async () => {
    for (const unavailable of ['off', 'no_desktop'] as const) {
      opener({ unavailable });
      const html = await pageOf(answerAccessGet(get('/api/access?next=%2Fsettings')));
      expect(hasButton(html), unavailable).toBe(false);
      expect(html).not.toContain('value="open"');
      expect(html).toContain('<h2>Link it with a link from the terminal</h2>');
      expect(nextOf(html)).toEqual(['/settings']);
    }
    // Nor before the server knows its own address: the link could not name it.
    opener();
    forgetPrintedAccessLink();
    expect(hasButton(await pageOf(answerAccessGet(get('/api/access'))))).toBe(false);
  });

  test('a page view prints one link in the terminal; a page that only reports, and a request that is no page view, print none', async () => {
    await pageOf(answerAccessGet(get('/api/access')));
    await pageOf(localRefusalResponse(get('/settings'), checkThisComputerAndUser(get('/settings'))!));
    expect(printedLinks()).toHaveLength(1);
    expect(printedLinks()[0]).toMatch(/Open this link once to use Soldeck in this browser: http:\/\/127\.0\.0\.1:3000\/api\/access\?link=[A-Za-z0-9_-]{43}\s*$/);
    forgetPrintedAccessLink();
    rememberServerAddress('127.0.0.1', 3000);
    log.mockClear();
    await pageOf(answerAccessGet(get('/api/access?notice=opened')));
    const fetched = new Request(`${ORIGIN}/api/access`, { headers: { host: '127.0.0.1:3000', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' } });
    await pageOf(answerAccessGet(fetched));
    expect(printedLinks()).toEqual([]);
  });
});

describe('a one-time link', () => {
  test('links the browser and sends it where it was going', () => {
    const cases: [string | undefined, string][] = [
      [undefined, '/'], ['/projects/p1?tab=map', '/projects/p1?tab=map'], ['https://evil.example/', '/'], ['/api/access?link=x', '/'],
    ];
    for (const [next, location] of cases) {
      const { ticket } = createAccessLinkTicket();
      const response = answerAccessGet(get(`/api/access?link=${ticket}${next === undefined ? '' : `&next=${encodeURIComponent(next)}`}`));
      expect(response.status, next).toBe(303);
      expect(response.headers.get('location'), next).toBe(location);
      const set = response.headers.get('set-cookie')!;
      expect(set.startsWith(`soldeck_access_3000=${readOrCreateAccessKey()}; Path=/; HttpOnly; SameSite=Strict`), next).toBe(true);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    }
  });

  test('opened a second time: a linked browser simply goes on, another one gets the page', async () => {
    const { ticket } = createAccessLinkTicket();
    expect(answerAccessGet(get(`/api/access?link=${ticket}&next=%2Fsettings`)).status).toBe(303);
    // The same browser again (a reload, the back button, a second click): it has the key by now.
    const again = answerAccessGet(get(`/api/access?link=${ticket}&next=%2Fsettings`, cookie()));
    expect(again.status).toBe(303);
    expect(again.headers.get('location')).toBe('/settings');
    expect(again.headers.get('set-cookie')).toBeNull();
    // Another browser, or somebody who read the link somewhere: nothing but the page.
    const other = await pageOf(shown(answerAccessGet(get(`/api/access?link=${ticket}&next=%2Fsettings`))));
    expect(other).toContain(NOT_LINKED_NOTICES.used);
    expect(nextOf(other)).toEqual(['/settings', '/settings']);
  });

  test('a linked browser at the access address is sent on, with or without a link in it', () => {
    for (const target of ['/api/access', '/api/access?next=%2Fsettings', '/api/access?notice=opened&next=%2Fsettings', '/api/access?link=abc&next=%2Fsettings']) {
      const response = answerAccessGet(get(target, cookie()));
      expect(response.status, target).toBe(303);
      expect(response.headers.get('location'), target).toBe(target.includes('next=') ? '/settings' : '/');
    }
  });

  test('the link is found in whatever was pasted from the terminal', () => {
    const ticket = 'T'.repeat(43);
    for (const pasted of [
      `http://127.0.0.1:3000/api/access?link=${ticket}`, `  http://127.0.0.1:3000/api/access?link=${ticket}\n`,
      `Open this link once to use Soldeck in this browser: http://127.0.0.1:3000/api/access?link=${ticket}`,
      `http://localhost:3000/api/access?link=${ticket}&next=%2Fsettings`, `http://127.0.0.1:3000/api/access?next=%2Fx&link=${ticket}`, ticket, ` ${ticket} `,
    ]) {
      expect(ticketFromPastedLink(pasted), pasted).toBe(ticket);
    }
    for (const pasted of ['', 'hello', `http://127.0.0.1:3000/api/access?link=${ticket}x`, `link=${ticket.slice(1)}`, `${ticket}${ticket}`, `?unlink=${ticket}`]) {
      expect(ticketFromPastedLink(pasted), pasted).toBe('');
    }
  });

  test('pasted into the field it links this browser, once', async () => {
    const { ticket } = createAccessLinkTicket();
    const first = await answerAccessPost(post(), form({ do: 'link', link: `http://127.0.0.1:3000/api/access?link=${ticket}`, next: '/settings' }));
    expect(first.status).toBe(303);
    expect(first.headers.get('location')).toBe('/settings');
    expect(first.headers.get('set-cookie')).toContain(`soldeck_access_3000=${readOrCreateAccessKey()};`);
    const again = await answerAccessPost(post(), form({ do: 'link', link: ticket, next: '/settings' }));
    expect(again.status).toBe(303);
    expect(again.headers.get('location')).toBe('/api/access?notice=used&next=%2Fsettings');
    expect(again.headers.get('set-cookie')).toBeNull();
    for (const link of ['', 'nothing', 'http://127.0.0.1:3000/']) {
      const wrong = await answerAccessPost(post(), form({ do: 'link', link }));
      expect(wrong.headers.get('location'), link).toBe('/api/access?notice=used');
      expect(wrong.headers.get('set-cookie')).toBeNull();
    }
    // A linked browser that pastes an old link is simply sent on.
    expect((await answerAccessPost(post(cookie()), form({ do: 'link', link: ticket, next: '/settings' }))).headers.get('location')).toBe('/settings');
  });

  test('a link that ran out is a used link', async () => {
    const start = Date.now();
    const { ticket } = createAccessLinkTicket();
    vi.spyOn(Date, 'now').mockImplementation(() => start + ACCESS_LINK_TTL_MS + 1);
    expect(await pageOf(shown(answerAccessGet(get(`/api/access?link=${ticket}`))))).toContain(NOT_LINKED_NOTICES.used);
  });

  test('no page is ever shown at an address that holds a link, and a link is written nowhere', async () => {
    const good = createAccessLinkTicket().ticket;
    const used = createAccessLinkTicket().ticket;
    redeemAccessLinkTicket(used);
    const fetched = { 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty', accept: '*/*' };
    const answers: [string, Response][] = [];
    for (const ticket of [used, 'abc', '', good]) {
      for (const headers of [{}, fetched, cookie()] as Record<string, string>[]) {
        answers.push([`${ticket.slice(0, 5)} ${JSON.stringify(Object.keys(headers))}`, answerAccessGet(get(`/api/access?link=${ticket}&next=%2Fsettings`, headers))]);
      }
    }
    answers.push(['pasted', await answerAccessPost(post(), form({ do: 'link', link: `${ORIGIN}/api/access?link=${createAccessLinkTicket().ticket}` }))]);
    answers.push(['pasted, used', await answerAccessPost(post(), form({ do: 'link', link: `${ORIGIN}/api/access?link=${used}` }))]);
    for (const [name, response] of answers) {
      // Always a redirect: the address with the link in it is never one the browser stays on, so it
      // is not in the address bar, not the entry the back button returns to, and never a `Referer`.
      expect(response.status, name).toBe(303);
      expect(response.headers.get('location'), name).not.toMatch(/link=|[A-Za-z0-9_-]{43}/);
      expect(response.headers.get('referrer-policy'), name).toBe('no-referrer');
      expect(response.headers.get('cache-control'), name).toBe('no-store');
      expect(response.body, name).toBeNull();
    }
    // Nothing of a link that was used or tried is in the terminal. (A link Soldeck prints for the user is a new one.)
    const written = log.mock.calls.map(call => call.join(' ')).join('\n');
    expect(written).not.toContain(good);
    expect(written).not.toContain(used);
  });
});

describe('the "Link this browser" button', () => {
  test('opens a fresh one-time link in the browser of the user who runs Soldeck, and tells whoever pressed it nothing', async () => {
    const opened = opener();
    const response = await answerAccessPost(post(), form({ do: 'open', next: '/projects/p1?tab=map' }));
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('/api/access?notice=opened&next=%2Fprojects%2Fp1%3Ftab%3Dmap');
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(response.body).toBeNull();
    // What was opened: the server's own address, a ticket that works once, and where the tab goes next.
    expect(opened).toHaveLength(1);
    const link = new URL(opened[0]);
    expect(`${link.origin}${link.pathname}`).toBe('http://127.0.0.1:3000/api/access');
    expect([...link.searchParams.keys()]).toEqual(['link', 'next']);
    expect(link.searchParams.get('next')).toBe('/projects/p1?tab=map');
    const ticket = link.searchParams.get('link')!;
    // Nothing of it in the answer, in the page that follows, or in the terminal.
    const follows = await answerAccessGet(get(response.headers.get('location')!)).text();
    const everything = `${JSON.stringify([...response.headers])} ${follows} ${log.mock.calls.join(' ')}`;
    expect(everything).not.toContain(ticket);
    expect(everything).not.toContain(readOrCreateAccessKey());
    // The opened tab is linked and lands where the press came from.
    const tab = answerAccessGet(get(`${link.pathname}${link.search}`));
    expect(tab.status).toBe(303);
    expect(tab.headers.get('location')).toBe('/projects/p1?tab=map');
    expect(tab.headers.get('set-cookie')).toContain('soldeck_access_3000=');
  });

  test('the address in the opened link is the one the server listens on, whatever the request names', async () => {
    const opened = opener();
    rememberServerAddress('::1', 3121);
    const pressed = new Request('http://localhost:9/api/access', { method: 'POST', headers: { host: 'localhost:9', origin: 'http://localhost:9' } });
    await answerAccessPost(pressed, form({ do: 'open', next: 'https://evil.example/' }));
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatch(/^http:\/\/\[::1\]:3121\/api\/access\?link=[A-Za-z0-9_-]{43}$/);
  });

  test('the page it leads to looks once more a few seconds later, so a tab that opened in this same browser carries on by itself', async () => {
    const html = await pageOf(answerAccessGet(get('/api/access?notice=opened&next=%2Fsettings')));
    expect(html).toContain('<meta http-equiv="refresh" content="4;url=/api/access?notice=elsewhere&amp;next=%2Fsettings">');
    expect(html).toContain(NOT_LINKED_NOTICES.opened);
    // Linked meanwhile: on it goes. Not linked: the page says what to do instead, and looks no more.
    expect(answerAccessGet(get('/api/access?notice=elsewhere&next=%2Fsettings', cookie())).headers.get('location')).toBe('/settings');
    const later = await pageOf(answerAccessGet(get('/api/access?notice=elsewhere&next=%2Fsettings')));
    expect(later).not.toContain('http-equiv');
    expect(later).toContain(NOT_LINKED_NOTICES.elsewhere);
  });

  test('is limited: one tab, then a wait that doubles with every tab', async () => {
    const opened = opener();
    let now = 5_000_000;
    const press = () => openLinkInBrowser('/', now);
    expect(await press()).toBe('opened');
    // Pressed again and again: nothing more opens.
    for (const later of [1, 1_000, OPEN_WAIT_MS - 1]) {
      now = 5_000_000 + later;
      expect(await press(), String(later)).toBe('wait');
    }
    expect(opened).toHaveLength(1);
    // After the wait one more, and the wait is then twice as long, and so on up to the longest.
    const waits: number[] = [];
    let wait = OPEN_WAIT_MS;
    for (let tab = 2; tab <= 12; tab++) {
      now += 1;
      expect(await press(), `tab ${tab}`).toBe('opened');
      wait = Math.min(wait * 2, OPEN_WAIT_MAX_MS);
      waits.push(wait);
      now += wait - 1;
      expect(await press(), `tab ${tab}, just before the wait is over`).toBe('wait');
    }
    expect(opened).toHaveLength(12);
    expect(waits.slice(0, 4)).toEqual([40_000, 80_000, 160_000, 320_000]);
    expect(waits.at(-1)).toBe(OPEN_WAIT_MAX_MS);
    expect(OPEN_WAIT_MAX_MS).toBeGreaterThanOrEqual(10 * 60_000);
    // Every tab had a ticket of its own.
    expect(new Set(opened).size).toBe(12);
  });

  test('two presses at the same moment open one tab', async () => {
    const opened = opener();
    const results = await Promise.all([openLinkInBrowser('/', 1), openLinkInBrowser('/', 1), openLinkInBrowser('/', 1)]);
    expect(results.sort()).toEqual(['opened', 'wait', 'wait']);
    expect(opened).toHaveLength(1);
  });

  test('what becomes of a tab changes nothing: a link that was used, by whatever browser, does not shorten the wait', async () => {
    const opened = opener();
    expect(await openLinkInBrowser('/', 1)).toBe('opened');
    const link = new URL(opened[0]);
    // The opened tab links a browser that was not linked ...
    expect(answerAccessGet(get(`${link.pathname}${link.search}`)).headers.get('set-cookie')).toContain('soldeck_access_3000=');
    expect(await openLinkInBrowser('/', 2)).toBe('wait');
    expect(await openLinkInBrowser('/', OPEN_WAIT_MS)).toBe('wait');
    // ... the next one is used by a browser that is linked already, and one more is pasted into the field.
    expect(await openLinkInBrowser('/', OPEN_WAIT_MS + 1)).toBe('opened');
    const second = new URL(opened[1]);
    expect(answerAccessGet(get(`${second.pathname}${second.search}`, cookie())).status).toBe(303);
    await answerAccessPost(post(), form({ do: 'link', link: createAccessLinkTicket().ticket }));
    expect(await openLinkInBrowser('/', OPEN_WAIT_MS + 2)).toBe('wait');
    expect(await openLinkInBrowser('/', 3 * OPEN_WAIT_MS)).toBe('wait');
    expect(opened).toHaveLength(2);
  });

  test('somebody without the key who presses it again and again gets a few tabs, then four an hour, and the terminal stays quiet', async () => {
    const opened = opener();
    // The owner's browser is linked, and on Windows it opens every tab at once, which uses the link in it.
    const owner = cookie();
    const start = 9_000_000;
    let waits = 0;
    const hour = 60 * 60;
    const clock = vi.spyOn(Date, 'now');
    for (let second = 0; second < 3 * hour; second += 1) {
      clock.mockReturnValue(start + second * 1_000);
      const before = opened.length;
      const pressed = await answerAccessPost(post(), form({ do: 'open', next: '/settings' }));
      expect(pressed.headers.get('location')).toBe(`/api/access?notice=${opened.length > before ? 'opened' : 'wait'}&next=%2Fsettings`);
      if (opened.length === before) waits += 1;
      else {
        const link = new URL(opened.at(-1)!);
        const tab = answerAccessGet(get(`${link.pathname}${link.search}`, owner));
        expect(tab.status).toBe(303);
        expect(tab.headers.get('location')).toBe('/settings');
        // A browser that was linked already is told nothing new.
        expect(tab.headers.get('set-cookie')).toBeNull();
      }
    }
    clock.mockRestore();
    // Tabs at 0 s, 20 s, 1 min, 2 min 20, 5 min, 10 min 20, 21 min, and from then on one every 15 minutes.
    expect(opened).toHaveLength(7 + Math.floor((3 * hour - 21 * 60 - 1) / (15 * 60)));
    expect(waits).toBe(3 * hour - opened.length);
    // Not one line for any of it: no browser was linked that was not linked before.
    expect(log.mock.calls.filter(call => String(call[0]).includes('A browser was linked'))).toEqual([]);
    // Three hours of presses, one a second, each through the real key file: the clock moves a second per
    // press, so the key is read from disk again every other press (ACCESS_KEY_RECHECK_MS). About 1.5 s
    // alone, several seconds next to other test files.
  }, 30_000);

  test('while it is limited the owner still links a browser: a link from the terminal works, in the field and in the address bar', async () => {
    const opened = opener();
    let now = 1;
    // Somebody else has pressed the button up to its longest wait.
    for (let tab = 0; tab < 12; tab += 1) {
      expect(await openLinkInBrowser('/', now)).toBe('opened');
      now += OPEN_WAIT_MAX_MS;
    }
    const during = now - OPEN_WAIT_MAX_MS + 1_000;
    expect(await openLinkInBrowser('/', during)).toBe('wait');
    // The owner, in a browser that is not linked: the button says to use a link from the terminal ...
    vi.spyOn(Date, 'now').mockReturnValue(during);
    const pressed = await answerAccessPost(post(), form({ do: 'open', next: '/settings' }));
    expect(pressed.headers.get('location')).toBe('/api/access?notice=wait&next=%2Fsettings');
    const page = await pageOf(answerAccessGet(get(pressed.headers.get('location')!)));
    expect(page).toContain(NOT_LINKED_NOTICES.wait);
    expect(NOT_LINKED_NOTICES.wait).toContain('use a link from the terminal');
    expect(page).toContain('<code>pnpm access-link</code>');
    // ... and that link works, pasted into the field or opened as it is.
    const pasted = await answerAccessPost(post(), form({ do: 'link', link: `${ORIGIN}/api/access?link=${createAccessLinkTicket().ticket}`, next: '/settings' }));
    expect(pasted.status).toBe(303);
    expect(pasted.headers.get('location')).toBe('/settings');
    expect(pasted.headers.get('set-cookie')).toContain(`soldeck_access_3000=${readOrCreateAccessKey()};`);
    const typed = answerAccessGet(get(`/api/access?link=${createAccessLinkTicket().ticket}`));
    expect(typed.headers.get('set-cookie')).toContain('soldeck_access_3000=');
    // Linking did not lift the limit for whoever is pressing.
    expect(await openLinkInBrowser('/', during + 1)).toBe('wait');
    expect(opened).toHaveLength(12);
  });

  test('a press that is refused does not lengthen the wait, and after an hour without a tab the wait starts again from the shortest', async () => {
    const opened = opener();
    expect(await openLinkInBrowser('/', 0)).toBe('opened');
    for (let at = 1; at < OPEN_WAIT_MS; at += 500) expect(await openLinkInBrowser('/', at)).toBe('wait');
    // Hammering through the wait did not move its end.
    expect(await openLinkInBrowser('/', OPEN_WAIT_MS)).toBe('opened');
    expect(await openLinkInBrowser('/', OPEN_WAIT_MS + 2 * OPEN_WAIT_MS - 1)).toBe('wait');
    expect(await openLinkInBrowser('/', OPEN_WAIT_MS + 2 * OPEN_WAIT_MS)).toBe('opened');
    const last = OPEN_WAIT_MS + 2 * OPEN_WAIT_MS;
    // Quiet for less than the hour: the count stands (the wait after the third tab is 80 s, long over, and the next is 160 s).
    expect(await openLinkInBrowser('/', last + OPEN_QUIET_MS - 1)).toBe('opened');
    expect(await openLinkInBrowser('/', last + OPEN_QUIET_MS - 1 + 8 * OPEN_WAIT_MS - 1)).toBe('wait');
    // Quiet for the hour: from the start again.
    const fresh = last + OPEN_QUIET_MS - 1 + OPEN_QUIET_MS;
    expect(await openLinkInBrowser('/', fresh)).toBe('opened');
    expect(await openLinkInBrowser('/', fresh + OPEN_WAIT_MS - 1)).toBe('wait');
    expect(await openLinkInBrowser('/', fresh + OPEN_WAIT_MS)).toBe('opened');
    expect(OPEN_QUIET_MS).toBeGreaterThan(OPEN_WAIT_MAX_MS);
    // A clock that was set back does not hold the button for longer than its wait.
    expect(await openLinkInBrowser('/', fresh - 10 * OPEN_QUIET_MS)).toBe('opened');
    expect(opened).toHaveLength(7);
  });

  test('a linked browser that presses it opens nothing: it is sent where it was going', async () => {
    const opened = opener();
    const pressed = await answerAccessPost(post(cookie()), form({ do: 'open', next: '/settings' }));
    expect(pressed.headers.get('location')).toBe('/settings');
    expect(opened).toEqual([]);
  });

  test('says so when the wait is on, when no browser can be opened, and when the program did not start', async () => {
    const opened = opener();
    await answerAccessPost(post(), form({ do: 'open' }));
    expect((await answerAccessPost(post(), form({ do: 'open', next: '/settings' }))).headers.get('location')).toBe('/api/access?notice=wait&next=%2Fsettings');
    expect(opened).toHaveLength(1);
    for (const unavailable of ['off', 'no_desktop'] as const) {
      const none = opener({ unavailable });
      expect((await answerAccessPost(post(), form({ do: 'open' }))).headers.get('location'), unavailable).toBe('/api/access?notice=unavailable');
      expect(none).toEqual([]);
    }
    opener({ starts: false });
    expect((await answerAccessPost(post(), form({ do: 'open' }))).headers.get('location')).toBe('/api/access?notice=unavailable');
    // And before the server knows where it listens: no link could name it.
    const unknown = opener();
    forgetPrintedAccessLink();
    expect((await answerAccessPost(post(), form({ do: 'open' }))).headers.get('location')).toBe('/api/access?notice=unavailable');
    expect(unknown).toEqual([]);
  });

  test('a form that is neither of the two on the page is refused', async () => {
    const opened = opener();
    for (const fields of [{}, { do: 'OPEN' }, { do: 'proof' }, { link: 'x' }, { do: '' }] as Record<string, string>[]) {
      const response = await answerAccessPost(post(), form(fields));
      expect(response.status, JSON.stringify(fields)).toBe(400);
      expect(response.headers.get('set-cookie')).toBeNull();
    }
    expect(opened).toEqual([]);
  });
});

describe('the access address through the check in front of the server', () => {
  /** A request as the server hands it to the check: the body is a stream nobody has read. */
  const message = (url: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}) => {
    const stream = Readable.from(options.body === undefined ? [] : [Buffer.from(options.body)]);
    return Object.assign(stream, {
      url, method: options.method ?? 'GET', headers: { host: '127.0.0.1:3000', ...options.headers },
      socket: { localPort: 3000, localAddress: '127.0.0.1', remoteAddress: '127.0.0.1', remotePort: 50_000 },
    }) as unknown as IncomingMessage;
  };
  const FORM = { 'content-type': 'application/x-www-form-urlencoded' };

  test('a web page on another site cannot press the button, paste a link or use one: refused, and nothing is opened', async () => {
    const opened = opener();
    const { ticket } = createAccessLinkTicket();
    for (const from of [
      { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site' }, { origin: 'https://attacker.example' }, { origin: 'null' },
      { origin: 'http://127.0.0.1:8080' }, { origin: 'http://localhost:3000' }, { origin: ORIGIN, 'sec-fetch-site': 'cross-site' },
    ] as Record<string, string>[]) {
      for (const body of ['do=open', 'do=open&next=%2Fsettings', `do=link&link=${ticket}`]) {
        const answer = await frontCheck(message('/api/access', { method: 'POST', headers: { ...FORM, ...from }, body }));
        expect(answer?.status, `${body} ${JSON.stringify(from)}`).toBe(403);
        expect(answer!.headers.get('set-cookie')).toBeNull();
        expect(answer!.headers.get('location')).toBeNull();
      }
      const used = await frontCheck(message(`/api/access?link=${ticket}`, { headers: { ...from, 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'iframe' } }));
      expect(used?.status, JSON.stringify(from)).toBe(403);
      expect(used!.headers.get('set-cookie')).toBeNull();
    }
    expect(opened).toEqual([]);
    // The ticket was never used up by any of it.
    expect(redeemAccessLinkTicket(ticket)).toBe(true);
  });

  test('what a browser really sends with a form of the page is accepted, and the same without a known origin is not', async () => {
    // A form on a page served with `Referrer-Policy: same-origin`: the origin is named.
    const opened = opener();
    const own = await frontCheck(message('/api/access', {
      method: 'POST', body: 'do=open',
      headers: { ...FORM, origin: ORIGIN, referer: `${ORIGIN}/api/access`, 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' },
    }));
    expect(own?.status).toBe(303);
    expect(opened).toHaveLength(1);
    // `Origin: null` is what a page without an origin of its own sends (a sandboxed frame, a file): refused.
    const unknown = await frontCheck(message('/api/access', {
      method: 'POST', body: 'do=open', headers: { ...FORM, origin: 'null', 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'navigate' },
    }));
    expect(unknown?.status).toBe(403);
    expect(opened).toHaveLength(1);
  });

  test('the same requests started from the page itself, or by a program that is no web page, are answered', async () => {
    for (const from of [{ 'sec-fetch-site': 'same-origin', origin: ORIGIN }, { origin: ORIGIN }, {}] as Record<string, string>[]) {
      const opened = opener();
      const answer = await frontCheck(message('/api/access', { method: 'POST', headers: { ...FORM, ...from }, body: 'do=open&next=%2Fsettings' }));
      expect(answer?.status, JSON.stringify(from)).toBe(303);
      expect(answer!.headers.get('location')).toBe('/api/access?notice=opened&next=%2Fsettings');
      expect(opened).toHaveLength(1);
    }
  });

  test('a browser that shows the key on a page view is remembered as linked; other requests are not', async () => {
    expect(browserWasLinked()).toBe(false);
    const page = { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document', accept: 'text/html' };
    // Without the key, with a wrong key, and a tool that asks for something with the key: not a linked browser.
    await frontCheck(message('/', { headers: page }));
    await frontCheck(message('/', { headers: { ...page, cookie: `soldeck_access=${'A'.repeat(43)}` } }));
    expect(await frontCheck(message('/api/health', { headers: cookie() }))).toBeNull();
    expect(browserWasLinked()).toBe(false);
    expect(await frontCheck(message('/projects', { headers: { ...page, ...cookie() } }))).toBeNull();
    expect(browserWasLinked()).toBe(true);
    // A new key: no browser holds it yet.
    resetAccessKey();
    expect(browserWasLinked()).toBe(false);
    // A link that is used counts as well.
    const { ticket } = createAccessLinkTicket();
    expect((await frontCheck(message(`/api/access?link=${ticket}`, { headers: page })))?.status).toBe(303);
    expect(browserWasLinked()).toBe(true);
  });
});
