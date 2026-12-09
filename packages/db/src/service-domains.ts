import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { ActorContext } from '../../core/src/actor';
import {
  isServiceDomainRegionSupported,
  normalizeServiceDomain,
  serviceDomainConsoleUrls,
  ServiceDomainError,
  type CreateServiceDomainRequest,
  type DeleteServiceDomainRequest,
  type ServiceDomainCapability,
  type ServiceDomainMapping,
  type ServiceDomainMutationResponse,
  type ServiceDomainOrigin,
  type ServiceDomainsPort,
  type ServiceDomainsResponse,
  type ServiceDomainTarget,
} from '../../core/src/service-domains';
import { activeOwnershipStatuses } from './ownership-reservations';
import { activeStateMoveSql } from './state-location';
import { environmentInstallConflicts } from './install-identity';
import { installConflictWarning, type InstallConflict } from '../../core/src/install-identity';
import { requireOverrides, type OverridableWarning } from '../../core/src/overrides';
import { foreignInstallSql } from './physical-ownership';
import { refuseHidden } from './project-reach';
import { isUuid } from '../../core/src/applications';
import { FOREIGN_INSTALL_REFUSAL, externalServiceChangeWarning } from '../../core/src/external-resources';

type Queryable = Pool | PoolClient;

interface ServiceRow extends Omit<ServiceDomainTarget, 'organizationId'> {
  cloudTargetId: string;
  disconnected: boolean;
  /** External services: managed by another Soldeck install. */
  foreignInstall?: boolean;
}

interface ManagedServiceRow extends ServiceRow {
  organizationId: string;
  applicationId: string;
  environmentId: string;
  environmentName: string;
  protectionTier: string;
  provisioned: boolean;
}

const managedServiceIdentity = `
  COALESCE(mr.adoption #>> '{identity,projectId}', ct.project_id),
  COALESCE(mr.adoption #>> '{identity,region}', ct.default_region),
  COALESCE(mr.adoption #>> '{identity,nativeName}', mr.name)`;

const managedServiceSelect = `
  SELECT mr.organization_id AS "organizationId", COALESCE(mr.adoption #>> '{identity,projectId}', ct.project_id) AS "projectId",
    COALESCE(mr.adoption #>> '{identity,region}', ct.default_region) AS region,
    COALESCE(mr.adoption #>> '{identity,nativeName}', mr.name) AS "serviceName",
    ct.id AS "cloudTargetId", ct.disconnected_at IS NOT NULL AS disconnected,
    e.id AS "environmentId", e.application_id AS "applicationId", e.name AS "environmentName",
    e.protection_tier AS "protectionTier", (mr.applied_spec IS NOT NULL OR mr.adoption IS NOT NULL) AS provisioned
  FROM managed_resources mr
  JOIN environments e ON (e.organization_id, e.id) = (mr.organization_id, mr.environment_id)
  JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (e.organization_id, e.cloud_target_id)
  WHERE mr.resource_type = 'service' AND mr.released_at IS NULL`;

function assertConnected(row: ServiceRow | ManagedServiceRow): void {
  if (row.disconnected) throw new ServiceDomainError('conflict', 'Connect the project before managing domains.');
  if ('provisioned' in row && !row.provisioned) {
    throw new ServiceDomainError('conflict', 'Provision the Service before managing domains.');
  }
}

/**
 * The Service a request names. A Service of a project the signed-in account cannot reach, and an
 * id that is no id at all, end exactly like an id that names nothing (docs/adr/0006).
 */
async function resolveService(
  db: Queryable, actor: ActorContext, origin: ServiceDomainOrigin, id: string, lock = false,
) {
  const missing = () => new ServiceDomainError('not_found', 'Service not found.');
  if (!isUuid(id)) throw missing();
  await refuseHidden(db, actor, id, missing);
  const values = [actor.organizationId, id];
  if (origin === 'managed') {
    const { rows: [row] } = await db.query<ManagedServiceRow>(
      `${managedServiceSelect} AND mr.organization_id = $1 AND mr.id = $2 ${lock ? 'FOR SHARE OF mr, e, ct NOWAIT' : ''}`, values,
    );
    if (!row) throw missing();
    return row;
  }

  const { rows: [row] } = await db.query<ServiceRow>(
    `SELECT ct.project_id AS "projectId", er.region, er.native_name AS "serviceName",
       ct.id AS "cloudTargetId", ct.disconnected_at IS NOT NULL AS disconnected,
       ${foreignInstallSql('er')} AS "foreignInstall"
     FROM external_resources er
     JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (er.organization_id, er.cloud_target_id)
     WHERE er.organization_id = $1 AND er.id = $2 AND er.resource_type = 'service'
     ${lock ? 'FOR SHARE OF er, ct NOWAIT' : ''}`, values,
  );
  if (!row) throw missing();
  return row;
}

