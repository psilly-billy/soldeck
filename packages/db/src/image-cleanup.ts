import type { Pool, PoolClient } from 'pg';
import type { PgBoss } from 'pg-boss';
import {
  effectiveImageCleanup, parseImageCleanupSettings, type ImageCleanupSettings,
} from '../../core/src/image-cleanup';
import { EnvironmentNotFound, isUuid } from '../../core/src/applications';
import type { ActorContext } from '../../core/src/actor';
import { hiddenTargetsOf } from './project-reach';

/**
 * The image cleanup choices of Environments (migration 059) and the Activity entries of the image
 * cleanup. Soldeck's records only: the Google side is packages/gcp/src/image-cleanup.ts.
 */

const settingsColumns = `e.image_keep_count AS "keepCount", e.image_keep_days AS "keepDays", e.image_cleanup_dry_run AS "dryRun"`;

export interface EnvironmentImageCleanup {
  environmentId: string;
  environmentName: string;
  applicationId: string;
  cloudTargetId: string;
  projectId: string;
  region: string;
  protectionTier: 'standard' | 'protected';
  disconnected: boolean;
  /** This Environment's own choice. */
  settings: ImageCleanupSettings;
  /** What the shared repository follows: the most careful choice of every Environment in the same project and region. */
  effective: ImageCleanupSettings;
  /** The other Environments that share the repository, by name. */
  sharedWith: string[];
}

interface Row extends ImageCleanupSettings {
  environmentId: string;
  environmentName: string;
  applicationId: string;
  cloudTargetId: string;
  projectId: string;
  region: string;
  protectionTier: 'standard' | 'protected';
  disconnected: boolean;
}

/** Every Environment whose project and region is this repository's, with its choice. */
async function sharingEnvironments(db: Pool | PoolClient, projectId: string, region: string) {
  const { rows } = await db.query<ImageCleanupSettings & { id: string; name: string }>(
    `SELECT e.id, e.name, ${settingsColumns}
     FROM environments e
     JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (e.organization_id, e.cloud_target_id)
     WHERE ct.project_id = $1 AND ct.default_region = $2
     ORDER BY e.name, e.id`, [projectId, region]);
  return rows;
}

/** The settings a new repository in this project and region gets: the most careful choice of its Environments. */
export async function imageCleanupForRepository(db: Pool | PoolClient, projectId: string, region: string): Promise<ImageCleanupSettings> {
  return effectiveImageCleanup(await sharingEnvironments(db, projectId, region));
}

/**
 * The text of Soldeck's records that name revisions or images of this repository; a revision or an
 * image named anywhere in it is kept:
 * - in the repository's project: every deploy, rollback, traffic change and change to resources
 *   that is waiting, approved or running, each service's active deploy, and the traffic Soldeck
 *   keeps to restore;
 * - in any project: deploys that are active or not finished, changes not finished, and the specs
 *   of resources Soldeck manages, that name an image of this repository (an Environment in another
 *   project may deploy one).
 * A change not finished includes the first image it carries for a new service (`github_deploy`):
 * that image has no deployment until the service is set up, and it may be one another service's
 * package holds (a service copied to another environment starts from the image of its source).
 */
