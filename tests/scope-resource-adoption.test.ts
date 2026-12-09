import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import type { AdoptionDependency } from '../packages/core/src/resource-adoption';
import {
  applications, DEFAULT_ORGANIZATION_ID, dependenciesForReader, resourceAdoption,
} from '../packages/db/src/index';
import { createHarness } from './harness';

const org = DEFAULT_ORGANIZATION_ID;
const VISIBLE_PROJECT = 'example-radopt-visible';
const HIDDEN_PROJECT = 'example-radopt-hidden';
const MIXED_PROJECT = 'example-radopt-mixed';
const REGION = 'us-central1';

let harness: Awaited<ReturnType<typeof createHarness>>;
let visibleTarget: string;
let hiddenTarget: string;
let visibleEnvId: string;
let hiddenEnvId: string;
let hiddenExternalId: string;
let hiddenManagedId: string;
let hiddenChangeId: string;
let visibleSecretId: string;

beforeAll(async () => {
  harness = await createHarness();
  visibleTarget = (await harness.targets.register({ projectId: VISIBLE_PROJECT, displayName: 'Visible', defaultRegion: REGION })).id;
  hiddenTarget = (await harness.targets.register({ projectId: HIDDEN_PROJECT, displayName: 'Hidden', defaultRegion: REGION })).id;
  const appStore = applications(harness.pool, org);
  const app = await appStore.createApplication({ name: `AdoptScope-${randomUUID().slice(0, 6)}` });
  visibleEnvId = (await appStore.createEnvironment(app.id, { name: 'visible-env', cloudTargetId: visibleTarget, protectionTier: 'standard' })).id;
  hiddenEnvId = (await appStore.createEnvironment(app.id, { name: 'hidden-env', cloudTargetId: hiddenTarget, protectionTier: 'standard' })).id;

  const { rows: [visSec] } = await harness.pool.query<{ id: string }>(
    `INSERT INTO external_resources (organization_id, cloud_target_id, resource_type, native_name, region)
     VALUES ($1, $2, 'secret', 'visible-sec', 'global') RETURNING id`,
    [org, visibleTarget],
  );
  visibleSecretId = visSec.id;

  const { rows: [hidExt] } = await harness.pool.query<{ id: string }>(
    `INSERT INTO external_resources (organization_id, cloud_target_id, resource_type, native_name, region)
     VALUES ($1, $2, 'service', 'hidden-svc', $3) RETURNING id`,
    [org, hiddenTarget, REGION],
  );
  hiddenExternalId = hidExt.id;

  const { rows: [hidMr] } = await harness.pool.query<{ id: string }>(
    `INSERT INTO managed_resources (organization_id, environment_id, resource_type, compute_driver, name, spec, status, adoption)
     VALUES ($1, $2, 'service', 'cloud_run', 'hidden-managed-svc', '{}'::jsonb, 'healthy', $3::jsonb) RETURNING id`,
    [org, hiddenEnvId, JSON.stringify({ identity: { projectId: HIDDEN_PROJECT, region: REGION, nativeName: 'hidden-managed-svc' } })],
  );
  hiddenManagedId = hidMr.id;

  hiddenChangeId = randomUUID();
  await harness.pool.query(
    `INSERT INTO resource_ownership_changes
       (id, organization_id, environment_id, cloud_target_id, actor, request_id, request_digest, action, status,
        project_id, region, native_name, managed_resource_id)
     VALUES ($1, $2, $3, $4, 'owner@example.com', $5, 'digest-hid', 'adopt', 'planning', $6, $7, 'hidden-svc', $8)`,
    [hiddenChangeId, org, hiddenEnvId, hiddenTarget, randomUUID(), HIDDEN_PROJECT, REGION, randomUUID()],
  );
}, 30_000);

afterAll(async () => {
  await harness?.close();
}, 30_000);

