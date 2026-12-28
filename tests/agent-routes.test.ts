/**
 * The person's own routes for agents (apps/web/src/agent/browser-routes.ts): agent keys made,
 * listed and revoked, and the proposals of an environment shown, dismissed and marked used. They
 * take the access-key cookie like every route, never an agent key; a key's project, an environment
 * or a proposal the signed-in account cannot reach is answered like one that does not exist.
 *
 * The signed-in account is the test default (you@example.com). Agent keys live in a folder of this
 * test only.
 */
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, inject, test, vi } from 'vitest';
import type { FakeProjectLifecycleAdapter } from '../packages/core/src/fakes/project-deletion';
import type { AgentKeySummary } from '../packages/core/src/agent-keys';
import { accessCookie } from './access-cookie';
import { createTestDatabase, type TestDatabase } from './test-database';

const BASE = 'http://127.0.0.1:3999';
const SEEN = 'agent-routes-seen';
const HIDDEN = 'agent-routes-hidden';
const MISSING = '00000000-0000-4000-8000-00000000dead';
/** The web port of this install (the agent address the tools are given names it). */
const PORT = 59999;
let database: TestDatabase;
let pool: Pool;
let folder: string;
let stop: () => Promise<void>;
const ids = { seen: '', hidden: '', staging: '', hiddenEnv: '', web: '', otherEnv: '' };

type Method = 'GET' | 'POST' | 'DELETE';
async function send(method: Method, path: string, body?: unknown, headers: Record<string, string> = { cookie: accessCookie() }) {
  const loaders: Record<string, () => Promise<unknown>> = {
    keys: () => import('../apps/web/src/app/api/agent-keys/route'),
    key: () => import('../apps/web/src/app/api/agent-keys/[id]/route'),
    dismiss: () => import('../apps/web/src/app/api/agent-proposals/[id]/dismiss/route'),
    used: () => import('../apps/web/src/app/api/agent-proposals/[id]/used/route'),
    list: () => import('../apps/web/src/app/api/environments/[id]/agent-proposals/route'),
    projectList: () => import('../apps/web/src/app/api/cloud-targets/[id]/agent-proposals/route'),
  };
  const which = path === '/api/agent-keys' ? 'keys' : path.startsWith('/api/agent-keys/') ? 'key'
    : path.endsWith('/dismiss') ? 'dismiss' : path.endsWith('/used') ? 'used' : path.startsWith('/api/cloud-targets/') ? 'projectList' : 'list';
  const module = await loaders[which]!() as Record<Method, (request: Request, context: unknown) => Promise<Response>>;
  const id = path.split('/')[3] ?? '';
  const response = await module[method](new Request(`${BASE}${path}`, {
    method, headers: { ...headers, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }), { params: Promise.resolve({ id }) });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null, text };
}

async function newKey(projectId: string, name = 'helper'): Promise<{ key: string; record: AgentKeySummary }> {
  const made = await send('POST', '/api/agent-keys', { name, projectId, mayReadVariableValues: false, mayReadLogs: true });
  expect(made.status, made.text).toBe(201);
  return made.body;
}

async function propose(record: AgentKeySummary, args: Record<string, unknown>, tool = 'propose_service') {
  const { agentServer } = await import('../apps/web/src/agent/tools');
  const result = await agentServer({ ...record, keyHash: '0'.repeat(64) }, {
    organizationId: (await import('../packages/db/src/index')).DEFAULT_ORGANIZATION_ID, pool: async () => pool,
    googleAccount: async () => 'you@example.com', hiddenProjectIds: async () => [], readLogs: async () => ({ entries: [] }),
  }).callTool(tool, tool === 'propose_api' ? args : { environmentId: ids.staging, ...args }, new AbortController().signal);
  expect(result.isError, result.content[0]?.text).toBeFalsy();
  return result.structuredContent!.proposalId as string;
}

async function status(proposalId: string) {
  const { rows: [row] } = await pool.query<{ status: string; change_id: string | null }>('SELECT status, change_id FROM agent_proposals WHERE id = $1', [proposalId]);
  return row;
}

async function change(environmentId: string, serviceName: string, action: 'plan_apply' | 'destroy' = 'plan_apply'): Promise<string> {
  const { rows: [resource] } = await pool.query<{ id: string }>(
    `SELECT id FROM managed_resources WHERE environment_id = $1 AND name = $2`, [environmentId, serviceName]);
  const { rows: [row] } = await pool.query<{ id: string }>(
    `INSERT INTO structural_changes (organization_id, environment_id, resource_id, action, status)
     SELECT organization_id, environment_id, id, $2, 'discarded' FROM managed_resources WHERE id = $1 RETURNING id`, [resource!.id, action]);
  return row!.id;
}

