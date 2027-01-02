/**
 * The copy plan of "Copy to another environment" (packages/core/src/service-copy.ts, docs/adr/0034):
 * what a service runs in its environment, where it could be copied, and for one chosen target what
 * would change there. Reads only. Nothing is written: the person saves the usual service form and
 * image deploy in the target themselves.
 *
 * An environment or service of a project the signed-in account cannot reach is answered like one
 * that does not exist, and is never among the candidates (docs/adr/0006).
 */
import type { Pool } from 'pg';
import type { ActorContext } from '../../core/src/actor';
import { EnvironmentNotFound, isUuid } from '../../core/src/applications';
import { ManagedResourceNotFound } from '../../core/src/managed-resources';
import {
  COPY_NO_IMAGE_REASON, copiedServiceName, copyTargetRefusal, newServiceCopySpec, plainVariablesOf, portableServiceSettings,
  portableSettingRows, sameRunningImage, serviceCopyDifferences, settingsNotCopied, withPortableSettings,
  type PortableSettingKey, type ServiceCopyDifference,
} from '../../core/src/service-copy';
import { hiddenTargetsOf } from './project-reach';

/** A copy that cannot be made as asked, with the reason in plain words. */
export class ServiceCopyRefused extends Error {}

/** Another environment of the service's Application, and whether the service can be copied there. */
export interface ServiceCopyCandidate {
  environmentId: string;
  name: string;
  cloudTargetId: string;
  /** The project's name as the screens show it. */
  project: string;
  sameProject: boolean;
  protected: boolean;
  allowed: boolean;
  /** Why it cannot be chosen. Null when it can. */
  reason: string | null;
}

/** What copying to one environment would do. */
export interface ServiceCopyTarget {
  environmentId: string;
  environmentName: string;
  cloudTargetId: string;
  /** The services there that can take the copy: Soldeck's own, set up, not adopted. */
  services: { id: string; name: string }[];
  /** The name proposed for a new service there, or null when the person has to choose one. */
  suggestedName: string | null;
  /** The existing service the copy goes onto, with the image it runs now. Null: a new service. */
  service: { id: string; name: string; image: string | null } | null;
  /** The source's portable settings, in words. */
  settings: { setting: PortableSettingKey; label: string; value: string }[];
  /** For a new service: the spec its form starts from, and the names of the variables copied with it. */
  newService: { spec: Record<string, unknown>; variables: string[] } | null;
  /** For an existing service: whether it runs another image than the source. */
  imageDiffers: boolean;
  /** For an existing service: the portable settings that differ. */
  differences: ServiceCopyDifference[];
  /** For an existing service with differences: its own spec with only the portable settings replaced. */
  editSpec: Record<string, unknown> | null;
  notCopied: string[];
}

export interface ServiceCopyPlan {
  source: {
    environmentId: string;
    environmentName: string;
    cloudTargetId: string;
    serviceId: string;
    serviceName: string;
    /** The image the service runs now, pinned to its digest. Null when nothing was deployed yet. */
    image: string | null;
  };
  candidates: ServiceCopyCandidate[];
  /** Present when a target environment was asked for. */
  target: ServiceCopyTarget | null;
}

interface EnvironmentRow {
  id: string;
  name: string;
  applicationId: string;
  cloudTargetId: string;
  projectId: string;
  region: string;
  project: string;
  protectionTier: string;
  tearingDown: boolean;
}

const environmentSql = `SELECT e.id, e.name, e.application_id AS "applicationId", e.cloud_target_id AS "cloudTargetId",
    ct.project_id AS "projectId", ct.default_region AS region, COALESCE(NULLIF(ct.display_name, ''), ct.project_id) AS project,
    e.protection_tier AS "protectionTier",
    EXISTS (SELECT 1 FROM environment_teardowns t WHERE t.organization_id = e.organization_id AND t.environment_id = e.id
      AND t.status IN ('planning', 'awaiting_confirmation', 'destroying', 'auditing', 'recovery_required')) AS "tearingDown"
  FROM environments e
  JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (e.organization_id, e.cloud_target_id)`;

