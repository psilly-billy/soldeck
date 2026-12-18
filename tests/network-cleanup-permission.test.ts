/**
 * `compute.networks.removePeering`: Soldeck removes the private service connection of an
 * environment's network after it deletes the last database it created there. The permission is
 * asked about in advance, belongs to no capability, and gates the controls that reach that cleanup.
 * An answer cached before the permission was asked about never reads as "permission missing".
 */
import { afterAll, beforeAll, describe, expect, inject, test } from 'vitest';
import { createDatabase, migrate } from '../packages/db/src/index';
import {
  isProjectAccessFresh, readCachedProjectAccess, resolveProjectAccess, upsertProjectAccess,
} from '../packages/db/src/account-access';
import {
  ALL_CHECKED_PERMISSIONS, EXTRA_CHECKED_PERMISSIONS, GCP_CAPABILITIES, GCP_CAPABILITY_IDS,
  NETWORK_CLEANUP_PERMISSION, permissionGateReason, summarizeProjectAccess, TEST_IAM_PERMISSIONS_BATCH,
} from '../packages/core/src/gcp-permissions';
import { FakeAccountAccessAdapter } from '../packages/core/src/fakes/gcp-permissions';
import {
  DELETE_PERMISSION, deletePermissions, teardownPermissions,
} from '../apps/web/src/components/workspace/resource-permissions';
import { structuralActionReason } from '../apps/web/src/components/resource-detail/resource-settings';
import type { WorkspaceResource } from '../apps/web/src/components/workspace/model';
import { createTestDatabase, type TestDatabase } from './test-database';

const without = (...missing: string[]) => ALL_CHECKED_PERMISSIONS.filter(permission => !missing.includes(permission));
const sentence = `Your Google account doesn't have ${NETWORK_CLEANUP_PERMISSION} in Shop.`;

describe('the catalog', () => {
  test('the permission is asked about, once, and fits in one request to Google', () => {
    expect(NETWORK_CLEANUP_PERMISSION).toBe('compute.networks.removePeering');
    expect(EXTRA_CHECKED_PERMISSIONS).toContain(NETWORK_CLEANUP_PERMISSION);
    expect(ALL_CHECKED_PERMISSIONS.filter(permission => permission === NETWORK_CLEANUP_PERMISSION)).toHaveLength(1);
    expect(ALL_CHECKED_PERMISSIONS.length).toBeLessThanOrEqual(TEST_IAM_PERMISSIONS_BATCH);
  });

  test('it belongs to no capability, so no level changes with or without it', () => {
    for (const id of GCP_CAPABILITY_IDS) {
      expect(GCP_CAPABILITIES[id].view).not.toContain(NETWORK_CLEANUP_PERMISSION);
      expect(GCP_CAPABILITIES[id].manage).not.toContain(NETWORK_CLEANUP_PERMISSION);
    }
    const all = summarizeProjectAccess('shop', ALL_CHECKED_PERMISSIONS, null);
    const missing = summarizeProjectAccess('shop', without(NETWORK_CLEANUP_PERMISSION), null);
    expect(all.level).toBe('full');
    expect(missing.level).toBe('full');
    expect(missing.capabilities).toEqual(all.capabilities);
    // Holding only this permission is not access to anything.
    expect(summarizeProjectAccess('shop', [NETWORK_CLEANUP_PERMISSION], null).level)
      .toBe(summarizeProjectAccess('shop', [], null).level);
  });

  test('the gate names the permission and the project, and is silent when the account holds it', () => {
    const gate = (granted: readonly string[], permission: string | readonly string[]) =>
      permissionGateReason({ access: { granted: [...granted] }, permission, project: 'Shop' });
    expect(gate(without(NETWORK_CLEANUP_PERMISSION), NETWORK_CLEANUP_PERMISSION)).toBe(sentence);
    expect(gate(without(NETWORK_CLEANUP_PERMISSION), ['cloudsql.instances.delete', NETWORK_CLEANUP_PERMISSION])).toBe(sentence);
    expect(gate(ALL_CHECKED_PERMISSIONS, ['cloudsql.instances.delete', NETWORK_CLEANUP_PERMISSION])).toBeNull();
  });
});