/** A deployment of an image to the service, as the person's own deploy leaves it. */
async function deployment(environmentId: string, serviceName: string): Promise<string> {
  const { rows: [row] } = await pool.query<{ id: string }>(
    `INSERT INTO deployments (organization_id, environment_id, managed_resource_id, source_config, commit_sha, actor, status)
     SELECT organization_id, environment_id, id, '{"sourceType":"image_digest"}'::jsonb, 'image', 'you@example.com', 'queued'
     FROM managed_resources WHERE environment_id = $1 AND name = $2 RETURNING id`, [environmentId, serviceName]);
  return row!.id;
}

/** The Activity entry of the person's own "Enable API" request, as packages/db/src/apis.ts writes it. */
async function apiEnabled(projectId: string, serviceName: string, outcome = 'succeeded'): Promise<string> {
  const correlationId = randomUUID();
  await pool.query(
    `INSERT INTO audit_log (organization_id, cloud_target_id, actor, action, outcome, details)
     SELECT organization_id, id, 'you@example.com', 'gcp_api_enable', $2, $3::jsonb FROM cloud_targets WHERE id = $1`,
    [projectId, outcome, JSON.stringify({ correlationId, serviceName })]);
  return correlationId;
}

beforeAll(async () => {
  folder = mkdtempSync(join(tmpdir(), 'soldeck-agent-routes-'));
  vi.stubEnv('SOLDECK_ACCESS_DIR', folder);
  // The port this server listens on, as the check in front of it notes it: the keys made here are this install's.
  (await import('../apps/web/src/local-access')).rememberServerAddress('127.0.0.1', PORT);
  database = await createTestDatabase({ template: inject('soldeckTemplateDatabase') });
  vi.stubEnv('DATABASE_URL', database.url);
  vi.stubEnv('SOLDECK_USE_FAKE_CLOUD', 'true');
  const runtime = await import('../apps/web/src/runtime');
  const started = await runtime.getRuntime();
  pool = started.pool;
  const lifecycle = runtime.getProjectLifecyclePort() as FakeProjectLifecycleAdapter;
  const scope = await import('../apps/web/src/project-scope');
  scope.setProjectScopeDependencies(async () => ({ pool, probe: lifecycle }));
  stop = async () => {
    scope.setProjectScopeDependencies(null);
    await started.boss.stop({ close: true }).catch(() => {});
    await pool.end().catch(() => {});
  };
  const db = await import('../packages/db/src/index');
  const store = db.cloudTargets(pool, started.boss, db.DEFAULT_ORGANIZATION_ID);
  ids.seen = (await store.register({ projectId: SEEN, displayName: 'Seen', defaultRegion: 'europe-west1' })).id;
  ids.hidden = (await store.register({ projectId: HIDDEN, displayName: 'Hidden', defaultRegion: 'europe-west1' })).id;
  const apps = db.applications(pool, db.DEFAULT_ORGANIZATION_ID);
  const app = await apps.createApplication({ name: 'Agent routes' });
  ids.staging = (await apps.createEnvironment(app.id, { name: 'staging', protectionTier: 'standard', cloudTargetId: ids.seen, reviewChanges: true })).id;
  ids.otherEnv = (await apps.createEnvironment(app.id, { name: 'qa', protectionTier: 'standard', cloudTargetId: ids.seen, reviewChanges: true })).id;
  ids.hiddenEnv = (await apps.createEnvironment(app.id, { name: 'secret-env', protectionTier: 'standard', cloudTargetId: ids.hidden, reviewChanges: true })).id;
  const spec = { name: 'web', port: 8080, cpuPreset: '1', memoryPreset: '512Mi', minInstances: 0, maxInstances: 3, ingress: 'private',
    computeDriver: 'cloud_run', env: [{ name: 'API_URL', value: 'https://api.internal.example' }] };
  for (const [environmentId, name] of [[ids.staging, 'web'], [ids.staging, 'other'], [ids.otherEnv, 'web']] as const) {
    await pool.query(`INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, compute_driver, spec, applied_spec, status)
      VALUES ($1, $2, 'service', $3, 'cloud_run', $4::jsonb, $4::jsonb, 'healthy')`, [db.DEFAULT_ORGANIZATION_ID, environmentId, name, JSON.stringify({ ...spec, name })]);
  }
  lifecycle.states.set(HIDDEN, { state: 'NOT_VISIBLE', deleteTime: null });
  await (await import('../packages/db/src/project-reach')).expireProjectReach(pool, 'you@example.com');
  scope.resetProjectScopeRechecks();
}, 120_000);