interface ServiceRow {
  id: string;
  name: string;
  /** The saved settings: what the service's form edits. */
  spec: Record<string, unknown>;
  /** The settings the service runs with: the ones last applied, or the saved ones while nothing was applied. */
  running: Record<string, unknown>;
  adopted: boolean;
  provisioned: boolean;
}

const serviceSql = `SELECT mr.id, mr.name, mr.spec, COALESCE(mr.applied_spec, mr.spec) AS running, mr.adoption IS NOT NULL AS adopted, mr.applied_spec IS NOT NULL AS provisioned
  FROM managed_resources mr
  WHERE mr.organization_id = $1 AND mr.environment_id = $2 AND mr.resource_type = 'service' AND mr.released_at IS NULL`;

/**
 * The image a service runs now, as its active deployment recorded it.
 *
 * `deployments.image` is the reference pinned to a digest (`repository@sha256:…`) that Cloud Run
 * was given. The tag the person typed is kept beside it (`source_config.imageReference`) only to
 * show it. A copy takes the pinned reference: a tag such as `latest` may point at a newer build by
 * now, and the point of a copy is that the target runs exactly what was tried in the source. A
 * digest also survives the source's deploy tags being removed when its environment is deleted.
 */
async function runningImage(pool: Pool, organizationId: string, environmentId: string, serviceId: string): Promise<string | null> {
  const { rows: [row] } = await pool.query<{ image: string | null }>(
    `SELECT d.image FROM deployments d
     WHERE d.organization_id = $1 AND d.environment_id = $2 AND d.managed_resource_id = $3 AND d.active`,
    [organizationId, environmentId, serviceId]);
  return row?.image ?? null;
}

/**
 * The copy plan of one service. Without `targetEnvironmentId` it says what the service runs and
 * where it could go. With it, it also says what the copy would do there: onto the service
 * `targetServiceId` names, onto a new service when that is null, and when it is left out onto the
 * service that already has the proposed name, if there is one.
 */
