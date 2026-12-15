import { requireOverrides, type OverridableWarning } from '../../core/src/overrides';
import { hiddenTargetsOf, visibleApplicationSql } from './project-reach';
import type { Pool, PoolClient } from 'pg';
import { activeStateMoveSql } from './state-location';
import { queuedBehindChanges, waitBrieflyForLocks } from './change-queue';
import { copiedDatabaseCheck, environmentInstallConflict, environmentInstallConflicts } from './install-identity';
import type { ActorContext, CloudTarget } from '@soldeck/core';
import {
  ApplicationConflict, ApplicationNotFound, EnvironmentConflict, EnvironmentNotFound, InvalidEnvironment,
  isUuid, parseApplication, parseEnvironment, parseEnvironmentDeletion, parseEnvironmentName, parseProjectEnvironment,
  changesWaitForReview, parseProtectionTier, parseReviewChanges, pickDefaultEnvironment, reviewChangesOffWarning,
  type Application, type DisconnectedProjectEnvironments, type Environment, type ProjectEnvironment,
} from '../../core/src/applications';

const applicationColumns = 'id, organization_id AS "organizationId", name';
const environmentColumns = `${applicationColumns}, application_id AS "applicationId",
  cloud_target_id AS "cloudTargetId", protection_tier AS "protectionTier", review_changes AS "reviewChanges"`;
const projectEnvironmentColumns = `e.id, e.organization_id AS "organizationId", e.name, e.application_id AS "applicationId",
  e.cloud_target_id AS "cloudTargetId", e.protection_tier AS "protectionTier", e.review_changes AS "reviewChanges",
  a.name AS "applicationName"`;
const ACTIVE_TEARDOWN_STATUSES = `'planning', 'awaiting_confirmation', 'destroying', 'auditing', 'recovery_required'`;

type AuditEntry = {
  id: string;
  actor: string;
  action: string;
  outcome: string;
  details: Record<string, unknown>;
  occurredAt: Date;
};

/** What forgetting a copied environment's record left behind. */
export interface ForgottenEnvironment {
  forgotten: true;
  environmentId: string;
  cloudTargetId: string;
  /** Whether the project is still connected (its page then offers to create a new default environment). */
  projectConnected: boolean;
  remainingEnvironments: number;
}

/** The safety gates that keep Environments from being deleted while they still hold work or resources. */
export async function findEnvironmentBlockingWork(client: Pool | PoolClient, organizationId: string, envIds: string[]): Promise<'active' | 'resources' | 'ownership' | null> {
  const activeWork = await client.query(`
    SELECT 1 FROM environment_teardowns WHERE organization_id = $1 AND environment_id = ANY($2::uuid[])
      AND status IN (${ACTIVE_TEARDOWN_STATUSES})
    UNION ALL
    SELECT 1 FROM structural_changes WHERE organization_id = $1 AND environment_id = ANY($2::uuid[])
      AND status IN ('planning', 'awaiting_confirmation', 'applying', 'recovery_required')
    UNION ALL
    SELECT 1 FROM deployments WHERE organization_id = $1 AND environment_id = ANY($2::uuid[])
      AND status IN ('queued', 'building', 'migrating', 'rolling_out')
    UNION ALL
    SELECT 1 FROM operations WHERE organization_id = $1
      AND (environment_id = ANY($2::uuid[]) OR parameters->>'sourceEnvironmentId' = ANY($2::uuid[]::text[]))
      AND status IN ('awaiting_confirmation', 'queued', 'running')
    UNION ALL
    SELECT 1 FROM database_admin_mutations WHERE organization_id = $1 AND environment_id = ANY($2::uuid[])
      AND reservation_released_at IS NULL
    UNION ALL
    ${activeStateMoveSql('$1', '= ANY($2::uuid[])')}
    LIMIT 1`, [organizationId, envIds]);
  if (activeWork.rowCount) return 'active';
  const activeOwnershipChanges = await client.query(
    `SELECT 1 FROM resource_ownership_changes
     WHERE organization_id = $1 AND environment_id = ANY($2::uuid[])
       AND status NOT IN ('succeeded', 'failed', 'cancelled', 'expired')
     LIMIT 1`,
    [organizationId, envIds],
  );
  if (activeOwnershipChanges.rowCount) return 'ownership';
  const liveResources = await client.query(
    `SELECT 1 FROM managed_resources
     WHERE organization_id = $1 AND environment_id = ANY($2::uuid[])
       AND released_at IS NULL
       AND NOT (status = 'healthy' AND applied_spec IS NULL)
     LIMIT 1`,
    [organizationId, envIds],
  );
  if (liveResources.rowCount) return 'resources';
  return null;
}

