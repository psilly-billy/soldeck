import { describe, expect, test, vi } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { transaction } from '../packages/db/src/internal/structural-change-records';

describe('guarded transaction ROLLBACK', () => {
  test('preserves the original error and discards the client when ROLLBACK itself fails', async () => {
    const release = vi.fn();
    const client = {
      query: vi.fn(async (sql: string) => {
        if (sql === 'BEGIN') return { rows: [] };
        if (sql === 'ROLLBACK') throw new Error('connection terminated unexpectedly');
        return { rows: [] };
      }),
      release,
    } as unknown as PoolClient;
    const pool = {
      connect: vi.fn(async () => client),
    } as unknown as Pool;

    await expect(transaction(pool, async () => {
      throw new Error('original failure');
    })).rejects.toThrow('original failure');

    expect(release).toHaveBeenCalledWith(true);
  });

  test('releases the client cleanly when ROLLBACK succeeds', async () => {
    const release = vi.fn();
    const client = {
      query: vi.fn(async () => ({ rows: [] })),
      release,
    } as unknown as PoolClient;
    const pool = {
      connect: vi.fn(async () => client),
    } as unknown as Pool;

    await expect(transaction(pool, async () => {
      throw new Error('domain failure');
    })).rejects.toThrow('domain failure');

    expect(release).toHaveBeenCalledWith(false);
  });
});
