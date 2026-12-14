/**
 * A Cloud Run service can use a secret or a database of another project. When that project is
 * stored in Soldeck but hidden from the account that reads the ownership preview, the dependency
 * must read exactly like one Soldeck does not know: its name as Cloud Run gives it, no Soldeck id,
 * and no word about what Google answered to another account.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { FakeResourceAdoptionAdapter } from '../apps/worker/src/fakes/resource-adoption-adapter';
import { runResourceAdoptionWorker } from '../apps/worker/src/resource-adoption-worker';
import type { AdoptionDependency, OwnershipChange, OwnershipChangeStatus } from '../packages/core/src/resource-adoption';
import { adoptionSummaryForReader, applications, DEFAULT_ORGANIZATION_ID, managedResources, resourceAdoption } from '../packages/db/src/index';
import { createHarness } from './harness';

const org = DEFAULT_ORGANIZATION_ID;
const VISIBLE_PROJECT = 'example-adopt-visible';
const HIDDEN_PROJECT = 'example-adopt-hidden';
const UNKNOWN_PROJECT = 'example-adopt-unknown';
const REGION = 'us-central1';
const CONSOLE = 'https://console.cloud.google.com/';

const dependency = (resourceType: 'secret' | 'database', nativeName: string, resolution: AdoptionDependency['resolution']): AdoptionDependency =>
  ({ resourceType, nativeName, resolution, consoleUrl: CONSOLE });

/** What Cloud Run and Google answered to the account the worker ran as (one that reaches every project). */
const liveDependencies = (): AdoptionDependency[] => [
  dependency('secret', `projects/${HIDDEN_PROJECT}/secrets/db-password`, 'resolved'),
  dependency('database', `${HIDDEN_PROJECT}:${REGION}:orders`, 'missing'),
  dependency('secret', `projects/${VISIBLE_PROJECT}/secrets/api-key`, 'resolved'),
  dependency('database', `${VISIBLE_PROJECT}:${REGION}:main`, 'unread'),
  dependency('secret', `projects/${UNKNOWN_PROJECT}/secrets/elsewhere`, 'resolved'),
  // The hidden project has a secret with the same name as one in the project of the change.
  dependency('secret', `projects/${HIDDEN_PROJECT}/secrets/api-key`, 'resolved'),
];

class DependencyAdapter extends FakeResourceAdoptionAdapter {
  override async plan(change: OwnershipChange) {
    const planned = await super.plan(change);
    if (change.action === 'adopt') planned.preview.dependencies.push(...liveDependencies());
    return planned;
  }
}

let harness: Awaited<ReturnType<typeof createHarness>>;
let visibleTarget: string;
let hiddenTarget: string;
const inventory: Record<'hiddenSecret' | 'hiddenDatabase' | 'visibleSecret' | 'visibleDatabase', string> = {
  hiddenSecret: '', hiddenDatabase: '', visibleSecret: '', visibleDatabase: '',
};
const HIDDEN_NAMESAKE = '00000000-0000-4000-8000-000000000001';

async function external(targetId: string, type: string, name: string, region: string, id: string = randomUUID()) {
  const { rows: [row] } = await harness.pool.query<{ id: string }>(`INSERT INTO external_resources
    (id, organization_id, cloud_target_id, resource_type, native_name, region) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`, [id, org, targetId, type, name, region]);
  return row.id;
}

beforeAll(async () => {
  harness = await createHarness();
  visibleTarget = (await harness.targets.register({ projectId: VISIBLE_PROJECT, displayName: 'Visible', defaultRegion: REGION })).id;
  hiddenTarget = (await harness.targets.register({ projectId: HIDDEN_PROJECT, displayName: 'Hidden', defaultRegion: REGION })).id;
  inventory.hiddenSecret = await external(hiddenTarget, 'secret', 'db-password', 'global');
  inventory.hiddenDatabase = await external(hiddenTarget, 'database', 'orders', REGION);
  inventory.visibleSecret = await external(visibleTarget, 'secret', 'api-key', 'global');
  inventory.visibleDatabase = await external(visibleTarget, 'database', 'main', REGION);
  // The same name exists in the hidden project too, with the id a lookup by name alone would find first.
  await external(hiddenTarget, 'secret', 'api-key', 'global', '00000000-0000-4000-8000-000000000001');
  await runResourceAdoptionWorker(harness.pool, harness.boss, new DependencyAdapter());
}, 30_000);
afterAll(async () => { await harness?.close(); }, 20_000);

