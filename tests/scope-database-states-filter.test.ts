/**
 * The state poll of a project's databases: `GET /api/cloud-targets/{id}/database-states?ids=a,b`.
 *
 * `ids` is a filter (docs/adr/0006): the check in front of the route lets any id through, so a
 * page that still lists a database deleted a second ago is not answered "Not found". That is only
 * sound when the handler itself leaves out a database of a project the account cannot reach. The
 * walk over every route (tests/scope-hidden-missing-parity.test.ts) compares a hidden row with an
 * id of nothing, but its hidden rows are Services. Here the hidden rows are databases, the kind
 * this poll reads, and a database the account reaches is the control.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, inject, test } from 'vitest';
import { accessCookie } from './access-cookie';
import { startScopeWorld, type ScopeWorld } from './scope-fixtures';
import { createTestDatabase } from './test-database';

const BASE = 'http://127.0.0.1:3000';
let world: ScopeWorld;
const databases: Record<'seen' | 'veiled', { managed: string; existing: string }> = {
  seen: { managed: '', existing: '' }, veiled: { managed: '', existing: '' },
};

beforeAll(async () => {
  world = await startScopeWorld('dbstates', await createTestDatabase({ template: inject('soldeckTemplateDatabase') }));
  for (const [name, project] of [['seen', world.visible], ['veiled', world.hidden]] as const) {
    const { rows: [managed] } = await world.pool.query<{ id: string }>(`INSERT INTO managed_resources
        (organization_id, environment_id, resource_type, name, spec, applied_spec, status)
      VALUES ($1, $2, 'database', $3, '{}'::jsonb, '{}'::jsonb, 'healthy') RETURNING id`,
    [world.organizationId, project.rows.environments, `${name}-managed-db`]);
    const { rows: [existing] } = await world.pool.query<{ id: string }>(`INSERT INTO external_resources
        (organization_id, cloud_target_id, resource_type, native_name, region)
      VALUES ($1, $2, 'database', $3, 'europe-west1') RETURNING id`,
    [world.organizationId, project.rows.cloud_targets, `${name}-existing-db`]);
    databases[name] = { managed: managed!.id, existing: existing!.id };
  }
}, 120_000);

afterAll(async () => {
  await world?.stop();
});

async function states(ids: string[]) {
  const { GET } = await import('../apps/web/src/app/api/cloud-targets/[id]/database-states/route');
  const target = world.visible.rows.cloud_targets!;
  const response = await GET(
    new Request(`${BASE}/api/cloud-targets/${target}/database-states?ids=${ids.join(',')}`, { headers: { cookie: accessCookie() } }),
    { params: Promise.resolve({ id: target }) },
  );
  return { status: response.status, body: await response.text() };
}

describe('the state poll of databases, asked about a database of a project the account cannot reach', () => {
  test('answers as for an id that names nothing: no state, no refusal, and the databases it does reach are still answered', async () => {
    // The control: both kinds of database of the project the account reaches have a state.
    const reached = await states([databases.seen.managed, databases.seen.existing]);
    expect(reached.status).toBe(200);
    expect(Object.keys(JSON.parse(reached.body).states).sort()).toEqual([databases.seen.managed, databases.seen.existing].sort());

    for (const hiddenId of [databases.veiled.managed, databases.veiled.existing]) {
      const nothing = randomUUID();
      const forHidden = await states([hiddenId]);
      const forNothing = await states([nothing]);
      expect(forHidden).toEqual({ status: 200, body: '{"states":{}}' });
      expect(forHidden).toEqual(forNothing);
      // Among databases the account reaches, it is left out and the others are answered.
      const mixed = await states([databases.seen.managed, hiddenId, nothing]);
      expect(mixed.status).toBe(200);
      expect(Object.keys(JSON.parse(mixed.body).states)).toEqual([databases.seen.managed]);
    }
  });

  test('once the account reaches the project, the same ids are answered', async () => {
    await world.setHiddenReachable(true);
    try {
      const answered = await states([databases.veiled.managed, databases.veiled.existing]);
      expect(Object.keys(JSON.parse(answered.body).states).sort()).toEqual([databases.veiled.managed, databases.veiled.existing].sort());
    } finally {
      await world.setHiddenReachable(false);
    }
  });
});
