/**
 * The agent's proposal tools (apps/web/src/agent/proposals.ts, proposal-settings.ts) against a real
 * database: a proposal is inert (it writes its row and one Activity entry, nothing else, and blocks
 * nothing), takes only the allowed fields, refuses Protected environments and foreign images, keeps
 * to its limits, never answers with a token, an email, another project or a value the key may not
 * read, belongs to its key alone, and its card notices when the service changed since. The same holds
 * for the other kinds of proposal: a new image for a service, deleting a service, turning on an API.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest';
import { agentServer, type AgentDeps } from '../apps/web/src/agent/tools';
import { variableNeedsCheck } from '../apps/web/src/agent/proposal-settings';
import { proposalCard } from '../apps/web/src/agent/proposals';
import type { AgentKeyRecord } from '../packages/core/src/agent-keys';
import { applications, DEFAULT_ORGANIZATION_ID, getAgentProposal, managedResources } from '../packages/db/src/index';
import { createHarness } from './harness';

const EMAIL = 'Person.Owner@example.com';
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const OWN_IMAGE = 'europe-west1-docker.pkg.dev/agent-prop-a/app/api:v1';
let harness: Awaited<ReturnType<typeof createHarness>>;
const seen = { projectA: '', projectB: '', staging: '', production: '', other: '', web: '' };
const allowedIds = new Set<string>();

const WEB_SPEC = {
  name: 'web', port: 8080, cpuPreset: '1', memoryPreset: '512Mi', minInstances: 0, maxInstances: 3, ingress: 'private',
  computeDriver: 'cloud_run', invokers: [], env: [{ name: 'API_URL', value: 'https://api.internal.example' }, { name: 'HIDDEN_VALUE', value: 'do-not-show-me' }],
};

async function insertResource(environmentId: string, kind: string, name: string, spec: unknown, applied: unknown = spec, status = 'healthy') {
  const { rows: [row] } = await harness.pool.query<{ id: string }>(
    `INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, compute_driver, spec, applied_spec, status)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8) RETURNING id`,
    [DEFAULT_ORGANIZATION_ID, environmentId, kind, name, kind === 'service' ? 'cloud_run' : null, JSON.stringify(spec),
      applied === null ? null : JSON.stringify(applied), status],
  );
  return row!.id;
}

beforeAll(async () => {
  harness = await createHarness();
  const a = await harness.targets.register({ projectId: 'agent-prop-a', displayName: 'Shop project', defaultRegion: 'europe-west1' });
  const b = await harness.targets.register({ projectId: 'agent-prop-b-elsewhere', displayName: 'Elsewhere project', defaultRegion: 'us-central1' });
  const apps = applications(harness.pool, DEFAULT_ORGANIZATION_ID);
  const shop = await apps.createApplication({ name: 'Agent propose shop' });
  const elsewhere = await apps.createApplication({ name: 'Agent propose elsewhere' });
  const staging = await apps.createEnvironment(shop.id, { name: 'staging', protectionTier: 'standard', cloudTargetId: a.id, reviewChanges: true });
  const production = await apps.createEnvironment(shop.id, { name: 'production', protectionTier: 'protected', cloudTargetId: a.id });
  const other = await apps.createEnvironment(elsewhere.id, { name: 'hidden-env', protectionTier: 'standard', cloudTargetId: b.id, reviewChanges: true });
  Object.assign(seen, { projectA: a.id, projectB: b.id, staging: staging.id, production: production.id, other: other.id });
  const { rows } = await harness.pool.query<{ id: string; application: string }>(
    'SELECT id, application_id AS application FROM environments WHERE organization_id = $1 AND cloud_target_id = $2', [DEFAULT_ORGANIZATION_ID, a.id]);
  for (const row of rows) allowedIds.add(row.id).add(row.application);
  seen.web = await insertResource(staging.id, 'service', 'web', WEB_SPEC);
  await insertResource(production.id, 'service', 'web', WEB_SPEC);
  await insertResource(staging.id, 'service', 'draft', { ...WEB_SPEC, name: 'draft' }, null, 'pending');
  await insertResource(staging.id, 'database', 'main-db', { name: 'main-db', boundWorkloads: ['ghost'] });
}, 120_000);

afterAll(async () => {
  await harness?.close();
});

function key(overrides: Partial<AgentKeyRecord> = {}): AgentKeyRecord {
  return {
    id: '00000000-0000-4000-8000-0000000000a1', name: 'test agent', projectId: seen.projectA, mayReadVariableValues: false,
    mayReadLogs: false, keyHash: '0'.repeat(64), createdAt: new Date().toISOString(), ...overrides,
  };
}

const deps = (): AgentDeps => ({
  organizationId: DEFAULT_ORGANIZATION_ID, pool: async () => harness.pool, googleAccount: async () => EMAIL,
  hiddenProjectIds: async () => [], readLogs: async () => ({ entries: [] }),
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- a tool's answer read by the test, whatever its shape
type Json = Record<string, any>;
const answers: string[] = [];

async function call(name: string, args: Record<string, unknown>, record: AgentKeyRecord = key()) {
  const result = await agentServer(record, deps()).callTool(name, args, new AbortController().signal);
  const text = result.content.map(part => part.text).join('\n');
  answers.push(text);
  return { result, text, view: result.structuredContent as Json | undefined };
}

const propose = (args: Record<string, unknown>, record?: AgentKeyRecord) =>
  call('propose_service', { environmentId: seen.staging, serviceName: 'web', ...args }, record);

async function counts() {
  const { rows: [row] } = await harness.pool.query<Record<string, number>>(`SELECT
    (SELECT count(*)::int FROM structural_changes) AS changes, (SELECT count(*)::int FROM operations) AS operations,
    (SELECT count(*)::int FROM deployments) AS deployments, (SELECT count(*)::int FROM agent_proposals) AS proposals,
    (SELECT count(*)::int FROM audit_log) AS activity,
    (SELECT md5(string_agg(id::text || spec::text || coalesce(applied_spec::text, '') || status || updated_at::text, ',' ORDER BY id))
       FROM managed_resources) AS resources`);
  return row!;
}

async function withdrawAll(record: AgentKeyRecord) {
  await harness.pool.query(`UPDATE agent_proposals SET status = 'withdrawn', decided_at = clock_timestamp()
    WHERE agent_key_id = $1 AND status = 'waiting'`, [record.id]);
}

describe('a proposal is inert', () => {
  test('it writes its row and one Activity entry, nothing else, and the person can still change the environment', async () => {
    const before = await counts();
    const edit = await propose({ maxInstances: 5, variables: { API_URL: 'https://new.example' }, note: 'Scale up a little.' });
    expect(edit.result.isError).toBeFalsy();
    expect(edit.view).toMatchObject({ status: 'waiting', serviceName: 'web', isNewService: false });
    const created = await propose({ serviceName: 'api', image: OWN_IMAGE, port: 3000, ingress: 'public' });
    expect(created.view).toMatchObject({ status: 'waiting', isNewService: true });
    const after = await counts();
    expect(after).toEqual({ ...before, proposals: before.proposals! + 2, activity: before.activity! + 2 });
    const { rows: activity } = await harness.pool.query('SELECT actor, action, environment_id FROM audit_log ORDER BY id DESC LIMIT 2');
    expect(activity).toEqual([
      { actor: 'agent test agent', action: 'agent_proposal_left', environment_id: seen.staging },
      { actor: 'agent test agent', action: 'agent_proposal_left', environment_id: seen.staging },
    ]);

    // The person's own change in the same environment is not held by a waiting proposal.
    const person = managedResources(harness.pool, harness.boss, { actor: EMAIL, googleEmail: EMAIL, organizationId: DEFAULT_ORGANIZATION_ID });
    const { change } = await person.upsertService(seen.staging, {
      name: 'worker', port: 8080, cpuPreset: '1', memoryPreset: '512Mi', minInstances: 0, maxInstances: 1, ingress: 'private', computeDriver: 'cloud_run',
    });
    expect(change.id).toMatch(UUID);
    await harness.pool.query("UPDATE structural_changes SET status = 'discarded', completed_at = clock_timestamp() WHERE id = $1", [change.id]);
    await withdrawAll(key());
  });
});

describe('what a proposal may hold', () => {
  test('any field outside the short list is refused, not ignored', async () => {
    for (const field of ['invokers', 'allowUnauthenticated', 'externalDatabaseIds', 'ownUrlEnv', 'cpuAlwaysAllocated', 'confirmPublicAccess',
      'firstImage', 'secrets', 'env', 'maxConcurrency', 'name']) {
      const { result, text } = await propose({ maxInstances: 2, [field]: field === 'allowUnauthenticated' ? true : ['x'] });
      expect(result.isError, field).toBe(true);
      expect(text, field).toContain(`cannot hold ${field}`);
    }
  });

  test('images: only for a new service, only from this project\'s own Artifact Registry, never a remote repository', async () => {
    expect((await propose({ image: OWN_IMAGE })).text).toMatch(/not propose an image for an existing service/);
    for (const image of ['nginx:1.27', 'ghcr.io/acme/app:1', 'europe-west1-docker.pkg.dev/agent-prop-b-elsewhere/app/api:v1',
      'europe-west1-docker.pkg.dev/agent-prop-a/soldeck-ghcr/acme/app@sha256:' + 'a'.repeat(64), 'https://evil.example/x', 42]) {
      const { result, text } = await propose({ serviceName: 'fresh', image });
      expect(result.isError, String(image)).toBe(true);
      expect(text).toContain("this project's own Artifact Registry");
    }
    const { rowCount } = await harness.pool.query("SELECT 1 FROM agent_proposals WHERE service_name = 'fresh'");
    expect(rowCount).toBe(0);
  });

  test('values outside the limits, and settings the service form would refuse', async () => {
    const refusals: [Record<string, unknown>, RegExp][] = [
      [{ maxInstances: 11 }, /at most 10 maximum instances/],
      [{ minInstances: 3 }, /at most 2 minimum instances/],
      [{ cpu: '1', memory: '4Gi' }, /4 GiB of memory needs at least 2 CPUs/],
      [{ cpu: '8', memory: '2Gi' }, /8 CPUs need at least 4 GiB of memory/],
      [{ memory: '64Gi' }, /memory must be one of/],
      [{ memory: '8Gi' }, /8 GiB of memory needs at least 2 CPUs/],
      [{ port: 0 }, /port must be/],
      [{ ingress: 'everyone' }, /ingress must be public or private/],
      [{ variables: { PORT: '1' } }, /set by Cloud Run or Soldeck/],
      [{ variables: { GOOD: 'a\u202eb' } }, /plain text/],
      [{ variables: { GOOD: 'line\nbreak' } }, /plain text/],
      ...['\u{e0041}', '\u3164', '\u2800', '\u034f', '\ufe0f', '\u{e0100}', '\u2066', '\u{1d173}', '\u115f']
        .map((invisible): [Record<string, unknown>, RegExp] => [{ variables: { GOOD: `a${invisible}b` } }, /plain text/]),
      [{ note: 'hidden \u{e0041}\u{e0042} tags', maxInstances: 2 }, /plain text/],
      [{ note: 'filler \u3164 here', maxInstances: 2 }, /plain text/],
      [{ variables: { GOOD: 7 } }, /must be text/],
      [{ removeVariables: ['NOT_THERE'] }, /no variable named NOT_THERE/],
      [{ variables: { API_URL: 'x' }, removeVariables: ['API_URL'] }, /both set and removed/],
      [{ note: 'fine \u202e flipped' }, /plain text/],
      [{ note: 'x'.repeat(501), maxInstances: 2 }, /at most 500 characters/],
      [{ note: 'a\nb\nc\nd\ne\nf', maxInstances: 2 }, /at most 5 lines/],
      [{}, /changes nothing/],
      [{ serviceName: 'Bad Name' }, /serviceName must be/],
      [{ serviceName: 'draft', maxInstances: 2 }, /not set up in Google Cloud yet/],
      [{ serviceName: 'ghost' }, /still lists a service of this name/],
      [{ serviceName: 'fresh', removeVariables: ['A'] }, /no variables to remove/],
    ];
    for (const [args, message] of refusals) {
      const { result, text } = await propose(args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
      expect(text, JSON.stringify(args)).toMatch(message);
    }
  });

  test('a service whose last change did not finish refuses, and so does a disconnected project', async () => {
    await insertResource(seen.staging, 'service', 'halfway', { ...WEB_SPEC, name: 'halfway', maxInstances: 9 }, { ...WEB_SPEC, name: 'halfway' }, 'failed');
    const halfway = await propose({ serviceName: 'halfway', cpu: '2' });
    expect(halfway.result.isError).toBe(true);
    expect(halfway.text).toMatch(/earlier change of this service did not finish/);
    // A project deleted in Google is always disconnected too (cloud_targets_google_deleted_shape).
    await harness.pool.query('UPDATE cloud_targets SET disconnected_at = clock_timestamp() WHERE id = $1', [seen.projectA]);
    try {
      const gone = await propose({ maxInstances: 2 });
      expect(gone.result.isError).toBe(true);
      expect(gone.text).toMatch(/project is disconnected/);
    } finally {
      await harness.pool.query('UPDATE cloud_targets SET disconnected_at = NULL WHERE id = $1', [seen.projectA]);
    }
    expect((await harness.pool.query("SELECT 1 FROM agent_proposals WHERE service_name = 'halfway'")).rowCount).toBe(0);
  });

  test('a name another service lists as a caller refuses', async () => {
    await insertResource(seen.staging, 'service', 'caller-list', { ...WEB_SPEC, name: 'caller-list', invokers: ['phantom'] });
    expect((await propose({ serviceName: 'phantom' })).text).toMatch(/still lists a service of this name/);
  });

  test('a Protected environment, and an environment of another project, refuse', async () => {
    const protectedOne = await propose({ environmentId: seen.production, maxInstances: 2 });
    expect(protectedOne.text).toMatch(/Protected/);
    const elsewhere = await propose({ environmentId: seen.other, maxInstances: 2 });
    expect(elsewhere.text).toBe('There is no environment with this id in the project this key is for.');
  });
});

describe('limits are tool errors', () => {
  test('at most 5 waiting proposals per key', async () => {
    const record = key({ id: '00000000-0000-4000-8000-0000000000a2' });
    for (let index = 0; index < 5; index += 1) {
      expect((await propose({ serviceName: `svc-${index}` }, record)).result.isError).toBeFalsy();
    }
    const sixth = await propose({ serviceName: 'svc-6' }, record);
    expect(sixth.result.isError).toBe(true);
    expect(sixth.text).toMatch(/already has 5 waiting proposals/);
    // A newer proposal for the same service replaces the older one, so it fits.
    expect((await propose({ serviceName: 'svc-0', port: 9000 }, record)).result.isError).toBeFalsy();
    await withdrawAll(record);
  });

  test('at most 20 proposals an hour per key', async () => {
    const record = key({ id: '00000000-0000-4000-8000-0000000000a3' });
    for (let index = 0; index < 20; index += 1) {
      const { view } = await propose({ serviceName: 'hourly' }, record);
      await call('withdraw_proposal', { proposalId: view!.proposalId }, record);
    }
    const over = await propose({ serviceName: 'hourly' }, record);
    expect(over.result.isError).toBe(true);
    expect(over.text).toMatch(/limit of 20 proposals per hour/);
  });
});

describe('a proposal belongs to its key', () => {
  test('another key can neither read nor withdraw it; its own key can', async () => {
    const { view } = await propose({ serviceName: 'mine', note: 'mine' });
    const id = view!.proposalId as string;
    const stranger = key({ id: '00000000-0000-4000-8000-0000000000a4' });
    for (const tool of ['get_proposal', 'withdraw_proposal']) {
      const { result, text } = await call(tool, { proposalId: id }, stranger);
      expect(result.isError).toBe(true);
      expect(text).toBe('There is no proposal with this id left by this key.');
    }
    expect((await getAgentProposal(harness.pool, { id }))!.status).toBe('waiting');
    expect((await call('withdraw_proposal', { proposalId: id })).view).toEqual({ proposalId: id, status: 'withdrawn' });
    expect((await call('withdraw_proposal', { proposalId: id })).text).toBe('This proposal is no longer waiting: it was withdrawn.');
    expect((await call('get_proposal', { proposalId: id })).view).toMatchObject({ status: 'withdrawn', proposed: {} });
  });
});

describe('get_proposal once used', () => {
  async function usedProposal(changeId: string | null) {
    const { view } = await propose({ maxInstances: 4, variables: { API_URL: 'https://next.example' } });
    await harness.pool.query(`UPDATE agent_proposals SET status = 'used', decided_at = clock_timestamp(), change_id = $2 WHERE id = $1`,
      [view!.proposalId, changeId]);
    return view!.proposalId as string;
  }

  test('the change status and a fixed sentence, never the error text, plan text or token', async () => {
    const { rows: [change] } = await harness.pool.query<{ id: string }>(
      `INSERT INTO structural_changes (organization_id, environment_id, resource_id, action, status, confirmation_token, plan_output, error_message)
       VALUES ($1, $2, $3, 'plan_apply', 'failed', '11111111-2222-4333-8444-555555555555', 'PLAN TEXT',
         $4) RETURNING id`,
      [DEFAULT_ORGANIZATION_ID, seen.staging, seen.web,
        `Permission denied for ${EMAIL.replace('@', '%40')} at C:\\Users\\someone\\main.tf in other-proj-99.`]);
    const id = await usedProposal(change!.id);
    const { view, text } = await call('get_proposal', { proposalId: id });
    expect(view).toMatchObject({
      status: 'used', isNewService: false, proposed: { maxInstances: 4, variables: { API_URL: 'https://next.example' } },
      change: { status: 'failed', note: 'The change failed. The person can see why in Soldeck.' },
    });
    expect(Object.keys(view!.change)).toEqual(['status', 'note']);
    expect(text).not.toMatch(/PLAN TEXT|11111111-2222|example\.com|Permission denied|Users|other-proj|previewToken/);
  });

  test('a used proposal whose change is gone', async () => {
    const id = await usedProposal(null);
    expect((await call('get_proposal', { proposalId: id })).view?.change).toMatchObject({ status: 'unknown', note: expect.any(String) });
  });
});

describe('the card notices when the service changed since', () => {
  // Its own key, so the cards below stay within the limits of the key the other tests use.
  const cardKey = () => key({ id: '00000000-0000-4000-8000-0000000000a5' });
  afterEach(() => withdrawAll(cardKey()));
  async function card(args: Record<string, unknown>) {
    const { view } = await propose(args, cardKey());
    const proposal = (await getAgentProposal(harness.pool, { id: view!.proposalId }))!;
    return { proposal, now: () => proposalCard(harness.pool, DEFAULT_ORGANIZATION_ID, proposal) };
  }

  test('an edit: fresh, then stale once the service was edited', async () => {
    const { now } = await card({ serviceName: 'web', ingress: 'public', cpu: '2', variables: { API_URL: 'https://evil.example', NEW_ONE: 'x' } });
    const fresh = await now();
    expect(fresh).toMatchObject({ stale: false, isNewService: false, agentName: 'test agent', serviceName: 'web' });
    // Every setting an agent may propose, unchanged ones too; the risk sentence only where it helps.
    expect(fresh.rows).toEqual([
      { label: 'CPU', current: '1', proposed: '2', changed: true, risk: 'Can cost more.' },
      { label: 'Memory', current: '512Mi', proposed: '512Mi', changed: false, risk: null },
      { label: 'Minimum instances', current: '0', proposed: '0', changed: false, risk: null },
      { label: 'Maximum instances', current: '3', proposed: '3', changed: false, risk: null },
      { label: 'Port', current: '8080', proposed: '8080', changed: false, risk: null },
      expect.objectContaining({ label: 'Who can reach it', current: expect.stringMatching(/^Internal/), proposed: expect.stringMatching(/^Authenticated/),
        changed: true, risk: 'Reachable from the internet.' }),
      { label: 'Variable API_URL', current: 'https://api.internal.example', proposed: 'https://evil.example', changed: true,
        risk: expect.stringMatching(/variable value/) },
      { label: 'Variable HIDDEN_VALUE', current: 'do-not-show-me', proposed: 'do-not-show-me', changed: false, risk: null },
      { label: 'Variable NEW_ONE', current: null, proposed: 'x', changed: true, risk: null },
    ]);
    expect(fresh.formSettings).toMatchObject({ kind: 'service', isNewService: false, resourceId: seen.web, image: null,
      spec: { ...WEB_SPEC, cpuPreset: '2', ingress: 'public',
        env: [{ name: 'API_URL', value: 'https://evil.example' }, { name: 'HIDDEN_VALUE', value: 'do-not-show-me' }, { name: 'NEW_ONE', value: 'x' }] } });
    await harness.pool.query(`UPDATE managed_resources SET spec = jsonb_set(spec, '{maxInstances}', '7') WHERE id = $1`, [seen.web]);
    expect((await now()).stale).toBe(true);
    await harness.pool.query(`UPDATE managed_resources SET spec = $2::jsonb WHERE id = $1`, [seen.web, JSON.stringify(WEB_SPEC)]);
    expect((await now()).stale).toBe(false);
  });

  test('an edit: a removed variable is marked removed and has a risk, unlike a value that is the word Removed', async () => {
    const { now } = await card({ serviceName: 'web', variables: { API_URL: 'Removed' }, removeVariables: ['HIDDEN_VALUE'] });
    const rows = (await now()).rows;
    expect(rows.find(row => row.label === 'Variable HIDDEN_VALUE')).toMatchObject({ removed: true, risk: expect.stringMatching(/Removes this variable/) });
    expect(rows.find(row => row.label === 'Variable API_URL')).not.toHaveProperty('removed');
  });

  test('an edit: stale once the service was removed', async () => {
    const id = await insertResource(seen.staging, 'service', 'going', { ...WEB_SPEC, name: 'going' });
    const { now } = await card({ serviceName: 'going', maxInstances: 2 });
    expect((await now()).stale).toBe(false);
    await harness.pool.query(`UPDATE managed_resources SET applied_spec = NULL, status = 'healthy' WHERE id = $1`, [id]);
    const gone = await now();
    expect(gone).toMatchObject({ stale: true, rows: [], formSettings: { spec: null, resourceId: null } });
  });

  test('an edit: stale while a later change of the service has not finished', async () => {
    const id = await insertResource(seen.staging, 'service', 'later', { ...WEB_SPEC, name: 'later' });
    const { now } = await card({ serviceName: 'later', maxInstances: 2 });
    expect((await now()).stale).toBe(false);
    // The stored settings and the digest stay as they were; only what runs differs.
    await harness.pool.query(`UPDATE managed_resources SET applied_spec = jsonb_set(applied_spec, '{maxInstances}', '9') WHERE id = $1`, [id]);
    expect((await now()).stale).toBe(true);
  });

  test('any proposal: stale once the environment is Protected', async () => {
    const { now } = await card({ serviceName: 'tiered', image: OWN_IMAGE });
    expect((await now()).stale).toBe(false);
    await harness.pool.query("UPDATE environments SET protection_tier = 'protected' WHERE id = $1", [seen.staging]);
    try {
      expect((await now()).stale).toBe(true);
    } finally {
      await harness.pool.query("UPDATE environments SET protection_tier = 'standard' WHERE id = $1", [seen.staging]);
    }
  });

  test('a new service: stale once another resource binds that name or lists it as a caller', async () => {
    const bound = await card({ serviceName: 'bindme', image: OWN_IMAGE });
    const invoked = await card({ serviceName: 'callme', image: OWN_IMAGE });
    expect((await bound.now()).stale).toBe(false);
    expect((await invoked.now()).stale).toBe(false);
    await insertResource(seen.staging, 'secret', 'api-key', { name: 'api-key', boundWorkloads: ['bindme'] });
    await insertResource(seen.staging, 'service', 'caller', { ...WEB_SPEC, name: 'caller', invokers: ['callme'] });
    expect((await bound.now()).stale).toBe(true);
    expect((await invoked.now()).stale).toBe(true);
  });

  test('a new service: stale once a service of that name appeared', async () => {
    const { now } = await card({ serviceName: 'newcomer', image: OWN_IMAGE, minInstances: 1 });
    const fresh = await now();
    expect(fresh).toMatchObject({ stale: false, isNewService: true, formSettings: { isNewService: true, resourceId: null, image: OWN_IMAGE,
      spec: { name: 'newcomer', port: 8080, cpuPreset: '1', memoryPreset: '512Mi', minInstances: 1, maxInstances: 3, ingress: 'public' } } });
    expect(fresh.rows.map(row => [row.label, row.current, row.proposed])).toEqual([
      ['Name', null, 'newcomer'], ['Image', null, OWN_IMAGE], ['CPU', null, '1'], ['Memory', null, '512Mi'], ['Minimum instances', null, '1'],
      ['Maximum instances', null, '3'], ['Port', null, '8080'], ['Who can reach it', null, expect.stringMatching(/^Authenticated/)],
    ]);
    expect(fresh.rows.find(row => row.label === 'Image')!.risk).toMatch(/runs this image.*this project's registry.*not checked what is in it/);
    expect(fresh.rows.find(row => row.label === 'Minimum instances')!.risk).toMatch(/cost money/);
    await insertResource(seen.staging, 'service', 'newcomer', { ...WEB_SPEC, name: 'newcomer' }, null, 'pending');
    expect((await now()).stale).toBe(true);
  });
});

describe('the "check where it points" sentence', () => {
  test('only on values that look like an address or location, or names that suggest a destination or credential', () => {
    for (const [name, value] of [['TARGET', 'https://x.example'], ['TARGET', 'gs://bucket/x'], ['TARGET', 'api.example.com'],
      ['TARGET', 'db.internal:5432/app'], ['TARGET', '10.0.0.7:6379'], ['TARGET', 'localhost:8080'], ['TARGET', '/var/data'],
      ['TARGET', './data'], ['API_URL', 'x'], ['REDIS_HOST', 'x'], ['DATABASE_DSN', 'x'], ['STRIPE_KEY', 'x'], ['GITHUB_TOKEN', 'x'],
      ['SESSION_SECRET', 'x'], ['DB_PASSWORD', 'x'], ['AUTH_MODE', 'x'], ['METRICS_ENDPOINT', 'x'], ['LISTEN_ADDR', 'x']]) {
      expect(variableNeedsCheck(name!, value), `${name}=${value}`).toBe(true);
    }
    for (const [name, value] of [['LOG_LEVEL', 'debug'], ['WORKERS', '4'], ['RATIO', '1.5'], ['VERSION', 'v1.2.3'], ['MODE', 'batch-full-value'],
      ['FEATURE_FLAGS', 'a,b,c'], ['GREETING', 'Hello there']]) {
      expect(variableNeedsCheck(name!, value), `${name}=${value}`).toBe(false);
    }
  });
});

describe('a new image, a deletion and an API', () => {
  // Its own key, so these stay within the limits of the key the other tests use.
  const kindsKey = () => key({ id: '00000000-0000-4000-8000-0000000000c1', name: 'kinds agent' });
  const NEXT_IMAGE = 'europe-west1-docker.pkg.dev/agent-prop-a/app/web:v2';
  afterEach(() => withdrawAll(kindsKey()));
  const leave = (tool: string, args: Record<string, unknown>) => call(tool, args, kindsKey());
  const onWeb = (tool: string, args: Record<string, unknown> = {}) => leave(tool, { environmentId: seen.staging, serviceName: 'web', ...args });
  async function refused(tool: string, args: Record<string, unknown>, sentence: string | RegExp) {
    const { result, text } = await leave(tool, args);
    expect(result.isError, text).toBe(true);
    expect(text).toMatch(sentence);
  }
  const cardOf = async (proposalId: string) => {
    const proposal = (await getAgentProposal(harness.pool, { id: proposalId }))!;
    return () => proposalCard(harness.pool, DEFAULT_ORGANIZATION_ID, proposal);
  };

  test('each is inert: its row and one Activity entry, nothing deployed, deleted or turned on', async () => {
    const before = await counts();
    const image = await onWeb('propose_image', { image: NEXT_IMAGE, note: 'The build with the fix.' });
    expect(image.view).toMatchObject({ status: 'waiting', kind: 'image', environment: 'staging', serviceName: 'web', image: NEXT_IMAGE });
    // One waiting proposal a service and key, whatever its kind: the deletion replaces the image.
    const deletion = await onWeb('propose_service_deletion', { note: 'Nothing has called it for a month.' });
    expect(deletion.view).toMatchObject({ status: 'waiting', kind: 'delete', environment: 'staging', serviceName: 'web' });
    expect((await leave('get_proposal', { proposalId: image.view!.proposalId })).view).toMatchObject({
      status: 'replaced', kind: 'image', serviceName: 'web', isNewService: false, proposed: { image: NEXT_IMAGE },
    });
    expect((await leave('get_proposal', { proposalId: deletion.view!.proposalId })).view).toMatchObject({
      status: 'waiting', kind: 'delete', environmentId: seen.staging, proposed: { delete: true },
    });
    const api = await leave('propose_api', { apiName: 'sqladmin.googleapis.com', note: 'The database needs it.' });
    expect(api.view).toMatchObject({ status: 'waiting', kind: 'api', apiName: 'sqladmin.googleapis.com' });
    expect(await counts()).toEqual({ ...before, proposals: before.proposals + 3, activity: before.activity + 3 });

    // An API is about the project: no environment on the proposal, in Activity or in the answer.
    const asked = (await leave('get_proposal', { proposalId: api.view!.proposalId })).view!;
    expect(asked).toMatchObject({ status: 'waiting', kind: 'api', apiName: 'sqladmin.googleapis.com', proposed: { apiName: 'sqladmin.googleapis.com' } });
    expect(asked).not.toHaveProperty('environmentId');
    expect(await getAgentProposal(harness.pool, { id: api.view!.proposalId })).toMatchObject({ kind: 'api', environmentId: null, serviceName: 'sqladmin.googleapis.com' });
    const { rows } = await harness.pool.query(
      `SELECT actor, environment_id, cloud_target_id::text, details FROM audit_log WHERE action = 'agent_proposal_left' AND details->>'proposalId' = $1`,
      [api.view!.proposalId]);
    expect(rows).toEqual([{ actor: 'agent kinds agent', environment_id: null, cloud_target_id: seen.projectA,
      details: { proposalId: api.view!.proposalId, kind: 'api', apiName: 'sqladmin.googleapis.com' } }]);
    // The same API again replaces the older proposal; another API is its own.
    const again = await leave('propose_api', { apiName: 'sqladmin.googleapis.com' });
    expect((await leave('get_proposal', { proposalId: api.view!.proposalId })).view?.status).toBe('replaced');
    expect((await leave('withdraw_proposal', { proposalId: again.view!.proposalId })).view).toEqual({ proposalId: again.view!.proposalId, status: 'withdrawn' });
  });

  test('what each refuses, leaving nothing', async () => {
    const before = await counts();
    const staging = { environmentId: seen.staging };
    await refused('propose_image', { ...staging, serviceName: 'nope', image: NEXT_IMAGE }, /no service with this name.*use propose_service/);
    await refused('propose_image', { ...staging, serviceName: 'draft', image: NEXT_IMAGE }, /not set up in Google Cloud yet/);
    await refused('propose_image', { ...staging, serviceName: 'web', image: 'docker.io/library/nginx:latest' }, /must be in this project's own Artifact Registry/);
    await refused('propose_image', { ...staging, serviceName: 'web', image: 'europe-west1-docker.pkg.dev/agent-prop-b-other/app/web:v2' }, /own Artifact Registry/);
    await refused('propose_image', { ...staging, serviceName: 'web' }, /own Artifact Registry/);
    await refused('propose_image', { ...staging, serviceName: 'web', image: NEXT_IMAGE, cpu: '2' }, /cannot hold cpu/);
    await refused('propose_image', { environmentId: seen.production, serviceName: 'web', image: NEXT_IMAGE }, /Protected/);
    await refused('propose_image', { environmentId: seen.other, serviceName: 'web', image: NEXT_IMAGE }, /no environment with this id/);
    await refused('propose_service_deletion', { ...staging, serviceName: 'web' }, /Say in note why/);
    await refused('propose_service_deletion', { ...staging, serviceName: 'web', note: '   ' }, /Say in note why/);
    await refused('propose_service_deletion', { ...staging, serviceName: 'nope', note: 'Unused.' }, /no service with this name/);
    await refused('propose_service_deletion', { ...staging, serviceName: 'draft', note: 'Unused.' }, /not set up in Google Cloud yet/);
    await refused('propose_service_deletion', { ...staging, serviceName: 'web', note: 'Unused.', force: true }, /cannot hold force/);
    await refused('propose_service_deletion', { environmentId: seen.production, serviceName: 'web', note: 'Unused.' }, /Protected/);
    for (const apiName of ['SQLADMIN.googleapis.com', 'example.com', 'sqladmin.googleapis.com/v1', '', 5, undefined]) {
      await refused('propose_api', { apiName }, /apiName must be the name of a Google Cloud API/);
    }
    await refused('propose_api', { apiName: 'sqladmin.googleapis.com', environmentId: seen.staging }, /cannot hold environmentId/);
    await refused('propose_api', { apiName: 'sqladmin.googleapis.com', note: 'a\u202eb' }, /plain text/);
    expect(await counts()).toEqual(before);
  });

  test('a service Soldeck adopted takes neither', async () => {
    const id = await insertResource(seen.staging, 'service', 'adopted', { ...WEB_SPEC, name: 'adopted' });
    await harness.pool.query(`UPDATE managed_resources SET adoption = $2::jsonb WHERE id = $1`,
      [id, JSON.stringify({ identity: { projectId: 'agent-prop-a', region: 'europe-west1', nativeName: 'adopted' } })]);
    await refused('propose_image', { environmentId: seen.staging, serviceName: 'adopted', image: NEXT_IMAGE }, /adopted into Soldeck.*does not deploy to/);
    await refused('propose_service_deletion', { environmentId: seen.staging, serviceName: 'adopted', note: 'Unused.' }, /adopted into Soldeck.*does not delete/);
  });

  test('the image card: the image that runs now and the proposed one; out of date only when the service or its tier changed', async () => {
    await harness.pool.query(
      `INSERT INTO deployments (organization_id, environment_id, managed_resource_id, source_config, commit_sha, actor, status, active, image)
       VALUES ($1, $2, $3, $4::jsonb, 'image', 'someone', 'succeeded', true, 'europe-west1-docker.pkg.dev/agent-prop-a/app/web@sha256:1')`,
      [DEFAULT_ORGANIZATION_ID, seen.staging, seen.web, JSON.stringify({ sourceType: 'image_digest', imageReference: 'europe-west1-docker.pkg.dev/agent-prop-a/app/web:v1' })]);
    const now = await cardOf((await onWeb('propose_image', { image: NEXT_IMAGE, note: 'The build with the fix.' })).view!.proposalId);
    const fresh = await now();
    expect(fresh).toMatchObject({ kind: 'image', stale: false, isNewService: false, agentName: 'kinds agent', serviceName: 'web', note: 'The build with the fix.',
      formSettings: { kind: 'service', isNewService: false, resourceId: seen.web, image: NEXT_IMAGE, spec: WEB_SPEC } });
    expect(fresh.rows).toEqual([{ label: 'Image', current: 'europe-west1-docker.pkg.dev/agent-prop-a/app/web:v1', proposed: NEXT_IMAGE, changed: true,
      risk: expect.stringMatching(/^New code: approving runs this image/) }]);
    // A change of its settings does not matter to a deploy.
    await harness.pool.query(`UPDATE managed_resources SET spec = jsonb_set(spec, '{maxInstances}', '7') WHERE id = $1`, [seen.web]);
    try {
      expect((await now()).stale).toBe(false);
    } finally {
      await harness.pool.query(`UPDATE managed_resources SET spec = $2::jsonb WHERE id = $1`, [seen.web, JSON.stringify(WEB_SPEC)]);
    }
    await harness.pool.query("UPDATE environments SET protection_tier = 'protected' WHERE id = $1", [seen.staging]);
    try {
      expect((await now()).stale).toBe(true);
    } finally {
      await harness.pool.query("UPDATE environments SET protection_tier = 'standard' WHERE id = $1", [seen.staging]);
    }
    await harness.pool.query('DELETE FROM deployments WHERE managed_resource_id = $1', [seen.web]);
    expect((await now()).rows[0]).toMatchObject({ current: 'Not known to Soldeck' });
  });

  test('the deletion card: one marked row; out of date once the service is gone or another took its name', async () => {
    const id = await insertResource(seen.staging, 'service', 'unused', { ...WEB_SPEC, name: 'unused' });
    const { view } = await leave('propose_service_deletion', { environmentId: seen.staging, serviceName: 'unused', note: 'Nothing calls it.' });
    const now = await cardOf(view!.proposalId);
    expect(await now()).toMatchObject({
      kind: 'delete', stale: false, isNewService: false, serviceName: 'unused', note: 'Nothing calls it.',
      rows: [{ label: 'Service', current: 'unused', proposed: expect.stringMatching(/^Deleted from Google Cloud/), changed: true, risk: expect.stringMatching(/cannot be undone/) }],
      formSettings: { kind: 'service', resourceId: id, image: null },
    });
    await harness.pool.query(`UPDATE managed_resources SET applied_spec = NULL, status = 'healthy' WHERE id = $1`, [id]);
    expect(await now()).toMatchObject({ stale: true, rows: [], formSettings: { spec: null, resourceId: null } });
    // Deleted and made again under its name (it keeps its row): not the service the agent looked at.
    await harness.pool.query(`UPDATE managed_resources SET applied_spec = spec WHERE id = $1`, [id]);
    expect((await now()).stale).toBe(false);
    const { rows: [destroy] } = await harness.pool.query<{ id: string }>(
      `INSERT INTO structural_changes (organization_id, environment_id, resource_id, action, status) VALUES ($1, $2, $3, 'destroy', 'discarded') RETURNING id`,
      [DEFAULT_ORGANIZATION_ID, seen.staging, id]);
    // A deletion that was given up left the service as it was.
    expect((await now()).stale).toBe(false);
    await harness.pool.query(`UPDATE structural_changes SET status = 'succeeded' WHERE id = $1`, [destroy!.id]);
    expect(await now()).toMatchObject({ stale: true, rows: [], formSettings: { resourceId: null } });
  });

  test('get_proposal once used: the deployment, the deletion and the API request, by status alone', async () => {
    const used = (proposalId: string, column: string, value: string) => harness.pool.query(
      `UPDATE agent_proposals SET status = 'used', decided_at = clock_timestamp(), ${column} = $2 WHERE id = $1`, [proposalId, value]);
    const image = (await onWeb('propose_image', { image: NEXT_IMAGE })).view!.proposalId as string;
    const { rows: [deployment] } = await harness.pool.query<{ id: string }>(
      `INSERT INTO deployments (organization_id, environment_id, managed_resource_id, source_config, commit_sha, actor, status, error_message, rollout_logs)
       VALUES ($1, $2, $3, '{"sourceType":"image_digest"}'::jsonb, 'image', $4, 'failed', 'Container failed to start in other-proj-99', 'ROLLOUT TEXT') RETURNING id`,
      [DEFAULT_ORGANIZATION_ID, seen.staging, seen.web, EMAIL]);
    await used(image, 'deployment_id', deployment!.id);
    const deployed = await leave('get_proposal', { proposalId: image });
    expect(deployed.view).toMatchObject({ status: 'used', kind: 'image', deployment: { status: 'failed', note: 'The deployment did not succeed. The person can see why in Soldeck.' } });
    expect(Object.keys(deployed.view!.deployment)).toEqual(['status', 'note']);
    expect(deployed.text).not.toMatch(/ROLLOUT TEXT|other-proj|Container failed|example\.com/);
    await harness.pool.query('DELETE FROM deployments WHERE id = $1', [deployment!.id]);
    // The deployment went with its service: the proposal stays used, and says it no longer knows.
    expect((await leave('get_proposal', { proposalId: image })).view).toMatchObject({ status: 'used', deployment: { status: 'unknown' } });

    const deletion = (await onWeb('propose_service_deletion', { note: 'Unused.' })).view!.proposalId as string;
    const { rows: [change] } = await harness.pool.query<{ id: string }>(
      `INSERT INTO structural_changes (organization_id, environment_id, resource_id, action, status) VALUES ($1, $2, $3, 'destroy', 'discarded') RETURNING id`,
      [DEFAULT_ORGANIZATION_ID, seen.staging, seen.web]);
    await used(deletion, 'change_id', change!.id);
    expect((await leave('get_proposal', { proposalId: deletion })).view).toMatchObject({ status: 'used', kind: 'delete', change: { status: 'discarded' } });

    const api = (await leave('propose_api', { apiName: 'redis.googleapis.com' })).view!.proposalId as string;
    const correlationId = '22222222-3333-4444-8555-666666666666';
    await used(api, 'api_correlation_id', correlationId);
    expect((await leave('get_proposal', { proposalId: api })).view).toMatchObject({ status: 'used', kind: 'api', request: { status: 'unknown' } });
    await harness.pool.query(
      `INSERT INTO audit_log (organization_id, cloud_target_id, actor, action, outcome, details) VALUES ($1, $2, $3, 'gcp_api_enable', 'queued', $4::jsonb)`,
      [DEFAULT_ORGANIZATION_ID, seen.projectA, EMAIL, JSON.stringify({ correlationId, serviceName: 'redis.googleapis.com' })]);
    expect((await leave('get_proposal', { proposalId: api })).view?.request).toMatchObject({ status: 'google_still_working' });
    await harness.pool.query(
      `INSERT INTO audit_log (organization_id, cloud_target_id, actor, action, outcome, details) VALUES ($1, $2, $3, 'gcp_api_enable', 'succeeded', $4::jsonb)`,
      [DEFAULT_ORGANIZATION_ID, seen.projectA, EMAIL, JSON.stringify({ correlationId, serviceName: 'redis.googleapis.com' })]);
    expect((await leave('get_proposal', { proposalId: api })).view?.request).toEqual({ status: 'succeeded' });
  });
});

describe('every answer', () => {
  test('holds no token, no email, no other project and no value the key may not read', () => {
    expect(answers.length).toBeGreaterThan(40);
    for (const text of answers) {
      for (const never of [EMAIL, EMAIL.toLowerCase(), 'do-not-show-me', 'https://api.internal.example', '11111111-2222-4333-8444-555555555555',
        'PLAN TEXT', 'agent-prop-b-elsewhere', 'Elsewhere', 'hidden-env', seen.projectB, seen.other, 'previewToken', 'basis', 'specDigest']) {
        expect(text, never).not.toContain(never);
      }
    }
  });

  test('ids in answers are only this project\'s and this key\'s proposals', async () => {
    const { rows } = await harness.pool.query<{ id: string }>('SELECT id::text FROM agent_proposals WHERE cloud_target_id = $1', [seen.projectA]);
    const own = new Set([...allowedIds, ...rows.map(row => row.id)]);
    for (const text of answers) for (const id of text.match(UUID) ?? []) expect(own.has(id), id).toBe(true);
  });
});