const targetKeys = (target: ServiceDomainTarget) =>
  [target.organizationId, target.projectId, target.region, target.serviceName];

function domainTarget(organizationId: string, row: ServiceRow): ServiceDomainTarget {
  const { projectId, region, serviceName } = row;
  return { organizationId, projectId, region, serviceName };
}

async function getManagedAliases(db: Queryable, target: ServiceDomainTarget, lock: boolean) {
  const { rows } = await db.query<ManagedServiceRow>(
    `${managedServiceSelect} AND (${managedServiceIdentity}) = ($1, $2, $3)
     ORDER BY e.id, mr.id ${lock ? 'FOR SHARE OF mr, e, ct NOWAIT' : ''}`, targetKeys(target).slice(1),
  );
  return rows;
}

/** The user chose not to be asked before changes to this Service, which Soldeck did not create. */
async function changesWithoutAsking(db: Queryable, target: ServiceDomainTarget) {
  const { rows: [control] } = await db.query<{ enabled: boolean }>(
    `SELECT external_writes_enabled AS enabled FROM service_traffic_controls
     WHERE (organization_id, project_id, region, native_name) = ($1, $2, $3, $4)`,
    targetKeys(target),
  );
  return control?.enabled === true;
}

async function hasActiveChanges(db: Queryable, target: ServiceDomainTarget, environmentIds: string[]) {
  const { rowCount } = await db.query(
    `SELECT 1 FROM resource_ownership_changes
     WHERE status IN ${activeOwnershipStatuses}
       AND (status <> 'awaiting_confirmation' OR expires_at > clock_timestamp())
       AND ((project_id, region, native_name) = ($2, $3, $4)
         OR (organization_id = $1 AND environment_id = ANY($5::uuid[])))
     UNION ALL SELECT 1 FROM environment_teardowns
       WHERE organization_id = $1 AND environment_id = ANY($5::uuid[])
         AND status IN ('planning', 'awaiting_confirmation', 'destroying', 'auditing', 'recovery_required')
     UNION ALL SELECT 1 FROM structural_changes
       WHERE organization_id = $1 AND environment_id = ANY($5::uuid[])
         AND status IN ('planning', 'awaiting_confirmation', 'applying', 'recovery_required')
     UNION ALL ${activeStateMoveSql('$1', '= ANY($5::uuid[])')}
     LIMIT 1`, [...targetKeys(target), environmentIds],
  );
  return !!rowCount;
}

interface ServiceDomainAccess {
  capability: ServiceDomainCapability;
  error?: ServiceDomainError;
  /** The Service's environment came from a copied database: an "Are you sure?" warning, not a block. */
  installConflict?: InstallConflict;
  /**
   * Every "Are you sure?" of this change, asked once: a copied database, a Service Soldeck did not
   * create, and a Service that is part of more than one Protected environment.
   */
  warnings: OverridableWarning[];
  managed?: ManagedServiceRow;
}

