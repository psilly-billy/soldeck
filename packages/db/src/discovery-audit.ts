import type { PoolClient } from 'pg';

/** Audit actions written by sync (discovery) and outside-change review. */
export type DiscoveryAuditAction =
  | 'discovery_requested'
  | 'discovered'
  | 'structural_mutation_blocked'
  /** The sync closed outside changes that Soldeck made itself. */
  | 'outside_change_auto_resolved'
  /** A person resolved an outside change. */
  | 'outside_change_resolved';

/** Kept apart from external-resources.ts so discovery-snapshots.ts can use it without an import cycle. */
export async function appendDiscoveryAudit(
  client: Pick<PoolClient, 'query'>,
  organizationId: string,
  cloudTargetId: string,
  actor: string,
  action: DiscoveryAuditAction,
  outcome: string,
  details: object,
): Promise<void> {
  await client.query(
    `INSERT INTO audit_log (organization_id, cloud_target_id, actor, action, outcome, details)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [organizationId, cloudTargetId, actor, action, outcome, details],
  );
}
