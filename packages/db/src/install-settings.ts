/**
 * Settings of this whole Soldeck install (`soldeck_install_settings`, one row, migration 063).
 * Read by the requests that ask about them, changed on the Settings page.
 */
import type { Pool, PoolClient } from 'pg';
import type { ActorContext } from '../../core/src/actor';
import { DEFAULT_COST_CONFIRMATION_USD, parseCostConfirmationUsd } from '../../core/src/cost-confirmation';

export const INSTALL_COST_CONFIRMATION_CHANGED_ACTION = 'install_cost_confirmation_changed';

export interface InstallSettings {
  /** "Are you sure?" before a change whose estimated fixed charges rise by more than this, in US dollars a month. */
  costConfirmationUsd: number;
}

/** The settings, with the defaults for what was never saved. A plain read: never writes. */
export async function readInstallSettings(db: Pool | PoolClient): Promise<InstallSettings> {
  const { rows: [row] } = await db.query<{ costConfirmationUsd: number }>(
    'SELECT cost_confirmation_usd AS "costConfirmationUsd" FROM soldeck_install_settings WHERE singleton');
  return { costConfirmationUsd: row?.costConfirmationUsd ?? DEFAULT_COST_CONFIRMATION_USD };
}

/**
 * Saves `{ costConfirmationUsd }` and records the change in Activity. Soldeck's records only:
 * nothing changes in Google Cloud.
 */
export async function updateInstallSettings(pool: Pool, actor: ActorContext, input: unknown): Promise<InstallSettings> {
  const body = input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : {};
  const costConfirmationUsd = parseCostConfirmationUsd(body.costConfirmationUsd);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const previous = await client.query<{ costConfirmationUsd: number }>(
      'SELECT cost_confirmation_usd AS "costConfirmationUsd" FROM soldeck_install_settings WHERE singleton FOR UPDATE');
    const was = previous.rows[0]?.costConfirmationUsd ?? DEFAULT_COST_CONFIRMATION_USD;
    await client.query(`INSERT INTO soldeck_install_settings (singleton, cost_confirmation_usd) VALUES (true, $1)
      ON CONFLICT (singleton) DO UPDATE SET cost_confirmation_usd = EXCLUDED.cost_confirmation_usd, updated_at = clock_timestamp()`,
    [costConfirmationUsd]);
    if (was !== costConfirmationUsd) {
      await client.query(`INSERT INTO audit_log (organization_id, actor, action, outcome, details)
        VALUES ($1, $2, $3, 'succeeded', $4::jsonb)`,
      [actor.organizationId, actor.actor, INSTALL_COST_CONFIRMATION_CHANGED_ACTION,
        JSON.stringify({ previousUsd: was, costConfirmationUsd })]);
    }
    await client.query('COMMIT');
    return { costConfirmationUsd };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
