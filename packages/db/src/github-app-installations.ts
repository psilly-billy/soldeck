import type { Pool, PoolClient } from 'pg';
import {
  DeploymentConflict, DeploymentNotFound, NotVisibleToAccountError, isUuid, type ActorContext,
} from '@soldeck/core';
import { refuseHidden } from './project-reach';

/**
 * A GitHub connection belongs to the Google account that made it
 * (docs/adr/0007-github-connections-belong-to-a-google-account.md).
 *
 * `github_app_installations` has one row per GitHub App installation. `github_app_connections` has
 * one row per Google account that connected that installation, made when the account passed
 * GitHub's own check that it may use it (`bind`). Everything a person does with an installation
 * (seeing it, listing its repositories and branches, choosing it for a Git source, changing a Git
 * source that uses it) goes through that account's own row, checked by the functions in this file.
 *
 * Work that runs for no account (handling a push, polling a branch, running a queued deployment)
 * does not ask for a connection: a source that is already set up keeps deploying.
 */

type Database = Pool | PoolClient;

/**
 * The Google account whose connections count for `scope`: the signed-in account's address, trimmed
 * and in lower case, as `github_app_connections.google_account` stores it. Null for work that runs
 * for no Google account: a plain organization id, or an actor that is only a label (the push
 * receiver, the branch poller, "local operator"). A label is never taken for an account, so it can
 * neither own a connection nor match one.
 */
export function githubConnectionAccount(scope: string | ActorContext): string | null {
  if (typeof scope === 'string') return null;
  const account = scope.googleEmail?.trim().toLowerCase();
  return account && GOOGLE_ACCOUNT_ADDRESS.test(account) ? account : null;
}

/** An account address: one `@`, no spaces, a domain with a dot. */
const GOOGLE_ACCOUNT_ADDRESS = /^[^@\s]+@[^@\s.]+(\.[^@\s.]+)+$/;

/**
 * SQL condition: the Google account has its own connection to the installation. Each argument is a
 * column or a parameter, for example `('ds.organization_id', 'ds.github_installation_id', '$4::text')`.
 * False for a NULL account.
 */
export function githubConnectionExistsSql(organizationId: string, installationId: string, account: string): string {
  return `EXISTS (SELECT 1 FROM github_app_connections connection
    WHERE connection.organization_id = ${organizationId} AND connection.installation_id = ${installationId}
      AND connection.google_account = ${account})`;
}

/** True when `account` has its own connection to the installation. */
export async function hasGitHubConnection(db: Database, organizationId: string, installationId: string,
  account: string | null): Promise<boolean> {
  if (!account) return false;
  const { rowCount } = await db.query(`SELECT 1 FROM github_app_connections
    WHERE organization_id = $1 AND installation_id = $2 AND google_account = $3`, [organizationId, installationId, account]);
  return Boolean(rowCount);
}

/**
 * Refuses unless `account` has its own connection to the installation. The answer is the same for
 * an installation that does not exist and for one another account connected, so it cannot be used
 * to learn that an installation exists.
 */
export async function requireGitHubConnection(db: Database, organizationId: string, installationId: string,
  account: string | null): Promise<void> {
  if (!(await hasGitHubConnection(db, organizationId, installationId, account))) {
    throw new DeploymentNotFound('GitHub App installation not found.');
  }
}

export function githubAppInstallations(pool: Pool, actor: ActorContext) {
  const account = githubConnectionAccount(actor);

  /**
   * An id that names nothing and an id of a project the signed-in account cannot reach get the same
   * answer (docs/adr/0006). It is the answer of the request check, "Not found.": the GitHub setup
   * routes name their Environment or Service in a form field or in the setup state, so this is the
   * check that answers them.
   */
  const environmentMissing = () => new NotVisibleToAccountError();
  const serviceMissing = () => new NotVisibleToAccountError();

  return {
    async requireEnvironment(environmentId: string) {
      if (!isUuid(environmentId)) throw environmentMissing();
      await refuseHidden(pool, actor, environmentId, environmentMissing);
      const { rows: [environment] } = await pool.query<{ cloudTargetId: string | null }>(
        'SELECT cloud_target_id AS "cloudTargetId" FROM environments WHERE organization_id = $1 AND id = $2',
        [actor.organizationId, environmentId]);
      if (!environment) throw environmentMissing();
    },
    async requireService(serviceId: string) {
      if (!isUuid(serviceId)) throw serviceMissing();
      await refuseHidden(pool, actor, serviceId, serviceMissing);
      const { rows: [service] } = await pool.query<{ cloudTargetId: string | null }>(`
        SELECT e.cloud_target_id AS "cloudTargetId" FROM managed_resources mr
        JOIN environments e ON (e.organization_id, e.id) = (mr.organization_id, mr.environment_id)
        WHERE mr.organization_id = $1 AND mr.id = $2 AND mr.resource_type = 'service'`,
      [actor.organizationId, serviceId]);
      if (!service) throw serviceMissing();
    },
    /** The installations the signed-in account connected itself. */
    async list() {
      const { rows } = await pool.query<{ id: string; accountLogin: string }>(`
        SELECT i.id, i.account_login AS "accountLogin" FROM github_app_installations i
        WHERE i.organization_id = $1 AND ${githubConnectionExistsSql('i.organization_id', 'i.id', '$2::text')}
        ORDER BY i.account_login, i.id`, [actor.organizationId, account]);
      return rows;
    },
    requireInstallation(installationId: string) {
      return requireGitHubConnection(pool, actor.organizationId, installationId, account);
    },
    /**
     * Called after GitHub confirmed that the person may use the installation: records the
     * installation (once) and gives the signed-in Google account its own connection to it. Another
     * account's connection is left as it is, and so is who connected the installation first.
     */
    async bind(installation: { id: string; accountId: string; accountLogin: string; installer: string }) {
      if (!account) throw new DeploymentConflict('Sign in with a Google account to connect GitHub.');
      // One statement, so the installation and the connection are stored together or not at all.
      const result = await pool.query(`
        WITH installation AS (
          INSERT INTO github_app_installations (id, organization_id, account_id, account_login, connected_by, github_installer)
          VALUES ($1, $2, $3, $4, $5, $6)
          ON CONFLICT (id) DO UPDATE SET account_login = EXCLUDED.account_login
          WHERE github_app_installations.organization_id = EXCLUDED.organization_id
            AND github_app_installations.account_id = EXCLUDED.account_id
          RETURNING organization_id, id
        )
        INSERT INTO github_app_connections (organization_id, installation_id, google_account, github_installer)
        SELECT organization_id, id, $7, $6 FROM installation
        ON CONFLICT (installation_id, google_account) DO UPDATE SET github_installer = EXCLUDED.github_installer`,
      [installation.id, actor.organizationId, installation.accountId, installation.accountLogin, actor.actor,
        installation.installer, account]);
      if (!result.rowCount) throw new DeploymentConflict('This GitHub App installation is already connected.');
    },
  };
}