afterAll(async () => {
  await stop?.();
  await database?.drop();
  vi.unstubAllEnvs();
  rmSync(folder, { recursive: true, force: true });
});

describe('agent keys', () => {
  test('made for a project the account reaches, shown once, listed without the key', async () => {
    const { key, record } = await newKey(ids.seen);
    expect(key).toMatch(/^soldeck_agent_/);
    expect(record).toEqual({ id: expect.any(String), name: 'helper', projectId: ids.seen, mayReadVariableValues: false, mayReadLogs: true,
      createdAt: expect.any(String) });
    const listed = await send('GET', '/api/agent-keys');
    expect(listed.status).toBe(200);
    expect(listed.body.keys).toContainEqual(record);
    expect(listed.text).not.toContain(key);
    expect(listed.text).not.toContain('keyHash');
  });

  test('a project the account cannot reach is answered like one Soldeck never stored', async () => {
    const hidden = await send('POST', '/api/agent-keys', { name: 'x', projectId: ids.hidden });
    const missing = await send('POST', '/api/agent-keys', { name: 'x', projectId: MISSING });
    expect(hidden).toEqual({ status: 404, body: { error: 'Not found.' }, text: expect.any(String) });
    expect(missing.body).toEqual(hidden.body);
    expect(missing.status).toBe(404);
  });

  test('a key made earlier for a project now hidden is neither listed nor revocable', async () => {
    const { createAgentKey } = await import('../packages/core/src/agent-keys');
    const made = createAgentKey({ name: 'old', projectId: ids.hidden }, PORT);
    expect((await send('GET', '/api/agent-keys')).body.keys.map((key: AgentKeySummary) => key.id)).not.toContain(made.record.id);
    const hidden = await send('DELETE', `/api/agent-keys/${made.record.id}`);
    const missing = await send('DELETE', `/api/agent-keys/${MISSING}`);
    expect(hidden.status).toBe(404);
    expect(hidden.body).toEqual(missing.body);
  });

  test('another Soldeck of this user: its keys are neither listed nor revocable here; keys from before are claimed by project', async () => {
    const { AGENT_KEYS_FILE } = await import('../packages/core/src/local-access-key');
    const { createAgentKey, findAgentKeyByPresentedKey, listAgentKeys } = await import('../packages/core/src/agent-keys');
    const theirs = createAgentKey({ name: 'other install', projectId: ids.seen }, 3611);
    const oldMine = createAgentKey({ name: 'old mine', projectId: ids.seen }, PORT);
    const oldTheirs = createAgentKey({ name: 'old theirs', projectId: MISSING }, PORT);
    // The two old keys as an earlier version wrote them: no port.
    const file = join(folder, AGENT_KEYS_FILE);
    const stored = JSON.parse(readFileSync(file, 'utf8')) as { version: number; keys: { id: string; port?: number }[] };
    writeFileSync(file, JSON.stringify({ version: 1, keys: stored.keys.map(({ port, ...rest }) =>
      (rest.id === oldMine.record.id || rest.id === oldTheirs.record.id ? rest : { ...rest, port })) }));

    const listed = (await send('GET', '/api/agent-keys')).body.keys.map((key: AgentKeySummary) => key.id);
    expect(listed).toContain(oldMine.record.id);
    expect(listed).not.toContain(theirs.record.id);
    expect(listed).not.toContain(oldTheirs.record.id);
    expect((await send('DELETE', `/api/agent-keys/${theirs.record.id}`)).status).toBe(404);
    expect((await send('DELETE', `/api/agent-keys/${oldTheirs.record.id}`)).status).toBe(404);
    expect(listAgentKeys(3611).map(key => key.id)).toEqual([theirs.record.id]);
    expect(findAgentKeyByPresentedKey(oldTheirs.key, PORT, { unclaimed: true })?.port).toBeUndefined();
    expect((await send('DELETE', `/api/agent-keys/${oldMine.record.id}`)).status).toBe(200);
  });

  test('bodies that are not a key request are refused', async () => {
    expect((await send('POST', '/api/agent-keys', { name: '', projectId: ids.seen })).status).toBe(400);
    expect((await send('POST', '/api/agent-keys', { name: 'a\u202eb', projectId: ids.seen })).status).toBe(400);
    expect((await send('POST', '/api/agent-keys', { name: 'x', projectId: ids.seen, mayReadLogs: 'yes' })).status).toBe(400);
    expect((await send('POST', '/api/agent-keys', { name: 'x', projectId: ids.seen, role: 'admin' })).status).toBe(400);
  });

  test('revoking stops the key and dismisses its waiting proposals', async () => {
    const { key, record } = await newKey(ids.seen, 'to revoke');
    const proposalId = await propose(record, { serviceName: 'web', maxInstances: 4 });
    const { agentKeyOfRequest } = await import('../apps/web/src/local-access');
    const bearer = () => new Request(`${BASE}/api/agent/mcp`, { method: 'POST', headers: { authorization: `Bearer ${key}` } });
    expect(agentKeyOfRequest(bearer())?.id).toBe(record.id);
    expect(await send('DELETE', `/api/agent-keys/${record.id}`)).toMatchObject({ status: 200, body: { ok: true } });
    expect(agentKeyOfRequest(bearer())).toBeNull();
    expect((await status(proposalId))!.status).toBe('dismissed');
    expect((await send('DELETE', `/api/agent-keys/${record.id}`)).status).toBe(404);
    // Activity: the key made and revoked (its name and project, never the key) and the proposal dismissed with it.
    const { rows } = await pool.query<{ action: string; actor: string; cloud_target_id: string; environment_id: string | null; details: Record<string, unknown> }>(
      `SELECT action, actor, cloud_target_id::text, environment_id::text, details FROM audit_log
       WHERE details->>'agentName' = 'to revoke' AND action <> 'agent_proposal_left' ORDER BY id`);
    expect(rows).toEqual([
      { action: 'agent_key_created', actor: 'you@example.com', cloud_target_id: ids.seen, environment_id: null, details: { agentName: 'to revoke' } },
      { action: 'agent_key_revoked', actor: 'you@example.com', cloud_target_id: ids.seen, environment_id: null, details: { agentName: 'to revoke' } },
      { action: 'agent_proposal_dismissed', actor: 'you@example.com', cloud_target_id: ids.seen, environment_id: ids.staging,
        details: { proposalId, kind: 'service', serviceName: 'web', agentName: 'to revoke', reason: 'The agent key was revoked.' } },
    ]);
    expect(JSON.stringify(rows)).not.toContain(key);
  });

  test('an agent key gets nothing here', async () => {
    const { key } = await newKey(ids.seen, 'knocking');
    for (const [method, path] of [['GET', '/api/agent-keys'], ['GET', `/api/environments/${ids.staging}/agent-proposals`]] as const) {
      const answer = await send(method, path, undefined, { authorization: `Bearer ${key}` });
      expect(answer.status).toBe(403);
      expect(answer.text).not.toContain('proposals');
    }
  });
});