describe('resourceAdoption second-layer hidden-target enforcement', () => {
  test('read, list, adopt, claim, release and transition all reject hidden-project targets with 404', async () => {
    const restricted = resourceAdoption(harness.pool, harness.boss, {
      organizationId: org,
      actor: 'restricted@example.com',
      hiddenCloudTargetIds: [hiddenTarget],
    });

    await expect(restricted.read(hiddenChangeId)).rejects.toMatchObject({ status: 404 });
    await expect(restricted.list(hiddenEnvId)).rejects.toMatchObject({ status: 404 });
    await expect(restricted.adopt(hiddenExternalId, randomUUID(), hiddenEnvId)).rejects.toMatchObject({ status: 404 });
    await expect(restricted.claim(hiddenExternalId, randomUUID(), hiddenEnvId, 'hidden-svc')).rejects.toMatchObject({ status: 404 });
    await expect(restricted.release(hiddenManagedId, randomUUID())).rejects.toMatchObject({ status: 404 });
    await expect(restricted.transition(hiddenChangeId, 'cancel')).rejects.toMatchObject({ status: 404 });

    // An idempotent replay by the same actor after the project becomes hidden is also refused.
    const replayRequestId = randomUUID();
    const sameActorHidden = resourceAdoption(harness.pool, harness.boss, {
      organizationId: org,
      actor: 'owner@example.com',
      hiddenCloudTargetIds: [hiddenTarget],
    });
    const { rows: [existing] } = await harness.pool.query<{ request_id: string }>(
      `SELECT request_id FROM resource_ownership_changes WHERE id = $1`,
      [hiddenChangeId],
    );
    await expect(sameActorHidden.adopt(hiddenExternalId, existing.request_id, hiddenEnvId)).rejects.toMatchObject({ status: 404 });
    // Even if a visible external resource is aimed at a hidden environment, readOwnershipEnvironment refuses it with 404.
    const { rows: [visExt] } = await harness.pool.query<{ id: string }>(
      `INSERT INTO external_resources (organization_id, cloud_target_id, resource_type, native_name, region)
       VALUES ($1, $2, 'service', 'vis-svc-to-hidden-env', $3) RETURNING id`,
      [org, visibleTarget, REGION],
    );
    await expect(restricted.adopt(visExt.id, replayRequestId, hiddenEnvId)).rejects.toMatchObject({ status: 404 });

    // An account with full reach still reads the change and lists the environment.
    const full = resourceAdoption(harness.pool, harness.boss, { organizationId: org, actor: 'owner@example.com' });
    expect((await full.read(hiddenChangeId)).id).toBe(hiddenChangeId);
    expect((await full.list(hiddenEnvId)).map(c => c.id)).toContain(hiddenChangeId);
    expect(await restricted.list(visibleEnvId)).toEqual([]);
  });

  test('releasing anything of a hidden project is "not found", whatever kind it is: it does not get as far as saying what the resource is', async () => {
    const restricted = resourceAdoption(harness.pool, harness.boss, {
      organizationId: org, actor: 'restricted@example.com', hiddenCloudTargetIds: [hiddenTarget],
    });
    const managed = async (environmentId: string, type: string) => (await harness.pool.query<{ id: string }>(
      `INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, spec, status)
       VALUES ($1, $2, $3, $4, '{}'::jsonb, 'healthy') RETURNING id`,
      [org, environmentId, type, `rel-${type}-${randomUUID().slice(0, 6)}`])).rows[0]!.id;
    const nothing = await restricted.release(randomUUID(), randomUUID()).catch(error => error);
    expect(nothing).toMatchObject({ status: 404, message: 'Resource not found.' });
    // A bucket, a job, a secret, a database, and a Service that was never adopted.
    for (const type of ['bucket', 'job', 'secret', 'database', 'service']) {
      const hiddenOne = await restricted.release(await managed(hiddenEnvId, type), randomUUID()).catch(error => error);
      expect({ type, status: hiddenOne.status, message: hiddenOne.message }).toEqual({ type, status: 404, message: nothing.message });
      // The same resource in a project the account reaches is refused for what it is. So the
      // answer above is about reach, and it is the one that tells nothing.
      const reachable = await restricted.release(await managed(visibleEnvId, type), randomUUID()).catch(error => error);
      expect({ type, status: reachable.status }).toEqual({ type, status: 409 });
    }
  });

  test('adopting into an Environment of a hidden project takes no lock under the name of that project', async () => {
    const { rows: [service] } = await harness.pool.query<{ id: string }>(
      `INSERT INTO external_resources (organization_id, cloud_target_id, resource_type, native_name, region)
       VALUES ($1, $2, 'service', $3, $4) RETURNING id`, [org, visibleTarget, `lock-svc-${randomUUID().slice(0, 6)}`, REGION]);
    // Every statement of the store's own connections, with its values.
    const statements: string[] = [];
    const patched = new Set<{ query: unknown }>();
    const connect = harness.pool.connect.bind(harness.pool) as (...args: unknown[]) => Promise<import('pg').PoolClient>;
    const spy = vi.spyOn(harness.pool, 'connect').mockImplementation((async (...given: unknown[]) => {
      // The pool's own one-statement calls connect with a callback: those are left as they are.
      if (given.length) return connect(...given);
      const client = await connect();
      if (!patched.has(client)) {
        const query = client.query.bind(client) as (...args: unknown[]) => unknown;
        (client as { query: unknown }).query = (...args: unknown[]) => {
          statements.push(`${typeof args[0] === 'string' ? args[0] : ''} ${JSON.stringify(args[1] ?? [])}`);
          return query(...args);
        };
        patched.add(client);
      }
      return client;
    }) as never);
    const locksOnHidden = () => statements.filter(statement => statement.includes('pg_advisory') && statement.includes(HIDDEN_PROJECT));
    try {
      const restricted = resourceAdoption(harness.pool, harness.boss, {
        organizationId: org, actor: 'restricted@example.com', hiddenCloudTargetIds: [hiddenTarget],
      });
      await expect(restricted.adopt(service!.id, randomUUID(), hiddenEnvId)).rejects.toMatchObject({ status: 404 });
      expect(statements.length).toBeGreaterThan(0);
      expect(locksOnHidden()).toEqual([]);

      // An account that reaches the project gets as far as the lock (and is then told the
      // Environment is of another project). So the lock is there to be taken, and was not.
      const full = resourceAdoption(harness.pool, harness.boss, { organizationId: org, actor: 'owner@example.com' });
      await expect(full.adopt(service!.id, randomUUID(), hiddenEnvId)).rejects.toMatchObject({ status: 409 });
      expect(locksOnHidden()).toHaveLength(1);
    } finally {
      spy.mockRestore();
      for (const client of patched) delete (client as { query?: unknown }).query;
    }
  });
});

