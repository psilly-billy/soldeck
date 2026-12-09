import type { ChangeApproval, StructuralChange } from '../packages/core/src/managed-resources';

/**
 * The approval a page sends for the step a waiting change shows now: the step, the token that came
 * with it, and the typed name when one is asked.
 */
export async function approvalOf(store: { getChange(id: string): Promise<StructuralChange> }, changeId: string,
  confirmationText?: unknown): Promise<ChangeApproval> {
  const change = await store.getChange(changeId);
  return {
    step: change.awaitingSetup ? 'records_bucket' : 'change',
    previewToken: change.previewToken ?? '',
    ...(confirmationText === undefined ? {} : { confirmationText }),
  };
}

/** The same, as the JSON body of `POST /api/changes/{id}/confirm`, read from the database. */
export async function approvalBody(db: { query: (sql: string, values: unknown[]) => Promise<{ rows: unknown[] }> },
  changeId: string, confirmationText?: unknown) {
  const { rows: [row] } = await db.query(`SELECT confirmation_token::text AS token, plan_ref IS NULL AS setup
    FROM structural_changes WHERE id = $1`, [changeId]) as { rows: { token: string | null; setup: boolean }[] };
  return {
    step: row?.setup ? 'records_bucket' : 'change',
    previewToken: row?.token ?? '00000000-0000-4000-8000-000000000000',
    ...(confirmationText === undefined ? {} : { confirmationText }),
  };
}
