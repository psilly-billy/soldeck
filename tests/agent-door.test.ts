/**
 * The agent address, `/api/agent/mcp` (apps/web/src/agent/door.ts): the one place an agent key
 * opens, matched as exact text in front of the server, and an agent key gets nothing anywhere else.
 *
 * - the check in front of the server, called as a function: the address in its literal form only,
 *   and every other spelling of it, and every other address, refuses an `Authorization` header;
 * - the proxy and the shared check (`checkThisComputerAndUser`) that pages use;
 * - every route file: an agent key without the cookie, and with it, is refused by all but the
 *   agent route, and only that route says `agentDoor: true`;
 * - the MCP protocol as the route speaks it.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { NextRequest } from '../apps/web/node_modules/next/server.js';
import { answerAgentRequest, soldeckAgentDeps } from '../apps/web/src/agent/door';
import { frontCheck, setPeerLookupForTests } from '../apps/web/src/front-check';
import { AGENT_DOOR_PATH, checkThisComputerAndUser, rememberServerAddress } from '../apps/web/src/local-access';
import { proxy } from '../apps/web/src/proxy';
import { hasSecurityHeaders } from '../apps/web/src/security-headers';
import { createAgentKey, findAgentKeyByPresentedKey, revokeAgentKey } from '../packages/core/src/agent-keys';
import { AGENT_KEYS_FILE } from '../packages/core/src/local-access-key';
import { ACCESS_SIGNATURE_HEADER, forgetCachedAccessKey } from '../packages/core/src/local-access-key';
import { accessCookie } from './access-cookie';

type RouteModule = Record<string, unknown>;
type Handler = (request: Request, context: { params: Promise<Record<string, string>> }) => Promise<Response>;
const routeFiles = import.meta.glob<RouteModule>('../apps/web/src/app/api/**/route.ts');
const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const;
const PORT = 4321;
const HOST = `127.0.0.1:${PORT}`;
const PROJECT = '00000000-0000-4000-8000-0000000000c1';

let folder: string;
let key: string;
let revokedKey: string;
let bearer: Record<string, string>;