async function inspectAccess(
  db: Queryable, actor: ActorContext, origin: ServiceDomainOrigin,
  row: ServiceRow, target: ServiceDomainTarget, lock = false,
): Promise<ServiceDomainAccess> {
  assertConnected(row);
  const allAliases = await getManagedAliases(db, target, lock);
  const aliases = allAliases.filter(alias => alias.organizationId === actor.organizationId);
  const foreignOwner = allAliases.some(alias => alias.organizationId !== actor.organizationId &&
    (origin === 'external' || alias.protectionTier === 'protected'));
  if (origin === 'external') aliases.forEach(assertConnected);
  const protectedAliases = aliases.filter(alias => alias.protectionTier === 'protected');
  const protectedEnvironmentName = protectedAliases[0]?.environmentName ?? null;
  const protectedNames = [...new Set(protectedAliases.map(alias => alias.environmentName))];
  const supported = isServiceDomainRegionSupported(target.region);
  let error: ServiceDomainError | undefined;
  const installConflict = [...(await environmentInstallConflicts(db, actor.organizationId,
    aliases.map(alias => alias.environmentId))).values()][0];
  if (origin === 'external' && row.foreignInstall) {
    error = new ServiceDomainError('conflict', FOREIGN_INSTALL_REFUSAL);
  } else if (foreignOwner) {
    error = new ServiceDomainError('conflict', 'This Service is managed by another organization.');
  } else if (!supported) {
    error = new ServiceDomainError('unsupported_region', 'Cloud Run domain mappings are unavailable in this region.');
  } else if (await hasActiveChanges(db, target, aliases.map(alias => alias.environmentId))) {
    error = new ServiceDomainError('conflict', 'This Service has an active ownership change, teardown, or structural change.');
  }
  const warnings: OverridableWarning[] = [
    ...(installConflict ? [installConflictWarning(installConflict)] : []),
    ...(origin === 'external' && !await changesWithoutAsking(db, target)
      ? [externalServiceChangeWarning(target.serviceName, 'domains')] : []),
    // The typed name confirms one Protected environment; the others are confirmed here.
    ...(protectedNames.length > 1 ? [{
      code: 'protected_environment' as const,
      message: `${target.serviceName} is part of ${protectedNames.length} protected environments: ${protectedNames.join(', ')}. `
        + 'This domain change applies to all of them.',
    }] : []),
  ];
  return {
    capability: { supported, canMutate: !error, reason: error?.message ?? null, protectedEnvironmentName },
    error,
    warnings,
    ...(installConflict ? { installConflict } : {}),
    managed: protectedAliases[0] ?? ('environmentId' in row ? row as ManagedServiceRow : aliases[0]),
  };
}

/**
 * `confirmed`: the request's accepted warnings. Before anything is recorded every unconfirmed
 * warning asks, all in one answer (HTTP 409 `confirmation_required`); under the lock one that
 * appeared since only refuses.
 */
function assertMutationAccess(access: ServiceDomainAccess, confirmationText: string | undefined,
  confirmed: ReadonlySet<string>, underLock: boolean) {
  if (access.error) throw access.error;
  if (!underLock) requireOverrides(confirmed, access.warnings);
  const unconfirmed = access.warnings.find(warning => !confirmed.has(warning.code));
  if (unconfirmed) {
    throw new ServiceDomainError('conflict',
      unconfirmed.code === 'copied_database' && access.installConflict ? access.installConflict.reason : unconfirmed.message);
  }
  const name = access.capability.protectedEnvironmentName;
  if (name !== null) {
    if (confirmationText !== name) {
      throw new ServiceDomainError('invalid_request', 'Enter the exact Protected environment name to confirm.');
    }
  }
}

