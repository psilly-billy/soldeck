import type { Pool, PoolClient } from 'pg';

/** The Audit Log action of "Create project" (round 20). One entry per attempt that reached Google. */
export const PROJECT_CREATED_ACTION = 'project_created';

/**
 * - `succeeded`: the project exists, and billing is linked when a billing account was chosen.
 * - `partial`: the project exists, but Google refused to link the billing account.
 * - `refused`: Google refused to create the project.
 * - `unknown`: Google did not answer (or not in time), so Soldeck does not know whether it exists.
 */
export type ProjectCreationOutcome = 'succeeded' | 'partial' | 'refused' | 'unknown';

export interface ProjectCreationAudit {
  organizationId: string;
  /** The signed-in Google account. */
  actor: string;
  outcome: ProjectCreationOutcome;
  /** The new Cloud Target, when the project was created and added to Soldeck. */
  cloudTargetId: string | null;
  projectId: string;
  /** The display name the user chose. */
  name: string;
  /** `organizations/…`, `folders/…`, or null for "No organisation". */
  parent: string | null;
  /** The billing account the user chose (`billingAccounts/…`), or null. */
  billingAccount: string | null;
  billingLinked: boolean;
  /** Google's reason, in plain words, for a refusal or a billing link that was not made. */
  reason: string | null;
}

/**
 * Records one "Create project" in the Audit Log. Only what is needed is kept: the IDs and names the
 * user chose, and Google's reason when it said no. Nothing else Google returned is stored.
 */
export async function recordProjectCreation(db: Pick<Pool | PoolClient, 'query'>, entry: ProjectCreationAudit): Promise<void> {
  const details = {
    projectId: entry.projectId,
    name: entry.name,
    parent: entry.parent,
    billingAccount: entry.billingAccount,
    billingLinked: entry.billingLinked,
    ...(entry.reason ? { reason: entry.reason } : {}),
    startedBy: { kind: 'operator', name: entry.actor },
  };
  await db.query(
    `INSERT INTO audit_log (organization_id, cloud_target_id, actor, action, outcome, details)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [entry.organizationId, entry.cloudTargetId, entry.actor, PROJECT_CREATED_ACTION, entry.outcome, details],
  );
}