const everything = { organizationId: org, actor: 'owner@example.com' } as const;
const restricted = () => ({ organizationId: org, actor: 'restricted@example.com', hiddenCloudTargetIds: [hiddenTarget] }) as const;

async function setup(name: string, account: { organizationId: string; actor: string; hiddenCloudTargetIds?: readonly string[] }) {
  const app = applications(harness.pool, org);
  const application = await app.createApplication({ name: 'App ' + name });
  const environment = await app.createEnvironment(application.id, { name, protectionTier: 'standard', cloudTargetId: visibleTarget });
  const service = resourceAdoption(harness.pool, harness.boss, account);
  const serviceId = await external(visibleTarget, 'service', name, REGION);
  async function wait(id: string, status: OwnershipChangeStatus) {
    await expect.poll(async () => (await service.read(id)).status, { timeout: 10_000 }).toBe(status);
    return service.read(id);
  }
  return { environment, serviceId, service, wait };
}

const byName = (dependencies: AdoptionDependency[] | undefined) =>
  Object.fromEntries((dependencies ?? []).map(entry => [entry.nativeName, entry]));

/** A dependency in a project Soldeck does not know and Google was not asked about. */
const unknown = (resourceType: 'secret' | 'database', nativeName: string) => ({ resourceType, nativeName, resolution: 'unread', consoleUrl: CONSOLE });

const hiddenRows = () => harness.pool.query(
  `SELECT id, resource_type, native_name, region, metadata, last_synced_at::text FROM external_resources WHERE cloud_target_id = $1 ORDER BY id`, [hiddenTarget])
  .then(result => result.rows);

it('the worker stores an inventory id only for a resource in the project of the change', async () => {
  const subject = await setup('stored-preview', everything);
  const change = await subject.service.adopt(subject.serviceId, randomUUID(), subject.environment.id);
  await subject.wait(change.id, 'awaiting_confirmation');
  const { rows: [row] } = await harness.pool.query<{ preview: { dependencies: AdoptionDependency[] } }>(
    'SELECT preview FROM resource_ownership_changes WHERE id = $1', [change.id]);
  const stored = byName(row.preview.dependencies);

  expect(stored[`projects/${VISIBLE_PROJECT}/secrets/api-key`]).toMatchObject({ externalResourceId: inventory.visibleSecret, resolution: 'resolved' });
  expect(stored[`${VISIBLE_PROJECT}:${REGION}:main`]).toMatchObject({ externalResourceId: inventory.visibleDatabase, resolution: 'resolved' });
  for (const name of [`projects/${HIDDEN_PROJECT}/secrets/db-password`, `${HIDDEN_PROJECT}:${REGION}:orders`, `projects/${UNKNOWN_PROJECT}/secrets/elsewhere`,
    `projects/${HIDDEN_PROJECT}/secrets/api-key`]) {
    expect(stored[name], name).not.toHaveProperty('externalResourceId');
  }
  // Nothing of the hidden project's inventory is anywhere in the stored preview.
  expect(JSON.stringify(row.preview)).not.toContain(inventory.hiddenSecret);
  expect(JSON.stringify(row.preview)).not.toContain(inventory.hiddenDatabase);
  expect(JSON.stringify(row.preview)).not.toContain(HIDDEN_NAMESAKE);
}, 30_000);

