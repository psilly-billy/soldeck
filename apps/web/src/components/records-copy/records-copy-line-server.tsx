import { readRecordsCopyStatus } from '@soldeck/db';
import { getRuntime } from '@/runtime';
import { RecordsCopyLineView } from './records-copy-line';

/**
 * Reads the environment's records-copy status from the database and shows its line. It takes the
 * Organization id, never the whole actor: the actor carries the ids of the projects the account
 * cannot reach, and nothing handed to a component may name them (docs/adr/0006).
 */
export async function RecordsCopyLine({ organizationId, environmentId, projectId }: { organizationId: string; environmentId: string; projectId: string }) {
  const { pool } = await getRuntime();
  const status = await readRecordsCopyStatus(pool, organizationId, environmentId,
    { fake: process.env.SOLDECK_USE_FAKE_CLOUD === 'true' });
  return status ? <RecordsCopyLineView status={status} projectId={projectId} /> : null;
}