describe('which controls ask for it', () => {
  const created = (id: string) => ({ id, resourceType: 'database' });
  const adopted = (id: string) => ({ id, resourceType: 'database', adoption: { adoptedAt: '2026-12-01T00:00:00Z' } });
  const service = { id: 'svc-1', resourceType: 'service' };
  const resource = (kind: WorkspaceResource['kind'], extra: Partial<WorkspaceResource> = {}) =>
    ({ id: 'db-1', kind, origin: 'managed', ...extra }) as WorkspaceResource;

  test('removing the last database Soldeck created in an environment', () => {
    expect(deletePermissions(resource('database'), [created('db-1'), service]))
      .toEqual(['cloudsql.instances.delete', NETWORK_CLEANUP_PERMISSION]);
  });

  test('not while another created database keeps the connection in use', () => {
    expect(deletePermissions(resource('database'), [created('db-1'), created('db-2')])).toBe('cloudsql.instances.delete');
    // A database added from Google Cloud does not use the connection Soldeck made.
    expect(deletePermissions(resource('database'), [created('db-1'), adopted('db-2')]))
      .toEqual(['cloudsql.instances.delete', NETWORK_CLEANUP_PERMISSION]);
  });

  test('not for a database added from Google Cloud, one made outside Soldeck, or any other kind', () => {
    expect(deletePermissions(resource('database', { adopted: true }), [adopted('db-1')])).toBe('cloudsql.instances.delete');
    expect(deletePermissions(resource('database', { origin: 'external' }), [])).toBe('cloudsql.instances.delete');
    for (const kind of ['service', 'job', 'secret', 'bucket', 'schedule'] as const) {
      expect(deletePermissions(resource(kind), [created('db-9')])).toBe(DELETE_PERMISSION[kind]);
    }
  });

  test('tearing down an environment that has a database Soldeck created', () => {
    expect(teardownPermissions([service, created('db-1')])).toEqual([NETWORK_CLEANUP_PERMISSION]);
    expect(teardownPermissions([service, adopted('db-1')])).toEqual([]);
    expect(teardownPermissions([])).toEqual([]);
  });

  test('Delete on a database page: blocked without the permission, free with it', () => {
    const gateFor = (granted: readonly string[]) => (permission: string | readonly string[]) =>
      permissionGateReason({ access: { granted: [...granted] }, permission, project: 'Shop' });
    const database = resource('database', { status: 'active', provisioned: true, busy: false });
    const reason = (granted: readonly string[], managed: Parameters<typeof deletePermissions>[1]) =>
      structuralActionReason(database, false, false, null, gateFor(granted), 'delete', managed);
    expect(reason(without(NETWORK_CLEANUP_PERMISSION), [created('db-1')])).toBe(sentence);
    expect(reason(ALL_CHECKED_PERMISSIONS, [created('db-1')])).toBeNull();
    // Another database keeps the connection: nothing to clean up, so nothing to gate on.
    expect(reason(without(NETWORK_CLEANUP_PERMISSION), [created('db-1'), created('db-2')])).toBeNull();
    // Edit never asks for it.
    expect(structuralActionReason(database, false, false, null, gateFor(without(NETWORK_CLEANUP_PERMISSION)), 'edit')).toBeNull();
    // A database made outside Soldeck is deleted in Google Cloud directly: Soldeck does no network cleanup.
    expect(structuralActionReason(resource('database', { origin: 'external' }), false, false, null,
      gateFor(without(NETWORK_CLEANUP_PERMISSION)), 'delete', [])).toBeNull();
  });
});