it('a dependency in a hidden project reads exactly like one Soldeck does not know, in every answer', async () => {
  const subject = await setup('restricted-preview', restricted());
  const requestId = randomUUID();
  const change = await subject.service.adopt(subject.serviceId, requestId, subject.environment.id);
  const planned = await subject.wait(change.id, 'awaiting_confirmation');

  const expected = {
    [`projects/${HIDDEN_PROJECT}/secrets/db-password`]: unknown('secret', `projects/${HIDDEN_PROJECT}/secrets/db-password`),
    [`${HIDDEN_PROJECT}:${REGION}:orders`]: unknown('database', `${HIDDEN_PROJECT}:${REGION}:orders`),
    [`projects/${HIDDEN_PROJECT}/secrets/api-key`]: unknown('secret', `projects/${HIDDEN_PROJECT}/secrets/api-key`),
    // What the account reaches is unchanged.
    [`projects/${VISIBLE_PROJECT}/secrets/api-key`]: { ...unknown('secret', `projects/${VISIBLE_PROJECT}/secrets/api-key`), resolution: 'resolved', externalResourceId: inventory.visibleSecret },
    [`${VISIBLE_PROJECT}:${REGION}:main`]: { ...unknown('database', `${VISIBLE_PROJECT}:${REGION}:main`), resolution: 'resolved', externalResourceId: inventory.visibleDatabase },
    // A project Soldeck does not store cannot be shown to be within this account's reach, so Google's
    // answer to the account that adopted the service is not passed on.
    [`projects/${UNKNOWN_PROJECT}/secrets/elsewhere`]: unknown('secret', `projects/${UNKNOWN_PROJECT}/secrets/elsewhere`),
  };
  const answers: Record<string, OwnershipChange> = {
    read: planned,
    list: (await subject.service.list(subject.environment.id)).find(entry => entry.id === change.id)!,
    'the same request sent again': await subject.service.adopt(subject.serviceId, requestId, subject.environment.id),
  };
  answers.confirm = await subject.service.transition(change.id, 'confirm', { previewDigest: planned.previewDigest! });
  answers['read after it succeeded'] = await subject.wait(change.id, 'succeeded');
  for (const [where, answer] of Object.entries(answers)) {
    expect(byName(answer.preview?.dependencies), where).toEqual(expected);
    expect(JSON.stringify(answer), where).not.toContain(inventory.hiddenSecret);
    expect(JSON.stringify(answer), where).not.toContain(inventory.hiddenDatabase);
  }

  // An account that reaches both projects reads the same change as Google answered it.
  const full = byName((await resourceAdoption(harness.pool, harness.boss, everything).read(change.id)).preview?.dependencies);
  expect(full[`projects/${HIDDEN_PROJECT}/secrets/db-password`]).toEqual(dependency('secret', `projects/${HIDDEN_PROJECT}/secrets/db-password`, 'resolved'));
  expect(full[`${HIDDEN_PROJECT}:${REGION}:orders`]).toEqual(dependency('database', `${HIDDEN_PROJECT}:${REGION}:orders`, 'missing'));
}, 40_000);

it('a preview stored with the id of a hidden resource (as older versions did) is read without it', async () => {
  const subject = await setup('older-preview', restricted());
  const change = await subject.service.adopt(subject.serviceId, randomUUID(), subject.environment.id);
  await subject.wait(change.id, 'awaiting_confirmation');
  // An older worker looked the dependency up across every stored project and stored what it found.
  // The id is also stored under a name that does not say which project it is in.
  await harness.pool.query(`UPDATE resource_ownership_changes SET preview = jsonb_set(preview, '{dependencies}', $2::jsonb) WHERE id = $1`, [change.id, JSON.stringify([
    { ...dependency('secret', `projects/${HIDDEN_PROJECT}/secrets/db-password`, 'resolved'), externalResourceId: inventory.hiddenSecret },
    { ...dependency('secret', 'projects/123456789012/secrets/db-password', 'resolved'), externalResourceId: inventory.hiddenSecret },
    { ...dependency('secret', `projects/${VISIBLE_PROJECT}/secrets/api-key`, 'resolved'), externalResourceId: inventory.visibleSecret },
  ])]);

  const read = await subject.service.read(change.id);
  expect(read.preview?.dependencies).toEqual([
    unknown('secret', `projects/${HIDDEN_PROJECT}/secrets/db-password`),
    unknown('secret', 'projects/123456789012/secrets/db-password'),
    { ...dependency('secret', `projects/${VISIBLE_PROJECT}/secrets/api-key`, 'resolved'), externalResourceId: inventory.visibleSecret },
  ]);
  expect(JSON.stringify(read)).not.toContain(inventory.hiddenSecret);
  // The account that reaches the project still gets what is stored.
  const full = await resourceAdoption(harness.pool, harness.boss, everything).read(change.id);
  expect(full.preview?.dependencies[0]).toMatchObject({ externalResourceId: inventory.hiddenSecret, resolution: 'resolved' });
}, 30_000);

