import type { Pool } from 'pg';

/**
 * The Google account the user confirmed in Soldeck (round 17, table `soldeck_session`, one row
 * at most). Soldeck stores only the email and the time: never a token or a password.
 */
export interface SoldeckSession {
  account: string;
  signedInAt: string;
}

interface SessionRow {
  account: string;
  signed_in_at: Date;
}

function toSession(row: SessionRow): SoldeckSession {
  return { account: row.account, signedInAt: row.signed_in_at.toISOString() };
}

export async function readSoldeckSession(pool: Pool): Promise<SoldeckSession | null> {
  const { rows } = await pool.query<SessionRow>('SELECT account, signed_in_at FROM soldeck_session WHERE singleton');
  return rows[0] ? toSession(rows[0]) : null;
}

/** Records `account` as the signed-in user, replacing any earlier session. */
export async function saveSoldeckSession(pool: Pool, account: string): Promise<SoldeckSession> {
  const { rows } = await pool.query<SessionRow>(
    `INSERT INTO soldeck_session (singleton, account, signed_in_at) VALUES (true, $1, clock_timestamp())
     ON CONFLICT (singleton) DO UPDATE SET account = EXCLUDED.account, signed_in_at = EXCLUDED.signed_in_at
     RETURNING account, signed_in_at`,
    [account],
  );
  return toSession(rows[0]!);
}

/** Signs Soldeck out (gcloud stays signed in). Returns the account that was signed in, if any. */
export async function clearSoldeckSession(pool: Pool): Promise<string | null> {
  const { rows } = await pool.query<{ account: string }>('DELETE FROM soldeck_session WHERE singleton RETURNING account');
  return rows[0]?.account ?? null;
}