export function serviceDomains(pool: Pool, actor: ActorContext, port: ServiceDomainsPort) {
  async function mutate(
    origin: ServiceDomainOrigin, id: string, domain: string, action: 'service_domain_create' | 'service_domain_delete',
    confirmationText: string | undefined, uid: string | undefined, confirmed: ReadonlySet<string>,
  ): Promise<ServiceDomainMutationResponse> {
    const client = await pool.connect();
    let domainLock: string | undefined;
    let discard = false;
    try {
      const row = await resolveService(client, actor, origin, id);
      const target = domainTarget(actor.organizationId, row);
      const lockKey = JSON.stringify(['service-domain', target.projectId, target.region, domain]);
      const { rows: [lock] } = await client.query<{ acquired: boolean }>(
        'SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS acquired', [lockKey],
      );
      if (!lock?.acquired) throw new ServiceDomainError('conflict', 'A mutation is already running for this domain.');
      domainLock = lockKey;

      const initialAccess = await inspectAccess(client, actor, origin, row, target);
      assertMutationAccess(initialAccess, confirmationText, confirmed, false);
      const correlationId = randomUUID();
      const audit = async (
        outcome: 'requested' | 'accepted' | 'rejected' | 'unknown', mappingUid = uid, code?: string,
      ) => {
        await client.query(
          `INSERT INTO audit_log
           (organization_id, application_id, environment_id, cloud_target_id, actor, action, outcome, details)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [actor.organizationId, initialAccess.managed?.applicationId ?? null,
            initialAccess.managed?.environmentId ?? null, row.cloudTargetId, actor.actor, action, outcome,
            JSON.stringify({ correlationId, ...target, origin, serviceId: id, domain, uid: mappingUid ?? null, code,
              ...(initialAccess.warnings.length ? { acceptedOverrides: initialAccess.warnings.map(warning => warning.code) } : {}) })],
        );
      };

      // Autocommit the intent before taking the admission locks for submission.
      await audit('requested');
      let providerAccepted = false;
      let submittedUid = uid;
      try {
        await client.query('BEGIN');
        for (const key of [
          `service-ownership/${target.projectId}/${target.region}/${target.serviceName}`,
          `service-traffic/${targetKeys(target).join('/')}`,
        ]) {
          const { rows: [lock] } = await client.query<{ acquired: boolean }>(
            'SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS acquired', [key],
          );
          if (!lock?.acquired) throw new ServiceDomainError('conflict', 'This Service is locked by another change.');
        }

        const current = await resolveService(client, actor, origin, id, true);
        if (row.cloudTargetId !== current.cloudTargetId ||
            targetKeys(target).join('/') !== targetKeys(domainTarget(actor.organizationId, current)).join('/')) {
          throw new ServiceDomainError('conflict', 'The Service target changed. Refresh before trying again.');
        }
        const access = await inspectAccess(client, actor, origin, current, target, true);
        assertMutationAccess(access, confirmationText, confirmed, true);

        let mapping: ServiceDomainMapping | undefined;
        if (uid === undefined) mapping = await port.create(target, domain);
        else await port.delete(target, domain, uid);
        providerAccepted = true;
        submittedUid = mapping?.uid ?? uid;
        await audit('accepted', submittedUid);
        await client.query('COMMIT');
        return mapping
          ? { outcome: 'accepted', correlationId, mapping }
          : { outcome: 'accepted', correlationId, domain, uid: uid! };
      } catch (error) {
        const rowLocked = typeof error === 'object' && error !== null && 'code' in error && error.code === '55P03';
        const failure = providerAccepted
          ? new ServiceDomainError('submission_unknown', 'Cloud Run accepted the request, but Soldeck could not record the result.')
          : rowLocked
            ? new ServiceDomainError('conflict', 'This Service is locked by another change.')
            : error;
        const code = failure instanceof ServiceDomainError ? failure.code : undefined;
        try {
          await client.query('ROLLBACK');
          await audit(code === 'submission_unknown' ? 'unknown' : 'rejected', submittedUid, code);
        } catch {
          discard = true;
        }
        if (failure instanceof ServiceDomainError) {
          throw new ServiceDomainError(failure.code, failure.message, correlationId);
        }
        throw failure;
      }
    } finally {
      try {
        if (domainLock && !discard) {
          await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [domainLock]);
        }
      } catch {
        discard = true;
      } finally {
        client.release(discard);
      }
    }
  }

  return {
    async list(origin: ServiceDomainOrigin, id: string): Promise<ServiceDomainsResponse> {
      const row = await resolveService(pool, actor, origin, id);
      const target = domainTarget(actor.organizationId, row);
      const { capability } = await inspectAccess(pool, actor, origin, row, target);
      if (!capability.supported) {
        return {
          mappings: [],
          observedAt: new Date().toISOString(),
          complete: false,
          capability,
          ...serviceDomainConsoleUrls(target.projectId),
        };
      }
      try {
        const observation = await port.list(target);
        return { ...observation, capability, ...serviceDomainConsoleUrls(target.projectId) };
      } catch (error) {
        if (error instanceof ServiceDomainError && error.code === 'unsupported_region') {
          return {
            mappings: [],
            observedAt: new Date().toISOString(),
            complete: false,
            capability: {
              ...capability,
              supported: false,
              canMutate: false,
              reason: error.message,
            },
            ...serviceDomainConsoleUrls(target.projectId),
          };
        }
        throw error;
      }
    },
    create(origin: ServiceDomainOrigin, id: string, request: CreateServiceDomainRequest) {
      const domain = normalizeServiceDomain(request.domain);
      if (request.confirmed !== true) throw new ServiceDomainError('invalid_request', 'Confirm the domain mapping request.');
      return mutate(origin, id, domain, 'service_domain_create', request.confirmationText, undefined,
        request.confirmOverrides ?? new Set());
    },
    delete(origin: ServiceDomainOrigin, id: string, rawDomain: string, request: DeleteServiceDomainRequest) {
      const domain = normalizeServiceDomain(rawDomain);
      if (!request.expectedUid?.trim() || request.domainConfirmation !== domain) {
        throw new ServiceDomainError('invalid_request', 'Enter the exact domain and provide the reviewed mapping UID.');
      }
      return mutate(origin, id, domain, 'service_domain_delete', request.confirmationText, request.expectedUid,
        request.confirmOverrides ?? new Set());
    },
  };
}
