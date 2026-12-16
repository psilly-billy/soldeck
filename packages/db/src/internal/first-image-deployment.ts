/** The first deploy of a new service from an image, queued when its structural change is applied. */
import { allowInstallConflictInTransaction } from '../install-identity';
import type { PoolClient } from 'pg';
import type { PgBoss } from 'pg-boss';
import { startedByDetails, startedByOperator } from '../../../core/src/started-by';
import {
  DeploymentConflict, rolloutModeFor, type Deployment, type DeploymentMode,
  type DeploymentSource, type DeploymentSourceConfig,
} from '../../../core/src/deployments';
import {
  describeDeployedImage, parsePinnedImage, pullThroughCreationNotice, pullThroughRepositoryOfImage,
} from '../../../core/src/image-reference';
import {
  branchPollInterval, type EnvironmentTarget, columns, findResource, readPromotionControl,
  protectedServiceEnvironment, appendAudit, insertDeployment,
} from './deployment-records';

/**
 * The first deploy of a new service from a container image, kept on its set-up change
 * (`structural_changes.github_deploy`, which holds the first deploy of a new service whatever its
 * source; rows without `kind` are GitHub deploys). Written by `upsertService` with `firstImage`.
 */
export interface FirstImageDeployIntent {
  kind: 'image';
  /** The pinned image (by digest), resolved when the service was asked for. */
  image: string;
  /** The tag the user gave, when it was resolved to `image`; absent for a digest and on older requests. */
  imageReference?: string;
  /**
   * The user approved creating Soldeck's remote repository the image is pulled through (it did not
   * exist when the service was asked for). The preview of the setup says so, and the deploy creates it.
   */
  createPullThroughRepository?: true;
  /** Send 100% of traffic to the new revision. Never true for a Protected environment. */
  promote: boolean;
  actor: string;
  /** The Protected environment name typed as the confirmation, or null in a standard environment. */
  protectedName: string | null;
}

/**
 * Why a first deploy kept on a set-up change will never run (`github_deploy.ended`). Only the newest
 * change of a service that is not set up yet carries it, and it is used at most once
 * (`firstDeploymentId`). `handed_on`: a later change of the service took it over. `replaced`: a later
 * request named its own first image. `superseded`: a later change of the service does not carry it.
 * `setup_incomplete`: the setup reached Google Cloud but did not finish, so the service is set up
 * and its next changes are ordinary settings changes. `discarded`: the change was discarded.
 * `already_deployed`: the service had a deployment when its setup finished.
 */
export type FirstDeployEnd = 'handed_on' | 'replaced' | 'superseded' | 'setup_incomplete' | 'discarded' | 'already_deployed';

/**
 * The sentence the preview of a change shows when applying it also deploys a first image, with
 * the decision `queueFirstImageDeployment` will make against the environment as it is now.
 */
export async function firstImagePreviewNote(client: PoolClient, organizationId: string, environment: EnvironmentTarget,
  resourceId: string, intent: FirstImageDeployIntent, options: { waitsForSetup?: boolean } = {}): Promise<string> {
  const resource = await findResource(client, organizationId, resourceId, environment.id);
  const image = describeDeployedImage(intent.image, intent.imageReference);
  const currentProtectedName = environment.protectionTier === 'protected' ? environment.name
    : await protectedServiceEnvironment(client, organizationId, environment, resource.name);
  if (currentProtectedName && currentProtectedName !== intent.protectedName) {
    return `The image ${image} was asked for with this service, but a deploy to it now needs the Protected environment name `
      + `${currentProtectedName} typed, so applying this change does not deploy the image. Deploy it to ${resource.name} from Deploy afterwards.`;
  }
  // A Blueprint launch's image waits for its database setup (`blueprintSetupHoldsImage`): the
  // launch's own change does not deploy it, the setup's follow-up change does.
  const when = options.waitsForSetup
    ? `Once the database setup has connected ${resource.name} to its database, Soldeck deploys the image ${image} to ${resource.name}`
    : `Applying this change also deploys the image ${image} to ${resource.name}`;
  const deploy = intent.promote && !currentProtectedName
    ? `${when} and sends it all traffic.`
    : `${when}, without traffic. `
      + `Move traffic to it from the service's Deployments tab when it is ready.`;
  const repository = intent.createPullThroughRepository ? pullThroughRepositoryOfImage(intent.image) : null;
  return repository ? `${deploy} ${pullThroughCreationNotice(repository, { later: true })}` : deploy;
}

