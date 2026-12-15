/**
 * The project a read of image tags or digests is asked for (`GET /api/images/tags`,
 * `GET /api/images/resolve`). The registries themselves are read by the image resolver; this only
 * checks that the project is one the signed-in account reaches, the same way as every other project
 * read (docs/adr/0006): a project out of reach and one that does not exist get the same answer.
 */
import type { Pool } from 'pg';
import type { ActorContext } from '../../core/src/actor';
import { isUuid } from '../../core/src/applications';
import { refuseHidden } from './project-reach';

export class ImageProjectNotFound extends Error {
  constructor() {
    super('Project not found.');
    this.name = 'ImageProjectNotFound';
  }
}

export function imageReferenceProjects(pool: Pool, actor: ActorContext) {
  return {
    /** The Google Cloud project ID of a stored project the account reaches. */
    async project(cloudTargetId: string): Promise<{ projectId: string }> {
      const missing = () => new ImageProjectNotFound();
      if (!isUuid(cloudTargetId)) throw missing();
      await refuseHidden(pool, actor, cloudTargetId, missing);
      const { rows: [row] } = await pool.query<{ projectId: string }>(`SELECT project_id AS "projectId" FROM cloud_targets
        WHERE organization_id = $1 AND id = $2`, [actor.organizationId, cloudTargetId]);
      if (!row) throw missing();
      return row;
    },
  };
}
