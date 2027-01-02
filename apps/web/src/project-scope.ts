/**
 * The signed-in Google account sees only the projects it can reach.
 *
 * This is the one place the web app decides what is hidden. `authenticateRequest` (auth.ts) asks
 * it for every API request and every page:
 *
 * 1. `resolveHiddenProjects` answers the stored projects (Cloud Targets) the account cannot reach
 *    in Google Cloud right now (packages/db/src/project-reach.ts, remembered per account for 15
 *    minutes). The answer travels with the actor as `hiddenCloudTargetIds`, and the lists filter by it.
 * 2. `assertRequestVisible` looks at what the request names, before the handler runs.
 *
 * ## An address is not a filter
 *
 * An id in a request is one of three things, and each is treated in its own way:
 *
 * - **An address** names the one row the request reads or acts on: every id in the path, and the
 *   few query parameters and body fields that say which row to act on (the Environment to create
 *   a service in, the database to restore). A handler given an address that names nothing would
 *   answer "not found" itself. Here, an address that names no row and one that names a row of a
 *   project out of reach get the same `404 Not found.`, decided by the same lines for every
 *   account: same status, same body, same headers, the same question to Google beforehand. So
 *   the two cannot be told apart.
 * - **A filter** narrows a list or picks what a page shows first: `?environmentId=` on Activity,
 *   `?env=` on a project page, `?ids=` on a poll for several databases. A request is NEVER
 *   refused because of a filter. A filter that names something deleted is ordinary use (Activity
 *   of a deleted Environment, a poll that still lists a database deleted a second ago), and the
 *   handler answers it: an empty list, an empty map, the default tab. Parity is reached the other
 *   way round: the id of a hidden row in a filter is ignored exactly like an id of nothing,
 *   because the handler's own queries leave out what the account cannot reach. That is the second
 *   layer, and for filters it is the only one: the value of a filter is not looked at here at all.
 *   tests/scope-hidden-missing-parity.test.ts compares, for every filter on every route and page,
 *   the answer for a hidden row with the answer for an id of nothing.
 * - **Another id** is no row of a project at all: a request id the browser makes up, an id Google
 *   or GitHub gave, the id of an install. It is not looked at here either.
 *
 * `ADDRESS_TEMPLATES` decides for every dynamic segment of a path, `PARAMETER_DECISIONS` for
 * every query parameter and body field, each with its reason. A query parameter with an id-like
 * name (`id`, `ids`, `...Id`, `...Ids`) that nobody listed is treated as an address, so a new one
 * cannot slip through unnoticed; a test fails for a name the code reads that has no decision.
 *
 * Everything else in a request is under the wide net: a Soldeck id anywhere in the path, the
 * query or the body (read as JSON, as a form and as text) that belongs only to hidden projects,
 * or the Google Cloud project ID of a hidden project, is answered `404 Not found.` too. The net
 * keeps a handler from ever acting on a hidden row through a field nobody listed. It has one
 * known cost: someone who already holds the id of a hidden row can confirm that it exists by
 * sending it in free text, where an unknown id is not refused. That is accepted and documented
 * (docs/adr/0006): the ids are random and cannot be guessed, and the answer says nothing else.
 *
 * Only UUIDs are looked at: Soldeck's row ids are UUIDs, so any other value can never be the id
 * of a hidden row, and the handler answers it.
 *
 * ## The path is read segment by segment
 *
 * The path is split on `/` first and each segment is decoded by itself, the way the router does
 * it. A segment that cannot be decoded is refused for every account (`MalformedAddressError`,
 * HTTP 400 from `apiRoute`): the path is never read undecoded, so a percent-encoded id cannot hide
 * behind a broken segment elsewhere, and an encoded `/` cannot shift the segments.
 *
 * ## Cost
 *
 * One extra database statement per request that carries at least one address: a lookup of the
 * addressed ids by primary key, in the one or two tables the address names (`missingAddressedIds`).
 * Requests without an address (lists, settings, the session) pay nothing. The body is walked once.
 * A request that is refused costs the same whichever of the two reasons applies: the same two
 * lookups, and for an account that has a hidden project the same question to Google (at most once
 * a minute per account).
 *
 * Nothing stored is deleted: the project is there again when an account that can reach it signs in.
 */
import type { Pool } from 'pg';
import { NotVisibleToAccountError, type ActorContext } from '../../../packages/core/src/actor';
import {
  collectRequestNames, collectUuids, hiddenEntityIds, missingAddressedIds, resolveProjectReach, SCOPED_ROW_TABLES,
  type AddressedId, type BodyFieldRule, type ProjectReach, type ProjectReachProbe, type ScopedRowTable,
} from '../../../packages/db/src/project-reach';
import { currentRequestContext, MAX_BODY_LIMIT_BYTES, readStreamWithLimit, RequestBodyTooLarge } from './json-body';