beforeAll(() => {
  // Keys of their own: the shared test folder's agents.json is used by other files at the same time.
  folder = mkdtempSync(join(tmpdir(), 'soldeck-agent-door-'));
  vi.stubEnv('SOLDECK_ACCESS_DIR', folder);
  forgetCachedAccessKey();
  // The port this server listens on, as the check in front of it notes for every request: its keys are this install's.
  rememberServerAddress('127.0.0.1', PORT);
  key = createAgentKey({ name: 'door test', projectId: PROJECT }, PORT).key;
  const revoked = createAgentKey({ name: 'revoked', projectId: PROJECT }, PORT);
  revokedKey = revoked.key;
  revokeAgentKey(revoked.record.id, PORT);
  bearer = { authorization: `Bearer ${key}` };
  setPeerLookupForTests(() => ({ status: 'unavailable', reason: 'A stand-in connection.', kind: 'quiet' }));
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

afterAll(() => {
  setPeerLookupForTests(null);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  forgetCachedAccessKey();
  rmSync(folder, { recursive: true, force: true });
});

function message(url: string, method = 'POST', headers: Record<string, string> = {}) {
  return {
    url, method, headers: { host: HOST, ...headers },
    socket: { localPort: PORT, localAddress: '127.0.0.1', remoteAddress: '127.0.0.1', remotePort: 50_000 },
    resume: () => undefined,
  } as unknown as IncomingMessage;
}

async function front(url: string, method = 'POST', headers: Record<string, string> = {}, event = 'request') {
  const answer = await frontCheck(message(url, method, headers), process.env, event);
  return answer ? { status: answer.status, code: ((await answer.json().catch(() => ({}))) as { code?: string }).code, answer } : null;
}

describe('the check in front of the server', () => {
  test('lets the agent address through with a valid agent key and nothing else', async () => {
    expect(await front(AGENT_DOOR_PATH, 'POST', bearer)).toBeNull();
    expect(await front(AGENT_DOOR_PATH, 'POST', { authorization: `bearer ${key}` })).toBeNull();
  });

  test.each([
    ['a cookie', { cookie: accessCookie() }],
    ['an unrelated cookie', { cookie: 'theme=dark' }],
    ['an Origin, even Soldeck\'s own', { origin: `http://${HOST}` }],
    ['an Origin of another site', { origin: 'https://evil.example' }],
    ['Sec-Fetch-Site', { 'sec-fetch-site': 'same-origin' }],
    ['Sec-Fetch-Mode', { 'sec-fetch-mode': 'cors' }],
    ['Sec-Fetch-Dest', { 'sec-fetch-dest': 'empty' }],
    ['a Soldeck signature', { [ACCESS_SIGNATURE_HEADER]: 'v1 1 x y' }],
  ])('refuses the agent address with %s, whatever key comes with it', async (_label, extra) => {
    const answer = await front(AGENT_DOOR_PATH, 'POST', { ...bearer, ...extra });
    expect(answer?.status).toBeGreaterThanOrEqual(403);
    expect(answer?.status).toBeLessThan(404);
    expect(hasSecurityHeaders(answer!.answer.headers)).toBe(true);
  });

  test('refuses the agent address without a valid key', async () => {
    expect(await front(AGENT_DOOR_PATH, 'POST')).toMatchObject({ status: 401, code: 'agent_key_required' });
    for (const authorization of [`Bearer ${revokedKey}`, 'Bearer soldeck_agent_x', `Basic ${key}`, `Bearer  ${key}`, `Bearer ${key}, Bearer ${key}`,
      `Bearer ${accessCookie().split('=')[1]}`, `${key}`]) {
      expect(await front(AGENT_DOOR_PATH, 'POST', { authorization }), authorization).toMatchObject({ status: 401, code: 'agent_key_invalid' });
    }
  });

  test('answers every method but POST with 405, and only to a valid key', async () => {
    for (const method of ['GET', 'DELETE', 'PUT', 'PATCH', 'OPTIONS', 'HEAD', 'TRACE', 'TRACK', 'trace']) {
      const answer = await front(AGENT_DOOR_PATH, method, bearer);
      expect(answer?.status, method).toBe(405);
      expect(answer?.answer.headers.get('allow'), method).toBe('POST');
      expect((await front(AGENT_DOOR_PATH, method))?.status, method).toBe(401);
    }
  });

  test.each([
    `${AGENT_DOOR_PATH}/`, `${AGENT_DOOR_PATH}?`, `${AGENT_DOOR_PATH}?x=1`, `${AGENT_DOOR_PATH}#x`, `${AGENT_DOOR_PATH};x`, `${AGENT_DOOR_PATH}%20`,
    `${AGENT_DOOR_PATH}/.`, `${AGENT_DOOR_PATH}/../mcp`, '/api/agent/./mcp', '/api//agent/mcp', '//api/agent/mcp', '/api/agent//mcp',
    '/API/agent/mcp', '/api/agent/MCP', '/api/agent/mc%70', '/api/agent%2Fmcp', '/api%2Fagent%2Fmcp', '/api/agent/mcp%2F', '/api/agent/%6dcp',
    '/api/agent/mcp/../../changes/00000000-0000-4000-8000-00000000000a/confirm', '/api/agent/mcp%2F..%2F..%2Fhealth', '/api/agent\\mcp',
    '/api/agent', '/api/agent/mcp/x', '/api/health', '/api/access', '/api/access?link=x', '/', '/_next/mcp', '/__nextjs_original-stack-frame',
  ])('refuses %s with an agent key, as no agent address', async path => {
    for (const method of ['POST', 'GET']) {
      for (const extra of [{}, { cookie: accessCookie() }] as Record<string, string>[]) {
        const answer = await front(path, method, { ...bearer, ...extra });
        expect(answer?.status, `${method} ${path}`).toBeGreaterThanOrEqual(400);
        expect(answer?.status, `${method} ${path}`).toBeLessThan(500);
        if (answer?.code) expect(['agent_key_not_here', 'access_link_required']).toContain(answer.code);
      }
    }
  });

  test('refuses an agent key on the agent address when the request is not a plain one', async () => {
    for (const event of ['checkContinue', 'checkExpectation', 'upgrade', 'connect']) {
      const answer = await front(AGENT_DOOR_PATH, 'POST', bearer, event);
      expect(answer?.status, event).toBe(403);
    }
  });

  test('takes any other Authorization header for one sent to the wrong address', async () => {
    const answer = await front('/api/health', 'GET', { authorization: 'Basic dXNlcjpwYXNz', cookie: accessCookie() });
    expect(answer).toMatchObject({ status: 403, code: 'agent_key_not_here' });
    expect(await front('/api/health', 'GET', { cookie: accessCookie() })).toBeNull();
  });
});

describe('the proxy and the shared check', () => {
  const next = (path: string, headers: Record<string, string>, method = 'POST') =>
    proxy(new NextRequest(`http://${HOST}${path}`, { method, headers: { host: HOST, ...headers } }));
  const passed = (response: Response) => response.headers.get('x-middleware-next') === '1';

  test('the proxy passes the agent address with an agent key, and nothing else with one', () => {
    expect(passed(next(AGENT_DOOR_PATH, bearer))).toBe(true);
    expect(next(AGENT_DOOR_PATH, { ...bearer, cookie: accessCookie() }).status).toBe(403);
    expect(next(AGENT_DOOR_PATH, { cookie: accessCookie() }).status).toBe(403);
    expect(next(AGENT_DOOR_PATH, {}).status).toBe(401);
    for (const path of ['/api/health', '/', '/projects', '/api/agent']) {
      expect(next(path, bearer, 'GET').status, path).toBe(403);
      expect(next(path, { ...bearer, cookie: accessCookie() }, 'GET').status, path).toBe(403);
    }
  });

  test('the check pages and routes use refuses an agent key unless the caller names the agent address', () => {
    const request = (headers: Record<string, string>) => new Request(`http://${HOST}${AGENT_DOOR_PATH}`, { method: 'POST', headers: { host: HOST, ...headers } });
    expect(checkThisComputerAndUser(request(bearer))).toMatchObject({ status: 403, code: 'agent_key_not_here' });
    expect(checkThisComputerAndUser(request({ ...bearer, cookie: accessCookie() }))).toMatchObject({ status: 403, code: 'agent_key_not_here' });
    expect(checkThisComputerAndUser(request(bearer), process.env, { agentDoor: true })).toBeNull();
    // The address that needs no key does not let an agent key through either.
    expect(checkThisComputerAndUser(request(bearer), process.env, { needsNoKey: true })).toMatchObject({ status: 403 });
  });
});

describe('every route file', () => {
  let table: { name: string; path: string; params: Record<string, string>; module: RouteModule }[] = [];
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
  }, 120_000);

  test('refuse an agent key, with or without the access cookie; only the agent route takes one', async () => {
    expect(table.length).toBeGreaterThan(100);
    const failures: string[] = [];
    let doors = 0;
    for (const route of table) {
      for (const method of METHODS) {
        const handler = route.module[method] as Handler | undefined;
        if (typeof handler !== 'function') continue;
        for (const cookie of [false, true]) {
          const headers: Record<string, string> = { host: HOST, ...bearer, 'content-type': 'application/json', ...(cookie ? { cookie: accessCookie() } : {}) };
          const body = method === 'GET' || method === 'HEAD' ? undefined : JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });
          const response = await handler(new Request(`http://${HOST}/api/${route.path}`, { method, headers, body }), { params: Promise.resolve(route.params) });
          const isDoor = route.name === 'agent/mcp' && method === 'POST' && !cookie;
          if (isDoor) {
            doors++;
            if (response.status !== 200) failures.push(`${method} ${route.name}: the agent route refused its own key (${response.status})`);
            continue;
          }
          if (response.status !== 403) failures.push(`${method} ${route.name}${cookie ? ' with the cookie' : ''}: answered an agent key with ${response.status}`);
        }
      }
    }
    expect(doors).toBe(1);
    expect(failures).toEqual([]);
  }, 240_000);

  test('only the agent route, the proxy and the check in front of the server name the agent address as open', () => {
    const says: string[] = [];
    const look = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const file = join(dir, entry.name);
        if (entry.isDirectory()) look(file);
        else if (/\.(ts|tsx|mjs)$/.test(entry.name) && readFileSync(file, 'utf8').split(/\r?\n/)
          .some(line => !/^\s*(\*|\/\/)/.test(line) && /agentDoor\s*:/.test(line))) says.push(file.replace(/\\/g, '/'));
      }
    };
    look('apps/web/src');
    look('scripts');
    expect(says.sort()).toEqual([
      'apps/web/src/api-route.ts', 'apps/web/src/app/api/agent/mcp/route.ts', 'apps/web/src/front-check.ts', 'apps/web/src/proxy.ts',
    ]);
    expect(readFileSync('apps/web/src/api-route.ts', 'utf8')).toMatch(/agentDoor: options\.agentDoor === true/);
  });
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- a JSON-RPC answer read by the test, whatever its shape
type Json = Record<string, any>;

