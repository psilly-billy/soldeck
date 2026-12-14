/**
 * Adding a project creates its default environment (packages/db `register`). A test about a
 * project without environments uses this to put the project in the state an older Soldeck left
 * every project in until somebody opened it: stored, with no environment, and no grouping named
 * after it. Only rows nothing else refers to yet are removed (call it right after adding).
 */
import type { Pool } from 'pg';

export async function withoutDefaultEnvironment(pool: Pool, cloudTargetId: string): Promise<void> {
  const { rows } = await pool.query<{ application_id: string }>(
    `DELETE FROM environments WHERE cloud_target_id = $1 RETURNING application_id`, [cloudTargetId]);
  await pool.query(
    `DELETE FROM applications a WHERE a.id = ANY($1::uuid[])
       AND NOT EXISTS (SELECT 1 FROM environments e WHERE e.application_id = a.id)`,
    [rows.map(row => row.application_id)]);
}