export interface ProjectScopeDependencies {
  pool: Pool;
  /** Asks Google, as the signed-in account, whether it shows a project. */
  probe: ProjectReachProbe;
}

let override: (() => Promise<ProjectScopeDependencies>) | null = null;

/**
 * Tests: where reach is read from. `null` restores the default. Under Vitest the default hides
 * nothing (route tests use made-up project ids no fake account lists), so tests of this rule
 * install their own.
 */
export function setProjectScopeDependencies(load: (() => Promise<ProjectScopeDependencies>) | null): void {
  override = load;
}

async function dependencies(): Promise<ProjectScopeDependencies | null> {
  if (override) return override();
  if (process.env.VITEST === 'true') return null;
  const { getRuntime, getProjectLifecyclePort } = await import('./runtime');
  return { pool: (await getRuntime()).pool, probe: getProjectLifecyclePort() };
}

/**
 * The stored projects `account` cannot reach (the lists are empty when it reaches every one).
 * Null only where reach is not read at all (tests that did not install a source).
 */
export async function resolveHiddenProjects(organizationId: string, account: string, nowMs?: number): Promise<ProjectReach | null> {
  const deps = await dependencies();
  if (!deps) return null;
  return resolveProjectReach(deps.pool, deps.probe, organizationId, account, { now: nowMs });
}

/** Asks Google again about every stored project ("Check my access again", and after connecting a project). */
export async function refreshProjectReach(actor: ActorContext): Promise<ProjectReach | null> {
  const deps = await dependencies();
  if (!deps) return null;
  return resolveProjectReach(deps.pool, deps.probe, actor.organizationId, actor.googleEmail ?? actor.actor, { refresh: true });
}

/** What a parameter is: the tables its value names a row of, or why it is not the id of such a row. */
export type ParameterRule = readonly ScopedRowTable[] | { readonly exempt: string };

const CLOUD_TARGET = ['cloud_targets'] as const;
const ENVIRONMENT = ['environments'] as const;
const APPLICATION = ['applications'] as const;
const MANAGED = ['managed_resources'] as const;
const EXTERNAL = ['external_resources'] as const;
/** A Service, Job, Database, Bucket or Secret: one Soldeck created, or one it found. */
const RESOURCE = ['managed_resources', 'external_resources'] as const;

const NOT_AN_ID = (what: string): ParameterRule => ({ exempt: `Not an id: ${what}.` });

/**
 * Every dynamic segment of an API route and of a page address. A template applies to every
 * address that starts with it, and lists only the segments it adds. tests/scope-hidden-missing-
 * parity.test.ts walks the route and page files and fails for a segment that has no rule here.
 */
export const ADDRESS_TEMPLATES: readonly (readonly [template: string, rules: Readonly<Record<string, ParameterRule>>])[] = [
  ['/api/agent-keys/[id]', {
    id: { exempt: 'The id of an agent key, kept in a file and not in the database. Its handler answers a missing key and a key of a hidden project alike.' },
  }],
  ['/api/agent-proposals/[id]', { id: ['agent_proposals'] }],
  ['/api/application-deletions/[id]', { id: ['application_deletions'] }],
  ['/api/applications/[id]', { id: APPLICATION }],
  ['/api/audit-log/[id]', {
    id: { exempt: 'The number of an Activity entry, not a UUID. Its handler reads a hidden entry and a missing one through the same filtered query, and answers both alike.' },
  }],
  ['/api/buckets/[origin]/[id]', { origin: NOT_AN_ID('the word "managed" or "external"'), id: RESOURCE }],
  ['/api/changes/[id]', { id: ['structural_changes'] }],
  ['/api/cloud-targets/[id]', { id: CLOUD_TARGET }],
  ['/api/cloud-targets/[id]/deleted-database-backups/[backupId]', {
    backupId: { exempt: 'The id Google Cloud SQL gave a backup. Soldeck stores no row for it; Google answers whether it exists.' },
  }],
  ['/api/cloud-targets/[id]/discover/[discoveryId]', { discoveryId: ['discovery_runs'] }],
  ['/api/cloud-targets/[id]/iam/service-accounts/[email]', { email: NOT_AN_ID('the email address of a service account in Google Cloud') }],
  ['/api/databases/[id]', { id: RESOURCE }],
  ['/api/databases/[id]/mutations/[mutationId]', { mutationId: ['database_admin_mutations'] }],
  ['/api/deployments/[id]', { id: ['deployments'] }],
  ['/api/drift-review-items/[id]', { id: ['drift_review_items'] }],
  ['/api/environments/[id]', { id: ENVIRONMENT }],
  ['/api/environments/[id]/services/[serviceId]', { serviceId: MANAGED }],
  ['/api/external-resources/[id]', { id: EXTERNAL }],
  ['/api/jobs/[origin]/[id]', { origin: NOT_AN_ID('the word "managed" or "external"'), id: RESOURCE }],
  ['/api/jobs/[origin]/[id]/executions/[executionName]', { executionName: NOT_AN_ID('the name Google Cloud Run gave an execution') }],
  ['/api/managed-resources/[id]', { id: MANAGED }],
  ['/api/operations/[id]', { id: ['operations'] }],
  ['/api/ownership-changes/[id]', { id: ['resource_ownership_changes'] }],
  ['/api/services/[origin]/[id]', { origin: NOT_AN_ID('the word "managed" or "external"'), id: RESOURCE }],
  ['/api/services/[origin]/[id]/domains/[domain]', { domain: NOT_AN_ID('a domain name') }],
  ['/api/services/[origin]/[id]/observability/[stream]', { stream: NOT_AN_ID('the word "logs", "metrics" or "errors"') }],
  ['/api/teardowns/[id]', { id: ['environment_teardowns'] }],
  // Pages.
  ['/buckets/[origin]/[id]', { origin: NOT_AN_ID('the word "managed" or "external"'), id: RESOURCE }],
  ['/databases/[origin]/[id]', { origin: NOT_AN_ID('the word "managed" or "external"'), id: RESOURCE }],
  ['/environments/[id]', { id: ENVIRONMENT }],
  ['/jobs/[origin]/[id]', { origin: NOT_AN_ID('the word "managed" or "external"'), id: RESOURCE }],
  ['/projects/[id]', { id: CLOUD_TARGET }],
  ['/projects/[id]/environments/[envId]', { envId: ENVIRONMENT }],
  ['/secrets/[origin]/[id]', { origin: NOT_AN_ID('the word "managed" or "external"'), id: RESOURCE }],
  ['/services/[origin]/[id]', { origin: NOT_AN_ID('the word "managed" or "external"'), id: RESOURCE }],
  // Only topics Soldeck created have a page.
  ['/topics/[origin]/[id]', { origin: NOT_AN_ID('the word "managed"'), id: MANAGED }],
];