describe('Soldeck sets the agent tool up itself', () => {
  type Tool = 'claude-code' | 'codex' | 'antigravity';
  /** A fake runner: what each tool holds, and the keys it was given (the test reads them; the browser must not). */
  const held = new Map<Tool, string>();
  const failing = new Set<string>();
  const installed = new Set<Tool>(['claude-code', 'antigravity']);
  const given: string[] = [];

  beforeAll(async () => {
    (await import('../apps/web/src/local-access')).rememberServerAddress('127.0.0.1', PORT);
    const { setAgentToolDependencies } = await import('../apps/web/src/agent/agent-tool-setup');
    setAgentToolDependencies({
      resolve: tool => (installed.has(tool) ? { file: `/fake/${tool}`, prefix: [] } : null),
      run: async (file, args) => {
        const tool = file.slice('/fake/'.length) as Tool;
        if (failing.has(`${tool} ${args[1]}`)) return { code: 1, stdout: '', stderr: 'it did not work' };
        if (args[1] === 'remove') return held.delete(tool) ? { code: 0, stdout: '', stderr: '' } : { code: 1, stdout: '', stderr: 'not found' };
        const header = args[args.indexOf('--header') + 1]!;
        given.push(header.slice('Authorization: Bearer '.length));
        expect(args).toContain('http://127.0.0.1:59999/api/agent/mcp');
        held.set(tool, header);
        return { code: 0, stdout: '', stderr: '' };
      },
      codexConfigFile: () => join(folder, 'no-codex', 'config.toml'),
      cwd: () => folder,
    });
  });

  afterAll(async () => {
    (await import('../apps/web/src/agent/agent-tool-setup')).setAgentToolDependencies(null);
    const access = await import('../apps/web/src/local-access');
    access.forgetPrintedAccessLink();
    // The server still listens where it did: the tests after these make keys too.
    access.rememberServerAddress('127.0.0.1', PORT);
  });

  const keyCount = async () => (await import('../packages/core/src/agent-keys')).listAgentKeys(PORT).length;

  test('the list says which tools are on this computer', async () => {
    const listed = await send('GET', '/api/agent-keys');
    expect(listed.body.tools).toEqual([
      { id: 'claude-code', label: 'Claude Code', found: true },
      { id: 'codex', label: 'Codex CLI', found: false },
      { id: 'antigravity', label: 'Antigravity CLI', found: true },
    ]);
  });

  test('a tool not in the list, or not on this computer, is refused before any key is made', async () => {
    const before = await keyCount();
    for (const tool of ['vim', '/usr/bin/claude', 'Claude Code', 1, null]) {
      const answer = await send('POST', '/api/agent-keys', { name: 'x', projectId: ids.seen, tool });
      expect(answer.status, String(tool)).toBe(400);
    }
    const missing = await send('POST', '/api/agent-keys', { name: 'x', projectId: ids.seen, tool: 'codex' });
    expect(missing).toMatchObject({ status: 400, body: { error: 'Codex CLI was not found on this computer. Choose another tool.' } });
    expect(await keyCount()).toBe(before);
  });

  test('set up in the tool: the answer holds no key, the key works, Activity names the tool', async () => {
    const made = await send('POST', '/api/agent-keys', { name: 'auto claude', projectId: ids.seen, tool: 'claude-code' });
    expect(made.status, made.text).toBe(201);
    const key = given.at(-1)!;
    expect(key).toMatch(/^soldeck_agent_[A-Za-z0-9_-]{43}$/);
    expect(made.text).not.toContain(key);
    expect(made.body).not.toHaveProperty('key');
    expect(made.body).toEqual({ setUpIn: 'claude-code', record: expect.objectContaining({ name: 'auto claude', setUpIn: 'claude-code' }) });
    const { agentKeyOfRequest } = await import('../apps/web/src/local-access');
    expect(agentKeyOfRequest(new Request(`${BASE}/api/agent/mcp`, { method: 'POST', headers: { authorization: `Bearer ${key}` } }))?.id).toBe(made.body.record.id);
    const { rows } = await pool.query<{ details: unknown }>("SELECT details FROM audit_log WHERE action = 'agent_key_created' AND details->>'agentName' = 'auto claude'");
    expect(rows).toEqual([{ details: { agentName: 'auto claude', setUpIn: 'Claude Code' } }]);
    expect(JSON.stringify(rows)).not.toContain(key);

    // Revoking removes the registration too.
    const revoked = await send('DELETE', `/api/agent-keys/${made.body.record.id}`);
    expect(revoked).toMatchObject({ status: 200, body: { ok: true, setUpIn: 'claude-code', toolConnectionRemoved: true } });
    expect(held.has('claude-code')).toBe(false);
  });

  test('a setup that fails revokes the new key and says so plainly', async () => {
    const before = await keyCount();
    failing.add('antigravity add');
    const answer = await send('POST', '/api/agent-keys', { name: 'broken', projectId: ids.seen, tool: 'antigravity' });
    failing.clear();
    expect(answer).toMatchObject({ status: 502, body: { error: 'Soldeck could not add the connection to Antigravity CLI, so it removed the new key again. '
      + 'You can choose "Another tool" to set it up by hand.' } });
    expect(await keyCount()).toBe(before);
    const { rowCount } = await pool.query("SELECT 1 FROM audit_log WHERE details->>'agentName' = 'broken'");
    expect(rowCount).toBe(0);
  });

  test('when removing the registration fails, the revoke still succeeds and says so', async () => {
    const made = await send('POST', '/api/agent-keys', { name: 'auto agy', projectId: ids.seen, tool: 'antigravity' });
    expect(made.status, made.text).toBe(201);
    failing.add('antigravity remove');
    const revoked = await send('DELETE', `/api/agent-keys/${made.body.record.id}`);
    failing.clear();
    expect(revoked).toMatchObject({ status: 200, body: { ok: true, setUpIn: 'antigravity', toolConnectionRemoved: false } });
    expect((await import('../packages/core/src/agent-keys')).listAgentKeys(PORT).some(key => key.id === made.body.record.id)).toBe(false);
  });

  test('an agent key cannot ask for a setup', async () => {
    const { key } = await newKey(ids.seen, 'sneaky');
    const answer = await send('POST', '/api/agent-keys', { name: 'x', projectId: ids.seen, tool: 'claude-code' }, { authorization: `Bearer ${key}` });
    expect(answer.status).toBe(403);
  });
});