/** Recorded instead of deploying when the environment became Protected after the image was confirmed. */
export const FIRST_IMAGE_PROTECTED_MESSAGE = 'This environment became Protected after the deploy was requested, so the image was not deployed. '
  + 'Deploy the image to this service again from Deploy and type the environment name to confirm.';

/**
 * Why a first image confirmed for one protection is not deployed under the protection the service
 * has now (`queueFirstImageDeployment`). `current` is the Protected environment name that confirms
 * a deploy to the service now; `confirmed` the one typed with the request, or null.
 */
export function firstImageProtectionMessage(environment: Pick<EnvironmentTarget, 'name' | 'protectionTier'>,
  current: string, confirmed: string | null): string {
  if (confirmed !== null && environment.protectionTier === 'protected' && current === environment.name) {
    return `This environment was renamed to ${current} after the deploy was requested, so the image was not deployed. `
      + 'Deploy the image to this service again from Deploy and type the new name to confirm.';
  }
  if (environment.protectionTier === 'protected') return FIRST_IMAGE_PROTECTED_MESSAGE;
  return `A service with this name in the same project and region belongs to the Protected environment ${current}, `
    + 'so the image was not deployed. Deploy the image to this service again from Deploy and type that environment name to confirm.';
}

/**
 * Called in the transaction that records successful provisioning: queues the first deployment of a
 * new service that its set-up change carries, from GitHub or from a container image. Because it is
 * part of that transaction, the deploy starts even when nobody has the Deploy page open.
 */
export async function queueProvisionedFirstDeployment(client: PoolClient, boss: PgBoss, organizationId: string,
  environment: EnvironmentTarget, changeId: string, resourceId: string) {
  const { rows: [request] } = await client.query<{ intent: {
    config: DeploymentSourceConfig; commitSha: string; actor: string; protectedName: string | null;
  } | FirstImageDeployIntent; confirmedOverrides: string[] }>(`SELECT github_deploy AS intent, confirmed_overrides AS "confirmedOverrides" FROM structural_changes
    WHERE organization_id = $1 AND id = $2 AND github_deploy IS NOT NULL AND NOT (github_deploy ? 'firstDeploymentId')
      AND NOT (github_deploy ? 'ended')`,
  [organizationId, changeId]);
  if (!request) return;
  if ('kind' in request.intent && request.intent.kind === 'image') {
    // A first image is for a service with no deployment yet. One that already has one (deployed
    // from Deploy while this change waited) keeps what it runs.
    const { rowCount } = await client.query(`SELECT 1 FROM deployments WHERE organization_id = $1 AND managed_resource_id = $2 LIMIT 1`,
      [organizationId, resourceId]);
    if (rowCount) {
      await client.query(`UPDATE structural_changes SET github_deploy = github_deploy || jsonb_build_object('ended', 'already_deployed')
        WHERE organization_id = $1 AND id = $2`, [organizationId, changeId]);
      return;
    }
  }
  // The service was created after the user accepted the copied-database warning: so is its first deployment.
  const copiedConfirmed = request.confirmedOverrides.includes('copied_database');
  if (copiedConfirmed) await allowInstallConflictInTransaction(client, [environment.id]);
  const acceptedOverrides = copiedConfirmed ? ['copied_database'] : [];
  if ('kind' in request.intent && request.intent.kind === 'image') {
    const first = await queueFirstImageDeployment(client, boss, organizationId, environment, resourceId, request.intent, acceptedOverrides);
    await client.query(`UPDATE structural_changes SET github_deploy = github_deploy || jsonb_build_object('firstDeploymentId', $3::text)
      WHERE organization_id = $1 AND id = $2`, [organizationId, changeId, first.id]);
    return;
  }
  const { config, commitSha, actor, protectedName } = request.intent as Exclude<typeof request.intent, FirstImageDeployIntent>;
  const resource = await findResource(client, organizationId, resourceId, environment.id);
  const currentProtectedName = environment.protectionTier === 'protected' ? environment.name
    : await protectedServiceEnvironment(client, organizationId, environment, resource.name);
  const authorized = Boolean(protectedName && protectedName === currentProtectedName);
  // The account that asked for this Service had its own connection to the installation then
  // (createServiceFromGitHub). Provisioning finishes for no account, so only the installation is checked.
  const { rows: [installation] } = await client.query(`SELECT 1 FROM github_app_installations
    WHERE organization_id = $1 AND id = $2 FOR KEY SHARE`, [organizationId, config.githubInstallationId]);
  if (installation) {
    const saved = await client.query(`INSERT INTO deployment_sources (organization_id, environment_id, managed_resource_id,
      config, protected_authorization, github_installation_id, github_repository_id, branch_poll_tip, branch_poll_after)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CASE WHEN $8::text IS NOT NULL THEN now() + ${branchPollInterval} END)
      ON CONFLICT (organization_id, environment_id, managed_resource_id) DO NOTHING`,
    [organizationId, environment.id, resourceId, config, authorized ? config : null,
      config.githubInstallationId, config.githubRepositoryId, config.pushDetection === 'poll' ? commitSha : null]);
    // An explicit configuration change during provisioning takes precedence over the original selection.
    if (!saved.rowCount) return;
    if (authorized) {
      await client.query(`INSERT INTO audit_log (organization_id, application_id, environment_id, cloud_target_id,
        actor, action, outcome, details) VALUES ($1, $2, $3, $4, $5, 'deployment_source_authorized', 'approved', $6)`,
      [organizationId, environment.applicationId, environment.id, environment.cloudTargetId, actor,
        { managedResourceId: resourceId, protectedEnvironment: protectedName, source: config }]);
    }
  }
  const control = await readPromotionControl(client, organizationId, environment, resource.name);
  // The deployment worker checks installation ownership and environment protection again before making Cloud mutations.
  const first = await insertDeployment(client, boss, organizationId, environment, resourceId, config, commitSha, actor,
    null, rolloutModeFor(resource.type, Boolean(currentProtectedName), 'automatic'), control.paused ? null : control.generation, authorized,
    null, startedByOperator({ actor }), acceptedOverrides);
  if (first) await client.query(`UPDATE structural_changes SET github_deploy = github_deploy || jsonb_build_object('firstDeploymentId', $3::text)
    WHERE organization_id = $1 AND id = $2`, [organizationId, changeId, first.id]);
}