export function applications(pool: Pool, scope: string | ActorContext) {
  const organizationId = typeof scope === 'string' ? scope : scope.organizationId;
  /** Projects the signed-in account cannot reach are left out of every list (project-reach.ts). */
  const hidden = hiddenTargetsOf(scope);
  const actorName = typeof scope === 'string' ? 'local operator' : scope.actor;
  async function transaction<T>(run: (client: PoolClient) => Promise<T>, readOnly = false): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query(readOnly ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN');
      const result = await run(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      const constraint = (error as { constraint?: string }).constraint;
      if (constraint === 'application_name_unique') throw new ApplicationConflict('An Application with this name already exists.');
      if (constraint === 'environment_name_unique') throw new EnvironmentConflict('An Environment with this name already exists in this Application.');
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * A change to one Environment asked for by a request. While a change runs in that Environment it
   * answers `waiting_for_change` instead of blocking on the Environment row (change-queue.ts).
   */
  function environmentTransaction<T>(environmentId: string, run: (client: PoolClient) => Promise<T>): Promise<T> {
    if (typeof scope === 'string') return transaction(run);
    return queuedBehindChanges(pool, { organizationId, environmentId, hiddenCloudTargetIds: hidden }, () => transaction(async client => {
      await waitBrieflyForLocks(client);
      return run(client);
    }));
  }

  async function appendAudit(client: PoolClient, applicationId: string, environment: Environment | null,
    action: string, details: Record<string, unknown>) {
    await client.query(`INSERT INTO audit_log (organization_id, application_id, environment_id, cloud_target_id,
      actor, action, outcome, details) VALUES ($1, $2, $3, $4, $5, $6, 'succeeded', $7)`,
    [organizationId, applicationId, environment?.id ?? null, environment?.cloudTargetId ?? null, actorName, action, details]);
  }

  async function findApplication(id: string, client: Pool | PoolClient, lock = false) {
    if (!isUuid(id)) throw new ApplicationNotFound('Application not found.');
    const { rows: [application] } = await client.query<Application>(
      `SELECT ${applicationColumns} FROM applications a
       WHERE a.organization_id = $1 AND a.id = $2
         ${hidden.length ? `AND ${visibleApplicationSql('a', '$3')}` : ''}
       ${lock ? 'FOR UPDATE OF a' : ''}`,
      hidden.length ? [organizationId, id, hidden] : [organizationId, id],
    );
    if (!application) throw new ApplicationNotFound('Application not found.');
    return application;
  }

  /**
   * One Environment by id. An Environment of a project the account cannot reach is answered like
   * one that does not exist, whichever method asks: this store does not rely on the request
   * having been checked first (apps/web/src/project-scope.ts).
   */
  async function findEnvironment(id: string, client: Pool | PoolClient, lock = false) {
    if (!isUuid(id)) throw new EnvironmentNotFound('Environment not found.');
    const { rows: [environment] } = await client.query<Environment>(`SELECT ${environmentColumns}
      FROM environments WHERE organization_id = $1 AND id = $2 ${lock ? 'FOR UPDATE' : ''}`, [organizationId, id]);
    if (!environment || hidden.includes(environment.cloudTargetId)) throw new EnvironmentNotFound('Environment not found.');
    return environment;
  }


  /** "Still has Managed Resources": deleting the record anyway leaves them running in Google Cloud. */
  function resourcesWarning(what: string): OverridableWarning {
    return {
      code: 'in_use',
      message: `${what} still has Managed Resources. Deleting it leaves them running in Google Cloud, `
        + 'and Soldeck stops tracking them. Tear it down first to delete them.',
    };
  }

  type ProjectRow = { id: string; projectId: string; disconnectedAt: Date | null };
  async function findProject(cloudTargetId: string, client: Pool | PoolClient): Promise<ProjectRow> {
    if (!isUuid(cloudTargetId)) throw new EnvironmentNotFound('Project not found.');
    const { rows: [project] } = await client.query<ProjectRow>(`SELECT id, project_id AS "projectId",
      disconnected_at AS "disconnectedAt" FROM cloud_targets WHERE organization_id = $1 AND id = $2`,
    [organizationId, cloudTargetId]);
    // A project the account cannot reach is answered like one that does not exist (see `findEnvironment`).
    if (!project || hidden.includes(project.id)) throw new EnvironmentNotFound('Project not found.');
    return project;
  }

  /** Serializes Environment name and count changes inside one project. */
  async function lockProjectEnvironments(client: PoolClient, cloudTargetId: string) {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
      [`soldeck:project-environments:${organizationId}:${cloudTargetId}`]);
  }

  async function assertNameAvailable(client: PoolClient, environment: { cloudTargetId: string; applicationId: string },
    name: string, exceptId: string | null) {
    const { rows: [taken] } = await client.query<{ here: boolean }>(`SELECT bool_or(cloud_target_id = $2) AS here
      FROM environments WHERE organization_id = $1
      AND (cloud_target_id = $2 OR application_id = $3) AND name = $4 AND ($5::uuid IS NULL OR id <> $5::uuid)
      HAVING count(*) > 0`,
    [organizationId, environment.cloudTargetId, environment.applicationId, name, exceptId]);
    // The name can also be taken by an Environment of the same grouping in another project, which
    // the account may not see. Say where only when it is this project.
    if (taken) throw new EnvironmentConflict(`An environment named "${name}" already exists${taken.here ? ' in this project' : ''}.`);
  }

  async function projectEnvironments(client: Pool | PoolClient, project: ProjectRow): Promise<ProjectEnvironment[]> {
    const { rows } = await client.query<Omit<ProjectEnvironment, 'isDefault'>>(`SELECT ${projectEnvironmentColumns}
      FROM environments e JOIN applications a ON a.organization_id = e.organization_id AND a.id = e.application_id
      WHERE e.organization_id = $1 AND e.cloud_target_id = $2 ORDER BY a.name, a.id, e.name, e.id`,
    [organizationId, project.id]);
    const preferred = pickDefaultEnvironment(project.projectId, rows);
    const conflicts = await environmentInstallConflicts(client, organizationId, rows.map(row => row.id));
    const withFlag = rows.map(row => ({
      ...row, isDefault: row === preferred,
      ...(conflicts.has(row.id) ? { installConflict: conflicts.get(row.id)! } : {}),
    }));
    return [...withFlag.filter(row => row.isDefault), ...withFlag.filter(row => !row.isDefault)];
  }

  /**
   * Sets the Environment's tier, its "Review changes to resources before they are applied" choice,
   * or both, in one transaction: every "Are you sure?" of the request is asked before anything is
   * saved, so a refused request saves nothing. Soldeck's records only: nothing changes in Google
   * Cloud. A change already waiting keeps waiting; a change already applying goes on.
   *
   * Lowering a Protected Environment to Standard keeps reviewing on (a Protected Environment always
   * reviewed its changes), unless the same request turns it off, which asks `review_changes_off`.
   */
  async function setChangeProtection(id: string, input: { protectionTier?: unknown; reviewChanges?: unknown },
    confirmOverrides?: ReadonlySet<string>) {
    return environmentTransaction(id, async client => {
      const previous = await findEnvironment(id, client, true);
      // Both fields are read, and every question below asked, before either is saved.
      const requestedTier = input.protectionTier === undefined ? undefined : parseProtectionTier(input.protectionTier);
      if (input.reviewChanges !== undefined && typeof input.reviewChanges !== 'boolean') {
        throw new InvalidEnvironment('reviewChanges must be true or false.');
      }
      const requestedReview = input.reviewChanges === undefined ? undefined : parseReviewChanges(input.reviewChanges, false);
      if (requestedTier === undefined && requestedReview === undefined) {
        throw new InvalidEnvironment('Send protectionTier, reviewChanges or both.');
      }
      const protectionTier = requestedTier ?? previous.protectionTier;
      const lowering = previous.protectionTier === 'protected' && protectionTier === 'standard';
      const reviewChanges = requestedReview ?? (lowering ? true : previous.reviewChanges === true);
      const tierChanges = protectionTier !== previous.protectionTier;
      const reviewChangesStored = reviewChanges !== (previous.reviewChanges === true);
      if (!tierChanges && !reviewChangesStored) return previous;
      const waitedBefore = changesWaitForReview(previous);
      const waitsAfter = changesWaitForReview({ protectionTier, reviewChanges });
      const accepted = requireOverrides(confirmOverrides, [
        lowering && {
          code: 'protected_environment',
          message: `${previous.name} is a protected Environment. Turning protection off removes the typed-name checks on its changes. `
            + (waitsAfter
              ? 'Its changes still wait for you to review them, and you apply each with one click.'
              : 'Its changes also stop waiting for you: they apply as soon as their preview is ready.'),
        },
        waitedBefore && !waitsAfter && reviewChangesOffWarning(previous.name),
      ]).map(warning => warning.code);
      if (tierChanges) {
        const activeTeardown = await client.query(
          `SELECT 1 FROM environment_teardowns WHERE organization_id = $1 AND environment_id = $2
           AND status IN ('planning', 'awaiting_confirmation', 'destroying', 'auditing', 'recovery_required')`,
          [organizationId, id],
        );
        if (activeTeardown.rowCount) throw new ApplicationConflict('Wait for the Environment teardown before changing its protection tier.');
      }
      const { rows: [environment] } = await client.query<Environment>(`UPDATE environments
        SET protection_tier = $3, review_changes = $4
        WHERE organization_id = $1 AND id = $2 RETURNING ${environmentColumns}`, [organizationId, id, protectionTier, reviewChanges]);
      const acceptedOverrides = accepted.length ? { acceptedOverrides: accepted } : {};
      if (tierChanges) {
        await appendAudit(client, environment.applicationId, environment, 'environment_protection_changed',
          { previousTier: previous.protectionTier, protectionTier, ...acceptedOverrides });
      }
      if (reviewChangesStored) {
        await appendAudit(client, environment.applicationId, environment, 'environment_review_changed',
          { previous: previous.reviewChanges === true, reviewChanges, ...(tierChanges ? {} : acceptedOverrides) });
      }
      return environment;
    });
  }

  return {
    async listApplications() {
      // Left out: a grouping whose Environments are all in projects the signed-in account cannot
      // reach, and an empty grouping named after such a project (shared rule in project-reach.ts).
      const { rows } = await pool.query<Application>(`SELECT ${applicationColumns}
        FROM applications a WHERE a.organization_id = $1
          AND ${visibleApplicationSql('a', '$2')}
        ORDER BY a.name, a.id`, [organizationId, hidden]);
      return rows;
    },

    getApplication(id: string) {
      return findApplication(id, pool);
    },

    async createApplication(input: unknown) {
      const { name } = parseApplication(input);
      return transaction(async client => {
        const { rows: [application] } = await client.query<Application>(`INSERT INTO applications (organization_id, name)
          VALUES ($1, $2) RETURNING ${applicationColumns}`, [organizationId, name]);
        await appendAudit(client, application.id, null, 'application_created', { name });
        return application;
      });
    },

    async renameApplication(id: string, input: unknown) {
      const { name } = parseApplication(input);
      return transaction(async client => {
        const previous = await findApplication(id, client, true);
        if (previous.name === name) return previous;
        const { rows: [application] } = await client.query<Application>(`UPDATE applications SET name = $3
          WHERE organization_id = $1 AND id = $2 RETURNING ${applicationColumns}`, [organizationId, id, name]);
        await appendAudit(client, id, null, 'application_renamed', { previousName: previous.name, name });
        return application;
      });
    },

    /** `confirmOverrides`: the request's accepted warnings (`review_changes_off` for a Standard environment that does not review). */
    async createEnvironment(applicationId: string, input: unknown, confirmOverrides?: ReadonlySet<string>) {
      const { name, cloudTargetId, protectionTier, reviewChanges } = parseEnvironment(input);
      return transaction(async client => {
        await findApplication(applicationId, client);
        // A project the account cannot reach is no project to choose, like an id that names nothing.
        const target = await client.query(`SELECT id FROM cloud_targets
          WHERE organization_id = $1 AND id = $2 AND disconnected_at IS NULL AND NOT (id = ANY($3::uuid[])) FOR SHARE`,
        [organizationId, cloudTargetId, hidden]);
        if (!target.rowCount) throw new InvalidEnvironment('Select a connected project.');
        // Asked before anything is saved, as turning reviewing off in Settings is.
        const accepted = requireOverrides(confirmOverrides, [!reviewChanges && reviewChangesOffWarning(name)]).map(warning => warning.code);
        const { rows: [environment] } = await client.query<Environment>(`INSERT INTO environments
          (organization_id, application_id, cloud_target_id, name, protection_tier, review_changes)
          VALUES ($1, $2, $3, $4, $5, $6) RETURNING ${environmentColumns}`,
        [organizationId, applicationId, cloudTargetId, name, protectionTier, reviewChanges]);
        await appendAudit(client, applicationId, environment, 'environment_created', {
          name, protectionTier, reviewChanges, ...(accepted.length ? { acceptedOverrides: accepted } : {}),
        });
        return environment;
      });
    },

    async listEnvironments(applicationId: string) {
      await findApplication(applicationId, pool);
      const { rows } = await pool.query<Environment>(`SELECT ${environmentColumns} FROM environments
        WHERE organization_id = $1 AND application_id = $2 AND NOT (cloud_target_id = ANY($3::uuid[]))
        ORDER BY name, id`, [organizationId, applicationId, hidden]);
      return rows;
    },

    getEnvironmentOverview(id: string) {
      return transaction(async client => {
        const environment = await findEnvironment(id, client);
        const { rows: [cloudTarget] } = await client.query<CloudTarget & { disconnectedAt: Date | null; googleDeletedAt: Date | null }>(`SELECT id,
          organization_id AS "organizationId", project_id AS "projectId", display_name AS "displayName",
          default_region AS "defaultRegion", status, diagnostics, disconnected_at AS "disconnectedAt",
          google_deleted_at AS "googleDeletedAt"
          FROM cloud_targets WHERE organization_id = $1 AND id = $2`, [organizationId, environment.cloudTargetId]);
        const { rows: recentAuditEntries } = await client.query<AuditEntry>(`SELECT id, actor, action, outcome, details,
          occurred_at AS "occurredAt" FROM audit_log WHERE organization_id = $1 AND environment_id = $2
          ORDER BY id DESC LIMIT 10`, [organizationId, id]);
        const installConflict = await environmentInstallConflict(client, organizationId, environment.id);
        return {
          environment: installConflict ? { ...environment, installConflict } : environment, cloudTarget, recentAuditEntries,
          managedResources: [] as never[],
          recentDeployments: [] as never[],
          recentOperations: [] as never[],
        };
      }, true);
    },

    setChangeProtection,

    /** The tier only; see `setChangeProtection`. */
    async setProtectionTier(id: string, value: unknown, confirmOverrides?: ReadonlySet<string>) {
      return setChangeProtection(id, { protectionTier: value ?? null }, confirmOverrides);
    },

    /** "Review changes to resources before they are applied" only; see `setChangeProtection`. */
    async setReviewChanges(id: string, value: unknown, confirmOverrides?: ReadonlySet<string>) {
      return setChangeProtection(id, { reviewChanges: value ?? null }, confirmOverrides);
    },

    /** Every Environment of one project across all internal groupings, default first. Works while disconnected. */
    async listProjectEnvironments(cloudTargetId: string): Promise<ProjectEnvironment[]> {
      return projectEnvironments(pool, await findProject(cloudTargetId, pool));
    },

    /** The Environment `/projects/{id}` opens, or null when the project has none. */
    async findDefaultProjectEnvironment(cloudTargetId: string): Promise<ProjectEnvironment | null> {
      const [first] = await projectEnvironments(pool, await findProject(cloudTargetId, pool));
      return first?.isDefault ? first : null;
    },

    /** Disconnected projects that still own Environments, newest disconnect first. */
    async listDisconnectedProjectEnvironments(): Promise<DisconnectedProjectEnvironments[]> {
      const { rows: projects } = await pool.query<ProjectRow & { displayName: string; disconnectedAt: Date }>(`SELECT ct.id,
        ct.project_id AS "projectId", ct.display_name AS "displayName", ct.disconnected_at AS "disconnectedAt"
        FROM cloud_targets ct WHERE ct.organization_id = $1 AND ct.disconnected_at IS NOT NULL
          -- A project deleted in Google Cloud is listed with the deleted projects, not here.
          AND ct.google_deleted_at IS NULL
          AND NOT (ct.id = ANY($2::uuid[]))
          AND EXISTS (SELECT 1 FROM environments e WHERE e.organization_id = ct.organization_id AND e.cloud_target_id = ct.id)
        ORDER BY ct.disconnected_at DESC, ct.project_id, ct.id`, [organizationId, hidden]);
      return Promise.all(projects.map(async project => ({
        id: project.id,
        projectId: project.projectId,
        displayName: project.displayName,
        disconnectedAt: project.disconnectedAt,
        environments: await projectEnvironments(pool, project),
      })));
    },

    /**
     * Adds an Environment to a connected project. It goes into the grouping named after the GCP
     * project ID, which is created when missing. Names are unique within the project.
     */
    async createProjectEnvironment(cloudTargetId: string, input: unknown, confirmOverrides?: ReadonlySet<string>): Promise<Environment> {
      const { name, protectionTier, reviewChanges } = parseProjectEnvironment(input);
      return transaction(async client => {
        const project = await findProject(cloudTargetId, client);
        await client.query(`SELECT 1 FROM cloud_targets WHERE organization_id = $1 AND id = $2 FOR SHARE`,
          [organizationId, project.id]);
        if (project.disconnectedAt !== null) throw new InvalidEnvironment('Reconnect this project before adding an environment.');
        await lockProjectEnvironments(client, project.id);
        const { rows: [created] } = await client.query<Application>(`INSERT INTO applications (organization_id, name)
          VALUES ($1, $2) ON CONFLICT (organization_id, name) DO NOTHING RETURNING ${applicationColumns}`,
        [organizationId, project.projectId]);
        if (created) await appendAudit(client, created.id, null, 'application_created', { name: created.name });
        const application = created ?? (await client.query<Application>(`SELECT ${applicationColumns} FROM applications
          WHERE organization_id = $1 AND name = $2`, [organizationId, project.projectId])).rows[0];
        await assertNameAvailable(client, { cloudTargetId: project.id, applicationId: application.id }, name, null);
        // Asked before anything is saved (the transaction holds the grouping it may have created), as turning reviewing off in Settings is.
        const accepted = requireOverrides(confirmOverrides, [!reviewChanges && reviewChangesOffWarning(name)]).map(warning => warning.code);
        const { rows: [environment] } = await client.query<Environment>(`INSERT INTO environments
          (organization_id, application_id, cloud_target_id, name, protection_tier, review_changes)
          VALUES ($1, $2, $3, $4, $5, $6) RETURNING ${environmentColumns}`,
        [organizationId, application.id, project.id, name, protectionTier, reviewChanges]);
        await appendAudit(client, application.id, environment, 'environment_created', {
          name, protectionTier, reviewChanges, ...(accepted.length ? { acceptedOverrides: accepted } : {}),
        });
        return environment;
      });
    },

    async renameEnvironment(id: string, input: unknown): Promise<Environment> {
      const { name } = parseEnvironmentName(input);
      return environmentTransaction(id, async client => {
        const previous = await findEnvironment(id, client, true);
        if (previous.name === name) return previous;
        const activeTeardown = await client.query(
          `SELECT 1 FROM environment_teardowns WHERE organization_id = $1 AND environment_id = $2
           AND status IN (${ACTIVE_TEARDOWN_STATUSES})`,
          [organizationId, id],
        );
        if (activeTeardown.rowCount) throw new EnvironmentConflict('Wait for the environment teardown before renaming it.');
        await lockProjectEnvironments(client, previous.cloudTargetId);
        await assertNameAvailable(client, previous, name, id);
        const { rows: [environment] } = await client.query<Environment>(`UPDATE environments SET name = $3
          WHERE organization_id = $1 AND id = $2 RETURNING ${environmentColumns}`, [organizationId, id, name]);
        await appendAudit(client, environment.applicationId, environment, 'environment_renamed',
          { previousName: previous.name, name });
        return environment;
      });
    },

    /**
     * Deletes one Environment record after the same safety gates as deleting a grouping. The
     * grouping itself stays. Deleting the only Environment of a connected project asks first
     * (`only_environment`): the project page then offers to create a new default Environment.
     */
    async deleteEnvironment(id: string, input: unknown, confirmOverrides?: ReadonlySet<string>): Promise<void> {
      const { confirmationText } = parseEnvironmentDeletion(input);
      return environmentTransaction(id, async client => {
        const environment = await findEnvironment(id, client, true);
        if (confirmationText !== environment.name) {
          throw new InvalidEnvironment(`Type ${environment.name} to confirm deleting this environment.`);
        }
        const blocker = await findEnvironmentBlockingWork(client, organizationId, [id]);
        if (blocker === 'active') throw new EnvironmentConflict('Wait for active operations in this environment before deleting it.');
        if (blocker === 'ownership') {
          throw new EnvironmentConflict('Resolve active ownership changes in this environment before deleting it.');
        }
        const copied = await copiedDatabaseCheck(client, organizationId, [environment.id]);
        await lockProjectEnvironments(client, environment.cloudTargetId);
        const { rows: [project] } = await client.query<{ connected: boolean; remaining: number }>(`SELECT
          ct.disconnected_at IS NULL AS connected,
          (SELECT count(*)::int FROM environments e WHERE e.organization_id = ct.organization_id
            AND e.cloud_target_id = ct.id AND e.id <> $3) AS remaining
          FROM cloud_targets ct WHERE ct.organization_id = $1 AND ct.id = $2`,
        [organizationId, environment.cloudTargetId, id]);
        const accepted = requireOverrides(confirmOverrides, [
          copied.warning, blocker === 'resources' && resourcesWarning(`The ${environment.name} environment`),
          project?.connected && project.remaining === 0 && {
            code: 'only_environment',
            message: `${environment.name} is the only environment of this project. `
              + 'The project page then offers to create a new empty one named default.',
          },
        ]).map(warning => warning.code);
        try {
          await client.query(`DELETE FROM environments WHERE organization_id = $1 AND id = $2`, [organizationId, id]);
        } catch (error) {
          // History that must outlive the environment (for example Blueprint launches) still points at it.
          if ((error as { code?: string }).code === '23503') {
            throw new EnvironmentConflict('This environment still has history that keeps it from being deleted.');
          }
          throw error;
        }
        await appendAudit(client, environment.applicationId, environment, 'environment_deleted',
          { name: environment.name, protectionTier: environment.protectionTier, ...(accepted.length ? { acceptedOverrides: accepted } : {}) });
      });
    },

    /**
     * "Forget this environment": for an environment that came from another install's database (in
     * install conflict) only. Removes just its record in Soldeck and the rows that belong to it, in
     * one transaction. Database only: no GCP call, no queued job, no teardown, no state change. Its
     * cloud resources stay exactly as they are. An environment that is not in conflict
     * is refused (the normal rule applies there: tear it down, then delete it).
     *
     * Work recorded for it that never ran here (waiting, queued or needing recovery) is closed as
     * failed or cancelled first, so nothing can pick it up once the environment, and with it the
     * install-conflict gate, is gone. Its managed-resource records, teardowns, changes, deployments
     * and Blueprint launches go with it (foreign-key cascades). History rows that only name it
     * (operations, Activity) stay.
     */
    async forgetCopiedEnvironment(id: string, input: unknown): Promise<ForgottenEnvironment> {
      const { confirmationText } = parseEnvironmentDeletion(input);
      return environmentTransaction(id, async client => {
        const environment = await findEnvironment(id, client, true);
        const conflict = await environmentInstallConflict(client, organizationId, environment.id);
        if (!conflict) {
          throw new EnvironmentConflict('Only an environment from another install\'s database can be forgotten. '
            + 'To remove this one, tear down its resources first, then delete it.');
        }
        if (confirmationText !== environment.name) {
          throw new InvalidEnvironment(`Type ${environment.name} to confirm forgetting this environment.`);
        }
        await lockProjectEnvironments(client, environment.cloudTargetId);
        const closed = 'Soldeck forgot this environment (it came from another install\'s database). Nothing was changed in Google Cloud.';
        const { rows: [counts] } = await client.query<{ managedResources: number }>(`SELECT
          (SELECT count(*)::int FROM managed_resources WHERE organization_id = $1 AND environment_id = $2) AS "managedResources"`,
        [organizationId, id]);
        const operations = await client.query(`UPDATE operations SET status = 'failed', error_message = $3,
            completed_at = COALESCE(completed_at, clock_timestamp()), confirmation_token = NULL,
            worker_lease_token = NULL, worker_lease_expires_at = NULL, reconcile_after = NULL
          WHERE organization_id = $1 AND (environment_id = $2 OR parameters->>'sourceEnvironmentId' = $2::text)
            AND status IN ('awaiting_confirmation', 'queued', 'running')`, [organizationId, id, closed]);
        const mutations = await client.query(`UPDATE database_admin_mutations SET status = 'failed', failure_reason = $3,
            completed_at = COALESCE(completed_at, clock_timestamp()),
            reservation_released_at = COALESCE(reservation_released_at, clock_timestamp()),
            worker_lease_token = NULL, worker_lease_expires_at = NULL, reconcile_after = NULL, updated_at = clock_timestamp()
          WHERE organization_id = $1 AND environment_id = $2
            AND (status IN ('running', 'recovery_required') OR reservation_released_at IS NULL)`, [organizationId, id, closed]);
        const ownership = await client.query(`UPDATE resource_ownership_changes SET status = 'cancelled', error_message = $3,
            completed_at = COALESCE(completed_at, clock_timestamp())
          WHERE organization_id = $1 AND environment_id = $2
            AND status NOT IN ('succeeded', 'failed', 'cancelled', 'expired')`, [organizationId, id, closed]);
        await client.query(`DELETE FROM blueprint_launches WHERE organization_id = $1 AND environment_id = $2`, [organizationId, id]);
        await client.query(`DELETE FROM environments WHERE organization_id = $1 AND id = $2`, [organizationId, id]);
        const { rows: [project] } = await client.query<{ connected: boolean; remaining: number }>(`SELECT
          ct.disconnected_at IS NULL AS connected,
          (SELECT count(*)::int FROM environments e WHERE e.organization_id = ct.organization_id AND e.cloud_target_id = ct.id) AS remaining
          FROM cloud_targets ct WHERE ct.organization_id = $1 AND ct.id = $2`, [organizationId, environment.cloudTargetId]);
        await appendAudit(client, environment.applicationId, environment, 'environment_record_forgotten', {
          name: environment.name, reason: conflict.reason, conflictKind: conflict.kind, otherInstallId: conflict.otherInstallId,
          managedResourceRecords: counts?.managedResources ?? 0, closedOperations: operations.rowCount ?? 0,
          closedDatabaseAdminMutations: mutations.rowCount ?? 0, cancelledOwnershipChanges: ownership.rowCount ?? 0,
          cloudResourcesChanged: false,
        });
        return {
          forgotten: true as const, environmentId: environment.id, cloudTargetId: environment.cloudTargetId,
          projectConnected: Boolean(project?.connected), remainingEnvironments: project?.remaining ?? 0,
        };
      });
    },
  };
}