describe('dependenciesForReader hidden and deleted inventory handling', () => {
  test('strips externalResourceId and marks unread when a legacy dependency points to a deleted external_resources row under a project number', async () => {
    const deletedId = randomUUID();
    const deps: AdoptionDependency[] = [
      {
        resourceType: 'secret',
        nativeName: 'projects/123456789012/secrets/deleted-sec',
        resolution: 'resolved',
        externalResourceId: deletedId,
        consoleUrl: 'https://console.cloud.google.com/',
      },
      {
        resourceType: 'secret',
        nativeName: `projects/${VISIBLE_PROJECT}/secrets/visible-sec`,
        resolution: 'resolved',
        externalResourceId: visibleSecretId,
        consoleUrl: 'https://console.cloud.google.com/',
      },
    ];

    const filtered = await dependenciesForReader(harness.pool, org, [hiddenTarget], deps);
    expect(filtered[0]).toEqual({
      resourceType: 'secret',
      nativeName: 'projects/123456789012/secrets/deleted-sec',
      resolution: 'unread',
      consoleUrl: 'https://console.cloud.google.com/',
    });
    expect(filtered[1]).toEqual(deps[1]);
  });

  const dependency = (nativeName: string, extra: Partial<AdoptionDependency> = {}): AdoptionDependency => ({
    resourceType: nativeName.includes(':') ? 'database' : 'secret', nativeName, resolution: 'resolved',
    consoleUrl: 'https://console.cloud.google.com/', ...extra,
  } as AdoptionDependency);

  test('what Google answered about a dependency is read only when its project is proven reachable: a project number, a hidden project and an unknown project read "unread"', async () => {
    const unproven = [
      // Named by project number: Soldeck stores no project numbers, so it cannot tell whose project this is.
      dependency('projects/123456789012/secrets/api-key'),
      dependency('projects/123456789012/secrets/gone', { resolution: 'missing' }),
      dependency('123456789012:us-central1:orders'),
      // Named by the ID of a project this account cannot reach, with and without a stored id.
      dependency(`projects/${HIDDEN_PROJECT}/secrets/hidden-key`),
      dependency(`projects/${HIDDEN_PROJECT}/secrets/hidden-key`, { resolution: 'missing' }),
      dependency(`${HIDDEN_PROJECT}:us-central1:hidden-db`, { externalResourceId: hiddenExternalId }),
      // A project Soldeck does not store, and a name with no project in it.
      dependency('projects/example-radopt-nowhere/secrets/other'),
      dependency('just-a-name'),
    ];
    const read = await dependenciesForReader(harness.pool, org, [hiddenTarget], unproven);
    expect(read).toEqual(unproven.map(({ externalResourceId: _id, ...rest }) => ({ ...rest, resolution: 'unread' })));
    expect(JSON.stringify(read)).not.toContain(hiddenExternalId);

    // An account that reaches every stored project reads them as stored.
    expect(await dependenciesForReader(harness.pool, org, [], unproven)).toBe(unproven);
  });

  test('a dependency in a reachable project keeps the answer Google gave when its inventory row is gone or its id is written in upper case', async () => {
    const gone = randomUUID();
    const stored = [
      // The inventory row was deleted since: the answer is kept, the id that leads nowhere is not.
      dependency(`projects/${VISIBLE_PROJECT}/secrets/visible-sec`, { externalResourceId: gone }),
      // The id in upper case is the same row.
      dependency(`projects/${VISIBLE_PROJECT}/secrets/visible-sec`, { externalResourceId: visibleSecretId.toUpperCase() }),
      // No id at all: Google said the secret does not exist, in a project this account reaches.
      dependency(`projects/${VISIBLE_PROJECT}/secrets/absent`, { resolution: 'missing' }),
      dependency(`${VISIBLE_PROJECT}:us-central1:orders`),
      // A stored id of a reachable row proves the dependency even when the name gives a project number.
      dependency('projects/123456789012/secrets/visible-sec', { externalResourceId: visibleSecretId }),
    ];
    const read = await dependenciesForReader(harness.pool, org, [hiddenTarget], stored);
    const { externalResourceId: _gone, ...withoutId } = stored[0]!;
    expect(read).toEqual([withoutId, stored[1], stored[2], stored[3], stored[4]]);
    expect(read.map(item => item.resolution)).toEqual(['resolved', 'resolved', 'missing', 'resolved', 'resolved']);
  });

  test('a project with one visible target and one hidden target (bool_and) stays visible', async () => {
    const activeMixed = (await harness.targets.register({ projectId: MIXED_PROJECT, displayName: 'Mixed Active', defaultRegion: REGION })).id;
    const { rows: [oldMixed] } = await harness.pool.query<{ id: string }>(
      `INSERT INTO cloud_targets (organization_id, project_id, display_name, default_region, disconnected_at)
       VALUES ($1, $2, 'Mixed Old', $3, clock_timestamp()) RETURNING id`,
      [org, MIXED_PROJECT, REGION],
    );
    const { rows: [mixedSec] } = await harness.pool.query<{ id: string }>(
      `INSERT INTO external_resources (organization_id, cloud_target_id, resource_type, native_name, region)
       VALUES ($1, $2, 'secret', 'mixed-sec', 'global') RETURNING id`,
      [org, activeMixed],
    );
    const dep: AdoptionDependency = {
      resourceType: 'secret',
      nativeName: `projects/${MIXED_PROJECT}/secrets/mixed-sec`,
      resolution: 'resolved',
      externalResourceId: mixedSec.id,
      consoleUrl: 'https://console.cloud.google.com/',
    };
    const filtered = await dependenciesForReader(harness.pool, org, [oldMixed.id], [dep]);
    expect(filtered[0]).toEqual(dep);
  });
});