export async function serviceCopyPlan(pool: Pool, actor: ActorContext, environmentId: string, serviceId: string,
  targetEnvironmentId?: string, targetServiceId?: string | null): Promise<ServiceCopyPlan> {
  const { organizationId } = actor;
  const hidden = hiddenTargetsOf(actor);
  const noEnvironment = () => new EnvironmentNotFound('Environment not found.');
  const noService = () => new ManagedResourceNotFound('Service not found.');

  async function environment(id: string): Promise<EnvironmentRow> {
    if (!isUuid(id)) throw noEnvironment();
    const { rows: [row] } = await pool.query<EnvironmentRow>(`${environmentSql} WHERE e.organization_id = $1 AND e.id = $2`, [organizationId, id]);
    if (!row || hidden.includes(row.cloudTargetId)) throw noEnvironment();
    return row;
  }
  async function service(inEnvironment: string, id: string): Promise<ServiceRow> {
    if (!isUuid(id)) throw noService();
    const { rows: [row] } = await pool.query<ServiceRow>(`${serviceSql} AND mr.id = $3`, [organizationId, inEnvironment, id]);
    if (!row) throw noService();
    return row;
  }

  const sourceEnvironment = await environment(environmentId);
  const sourceService = await service(sourceEnvironment.id, serviceId);
  // Every id is looked up before anything is refused, so an id of a project the account cannot
  // reach always ends like an id that names nothing.
  const targetEnvironment = targetEnvironmentId === undefined ? null : await environment(targetEnvironmentId);
  if (targetEnvironment && targetEnvironment.applicationId !== sourceEnvironment.applicationId) throw noEnvironment();
  const chosen = targetEnvironment && typeof targetServiceId === 'string' ? await service(targetEnvironment.id, targetServiceId) : null;

  // An adopted service keeps its settings in Google Cloud: Soldeck has no settings of its own to copy.
  if (sourceService.adopted) throw new ServiceCopyRefused('Only a service Soldeck created can be copied to another environment.');

  const { rows: others } = await pool.query<EnvironmentRow>(
    `${environmentSql} WHERE e.organization_id = $1 AND e.application_id = $2 AND e.id <> $3
       AND NOT (e.cloud_target_id = ANY($4::uuid[])) ORDER BY e.name, e.id`,
    [organizationId, sourceEnvironment.applicationId, sourceEnvironment.id, hidden]);
  const candidates: ServiceCopyCandidate[] = others.map(other => {
    const sameProject = other.projectId === sourceEnvironment.projectId;
    const reason = copyTargetRefusal({ sameProject, tearingDown: other.tearingDown });
    return {
      environmentId: other.id, name: other.name, cloudTargetId: other.cloudTargetId, project: other.project, sameProject,
      protected: other.protectionTier === 'protected', allowed: reason === null, reason,
    };
  });

  const image = await runningImage(pool, organizationId, sourceEnvironment.id, sourceService.id);
  const source = {
    environmentId: sourceEnvironment.id, environmentName: sourceEnvironment.name, cloudTargetId: sourceEnvironment.cloudTargetId,
    serviceId: sourceService.id, serviceName: sourceService.name, image,
  };
  if (!targetEnvironment) return { source, candidates, target: null };

  if (targetEnvironment.id === sourceEnvironment.id) throw new ServiceCopyRefused('Choose another environment than the one the service is in.');
  const candidate = candidates.find(item => item.environmentId === targetEnvironment.id);
  if (candidate?.reason) throw new ServiceCopyRefused(candidate.reason);
  if (!image) throw new ServiceCopyRefused(COPY_NO_IMAGE_REASON);
  // The source is read as it runs (`applied_spec`), like its image: a setting saved there but not
  // applied yet was never tried, so it is not what the copy is about. The target is compared by its
  // saved settings, because those are what its form edits.
  const portable = portableServiceSettings(sourceService.running);
  if (!portable) throw new ServiceCopyRefused('Soldeck has no complete settings of this service to copy.');
  if (chosen && (chosen.adopted || !chosen.provisioned)) {
    throw new ServiceCopyRefused(chosen.adopted
      ? 'Only a service Soldeck created can take a copy.'
      : `${chosen.name} is not set up in Google Cloud yet. Wait for its change to finish, then copy again.`);
  }

  const { rows: there } = await pool.query<ServiceRow>(`${serviceSql} ORDER BY mr.name`, [organizationId, targetEnvironment.id]);
  const services = there.filter(item => !item.adopted && item.provisioned);
  const sameProjectAndRegion = targetEnvironment.projectId === sourceEnvironment.projectId && targetEnvironment.region === sourceEnvironment.region;
  const suggestedName = copiedServiceName(sourceService.name, sourceEnvironment.name, targetEnvironment.name, sameProjectAndRegion);
  // Left open by the request: the service that already has the proposed name is the one meant.
  const onto = chosen ?? (targetServiceId === undefined ? services.find(item => item.name === suggestedName) ?? null : null);
  // A new service cannot take a name a service there already has: the person then types one.
  const freeName = there.some(item => item.name === suggestedName) ? null : suggestedName;
  const common = {
    environmentId: targetEnvironment.id, environmentName: targetEnvironment.name, cloudTargetId: targetEnvironment.cloudTargetId,
    services: services.map(item => ({ id: item.id, name: item.name })), suggestedName: freeName,
    settings: portableSettingRows(portable),
  };
  if (!onto) {
    const variables = plainVariablesOf(sourceService.running);
    return {
      source, candidates,
      target: {
        ...common, service: null,
        newService: { spec: newServiceCopySpec(freeName ?? '', portable, variables), variables: variables.map(variable => variable.name) },
        imageDiffers: true, differences: [], editSpec: null, notCopied: settingsNotCopied(false),
      },
    };
  }
  const targetImage = await runningImage(pool, organizationId, targetEnvironment.id, onto.id);
  const targetPortable = portableServiceSettings(onto.spec);
  if (!targetPortable) throw new ServiceCopyRefused(`Soldeck has no complete settings of ${onto.name} to compare.`);
  const differences = serviceCopyDifferences(portable, targetPortable);
  return {
    source, candidates,
    target: {
      ...common, service: { id: onto.id, name: onto.name, image: targetImage },
      newService: null,
      imageDiffers: !sameRunningImage(image, targetImage),
      differences,
      editSpec: differences.length ? withPortableSettings(onto.spec, portable) : null,
      notCopied: settingsNotCopied(true),
    },
  };
}
