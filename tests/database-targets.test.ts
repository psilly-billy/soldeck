import type { Pool } from 'pg';
import { expect, test, vi } from 'vitest';
import { resolveDatabaseTarget } from '../packages/db/src/database-targets';

const organizationId = '00000000-0000-4000-8000-000000000001';
const id = '00000000-0000-4000-8000-000000000002';

test('rejects invalid identifiers before querying', async () => {
  const query = vi.fn();
  await expect(resolveDatabaseTarget({ query } as unknown as Pool, organizationId, 'bad')).rejects.toMatchObject({ status: 404 });
  expect(query).not.toHaveBeenCalled();
});

test('scopes reads and locks to the organization and excludes managed external records', async () => {
  const query = vi.fn().mockResolvedValue({ rows: [] });
  await expect(resolveDatabaseTarget({ query } as unknown as Pool, organizationId, id, true)).rejects.toMatchObject({ status: 404 });
  expect(query).toHaveBeenNthCalledWith(1, expect.stringContaining('FOR SHARE OF mr, e, ct'), [organizationId, id]);
  expect(query).toHaveBeenNthCalledWith(2, expect.stringContaining('FOR SHARE OF er, ct'), [organizationId, id]);
  expect(query.mock.calls[1][0]).toContain("er.metadata->'labels'->>'managed-by' = 'soldeck'");
  expect(query.mock.calls[1][0]).toContain('readReplicas');
});

test('rejects disconnected targets and resolves connected external targets', async () => {
  const target = { id, organizationId, name: 'main', disconnected: true };
  const query = vi.fn().mockResolvedValueOnce({ rows: [target] })
    .mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [{ ...target, disconnected: false }] });
  const db = { query } as unknown as Pool;
  await expect(resolveDatabaseTarget(db, organizationId, id)).rejects.toMatchObject({ status: 409 });
  await expect(resolveDatabaseTarget(db, organizationId, id)).resolves.toMatchObject({ name: 'main' });
});
