import { afterAll, beforeAll, expect, test } from 'vitest';
import { parseProjectRename } from '../packages/core/src/index';
import { renameCloudTarget } from '../apps/web/src/cloud-target-api';
import { createHarness } from './harness';

// L9: the project's name in Soldeck can be changed. Database only, never GCP.
let harness: Awaited<ReturnType<typeof createHarness>>;
beforeAll(async () => { harness = await createHarness(); }, 20_000);
afterAll(async () => { await harness?.close(); }, 20_000);

const url = 'http://localhost/api/cloud-targets';
const patch = (id: string, body: unknown) => new Request(`${url}/${id}`, {
  method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});
const get = async () => harness.targets;

test('validates the new name', () => {
  expect(parseProjectRename({ displayName: '  Shop prod  ' })).toEqual({ displayName: 'Shop prod' });
  for (const bad of [{ displayName: '' }, { displayName: '   ' }, { displayName: 'x'.repeat(81) }, { displayName: '<script>' },
    { displayName: 'ok', projectId: 'other' }, { displayName: 42 }, null, []]) {
    expect(() => parseProjectRename(bad)).toThrow();
  }
});

test('renames a connected project, records it in Activity, and never touches GCP', async () => {
  const target = await harness.targets.register({ projectId: 'rename-me', displayName: 'Sandbox', defaultRegion: 'europe-west1' });
  const gcpCalls = harness.fake.verifications.length;

  const response = await renameCloudTarget(target.id, patch(target.id, { displayName: 'Shop staging' }), get);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ id: target.id, projectId: 'rename-me', displayName: 'Shop staging' });
  expect((await harness.targets.list()).find(item => item.id === target.id)?.displayName).toBe('Shop staging');

  const { rows } = await harness.pool.query(
    "SELECT actor, outcome, details FROM audit_log WHERE action = 'project_renamed' AND cloud_target_id = $1", [target.id]);
  expect(rows).toEqual([{ actor: expect.any(String), outcome: 'succeeded', details: { projectId: 'rename-me', previousName: 'Sandbox', name: 'Shop staging' } }]);

  // Same name again: nothing new recorded.
  expect((await renameCloudTarget(target.id, patch(target.id, { displayName: 'Shop staging' }), get)).status).toBe(200);
  expect((await harness.pool.query("SELECT 1 FROM audit_log WHERE action = 'project_renamed' AND cloud_target_id = $1", [target.id])).rowCount).toBe(1);
  expect(harness.fake.verifications.length).toBe(gcpCalls);
});

test('rejects bad input, unknown and disconnected projects', async () => {
  const target = await harness.targets.register({ projectId: 'rename-guards', displayName: 'Guards', defaultRegion: 'europe-west1' });
  expect((await renameCloudTarget(target.id, patch(target.id, { displayName: '' }), get)).status).toBe(400);
  expect((await renameCloudTarget(target.id, patch(target.id, { displayName: 'a'.repeat(81) }), get)).status).toBe(400);
  expect((await renameCloudTarget(target.id, new Request(`${url}/${target.id}`, { method: 'PATCH', body: 'name' }), get)).status).toBe(415);
  expect((await renameCloudTarget('not-a-uuid', patch('x', { displayName: 'Fine' }), get)).status).toBe(404);

  expect((await renameCloudTarget(target.id, patch(target.id, { displayName: 'Renamed' }), get)).status).toBe(200);

  await harness.targets.disconnect(target.id);
  expect((await renameCloudTarget(target.id, patch(target.id, { displayName: 'Too late' }), get)).status).toBe(404);
  const { rows: [row] } = await harness.pool.query('SELECT display_name FROM cloud_targets WHERE id = $1', [target.id]);
  expect(row.display_name).toBe('Renamed');
});