/**
 * What the value of a query parameter or body field is to the account check:
 * - `address`: the id of the one row the request reads or acts on. An id that names no row and the
 *   id of a row out of reach get the same "Not found." before the handler runs.
 * - `filter`: an id that narrows a list or picks what a page shows first. Never refused and not
 *   looked at: the handler answers, and its own queries leave out what the account cannot reach.
 * - `other`: an id that is no row of a project. Never refused and not looked at.
 */
export type ParameterKind = 'address' | 'filter' | 'other';

export interface ParameterDecision {
  where: 'query' | 'body';
  name: string;
  /**
   * The route or page addresses the decision is for, as templates, each with everything under it.
   * Absent: every address. A decision with `on` wins over one without, for the same name.
   */
  on?: readonly string[];
  kind: ParameterKind;
  /** The tables the id names a row of (`address`), or narrows to (`filter`). None for `other`. */
  tables: readonly ScopedRowTable[];
  /** Why it is that kind. */
  reason: string;
}

const NO_ROW: readonly ScopedRowTable[] = [];
/** The routes that remove one resource of an Environment by `?resourceId=`. */
const REMOVE_ONE_RESOURCE = [
  '/api/environments/[id]/buckets', '/api/environments/[id]/databases', '/api/environments/[id]/jobs', '/api/environments/[id]/secrets',
  '/api/environments/[id]/topics', '/api/environments/[id]/alerts',
];

/**
 * The one table of decisions: what every query parameter and body field that can carry an id is.
 * tests/scope-hidden-missing-parity.test.ts reads this table, walks every route and page with
 * every entry, and fails for an id-like name the code reads that is not here.
 *
 * How to decide for a new parameter. If the handler would answer "not found" itself for an id
 * that names nothing, it is an `address`. If it would answer with fewer rows, an empty list or
 * the default view, it is a `filter`, and its handler must leave out what the account cannot
 * reach by its own queries (the test compares a hidden row with an id of nothing). If the value
 * is no row of a project, it is `other`.
 */