export async function imageCleanupReferences(db: Pool | PoolClient, projectId: string, region: string): Promise<string[]> {
  const host = `${region}-docker.pkg.dev/${projectId}/%`;
  const { rows } = await db.query<{ text: string }>(
    `SELECT concat_ws(' ', d.revision_name, d.image, d.source_config::text) AS text
     FROM deployments d
     JOIN environments e ON (e.organization_id, e.id) = (d.organization_id, d.environment_id)
     JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (e.organization_id, e.cloud_target_id)
     WHERE (d.active OR d.status NOT IN ('succeeded', 'failed', 'rolled_back'))
       AND (ct.project_id = $1 OR concat_ws(' ', d.image, d.source_config::text) LIKE '%' || $3)
     UNION ALL
     SELECT concat_ws(' ', o.resource_name, o.preview_summary, o.parameters::text)
     FROM operations o
     JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (o.organization_id, o.cloud_target_id)
     WHERE ct.project_id = $1 AND o.status NOT IN ('succeeded', 'failed', 'cancelled', 'expired', 'discarded')
     UNION ALL
     SELECT concat_ws(' ', sc.diff_summary::text, sc.plan_output, sc.github_deploy::text)
     FROM structural_changes sc
     JOIN environments e ON (e.organization_id, e.id) = (sc.organization_id, sc.environment_id)
     JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (e.organization_id, e.cloud_target_id)
     WHERE sc.status NOT IN ('succeeded', 'failed', 'discarded')
       AND (ct.project_id = $1 OR concat_ws(' ', sc.diff_summary::text, sc.plan_output, sc.github_deploy::text) LIKE '%' || $3)
     UNION ALL
     SELECT concat_ws(' ', mr.spec::text, mr.applied_spec::text)
     FROM managed_resources mr
     WHERE mr.released_at IS NULL AND concat_ws(' ', mr.spec::text, mr.applied_spec::text) LIKE '%' || $3
     UNION ALL
     SELECT concat_ws(' ', stc.last_verified_traffic::text, stc.previous_traffic::text)
     FROM service_traffic_controls stc
     WHERE stc.project_id = $1 AND stc.region = $2`, [projectId, region, host]);
  return rows.map(row => row.text).filter(Boolean);
}

/**
 * What one apply may touch, from Soldeck's records: the services Soldeck manages for this
 * Environment (Cloud Run names, not adopted or released ones) — never those of another Environment
 * that shares the repository — and `imageCleanupReferences`.
 */
export async function revisionCleanupScope(db: Pool | PoolClient, environmentId: string, projectId: string,
  region: string): Promise<{ services: string[]; references: string[] }> {
  const { rows: services } = await db.query<{ name: string }>(
    `SELECT DISTINCT mr.name
     FROM managed_resources mr
     JOIN environments e ON (e.organization_id, e.id) = (mr.organization_id, mr.environment_id)
     JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (e.organization_id, e.cloud_target_id)
     WHERE e.id = $1 AND ct.project_id = $2 AND ct.default_region = $3 AND mr.resource_type = 'service'
       AND mr.adoption IS NULL AND mr.released_at IS NULL
     ORDER BY mr.name`, [environmentId, projectId, region]);
  return { services: services.map(row => row.name), references: await imageCleanupReferences(db, projectId, region) };
}

/** Connected projects' repositories (project and default region) the signed-in account can reach, for the regular check of the marks. */
export async function imageRepositoriesToCheck(db: Pool | PoolClient, hiddenCloudTargetIds: readonly string[]): Promise<{ projectId: string; region: string }[]> {
  const { rows } = await db.query<{ projectId: string; region: string }>(
    `SELECT DISTINCT project_id AS "projectId", default_region AS "region"
     FROM cloud_targets
     WHERE disconnected_at IS NULL AND status = 'healthy' AND default_region IS NOT NULL AND NOT (id = ANY($1::uuid[]))
     ORDER BY 1, 2`, [hiddenCloudTargetIds]);
  return rows;
}

