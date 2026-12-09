/**
 * The development server's own addresses (`/_next/…`, `/__nextjs_…`).
 *
 * Soldeck lets a page view through when no other page started it: a typed address, a bookmark, a
 * link clicked in a mail or chat program. That is safe only while a page view changes nothing. The
 * Next.js development server breaks that by itself: `GET /__nextjs_attach-nodejs-inspector` opens
 * the Node debugger and `GET /__nextjs_launch-editor` starts an editor program. So these addresses
 * are for the scripts of Soldeck's own pages only, never for a page view, and the two helpers that
 * start something are off unless a setting asks (packages/core/src/local-access-key.ts,
 * apps/web/src/local-access.ts, apps/web/src/front-check.ts).
 */
import { readdirSync, readFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { frontCheck } from '../apps/web/src/front-check';
import {
  checkThisComputerAndUser, DEV_SERVER_ADDRESS_MESSAGE, DEV_SERVER_TOOL_MESSAGE, devServerRequestRefusal, localRefusalResponse,
} from '../apps/web/src/local-access';
import { devServerAddressKind, devToolsWanted, safeLocalPath } from '../packages/core/src/local-access-key';
import { accessCookie, pretendFrontCheck } from './access-cookie';

const PORT = 3000;
const OWN = `http://127.0.0.1:${PORT}`;
/** What a browser sends with a request a script of Soldeck's own page makes. */
const OWN_SCRIPT = { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' };
/** A page view: an address typed, a bookmark, or a link clicked in another program (`none`), in Soldeck (`same-origin`), on another site (`cross-site`). */
const pageView = (site: string) => ({ accept: 'text/html', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document', 'sec-fetch-site': site });

const message = (url: string, options: { method?: string; headers?: Record<string, string> } = {}) => ({
  url, method: options.method ?? 'GET', headers: { host: `127.0.0.1:${PORT}`, ...options.headers },
  socket: { localPort: PORT, localAddress: '127.0.0.1', remoteAddress: '127.0.0.1', remotePort: 50_123 },
  resume: () => undefined,
}) as unknown as IncomingMessage;
const checked = (...args: Parameters<typeof frontCheck>) => frontCheck(...args) as Response | null;
const key = () => ({ cookie: accessCookie() });

/** The helpers that start something on this computer, on a plain GET. */
const TOOLS = ['/__nextjs_attach-nodejs-inspector', '/__nextjs_launch-editor?isAppRelativePath=1&file=page.tsx'];
/** Other addresses of the development server, and two it does not have yet. */
const INTERNAL = [
  '/__nextjs_server_status', '/__nextjs_restart_dev', '/__nextjs_source-map?filename=x', '/__nextjs_original-stack-frames',
  '/__nextjs_devtools_config', '/__nextjs_disable_dev_indicator', '/__nextjs_font/geist-latin.woff2', '/_next/mcp', '/_next/hmr',
  '/_next/webpack-hmr', '/_next/development/_devPagesManifest.json', '/_next/data/build/index.json', '/_next', '/_next/', '/_next/static',
  '/__nextjs_something_a_later_version_adds', '/_next/something-new', '/__next_new',
];
const ASSETS = ['/_next/static/chunks/main.js', '/_next/static/chunks/%5Bproject%5D__next_dist_client_x.js', '/_next/static/media/font.woff2', '/_next/image?url=%2Fx.png&w=64&q=75'];
const NOT_THE_SERVERS_OWN = ['/', '/settings', '/projects/p1?next=/_next/mcp', '/api/health', '/api/access?link=x', '/next', '/projects/next_steps', '/_nex/t'];

/** Other ways to write the address of a helper, as a parser somewhere might read them. */
const SPELLINGS = [
  '/x/../__nextjs_attach-nodejs-inspector', '/./__nextjs_attach-nodejs-inspector', '//__nextjs_attach-nodejs-inspector',
  '/%5f%5fnextjs_attach-nodejs-inspector', '/%5F_nextjs_attach-nodejs-inspector', '/__nextjs_attach%2dnodejs-inspector',
  '/%255f%255fnextjs_attach-nodejs-inspector', '/__NEXTJS_ATTACH-NODEJS-INSPECTOR', '/a\\..\\__nextjs_launch-editor',
  '/_next/static/../../__nextjs_launch-editor', '/_next/static/%2e%2e/%2e%2e/__nextjs_launch-editor', '/_next/static/..%2f..%2f__nextjs_launch-editor',
  '/_next/static\\..\\..\\__nextjs_attach-nodejs-inspector', '/_next/image/../mcp', '/_next/static/../mcp', '/_NEXT/mcp', '/%5fnext/mcp',
  '/__nextjs_attach-nodejs-inspector/', '/__nextjs_attach-nodejs-inspector;x', '/api/access/../../__nextjs_attach-nodejs-inspector',
];

describe('which addresses are the development server\'s own', () => {
  test('its files, its helpers that start something, and everything else of its own are told apart by the address', () => {
    for (const target of TOOLS) expect(devServerAddressKind(target), target).toBe('tool');
    for (const target of INTERNAL) expect(devServerAddressKind(target), target).toBe('internal');
    for (const target of ASSETS) expect(devServerAddressKind(target), target).toBe('asset');
    for (const target of NOT_THE_SERVERS_OWN) expect(devServerAddressKind(target), target).toBeNull();
    // It errs on the side of "the server's own": the mark anywhere in the path is enough.
    for (const target of ['/_nextx/../settings', '/projects/__next', '/settings/_next/x']) expect(devServerAddressKind(target), target).toBe('internal');
  });

  test('no other spelling of such an address passes for a page, an API address or a file', () => {
    for (const target of SPELLINGS) {
      const kind = devServerAddressKind(target);
      expect(kind === 'tool' || kind === 'internal', `${target} is ${kind}`).toBe(true);
    }
    // A helper is one however it is written, apart from the two spellings that name another address altogether.
    for (const target of SPELLINGS.filter(one => /inspector|launch-editor/i.test(one) && !one.includes('%2d'))) {
      expect(devServerAddressKind(target), target).toBe('tool');
    }
  });

  test('the setting for the helpers is off unless it says yes', () => {
    for (const value of ['1', 'true', 'YES', ' on ']) expect(devToolsWanted({ SOLDECK_DEV_TOOLS: value }), value).toBe(true);
    for (const value of [undefined, '', '0', 'false', 'no', 'off', '2', 'enable']) expect(devToolsWanted({ SOLDECK_DEV_TOOLS: value }), String(value)).toBe(false);
  });
});

describe('the check in front of the server and the development server\'s own addresses', () => {
  let undo: () => void;
  beforeAll(() => { undo = pretendFrontCheck(); });
  afterAll(() => undo());

  test('a page view never reaches one, with the key or without, however it was started: a link from anywhere cannot start anything', async () => {
    for (const target of [...TOOLS, ...INTERNAL, ...SPELLINGS]) {
      for (const site of ['none', 'same-origin', 'cross-site', 'same-site']) {
        for (const who of [key(), {}]) {
          const answer = checked(message(target, { headers: { ...who, ...pageView(site) } }));
          const name = `${target} ${site} ${'cookie' in who ? 'with the key' : 'without'}`;
          expect(answer?.status, name).toBe(403);
          const text = await answer!.text();
          // Not the page with a link to follow, and not the page that links a browser and then goes there.
          expect(text, name).not.toContain('Continue');
          expect(text, name).not.toContain('<a ');
          expect(text, name).not.toContain('<form');
        }
      }
    }
  });

  test('nor does a request that does not say it comes from a script of Soldeck\'s own page: a command-line client, a form, a frame, another page', () => {
    const notOwnScript: Record<string, string>[] = [
      {}, { 'sec-fetch-site': 'none' }, { 'sec-fetch-site': 'none', 'sec-fetch-mode': 'cors' }, { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors' },
      { 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'cors' }, { origin: 'http://127.0.0.1:9999' }, { origin: 'null' },
      { origin: OWN, 'sec-fetch-site': 'none' }, { origin: OWN, 'sec-fetch-site': 'cross-site' },
      { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'iframe' },
      { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document', origin: OWN },
      { accept: 'text/html' },
    ];
    for (const target of [...INTERNAL, ...TOOLS]) {
      for (const headers of notOwnScript) {
        for (const method of ['GET', 'POST', 'HEAD']) {
          const answer = checked(message(target, { method, headers: { ...key(), ...headers } }));
          expect(answer?.status, `${method} ${target} ${JSON.stringify(headers)}`).toBe(403);
        }
      }
    }
  });

  test('a script of Soldeck\'s own page reaches them with the key, and is asked for the key without', async () => {
    for (const target of INTERNAL) {
      for (const method of ['GET', 'POST']) {
        expect(checked(message(target, { method, headers: { ...key(), ...OWN_SCRIPT } })), `${method} ${target}`).toBeNull();
        const noKey = checked(message(target, { method, headers: OWN_SCRIPT }));
        expect(noKey?.status, `${method} ${target}`).toBe(401);
        expect(await noKey!.json()).toMatchObject({ code: 'access_link_required' });
      }
    }
    // The hot-reload socket: some browsers send no `Sec-Fetch-*` with a websocket, every browser sends `Origin`.
    const upgrade = { connection: 'Upgrade', upgrade: 'websocket' };
    expect(checked(message('/_next/hmr', { headers: { ...key(), ...upgrade, origin: OWN } }), process.env, 'upgrade')).toBeNull();
    expect(checked(message('/_next/hmr', { headers: { ...key(), ...upgrade, origin: OWN, 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'websocket' } }), process.env, 'upgrade')).toBeNull();
    for (const from of [{}, { origin: 'http://127.0.0.1:9999' }, { origin: `http://localhost:${PORT}` }, { origin: OWN, 'sec-fetch-site': 'same-site' }] as Record<string, string>[]) {
      expect(checked(message('/_next/hmr', { headers: { ...key(), ...upgrade, ...from } }), process.env, 'upgrade')?.status, JSON.stringify(from)).toBe(403);
    }
  });

  test('the helpers that start the debugger and an editor are refused altogether, also for a script of Soldeck\'s own page', async () => {
    for (const target of TOOLS) {
      for (const method of ['GET', 'POST']) {
        for (const headers of [{ ...key(), ...OWN_SCRIPT }, { ...key(), ...OWN_SCRIPT, origin: OWN }, OWN_SCRIPT]) {
          const answer = checked(message(target, { method, headers }));
          expect(answer?.status, `${method} ${target}`).toBe(403);
          expect(await answer!.text()).toBe(`${DEV_SERVER_TOOL_MESSAGE}\n`);
        }
      }
    }
  });

  test('with SOLDECK_DEV_TOOLS=1 they are for a script of Soldeck\'s own page, and still never for a page view', () => {
    const env = { ...process.env, SOLDECK_DEV_TOOLS: '1' };
    for (const target of TOOLS) {
      expect(checked(message(target, { headers: { ...key(), ...OWN_SCRIPT } }), env), target).toBeNull();
      expect(checked(message(target, { headers: OWN_SCRIPT }), env)?.status, target).toBe(401);
      for (const site of ['none', 'same-origin', 'cross-site']) {
        expect(checked(message(target, { headers: { ...key(), ...pageView(site) } }), env)?.status, `${target} ${site}`).toBe(403);
      }
      expect(checked(message(target, { headers: key() }), env)?.status, target).toBe(403);
    }
  });

  test('the files of a page are not covered: they are read as before, by a page, by a page view, by a tool with the key', () => {
    for (const target of ASSETS) {
      for (const headers of [OWN_SCRIPT, pageView('none'), pageView('same-origin'), {}, { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'script' }]) {
        expect(checked(message(target, { headers: { ...key(), ...headers } })), `${target} ${JSON.stringify(headers)}`).toBeNull();
      }
      expect(checked(message(target, { headers: OWN_SCRIPT }))?.status, target).toBe(401);
      expect(checked(message(target, { headers: { ...key(), 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors' } }))?.status, target).toBe(403);
    }
  });

  test('every other address is checked as before: a page view of a page or an API address with the key goes on', () => {
    for (const target of NOT_THE_SERVERS_OWN.filter(one => !one.startsWith('/api/access'))) {
      expect(checked(message(target, { headers: { ...key(), ...pageView('none') } })), target).toBeNull();
      expect(checked(message(target, { headers: key() })), target).toBeNull();
    }
  });

  test('the rule by itself: what it says for each kind of request', () => {
    const request = (headers: Record<string, string>, method = 'GET') => new Request(`${OWN}/x`, { method, headers: { host: `127.0.0.1:${PORT}`, ...headers } });
    expect(devServerRequestRefusal(request(pageView('none')), '/settings')).toBeNull();
    expect(devServerRequestRefusal(request(pageView('none')), '/_next/static/chunks/main.js')).toBeNull();
    expect(devServerRequestRefusal(request(OWN_SCRIPT), '/__nextjs_server_status')).toBeNull();
    expect(devServerRequestRefusal(request(pageView('none')), '/__nextjs_server_status')).toBe(DEV_SERVER_ADDRESS_MESSAGE);
    expect(devServerRequestRefusal(request({}), '/_next/mcp')).toBe(DEV_SERVER_ADDRESS_MESSAGE);
    expect(devServerRequestRefusal(request(OWN_SCRIPT), '/__nextjs_launch-editor', {} as NodeJS.ProcessEnv)).toBe(DEV_SERVER_TOOL_MESSAGE);
    expect(devServerRequestRefusal(request(OWN_SCRIPT), '/__nextjs_launch-editor', { SOLDECK_DEV_TOOLS: '1' } as unknown as NodeJS.ProcessEnv)).toBeNull();
    // The messages say what to do and name nothing of the caller's.
    expect(DEV_SERVER_TOOL_MESSAGE).toContain('SOLDECK_DEV_TOOLS=1');
  });
});

describe('no page of Soldeck leads to one', () => {
  test('the place a browser goes after it is linked is never an address of the development server\'s own', () => {
    for (const target of [...TOOLS, ...INTERNAL, ...ASSETS, ...SPELLINGS.filter(one => one.startsWith('/') && !one.startsWith('//') && !one.includes('\\'))]) {
      expect(safeLocalPath(target), target).toBe('/');
    }
  });

  test('the "Continue" page for a page view another page started leads to the start page instead, and says so', async () => {
    for (const target of [...TOOLS, '/_next/mcp', '/x/../__nextjs_attach-nodejs-inspector', '/%5f%5fnextjs_launch-editor']) {
      const view = new Request(`${OWN}${target}`, { headers: { host: `127.0.0.1:${PORT}`, ...key(), ...pageView('cross-site') } });
      const html = await localRefusalResponse(view, checkThisComputerAndUser(view)!).text();
      expect(html, target).toContain('<a class="button" href="/">Continue</a>');
      expect(html, target).toContain('<p>It leads to the start page.</p>');
      expect(html, target).not.toMatch(/nextjs|_next/i);
    }
  });
});

/* -------------------------------------------------------------------------------------------------
 * The installed Next.js
 *
 * The rule needs no list of addresses: everything under `/_next` and `/__next…` that is not a file
 * of a page is for the scripts of Soldeck's own pages only. Two things can still change with a new
 * Next.js: a helper that starts something on this computer (it belongs in DEV_SERVER_TOOLS, so it
 * is off altogether), and an address under a name of another kind, which the rule would not see.
 * This reads the server code of the installed Next.js and fails when either list below is no
 * longer the whole truth, so that somebody looks.
 * ------------------------------------------------------------------------------------------------- */

const NEXT_DIST = path.join(__dirname, '..', 'apps', 'web', 'node_modules', 'next', 'dist');
/** Every `/_…` and `/.well-known…` in the server code, by its first part (its first two for `/_next/…`). */
function addressesInNextServerCode(): string[] {
  const found = new Set<string>();
  const pattern = /(?<![A-Za-z0-9_./-])\/(?:\.well-known|_)[A-Za-z0-9_./@-]*/g;
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.js')) {
        for (const match of readFileSync(full, 'utf8').matchAll(pattern)) {
          const parts = match[0].split('/');
          found.add(parts[1] === '_next' ? parts.slice(0, 3).join('/') : parts.slice(0, 2).join('/'));
        }
      }
    }
  };
  for (const dir of ['server', path.join('next-devtools', 'server')]) walk(path.join(NEXT_DIST, dir));
  return [...found].sort();
}

/** The development server's own addresses in Next.js 16.4, and what the rule makes of each. */
const KNOWN_OWN: Record<string, 'tool' | 'internal' | 'asset'> = {
  '/__next': 'internal',
  '/__nextjs': 'internal',
  '/__nextjs_attach-nodejs-inspector': 'tool', // opens the Node debugger, on any method
  '/__nextjs_devtools_config': 'internal', // POST only: saves the overlay's settings
  '/__nextjs_disable_dev_indicator': 'internal', // POST only
  '/__nextjs_font': 'internal', // a font for the overlay
  '/__nextjs_launch-editor': 'tool', // starts an editor program, on any method
  '/__nextjs_original-stack-frame': 'internal',
  '/__nextjs_original-stack-frames': 'internal', // reads source files to show an error
  '/__nextjs_restart_dev': 'internal', // POST only: restarts the server
  '/__nextjs_server_status': 'internal',
  '/__nextjs_source-map': 'internal',
  '/_next': 'internal',
  '/_next/': 'internal',
  '/_next/data': 'internal',
  '/_next/development': 'internal',
  '/_next/hmr': 'internal', // the hot-reload socket
  '/_next/image': 'asset',
  '/_next/mcp': 'internal', // tools for coding agents: no page script calls it, so nothing reaches it
  '/_next/static': 'asset',
};

/** Other names that start the same way in that code and are not addresses the server acts on. */
const KNOWN_OTHER: Record<string, string> = {
  '/.well-known': 'one address that tells Chrome DevTools the project folder; it only reads, and needs the key like every address',
  '/_': 'part of a pattern, not an address',
  '/_-': 'part of a pattern, not an address',
  '/_N_E': 'a name inside source maps',
  '/_app': 'the name of a page file',
  '/_document': 'the name of a page file',
  '/_error': 'the name of the error page; showing it changes nothing',
  '/_full': 'a name inside page data',
  '/_head': 'a name inside page data',
  '/_index': 'a name inside page data',
  '/_middleware': 'the name of a file',
  '/_not-found': 'the name of the not-found page; showing it changes nothing',
  '/_tree': 'a name inside page data',
};

describe('the installed Next.js', () => {
  const found = addressesInNextServerCode();

  test('has no address of its own that this list does not know: a new one must be looked at before it ships', () => {
    const unknown = found.filter(one => !(one in KNOWN_OWN) && !(one in KNOWN_OTHER));
    expect(unknown, 'New in this Next.js. Does it start or change something on a plain GET? Then add it to DEV_SERVER_TOOLS in packages/core/src/local-access-key.ts. Then list it here.').toEqual([]);
    // And the lists name nothing that is gone, so they stay what the code really has.
    expect([...Object.keys(KNOWN_OWN), ...Object.keys(KNOWN_OTHER)].filter(one => !found.includes(one))).toEqual([]);
  });

  test('the rule makes of each what the list says', () => {
    for (const [address, kind] of Object.entries(KNOWN_OWN)) {
      const target = kind === 'asset' && address === '/_next/static' ? '/_next/static/chunks/x.js' : address;
      expect(devServerAddressKind(target), address).toBe(kind);
    }
    for (const address of Object.keys(KNOWN_OTHER)) expect(devServerAddressKind(address), address).toBeNull();
  });

  test('the helpers that act without asking for a method are the ones the rule keeps off', () => {
    // Every helper of the overlay that is not in DEV_SERVER_TOOLS refuses a GET by itself, or only reads.
    const read = (file: string) => readFileSync(path.join(NEXT_DIST, file), 'utf8');
    expect(read('next-devtools/server/attach-nodejs-debugger-middleware.js')).not.toContain('req.method');
    for (const file of ['next-devtools/server/devtools-config-middleware.js', 'next-devtools/server/dev-indicator-middleware.js', 'next-devtools/server/restart-dev-server-middleware.js']) {
      expect(read(file), file).toContain("req.method !== 'POST'");
    }
  });
});