export const PARAMETER_DECISIONS: readonly ParameterDecision[] = [
  // Query parameters that narrow a list or pick what a page shows.
  { where: 'query', name: 'cloudTargetId', kind: 'filter', tables: CLOUD_TARGET,
    reason: 'Narrows Activity and the audit log to one project, and picks the project the found-resources page opens. A project that was removed gives an empty history, not an error.' },
  { where: 'query', name: 'cloudTargetId', on: ['/api/external-resources'], kind: 'address', tables: CLOUD_TARGET,
    reason: 'GET /api/external-resources?cloudTargetId= reads the found resources of that one project and answers "Project not found." itself when there is none.' },
  { where: 'query', name: 'projectId', kind: 'filter', tables: CLOUD_TARGET,
    reason: 'The name the pages use for a stored project: the Activity filter, the blueprints page, the old /operations address. A Google Cloud project ID is never a UUID.' },
  { where: 'query', name: 'targetId', kind: 'filter', tables: CLOUD_TARGET,
    reason: 'An older name for the same choice of project on the blueprints and found-resources pages.' },
  { where: 'query', name: 'project', kind: 'filter', tables: CLOUD_TARGET,
    reason: 'Picks the project the found-resources page opens. Without a usable value the page goes to the start page.' },
  { where: 'query', name: 'environmentId', kind: 'filter', tables: ENVIRONMENT,
    reason: 'Narrows Activity, the audit log and the operations list to one Environment, and picks the Environment of the blueprints page. Activity of a deleted Environment is a history worth opening.' },
  { where: 'query', name: 'env', kind: 'filter', tables: ENVIRONMENT,
    reason: 'Picks the Environment a project page or a resource page shows first. A value that is not one of its Environments gives the default.' },
  { where: 'query', name: 'environments', kind: 'filter', tables: ENVIRONMENT,
    reason: 'GET /api/cloud-targets/[id]/managed-resources?environments=a,b: a list to choose from among the Environments of the project in the path.' },
  { where: 'query', name: 'applicationId', kind: 'filter', tables: APPLICATION,
    reason: 'Narrows Activity and the audit log to one Application, also one that has been deleted.' },
  { where: 'query', name: 'ids', kind: 'filter', tables: RESOURCE,
    reason: 'GET /api/cloud-targets/[id]/database-states?ids=a,b: a list of databases to poll. One deleted a moment ago is simply left out of the answer.' },
  { where: 'query', name: 'resourceId', kind: 'filter', tables: RESOURCE,
    reason: 'Narrows the operations list to one resource.' },
  { where: 'query', name: 'resource', kind: 'filter', tables: RESOURCE,
    reason: 'The resource a project page opens in its side panel, read in the browser from the list the page already has.' },
  { where: 'query', name: 'service', kind: 'filter', tables: MANAGED,
    reason: 'The service the deploy page selects first, among the services of the Environment in the path. Otherwise none is selected.' },
  { where: 'query', name: 'operationId', kind: 'filter', tables: ['operations'],
    reason: 'An old link to one operation in a list: the page opens the list and asks for the operation by its own address, which is checked there.' },
  { where: 'query', name: 'inspect', kind: 'filter', tables: ['operations', 'deployments'],
    reason: 'The entry a list page opens in its side panel (`operation:<id>`, `deployment:<id>`), read in the browser, which asks for it by its own address.' },
  { where: 'query', name: 'copyEnvironmentId', kind: 'filter', tables: ENVIRONMENT,
    reason: 'The Environment of the service a project page offers to copy into the Environment it shows, read in the browser, which asks for the copy plan by its own address, where the id is checked. Otherwise no copy is offered.' },
  { where: 'query', name: 'copyServiceId', kind: 'filter', tables: MANAGED,
    reason: 'The service of that other Environment to copy, read in the browser and checked by the copy plan in the same way.' },
  { where: 'query', name: 'copyToServiceId', kind: 'filter', tables: MANAGED,
    reason: 'The service of the shown Environment that a copy goes onto, read in the browser, which sends it to the copy plan as `targetServiceId`, where it is checked.' },
  // Query parameters that say which row to act on.
  { where: 'query', name: 'resourceId', on: REMOVE_ONE_RESOURCE, kind: 'address', tables: MANAGED,
    reason: 'DELETE ...?resourceId= removes that one resource.' },
  { where: 'query', name: 'resourceId', on: ['/api/environments/[id]/observe'], kind: 'address', tables: MANAGED,
    reason: 'Reads the live state of that one resource and answers "not found" itself when there is none.' },
  { where: 'query', name: 'managedResourceId', kind: 'address', tables: MANAGED,
    reason: 'GET /api/environments/[id]/deployments?managedResourceId= reads the deployments of that one service and answers "not found" itself when there is none.' },
  { where: 'query', name: 'environmentId', on: ['/api/github/app'], kind: 'address', tables: ENVIRONMENT,
    reason: 'The Environment a GitHub connection is set up for. Its routes answer "Environment not found." themselves when there is none.' },
  { where: 'query', name: 'serviceId', kind: 'address', tables: MANAGED,
    reason: 'DELETE /api/environments/[id]/services?serviceId= removes that one service.' },
  { where: 'query', name: 'targetEnvironmentId', kind: 'address', tables: ENVIRONMENT,
    reason: 'GET /api/environments/[id]/services/[serviceId]/copy-plan?targetEnvironmentId= reads what copying the service to that one Environment would do, and answers "Environment not found." itself when there is none.' },
  { where: 'query', name: 'targetServiceId', kind: 'address', tables: MANAGED,
    reason: 'The one service a copy would go onto (or the word "new"). The copy plan answers "Service not found." itself when an id names none.' },
  { where: 'query', name: 'projectId', on: ['/api/images'], kind: 'address', tables: CLOUD_TARGET,
    reason: 'GET /api/images/tags and /api/images/resolve read registries for that one project and answer "Project not found." themselves when there is none.' },
  { where: 'query', name: 'changeId', kind: 'address', tables: ['structural_changes'],
    reason: 'GET /api/environments/[id]/changes?changeId= reads that one change.' },
  // Query parameters that are no row of a project.
  { where: 'query', name: 'id', on: ['/api/account/project-creation'], kind: 'other', tables: NO_ROW,
    reason: 'The id of a project creation of the account, kept in memory. Anywhere else `?id=` is an id-like name nobody listed, and so an address.' },
  { where: 'query', name: 'installationId', kind: 'other', tables: NO_ROW, reason: 'The number GitHub gave an App installation.' },
  { where: 'query', name: 'repositoryId', kind: 'other', tables: NO_ROW, reason: 'The number GitHub gave a repository.' },
  { where: 'query', name: 'region', kind: 'other', tables: NO_ROW,
    reason: 'A Google Cloud region name (GET /api/images/resolve?region=: where a ghcr.io or quay.io image would be pulled through), no row.' },

  // Body fields (JSON keys at any depth, and form fields) that name the row to act on or with.
  { where: 'body', name: 'cloudTargetId', kind: 'address', tables: CLOUD_TARGET, reason: 'The project to create something in.' },
  { where: 'body', name: 'projectId', on: ['/api/agent-keys'], kind: 'address', tables: CLOUD_TARGET, reason: 'The one project an agent key is for.' },
  { where: 'body', name: 'changeId', on: ['/api/agent-proposals'], kind: 'address', tables: ['structural_changes'],
    reason: 'The change a proposal became, recorded on it.' },
  { where: 'body', name: 'correlationId', on: ['/api/agent-proposals'], kind: 'other', tables: NO_ROW,
    reason: 'The id Activity gave the person\'s own "Enable API" request that a proposal became. No row has it as its id; the handler looks for it only in the Activity entries of the proposal\'s own project.' },
  { where: 'body', name: 'applicationId', kind: 'address', tables: APPLICATION, reason: 'The Application to act on.' },
  { where: 'body', name: 'environmentId', kind: 'address', tables: ENVIRONMENT, reason: 'The Environment to act in.' },
  { where: 'body', name: 'targetEnvironmentId', kind: 'address', tables: ENVIRONMENT, reason: 'The Environment a copy or a move goes to.' },
  { where: 'body', name: 'sourceEnvironmentId', kind: 'address', tables: ENVIRONMENT, reason: 'The Environment a copy or a move comes from.' },
  { where: 'body', name: 'contextEnvironmentId', kind: 'address', tables: ENVIRONMENT, reason: 'The Environment a found resource is used from.' },
  { where: 'body', name: 'managedResourceId', kind: 'address', tables: MANAGED, reason: 'The resource to deploy to or act on.' },
  { where: 'body', name: 'preDeployMigrationJobId', kind: 'address', tables: MANAGED, reason: 'The job to run before a deployment.' },
  { where: 'body', name: 'externalResourceId', kind: 'address', tables: EXTERNAL, reason: 'The found resource to act on.' },
  { where: 'body', name: 'externalDatabaseIds', kind: 'address', tables: EXTERNAL, reason: 'The found databases to connect a service or job to: each one is acted on.' },
  { where: 'body', name: 'resourceId', kind: 'address', tables: RESOURCE, reason: 'The resource to act on.' },
  { where: 'body', name: 'serviceId', kind: 'address', tables: RESOURCE, reason: 'The service to act on.' },
  { where: 'body', name: 'databaseId', kind: 'address', tables: RESOURCE, reason: 'The database to act on.' },
  { where: 'body', name: 'sourceDatabaseId', kind: 'address', tables: RESOURCE, reason: 'The database a restore or a copy reads from.' },
  { where: 'body', name: 'targetDatabaseId', kind: 'address', tables: RESOURCE, reason: 'The database a restore or a copy writes to.' },
  { where: 'body', name: 'deploymentId', kind: 'address', tables: ['deployments'], reason: 'The deployment to roll back to or act on.' },
  { where: 'body', name: 'operationId', kind: 'address', tables: ['operations'], reason: 'The operation to confirm or act on.' },
  { where: 'body', name: 'backupId', kind: 'address', tables: ['database_backups'],
    reason: 'The backup Soldeck recorded to restore from. The id Google gave it is `externalBackupId`.' },
  // Body fields that are no row of a project. No body field is a filter today: lists are asked for with GET.
  { where: 'body', name: 'requestId', kind: 'other', tables: NO_ROW, reason: 'An idempotency key the browser makes up before the row exists. Only ever compared with stored request ids.' },
  { where: 'body', name: 'buildId', kind: 'other', tables: NO_ROW, reason: 'The id Google Cloud Build gave a build.' },
  { where: 'body', name: 'externalBackupId', kind: 'other', tables: NO_ROW, reason: 'The id Google Cloud SQL gave a backup.' },
  { where: 'body', name: 'githubInstallationId', kind: 'other', tables: NO_ROW,
    reason: 'The number GitHub gave an App installation, in a deployment source. Checked against the connections of the signed-in account.' },
  { where: 'body', name: 'githubRepositoryId', kind: 'other', tables: NO_ROW, reason: 'The number GitHub gave a repository, in a deployment source.' },
  { where: 'body', name: 'previousInstallId', kind: 'other', tables: NO_ROW, reason: 'The id of an install, typed by the user. An install is not a row of a project.' },
  { where: 'body', name: 'expectedInstallIds', kind: 'other', tables: NO_ROW, reason: 'The ids of the installs the browser was shown. An install is not a row of a project.' },
  { where: 'body', name: 'event', on: ['/api/install/take-over-notice'], kind: 'other', tables: NO_ROW,
    reason: 'The take-over notice to close, by the id its Activity entries share. Compared only with the entries the account can see.' },
];