describe('MCP at the agent address', () => {
  async function rpc(body: unknown, headers: Record<string, string> = {}) {
    const response = await answerAgentRequest(new Request(`http://${HOST}${AGENT_DOOR_PATH}`, {
      method: 'POST', headers: { host: HOST, ...bearer, 'content-type': 'application/json', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }));
    expect(response.headers.get('mcp-session-id')).toBeNull();
    const text = await response.text();
    return { status: response.status, type: response.headers.get('content-type'), body: text ? JSON.parse(text) as Json : null };
  }

  test('initialize answers the version the client asked for when Soldeck speaks it, without a session', async () => {
    for (const version of ['2025-11-25', '2025-06-18', '2025-03-26']) {
      const answer = await rpc({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: version, capabilities: {}, clientInfo: { name: 't', version: '1' } } });
      expect(answer.status).toBe(200);
      expect(answer.type).toBe('application/json');
      expect(answer.body).toMatchObject({ jsonrpc: '2.0', id: 0, result: { protocolVersion: version, capabilities: { tools: {} }, serverInfo: { name: 'soldeck' } } });
    }
    const older = await rpc({ jsonrpc: '2.0', id: 'a', method: 'initialize', params: { protocolVersion: '2024-11-05' } });
    expect(older.body?.result.protocolVersion).toBe('2025-11-25');
  });

  test('a notification is accepted with 202 and no body', async () => {
    expect(await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' }, { 'mcp-protocol-version': '2025-11-25' })).toEqual({ status: 202, type: null, body: null });
  });

  test('ping, tools/list and an unknown method', async () => {
    expect((await rpc({ jsonrpc: '2.0', id: 1, method: 'ping' })).body).toEqual({ jsonrpc: '2.0', id: 1, result: {} });
    const list = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, { 'mcp-protocol-version': '2025-06-18' });
    expect(list.body?.result.tools.map((tool: { name: string }) => tool.name)).toEqual([
      'list_environments', 'get_environment', 'get_service_logs', 'propose_service', 'propose_image', 'propose_service_deletion', 'propose_api',
      'withdraw_proposal', 'get_proposal',
    ]);
    for (const tool of list.body?.result.tools ?? []) expect(tool.annotations.destructiveHint).toBe(false);
    expect((await rpc({ jsonrpc: '2.0', id: 3, method: 'resources/list' })).body).toMatchObject({ id: 3, error: { code: -32601 } });
    expect((await rpc({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'delete_service', arguments: {} } })).body)
      .toMatchObject({ id: 4, error: { code: -32602 } });
  });

  test('a request in a protocol version Soldeck does not speak gets 400 UnsupportedProtocolVersion with the versions it speaks', async () => {
    const answer = await rpc({ jsonrpc: '2.0', id: 1, method: 'server/discover', params: {} }, { 'mcp-protocol-version': '2099-01-01', 'mcp-method': 'server/discover' });
    expect(answer).toMatchObject({ status: 400, body: { error: { code: -32022,
      data: { supported: ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26'], requested: '2099-01-01' } } } });
  });

  test('2026-07-28: stateless, server/discover instead of initialize, the version and method in headers on every request', async () => {
    const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientInfo': { name: 't', version: '1' } };
    const modern = (method: string, params: Json = {}, headers: Record<string, string> = {}) => rpc(
      { jsonrpc: '2.0', id: 7, method, params: { ...params, _meta: meta } },
      { 'mcp-protocol-version': '2026-07-28', 'mcp-method': method, ...headers });
    const discover = await modern('server/discover');
    expect(discover).toMatchObject({ status: 200, type: 'application/json', body: { id: 7, result: {
      resultType: 'complete', supportedVersions: ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26'], capabilities: { tools: {} },
      _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'soldeck' } }, instructions: expect.any(String), ttlMs: 0, cacheScope: 'private' } } });
    const list = await modern('tools/list');
    expect(list.body?.result).toMatchObject({ resultType: 'complete', ttlMs: 0, cacheScope: 'private' });
    expect(list.body?.result.tools.map((tool: { name: string }) => tool.name)).toContain('list_environments');
    const call = await modern('tools/call', { name: 'list_environments', arguments: {} }, { 'mcp-name': 'list_environments' });
    expect(call.body?.result).toMatchObject({ resultType: 'complete', content: [{ type: 'text' }] });
    // Headers that do not match the body, and the methods of the older versions, are refused.
    expect((await modern('tools/call', { name: 'list_environments' }, { 'mcp-name': 'get_proposal' })).body?.error.code).toBe(-32020);
    expect((await modern('tools/list', {}, { 'mcp-method': 'tools/call' })).status).toBe(400);
    expect(await modern('initialize')).toMatchObject({ status: 404, body: { error: { code: -32601 } } });
  });

  test('refuses what is not one JSON-RPC message as JSON', async () => {
    expect((await rpc({ jsonrpc: '2.0', id: 1, method: 'ping' }, { 'content-type': 'text/plain' })).status).toBe(415);
    expect((await rpc('{', {})).status).toBe(400);
    expect((await rpc([{ jsonrpc: '2.0', id: 1, method: 'ping' }])).status).toBe(400);
    expect((await rpc({ jsonrpc: '2.0', id: null, method: 'ping' })).status).toBe(400);
    expect((await rpc({ jsonrpc: '1.0', id: 1, method: 'ping' })).status).toBe(400);
  });

  test('another Soldeck of this user on another port: its key opens nothing here', async () => {
    const other = createAgentKey({ name: 'other install', projectId: PROJECT }, 3611);
    try {
      const authorization = `Bearer ${other.key}`;
      expect(await front(AGENT_DOOR_PATH, 'POST', { authorization })).toMatchObject({ status: 401, code: 'agent_key_invalid' });
      const response = await answerAgentRequest(new Request(`http://${HOST}${AGENT_DOOR_PATH}`, {
        method: 'POST', headers: { host: HOST, authorization, 'content-type': 'application/json' }, body: '{}',
      }));
      expect(response.status).toBe(401);
    } finally {
      revokeAgentKey(other.record.id, 3611);
    }
  });

  test('a key from before installs were told apart: taken once claimed for a project of this database, else refused', async () => {
    const OTHER_PROJECT = '00000000-0000-4000-8000-0000000000c2';
    const mine = createAgentKey({ name: 'old mine', projectId: PROJECT }, PORT);
    const theirs = createAgentKey({ name: 'old theirs', projectId: OTHER_PROJECT }, PORT);
    // As an earlier version wrote them: no port.
    const file = join(folder, AGENT_KEYS_FILE);
    const stored = JSON.parse(readFileSync(file, 'utf8')) as { version: number; keys: { id: string; port?: number }[] };
    writeFileSync(file, JSON.stringify({ version: 1, keys: stored.keys.map(entry => {
      if (entry.id !== mine.record.id && entry.id !== theirs.record.id) return entry;
      const { port: _port, ...rest } = entry;
      return rest;
    }) }));
    // This database holds PROJECT only.
    const deps = { ...soldeckAgentDeps(), pool: async () => ({
      query: async (_sql: string, values: unknown[]) => ({ rows: (values[1] as string[]).filter(id => id === PROJECT).map(id => ({ id })) }),
    }) as never };
    const call = (presented: string) => answerAgentRequest(new Request(`http://${HOST}${AGENT_DOOR_PATH}`, {
      method: 'POST', headers: { host: HOST, authorization: `Bearer ${presented}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    }), deps);
    try {
      // The checks in front of the address have no database: they let both through.
      expect(await front(AGENT_DOOR_PATH, 'POST', { authorization: `Bearer ${mine.key}` })).toBeNull();
      expect(await front(AGENT_DOOR_PATH, 'POST', { authorization: `Bearer ${theirs.key}` })).toBeNull();
      // The address claims this install's key and keeps working without any action; the other install's key is refused.
      expect((await call(mine.key)).status).toBe(200);
      expect(findAgentKeyByPresentedKey(mine.key, PORT)?.port).toBe(PORT);
      expect((await call(theirs.key)).status).toBe(401);
      expect(findAgentKeyByPresentedKey(theirs.key, PORT, { unclaimed: true })?.port).toBeUndefined();
    } finally {
      revokeAgentKey(mine.record.id, PORT);
      writeFileSync(file, JSON.stringify({ version: 1, keys: (JSON.parse(readFileSync(file, 'utf8')) as { keys: { id: string }[] }).keys
        .filter(entry => entry.id !== theirs.record.id) }));
    }
  });

  test('the route refuses a revoked key at once, whatever the checks before it said', async () => {
    const response = await answerAgentRequest(new Request(`http://${HOST}${AGENT_DOOR_PATH}`, {
      method: 'POST', headers: { host: HOST, authorization: `Bearer ${revokedKey}`, 'content-type': 'application/json' }, body: '{}',
    }));
    expect(response.status).toBe(401);
  });
});