describe('proposals of an environment', () => {
  test('cards with every value, only from keys that still exist; a hidden environment is answered like a missing one', async () => {
    const { record } = await newKey(ids.seen, 'carding');
    const proposalId = await propose(record, { serviceName: 'web', variables: { API_URL: 'https://next.example' }, note: 'Point it at next.' });
    const listed = await send('GET', `/api/environments/${ids.staging}/agent-proposals`);
    expect(listed.status).toBe(200);
    const card = listed.body.proposals.find((entry: { id: string }) => entry.id === proposalId);
    expect(card.rows).toContainEqual({ label: 'Variable API_URL', current: 'https://api.internal.example', proposed: 'https://next.example', changed: true,
      risk: 'A variable value the service will use: check where it points.' });
    expect(card.rows.filter((row: { changed: boolean }) => row.changed)).toHaveLength(1);
    expect(card).toMatchObject({ agentName: 'carding', serviceName: 'web', isNewService: false, stale: false, note: 'Point it at next.',
      formSettings: { kind: 'service', isNewService: false, serviceName: 'web', image: null, spec: { env: [{ name: 'API_URL', value: 'https://next.example' }] } } });
    // A key revoked by hand (the file edited): its proposals are no longer shown.
    const { revokeAgentKey } = await import('../packages/core/src/agent-keys');
    revokeAgentKey(record.id, PORT);
    expect((await send('GET', `/api/environments/${ids.staging}/agent-proposals`)).body.proposals.map((entry: { id: string }) => entry.id))
      .not.toContain(proposalId);
    const hidden = await send('GET', `/api/environments/${ids.hiddenEnv}/agent-proposals`);
    const missing = await send('GET', `/api/environments/${MISSING}/agent-proposals`);
    expect(hidden.status).toBe(404);
    expect(hidden.body).toEqual(missing.body);
  });

  test('dismissed once; then no longer waiting', async () => {
    const { record } = await newKey(ids.seen, 'dismissing');
    const proposalId = await propose(record, { serviceName: 'web', maxInstances: 2 });
    expect(await send('POST', `/api/agent-proposals/${proposalId}/dismiss`)).toMatchObject({ status: 200, body: { ok: true } });
    expect((await status(proposalId))!.status).toBe('dismissed');
    expect((await send('POST', `/api/agent-proposals/${proposalId}/dismiss`)).status).toBe(409);
    expect((await send('POST', `/api/agent-proposals/${MISSING}/dismiss`)).status).toBe(404);
    const { rows } = await pool.query("SELECT actor FROM audit_log WHERE action = 'agent_proposal_dismissed' AND details->>'proposalId' = $1", [proposalId]);
    expect(rows).toEqual([{ actor: 'you@example.com' }]);
  });

  test('used: only with a change of the proposed service, in its environment, made after it', async () => {
    const { record } = await newKey(ids.seen, 'using');
    const before = await change(ids.staging, 'web');
    const proposalId = await propose(record, { serviceName: 'web', maxInstances: 2 });
    const used = (changeId: unknown) => send('POST', `/api/agent-proposals/${proposalId}/used`, { changeId });
    expect((await used(before)).status).toBe(400);
    expect((await used(await change(ids.staging, 'other'))).status).toBe(400);
    expect((await used(await change(ids.otherEnv, 'web'))).status).toBe(400);
    expect((await used('not-an-id')).status).toBe(400);
    expect((await used(MISSING)).status).toBe(404);
    expect((await send('POST', `/api/agent-proposals/${proposalId}/used`, { changeId: before, extra: 1 })).status).toBe(400);
    const right = await change(ids.staging, 'web');
    expect(await used(right)).toMatchObject({ status: 200, body: { ok: true } });
    expect(await status(proposalId)).toEqual({ status: 'used', change_id: right });
    expect((await used(right)).status).toBe(409);
  });
});