/** A name that says "id": `id`, `ids`, `...Id`, `...Ids`. */
const ID_LIKE_NAME = /(?:^ids?|Ids?)$/;

/** What a query parameter with an id-like name nobody listed is: the address of a row of some scoped table. */
export const UNLISTED_ID_PARAMETER: ParameterDecision = {
  where: 'query', name: '', kind: 'address', tables: SCOPED_ROW_TABLES,
  reason: 'An id-like name nobody listed. Until it has a decision of its own it must name a stored row.',
};

const DYNAMIC_SEGMENT = /^\[(.+)\]$/;

/** True when the address `segments` is `template` or is under it. A `[name]` part matches any segment. */
function matchesTemplate(template: string, segments: readonly string[]): boolean {
  const parts = template.split('/').filter(Boolean);
  return parts.length <= segments.length && parts.every((part, index) => DYNAMIC_SEGMENT.test(part) || part === segments[index]);
}

/**
 * The decision for a query parameter or a body field of a request to `pathname` (an address, or a
 * route template), or null for a name that carries no id: free text, under the wide net.
 */
export function parameterDecision(where: 'query' | 'body', name: string, pathname: string | readonly string[]): ParameterDecision | null {
  const segments = typeof pathname === 'string' ? pathname.split('/').filter(Boolean) : pathname;
  let general: ParameterDecision | null = null;
  for (const entry of PARAMETER_DECISIONS) {
    if (entry.where !== where || entry.name !== name) continue;
    if (!entry.on) general = entry;
    else if (entry.on.some(template => matchesTemplate(template, segments))) return entry;
  }
  if (general) return general;
  return where === 'query' && ID_LIKE_NAME.test(name) ? UNLISTED_ID_PARAMETER : null;
}