describe('an answer cached before the permission was asked about', () => {
  let database: TestDatabase;
  let pool: ReturnType<typeof createDatabase>;

  beforeAll(async () => {
    const created = await createTestDatabase({ template: inject('soldeckTemplateDatabase') });
    database = created;
    pool = createDatabase(database.url);
    pool.options.max = 2;
    if (!created.migrated) await migrate(pool);
  });

  afterAll(async () => {
    try {
      await pool?.end();
    } finally {
      await database?.drop();
    }
  });

  const storedGranted = async (projectId: string) => (await pool.query<{ granted: string[] }>(
    'SELECT granted FROM account_project_access WHERE account = $1 AND project_id = $2', ['you@example.com', projectId],
  )).rows[0]!.granted;

  test('does not read as "permission missing", counts as stale, and Google is asked again', async () => {
    // What an earlier version stored: every permission it asked about then, and nothing else.
    const legacy = without(...EXTRA_CHECKED_PERMISSIONS);
    await pool.query(
      `INSERT INTO account_project_access (account, project_id, granted, level, error, checked_at)
       VALUES ($1, $2, $3::jsonb, 'full', NULL, now())`,
      ['you@example.com', 'legacy-proj', JSON.stringify(legacy)],
    );
    const cached = await readCachedProjectAccess(pool, 'you@example.com', 'legacy-proj');
    expect(cached!.granted).toEqual(legacy);
    expect(cached!.unknown).toEqual([...EXTRA_CHECKED_PERMISSIONS]);
    // The controls stay enabled: Soldeck does not know yet.
    expect(permissionGateReason({ access: cached, permission: ['cloudsql.instances.delete', NETWORK_CLEANUP_PERMISSION], project: 'Shop' }))
      .toBeNull();
    expect(permissionGateReason({ access: cached, permission: 'cloudscheduler.jobs.delete', project: 'Shop' })).toBeNull();
    // A permission that was asked about and is missing still gates.
    expect(permissionGateReason({
      access: { ...cached!, granted: cached!.granted.filter(permission => permission !== 'cloudsql.instances.delete') },
      permission: ['cloudsql.instances.delete', NETWORK_CLEANUP_PERMISSION], project: 'Shop',
    })).toBe("Your Google account doesn't have cloudsql.instances.delete in Shop.");
    // Checked a moment ago, but not about everything: not fresh.
    expect(isProjectAccessFresh(cached!)).toBe(false);

    const port = new FakeAccountAccessAdapter();
    port.grantedByProject.set('legacy-proj', without(NETWORK_CLEANUP_PERMISSION));
    const asked = await resolveProjectAccess(pool, port, 'you@example.com', 'legacy-proj');
    expect(port.checks).toEqual(['legacy-proj']);
    expect(asked.unknown).toBeUndefined();
    expect(asked.granted).not.toContain(NETWORK_CLEANUP_PERMISSION);
    expect(asked.granted.some(permission => permission.startsWith('asked:'))).toBe(false);
    // Now Google has said no, the control is disabled with the sentence.
    expect(permissionGateReason({ access: asked, permission: NETWORK_CLEANUP_PERMISSION, project: 'Shop' })).toBe(sentence);
    // And the answer is reused while fresh.
    const again = await resolveProjectAccess(pool, port, 'you@example.com', 'legacy-proj');
    expect(port.checks).toHaveLength(1);
    expect(again.unknown).toBeUndefined();
    expect(isProjectAccessFresh(again)).toBe(true);
  });

  test('a new answer records what was asked, and the markers never show as permissions', async () => {
    const stored = await upsertProjectAccess(pool, summarizeProjectAccess('new-proj', ['run.services.list'], 'you@example.com'));
    expect(stored.granted).toEqual(['run.services.list']);
    expect(stored.unknown).toBeUndefined();
    expect(await storedGranted('new-proj')).toEqual(
      ['run.services.list', ...EXTRA_CHECKED_PERMISSIONS.map(permission => `asked:${permission}`)],
    );
    // Storing a read answer again does not pile markers up.
    await upsertProjectAccess(pool, { ...stored, granted: [...stored.granted, 'asked:compute.networks.removePeering'] });
    expect((await storedGranted('new-proj')).filter(entry => entry.startsWith('asked:'))).toHaveLength(EXTRA_CHECKED_PERMISSIONS.length);
    const read = await readCachedProjectAccess(pool, 'you@example.com', 'new-proj');
    expect(read!.granted).toEqual(['run.services.list']);
    expect(read!.level).toBe(summarizeProjectAccess('new-proj', ['run.services.list'], null).level);
  });

  test('a failed check is not asked again early because of this', async () => {
    const port = new FakeAccountAccessAdapter();
    port.errorsByProject.set('denied-proj', "Google says you can't read this project.");
    const denied = await resolveProjectAccess(pool, port, 'you@example.com', 'denied-proj');
    expect(denied.unknown).toBeUndefined();
    await resolveProjectAccess(pool, port, 'you@example.com', 'denied-proj');
    expect(port.checks).toHaveLength(1);
    expect(permissionGateReason({ access: denied, permission: NETWORK_CLEANUP_PERMISSION, project: 'Shop' })).toBeNull();
  });
});
