/**
 * What an agent may read, built for the agent and nothing else: every field below is picked by
 * name from Soldeck's records, never handed on as a row, a page's answer or a Google answer. So a
 * field added to the records later is not shown until somebody adds it here.
 *
 * Never shown: Secret values (Soldeck does not keep them), database passwords, approval tokens,
 * plan text, change errors, Activity entries (they name the person's Google account), other
 * projects, commands and arguments of jobs, images, the email addresses alerts send to. Variable
 * values only when the key allows it.
 *
 * Every query is bound to the key's one project: an environment or service of another project is
 * answered exactly like one that does not exist.
 */
import type { Pool } from 'pg';
import type { AgentKeyRecord } from '../../../../packages/core/src/agent-keys';
import { databaseEngine, databaseEngineLabel } from '../../../../packages/core/src/database-engines';
import { jobScheduleTimeZone } from '../../../../packages/core/src/schedule-time-zones';
import type { ServiceLogQuery, ServiceObservationTarget } from '../../../../packages/core/src/service-observability';
import { ALERT_CONDITIONS, alertWatchSummary, type AlertSpec } from '../../../../packages/core/src/alerts';

/** What a read gives: the view, or a sentence for the agent (a refusal, not a failure of Soldeck). */
export type ReadOutcome = { view: Record<string, unknown> } | { refusal: string };

export interface LogEntry { timestamp: string; severity: string; message: string }
export type ReadLogs = (target: ServiceObservationTarget, query: ServiceLogQuery, signal: AbortSignal)
  => Promise<{ entries: LogEntry[]; nextPageToken?: string }>;

export interface ReadScope {
  pool: Pool;
  organizationId: string;
  key: AgentKeyRecord;
  signal: AbortSignal;
}

export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const MAX_LOG_LINES = 200;
export const NO_ENVIRONMENT = 'There is no environment with this id in the project this key is for.';
const NO_SERVICE = 'There is no service with this name in that environment.';
const ACTIVE_TEARDOWN = `'planning', 'awaiting_confirmation', 'destroying', 'auditing', 'recovery_required'`;
const ACTIVE_CHANGE = `'planning', 'awaiting_confirmation', 'applying', 'recovery_required'`;
/** A resource Soldeck still manages: not handed back to Google, and not one whose removal finished. */
export const LIVE_RESOURCE = `mr.released_at IS NULL AND NOT (mr.status = 'healthy' AND mr.applied_spec IS NULL)`;

type Spec = Record<string, unknown>;