/**
 * The image deploy of `queueProvisionedFirstDeployment`: the same deployment "Deploy image" queues
 * on a provisioned service (`stageImage`), with the checks it makes repeated against the
 * environment as it is now. Returns the deployment, or the failed one recorded in its place.
 */
async function queueFirstImageDeployment(client: PoolClient, boss: PgBoss, organizationId: string, environment: EnvironmentTarget,
  resourceId: string, intent: FirstImageDeployIntent, acceptedOverrides: readonly string[]) {
  const resource = await findResource(client, organizationId, resourceId, environment.id);
  const currentProtectedName = environment.protectionTier === 'protected' ? environment.name
    : await protectedServiceEnvironment(client, organizationId, environment, resource.name);
  // Pinned when the service was asked for: no registry is asked again here (this runs in the
  // transaction that records the setup).
  const source: DeploymentSource = { sourceType: 'image_digest', image: parsePinnedImage(intent.image),
    ...(intent.imageReference ? { imageReference: intent.imageReference } : {}),
    ...(intent.createPullThroughRepository ? { createPullThroughRepository: true as const } : {}) };
  const startedBy = startedByOperator({ actor: intent.actor });
  if (currentProtectedName && currentProtectedName !== intent.protectedName) {
    // The image was confirmed for a standard environment (or another name): a Protected one needs
    // its name typed. Recorded as a failed deployment, so the service page says what to do.
    const errorMessage = firstImageProtectionMessage(environment, currentProtectedName, intent.protectedName);
    const { rows: [failed] } = await client.query<Deployment>(`INSERT INTO deployments
      (organization_id, environment_id, managed_resource_id, source_config, commit_sha, actor, status, image, rollout_mode,
       error_message, completed_at, protected_git_authorized, started_by_kind, started_by_details)
      VALUES ($1, $2, $3, $4, '', $5, 'failed', $6, 'candidate', $7, clock_timestamp(), false, $8, $9) RETURNING ${columns}`,
    [organizationId, environment.id, resourceId, source, intent.actor, source.image, errorMessage,
      startedBy.kind, startedByDetails(startedBy)]);
    await appendAudit(client, environment, failed, 'deployment_failed', { errorMessage, startedBy });
    return failed;
  }
  const control = await readPromotionControl(client, organizationId, environment, resource.name);
  const mode: DeploymentMode = intent.promote && !currentProtectedName ? 'automatic' : 'candidate';
  const deployment = await insertDeployment(client, boss, organizationId, environment, resourceId, source, '', intent.actor,
    null, mode, control.paused ? null : control.generation, false, null, startedBy, acceptedOverrides);
  if (!deployment) throw new DeploymentConflict('The first image deploy could not be queued.');
  return deployment;
}
