import type { Pool } from 'pg';
import { OPERATION_TYPES } from '../../../core/src/operations';

export async function migrateDatabaseOperationTypes(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(64532009)');
    const applied = await client.query('SELECT 1 FROM soldeck_migrations WHERE version = 9');
    if (!applied.rowCount) {
      const operationTypes = OPERATION_TYPES.map(type => `'${type}'`).join(', ');
      await client.query(`
        ALTER TABLE operations
          DROP CONSTRAINT operations_operation_type_check,
          ADD CONSTRAINT operations_operation_type_check CHECK (operation_type IN (${operationTypes}))
      `);
      await client.query('INSERT INTO soldeck_migrations (version) VALUES (9)');
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
