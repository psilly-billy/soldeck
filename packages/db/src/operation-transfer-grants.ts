import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { InvalidOperationError, type Day2OperationsPort, type TemporaryBucketGrant } from '../../core/src/operations';

export type TransferGrantPort = Pick<Day2OperationsPort,
  'inspectBucketTransferGrant' | 'ensureOwnedBucketTransferGrant' | 'removeOwnedBucketTransferGrant'>;

interface GrantRow {
  organization_id: string; operation_id: string; id: string;
  project_id: string; bucket: string; member: string; role: TemporaryBucketGrant['role'];
  added_by_soldeck: boolean; condition_title: string; condition_expression: string;
  state: string;
}

export async function ensureTransferGrant(
  pool: Pool, port: TransferGrantPort, organizationId: string, operationId: string,
  grant: TemporaryBucketGrant, fenced: <T>(run: (client: PoolClient) => Promise<T>) => Promise<T>,
) {
  const operation = [organizationId, operationId];
  const keys = [...operation, grant.bucket, grant.member, grant.role];
  const filter = 'organization_id=$1 AND operation_id=$2 AND bucket=$3 AND member=$4 AND role=$5';
  const { rows: [prior] } = await pool.query<GrantRow>(`SELECT * FROM operation_transfer_grants WHERE ${filter}`, keys);
  let row = prior;
  if (!row) {
    const inspected = await port.inspectBucketTransferGrant(grant);
    if (!inspected.uniformBucketLevelAccess) {
      throw new InvalidOperationError('Enable uniform bucket-level access before transferring Cloud SQL data.');
    }
    const id = randomUUID();
    const owned = !inspected.hasUnconditionalGrant;
    const title = owned ? 'soldeck-transfer-' + id : null;
    const expression = owned ? 'resource.name.startsWith("projects/_/buckets/' + grant.bucket + '")' : null;
    row = await fenced(async client => {
      const { rows: [inserted] } = await client.query<GrantRow>(`INSERT INTO operation_transfer_grants
        (organization_id,operation_id,bucket,member,role,id,project_id,added_by_soldeck,condition_title,condition_expression,state)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
      [...keys, id, grant.projectId, owned, title, expression, owned ? 'planned' : 'active']);
      return inserted;
    });
  }

  if (row.project_id !== grant.projectId || !['planned', 'applying', 'active'].includes(row.state)) {
    throw new InvalidOperationError('The transfer grant no longer matches the recorded request.');
  }
  if (prior) {
    const { uniformBucketLevelAccess, hasUnconditionalGrant } = await port.inspectBucketTransferGrant(grant);
    if (!uniformBucketLevelAccess) {
      throw new InvalidOperationError('Enable uniform bucket-level access before transferring Cloud SQL data.');
    }
    if (!row.added_by_soldeck && !hasUnconditionalGrant) {
      throw new InvalidOperationError('The existing Cloud Storage transfer grant was removed before submission.');
    }
  }
  if (row.state === 'active' && (!prior || !row.added_by_soldeck)) return;
  await fenced(client => client.query(`UPDATE operation_transfer_grants
    SET state='applying', updated_at=clock_timestamp() WHERE ${filter}`, keys));
  await port.ensureOwnedBucketTransferGrant(grant, row.condition_title, row.condition_expression);
  await fenced(client => client.query(`UPDATE operation_transfer_grants
    SET state='active', updated_at=clock_timestamp() WHERE ${filter}`, keys));
}

export async function cleanupTransferGrants(pool: Pool, port: TransferGrantPort, operation?: {
  organizationId: string; operationId: string;
}) {
  const filter = operation ? 'AND o.organization_id=$1 AND o.id=$2' : '';
  const token = randomUUID();
  const args = operation ? [operation.organizationId, operation.operationId, token] : [token];
  const tokenParam = '$' + args.length;
  const { rows } = await pool.query<GrantRow>(`WITH ready AS (
    SELECT g.organization_id,g.operation_id,g.id
    FROM operation_transfer_grants g
    JOIN operations o ON (o.organization_id,o.id)=(g.organization_id,g.operation_id)
    WHERE o.status IN ('succeeded','failed') ${filter}
      AND o.reconciliation->>'state' IS DISTINCT FROM 'submission_unknown'
      AND NOT EXISTS (
        SELECT 1 FROM operation_provider_steps s
        WHERE (s.organization_id,s.operation_id)=(g.organization_id,g.operation_id)
          AND s.state IN ('submitting','submitted','submission_unknown'))
      AND g.added_by_soldeck AND g.state <> 'cleaned'
      AND (g.next_attempt_at IS NULL OR g.next_attempt_at <= clock_timestamp())
      AND (g.lease_expires_at IS NULL OR g.lease_expires_at <= clock_timestamp())
    ORDER BY g.next_attempt_at NULLS FIRST,g.created_at LIMIT 25 FOR UPDATE OF g SKIP LOCKED
  )
  UPDATE operation_transfer_grants g SET state='cleanup_pending', lease_token=${tokenParam},
    lease_expires_at=clock_timestamp()+interval '2 minutes', attempt_count=g.attempt_count+1, updated_at=clock_timestamp()
  FROM ready WHERE (g.organization_id,g.operation_id,g.id)=(ready.organization_id,ready.operation_id,ready.id)
  RETURNING g.*`, args);

  await Promise.all(rows.map(async row => {
    const keys = [row.organization_id, row.operation_id, row.id, token];
    const scoped = 'WHERE organization_id=$1 AND operation_id=$2 AND id=$3 AND lease_token=$4';
    try {
      await port.removeOwnedBucketTransferGrant({
        projectId: row.project_id, bucket: row.bucket, member: row.member, role: row.role,
      }, row.condition_title, row.condition_expression);
    } catch {
      await pool.query(`UPDATE operation_transfer_grants SET last_error_code='IAM_CLEANUP_FAILED',
        next_attempt_at=clock_timestamp()+make_interval(secs => LEAST(300, 5 * attempt_count)),
        lease_token=NULL,lease_expires_at=NULL,updated_at=clock_timestamp() ${scoped}`, keys);
      return;
    }
    await pool.query(`UPDATE operation_transfer_grants SET state='cleaned',cleaned_at=clock_timestamp(),
      next_attempt_at=NULL,last_error_code=NULL,lease_token=NULL,lease_expires_at=NULL,updated_at=clock_timestamp()
      ${scoped}`, keys);
  }));
}