function text(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}
function whole(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}
function flag(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

/** Plain variables: names only, or names and values when the key may read them. */
function variables(env: unknown, withValues: boolean): unknown[] {
  if (!Array.isArray(env)) return [];
  return env.flatMap(entry => {
    const name = text((entry as Spec | null)?.name);
    if (name === undefined) return [];
    return [withValues ? { name, value: text((entry as Spec).value) ?? '' } : name];
  });
}

/** The reduced settings of one resource, by kind. Anything not named here is left out. */
function settingsOf(kind: string, spec: Spec, withValues: boolean): Record<string, unknown> {
  switch (kind) {
    case 'service':
      return {
        cpu: text(spec.cpuPreset), memory: text(spec.memoryPreset), minInstances: whole(spec.minInstances),
        maxInstances: whole(spec.maxInstances), port: whole(spec.port), ingress: text(spec.ingress),
        anyoneMayCall: spec.allowUnauthenticated === true, maxConcurrency: whole(spec.maxConcurrency),
        requestTimeoutSeconds: whole(spec.requestTimeoutSeconds), variables: variables(spec.env, withValues),
      };
    case 'job':
      return {
        cpu: text(spec.cpuPreset), memory: text(spec.memoryPreset), schedule: text(spec.schedule) ?? null,
        // The zone the schedule's times are in: Etc/UTC unless the Job names another.
        timeZone: text(spec.schedule) === undefined ? null : jobScheduleTimeZone(spec),
        maxRetries: whole(spec.maxRetries), taskTimeoutSeconds: whole(spec.taskTimeoutSeconds), variables: variables(spec.env, withValues),
      };
    case 'database':
      // The engine, and the version under the field the spec names it by (a stored PostgreSQL view is unchanged but for the engine).
      return {
        engine: databaseEngineLabel(databaseEngine(spec)),
        ...(databaseEngine(spec) === 'mysql' ? { mysqlVersion: text(spec.mysqlVersion) }
          : { postgresVersion: text(spec.postgresVersion) ?? whole(spec.postgresVersion) }),
        tier: text(spec.tierPreset),
        storageGb: whole(spec.storageGb), availabilityType: text(spec.availabilityType),
        deletionProtection: flag(spec.deletionProtection), pointInTimeRecovery: flag(spec.pointInTimeRecovery),
      };
    case 'bucket':
      return { storageClass: text(spec.storageClass), versioning: flag(spec.versioning), publicAccessPrevention: text(spec.publicAccessPrevention) };
    case 'alert':
      // What it watches, in the words of the alert list; whom it emails is the person's own business.
      return alertSettings(spec);
    default:
      // A Secret is shown by name only.
      return {};
  }
}

/** An alert's summary, read from a stored spec only when it is one Soldeck saved (packages/core/src/alerts.ts). */
function alertSettings(spec: Spec): Record<string, unknown> {
  const target = spec.target as { type?: unknown; name?: unknown } | undefined;
  const condition = text(spec.condition);
  if (!target || !['service', 'job', 'database'].includes(String(target.type)) || typeof target.name !== 'string'
      || !condition || !Object.hasOwn(ALERT_CONDITIONS, condition)) {
    return {};
  }
  return { watches: alertWatchSummary(spec as unknown as AlertSpec) };
}

const PLURAL: Record<string, string> = {
  service: 'services', job: 'jobs', database: 'databases', bucket: 'buckets', secret: 'secrets', alert: 'alerts',
};

interface ProjectRow { name: string; googleProject: string; region: string; disconnected: boolean; deletedInGoogle: boolean }

export async function projectOf(scope: ReadScope): Promise<ProjectRow | null> {
  const { rows: [row] } = await scope.pool.query<ProjectRow>(
    `SELECT display_name AS name, project_id AS "googleProject", default_region AS region,
        disconnected_at IS NOT NULL AS disconnected, google_deleted_at IS NOT NULL AS "deletedInGoogle"
     FROM cloud_targets WHERE organization_id = $1 AND id = $2`,
    [scope.organizationId, scope.key.projectId],
  );
  return row ?? null;
}

const PROJECT_GONE = 'The project this key is for is no longer in Soldeck. Ask the person for a new key.';

/** `list_environments`: the project, its applications and their environments. */
export async function listEnvironments(scope: ReadScope): Promise<ReadOutcome> {
  const project = await projectOf(scope);
  if (!project) return { refusal: PROJECT_GONE };
  const { rows } = await scope.pool.query<{
    applicationId: string; applicationName: string; id: string; name: string; tier: string; reviewChanges: boolean | null;
    beingDeleted: boolean; changeUnderWay: boolean; resources: number;
  }>(
    `SELECT a.id AS "applicationId", a.name AS "applicationName", e.id, e.name, e.protection_tier AS tier,
        e.review_changes AS "reviewChanges",
        EXISTS (SELECT 1 FROM environment_teardowns t WHERE t.organization_id = e.organization_id AND t.environment_id = e.id
          AND t.status IN (${ACTIVE_TEARDOWN})) AS "beingDeleted",
        EXISTS (SELECT 1 FROM structural_changes c WHERE c.organization_id = e.organization_id AND c.environment_id = e.id
          AND c.status IN (${ACTIVE_CHANGE})) AS "changeUnderWay",
        (SELECT count(*)::int FROM managed_resources mr WHERE mr.organization_id = e.organization_id AND mr.environment_id = e.id
          AND ${LIVE_RESOURCE}) AS resources
     FROM environments e JOIN applications a ON (a.organization_id, a.id) = (e.organization_id, e.application_id)
     WHERE e.organization_id = $1 AND e.cloud_target_id = $2
     ORDER BY a.name, e.name`,
    [scope.organizationId, scope.key.projectId],
  );
  const applications = new Map<string, { id: string; name: string; environments: unknown[] }>();
  for (const row of rows) {
    const application = applications.get(row.applicationId) ?? { id: row.applicationId, name: row.applicationName, environments: [] };
    applications.set(row.applicationId, application);
    application.environments.push({
      id: row.id, name: row.name, tier: row.tier,
      status: row.beingDeleted ? 'being_deleted' : row.changeUnderWay ? 'change_under_way' : 'ready',
      resources: row.resources,
    });
  }
  return {
    view: {
      project: {
        name: project.name, googleProject: project.googleProject, region: project.region,
        status: project.deletedInGoogle ? 'deleted_in_google' : project.disconnected ? 'disconnected' : 'connected',
      },
      applications: [...applications.values()],
    },
  };
}

interface EnvironmentRow { id: string; name: string; tier: string; applicationName: string }

export async function environmentOf(scope: ReadScope, environmentId: unknown): Promise<EnvironmentRow | null> {
  if (typeof environmentId !== 'string' || !UUID_PATTERN.test(environmentId)) return null;
  const { rows: [row] } = await scope.pool.query<EnvironmentRow>(
    `SELECT e.id, e.name, e.protection_tier AS tier, a.name AS "applicationName"
     FROM environments e JOIN applications a ON (a.organization_id, a.id) = (e.organization_id, e.application_id)
     WHERE e.organization_id = $1 AND e.id = $2 AND e.cloud_target_id = $3`,
    [scope.organizationId, environmentId, scope.key.projectId],
  );
  return row ?? null;
}

/** `get_environment`: the resources Soldeck manages in one environment, with reduced settings. */
export async function getEnvironment(scope: ReadScope, environmentId: unknown): Promise<ReadOutcome> {
  const environment = await environmentOf(scope, environmentId);
  if (!environment) return { refusal: NO_ENVIRONMENT };
  const { rows } = await scope.pool.query<{ kind: string; name: string; status: string; spec: Spec | null; provisioned: boolean }>(
    `SELECT mr.resource_type AS kind, mr.name, mr.status, COALESCE(mr.applied_spec, mr.spec) AS spec,
        mr.applied_spec IS NOT NULL AS provisioned
     FROM managed_resources mr
     WHERE mr.organization_id = $1 AND mr.environment_id = $2 AND ${LIVE_RESOURCE}
     ORDER BY mr.resource_type, mr.name`,
    [scope.organizationId, environment.id],
  );
  const groups: Record<string, unknown[]> = { services: [], jobs: [], databases: [], buckets: [], secrets: [], alerts: [] };
  for (const row of rows) {
    const group = groups[PLURAL[row.kind] ?? ''];
    if (!group) continue;
    group.push({
      name: row.name, status: row.provisioned ? row.status : 'not_created_yet',
      ...(row.kind === 'secret' ? {} : { settings: settingsOf(row.kind, row.spec ?? {}, scope.key.mayReadVariableValues) }),
    });
  }
  return {
    view: {
      environment: { id: environment.id, name: environment.name, application: environment.applicationName, tier: environment.tier },
      variableValuesShown: scope.key.mayReadVariableValues,
      ...groups,
    },
  };
}

export interface LogRequest { environmentId: unknown; serviceName: unknown; lines: unknown; hours: unknown; severity: unknown }

/** `get_service_logs`: the newest lines of one service's logs, when the key may read logs. */
export async function getServiceLogs(scope: ReadScope, input: LogRequest, readLogs: ReadLogs, now = Date.now()): Promise<ReadOutcome> {
  if (!scope.key.mayReadLogs) return { refusal: 'This key may not read logs. The person can make a key that may, in Soldeck.' };
  const lines = input.lines === undefined ? 50 : input.lines;
  if (typeof lines !== 'number' || !Number.isInteger(lines) || lines < 1 || lines > MAX_LOG_LINES) {
    return { refusal: `lines must be a whole number from 1 to ${MAX_LOG_LINES}.` };
  }
  const hours = input.hours === undefined ? 1 : input.hours;
  if (typeof hours !== 'number' || !Number.isInteger(hours) || hours < 1 || hours > 24) return { refusal: 'hours must be a whole number from 1 to 24.' };
  const severity = input.severity === undefined ? 'all' : input.severity;
  if (severity !== 'all' && severity !== 'warnings' && severity !== 'errors') return { refusal: 'severity must be all, warnings or errors.' };
  if (typeof input.serviceName !== 'string' || !input.serviceName || input.serviceName.length > 100) return { refusal: NO_SERVICE };
  const environment = await environmentOf(scope, input.environmentId);
  if (!environment) return { refusal: NO_ENVIRONMENT };
  const project = await projectOf(scope);
  const { rows: [service] } = await scope.pool.query<{ name: string; provisioned: boolean }>(
    `SELECT mr.name, mr.applied_spec IS NOT NULL AS provisioned FROM managed_resources mr
     WHERE mr.organization_id = $1 AND mr.environment_id = $2 AND mr.resource_type = 'service' AND mr.name = $3 AND ${LIVE_RESOURCE}`,
    [scope.organizationId, environment.id, input.serviceName],
  );
  if (!service || !project) return { refusal: NO_SERVICE };
  if (!service.provisioned) return { refusal: 'This service is not created in Google Cloud yet, so it has no logs.' };
  if (project.disconnected || project.deletedInGoogle) return { refusal: 'The project is disconnected from Soldeck, so its logs cannot be read.' };
  const endTime = new Date(now).toISOString().replace(/\.\d{3}Z$/, '.000Z');
  const startTime = new Date(now - hours * 3_600_000).toISOString().replace(/\.\d{3}Z$/, '.000Z');
  const target = { projectId: project.googleProject, region: project.region, serviceName: service.name };
  const collected: LogEntry[] = [];
  let pageToken: string | undefined;
  let pages = 0;
  // Google gives 50 lines a page, newest first: four pages for the most a key may read, and never
  // more than eight (pages can come back short).
  do {
    pages += 1;
    const page = await readLogs(target, { startTime, endTime, severity, ...(pageToken ? { pageToken } : {}) }, scope.signal);
    collected.push(...page.entries);
    pageToken = page.nextPageToken;
  } while (pageToken && collected.length < lines && pages < 8);
  return {
    view: {
      service: service.name, environment: environment.name, from: startTime, to: endTime, newestFirst: true,
      moreLines: Boolean(pageToken) || collected.length > lines,
      lines: collected.slice(0, lines).map(entry => ({
        time: text(entry.timestamp) ?? null, severity: text(entry.severity) ?? null, textFromTheService: text(entry.message) ?? '',
      })),
    },
  };
}
