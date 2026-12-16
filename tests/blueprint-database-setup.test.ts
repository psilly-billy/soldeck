/**
 * A Blueprint with a database sets up its own database user and secrets (docs/blueprints.md): once the
 * launch's change has made the instance, the setup creates the logical database and a built-in user
 * with a generated password, writes the generated values to the launch's secrets, and requests one
 * pre-approved follow-up change that connects the main service; the launch's image deploys after it.
 *
 * The Cloud SQL fake answers as Cloud SQL did in a real project (packages/gcp/src/fakes/gcp-database-admin.ts):
 * `databases.insert` of an existing database is refused at once (HTTP 400, "already exists"),
 * `users.insert` of an existing built-in user is accepted and replaces its password, `users.update`
 * of a missing user is refused (404).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ActorContext } from '../packages/core/src/actor';
import { expandBlueprint, getBlueprintDefinition } from '../packages/core/src/blueprints';
import type { DatabaseAdminMutationInput, DatabaseTarget } from '../packages/core/src/database-admin';
import { FakeOpenTofuExecutionAdapter } from '../packages/core/src/fakes/managed-resources';
import type { OpenTofuEnvironment, PlannedResource } from '../packages/core/src/managed-resources';
import { FakeDatabaseAdminAdapter } from '../packages/gcp/src/fakes/gcp-database-admin';
import { FakeImageRegistry } from '../packages/gcp/src/fakes/image-registry';
import { applications, DEFAULT_ORGANIZATION_ID, managedResources, runStructuralWorker } from '../packages/db/src/index';
import { runBlueprintSetups } from '../packages/db/src/internal/blueprint-setup';
import { pendingBlueprintSetups } from '../packages/db/src/internal/blueprint-setup-records';
import { approvalOf } from './change-approval';
import { createHarness } from './harness';
import { WAIT_TIME_MS } from './wait-time';

/** The fake, also keeping what Soldeck sent it: only this test reads the generated values. */
class RecordingDatabaseAdmin extends FakeDatabaseAdminAdapter {
  readonly mutations: DatabaseAdminMutationInput[] = [];
  readonly written = new Map<string, string[]>();
  /** Secret ids whose next write is refused once (as Secret Manager refusing an addVersion). */
  readonly refuseNextWrite = new Set<string>();
  override async submitMutation(t: DatabaseTarget, mutation: DatabaseAdminMutationInput) {
    this.mutations.push(structuredClone(mutation));
    return super.submitMutation(t, mutation);
  }
  override async publishDestinationPassword(t: DatabaseTarget, secretId: string, password: string, confirmation?: unknown) {
    if (this.refuseNextWrite.delete(secretId)) throw Object.assign(new Error('Permission denied on the secret.'), { name: 'GcpApiError' });
    this.written.set(secretId, [...this.written.get(secretId) ?? [], password]);
    return super.publishDestinationPassword(t, secretId, password, confirmation);
  }
  /** The password the user has now: the last one Soldeck set. */
  password(user: string) {
    const last = this.mutations.filter(m => (m.kind === 'create_user' && m.user.name === user) || (m.kind === 'rotate_password' && m.name === user)).at(-1);
    return last && 'password' in last ? last.password : undefined;
  }
  values() {
    return [...this.mutations.flatMap(m => 'password' in m && m.password ? [m.password] : []), ...[...this.written.values()].flat()];
  }
}