/** A path that cannot be read: one of its segments is not valid percent-encoding. Refused for every account. */
export class MalformedAddressError extends NotVisibleToAccountError {
  constructor() {
    super();
    this.name = 'MalformedAddressError';
  }
}

/**
 * The segments of a path, split on `/` first and then decoded one by one, as the router does it:
 * an encoded `/` stays inside its segment and cannot shift the others. Null when a segment cannot
 * be decoded; the path is then not read at all.
 */
export function decodedPathSegments(pathname: string): string[] | null {
  const segments: string[] = [];
  for (const raw of pathname.split('/')) {
    if (!raw) continue;
    try {
      segments.push(decodeURIComponent(raw));
    } catch {
      return null;
    }
  }
  return segments;
}

/** True when every segment of the request's path can be decoded. `apiRoute` answers 400 otherwise. */
export function hasReadableAddress(url: string): boolean {
  try {
    return decodedPathSegments(new URL(url).pathname) !== null;
  } catch {
    return false;
  }
}

/** The dynamic segments among `segments` and their rules. */
function rulesOfSegments(segments: readonly string[]): Map<string, { value: string; rule: ParameterRule }> {
  const found = new Map<string, { value: string; rule: ParameterRule }>();
  for (const [template, rules] of ADDRESS_TEMPLATES) {
    if (!matchesTemplate(template, segments)) continue;
    template.split('/').filter(Boolean).forEach((part, index) => {
      const name = DYNAMIC_SEGMENT.exec(part)?.[1];
      const rule = name ? rules[name] : undefined;
      if (name && rule) found.set(name, { value: segments[index]!, rule });
    });
  }
  return found;
}

/**
 * The dynamic segments of an address and their rules. `pathname` is a route template
 * (`/api/environments/[id]/services`) or an address whose segments are already decoded.
 */
export function addressRules(pathname: string): Map<string, { value: string; rule: ParameterRule }> {
  return rulesOfSegments(pathname.split('/').filter(Boolean));
}

/**
 * What a request names: its strings (to look for a hidden project's own id), every Soldeck id in
 * them outside the values of filters and other ids, and the ids that address a stored row.
 */