export function imageCleanupStore(pool: Pool, scope: ActorContext) {
  const { organizationId } = scope;
  const hidden = hiddenTargetsOf(scope);

  async function find(db: Pool | PoolClient, environmentId: string, lock = false): Promise<EnvironmentImageCleanup> {
    if (!isUuid(environmentId)) throw new EnvironmentNotFound('Environment not found.');
    const { rows: [row] } = await db.query<Row>(
      `SELECT e.id AS "environmentId", e.name AS "environmentName", e.application_id AS "applicationId",
         e.cloud_target_id AS "cloudTargetId", ct.project_id AS "projectId", ct.default_region AS "region",
         e.protection_tier AS "protectionTier", ct.disconnected_at IS NOT NULL AS "disconnected", ${settingsColumns}
       FROM environments e
       JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (e.organization_id, e.cloud_target_id)
       WHERE e.organization_id = $1 AND e.id = $2 ${lock ? 'FOR UPDATE OF e' : ''}`, [organizationId, environmentId]);
    // An Environment of a project the account cannot reach is not found (docs/adr/0006).
    if (!row || hidden.includes(row.cloudTargetId)) throw new EnvironmentNotFound('Environment not found.');
    const sharing = await sharingEnvironments(db, row.projectId, row.region);
    const { keepCount, keepDays, dryRun, ...rest } = row;
    return {
      ...rest,
      settings: { keepCount, keepDays, dryRun },
      effective: effectiveImageCleanup(sharing),
      sharedWith: sharing.filter(entry => entry.id !== row.environmentId).map(entry => entry.name),
    };
  }

  async function audit(db: Pool | PoolClient, environment: Pick<EnvironmentImageCleanup, 'applicationId' | 'environmentId' | 'cloudTargetId'>,
    action: string, outcome: 'queued' | 'succeeded' | 'partial' | 'failed', details: Record<string, unknown>) {
    await db.query(`INSERT INTO audit_log (organization_id, application_id, environment_id, cloud_target_id,
      actor, action, outcome, details) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [organizationId, environment.applicationId, environment.environmentId, environment.cloudTargetId, scope.actor, action, outcome, details]);
  }

  /** The apply's entry in the Environment it was asked from and in every other Environment that shares the repository. */
  async function auditShared(environment: EnvironmentImageCleanup, outcome: 'succeeded' | 'partial' | 'failed', details: Record<string, unknown>) {
    const { rows } = await pool.query<{ applicationId: string; environmentId: string; cloudTargetId: string }>(
      `SELECT e.application_id AS "applicationId", e.id AS "environmentId", e.cloud_target_id AS "cloudTargetId"
       FROM environments e
       JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (e.organization_id, e.cloud_target_id)
       WHERE e.organization_id = $1 AND ct.project_id = $2 AND ct.default_region = $3 AND e.id <> $4`,
      [organizationId, environment.projectId, environment.region, environment.environmentId]);
    await audit(pool, environment, 'image_cleanup_applied', outcome, details);
    for (const other of rows) await audit(pool, other, 'image_cleanup_applied', outcome, { ...details, appliedFrom: environment.environmentName });
  }

  return {
    get: (environmentId: string) => find(pool, environmentId),

    /** Saves the Environment's choice. Soldeck's records only: Google Cloud changes when the preview is applied. */
    async save(environmentId: string, input: unknown): Promise<EnvironmentImageCleanup> {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const previous = await find(client, environmentId, true);
        const settings = parseImageCleanupSettings(input, previous.settings);
        if (settings.keepCount === previous.settings.keepCount && settings.keepDays === previous.settings.keepDays &&
            settings.dryRun === previous.settings.dryRun) {
          await client.query('COMMIT');
          return previous;
        }
        await client.query(`UPDATE environments SET image_keep_count = $3, image_keep_days = $4, image_cleanup_dry_run = $5
          WHERE organization_id = $1 AND id = $2`, [organizationId, environmentId, settings.keepCount, settings.keepDays, settings.dryRun]);
        const saved = await find(client, environmentId);
        await audit(client, saved, 'environment_image_cleanup_changed', 'succeeded', { previous: previous.settings, settings });
        await client.query('COMMIT');
        return saved;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    },

    /** The services and pending work that decide which old revisions the cleanup may delete. */
    revisionScope: (environment: EnvironmentImageCleanup) =>
      revisionCleanupScope(pool, environment.environmentId, environment.projectId, environment.region),

    /** Soldeck's records read again, right before each revision delete of an apply. */
    references: (environment: EnvironmentImageCleanup) => imageCleanupReferences(pool, environment.projectId, environment.region),

    /**
     * Queues the apply of the preview with `previewToken` for the worker, which runs it in the
     * background (`runImageCleanupWorker`) and records each step in Activity.
     */
    async requestApply(environment: EnvironmentImageCleanup, previewToken: string, boss: PgBoss,
      locationPolicy?: ImageCleanupLocationPolicy): Promise<void> {
      const job: ImageCleanupJob = {
        organizationId, environmentId: environment.environmentId, actor: scope.actor, previewToken, ...(locationPolicy ? { locationPolicy } : {}),
      };
      const id = await boss.send(IMAGE_CLEANUP_QUEUE, job);
      if (!id) throw new Error('The image cleanup could not be queued.');
      await audit(pool, environment, 'image_cleanup_apply_requested', 'queued',
        { projectId: environment.projectId, region: environment.region, settings: environment.effective });
    },

    /** One Activity entry per revision the cleanup deleted, written as soon as it is gone. */
    async recordRevisionDeleted(environment: EnvironmentImageCleanup, revision: {
      projectId: string; region: string; service: string; revision: string; createTime: string; finished: boolean;
    }): Promise<void> {
      await audit(pool, environment, 'cloud_run_revision_deleted', 'succeeded', revision);
    },

    /**
     * Runs `apply` while no other apply of the same repository runs (a session lock on this
     * install's database), and records the outcome in Activity: 'partial' when `details` names
     * problems (a read was incomplete, so no image was marked), with the problems in the entry.
     */
    async withRepositoryLock<T>(environment: EnvironmentImageCleanup, apply: () => Promise<T>,
      details: (result: T) => Record<string, unknown>): Promise<T | 'busy'> {
      return withImageRepositoryLock(pool, environment.projectId, environment.region, async () => {
        const base = { projectId: environment.projectId, region: environment.region, settings: environment.effective };
        try {
          const result = await apply();
          const recorded = details(result);
          const problems = Array.isArray(recorded.problems) ? recorded.problems : [];
          await auditShared(environment, problems.length ? 'partial' : 'succeeded', { ...base, ...recorded });
          return result;
        } catch (error) {
          await auditShared(environment, 'failed', { ...base, errorMessage: error instanceof Error ? error.message : 'Image cleanup failed.' });
          throw error;
        }
      });
    },
  };
}

/**
 * One image cleanup run per repository at a time (the user's apply, or the refresh after a deploy),
 * held as a session lock on this install's database. Returns 'busy' when another one runs.
 */
export async function withImageRepositoryLock<T>(pool: Pool, projectId: string, region: string, run: () => Promise<T>): Promise<T | 'busy'> {
  const client = await pool.connect();
  const key = `image-cleanup/${projectId}/${region}`;
  try {
    const { rows: [lock] } = await client.query<{ locked: boolean }>('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked', [key]);
    if (!lock.locked) return 'busy';
    try {
      return await run();
    } finally {
      await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [key]);
    }
  } finally {
    client.release();
  }
}

/** The queue of image cleanup applies, run by the worker in the background. */
export const IMAGE_CLEANUP_QUEUE = 'image-cleanup-apply';
/** One apply deletes at most 50 revisions with up to a minute's wait each; past this, pg-boss gives up on it. */
const IMAGE_CLEANUP_JOB_SECONDS = 3600;

/** The project's location policy as the apply request read it (apps/worker `readLocationPolicy`). */
export type ImageCleanupLocationPolicy = { kind: 'none' } | { kind: 'limits' } | { kind: 'unreadable'; reason: string };

export interface ImageCleanupJob {
  organizationId: string;
  environmentId: string;
  actor: string;
  previewToken: string;
  /** Set when the request read it: the worker then does not read it again. */
  locationPolicy?: ImageCleanupLocationPolicy;
}

/** The Google side of an apply (packages/gcp/src/image-cleanup.ts `applyImageCleanup`). */
export type ImageCleanupApplyPort = (input: {
  projectId: string;
  region: string;
  settings: ImageCleanupSettings;
  previewToken: string;
  locationPolicy?: ImageCleanupLocationPolicy;
  scope: { services: string[]; references: string[] };
  readReferences: () => Promise<readonly string[]>;
  onRevisionDeleted: (revision: { projectId: string; region: string; service: string; revision: string; createTime: string; finished: boolean }) => Promise<void>;
}) => Promise<{ marked: number; unmarked: number; revisionsDeleted: unknown[]; revisionsKept: unknown[];
  plan: { deleteCount: number } | null; revisions: { remaining: number } | null;
  /** Why the apply could not mark images (incomplete reads); recorded in Activity. */
  problems?: string[] }>;

/**
 * Runs one queued apply as the account that asked for it, under the repository lock. Every outcome
 * is in Activity: each deleted revision, then the apply, succeeded or failed (also "busy").
 */
export async function runImageCleanupJob(pool: Pool, apply: ImageCleanupApplyPort, job: ImageCleanupJob,
  hiddenCloudTargetIds: readonly string[] = []): Promise<void> {
  const store = imageCleanupStore(pool, { actor: job.actor, organizationId: job.organizationId, hiddenCloudTargetIds: [...hiddenCloudTargetIds] });
  let environment: EnvironmentImageCleanup;
  try {
    environment = await store.get(job.environmentId);
  } catch (error) {
    if (error instanceof EnvironmentNotFound) return;
    throw error;
  }
  const busy = await store.withRepositoryLock(environment, async () => {
    if (environment.disconnected) throw new Error('The GCP project was disconnected before the image cleanup ran. Reconnect it, then apply again.');
    return apply({
      projectId: environment.projectId, region: environment.region, settings: environment.effective, previewToken: job.previewToken,
      ...(job.locationPolicy ? { locationPolicy: job.locationPolicy } : {}),
      scope: await store.revisionScope(environment),
      readReferences: () => store.references(environment),
      onRevisionDeleted: revision => store.recordRevisionDeleted(environment, revision),
    });
  }, applied => ({
    marked: applied.marked, unmarked: applied.unmarked, deleteCount: applied.plan?.deleteCount ?? 0,
    revisionsDeleted: applied.revisionsDeleted.length, revisionsKept: applied.revisionsKept, revisionsRemaining: applied.revisions?.remaining ?? 0,
    ...(applied.problems?.length ? { problems: applied.problems } : {}),
  })).catch(() => null);
  if (busy === 'busy') {
    await pool.query(`INSERT INTO audit_log (organization_id, application_id, environment_id, cloud_target_id, actor, action, outcome, details)
      VALUES ($1, $2, $3, $4, $5, 'image_cleanup_applied', 'failed', $6)`,
    [job.organizationId, environment.applicationId, environment.environmentId, environment.cloudTargetId, job.actor,
      { projectId: environment.projectId, region: environment.region,
        errorMessage: 'Another image cleanup of this repository was running, so this one did not start. Apply again.' }]);
  }
}

/** One apply at a time per job: it is not tried again (its preview would be stale), and pg-boss gives up after an hour. */
export async function ensureImageCleanupQueue(boss: PgBoss): Promise<void> {
  await boss.createQueue(IMAGE_CLEANUP_QUEUE, { expireInSeconds: IMAGE_CLEANUP_JOB_SECONDS, retryLimit: 0 });
}

/** Runs queued image cleanup applies in the worker. */
export async function runImageCleanupWorker(pool: Pool, boss: PgBoss, apply: ImageCleanupApplyPort,
  hidden: () => Promise<readonly string[]> = async () => []): Promise<void> {
  await ensureImageCleanupQueue(boss);
  await boss.work<ImageCleanupJob>(IMAGE_CLEANUP_QUEUE, { pollingIntervalSeconds: 2 }, async ([job]) => {
    if (job) await runImageCleanupJob(pool, apply, job.data, await hidden());
  });
}
