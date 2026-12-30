import type { Pool, PoolClient } from 'pg';
import { InvalidManagedResource } from '../../../core/src/managed-resources';
import { ALERT_CONDITIONS, ALERT_LIMITS, uptimeCheckProblem, type AlertSpec, type AlertTargetType } from '../../../core/src/alerts';

type Db = Pool | PoolClient;

/** A row Soldeck still has for a resource: not deleted from Google Cloud, not released, not adopted. */
const LIVE = `released_at IS NULL AND adoption IS NULL AND status <> 'destroyed'
  AND NOT (status = 'healthy' AND applied_spec IS NULL)`;

const KIND_WORDS: Record<AlertTargetType, string> = { service: 'service', job: 'job', database: 'database' };

/**
 * The target of an alert must be a service, job or database Soldeck created in the same
 * Environment and already set up in Google Cloud: the policy names it by its Google name, and the
 * module makes nothing for a target it does not have. An uptime alert also needs a service an
 * uptime check can reach (`uptimeCheckProblem`).
 */
export async function assertAlertTarget(db: Db, organizationId: string, environmentId: string, spec: AlertSpec) {
  const { type, name } = spec.target;
  const { rows: [row] } = await db.query<{ spec: Record<string, unknown>; applied: boolean }>(`SELECT spec, applied_spec IS NOT NULL AS applied
    FROM managed_resources WHERE organization_id = $1 AND environment_id = $2 AND resource_type = $3 AND name = $4 AND ${LIVE}`,
  [organizationId, environmentId, type, name]);
  if (!row) {
    throw new InvalidManagedResource(`${name} is not a ${KIND_WORDS[type]} Soldeck created in this environment. `
      + `Choose a ${KIND_WORDS[type]} of this environment for ${ALERT_CONDITIONS[spec.condition].label}.`);
  }
  if (!row.applied) {
    throw new InvalidManagedResource(`The ${KIND_WORDS[type]} ${name} is not set up in Google Cloud yet. Add the alert once its change is applied.`);
  }
  if (spec.condition === 'uptime') {
    const problem = uptimeCheckProblem(row.spec);
    if (problem) throw new InvalidManagedResource(problem);
  }
}

/** A new alert may not make more than `ALERT_LIMITS.maxAlertsPerEnvironment` in its Environment. */
export async function assertAlertLimit(db: Db, organizationId: string, environmentId: string, name: string) {
  const { rows: [row] } = await db.query<{ others: number; exists: boolean }>(`SELECT
      count(*) FILTER (WHERE name <> $3)::int AS others, bool_or(name = $3) AS exists
    FROM managed_resources WHERE organization_id = $1 AND environment_id = $2 AND resource_type = 'alert'
      AND released_at IS NULL AND status <> 'destroyed' AND NOT (status = 'healthy' AND applied_spec IS NULL)`,
  [organizationId, environmentId, name]);
  if (!row?.exists && (row?.others ?? 0) >= ALERT_LIMITS.maxAlertsPerEnvironment) {
    throw new InvalidManagedResource(`An environment can have at most ${ALERT_LIMITS.maxAlertsPerEnvironment} alerts. `
      + 'Delete an alert first, or use another environment.');
  }
}

/**
 * A service an uptime alert watches must stay one an uptime check can reach: making it Internal, or
 * making a service that needs sign-in answer only on its domains, is refused until that alert is
 * deleted, so the check is never dropped without the person knowing.
 */
export async function assertUptimeAlertsStillWork(db: Db, organizationId: string, environmentId: string, serviceName: string, spec: unknown) {
  const problem = uptimeCheckProblem(spec);
  if (!problem) return;
  const { rows } = await db.query<{ name: string }>(`SELECT name FROM managed_resources
    WHERE organization_id = $1 AND environment_id = $2 AND resource_type = 'alert' AND ${LIVE}
      AND spec->>'condition' = 'uptime' AND spec->'target'->>'type' = 'service' AND spec->'target'->>'name' = $3
    ORDER BY name`, [organizationId, environmentId, serviceName]);
  if (!rows.length) return;
  const names = rows.map(row => row.name);
  throw new InvalidManagedResource(`${problem} The uptime ${names.length === 1 ? 'alert' : 'alerts'} ${names.join(', ')} `
    + `${names.length === 1 ? 'watches' : 'watch'} this service: delete ${names.length === 1 ? 'it' : 'them'} first.`);
}

/**
 * The alerts that watched resources this change deleted from Google Cloud are gone too: the same
 * change deleted their policies, because the module makes nothing for an alert whose target it no
 * longer has. Each is marked deleted as a deleted resource is (healthy, nothing applied), so a
 * resource that later takes the same name is not watched by them.
 */
export async function forgetWatchingAlerts(db: Db, organizationId: string, environmentId: string,
  targets: readonly { type: AlertTargetType; name: string }[]) {
  if (!targets.length) return;
  await db.query(`UPDATE managed_resources SET status = 'healthy', applied_spec = NULL, updated_at = clock_timestamp()
    WHERE organization_id = $1 AND environment_id = $2 AND resource_type = 'alert' AND released_at IS NULL
      AND (spec->'target'->>'type', spec->'target'->>'name') IN (SELECT * FROM unnest($3::text[], $4::text[]))`,
  [organizationId, environmentId, targets.map(target => target.type), targets.map(target => target.name)]);
}

/** The environment and its application as people name them, for the text of its alerts. */
export async function environmentLabel(db: Db, organizationId: string, environmentId: string) {
  const { rows: [row] } = await db.query<{ environment: string; application: string }>(`SELECT e.name AS environment, a.name AS application
    FROM environments e JOIN applications a ON (a.organization_id, a.id) = (e.organization_id, e.application_id)
    WHERE e.organization_id = $1 AND e.id = $2`, [organizationId, environmentId]);
  return row;
}