interface RequestNames {
  strings: Set<string>;
  ids: Set<string>;
  addressed: AddressedId[];
  /** The ids that were the value of a filter or of another id: not looked at. */
  setAside: Set<string>;
}

function address(names: RequestNames, value: string, tables: readonly ScopedRowTable[] | null | undefined): void {
  if (!tables) return;
  for (const id of collectUuids(value)) names.addressed.push({ id, tables });
}

/** What the body walk does with a key: see `collectRequestNames`. */
function bodyFieldRule(name: string, segments: readonly string[]): BodyFieldRule {
  const decision = parameterDecision('body', name, segments);
  if (!decision) return null;
  return decision.kind === 'address' ? { address: decision.tables } : { setAside: true };
}

/**
 * The bytes of the request body, or null when the request has none.
 *
 * Inside `apiRoute` they are the bytes the wrapper read and kept for this request, so the guard
 * sees the body whatever its content type and whether or not the handler has read it. Outside it
 * (a unit test calling a module function, a route not yet wrapped) the request is cloned and read,
 * up to the largest body any route may accept. A body that is there but cannot be read is refused,
 * never skipped.
 */
async function bodyBytes(request: Request): Promise<Uint8Array | null> {
  if (['GET', 'HEAD', 'OPTIONS'].includes(request.method.toUpperCase())) return null;
  const kept = currentRequestContext();
  if (kept) return kept.body.byteLength ? kept.body : null;
  if (!request.body) return null;
  if (request.bodyUsed) {
    throw new Error('The request body was read before the account check. Export the route with apiRoute, or check the account first.');
  }
  if (Number(request.headers.get('content-length')) > MAX_BODY_LIMIT_BYTES) throw new RequestBodyTooLarge(MAX_BODY_LIMIT_BYTES);
  return readStreamWithLimit(request.clone().body, MAX_BODY_LIMIT_BYTES);
}

/**
 * Adds everything a body names, read in every way a handler could read it: as JSON (whatever the
 * `Content-Type` says), as URL-encoded form fields, as multipart form fields (names, values, file
 * names and file contents), and as plain text. Each reading is walked once.
 *
 * Only the JSON reading knows which key a value is under, so only there is the value of a field
 * that is no row to act on (`other`, or a filter) set aside. The other readings see the same
 * bytes without their keys: an id they find is looked at unless the JSON reading set it aside and
 * found it nowhere else. A body that is not JSON has nothing set aside.
 */
async function collectFromBody(bytes: Uint8Array, contentType: string | null, names: RequestNames,
  segments: readonly string[]): Promise<void> {
  const noFields = () => null;
  const addressTables = (key: string) => {
    const decision = parameterDecision('body', key, segments);
    return decision?.kind === 'address' ? decision.tables : null;
  };
  const text = new TextDecoder().decode(bytes);
  // The readings without keys: their ids are added at the end, less what the JSON reading set aside.
  const keyless: RequestNames = { strings: names.strings, ids: new Set(), addressed: names.addressed, setAside: new Set() };
  const setAsideInJson = new Set<string>();
  collectRequestNames(text, keyless, noFields);
  try {
    collectRequestNames(JSON.parse(text) as unknown, { ...names, setAside: setAsideInJson }, key => bodyFieldRule(key, segments));
  } catch {
    // Not JSON.
  }
  // Always read as a form too: a text can be valid JSON and a form at once, and a form decodes `%2d` and `+`.
  for (const [key, value] of new URLSearchParams(text)) {
    collectRequestNames([key, value], keyless, noFields);
    address(names, value, addressTables(key));
  }
  if ((contentType ?? '').toLowerCase().includes('multipart/form-data')) {
    try {
      const form = await new Response(bytes as Uint8Array<ArrayBuffer>, { headers: { 'Content-Type': contentType! } }).formData();
      for (const [key, value] of form) {
        if (typeof value === 'string') {
          collectRequestNames([key, value], keyless, noFields);
          address(names, value, addressTables(key));
        } else {
          collectRequestNames([key, value.name, await value.text()], keyless, noFields);
        }
      }
    } catch {
      // Not a form a handler could read either; the text above was still looked at.
    }
  }
  for (const id of keyless.ids) if (!setAsideInJson.has(id)) names.ids.add(id);
  for (const id of setAsideInJson) names.setAside.add(id);
}