describe('the other kinds of proposal', () => {
  const IMAGE = `europe-west1-docker.pkg.dev/${SEEN}/app/web:v2`;
  const became = async (proposalId: string) => (await pool.query<{ status: string; change_id: string | null; deployment_id: string | null; api_correlation_id: string | null }>(
    'SELECT status, change_id, deployment_id, api_correlation_id FROM agent_proposals WHERE id = $1', [proposalId])).rows[0];

  test('a new image: its card, and used only with a deployment to that service made after it', async () => {
    const { record } = await newKey(ids.seen, 'imaging');
    const before = await deployment(ids.staging, 'web');
    const proposalId = await propose(record, { serviceName: 'web', image: IMAGE, note: 'The build with the fix.' }, 'propose_image');
    const card = (await send('GET', `/api/environments/${ids.staging}/agent-proposals`)).body.proposals.find((entry: { id: string }) => entry.id === proposalId);
    expect(card).toMatchObject({ kind: 'image', agentName: 'imaging', serviceName: 'web', isNewService: false, stale: false, note: 'The build with the fix.',
      rows: [{ label: 'Image', proposed: IMAGE, changed: true, risk: expect.stringMatching(/^New code/) }],
      formSettings: { kind: 'service', isNewService: false, resourceId: expect.any(String), image: IMAGE } });
    const used = (body: Record<string, unknown>) => send('POST', `/api/agent-proposals/${proposalId}/used`, body);
    // A deployment from before the proposal, to another service or in another environment, is not it; nor is a change.
    expect((await used({ deploymentId: before })).status).toBe(400);
    expect((await used({ deploymentId: await deployment(ids.staging, 'other') })).status).toBe(400);
    expect((await used({ deploymentId: await deployment(ids.otherEnv, 'web') })).status).toBe(400);
    expect(await used({ changeId: await change(ids.staging, 'web') })).toMatchObject({ status: 400, body: { error: 'Send only deploymentId.' } });
    expect(await used({})).toMatchObject({ status: 400, body: { error: 'Send the id of the deployment the proposal became.' } });
    const right = await deployment(ids.staging, 'web');
    expect(await used({ deploymentId: right })).toMatchObject({ status: 200, body: { ok: true } });
    expect(await became(proposalId)).toEqual({ status: 'used', change_id: null, deployment_id: right, api_correlation_id: null });
    expect((await used({ deploymentId: right })).status).toBe(409);
    const { rows } = await pool.query("SELECT actor, details FROM audit_log WHERE action = 'agent_proposal_used' AND details->>'proposalId' = $1", [proposalId]);
    expect(rows).toEqual([{ actor: 'you@example.com', details: { proposalId, deploymentId: right, kind: 'image', serviceName: 'web', agentName: 'imaging' } }]);
  });

  test('deleting a service: its card, and used only with a deletion of that service made after it', async () => {
    const { record } = await newKey(ids.seen, 'deleting');
    const proposalId = await propose(record, { serviceName: 'other', note: 'Nothing calls it.' }, 'propose_service_deletion');
    const card = (await send('GET', `/api/environments/${ids.staging}/agent-proposals`)).body.proposals.find((entry: { id: string }) => entry.id === proposalId);
    expect(card).toMatchObject({ kind: 'delete', serviceName: 'other', stale: false, note: 'Nothing calls it.',
      rows: [{ label: 'Service', current: 'other', changed: true }], formSettings: { image: null, resourceId: expect.any(String) } });
    const used = (body: Record<string, unknown>) => send('POST', `/api/agent-proposals/${proposalId}/used`, body);
    // A change of its settings is not a deletion, and neither is the deletion of another service.
    expect(await used({ changeId: await change(ids.staging, 'other') })).toMatchObject({ status: 400,
      body: { error: 'That change is not a deletion of the proposed service made after the proposal.' } });
    expect((await used({ changeId: await change(ids.staging, 'web', 'destroy') })).status).toBe(400);
    expect(await used({ deploymentId: await deployment(ids.staging, 'other') })).toMatchObject({ status: 400, body: { error: 'Send only changeId.' } });
    // A deletion the person gave up afterwards was still what the proposal became.
    const right = await change(ids.staging, 'other', 'destroy');
    expect(await used({ changeId: right })).toMatchObject({ status: 200, body: { ok: true } });
    expect(await became(proposalId)).toEqual({ status: 'used', change_id: right, deployment_id: null, api_correlation_id: null });
    // The settings proposal of a service cannot be marked used with its deletion.
    const edit = await propose(record, { serviceName: 'web', maxInstances: 2 });
    expect((await send('POST', `/api/agent-proposals/${edit}/used`, { changeId: await change(ids.staging, 'web', 'destroy') })).status).toBe(400);
  });

  test('an API: listed for its project alone, and used only with the person\'s own request for that API made after it', async () => {
    const { record } = await newKey(ids.seen, 'enabling');
    const early = await apiEnabled(ids.seen, 'sqladmin.googleapis.com');
    const proposalId = await propose(record, { apiName: 'sqladmin.googleapis.com', note: 'The database needs it.' }, 'propose_api');
    const listed = await send('GET', `/api/cloud-targets/${ids.seen}/agent-proposals`);
    expect(listed.status).toBe(200);
    expect(listed.body.proposals.find((entry: { id: string }) => entry.id === proposalId)).toEqual({
      id: proposalId, kind: 'api', agentName: 'enabling', apiName: 'sqladmin.googleapis.com', createdAt: expect.any(String), note: 'The database needs it.',
      rows: [{ label: 'API', current: null, proposed: 'sqladmin.googleapis.com', changed: true, risk: expect.stringMatching(/can start costs/) }],
    });
    // Not on an environment page; a hidden project is answered like a missing one.
    expect((await send('GET', `/api/environments/${ids.staging}/agent-proposals`)).body.proposals.map((entry: { id: string }) => entry.id)).not.toContain(proposalId);
    const hidden = await send('GET', `/api/cloud-targets/${ids.hidden}/agent-proposals`);
    const missing = await send('GET', `/api/cloud-targets/${MISSING}/agent-proposals`);
    expect(hidden.status).toBe(404);
    expect(hidden.body).toEqual(missing.body);
    const { key } = await newKey(ids.seen, 'knocking on APIs');
    expect((await send('GET', `/api/cloud-targets/${ids.seen}/agent-proposals`, undefined, { authorization: `Bearer ${key}` })).status).toBe(403);

    const used = (body: Record<string, unknown>) => send('POST', `/api/agent-proposals/${proposalId}/used`, body);
    // A request from before the proposal, for another API, in another project, one Google refused, or one that never was.
    expect((await used({ correlationId: early })).status).toBe(400);
    expect((await used({ correlationId: await apiEnabled(ids.seen, 'redis.googleapis.com') })).status).toBe(400);
    expect((await used({ correlationId: await apiEnabled(ids.hidden, 'sqladmin.googleapis.com') })).status).toBe(400);
    expect((await used({ correlationId: await apiEnabled(ids.seen, 'sqladmin.googleapis.com', 'failed') })).status).toBe(400);
    expect(await used({ correlationId: randomUUID() })).toMatchObject({ status: 400, body: { error: 'That request did not turn on the proposed API after the proposal.' } });
    expect(await used({ changeId: await change(ids.staging, 'web') })).toMatchObject({ status: 400, body: { error: 'Send only correlationId.' } });
    // Google accepted it and is still working: the person's request was made, so the proposal is used.
    const right = await apiEnabled(ids.seen, 'sqladmin.googleapis.com', 'queued');
    expect(await used({ correlationId: right })).toMatchObject({ status: 200, body: { ok: true } });
    expect(await became(proposalId)).toEqual({ status: 'used', change_id: null, deployment_id: null, api_correlation_id: right });
    expect((await send('GET', `/api/cloud-targets/${ids.seen}/agent-proposals`)).body.proposals.map((entry: { id: string }) => entry.id)).not.toContain(proposalId);

    // Dismissed like any other; Activity keeps it with the project, since it has no environment.
    const second = await propose(record, { apiName: 'redis.googleapis.com' }, 'propose_api');
    expect(await send('POST', `/api/agent-proposals/${second}/dismiss`)).toMatchObject({ status: 200, body: { ok: true } });
    const { rows } = await pool.query(
      "SELECT action, actor, cloud_target_id::text, environment_id, details FROM audit_log WHERE details->>'proposalId' = ANY($1) AND action <> 'agent_proposal_left' ORDER BY id",
      [[proposalId, second]]);
    expect(rows).toEqual([
      { action: 'agent_proposal_used', actor: 'you@example.com', cloud_target_id: ids.seen, environment_id: null,
        details: { proposalId, correlationId: right, kind: 'api', apiName: 'sqladmin.googleapis.com', agentName: 'enabling' } },
      { action: 'agent_proposal_dismissed', actor: 'you@example.com', cloud_target_id: ids.seen, environment_id: null,
        details: { proposalId: second, kind: 'api', apiName: 'redis.googleapis.com', agentName: 'enabling' } },
    ]);
  });
});