describe('a Blueprint launch sets up its database user and secrets', () => {
  let harness: Awaited<ReturnType<typeof createHarness>>;
  const actor: ActorContext = { organizationId: DEFAULT_ORGANIZATION_ID, actor: 'you@example.com', googleEmail: 'you@example.com' };
  const registry = new FakeImageRegistry({ anyImage: true });
  const planned = new Map<string, readonly PlannedResource[]>();
  const tofu = new class extends FakeOpenTofuExecutionAdapter {
    override async planEnvironment(execution: OpenTofuEnvironment, resources: readonly PlannedResource[]) {
      planned.set(execution.changeId, structuredClone(resources));
      return super.planEnvironment(execution, resources);
    }
  }();
  const port = new RecordingDatabaseAdmin();
  const logged: string[] = [];

  beforeAll(async () => {
    harness = await createHarness();
    await runStructuralWorker(harness.pool, harness.boss, tofu);
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      const original = console[method].bind(console);
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(' ')); original(...args); });
    }
  });
  afterAll(async () => { vi.restoreAllMocks(); await harness?.close(); });

  async function environment(name: string, protectionTier: 'standard' | 'protected' = 'standard') {
    const target = await harness.targets.register({ projectId: 'bp-setup-' + name, displayName: name, defaultRegion: 'us-central1' });
    const workspace = applications(harness.pool, actor);
    const app = await workspace.createApplication({ name });
    return workspace.createEnvironment(app.id, { name, protectionTier, cloudTargetId: target.id, reviewChanges: false },
      new Set(['review_changes_off']));
  }
  const store = () => managedResources(harness.pool, harness.boss, actor, { imageResolver: registry.resolver() });
  const status = (id: string) => store().getChange(id).then(change => change.status);
  const resources = async (environmentId: string) => (await harness.pool.query<{ name: string; resource_type: string;
    spec: Record<string, unknown>; applied_spec: Record<string, unknown> | null; status: string }>(
    'SELECT name, resource_type, spec, applied_spec, status FROM managed_resources WHERE environment_id = $1 ORDER BY name', [environmentId])).rows;
  const changes = async (environmentId: string) => (await harness.pool.query<{ id: string; status: string; github_deploy: Record<string, unknown> | null;
    plan_output: string | null; confirmed_at: Date | null }>(
    'SELECT id, status, github_deploy, plan_output, confirmed_at FROM structural_changes WHERE environment_id = $1 ORDER BY created_at', [environmentId])).rows;
  const audits = async (environmentId: string, action: string) => (await harness.pool.query<{ details: Record<string, unknown> }>(
    'SELECT details FROM audit_log WHERE environment_id = $1 AND action = $2 ORDER BY id', [environmentId, action])).rows.map(row => row.details);

  it('n8n: the launch preview names the setup, then the user, the secrets and the connected service follow, and the image deploys', async () => {
    const env = await environment('n8n');
    const preview = await store().previewBlueprint(env.id, { blueprintId: 'n8n-automation', params: { stackPrefix: 'flow' } });
    expect(preview.setup).toMatchObject({
      database: 'flow-db', service: 'flow-n8n', logicalDatabase: 'n8n', user: 'n8n',
      secrets: [{ name: 'flow-encryption-key', variable: 'N8N_ENCRYPTION_KEY' }, { name: 'flow-db-password', variable: 'DB_POSTGRESDB_PASSWORD' }],
    });
    expect(preview.setup!.variables.map(variable => variable.name)).toEqual([
      'DB_TYPE', 'DB_POSTGRESDB_HOST', 'DB_POSTGRESDB_PORT', 'DB_POSTGRESDB_DATABASE', 'DB_POSTGRESDB_USER',
      'DB_POSTGRESDB_SSL_ENABLED', 'DB_POSTGRESDB_SSL_REJECT_UNAUTHORIZED']);
    expect(preview.setup!.notes.join(' ')).toContain('about $0.06 a month');
    // The cost counts the two values the launch stores.
    expect(preview.cost.resources.filter(item => item.resourceType === 'secret').map(item => 'monthlyUsd' in item ? item.monthlyUsd : null)).toEqual([0.06, 0.06]);

    const launched = await store().launchBlueprint(env.id, { blueprintId: 'n8n-automation', params: { stackPrefix: 'flow' },
      requestId: crypto.randomUUID(), confirmOverrides: ['high_cost'] });
    await expect.poll(() => status(launched.change.id), { timeout: WAIT_TIME_MS }).toBe('succeeded');
    const [first] = await changes(env.id);
    expect(first!.plan_output).toContain('creates the logical database n8n and the database user n8n');
    expect(first!.plan_output).toContain('flow-db-password (flow-n8n reads it as DB_POSTGRESDB_PASSWORD)');
    // The image waits for the database: no deployment after the launch's change.
    expect((await harness.pool.query('SELECT 1 FROM deployments WHERE environment_id = $1', [env.id])).rowCount).toBe(0);
    expect(await pendingBlueprintSetups(harness.pool, { environmentId: env.id })).toHaveLength(1);
    // The setup was queued for the sweep when the change was applied (a job without data).
    expect((await harness.pool.query("SELECT data FROM pgboss.job WHERE name = 'blueprint-database-setup'")).rows)
      .toEqual(expect.arrayContaining([{ data: {} }]));

    await runBlueprintSetups(harness.pool, harness.boss, port);
    const followUp = (await changes(env.id))[1]!;
    expect(followUp.confirmed_at).not.toBeNull();
    await expect.poll(() => status(followUp.id), { timeout: WAIT_TIME_MS }).toBe('succeeded');
    // Activity says the person who launched the Blueprint started the follow-up change ("Started by you"),
    // not a made-up "local operator".
    expect((await harness.pool.query<{ actor: string }>(`SELECT actor FROM audit_log WHERE environment_id = $1
      AND action IN ('structural_plan_requested', 'structural_change_confirmed') AND details->>'changeId' = $2`, [env.id, followUp.id])).rows
      .map(row => row.actor)).toEqual(expect.arrayContaining(['you@example.com']));
    expect((await harness.pool.query(`SELECT 1 FROM audit_log WHERE environment_id = $1 AND actor = 'local operator'`, [env.id])).rowCount).toBe(0);

    expect(port.mutations.map(m => m.kind)).toEqual(['create_database', 'create_user']);
    expect(port.mutations[0]).toMatchObject({ kind: 'create_database', name: 'n8n' });
    expect(port.mutations[1]).toMatchObject({ kind: 'create_user', user: { name: 'n8n', type: 'BUILT_IN' } });
    const password = port.password('n8n')!;
    expect(password).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(port.written.get('flow-db-password')).toEqual([password]);
    expect(port.written.get('flow-encryption-key')![0]).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(port.written.get('flow-encryption-key')![0]).not.toBe(password);

    // The follow-up change mounted the secrets by version under their variables, with the plain variables.
    const plan = planned.get(followUp.id)!;
    const service = plan.find(resource => resource.spec.name === 'flow-n8n')!;
    expect((service.spec as { env: { name: string; value: string }[] }).env).toEqual(expect.arrayContaining([
      { name: 'N8N_PORT', value: '5678' }, { name: 'DB_TYPE', value: 'postgresdb' }, { name: 'DB_POSTGRESDB_HOST', value: '10.0.0.2' },
      { name: 'DB_POSTGRESDB_PORT', value: '5432' }, { name: 'DB_POSTGRESDB_DATABASE', value: 'n8n' }, { name: 'DB_POSTGRESDB_USER', value: 'n8n' },
      { name: 'DB_POSTGRESDB_SSL_ENABLED', value: 'true' }, { name: 'DB_POSTGRESDB_SSL_REJECT_UNAUTHORIZED', value: 'false' },
    ]));
    expect(plan.find(resource => resource.spec.name === 'flow-db-password')!.spec).toMatchObject({
      hasValue: true, version: '1', boundWorkloads: ['flow-n8n'], variables: { 'flow-n8n': 'DB_POSTGRESDB_PASSWORD' } });
    expect(plan.find(resource => resource.spec.name === 'flow-encryption-key')!.spec).toMatchObject({
      hasValue: true, version: '1', variables: { 'flow-n8n': 'N8N_ENCRYPTION_KEY' } });
    for (const row of await resources(env.id)) {
      expect(row.status).toBe('healthy');
      expect(row.applied_spec).toEqual(row.spec);
    }
    // The launch's image moved to the follow-up change and is deployed after it.
    expect((await changes(env.id))[0]!.github_deploy).toMatchObject({ ended: 'replaced' });
    expect((await harness.pool.query<{ image: string }>('SELECT image FROM deployments WHERE environment_id = $1', [env.id])).rows)
      .toEqual([{ image: expect.stringMatching(/^docker\.io\/n8nio\/n8n@sha256:/) }]);
    expect(await audits(env.id, 'blueprint_setup_completed')).toEqual([expect.objectContaining({
      launchId: launched.launchId, changeId: followUp.id, user: 'n8n', logicalDatabase: 'n8n',
      secrets: [{ name: 'flow-encryption-key', version: '1', variable: 'N8N_ENCRYPTION_KEY' },
        { name: 'flow-db-password', version: '1', variable: 'DB_POSTGRESDB_PASSWORD' }],
    })]);
    // Done: no launch waits, and another sweep asks Google nothing.
    expect(await pendingBlueprintSetups(harness.pool, { environmentId: env.id })).toEqual([]);
    const asked = port.mutations.length;
    await runBlueprintSetups(harness.pool, harness.boss, port);
    expect(port.mutations).toHaveLength(asked);
  });

  it('a run that stops halfway says what is missing; the next sets the password again and writes new versions that match', async () => {
    const env = await environment('umami');
    const launched = await store().launchBlueprint(env.id, { blueprintId: 'self-hosted-analytics', params: { stackPrefix: 'stats' },
      requestId: crypto.randomUUID(), confirmOverrides: ['high_cost'] });
    await expect.poll(() => status(launched.change.id), { timeout: WAIT_TIME_MS }).toBe('succeeded');
    port.mutations.length = 0;
    port.refuseNextWrite.add('stats-app-secret');
    await runBlueprintSetups(harness.pool, harness.boss, port);
    const [failure] = await audits(env.id, 'blueprint_setup_failed');
    expect(failure).toMatchObject({
      made: ['the logical database umami in stats-db', 'the database user umami and its password', 'a value in the secret stats-database-url'],
      missing: ['a value in the secret stats-app-secret', 'the change that connects stats-analytics to the database'],
      nextAttemptInMinutes: 1,
    });
    expect(failure!.errorMessage).toContain('Permission denied on the secret.');
    expect(await changes(env.id)).toHaveLength(1);
    // Nothing recorded as a value yet: the launch still waits, and a sweep before the minute is over waits too.
    expect(await pendingBlueprintSetups(harness.pool, { environmentId: env.id })).toHaveLength(1);
    await runBlueprintSetups(harness.pool, harness.boss, port);
    expect(port.mutations.map(m => m.kind)).toEqual(['create_database', 'create_user']);

    await runBlueprintSetups(harness.pool, harness.boss, port, { now: () => new Date(Date.now() + 61_000) });
    // The database and the user exist: nothing created twice, the password set again.
    expect(port.mutations.map(m => m.kind)).toEqual(['create_database', 'create_user', 'rotate_password']);
    const password = port.password('umami')!;
    const urls = port.written.get('stats-database-url')!;
    expect(urls).toHaveLength(2);
    expect(urls.at(-1)).toBe(`postgresql://umami:${password}@10.0.0.2:5432/umami?sslmode=require&uselibpqcompat=true`);
    expect(urls[0]).not.toContain(password);
    const followUp = (await changes(env.id))[1]!;
    await expect.poll(() => status(followUp.id), { timeout: WAIT_TIME_MS }).toBe('succeeded');
    const plan = planned.get(followUp.id)!;
    expect(plan.find(resource => resource.spec.name === 'stats-database-url')!.spec).toMatchObject({
      hasValue: true, version: '2', variables: { 'stats-analytics': 'DATABASE_URL' } });
    expect(plan.find(resource => resource.spec.name === 'stats-app-secret')!.spec).toMatchObject({
      hasValue: true, version: '1', variables: { 'stats-analytics': 'APP_SECRET' } });
    // Umami now deploys at launch too, once it is connected.
    expect((await harness.pool.query<{ image: string }>('SELECT image FROM deployments WHERE environment_id = $1', [env.id])).rows)
      .toEqual([{ image: expect.stringMatching(/^docker\.io\/umamisoftware\/umami@sha256:/) }]);
  });

  it('a Protected environment: approving the launch approves the follow-up change', async () => {
    const env = await environment('guarded', 'protected');
    const launched = await store().launchBlueprint(env.id, { blueprintId: 'web-app-postgres', params: { stackPrefix: 'shop' },
      requestId: crypto.randomUUID(), confirmOverrides: ['high_cost'] });
    await expect.poll(() => status(launched.change.id), { timeout: WAIT_TIME_MS }).toBe('awaiting_confirmation');
    await store().confirmChange(launched.change.id, await approvalOf(store(), launched.change.id, 'guarded'));
    await expect.poll(() => status(launched.change.id), { timeout: WAIT_TIME_MS }).toBe('succeeded');
    await runBlueprintSetups(harness.pool, harness.boss, port);
    const followUp = (await changes(env.id))[1]!;
    await expect.poll(() => status(followUp.id), { timeout: WAIT_TIME_MS }).toBe('succeeded');
    const url = port.written.get('shop-database-url')!.at(-1)!;
    expect(url).toBe(`postgresql://app:${port.password('app')}@10.0.0.2:5432/app?sslmode=require`);
    const plan = planned.get(followUp.id)!;
    // The configuration secret stays empty (so the service does not get it yet), as before; only DATABASE_URL is filled.
    expect(plan.find(resource => resource.spec.name === 'shop-config')!.spec).toMatchObject({ hasValue: false });
    expect(plan.find(resource => resource.spec.name === 'shop-database-url')!.spec).toMatchObject({
      hasValue: true, variables: { 'shop-web': 'DATABASE_URL' } });
  });

  it('a stopped database: nothing is created, Activity says to start it', async () => {
    const env = await environment('stopped');
    const launched = await store().launchBlueprint(env.id, { blueprintId: 'internal-admin-tool', params: { stackPrefix: 'ops' },
      requestId: crypto.randomUUID(), confirmOverrides: ['high_cost'] });
    await expect.poll(() => status(launched.change.id), { timeout: WAIT_TIME_MS }).toBe('succeeded');
    const stopped = new class extends RecordingDatabaseAdmin {
      override async details(t: DatabaseTarget) { return { ...await super.details(t), state: 'STOPPED' }; }
    }();
    await runBlueprintSetups(harness.pool, harness.boss, stopped);
    expect(stopped.mutations).toEqual([]);
    expect(stopped.written.size).toBe(0);
    expect((await audits(env.id, 'blueprint_setup_failed'))[0]!.errorMessage)
      .toMatch(/^The database setup of ops-admin stopped: The database ops-db is not running \(Cloud SQL says STOPPED\)\. Start it/);
  });

  it('a launch made before Blueprints set up their database is never set up', async () => {
    const env = await environment('older');
    const launched = await store().launchBlueprint(env.id, { blueprintId: 'web-app-postgres', params: { stackPrefix: 'old' },
      requestId: crypto.randomUUID(), confirmOverrides: ['high_cost'] });
    // As an older version launched it: no DATABASE_URL secret among its resources.
    await harness.pool.query(`DELETE FROM blueprint_launch_resources WHERE launch_id = $1 AND resource_key = 'database-url'`, [launched.launchId]);
    await expect.poll(() => status(launched.change.id), { timeout: WAIT_TIME_MS }).toBe('succeeded');
    expect(await pendingBlueprintSetups(harness.pool, { environmentId: env.id })).toEqual([]);
  });

  it('no generated value is stored, queued, audited, logged or handed to OpenTofu anywhere', async () => {
    const values = port.values();
    expect(values.length).toBeGreaterThan(5);
    const { rows: tables } = await harness.pool.query<{ schema: string; name: string }>(`SELECT table_schema AS schema, table_name AS name
      FROM information_schema.tables WHERE table_schema IN ('public', 'pgboss') AND table_type = 'BASE TABLE'`);
    const stored: string[] = [];
    for (const { schema, name } of tables) {
      const { rows } = await harness.pool.query(`SELECT row_to_json(t)::text AS row FROM "${schema}"."${name}" t`);
      stored.push(...rows.map(row => row.row as string));
    }
    expect(stored.length).toBeGreaterThan(100);
    const everything = [...stored, ...logged, JSON.stringify([...planned.values()])].join('\n');
    for (const value of values) expect(everything.includes(value), 'a generated value was found').toBe(false);
    // The catalogue and the launch's resources hold no value either.
    expect(JSON.stringify(getBlueprintDefinition('n8n-automation'))).not.toMatch(/[A-Za-z0-9_-]{43}/);
    expect(JSON.stringify(expandBlueprint('n8n-automation', { stackPrefix: 'x' }, crypto.randomUUID()))).not.toContain('postgresql://');
  });
});