it('approving and executing links and changes nothing in the hidden project', async () => {
  const before = await hiddenRows();
  const subject = await setup('executed', restricted());
  const change = await subject.service.adopt(subject.serviceId, randomUUID(), subject.environment.id);
  const planned = await subject.wait(change.id, 'awaiting_confirmation');
  await subject.service.transition(change.id, 'confirm', { previewDigest: planned.previewDigest! });
  await subject.wait(change.id, 'succeeded');

  // The hidden project's inventory is exactly as it was.
  expect(await hiddenRows()).toEqual(before);
  // What is kept with the adopted service names each dependency as Cloud Run does and holds no id of another row.
  const { rows: [managed] } = await harness.pool.query<{ adoption: { dependencies: AdoptionDependency[] }; spec: unknown }>(
    'SELECT adoption, spec FROM managed_resources WHERE id = $1', [change.managedResourceId]);
  expect(managed.adoption.dependencies.map(entry => entry.nativeName).sort()).toEqual(liveDependencies().map(entry => entry.nativeName).sort());
  for (const entry of managed.adoption.dependencies) expect(entry).not.toHaveProperty('externalResourceId');
  for (const id of Object.values(inventory)) expect(JSON.stringify(managed)).not.toContain(id);
  // No row anywhere else points at the hidden project's resources because of this change.
  const { rows: [counts] } = await harness.pool.query<{ rows: string }>(
    `SELECT count(*) AS rows FROM managed_resources mr JOIN environments e ON (e.organization_id, e.id) = (mr.organization_id, mr.environment_id)
     WHERE e.cloud_target_id = $1`, [hiddenTarget]);
  expect(counts.rows).toBe('0');
}, 40_000);

it('the summary kept with an adopted service is read the same way, also one an older version stored with an id', async () => {
  const subject = await setup('kept-summary', everything);
  const change = await subject.service.adopt(subject.serviceId, randomUUID(), subject.environment.id);
  const planned = await subject.wait(change.id, 'awaiting_confirmation');
  await subject.service.transition(change.id, 'confirm', { previewDigest: planned.previewDigest! });
  const done = await subject.wait(change.id, 'succeeded');
  // An older version kept the inventory id with the summary, and the summary keeps what Google
  // answered to the account that adopted the service.
  const stored = [
    { ...dependency('secret', `projects/${HIDDEN_PROJECT}/secrets/db-password`, 'resolved'), externalResourceId: inventory.hiddenSecret },
    { ...dependency('secret', 'projects/123456789012/secrets/db-password', 'resolved'), externalResourceId: inventory.hiddenSecret },
    dependency('database', `${HIDDEN_PROJECT}:${REGION}:orders`, 'missing'),
    { ...dependency('secret', `projects/${VISIBLE_PROJECT}/secrets/api-key`, 'resolved'), externalResourceId: inventory.visibleSecret },
    dependency('secret', `projects/${UNKNOWN_PROJECT}/secrets/elsewhere`, 'resolved'),
  ];
  await harness.pool.query(`UPDATE managed_resources SET adoption = jsonb_set(adoption, '{dependencies}', $2::jsonb) WHERE id = $1`,
    [done.managedResourceId, JSON.stringify(stored)]);

  // The list of an Environment's resources, as the account that cannot reach the other project reads it.
  const listed = await managedResources(harness.pool, harness.boss, restricted()).listForEnvironment(subject.environment.id);
  const adopted = listed.find(resource => resource.id === done.managedResourceId);
  expect(adopted?.adoption?.dependencies).toEqual([
    unknown('secret', `projects/${HIDDEN_PROJECT}/secrets/db-password`),
    unknown('secret', 'projects/123456789012/secrets/db-password'),
    unknown('database', `${HIDDEN_PROJECT}:${REGION}:orders`),
    stored[3],
    unknown('secret', `projects/${UNKNOWN_PROJECT}/secrets/elsewhere`),
  ]);
  expect(JSON.stringify(listed)).not.toContain(inventory.hiddenSecret);
  // The rest of the summary is untouched.
  expect(adopted?.adoption?.identity).toMatchObject({ nativeName: 'kept-summary' });

  // The same rule through the one function every reader of a summary uses (the service page too).
  const summary = { identity: adopted!.adoption!.identity, dependencies: stored };
  expect((await adoptionSummaryForReader(harness.pool, org, [hiddenTarget], summary)).dependencies).toEqual(adopted?.adoption?.dependencies);
  expect(await adoptionSummaryForReader(harness.pool, org, [], summary)).toBe(summary);
  expect(await adoptionSummaryForReader(harness.pool, org, [hiddenTarget], null)).toBeNull();

  // The account that reaches every project gets what is stored.
  const full = await managedResources(harness.pool, harness.boss, everything).listForEnvironment(subject.environment.id);
  expect(full.find(resource => resource.id === done.managedResourceId)?.adoption?.dependencies).toEqual(stored);
}, 40_000);

it('every place that returns the summary kept with an adopted service passes it through the reader', async () => {
  const { readFileSync } = await import('node:fs');
  // The two places that select the `adoption` column to hand it on: the resource list and the service page.
  for (const file of ['packages/db/src/managed-resources.ts', 'apps/web/src/app/services/[origin]/[id]/page.tsx']) {
    expect(readFileSync(file, 'utf8'), file).toContain('adoptionSummaryForReader(');
  }
});