/** Everything the request names in its path, its query and its body. */
async function namesOf(request: Request): Promise<RequestNames> {
  const url = new URL(request.url);
  // Split first, then decode each segment: never the whole path at once, and never undecoded.
  const segments = decodedPathSegments(url.pathname);
  if (!segments) throw new MalformedAddressError();
  const names: RequestNames = { strings: new Set(segments), ids: collectUuids(segments), addressed: [], setAside: new Set() };
  for (const { value, rule } of rulesOfSegments(segments).values()) address(names, value, 'exempt' in rule ? null : rule);
  for (const [name, value] of url.searchParams) {
    names.strings.add(name);
    names.strings.add(value);
    collectUuids(name, names.ids);
    const decision = parameterDecision('query', name, segments);
    if (decision && decision.kind !== 'address') {
      // A filter, or an id that is no row of a project: its handler answers, whatever it names.
      collectUuids(value, names.setAside);
      continue;
    }
    collectUuids(value, names.ids);
    address(names, value, decision?.tables);
  }
  const bytes = await bodyBytes(request);
  if (bytes) await collectFromBody(bytes, request.headers.get('content-type'), names, segments);
  return names;
}

/**
 * True when `text` holds `projectId` as a whole word: `prod` is in `projects/prod/secrets/x` and in
 * `{"projectId":"prod"}`, not in `production` or `example-prod`.
 */
export function mentionsProjectId(text: string, projectId: string): boolean {
  const id = projectId.trim().toLowerCase();
  if (!id) return false;
  const lower = text.toLowerCase();
  const isWordCharacter = (character: string | undefined) => character !== undefined && /[a-z0-9_-]/.test(character);
  for (let at = lower.indexOf(id); at !== -1; at = lower.indexOf(id, at + 1)) {
    if (!isWordCharacter(lower[at - 1]) && !isWordCharacter(lower[at + id.length])) return true;
  }
  return false;
}

/** Before a request is refused, Google is asked again at most this often per account. */
const RECHECK_AFTER_MS = 60_000;
const lastRecheck = new Map<string, number>();

/** True when the request names something that belongs only to the hidden projects of `reach`. */
async function namesHidden(deps: ProjectScopeDependencies, organizationId: string, reach: ProjectReach,
  names: RequestNames): Promise<boolean> {
  if (!reach.hiddenCloudTargetIds.length) return false;
  for (const projectId of reach.hiddenProjectIds) {
    for (const value of names.strings) if (mentionsProjectId(value, projectId)) return true;
  }
  if (!names.ids.size) return false;
  return (await hiddenEntityIds(deps.pool, organizationId, [...names.ids], reach.hiddenCloudTargetIds)).length > 0;
}

/**
 * Throws `NotVisibleToAccountError` (HTTP 404 "Not found.") when the request cannot be answered
 * for this account:
 * - an address (see the top of this file) names no row at all, or
 * - the request names something that belongs only to projects the account cannot reach: a Soldeck
 *   id anywhere in the path, the query or the body, or the GCP project id of a hidden project.
 *   The values of filters and of ids that are no row of a project are not part of this.
 * A path with a segment that cannot be decoded is refused too (`MalformedAddressError`).
 * No body type and no reading order skips the body: see `bodyBytes` and `collectFromBody`.
 *
 * Both cases end in the same lines below, for every account: the same error, and, for an account
 * that has a hidden project, the same question to Google first (at most once a minute per
 * account), so an account that was just given access to a project does not wait 15 minutes for
 * it. Answers the reach to use for the rest of the request.
 */
export async function assertRequestVisible(request: Request, organizationId: string, reach: ProjectReach): Promise<ProjectReach> {
  const deps = await dependencies();
  if (!deps) return reach;
  const names = await namesOf(request);
  // Both questions are always asked, in this order, so "no such address" and "an address out of reach" cost the same.
  const missing = (await missingAddressedIds(deps.pool, organizationId, names.addressed)).length > 0;
  const hidden = await namesHidden(deps, organizationId, reach, names);
  if (!missing && !hidden) return reach;
  const now = Date.now();
  if (reach.hiddenCloudTargetIds.length && now - (lastRecheck.get(reach.account) ?? 0) >= RECHECK_AFTER_MS) {
    lastRecheck.set(reach.account, now);
    const again = await resolveProjectReach(deps.pool, deps.probe, organizationId, reach.account, { refresh: true });
    const stillHidden = await namesHidden(deps, organizationId, again, names);
    if (!missing && !stillHidden) return again;
  }
  throw new NotVisibleToAccountError();
}

/** Tests: forget when Google was last asked again. */
export function resetProjectScopeRechecks(): void {
  lastRecheck.clear();
}

/** True when the Cloud Target is hidden from the actor. */
export function isHiddenTarget(actor: Pick<ActorContext, 'hiddenCloudTargetIds'>, cloudTargetId: string | null | undefined): boolean {
  return Boolean(cloudTargetId && actor.hiddenCloudTargetIds?.includes(cloudTargetId));
}

/** `items` without those in hidden projects. `targetOf` answers an item's Cloud Target id (null: not in a project). */
export function visibleTo<T>(
  actor: Pick<ActorContext, 'hiddenCloudTargetIds'>, items: readonly T[], targetOf: (item: T) => string | null | undefined,
): T[] {
  if (!actor.hiddenCloudTargetIds?.length) return [...items];
  return items.filter(item => !isHiddenTarget(actor, targetOf(item)));
}
