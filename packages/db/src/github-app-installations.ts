import type { Pool } from 'pg';
import { DeploymentConflict, DeploymentNotFound, isUuid, type ActorContext } from '@soldeck/core';

export function githubAppInstallations(pool: Pool, actor: ActorContext) {
  return {
    async requireEnvironment(environmentId: string) {
      if (!isUuid(environmentId)) throw new DeploymentNotFound('Environment not found.');
      const { rowCount } = await pool.query('SELECT 1 FROM environments WHERE organization_id = $1 AND id = $2',
        [actor.organizationId, environmentId]);
      if (!rowCount) throw new DeploymentNotFound('Environment not found.');
    },
    async requireService(serviceId: string) {
      if (!isUuid(serviceId)) throw new DeploymentNotFound('Managed Service not found.');
      const result = await pool.query(
        "SELECT 1 FROM managed_resources WHERE organization_id = $1 AND id = $2 AND resource_type = 'service'",
        [actor.organizationId, serviceId],
      );
      if (!result.rowCount) throw new DeploymentNotFound('Managed Service not found.');
    },
    async list() {
      const { rows } = await pool.query<{ id: string; accountLogin: string }>(`
        SELECT id, account_login AS "accountLogin" FROM github_app_installations
        WHERE organization_id = $1 ORDER BY account_login, id`, [actor.organizationId]);
      return rows;
    },
    async requireInstallation(installationId: string) {
      const result = await pool.query('SELECT 1 FROM github_app_installations WHERE organization_id = $1 AND id = $2',
        [actor.organizationId, installationId]);
      if (!result.rowCount) throw new DeploymentNotFound('GitHub App installation not found.');
    },
    async bind(installation: { id: string; accountId: string; accountLogin: string; installer: string }) {
      const result = await pool.query(`
        INSERT INTO github_app_installations (id, organization_id, account_id, account_login, connected_by, github_installer)
        VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT (id) DO UPDATE SET account_login = EXCLUDED.account_login
        WHERE github_app_installations.organization_id = EXCLUDED.organization_id
          AND github_app_installations.account_id = EXCLUDED.account_id`,
      [installation.id, actor.organizationId, installation.accountId, installation.accountLogin, actor.actor, installation.installer]);
      if (!result.rowCount) throw new DeploymentConflict('This GitHub App installation is already connected.');
    },
  };
}
