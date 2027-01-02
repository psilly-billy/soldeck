/**
 * What an account is told about something in a project it cannot reach must be exactly what it is
 * told about something that does not exist (docs/adr/0006). There are two ways to get there, and
 * apps/web/src/project-scope.ts decides for every parameter which one applies:
 *
 * - An ADDRESS names the one row a request reads or acts on. An address that names nothing and an
 *   address of a hidden row both get the same `404 Not found.` before the handler runs: the same
 *   status, body and headers, and the same question to Google.
 * - A FILTER narrows a list or picks what a page shows first. It is never refused. The handler
 *   runs, and its own queries leave out what the account cannot reach, so the id of a hidden row
 *   is ignored exactly like an id of nothing: the two answers are compared here byte for byte.
 *
 * Two answers alike prove nothing when the handler failed early for both (a dependency that throws
 * in tests answers the same error to every id). So every walk also opens the route or page at the
 * address of something the account reaches, with the rows and fakes of Google its main path needs
 * (route-walk-fakes.ts), and that answer must be a success or listed with its reason
 * (`REACHABLE_NON_SUCCESS`, `REACHABLE_PAGES_NOT_SHOWN`); a listed answer no longer given fails too.
 *
 * This walks every API route and every page with every parameter of that one table, and with every
 * id in an address. Nothing is skipped. The decisions are pinned below and compared with the code
 * in both directions: a route, page or parameter that is added without a decision fails here, and
 * so does an entry here that no longer exists.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, inject, test, vi } from 'vitest';
import { accessCookie } from './access-cookie';
import {
  AllowList, ASYNC_NOT_RUN, asyncServerComponentNames, mainPathQuery, mainPathSegment, REDIRECTING_PAGES, renderServerTree, seedMainPathRows, type MainPathRows,
} from './route-walk-fakes';
import { ACCOUNT, marksOf, startScopeWorld, type ScopeWorld } from './scope-fixtures';
import { createTestDatabase } from './test-database';

const nav = vi.hoisted(() => {
  class Navigation extends Error {
    constructor(readonly what: string) { super(what); }
  }
  const state = { path: '/', cookie: '' };
  return {
    Navigation,
    state,
    headers: () => ({
      headers: async () => new Headers({ host: '127.0.0.1:3999', cookie: state.cookie, 'x-soldeck-path': state.path }),
      cookies: async () => ({ get: () => undefined }),
    }),
    navigation: () => ({
      redirect: (url: string) => { throw new Navigation(`REDIRECT ${url}`); },
      notFound: () => { throw new Navigation('NOT FOUND'); },
      useRouter: () => ({ push() {}, refresh() {}, replace() {} }),
      usePathname: () => '/',
      useSearchParams: () => new URLSearchParams(),
    }),
  };
});
// Project creation and deletion refuse to run in tests without fakes of Google: with them, their routes run their main path.
vi.mock('../apps/web/src/project-deletion-api', async importOriginal => (await import('./route-walk-fakes')).projectDeletionApiWithFakes(importOriginal));
vi.mock('../apps/web/src/project-creation-api', async importOriginal => (await import('./route-walk-fakes')).projectCreationApiWithFakes(importOriginal));
vi.mock('next/headers', nav.headers);
vi.mock('../apps/web/node_modules/next/headers.js', nav.headers);
vi.mock('next/navigation', nav.navigation);
vi.mock('../apps/web/node_modules/next/navigation.js', nav.navigation);

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
type Handler = (request: Request, context: { params: Promise<Record<string, string>> }) => Promise<Response> | Response;
type RouteModule = Partial<Record<Method, Handler>>;
type PageModule = { default: (props: unknown) => unknown; generateMetadata?: (props: unknown) => unknown };
type Scope = typeof import('../apps/web/src/project-scope');
type Decision = Scope['PARAMETER_DECISIONS'][number];

const METHODS: Method[] = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
const BASE = 'http://127.0.0.1:3999';
const UNIFORM = '{"error":"Not found."}';

const routeModules = import.meta.glob<RouteModule>('../apps/web/src/app/api/**/route.ts');
const pageModules = import.meta.glob<PageModule>('../apps/web/src/app/**/page.tsx');
/** `/api/environments/[id]/services` for its route file; `/projects/[id]` for its page file (`/` for the home page). */
const routes = Object.entries(routeModules)
  .map(([file, load]) => ({ template: `/api/${file.replace(/^.*\/app\/api\//, '').replace(/\/route\.ts$/, '')}`, load }))
  .sort((a, b) => a.template.localeCompare(b.template));
const pages = Object.entries(pageModules)
  .map(([file, load]) => ({ template: `/${file.replace(/^.*\/app\//, '').replace(/\/?page\.tsx$/, '')}`, load }))
  .sort((a, b) => a.template.localeCompare(b.template));

/**
 * Dynamic segments that are not the id of a stored row, by address and name. Compared with
 * `ADDRESS_TEMPLATES` in both directions.
 */
const SEGMENTS_THAT_ARE_NOT_ROW_IDS: Record<string, string> = {
  '/api/agent-keys/[id] id': 'The id of an agent key, kept in a file and not in the database. Its handler answers a hidden key and a missing one alike (tests/agent-routes.test.ts).',
  '/api/audit-log/[id] id': 'The number of an Activity entry. Its own handler answers a hidden entry and a missing one alike (checked below).',
  '/api/buckets/[origin]/[id] origin': 'The word "managed" or "external".',
  '/api/cloud-targets/[id]/deleted-database-backups/[backupId] backupId': 'The id Google gave a backup; Soldeck stores no row for it.',
  '/api/cloud-targets/[id]/iam/service-accounts/[email] email': 'The email address of a service account.',
  '/api/jobs/[origin]/[id] origin': 'The word "managed" or "external".',
  '/api/jobs/[origin]/[id]/executions/[executionName] executionName': 'The name Google gave an execution.',
  '/api/services/[origin]/[id] origin': 'The word "managed" or "external".',
  '/api/services/[origin]/[id]/domains/[domain] domain': 'A domain name.',
  '/api/services/[origin]/[id]/observability/[stream] stream': 'The word "logs", "metrics" or "errors".',
  '/buckets/[origin]/[id] origin': 'The word "managed" or "external".',
  '/databases/[origin]/[id] origin': 'The word "managed" or "external".',
  '/jobs/[origin]/[id] origin': 'The word "managed" or "external".',
  '/secrets/[origin]/[id] origin': 'The word "managed" or "external".',
  '/services/[origin]/[id] origin': 'The word "managed" or "external".',
  '/topics/[origin]/[id] origin': 'The word "managed": only topics Soldeck created have a page.',
};

const REMOVE_ONE_RESOURCE = '/api/environments/[id]/buckets /api/environments/[id]/databases /api/environments/[id]/jobs /api/environments/[id]/secrets /api/environments/[id]/topics /api/environments/[id]/alerts';
/**
 * Every decision of `PARAMETER_DECISIONS`: where the parameter is, its name, the addresses it is
 * for when not all, then its kind and its tables. Compared with the table: taking an entry out,
 * turning an address into a filter or pointing it at other tables changes what is refused, so it
 * has to be changed here as well, in plain sight.
 */
const DECISIONS: Record<string, string> = {
  'query cloudTargetId': 'filter cloud_targets',
  'query cloudTargetId on /api/external-resources': 'address cloud_targets',
  'query projectId': 'filter cloud_targets',
  'query projectId on /api/images': 'address cloud_targets',
  'query targetId': 'filter cloud_targets',
  'query project': 'filter cloud_targets',
  'query environmentId': 'filter environments',
  'query environmentId on /api/github/app': 'address environments',
  'query env': 'filter environments',
  'query environments': 'filter environments',
  'query applicationId': 'filter applications',
  'query ids': 'filter managed_resources external_resources',
  'query resourceId': 'filter managed_resources external_resources',
  [`query resourceId on ${REMOVE_ONE_RESOURCE}`]: 'address managed_resources',
  'query resourceId on /api/environments/[id]/observe': 'address managed_resources',
  'query resource': 'filter managed_resources external_resources',
  'query service': 'filter managed_resources',
  'query copyEnvironmentId': 'filter environments',
  'query copyServiceId': 'filter managed_resources',
  'query copyToServiceId': 'filter managed_resources',
  'query targetEnvironmentId': 'address environments',
  'query targetServiceId': 'address managed_resources',
  'query operationId': 'filter operations',
  'query inspect': 'filter operations deployments',
  'query managedResourceId': 'address managed_resources',
  'query serviceId': 'address managed_resources',
  'query changeId': 'address structural_changes',
  'query id on /api/account/project-creation': 'other',
  'query installationId': 'other',
  'query repositoryId': 'other',
  'query region': 'other',
  'body cloudTargetId': 'address cloud_targets',
  'body applicationId': 'address applications',
  'body environmentId': 'address environments',
  'body targetEnvironmentId': 'address environments',
  'body sourceEnvironmentId': 'address environments',
  'body contextEnvironmentId': 'address environments',
  'body managedResourceId': 'address managed_resources',
  'body preDeployMigrationJobId': 'address managed_resources',
  'body externalResourceId': 'address external_resources',
  'body externalDatabaseIds': 'address external_resources',
  'body resourceId': 'address managed_resources external_resources',
  'body serviceId': 'address managed_resources external_resources',
  'body databaseId': 'address managed_resources external_resources',
  'body sourceDatabaseId': 'address managed_resources external_resources',
  'body targetDatabaseId': 'address managed_resources external_resources',
  'body deploymentId': 'address deployments',
  'body operationId': 'address operations',
  'body backupId': 'address database_backups',
  'body requestId': 'other',
  'body buildId': 'other',
  'body changeId on /api/agent-proposals': 'address structural_changes',
  'body correlationId on /api/agent-proposals': 'other',
  'body externalBackupId': 'other',
  'body githubInstallationId': 'other',
  'body githubRepositoryId': 'other',
  'body previousInstallId': 'other',
  'body projectId on /api/agent-keys': 'address cloud_targets',
  'body expectedInstallIds': 'other',
  'body event on /api/install/take-over-notice': 'other',
};

/**
 * Every other query parameter the code reads: none of them carries the id of a stored row. A name
 * the code reads that is neither here nor in the table fails the test, so a new parameter gets a
 * decision before it ships.
 */
const QUERY_NAMES_THAT_CARRY_NO_ID: Record<string, string> = {
  action: 'The name of an Activity action to filter by, or of the dialog a resource page opens.',
  actions: 'A list of action names, only in filters built inside the server, never read from a query.',
  excludeActions: 'A list of action names, only in filters built inside the server.',
  detailRefs: 'References built inside the server when it groups entries. Never read from a query.',
  add: 'Opens the "add a project" dialog on the start page. Its presence is all that is read.',
  before: 'The page cursor of a deployment history: a time.',
  category: 'One of the Activity categories, by name.',
  code: 'The one-time code GitHub sends back.',
  cursor: 'A page cursor: a number or a time.',
  endTime: 'A time.',
  from: 'A time, or the word "deploy".',
  githubSetup: 'The outcome GitHub sent back, as a word.',
  includeLogs: 'A yes or no.',
  installation_id: 'The number GitHub gave an App installation, as GitHub names it.',
  job: 'The id of a queued records request (GET /api/cloud-targets/[id]/records-copies?job=), not a row of a project. Answered only for the project in the path.',
  kind: 'A kind of resource, by name.',
  limit: 'A number.',
  link: 'The access key of this computer (docs/adr/0008). Not an id of a row.',
  logRevisionName: 'The name Google gave a revision.',
  next: 'The path to open after the access key was accepted.',
  none: 'A value, not a name: "traffic=none".',
  operationType: 'A type of operation, by name.',
  origin: 'The word "managed" or "external".',
  outcome: 'An outcome, by name.',
  ownership: 'The word "managed" or "external".',
  page: 'A page number.',
  pageToken: 'A page token Google gave.',
  phase: 'A phase of a deployment, by name.',
  proof: 'A proof for the access key (docs/adr/0008).',
  raw: 'A yes or no.',
  ref: 'An image reference typed by the user (nginx:1.27): text, read by the image registries, never a row.',
  refresh: 'A yes or no.',
  repository: 'The name of a GitHub repository.',
  revisionName: 'The name Google gave a revision.',
  revisionsPageSize: 'A number.',
  revisionsPageToken: 'A page token Google gave.',
  section: 'A section of a tab, by name.',
  setup_action: 'A word GitHub sends back.',
  severity: 'A log severity, by name.',
  source: 'Where a deployment comes from, by name.',
  startTime: 'A time.',
  state: 'The signed value Soldeck gave GitHub and gets back. Checked by its signature.',
  status: 'A status, by name.',
  tab: 'A tab, by name.',
  to: 'A time.',
  traffic: 'A word.',
  view: 'A view, by name.',
  window: 'A time window, by name.',
};

/** Id-like names in the code that are never the id of a stored row sent by the browser in a body. */
const BODY_NAMES_NOT_SENT_AS_ROW_IDS: Record<string, string> = {
  projectId: 'In a body: the Google Cloud project ID, never a UUID, except the project of a new agent key, which is in the table. In a query it is in the table.',
  proposalId: 'The id of an agent proposal, an argument of a tool at the agent address, which this walk does not reach with the access cookie.',
  confirmProjectId: 'The Google Cloud project ID typed to confirm a deletion.',
  projectIds: 'Google Cloud project IDs, never UUIDs: the answer that lists projects the signed-in account can no longer reach.',
  organizationId: 'The Organization of the signed-in account, set by the server. Never read from a request.',
  // Names Google Cloud and GitHub use for their own things. None is a UUID of a stored row.
  accountId: 'The name of a service account to create in Google Cloud.',
  expectedUniqueId: 'The number Google gave a service account.',
  secretId: 'The name of a secret in Secret Manager.',
  sourceProjectId: 'A Google Cloud project ID, inside the server.',
  targetProjectId: 'A Google Cloud project ID, inside the server.',
  blueprintId: 'The name of a blueprint that ships with Soldeck, such as "web-app".',
  // The id of an install. An install is not a row of a project.
  installId: 'The id of an install, in what the server answers.',
  instanceId: 'The id of one database of an install (in the install marker and the records copy); never sent to look up a row.',
  otherInstallId: 'The id of another install, in what the server answers.',
  ownPreviousInstallIds: 'Earlier ids of this install, inside the server.',
  labelInstallId: 'The install id read from a label in Google Cloud.',
  soldeckInstallId: 'The name of that label.',
  shortId: 'The first characters of an install id, for display.',
  // Keys of the details of a stored Activity entry, read back by the server and the browser. Never fields of a request.
  auditId: 'A key of Activity details.',
  correlationId: 'A key of Activity details, and of what the server answers.',
  discoveryId: 'A key of Activity details. In a path it is an address (ADDRESS_TEMPLATES).',
  mutationId: 'A key of Activity details. In a path it is an address (ADDRESS_TEMPLATES).',
  ownershipChangeId: 'A key of Activity details.',
  teardownId: 'A key of Activity details.',
  verificationId: 'A key of Activity details.',
  // Names inside the browser code.
  hideProjectId: 'A display preference: whether project IDs are shown.',
  hideProjectIds: 'A display preference: whether project IDs are shown.',
  setHideProjectIds: 'The function that changes that preference.',
  projectRecordId: 'A property of a component, filled from the page the browser already has.',
};

/**
 * Routes that answer without the account check, because they are what a browser uses before an
 * account is signed in, or to say whether the server is up. They read no id of a stored row, so
 * every request below gets the route's own answer, whatever id it carries; that the answers are
 * the same for all of them is still compared. A route listed here that is in fact checked, or
 * that no longer exists, fails the test.
 */
const ROUTES_WITHOUT_THE_ACCOUNT_CHECK: Record<string, string> = {
  'GET /api/health': 'Says whether the server and the database are up. Reads no stored row of a project.',
  'POST /api/agent/mcp': "The agent address. It takes an agent key, never the access cookie this walk sends, and every read is bound to that key's one project, with an id of another project answered like an id of nothing (tests/agent-read-tools.test.ts).",
  'GET /api/backup-status': "Says how old the newest backup of Soldeck's own database is. Reads files, no stored row of a project.",
  'GET /api/update/status': 'Says whether a newer release of Soldeck is out. Reads files and the public release list, no stored row of a project.',
  'POST /api/update/check': 'Looks for a newer release of Soldeck now. Reads no body and no stored row of a project.',
  'POST /api/update/apply': 'Starts an update of Soldeck itself to the newest release. Its body is a version; it reads no stored row of a project.',
  'POST /api/update/cancel': 'Cancels an update of Soldeck itself. Reads no body and no stored row of a project.',
  'GET /api/auth/session': 'Says which Google account is signed in, also when none is.',
  'POST /api/auth/session': 'Signs the Google account in.',
  'DELETE /api/auth/session': 'Signs the Google account out.',
  'GET /api/auth/google/status': 'The state of the sign-in in progress.',
  'POST /api/auth/google/start': 'Starts the Google sign-in.',
  'POST /api/auth/google/cancel': 'Cancels the Google sign-in.',
  'POST /api/auth/google/revoke': 'Removes the Google sign-in from this computer.',
};

/**
 * Routes whose body names, on purpose, a project the account may not reach (docs/adr/0006): their
 * body is left out of the wide net, so an id in it is not refused with the uniform "Not found.". The
 * handler answers a hidden row and an id of nothing alike; that is still compared below.
 */
const BODY_NAMES_A_HIDDEN_PROJECT_ON_PURPOSE: Record<string, string> = {
  'POST /api/cloud-targets': 'Adds a project. Google is asked first; a project it does not show is refused whether or not Soldeck stores it.',
  'POST /api/cloud-targets/unreachable/disconnect': 'Disconnects a project this account can no longer reach, by its typed project ID. Any other value gets one answer.',
};

/**
 * Pages that read nothing stored and so run no account check: they answer the same for every
 * address. A page listed here that is in fact checked, or that no longer exists, fails the test.
 */
const PAGES_WITHOUT_THE_ACCOUNT_CHECK: Record<string, string> = {
  '/applications': 'An old address. Redirects to the home page whatever the address says.',
  '/audit-log': 'An old address. Redirects to /activity with the same query, which is checked there.',
  '/operations': 'An old address. Redirects to /activity with the same query, which is checked there.',
  '/status': 'Shows whether the server is up. Reads no stored row of a project.',
};

let world: ScopeWorld;
let mainPath: MainPathRows;
/** A topic Soldeck created in the hidden project: its page must answer like the page of nothing. */
let hiddenTopic: string;
let scope: Scope;
let session: typeof import('../apps/web/src/google-session');
let updateApi: typeof import('../apps/web/src/update-api');
let cookie: string;

beforeAll(async () => {
  world = await startScopeWorld('parity', await createTestDatabase({ template: inject('soldeckTemplateDatabase') }));
  mainPath = await seedMainPathRows(world, 'parity');
  hiddenTopic = (await world.pool.query<{ id: string }>(`INSERT INTO managed_resources
      (organization_id, environment_id, resource_type, name, spec, applied_spec, status)
    SELECT organization_id, id, 'topic', 'hidden-topic', '{"name":"hidden-topic"}'::jsonb, '{"name":"hidden-topic"}'::jsonb, 'healthy'
    FROM environments WHERE id = $1 RETURNING id`, [world.hidden.rows.environments])).rows[0]!.id;
  scope = await import('../apps/web/src/project-scope');
  session = await import('../apps/web/src/google-session');
  updateApi = await import('../apps/web/src/update-api');
  cookie = accessCookie();
  nav.state.cookie = cookie;
  // The walk calls the sign-in routes: never with the real gcloud (tests/process-guard.ts).
  const { GcloudSignIn } = await import('../packages/gcp/src/gcloud-sign-in');
  (await import('../apps/web/src/google-sign-in-api')).setGoogleSignInFlow(
    new GcloudSignIn({ findGcloud: () => null, readAdcAccount: async () => null, now: () => new Date(0) }));
}, 120_000);

afterAll(async () => {
  session?.setGoogleSessionDependencies(null);
  (await import('../apps/web/src/google-sign-in-api')).setGoogleSignInFlow(null);
  await world?.stop();
});

const segmentsOf = (template: string) => template.split('/').filter(Boolean)
  .map(part => /^\[(.+)\]$/.exec(part)?.[1]).filter((name): name is string => Boolean(name));

/**
 * The address of a template with every segment filled: `fill` first, then what the handler's main
 * path needs (route-walk-fakes.ts): a row of the visible project of the kind the address is about.
 */
function addressOf(template: string, fill: Record<string, string> = {}): { pathname: string; params: Record<string, string> } {
  const params: Record<string, string> = {};
  const pathname = template.split('/').map(part => {
    const name = /^\[(.+)\]$/.exec(part)?.[1];
    if (!name) return part;
    const value = fill[name] ?? mainPathSegment(world, mainPath, scope.addressRules, template, name);
    params[name] = value;
    return encodeURIComponent(value);
  }).join('/');
  return { pathname, params };
}

interface Answer { status: number; body: string; headers: string; requestId: boolean }

async function answerOf(response: Response): Promise<Answer> {
  // A rate limit's countdown can tick by a second between two calls, so its value is compared as "a number".
  const headers = [...response.headers.entries()].filter(([name]) => name.toLowerCase() !== 'x-request-id')
    .map(([name, value]): [string, string] => (name.toLowerCase() === 'retry-after' ? [name, '<seconds>'] : [name, value]))
    .sort(([a], [b]) => a.localeCompare(b));
  const body = (await response.text()).replace(/"retryAfterSeconds":\d+/g, '"retryAfterSeconds":<seconds>');
  // X-Request-Id is new for every request by design; that it is there is compared, not its value.
  return { status: response.status, body, headers: JSON.stringify(headers), requestId: Boolean(response.headers.get('x-request-id')) };
}

async function callRoute(handler: Handler, method: Method, pathname: string, params: Record<string, string>,
  options: { query?: string; body?: string; contentType?: string; noBody?: boolean } = {}): Promise<Answer> {
  const headers: Record<string, string> = { cookie };
  const withBody = method !== 'GET' && !options.noBody;
  if (withBody) headers['Content-Type'] = options.contentType ?? 'application/json';
  const request = new Request(`${BASE}${pathname}${options.query ? `?${options.query}` : ''}`, {
    method, headers, ...(withBody ? { body: options.body ?? '{}' } : {}),
  });
  try {
    return await answerOf(await handler(request, { params: Promise.resolve(params) }));
  } finally {
    // The next request starts signed in again: a route that signs out (it is listed above) must not change it.
    if (method !== 'GET') session.setGoogleSessionDependencies(null);
    // Check now answers a second press within a minute with `throttled`; each request here is a first press.
    if (method !== 'GET') updateApi.setUpdateApiDependencies(null);
  }
}

/**
 * What a route answers for the address of something the account reaches, when that is not a
 * success, by `METHOD template`, with why it is what a real user gets in the same state. Without
 * this check a route that failed early (a dependency that throws in tests, a fixture it cannot
 * read, an id of the wrong kind) would answer the hidden id and the id of nothing alike, with the
 * same error, and pass. An entry that is no longer answered so fails the walk, so the list cannot rot.
 *
 * A GET is opened with the visible project's rows of the kind its address is about, and with the
 * query that reaches its main path (route-walk-fakes.ts). A request that changes something is sent
 * an empty body (`{}`), as in the walks below: its handler's answer is a 400 that asks for what the
 * body lacks, which shows the handler ran past its dependencies to its own checks. A change that
 * takes no body refuses `{}` (some before they load their dependencies), so it is sent again
 * without one and must succeed. Every other answer to it is listed here. The walk runs in the order of the routes, so a request may meet what
 * one before it did (both are named).
 */
const REACHABLE_NON_SUCCESS: Record<string, { answer: number; why: string }> = {
  // Reads.
  'GET /api/health': { answer: 503, why: 'no worker runs in this test, and the health check says so' },
  'GET /api/github/app/callback': { answer: 503, why: 'no GitHub App is set up here; the answer says how to set one up (the read-only views test opens it with one)' },
  'GET /api/github/app/setup': { answer: 503, why: 'no GitHub App is set up here; the answer says how to set one up (the read-only views test opens it with one)' },
  'GET /api/github/app/start': { answer: 503, why: 'no GitHub App is set up here; the answer says how to set one up (the read-only views test opens it with one)' },
  'GET /api/buckets/[origin]/[id]/observe': { answer: 404, why: 'it reads the bucket from Google Cloud, and the fake cloud holds no bucket of that name; the answer says the bucket is missing' },
  'GET /api/jobs/[origin]/[id]/executions/[executionName]/logs': { answer: 404, why: 'the execution name is made up: the fake cloud has no execution of that name' },
  // Changes, sent an empty body.
  'DELETE /api/agent-keys/[id]': { answer: 404, why: 'agent keys are kept in a file, not in the database, and the walk made none: the id names no key' },
  'POST /api/agent-proposals/[id]/used': { answer: 400, why: 'an empty body names no change the proposal became; the answer says to send one' },
  'POST /api/agent/mcp': { answer: 403, why: 'the agent address refuses the access cookie: it takes an agent key only (tests/agent-door.test.ts)' },
  'POST /api/github/app/start': { answer: 503, why: 'no GitHub App is set up here; the answer says how to set one up' },
  'POST /api/audit-log': { answer: 405, why: 'Activity is never changed; the answer says so' },
  'PUT /api/audit-log': { answer: 405, why: 'Activity is never changed; the answer says so' },
  'PATCH /api/audit-log': { answer: 405, why: 'Activity is never changed; the answer says so' },
  'DELETE /api/audit-log': { answer: 405, why: 'Activity is never changed; the answer says so' },
  'PUT /api/audit-log/[id]': { answer: 405, why: 'an Activity entry is never changed; the answer says so' },
  'PATCH /api/audit-log/[id]': { answer: 405, why: 'an Activity entry is never changed; the answer says so' },
  'DELETE /api/audit-log/[id]': { answer: 405, why: 'an Activity entry is never changed; the answer says so' },
  'DELETE /api/applications/[id]': { answer: 409, why: 'the fixture left a deletion of this Application unfinished: it is retried or cancelled first' },
  'POST /api/applications/[id]/deletion': { answer: 409, why: 'the fixture left a deletion of this Application unfinished: it is retried or cancelled first' },
  'POST /api/applications/[id]/deletion/retry': { answer: 404, why: 'POST .../deletion/cancel, just before it, ended the unfinished deletion: there is none left to retry' },
  'DELETE /api/cloud-targets/[id]/deleted-database-backups/[backupId]': { answer: 404, why: 'the backup id is made up: the fake Cloud SQL has no such backup, and the answer says it may have expired' },
  'POST /api/deployments/[id]/rollback': { answer: 409, why: 'the seeded deployment never got a Cloud Run revision: there is nothing to roll back to' },
  'POST /api/environments/[id]/blueprints/preview': { answer: 404, why: 'an empty body names no blueprint; the answer says the blueprint was not found' },
  'DELETE /api/environments/[id]/buckets': { answer: 404, why: 'without `?resourceId=` it names no bucket to remove' },
  'DELETE /api/environments/[id]/databases': { answer: 404, why: 'without `?resourceId=` it names no database to remove' },
  'DELETE /api/environments/[id]/jobs': { answer: 404, why: 'without `?resourceId=` it names no job to remove' },
  'DELETE /api/environments/[id]/secrets': { answer: 404, why: 'without `?resourceId=` it names no secret to remove' },
  'DELETE /api/environments/[id]/topics': { answer: 404, why: 'without `?resourceId=` it names no topic to remove' },
  'DELETE /api/environments/[id]/alerts': { answer: 404, why: 'without `?resourceId=` it names no alert to remove' },
  'POST /api/environments/[id]/forget': { answer: 409, why: "only an Environment from another install's database can be forgotten, and the answer says how to remove this one" },
  'POST /api/environments/[id]/teardown': { answer: 409, why: 'POST /api/databases/[id]/backups, earlier in the walk, queued a backup that waits for the worker (none runs here): no teardown while it waits' },
  'PUT /api/external-resources/[id]': { answer: 403, why: 'Soldeck never reconfigures what it did not create; the answer says what can be done instead' },
  'PATCH /api/external-resources/[id]': { answer: 403, why: 'Soldeck never reconfigures what it did not create; the answer says what can be done instead' },
  'DELETE /api/external-resources/[id]': { answer: 409, why: 'deleting what Soldeck did not create asks for a confirmation first' },
  'POST /api/external-resources/[id]/delete': { answer: 409, why: 'deleting what Soldeck did not create asks for a confirmation first' },
  'POST /api/install/records-copy/other-stopped': { answer: 409, why: 'no other running copy of this install was found, and the answer says there is nothing to answer' },
  'POST /api/install/records-copy/replace': { answer: 404, why: 'an empty body names no Environment to replace; the answer says it was not found' },
  'POST /api/ownership-changes/[id]/cancel': { answer: 409, why: 'the seeded ownership change failed already: it can no longer be cancelled' },
  'POST /api/ownership-changes/[id]/reconcile': { answer: 409, why: 'the seeded ownership change failed already and needs no recovery' },
  'POST /api/teardowns/[id]/discard': { answer: 409, why: 'the seeded teardown failed already: it is no longer waiting for approval' },
  'POST /api/update/cancel': { answer: 409, why: 'no update of Soldeck is running here, so there is nothing to cancel; the answer says so' },
  // Changes that take no body, sent without one: their handlers load what they need (the fakes of Google
  // among it) before these answers, so a missing fake would answer 500 instead.
  'POST /api/cloud-targets/[id]/deletion/dismiss': { answer: 404, why: 'the visible project was never deleted, so it is not on the list of deleted projects to remove; the answer says it was not found' },
  'POST /api/cloud-targets/[id]/deletion/restore': { answer: 409, why: 'the visible project is not deleted, and the answer says there is nothing to restore' },
  'POST /api/cloud-targets/[id]/reconnect': { answer: 409, why: 'the visible project is connected already, and the answer says so' },
  'POST /api/services/[origin]/[id]/cache-clear': { answer: 409, why: 'the seeded service has no caching on its domains, and the answer says there is nothing to clear' },
};

/**
 * What changes answer the second time, in the body walk, because the first walk above sent them
 * an empty body already: by `METHOD template`, with why. Added to `REACHABLE_NON_SUCCESS` there.
 */
const REACHABLE_AGAIN_NON_SUCCESS: Record<string, { answer: number; why: string }> = {
  'POST /api/agent-proposals/[id]/dismiss': { answer: 409, why: 'the first walk dismissed the seeded proposal: it is no longer waiting' },
  'POST /api/applications/[id]/deletion/cancel': { answer: 404, why: 'the first walk cancelled the unfinished deletion: there is none left to cancel' },
  'POST /api/cloud-targets/[id]/billing/refresh': { answer: 429, why: 'the first walk refreshed the billing figures a moment ago: the answer says when to try again' },
  'POST /api/cloud-targets/[id]/iam/check': { answer: 429, why: 'the first walk checked IAM a moment ago: the answer says when to try again' },
  'POST /api/databases/[id]/backups': { answer: 409, why: 'the backup the first walk queued still waits for the worker (none runs here): one operation at a time' },
};

/** Pages that, opened for something the account reaches, send the browser to their current address instead (route-walk-fakes.ts). */
const REACHABLE_PAGES_NOT_SHOWN = REDIRECTING_PAGES;

/** The guard's answer to an address it cannot read: not a handler's answer. */
const UNREADABLE_ADDRESS = '{"error":"The address of this request is not valid."}';

/**
 * A change that takes no body refuses the walk's `{}`, and some refuse it before they load what
 * they need (the fakes of Google among it): such a 400 proves nothing about the main path.
 */
const REFUSES_A_BODY = /does not accept a request body/;

/**
 * Opens a route at the address of something the account reaches, the way its main path runs: a
 * read with `query`, a change with an empty body (`{}`), and a change that takes no body without
 * one (it refused `{}`): its answer must then be a success or listed, as for a read.
 */
async function reachMainPath(handler: Handler, method: Method, pathname: string, params: Record<string, string>, query?: string): Promise<Answer> {
  const first = await callRoute(handler, method, pathname, params, { query });
  if (method === 'GET' || first.status !== 400 || !REFUSES_A_BODY.test(first.body)) return first;
  return callRoute(handler, method, pathname, params, { query, noBody: true });
}

/**
 * Whether `answer`, for the address of something the account reaches, shows the handler ran: a
 * success; for a change sent an empty body, its handler's 400 asking for what is missing (not the
 * refusal of a body it does not take); or an answer listed in `REACHABLE_NON_SUCCESS`. Null when it
 * did; otherwise why not. The list hears of every route asked about, a success too, so an entry
 * that turned into a success is named by `unused` in every walk.
 */
function mainPathProblem(allow: AllowList, route: string, answer: Answer): string | null {
  const listed = allow.accepts(route, answer.status);
  if (answer.status < 300 || listed) return null;
  if (!route.startsWith('GET ') && answer.status === 400 && answer.body !== UNREADABLE_ADDRESS && !REFUSES_A_BODY.test(answer.body)) return null;
  return `${route}: the address of something the account reaches answered ${answer.status} ${answer.body.slice(0, 160)}`;
}

const NOT_FOUND: Omit<Answer, 'headers'> = { status: 404, body: UNIFORM, requestId: true };
const isUniform = (answer: Answer) => answer.status === 404 && answer.body === UNIFORM && answer.requestId;

/** Whether the walk of every id in a path ran (it sends every change an empty body; see REACHABLE_AGAIN_NON_SUCCESS). */
let firstWalkRan = false;
const unchecked = new Set<string>();
const bodyOnPurpose = new Set<string>();

/**
 * For an ADDRESS. Collects every difference instead of stopping at the first, so one run names
 * them all. `route` is `GET /api/...`: unless it is listed as answering without the account check,
 * every answer must be the uniform "Not found."; in every case the answers must be the same.
 */
function compare(differences: string[], route: string, label: string, answers: Record<string, Answer>) {
  const [first, ...rest] = Object.entries(answers);
  if (Object.hasOwn(ROUTES_WITHOUT_THE_ACCOUNT_CHECK, route)) {
    unchecked.add(route);
    if (Object.values(answers).some(isUniform)) differences.push(`${label}: listed as answering without the account check, but it is checked`);
  } else if (Object.hasOwn(BODY_NAMES_A_HIDDEN_PROJECT_ON_PURPOSE, route) && label.startsWith(`${route} body `)) {
    bodyOnPurpose.add(route);
  } else {
    for (const [name, answer] of Object.entries(answers)) {
      if (!isUniform(answer)) differences.push(`${label}: ${name} answered ${answer.status} ${answer.body.slice(0, 120)}`);
    }
  }
  for (const [name, answer] of rest) {
    if (answer.status !== first![1].status || answer.body !== first![1].body || answer.headers !== first![1].headers) {
      differences.push(`${label}: ${name} differs from ${first![0]}: ${answer.status} ${answer.body.slice(0, 80)} ${answer.headers} | ${first![1].status} ${first![1].body.slice(0, 80)} ${first![1].headers}`);
    }
  }
}

/** A time, written the ISO way or the database's: two requests a moment apart may differ in it, and in nothing else. */
const ISO_TIME = /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}(?::?\d{2})?)/g;

/** The id an unexpected failure is logged under: new for every request by design. */
const REQUEST_ID = /"requestId":"[\w-]+"/g;
const ANY_UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

/** A text with the id that was sent taken out (an answer may repeat it) and what is new for every request evened out. */
const withoutSent = (text: string, sent: string) => text.replaceAll(sent, '<the id>').replace(ISO_TIME, '<time>').replace(REQUEST_ID, '"requestId":"<request>"');

/**
 * For a FILTER and for an id that is no row of a project. `answers` are the handler's own answers
 * for an id of nothing and for the id of a hidden row, `sent` the id each was given. They must be
 * the same in status, body and headers; none may show anything of the hidden project; and none may
 * be a refusal the same request would not get without the parameter (`baseline`).
 */
function same(differences: string[], label: string, answers: Record<string, Answer>, sent: Record<string, string>, baseline: Answer, creates = false) {
  const even = Object.fromEntries(Object.entries(answers).map(([name, answer]) => [name, {
    status: answer.status, body: withoutSent(answer.body, sent[name]!), headers: withoutSent(answer.headers, sent[name]!),
  }]));
  // A request that creates something answers with the new row, whose id is new every time, and a
  // request that starts something in Google Cloud with the name Google gave the new long-running operation.
  const comparable = (text: string) => (creates ? text.replace(ANY_UUID, '<an id>').replace(/\/operations\/[^"/\\]+/g,'/operations/<an operation>') : text);
  const [first, ...rest] = Object.entries(even);
  for (const [name, answer] of rest) {
    if (answer.status !== first![1].status || comparable(answer.body) !== comparable(first![1].body) || answer.headers !== first![1].headers) {
      const [one, other] = [comparable(answer.body), comparable(first![1].body)];
      let at = 0;
      while (at < one.length && one[at] === other[at]) at += 1;
      const from = Math.max(0, at - 60);
      differences.push(`${label}: ${name} differs from ${first![0]}: ${answer.status} ${one.slice(from, at + 120)} ${answer.headers === first![1].headers ? '' : answer.headers} | ${first![1].status} ${other.slice(from, at + 120)} ${answer.headers === first![1].headers ? '' : first![1].headers}`);
    }
  }
  for (const [name, answer] of Object.entries(even)) {
    const shown = marksOf(world.hidden).filter(mark => answer.body.includes(mark));
    if (shown.length) differences.push(`${label}: ${name} shows ${shown.join(', ')} of the hidden project`);
    if (answer.status === 404 && answers[name]!.body === UNIFORM && !isUniform(baseline)) differences.push(`${label}: ${name} was refused, but a filter is never refused`);
  }
}

/**
 * The ids to compare for an address that names a row of `tables`: an id of nothing and one hidden
 * row of each table; with `otherKind`, also a row the account reaches that is not of those tables.
 */
function idsFor(tables: readonly string[], otherKind = false): Record<string, string> {
  return {
    'an id that names nothing': randomUUID(),
    ...Object.fromEntries(tables.map(table => [`a hidden row of ${table}`, world.hidden.rows[table]!])),
    ...(otherKind && !tables.includes('cloud_audits') ? { 'a visible row of another kind': world.visible.rows.cloud_audits! } : {}),
  };
}

/** The same for a filter, and for an id that is no row of a project (any hidden row is then tried in its place). */
const idsForUnrefused = (decision: Decision) => idsFor(decision.tables.length ? decision.tables : ['environments', 'cloud_targets']);

/**
 * The comparisons to make for a filter: each is an id of nothing with hidden rows, written the way
 * the parameter is written. `?inspect=` names its kind (`operation:<id>`), so each kind is compared
 * by itself: an id of nothing of the same kind with a hidden row of that kind.
 */
function comparisonsFor(decision: Decision): Array<{ sent: Record<string, string>; write: (id: string) => string }> {
  if (decision.name !== 'inspect') return [{ sent: idsForUnrefused(decision), write: id => id }];
  return decision.tables.map(table => ({ sent: idsFor([table]), write: id => `${table === 'deployments' ? 'deployment' : 'operation'}:${id}` }));
}

/** The names the query walks try: every name of the table, and id-like names nobody listed. */
const queryNames = () => [...new Set(scope.PARAMETER_DECISIONS.filter(entry => entry.where === 'query').map(entry => entry.name)), 'somethingId', 'otherIds'];
const bodyNames = () => [...new Set(scope.PARAMETER_DECISIONS.filter(entry => entry.where === 'body').map(entry => entry.name))];
/** The tables to take hidden rows from for an id-like name nobody listed: any two. */
const tablesToTry = (decision: Decision) => decision === scope.UNLISTED_ID_PARAMETER ? ['environments', 'cloud_audits'] : decision.tables;

/** What a page function returned, as text: the element with its properties, functions by name. */
function rendered(value: unknown): string {
  const seen = new WeakSet<object>();
  return JSON.stringify(value, (_key, entry: unknown) => {
    if (typeof entry === 'function') return `[function ${entry.name}]`;
    if (typeof entry === 'symbol') return String(entry);
    if (typeof entry === 'bigint') return String(entry);
    if (entry && typeof entry === 'object') {
      if (seen.has(entry)) return '[seen]';
      seen.add(entry);
    }
    return entry;
  }) ?? 'nothing';
}

/** The async server components that ran inside the pages this file opened. */
const ranAsync: string[] = [];

async function openPage(load: () => Promise<PageModule>, address: string, params: Record<string, string>) {
  nav.state.path = address;
  const url = new URL(address, 'http://127.0.0.1');
  const props = { params: Promise.resolve(params), searchParams: Promise.resolve(Object.fromEntries(url.searchParams)) };
  const page = await load();
  let shown = '';
  const outcome = async (run: () => unknown) => {
    try {
      // Rendered as Next.js renders it: the async server components inside what the page returned run too.
      shown = rendered(await renderServerTree(await run(), ranAsync));
      return 'RENDERED';
    } catch (error) {
      return error instanceof nav.Navigation ? error.what : `ERROR ${(error as Error).message}`;
    }
  };
  return {
    page: await outcome(() => page.default(props)),
    /** Everything the page function handed to its components. */
    shown,
    title: page.generateMetadata ? JSON.stringify(await Promise.resolve(page.generateMetadata(props)).catch(error => `threw ${(error as Error).message}`)) : '',
  };
}

/** Every .ts and .tsx file under a folder of the repository, tests left out. */
function sourceFiles(...folder: string[]): string[] {
  const found: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules' && entry.name !== '.next') walk(file);
      } else if (/\.tsx?$/.test(entry.name) && !/\.test\./.test(entry.name)) found.push(file);
    }
  };
  walk(path.resolve(process.cwd(), ...folder));
  return found;
}

describe('which parameters are an address, a filter, or no row at all', () => {
  test('every dynamic segment of every route and page has a rule, and every rule belongs to a route or page that exists', () => {
    expect(routes.length).toBeGreaterThan(100);
    expect(pages.length).toBeGreaterThanOrEqual(20);
    const undecided: string[] = [];
    for (const { template } of [...routes, ...pages]) {
      const rules = scope.addressRules(template);
      for (const name of segmentsOf(template)) if (!rules.has(name)) undecided.push(`${template} ${name}`);
    }
    expect(undecided, 'add these segments to ADDRESS_TEMPLATES in apps/web/src/project-scope.ts').toEqual([]);

    const addresses = [...routes, ...pages].map(entry => entry.template);
    const stale = scope.ADDRESS_TEMPLATES.map(([template]) => template)
      .filter(template => !addresses.some(address => address === template || address.startsWith(`${template}/`)));
    expect(stale, 'these templates match no route or page').toEqual([]);
    for (const [template, rules] of scope.ADDRESS_TEMPLATES) {
      expect(Object.keys(rules).filter(name => !segmentsOf(template).includes(name)), template).toEqual([]);
    }
  });

  test('the segments that are not row ids are exactly the ones listed here, each with its reason', () => {
    const inCode: Record<string, string> = {};
    for (const [template, rules] of scope.ADDRESS_TEMPLATES) {
      for (const [name, rule] of Object.entries(rules)) if ('exempt' in rule) inCode[`${template} ${name}`] = rule.exempt;
    }
    expect(Object.keys(inCode).sort()).toEqual(Object.keys(SEGMENTS_THAT_ARE_NOT_ROW_IDS).sort());
    for (const reason of [...Object.values(inCode), ...Object.values(SEGMENTS_THAT_ARE_NOT_ROW_IDS)]) expect(reason.length).toBeGreaterThan(10);
  });

  test('the table of decisions is exactly the one pinned here: each parameter an address, a filter or no row, with its tables and a reason', () => {
    const inCode = Object.fromEntries(scope.PARAMETER_DECISIONS.map(entry => [
      `${entry.where} ${entry.name}${entry.on ? ` on ${entry.on.join(' ')}` : ''}`,
      [entry.kind, ...entry.tables].join(' '),
    ]));
    expect(inCode).toEqual(DECISIONS);
    // No two entries decide for the same parameter on the same addresses.
    expect(Object.keys(inCode)).toHaveLength(scope.PARAMETER_DECISIONS.length);
    const addresses = [...routes, ...pages].map(entry => entry.template);
    for (const entry of scope.PARAMETER_DECISIONS) {
      expect(entry.reason.length, entry.name).toBeGreaterThan(20);
      // An address and a filter say which rows; an id that is no row of a project names no table.
      expect(entry.tables.length > 0, entry.name).toBe(entry.kind !== 'other');
      for (const template of entry.on ?? []) {
        expect(addresses.some(address => address === template || address.startsWith(`${template}/`)), `${entry.name} is decided for ${template}, which is no route or page`).toBe(true);
      }
    }
  });

  test('how one name is decided: the entry for the address wins, then the entry for every address, then the name itself', () => {
    const kind = (where: 'query' | 'body', name: string, address: string) => scope.parameterDecision(where, name, address)?.kind ?? null;
    expect(kind('query', 'resourceId', '/api/operations')).toBe('filter');
    expect(kind('query', 'resourceId', '/api/environments/[id]/observe')).toBe('address');
    expect(kind('query', 'resourceId', `/api/environments/${randomUUID()}/buckets`)).toBe('address');
    expect(kind('query', 'cloudTargetId', '/api/activity')).toBe('filter');
    expect(kind('query', 'cloudTargetId', '/api/external-resources')).toBe('address');
    expect(kind('query', 'environmentId', '/api/operations')).toBe('filter');
    expect(kind('query', 'environmentId', '/api/github/app/picker')).toBe('address');
    // `?id=` is the id of a project creation on one route only. Anywhere else it must name a stored row.
    expect(kind('query', 'id', '/api/account/project-creation')).toBe('other');
    expect(scope.parameterDecision('query', 'id', '/api/applications')).toBe(scope.UNLISTED_ID_PARAMETER);
    for (const name of ['somethingId', 'otherIds', 'ids2Ids']) expect(scope.parameterDecision('query', name, '/api/activity'), name).toBe(scope.UNLISTED_ID_PARAMETER);
    expect(scope.UNLISTED_ID_PARAMETER.kind).toBe('address');
    for (const name of ['tab', 'view', 'limit', 'cursor', 'valid', 'paid']) expect(scope.parameterDecision('query', name, '/api/activity'), name).toBeNull();
    expect(kind('body', 'event', '/api/install/take-over-notice')).toBe('other');
    expect(kind('body', 'event', '/api/operations')).toBeNull();
    expect(kind('body', 'somethingId', '/api/operations')).toBeNull();
  });

  test('every query parameter the code reads has a decision: routes, pages, the code the browser runs, and the shared core', () => {
    const READS = [
      /\b(?:searchParams|params|query|search)\??\.(?:get|getAll|has)\(\s*['"]([\w-]+)['"]/g,
      /(?<![.\w])get\(\s*['"]([\w-]+)['"]\s*\)/g,
      /\bread(?:Param|Query)\(\s*\w+\s*,\s*['"]([\w-]+)['"]/g,
      /\bfirst(?:Search)?Param\(\s*\w+\??\.(\w+)\s*\)/g,
      /\b[A-Z_]+_PARAM\s*=\s*['"]([\w-]+)['"]/g,
    ];
    const IN_A_PAGE = /\b(?:query|searchParams)\??\.(\w+)\b/g;
    const METHODS_OF_A_QUERY = new Set(['get', 'getAll', 'has', 'then', 'entries', 'toString']);
    const files = [...sourceFiles('apps', 'web', 'src'), ...sourceFiles('packages', 'core', 'src')].filter(file => !file.endsWith('project-scope.ts'));
    expect(files.filter(file => file.endsWith('page.tsx')).length).toBeGreaterThanOrEqual(pages.length);
    expect(files.some(file => file.includes(`${path.sep}packages${path.sep}core${path.sep}src${path.sep}`))).toBe(true);
    const names = new Set<string>();
    for (const file of files) {
      const source = fs.readFileSync(file, 'utf8');
      for (const pattern of READS) for (const match of source.matchAll(pattern)) names.add(match[1]!);
      if (/page\.tsx$/.test(file)) {
        for (const match of source.matchAll(IN_A_PAGE)) if (!METHODS_OF_A_QUERY.has(match[1]!)) names.add(match[1]!);
      }
    }
    expect(names.size).toBeGreaterThan(50);
    const decided = new Set(scope.PARAMETER_DECISIONS.filter(entry => entry.where === 'query').map(entry => entry.name));
    const undecided = [...names].filter(name => !decided.has(name) && !Object.hasOwn(QUERY_NAMES_THAT_CARRY_NO_ID, name)).sort();
    expect(undecided, 'decide for each in PARAMETER_DECISIONS (apps/web/src/project-scope.ts), or list it here as carrying no id').toEqual([]);
    // Nothing is listed twice, and nothing is listed that the code no longer reads.
    expect(Object.keys(QUERY_NAMES_THAT_CARRY_NO_ID).filter(name => decided.has(name))).toEqual([]);
    expect(Object.keys(QUERY_NAMES_THAT_CARRY_NO_ID).filter(name => !names.has(name)), 'listed, but no longer read by the code').toEqual([]);
    expect([...decided].filter(name => !names.has(name)), 'in the table, but no longer read by the code').toEqual([]);
    // A name that says "id" is never waved through as carrying none.
    expect(Object.keys(QUERY_NAMES_THAT_CARRY_NO_ID).filter(name => /(?:^ids?|Ids?)$/.test(name))).toEqual([]);
    for (const reason of Object.values(QUERY_NAMES_THAT_CARRY_NO_ID)) expect(reason.length).toBeGreaterThan(5);
  });

  test('every id-like field name in the code of the web app and the shared core has a decision', () => {
    const files = [...sourceFiles('apps', 'web', 'src'), ...sourceFiles('packages', 'core', 'src')].filter(file => !file.endsWith('project-scope.ts'));
    const names = new Set<string>();
    for (const file of files) {
      const source = fs.readFileSync(file, 'utf8');
      for (const match of source.matchAll(/(?:\b(?:body|input|payload|parsed|data|value|record|raw|fields)\??\.|['"])([A-Za-z]+Ids?)\b['"]?/g)) names.add(match[1]!);
    }
    expect(names.size).toBeGreaterThan(30);
    const decided = new Set(scope.PARAMETER_DECISIONS.map(entry => entry.name));
    const undecided = [...names].filter(name => !decided.has(name) && !Object.hasOwn(BODY_NAMES_NOT_SENT_AS_ROW_IDS, name)).sort();
    expect(undecided, 'decide for each in PARAMETER_DECISIONS (apps/web/src/project-scope.ts), or list it here with the reason it is never the id of a stored row sent in a request').toEqual([]);
    expect(Object.keys(BODY_NAMES_NOT_SENT_AS_ROW_IDS).filter(name => !names.has(name)), 'listed, but no longer in the code').toEqual([]);
    for (const reason of Object.values(BODY_NAMES_NOT_SENT_AS_ROW_IDS)) expect(reason.length).toBeGreaterThan(10);
  });
});

describe('an address that names nothing is answered exactly like the address of something out of reach', () => {
  test('every API route and method, for every id in its path', async () => {
    const differences: string[] = [];
    const exercised: string[] = [];
    const expected: string[] = [];
    /** Routes that did not answer the address of something the account reaches from their main path. */
    const offPath: string[] = [];
    const allow = new AllowList(REACHABLE_NON_SUCCESS);
    for (const { template, load } of routes) {
      const rules = scope.addressRules(template);
      const covered = segmentsOf(template).filter(name => { const rule = rules.get(name)!.rule; return !('exempt' in rule); });
      const module = await load();
      for (const method of METHODS) {
        if (!module[method]) continue;
        // Something the account reaches, at the same address: the handler runs (see REACHABLE_NON_SUCCESS).
        const { pathname: reachable, params: reachableParams } = addressOf(template);
        const reached = await reachMainPath(module[method]!, method, reachable, reachableParams,
          method === 'GET' ? mainPathQuery(world, mainPath)[template] : undefined);
        const problem = mainPathProblem(allow, `${method} ${template}`, reached);
        if (problem) offPath.push(problem);
        for (const name of covered) {
          expected.push(`${method} ${template} ${name}`);
          const tables = rules.get(name)!.rule as readonly string[];
          const answers: Record<string, Answer> = {};
          for (const [what, id] of Object.entries(idsFor(tables, true))) {
            const { pathname, params } = addressOf(template, { [name]: id });
            answers[what] = await callRoute(module[method]!, method, pathname, params);
          }
          compare(differences, `${method} ${template}`, `${method} ${template} [${name}]`, answers);
          exercised.push(`${method} ${template} ${name}`);
        }
      }
    }
    firstWalkRan = true;
    expect(differences).toEqual([]);
    expect(offPath).toEqual([]);
    expect(allow.unused(), 'listed in REACHABLE_NON_SUCCESS, but no longer answered so').toEqual([]);
    // Every route and method with an id in its path was compared: none was left out.
    expect(exercised).toEqual(expected);
    expect(exercised.length).toBeGreaterThan(130);
  }, 600_000);

  test('every query parameter of the table, on every API route and method: an address is refused alike, a filter is answered alike', async () => {
    const differences: string[] = [];
    const offPath: string[] = [];
    const allow = new AllowList(REACHABLE_NON_SUCCESS);
    const count = { address: 0, filter: 0, other: 0 };
    for (const { template, load } of routes) {
      const module = await load();
      const { pathname, params } = addressOf(template);
      for (const method of METHODS) {
        const handler = module[method];
        if (!handler) continue;
        const route = `${method} ${template}`;
        // A read is opened with the query that reaches its main path, the walked parameter added (or put in its place).
        const main = method === 'GET' ? mainPathQuery(world, mainPath)[template] : undefined;
        const query = (name: string, value: string) => [
          ...[...new URLSearchParams(main ?? '').entries()].filter(([key]) => key !== name).map(([key, entry]) => `${key}=${encodeURIComponent(entry)}`),
          `${name}=${value}`,
        ].join('&');
        let baseline: Answer | undefined;
        for (const name of queryNames()) {
          const decision = scope.parameterDecision('query', name, template)!;
          const label = `${route}?${name}=`;
          if (decision.kind === 'address') {
            const answers: Record<string, Answer> = {};
            for (const [what, id] of Object.entries(idsFor(tablesToTry(decision)))) {
              answers[what] = await callRoute(handler, method, pathname, params, { query: query(name, id) });
            }
            compare(differences, route, label, answers);
          } else {
            // A handler that changes something is not run again and again: what it would do with a
            // filter is what it does with any query it does not read. Reads are compared in full.
            if (method !== 'GET') continue;
            if (!baseline) {
              baseline = await reachMainPath(handler, method, pathname, params, main);
              // Without the filter the read answers from its main path, so the two answers compared below are its main path's too.
              const problem = mainPathProblem(allow, route, baseline);
              if (problem) offPath.push(problem);
            }
            for (const { sent, write } of comparisonsFor(decision)) {
              const answers: Record<string, Answer> = {};
              for (const [what, id] of Object.entries(sent)) {
                answers[what] = await callRoute(handler, method, pathname, params, { query: query(name, write(id)) });
              }
              same(differences, label, answers, sent, baseline);
            }
          }
          count[decision.kind] += 1;
        }
      }
    }
    expect(differences).toEqual([]);
    expect(offPath).toEqual([]);
    expect(allow.unused(true), 'listed in REACHABLE_NON_SUCCESS, but no longer answered so').toEqual([]);
    expect(count.address).toBeGreaterThan(700);
    expect(count.filter).toBeGreaterThan(1000);
    expect(count.other).toBeGreaterThan(100);
  }, 1_800_000);

  test('a filter among other values: a list of ids, a doubled parameter, an id inside a longer text', async () => {
    const differences: string[] = [];
    const target = world.visible.rows.cloud_targets!;
    const cases: Array<[template: string, pathname: string, params: Record<string, string>, query: (id: string) => string]> = [
      ['/api/cloud-targets/[id]/managed-resources', `/api/cloud-targets/${target}/managed-resources`, { id: target }, id => `environments=${world.visible.rows.environments},${id}`],
      ['/api/cloud-targets/[id]/database-states', `/api/cloud-targets/${target}/database-states`, { id: target }, id => `ids=${world.visible.rows.managed_resources},${id}`],
      ['/api/activity', '/api/activity', {}, id => `environmentId=${world.visible.rows.environments}&environmentId=${id}`],
      ['/api/activity', '/api/activity', {}, id => `environmentId=${id}&environmentId=${world.visible.rows.environments}`],
      ['/api/operations', '/api/operations', {}, id => `environmentId=${id}&resourceId=${id}`],
      ['/api/audit-log', '/api/audit-log', {}, id => `applicationId=${id}&cloudTargetId=${id}`],
    ];
    for (const [template, pathname, params, query] of cases) {
      const handler = (await routeModules[`../apps/web/src/app${template}/route.ts`]!()).GET!;
      const baseline = await callRoute(handler, 'GET', pathname, params);
      for (const table of ['environments', 'managed_resources', 'applications', 'cloud_targets']) {
        const sent = { 'an id that names nothing': randomUUID(), [`a hidden row of ${table}`]: world.hidden.rows[table]! };
        const answers: Record<string, Answer> = {};
        for (const [what, id] of Object.entries(sent)) answers[what] = await callRoute(handler, 'GET', pathname, params, { query: query(id) });
        same(differences, `GET ${pathname}?${query('<id>')} (${table})`, answers, sent, baseline);
      }
    }
    expect(differences).toEqual([]);
  }, 120_000);

  test('every field of the table in a body, on every API route and method that takes one', async () => {
    const differences: string[] = [];
    const offPath: string[] = [];
    // Run alone (`-t`), the first walk has not sent anything: the changes answer as the first time.
    const allow = new AllowList({ ...REACHABLE_NON_SUCCESS, ...(firstWalkRan ? REACHABLE_AGAIN_NON_SUCCESS : {}) });
    const count = { address: 0, filter: 0, other: 0 };
    for (const { template, load } of routes) {
      const module = await load();
      const { pathname, params } = addressOf(template);
      for (const method of METHODS) {
        if (method === 'GET' || !module[method]) continue;
        const route = `${method} ${template}`;
        let baseline: Answer | undefined;
        for (const field of bodyNames()) {
          // A field that is decided for other addresses only is free text here, under the wide net.
          const decision = scope.parameterDecision('body', field, template);
          if (!decision) continue;
          const label = `${route} body ${field}`;
          const answers: Record<string, Answer> = {};
          if (decision.kind === 'address') {
            for (const [what, id] of Object.entries(idsFor(decision.tables))) {
              answers[what] = await callRoute(module[method]!, method, pathname, params, { body: JSON.stringify({ [field]: id }) });
            }
            compare(differences, route, label, answers);
          } else {
            if (!baseline) {
              baseline = await reachMainPath(module[method]!, method, pathname, params);
              const problem = mainPathProblem(allow, route, baseline);
              if (problem) offPath.push(problem);
            }
            const sent = idsForUnrefused(decision);
            for (const [what, id] of Object.entries(sent)) {
              answers[what] = await callRoute(module[method]!, method, pathname, params, { body: JSON.stringify({ [field]: field.endsWith('s') ? [id] : id }) });
            }
            same(differences, label, answers, sent, baseline, true);
          }
          count[decision.kind] += 1;
        }
      }
    }
    expect(differences).toEqual([]);
    expect(offPath).toEqual([]);
    expect(allow.unused(true), 'listed in REACHABLE_NON_SUCCESS, but no longer answered so').toEqual([]);
    expect(count.address).toBeGreaterThan(1000);
    expect(count.other).toBeGreaterThan(300);
    // No body field is a filter today. One that is added is compared like the others above.
    expect(count.filter).toBe(0);
  }, 1_800_000);

  test('the routes that answer without the account check are exactly the ones listed, and each of them exists', async () => {
    // Runs after the walks above, which noted every listed route they met.
    const existing = new Set<string>();
    for (const { template, load } of routes) {
      const module = await load();
      for (const method of METHODS) if (module[method]) existing.add(`${method} ${template}`);
    }
    expect(Object.keys(ROUTES_WITHOUT_THE_ACCOUNT_CHECK).filter(route => !existing.has(route)), 'listed, but there is no such route').toEqual([]);
    expect(Object.keys(ROUTES_WITHOUT_THE_ACCOUNT_CHECK).filter(route => !unchecked.has(route)), 'listed, but never met by the walks above').toEqual([]);
    for (const reason of Object.values(ROUTES_WITHOUT_THE_ACCOUNT_CHECK)) expect(reason.length).toBeGreaterThan(10);
    expect(Object.keys(BODY_NAMES_A_HIDDEN_PROJECT_ON_PURPOSE).filter(route => !bodyOnPurpose.has(route)), 'listed, but never met by the walks above').toEqual([]);
  });

  test('an address in a body at any depth, in a list, and in every way a body can be sent', async () => {
    const post = (await routeModules['../apps/web/src/app/api/operations/route.ts']!()).POST!;
    const differences: string[] = [];
    const shapes: Array<[string, (id: string) => { body: string; contentType?: string }]> = [
      ['nested', id => ({ body: JSON.stringify({ source: { deep: [{ environmentId: id }] } }) })],
      ['a list of ids', id => ({ body: JSON.stringify({ externalDatabaseIds: [world.visible.rows.external_resources, id] }) })],
      ['a form', id => ({ body: new URLSearchParams({ environmentId: id }).toString(), contentType: 'application/x-www-form-urlencoded' })],
      ['JSON sent as text', id => ({ body: JSON.stringify({ environmentId: id }), contentType: 'text/plain' })],
      ['upper case', id => ({ body: JSON.stringify({ environmentId: id.toUpperCase() }) })],
      ['the Environment a copy comes from', id => ({ body: JSON.stringify({ sourceEnvironmentId: id }) })],
    ];
    for (const [label, shape] of shapes) {
      const tables = label === 'a list of ids' ? ['external_resources'] : ['environments'];
      const answers: Record<string, Answer> = {};
      for (const [what, id] of Object.entries(idsFor(tables))) answers[what] = await callRoute(post, 'POST', '/api/operations', {}, shape(id));
      compare(differences, 'POST /api/operations', `POST /api/operations, ${label}`, answers);
    }
    const boundary = '----parity';
    const multipart = (id: string) => ({
      body: `--${boundary}\r\nContent-Disposition: form-data; name="environmentId"\r\n\r\n${id}\r\n--${boundary}--\r\n`,
      contentType: `multipart/form-data; boundary=${boundary}`,
    });
    const answers: Record<string, Answer> = {};
    for (const [what, id] of Object.entries(idsFor(['environments']))) answers[what] = await callRoute(post, 'POST', '/api/operations', {}, multipart(id));
    compare(differences, 'POST /api/operations', 'POST /api/operations, multipart', answers);
    expect(differences).toEqual([]);
  }, 120_000);

  test('every page, for every id in its path and every query parameter of the table', async () => {
    const differences: string[] = [];
    const exercised: string[] = [];
    const offPath: string[] = [];
    const pageAllow = new AllowList(REACHABLE_PAGES_NOT_SHOWN);
    session.setGoogleSessionDependencies(null);
    const uncheckedPages = new Set<string>();
    type Outcome = Awaited<ReturnType<typeof openPage>>;
    const open = async (template: string, load: () => Promise<PageModule>, sent: Record<string, string>, make: (what: string, id: string) => { address: string; params: Record<string, string> }) => {
      const outcomes: Record<string, Outcome> = {};
      for (const [what, id] of Object.entries(sent)) {
        const { address, params } = make(what, id);
        const outcome = await openPage(load, address, params);
        // A redirect that carries the query on, and a page that hands the id to its components, repeat the id they were given: that is not an answer about the id.
        outcomes[what] = { page: withoutSent(outcome.page, id), shown: withoutSent(outcome.shown, id), title: withoutSent(outcome.title, id) };
      }
      if (Object.hasOwn(PAGES_WITHOUT_THE_ACCOUNT_CHECK, template)) uncheckedPages.add(template);
      return outcomes;
    };
    const alike = (label: string, outcomes: Record<string, Outcome>) => {
      const [first, ...rest] = Object.entries(outcomes);
      for (const [what, outcome] of rest) {
        if (outcome.page !== first![1].page || outcome.title !== first![1].title || outcome.shown !== first![1].shown) {
          differences.push(`${label}: ${what} (${outcome.page}, title ${outcome.title}, ${outcome.shown.length} characters shown) differs from ${first![0]} (${first![1].page}, title ${first![1].title}, ${first![1].shown.length} characters shown)`);
        }
      }
    };
    /** An address: both are "Not found", unless the page runs no account check at all. */
    const refusedAlike = (template: string, label: string, outcomes: Record<string, Outcome>) => {
      const listed = Object.hasOwn(PAGES_WITHOUT_THE_ACCOUNT_CHECK, template);
      for (const [what, outcome] of Object.entries(outcomes)) {
        if (listed ? outcome.page === 'NOT FOUND' : outcome.page !== 'NOT FOUND') {
          differences.push(listed ? `${label}: listed as a page without the account check, but it is checked` : `${label}: ${what} gave ${outcome.page}`);
        }
      }
      alike(label, outcomes);
      exercised.push(label);
    };
    /** A filter: the page is shown the same for both, shows nothing of the hidden project, and is not refused. */
    const shownAlike = (label: string, outcomes: Record<string, Outcome>, baseline: Outcome) => {
      alike(label, outcomes);
      for (const [what, outcome] of Object.entries(outcomes)) {
        const marks = marksOf(world.hidden).filter(mark => `${outcome.page} ${outcome.title} ${outcome.shown}`.includes(mark));
        if (marks.length) differences.push(`${label}: ${what} shows ${marks.join(', ')} of the hidden project`);
        if (outcome.page === 'NOT FOUND' && baseline.page !== 'NOT FOUND') differences.push(`${label}: ${what} gave "Not found", but a filter is never refused`);
      }
    };
    let filters = 0;
    for (const { template, load } of pages) {
      const rules = scope.addressRules(template);
      for (const name of segmentsOf(template)) {
        const rule = rules.get(name)!.rule;
        if ('exempt' in rule) continue;
        const sent = template.startsWith('/topics/') ? { ...idsFor(rule), 'a hidden topic': hiddenTopic } : idsFor(rule);
        refusedAlike(template, `${template} [${name}]`, await open(template, load, sent, (_what, id) => {
          const { pathname, params } = addressOf(template, { [name]: id });
          return { address: pathname, params };
        }));
      }
      const { pathname, params } = addressOf(template);
      const baseline = await openPage(load, pathname, params);
      // The page of something the account reaches is shown, so the comparisons below are of pages that ran their loaders.
      if (baseline.page !== 'RENDERED' && !pageAllow.accepts(template, baseline.page)) {
        offPath.push(`${template}: the page of something the account reaches gave ${baseline.page}`);
      }
      if (baseline.title.startsWith('"threw')) offPath.push(`${template}: its title ${baseline.title}`);
      for (const name of queryNames()) {
        const decision = scope.parameterDecision('query', name, template)!;
        if (decision.kind === 'address') {
          refusedAlike(template, `${template}?${name}=`, await open(template, load, idsFor(tablesToTry(decision)), (_what, id) => ({ address: `${pathname}?${name}=${id}`, params })));
          continue;
        }
        for (const { sent, write } of comparisonsFor(decision)) {
          shownAlike(`${template}?${name}=`, await open(template, load, sent, (_what, id) => ({ address: `${pathname}?${name}=${write(id)}`, params })), baseline);
        }
        exercised.push(`${template}?${name}=`);
        filters += 1;
      }
    }
    expect(differences).toEqual([]);
    expect(offPath).toEqual([]);
    expect(pageAllow.unused(), 'listed in REACHABLE_PAGES_NOT_SHOWN, but now shown').toEqual([]);
    expect([...uncheckedPages].sort(), 'the pages listed as running no account check').toEqual(Object.keys(PAGES_WITHOUT_THE_ACCOUNT_CHECK).sort());
    for (const reason of Object.values(PAGES_WITHOUT_THE_ACCOUNT_CHECK)) expect(reason.length).toBeGreaterThan(10);
    expect(exercised.length).toBe(pages.reduce((count, { template }) => count + queryNames().length
      + segmentsOf(template).filter(name => !('exempt' in scope.addressRules(template).get(name)!.rule)).length, 0));
    expect(filters).toBeGreaterThan(pages.length * 15);
    // Every async server component the app defines ran inside some page, so what it shows was compared too.
    expect((await asyncServerComponentNames()).filter(name => !ranAsync.includes(name)), ASYNC_NOT_RUN).toEqual([]);
  }, 900_000);

  test('the same for an account that reaches every project: an address that names nothing is still "Not found."', async () => {
    const environment = (await routeModules['../apps/web/src/app/api/environments/[id]/route.ts']!()).GET!;
    const get = (id: string) => callRoute(environment, 'GET', `/api/environments/${id}`, { id });
    const whileHidden = await get(randomUUID());
    expect(whileHidden).toMatchObject(NOT_FOUND);
    expect(await get(world.hidden.rows.environments!)).toEqual(whileHidden);
    await world.setHiddenReachable(true);
    try {
      // Nothing is hidden from this account now: the answer for an id of nothing has not changed in any byte.
      expect(await get(randomUUID())).toEqual(whileHidden);
      expect(await callRoute(environment, 'GET', `/api/environments/${world.visible.rows.environments}`, { id: world.visible.rows.environments! }, { query: `somethingId=${randomUUID()}` }))
        .toEqual(whileHidden);
      // And what was hidden is simply there, with its list entry and history.
      expect((await get(world.hidden.rows.environments!)).status).toBe(200);
      const targetsRoute = (await routeModules['../apps/web/src/app/api/cloud-targets/route.ts']!()).GET!;
      expect((await callRoute(targetsRoute, 'GET', '/api/cloud-targets', {})).body).toContain(world.hidden.projectId);
      const auditRoute = (await routeModules['../apps/web/src/app/api/audit-log/[id]/route.ts']!()).GET!;
      expect((await callRoute(auditRoute, 'GET', `/api/audit-log/${world.hidden.auditEntry}`, { id: world.hidden.auditEntry })).status).toBe(200);
    } finally {
      await world.setHiddenReachable(false);
    }
  });

  test('Google is asked the same question for both, at most once a minute', async () => {
    const environment = (await routeModules['../apps/web/src/app/api/environments/[id]/route.ts']!()).GET!;
    const asked = async (id: string) => {
      const before = world.googleCalls();
      await callRoute(environment, 'GET', `/api/environments/${id}`, { id });
      return world.googleCalls() - before;
    };
    // What the account reaches is already known (it is asked once and remembered); only the question before a refusal is counted.
    await asked(world.visible.rows.environments!);
    scope.resetProjectScopeRechecks();
    const forMissing = await asked(randomUUID());
    const missingAgain = await asked(randomUUID());
    scope.resetProjectScopeRechecks();
    const forHidden = await asked(world.hidden.rows.environments!);
    const hiddenAgain = await asked(world.hidden.rows.environments!);
    expect(forMissing).toBeGreaterThan(0);
    expect(forHidden).toBe(forMissing);
    expect([missingAgain, hiddenAgain]).toEqual([0, 0]);
  });

  test('an Activity entry: the number of a hidden entry and a number that names no entry', async () => {
    const module = await routeModules['../apps/web/src/app/api/audit-log/[id]/route.ts']!();
    for (const method of METHODS) {
      if (!module[method]) continue;
      const hidden = await callRoute(module[method]!, method, `/api/audit-log/${world.hidden.auditEntry}`, { id: world.hidden.auditEntry });
      const missing = await callRoute(module[method]!, method, '/api/audit-log/999999999', { id: '999999999' });
      expect(hidden, method).toEqual(missing);
      expect(hidden.status, method).toBe(method === 'GET' ? 404 : 405);
      // The same "Not found." as every other route's hidden or missing address, also for a value that is no number.
      if (method === 'GET') {
        expect(isUniform(hidden)).toBe(true);
        const unreadable = await callRoute(module.GET!, 'GET', '/api/audit-log/not-a-number', { id: 'not-a-number' });
        expect(isUniform(unreadable)).toBe(true);
      }
    }
    const seen = await callRoute(module.GET!, 'GET', `/api/audit-log/${world.visible.auditEntry}`, { id: world.visible.auditEntry });
    expect(seen.status).toBe(200);
  });
});

describe('the path is read segment by segment', () => {
  const encoded = (id: string) => [...id].map(character => `%${character.charCodeAt(0).toString(16).padStart(2, '0')}`).join('');
  const guard = async (address: string) => {
    const reach = (await scope.resolveHiddenProjects(world.organizationId, ACCOUNT))!;
    return scope.assertRequestVisible(new Request(`${BASE}${address}`), world.organizationId, reach)
      .then(() => 'answered by the handler', error => (error as Error).name);
  };

  test('a percent-encoded id is still read when another segment cannot be decoded: the request is refused, for every id alike', async () => {
    const hiddenTarget = encoded(world.hidden.rows.cloud_targets!);
    const hiddenResource = encoded(world.hidden.rows.managed_resources!);
    for (const address of [
      `/api/cloud-targets/${hiddenTarget}/iam/service-accounts/foo%ZZ/state`,
      `/api/jobs/managed/${hiddenResource}/executions/run%ZZ`,
      `/api/services/managed/${hiddenResource}/domains/a%ZZ`,
      `/api/cloud-targets/${world.visible.rows.cloud_targets}/iam/service-accounts/foo%ZZ/state`,
      `/api/cloud-targets/${randomUUID()}/iam/service-accounts/foo%ZZ/state`,
      '/api/activity/%E0%A4%A',
    ]) {
      expect(await guard(address), address).toBe('MalformedAddressError');
    }
    expect(scope.decodedPathSegments('/api/a%2Fb/c%20d')).toEqual(['api', 'a/b', 'c d']);
    expect(scope.decodedPathSegments('/api/%ZZ/x')).toBeNull();
    // Without the broken segment the encoded id is read as what it is.
    expect(await guard(`/api/cloud-targets/${hiddenTarget}/iam/service-accounts/foo/state`)).toBe('NotVisibleToAccountError');
    expect(await guard(`/api/cloud-targets/${encoded(world.visible.rows.cloud_targets!)}/iam/service-accounts/foo/state`)).toBe('answered by the handler');
  });

  test('through a route: 400 with the same answer whoever asks and whatever the path names', async () => {
    const state = (await routeModules['../apps/web/src/app/api/cloud-targets/[id]/iam/service-accounts/[email]/state/route.ts']!()).POST!;
    const answers: Answer[] = [];
    for (const id of [world.hidden.rows.cloud_targets!, world.visible.rows.cloud_targets!, randomUUID()]) {
      answers.push(await callRoute(state, 'POST', `/api/cloud-targets/${encoded(id)}/iam/service-accounts/foo%ZZ/state`, { id, email: 'foo%ZZ' }, { body: JSON.stringify({ disabled: true }) }));
    }
    expect(answers[0]).toMatchObject({ status: 400, body: '{"error":"The address of this request is not valid."}', requestId: true });
    expect(answers[1]).toEqual(answers[0]);
    expect(answers[2]).toEqual(answers[0]);
    // The same for an account that reaches every project.
    await world.setHiddenReachable(true);
    try {
      expect(await callRoute(state, 'POST', `/api/cloud-targets/${encoded(world.hidden.rows.cloud_targets!)}/iam/service-accounts/foo%ZZ/state`,
        { id: world.hidden.rows.cloud_targets!, email: 'foo%ZZ' }, { body: JSON.stringify({ disabled: true }) })).toEqual(answers[0]);
    } finally {
      await world.setHiddenReachable(false);
    }
    // A request without the access key learns nothing about the path: it is refused for the key first.
    const withoutKey = await state(new Request(`${BASE}/api/cloud-targets/x/iam/service-accounts/foo%ZZ/state`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    }), { params: Promise.resolve({ id: 'x', email: 'foo%ZZ' }) });
    expect(withoutKey.status).toBe(401);
  });

  test('a route that never asks which account is signed in refuses it too, before its handler runs', async () => {
    const { apiRoute } = await import('../apps/web/src/api-route');
    let ran = 0;
    const route = apiRoute(async () => {
      ran++;
      return Response.json({ ok: true });
    }) as unknown as Handler;
    const refused = await callRoute(route, 'POST', '/api/anything/foo%ZZ', {}, { body: JSON.stringify({ any: 'thing' }) });
    expect(refused).toMatchObject({ status: 400, body: '{"error":"The address of this request is not valid."}', requestId: true });
    expect(ran).toBe(0);
    // An address that can be read reaches the same handler.
    expect((await callRoute(route, 'POST', '/api/anything/foo%20bar', {}, { body: '{}' })).status).toBe(200);
    expect(ran).toBe(1);
  });

  test('an encoded slash stays inside its segment and does not move the id to another place', async () => {
    // `managed%2Fextra` is ONE segment, so the id after it is still the address of a bucket.
    expect(await guard(`/api/buckets/managed%2Fextra/${randomUUID()}`)).toBe('NotVisibleToAccountError');
    expect(await guard(`/api/buckets/managed%2Fextra/${world.hidden.rows.managed_resources}`)).toBe('NotVisibleToAccountError');
    expect(await guard(`/api/buckets/managed%2Fextra/${world.visible.rows.managed_resources}`)).toBe('answered by the handler');
    // An id with an encoded slash in it is no UUID: the handler answers, as for any other text.
    expect(await guard(`/api/environments/${world.visible.rows.environments}%2F${world.visible.rows.environments}`)).toBe('answered by the handler');
    expect(await guard(`/api/environments/x%2F${world.hidden.rows.environments}`)).toBe('NotVisibleToAccountError');
  });
});

describe('what is not refused', () => {
  const guard = async (pathname: string, init: { query?: string; method?: Method; body?: string; contentType?: string } = {}) => {
    const reach = (await scope.resolveHiddenProjects(world.organizationId, ACCOUNT))!;
    const request = new Request(`${BASE}${pathname}${init.query ? `?${init.query}` : ''}`, {
      method: init.method ?? 'GET',
      ...(init.body ? { body: init.body, headers: { 'Content-Type': init.contentType ?? 'application/json' } } : {}),
    });
    return scope.assertRequestVisible(request, world.organizationId, reach).then(() => 'answered by the handler', () => 'Not found.');
  };
  /** An address the decision is for: the first it names, or one that every decision is for. */
  const addressFor = (decision: Decision, otherwise: string) => (decision.on ? addressOf(decision.on[0]!).pathname : otherwise);

  test('the address of a row the account reaches, in every path, query parameter and body field that takes one', async () => {
    const refused: string[] = [];
    for (const { template } of [...routes, ...pages]) {
      const rules = scope.addressRules(template);
      for (const name of segmentsOf(template)) {
        const rule = rules.get(name)!.rule;
        if ('exempt' in rule) continue;
        for (const table of rule) {
          const { pathname } = addressOf(template, { [name]: world.visible.rows[table]! });
          if (await guard(pathname) !== 'answered by the handler') refused.push(`${template} [${name}] ${table}`);
        }
      }
    }
    let addresses = 0;
    for (const decision of scope.PARAMETER_DECISIONS) {
      if (decision.kind !== 'address') continue;
      addresses += 1;
      for (const table of decision.tables) {
        const outcome = decision.where === 'query'
          ? await guard(addressFor(decision, '/api/activity'), { query: `${decision.name}=${world.visible.rows[table]}` })
          : await guard(addressFor(decision, '/api/operations'), { method: 'POST', body: JSON.stringify({ [decision.name]: world.visible.rows[table] }) });
        if (outcome !== 'answered by the handler') refused.push(`${decision.where} ${decision.name} ${table}`);
      }
    }
    expect(refused).toEqual([]);
    expect(addresses).toBeGreaterThan(20);
    // A resource id may be one Soldeck created or one it found: either is enough.
    expect(await guard(`/api/services/external/${world.visible.rows.external_resources}`)).toBe('answered by the handler');
    expect(await guard(`/api/services/managed/${world.visible.rows.managed_resources}`)).toBe('answered by the handler');
  }, 120_000);

  test('a filter, and an id that is no row of a project, whatever it names: nothing, something deleted, or a hidden row', async () => {
    const refused: string[] = [];
    let unrefused = 0;
    for (const decision of scope.PARAMETER_DECISIONS) {
      if (decision.kind === 'address') continue;
      unrefused += 1;
      for (const [what, id] of Object.entries(idsForUnrefused(decision))) {
        const value = decision.name.endsWith('s') ? [id] : id;
        const outcome = decision.where === 'query'
          ? await guard(addressFor(decision, '/api/activity'), { query: `${decision.name}=${decision.name === 'inspect' ? `operation:${id}` : id}` })
          : await guard(addressFor(decision, '/api/operations'), { method: 'POST', body: JSON.stringify({ [decision.name]: value }) });
        if (outcome !== 'answered by the handler') refused.push(`${decision.where} ${decision.name}: ${what}`);
      }
    }
    expect(refused).toEqual([]);
    expect(unrefused).toBeGreaterThan(20);
    const unknown = randomUUID();
    const target = world.visible.rows.cloud_targets!;
    expect(await guard(`/api/cloud-targets/${target}/deleted-database-backups/${unknown}`, { method: 'DELETE', body: '{}' })).toBe('answered by the handler');
    expect(await guard(`/api/jobs/managed/${world.visible.rows.managed_resources}/executions/${unknown}`)).toBe('answered by the handler');
    // Text that is not an id field: a name, a value, a note.
    expect(await guard('/api/operations', { method: 'POST', body: JSON.stringify({ name: 'web', value: unknown, note: `see ${unknown}` }) })).toBe('answered by the handler');
    expect(await guard('/api/activity', { query: `tab=${unknown}&cursor=12` })).toBe('answered by the handler');
    // Only UUIDs are ids of stored rows: any other value is left to the handler.
    expect(await guard('/api/environments/not-an-id')).toBe('answered by the handler');
    expect(await guard('/api/activity', { query: 'environmentId=production' })).toBe('answered by the handler');
  });

  test('after something was deleted, every list and page that is filtered to it still answers: for an account that reaches everything and for one that does not', async () => {
    // An Environment, an Application, a project and two databases that existed and are gone: their
    // ids name nothing now. This is ordinary use: Activity of a deleted Environment, a poll that
    // still lists a database deleted a second ago, a bookmarked settings tab.
    const gone = { environment: randomUUID(), application: randomUUID(), project: randomUUID(), database: randomUUID(), operation: randomUUID() };
    const target = world.visible.rows.cloud_targets!;
    const environment = world.visible.rows.environments!;
    const get = async (template: string, pathname: string, params: Record<string, string>, query: string) => {
      const handler = (await routeModules[`../apps/web/src/app${template}/route.ts`]!()).GET!;
      return callRoute(handler, 'GET', pathname, params, { query });
    };
    const page = (template: string, address: string, params: Record<string, string>) => openPage(pageModules[`../apps/web/src/app${template}/page.tsx`]!, address, params);
    for (const reachesEverything of [false, true]) {
      await world.setHiddenReachable(reachesEverything);
      try {
        const who = reachesEverything ? 'an account that reaches everything' : 'an account with a hidden project';
        const answers: Record<string, Answer> = {
          'Activity of the Environment': await get('/api/activity', '/api/activity', {}, `environmentId=${gone.environment}`),
          'Activity of the project': await get('/api/activity', '/api/activity', {}, `cloudTargetId=${gone.project}`),
          'the audit log of the Environment': await get('/api/audit-log', '/api/audit-log', {}, `environmentId=${gone.environment}`),
          'the audit log of the Application': await get('/api/audit-log', '/api/audit-log', {}, `applicationId=${gone.application}`),
          'operations of the Environment': await get('/api/operations', '/api/operations', {}, `environmentId=${gone.environment}`),
          'operations of the Application': await get('/api/operations', '/api/operations', {}, `applicationId=${gone.application}`),
          'operations of the database': await get('/api/operations', '/api/operations', {}, `resourceId=${gone.database}`),
          'the resources of the Environments of a project': await get('/api/cloud-targets/[id]/managed-resources', `/api/cloud-targets/${target}/managed-resources`, { id: target }, `environments=${gone.environment}`),
          'the states of the databases a page still lists': await get('/api/cloud-targets/[id]/database-states', `/api/cloud-targets/${target}/database-states`, { id: target }, `ids=${gone.database},${randomUUID()}`),
        };
        for (const [what, answer] of Object.entries(answers)) expect(`${what}: ${answer.status}`, `${who}: ${answer.body.slice(0, 200)}`).toBe(`${what}: 200`);
        expect(JSON.parse(answers['the states of the databases a page still lists']!.body)).toEqual({ states: {} });
        expect(JSON.parse(answers['the resources of the Environments of a project']!.body)).toEqual({ resources: [], failedEnvironments: [] });

        const shown: Record<string, { page: string }> = {
          'Activity filtered to the Environment': await page('/activity', `/activity?environmentId=${gone.environment}`, {}),
          'Activity filtered to the project': await page('/activity', `/activity?projectId=${gone.project}`, {}),
          'Activity with an entry of something deleted open': await page('/activity', `/activity?inspect=operation:${gone.operation}`, {}),
          'the settings tab of the project, for the Environment': await page('/projects/[id]', `/projects/${target}?tab=settings&env=${gone.environment}`, { id: target }),
          'the Environment, with a resource open': await page('/projects/[id]/environments/[envId]', `/projects/${target}/environments/${environment}?tab=resources&resource=${gone.database}`, { id: target, envId: environment }),
          'the deploy page, for a service': await page('/projects/[id]/environments/[envId]/deploy', `/projects/${target}/environments/${environment}/deploy?service=${gone.database}`, { id: target, envId: environment }),
        };
        for (const [what, outcome] of Object.entries(shown)) expect(`${what}: ${outcome.page}`, who).toBe(`${what}: RENDERED`);
        // The project's address with a tab of an Environment goes on to its Environment, and keeps what was open.
        // (Its default Environment: the one it got when it was added.)
        const defaultEnvironment = (await world.pool.query<{ id: string }>(
          `SELECT id FROM environments WHERE cloud_target_id = $1 AND name = 'default'`, [target])).rows[0]!.id;
        expect((await page('/projects/[id]', `/projects/${target}?tab=resources&resource=${gone.database}`, { id: target })).page, who)
          .toBe(`REDIRECT /projects/${target}/environments/${defaultEnvironment}?tab=resources&resource=${gone.database}`);
        // The old address of the operations list goes on to Activity with the same filter.
        expect((await page('/operations', `/operations?environmentId=${gone.environment}`, {})).page).toBe(`REDIRECT /activity?category=operations&environmentId=${gone.environment}`);
      } finally {
        await world.setHiddenReachable(false);
      }
    }
  }, 120_000);

  test('a body is parsed once and gone through once, however large', async () => {
    const body = JSON.stringify({ items: [{ environmentId: world.visible.rows.environments, note: 'x'.repeat(2_000) }], list: [[1, 2], { a: 'b' }] });
    const walks = new Map<object, number>();
    const counted = (value: unknown): unknown => {
      if (!value || typeof value !== 'object') return value;
      const target = (Array.isArray(value) ? value.map(counted) : Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, counted(entry)]))) as object;
      walks.set(target, 0);
      return new Proxy(target, {
        ownKeys(inner) {
          walks.set(inner, walks.get(inner)! + 1);
          return Reflect.ownKeys(inner);
        },
      });
    };
    const parse = JSON.parse;
    let parsed = 0;
    const spy = vi.spyOn(JSON, 'parse').mockImplementation((text: string, reviver?: Parameters<typeof JSON.parse>[1]) => {
      if (text !== body) return parse(text, reviver);
      parsed += 1;
      return counted(parse(text));
    });
    try {
      expect(await guard('/api/operations', { method: 'POST', body })).toBe('answered by the handler');
    } finally {
      spy.mockRestore();
    }
    expect(parsed).toBe(1);
    // The body, its two lists, the list in a list and its two objects.
    expect(walks.size).toBe(6);
    expect([...walks.values()]).toEqual([1, 1, 1, 1, 1, 1]);
  });

  test('only the value itself is set aside: a hidden row named anywhere else in the same request is still refused', async () => {
    const hidden = world.hidden.rows.environments!;
    const post = (body: unknown, contentType?: string) => guard('/api/operations', { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), contentType });
    // A request id is no row of a project: whatever it is, the handler answers.
    expect(await post({ requestId: hidden })).toBe('answered by the handler');
    expect(await post({ deep: [{ requestId: hidden.toUpperCase() }] })).toBe('answered by the handler');
    expect(await post({ expectedInstallIds: [hidden, randomUUID()] })).toBe('answered by the handler');
    // The same id once more, where it is not a request id.
    expect(await post({ requestId: hidden, note: hidden })).toBe('Not found.');
    expect(await post({ requestId: hidden, environmentId: hidden })).toBe('Not found.');
    expect(await post({ requestId: hidden }) === await post({ requestId: randomUUID() })).toBe(true);
    // Deeper under such a key is not the value of the key: it is read like everything else.
    expect(await post({ requestId: { environmentId: hidden } })).toBe('Not found.');
    expect(await post({ requestId: [[hidden]] })).toBe('Not found.');
    // A body that is not JSON has no keys to go by: nothing in it is set aside.
    expect(await post(`requestId=${hidden}`, 'application/x-www-form-urlencoded')).toBe('Not found.');
    expect(await post(`{"requestId":"${hidden}"`)).toBe('Not found.');
    // A field that is decided for one address is free text on every other.
    expect(await guard('/api/install/take-over-notice', { method: 'POST', body: JSON.stringify({ event: hidden }) })).toBe('answered by the handler');
    expect(await post({ event: hidden })).toBe('Not found.');
    // In a query: the filter is set aside, the same id in the path or in another parameter is not.
    expect(await guard('/api/activity', { query: `environmentId=${hidden}` })).toBe('answered by the handler');
    expect(await guard('/api/activity', { query: `environmentId=${hidden}&q=${hidden}` })).toBe('Not found.');
    expect(await guard(`/api/environments/${hidden}/deployments`, { query: `environmentId=${hidden}` })).toBe('Not found.');
    // The name of a parameter is never a filter.
    expect(await guard('/api/activity', { query: `${hidden}=1` })).toBe('Not found.');
  });

  test('what can still be told apart, and only by someone who already holds the id: a hidden row named in free text', async () => {
    // docs/adr/0006 says so in these words. The id of a hidden row is refused wherever it appears
    // outside a filter, so that no handler ever acts on it through a field nobody listed; an id of
    // nothing in such a place is not refused, because a typed value may legitimately be any UUID.
    const hidden = world.hidden.rows.environments!;
    for (const body of [{ note: `see ${hidden}` }, { value: hidden }, { name: hidden }]) {
      expect(await guard('/api/operations', { method: 'POST', body: JSON.stringify(body) }), JSON.stringify(body)).toBe('Not found.');
    }
    expect(await guard('/api/activity', { query: `tab=${hidden}` })).toBe('Not found.');
    // The same for the Google Cloud project ID of a hidden project, which is not a row id at all: also in a filter.
    expect(await guard('/api/activity', { query: `q=${world.hidden.projectId}` })).toBe('Not found.');
    expect(await guard('/api/activity', { query: `projectId=${world.hidden.projectId}` })).toBe('Not found.');
    expect(await guard('/api/activity', { query: 'q=example-parity-nowhere-0001' })).toBe('answered by the handler');
    expect(await guard('/api/activity', { query: `q=${world.visible.projectId}` })).toBe('answered by the handler');
  });
});

describe('alternate spellings, body encodings, install conflicts, account switching, and schema completeness', () => {
  const BODY_KINDS = ['json', 'json sent as text/plain', 'URL-encoded form', 'multipart form'] as const;
  type BodyKind = typeof BODY_KINDS[number];

  function bodyInit(kind: BodyKind, body: Record<string, unknown>): { headers: Record<string, string>; body: BodyInit } {
    if (kind === 'json') return { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
    if (kind === 'json sent as text/plain') return { headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify(body) };
    const fields = Object.entries(body).map(([key, value]) => [key, typeof value === 'string' ? value : JSON.stringify(value)] as [string, string]);
    if (kind === 'URL-encoded form') {
      return { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields).toString() };
    }
    const form = new FormData();
    for (const [key, value] of fields) form.set(key, value);
    // The multipart content type, with its boundary, is set by `Request` itself.
    return { headers: {}, body: form };
  }

  const leaks = (text: string) => marksOf(world.hidden).filter(marker => text.includes(marker));

  test('an id written in another spelling the database reads as the same id gets the same 404', async () => {
    const digits = (id: string) => id.replace(/-/g, '');
    const spellings: [string, (id: string) => string][] = [
      ['without hyphens', digits],
      ['in upper case without hyphens', id => digits(id).toUpperCase()],
      ['with a hyphen after every four digits', id => digits(id).match(/.{4}/g)!.join('-')],
      ['in braces', id => `{${id}}`],
    ];
    const ids: [string, string][] = [
      ['project', world.hidden.rows.cloud_targets!],
      ['environment', world.hidden.rows.environments!],
      ['managed resource', world.hidden.rows.managed_resources!],
    ];
    const failures: string[] = [];
    const used = new Map<string, number>();
    let calls = 0;
    for (const { template, load } of routes) {
      if (!segmentsOf(template).includes('id')) continue;
      const module = await load();
      for (const method of METHODS) {
        const handler = module[method];
        if (!handler) continue;
        for (const [kind, id] of ids) {
          // One spelling per call, in turn: the check is the same for every route, and every spelling is used often.
          const [label, spell] = spellings[calls % spellings.length]!;
          used.set(label, (used.get(label) ?? 0) + 1);
          const origin = id === world.hidden.rows.managed_resources ? 'managed' : 'external';
          const { pathname, params } = addressOf(template, { id: spell(id), origin });
          const answer = await callRoute(handler, method, pathname, params);
          calls++;
          if (answer.status !== 404 || answer.body !== UNIFORM) {
            failures.push(`${method} ${template} with the hidden ${kind} ${label}: ${answer.status} ${answer.body.slice(0, 160)}`);
          }
        }
      }
    }
    expect(failures).toEqual([]);
    expect(calls).toBeGreaterThan(200);
    for (const [label] of spellings) expect(used.get(label), label).toBeGreaterThan(40);

    // In the path with every character percent-escaped, in the usual spelling and without hyphens.
    const { authorizeRequest } = await import('../apps/web/src/auth');
    const escaped = (value: string) => [...value].map(character => `%${character.charCodeAt(0).toString(16).padStart(2, '0')}`).join('');
    for (const spelled of [world.hidden.rows.environments!, digits(world.hidden.rows.environments!)]) {
      const request = new Request(`${BASE}/api/environments/${escaped(spelled)}/services`, { headers: { cookie } });
      expect(new URL(request.url).pathname).not.toContain(spelled.slice(0, 8));
      await expect(authorizeRequest(request), spelled).rejects.toMatchObject({ name: 'NotVisibleToAccountError' });
    }
    // The reachable Environment in the same spellings passes.
    for (const spelled of [digits(world.visible.rows.environments!), escaped(world.visible.rows.environments!)]) {
      const request = new Request(`${BASE}/api/environments/${spelled}/services`, { headers: { cookie } });
      await expect(authorizeRequest(request), spelled).resolves.toMatchObject({ actor: ACCOUNT });
    }
  }, 240_000);

  test('routes that name a hidden project on purpose answer alike for every body encoding and never leak it', async () => {
    // Earlier tests temporarily made the hidden project reachable to this account; reset its seen_at so
    // it is strictly another account's project (this account cannot disconnect it unseen).
    await world.pool.query(
      `UPDATE account_project_reach SET seen_at = NULL, reachable = false WHERE account = $1 AND project_id = $2`,
      [ACCOUNT, world.hidden.projectId],
    );
    await world.pool.query(`INSERT INTO account_project_reach (account, project_id, reachable, checked_at, seen_at)
      VALUES ('other@example.com', $1, true, clock_timestamp(), clock_timestamp())
      ON CONFLICT (account, project_id) DO UPDATE SET reachable = true, checked_at = clock_timestamp(), seen_at = clock_timestamp()`,
    [world.hidden.projectId]);
    const stable = (text: string) => text
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<id>')
      .replace(REQUEST_ID, '"requestId":"<request>"')
      .replace(ISO_TIME, '<time>');
    const named = {
      cloudTargetId: world.hidden.rows.cloud_targets!,
      environmentId: world.hidden.rows.environments!,
      applicationId: world.hidden.rows.applications!,
      projectId: world.hidden.projectId,
    };
    const failures: string[] = [];
    for (const entry of Object.keys(BODY_NAMES_A_HIDDEN_PROJECT_ON_PURPOSE)) {
      const [method, template] = entry.split(' ') as [Method, string];
      const handler = (await routeModules[`../apps/web/src/app${template}/route.ts`]!())[method]!;
      for (const [key, value] of Object.entries(named)) {
        const nothing = key === 'projectId' ? 'example-nothing-0001' : randomUUID();
        for (const bodyKind of BODY_KINDS) {
          const send = async (payload: Record<string, unknown>) => {
            const sent = bodyInit(bodyKind, payload);
            const request = new Request(`${BASE}${template}`, { method, headers: { ...sent.headers, cookie }, body: sent.body });
            const response = await handler(request, { params: Promise.resolve({}) });
            return { status: response.status, body: await response.text() };
          };
          const response = await send({ [key]: value });
          const other = await send({ [key]: nothing });
          if (leaks(response.body.replaceAll(value, '')).length) {
            failures.push(`${entry} with ${key} in a ${bodyKind} body shows ${leaks(response.body.replaceAll(value, '')).join(', ')}`);
          }
          if (response.status !== other.status || stable(response.body.replaceAll(value, '<x>')) !== stable(other.body.replaceAll(nothing, '<x>'))) {
            failures.push(`${entry} with ${key} in a ${bodyKind} body: hidden ${response.status} ${response.body.slice(0, 160)} vs missing ${other.status} ${other.body.slice(0, 160)}`);
          }
        }
      }
    }
    expect(failures).toEqual([]);
  });

  test('a body the handler has already read is still looked at, inside the route wrapper', async () => {
    const { apiRoute } = await import('../apps/web/src/api-route');
    const { authorizeRequest } = await import('../apps/web/src/auth');
    // A handler that reads the body first, and only then asks who is asking.
    const route = apiRoute(async request => {
      await request.text();
      await authorizeRequest(request);
      return Response.json({ reached: true });
    });
    for (const bodyKind of BODY_KINDS) {
      const sent = bodyInit(bodyKind, { environmentId: world.hidden.rows.environments! });
      const response = await route(new Request(`${BASE}/api/anything`, {
        method: 'POST', headers: { ...sent.headers, cookie }, body: sent.body,
      }));
      expect(response.status, bodyKind).toBe(404);
      expect(await response.json(), bodyKind).toEqual({ error: 'Not found.' });
    }
    const visibleOne = await route(new Request(`${BASE}/api/anything`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', cookie },
      body: new URLSearchParams({ environmentId: world.visible.rows.environments! }).toString(),
    }));
    expect(visibleOne.status).toBe(200);
  });

  test('an id written in the escapes of its body type is found, as the handler would read it', async () => {
    const { authorizeRequest } = await import('../apps/web/src/auth');
    const id = world.hidden.rows.environments!;
    const hiddenProject = world.hidden.projectId;
    const hex = (character: string) => character.charCodeAt(0).toString(16).padStart(2, '0');
    const percentEncoded = (value: string) => [...value].map(character => `%${hex(character)}`).join('');
    const jsonEscaped = (value: string) => [...value].map(character => `${String.fromCharCode(92)}u00${hex(character)}`).join('');
    const bodies: [string, string, string][] = [
      // A form field with every character percent-encoded: `formData()` gives the handler the id.
      ['a percent-encoded form field', 'application/x-www-form-urlencoded', `environmentId=${percentEncoded(id)}`],
      // The same without a content type that says "form".
      ['a percent-encoded form field sent as text', 'text/plain', `environmentId=${percentEncoded(id)}`],
      // A JSON string with every character as a unicode escape: `json()` gives the handler the id.
      ['an escaped JSON string', 'text/plain', `{"environmentId":"${jsonEscaped(id)}"}`],
      // The id as an object key, escaped the same way.
      ['an escaped JSON object key', 'application/json', `{"${jsonEscaped(id)}":true}`],
      // Ten containers deep, escaped: the walk through the body stops at a depth, and what lies deeper is still read.
      ['an escaped JSON string ten containers deep', 'application/json', `${'{"a":['.repeat(5)}"${jsonEscaped(id)}"${']}'.repeat(5)}`],
      ['an escaped JSON object key ten containers deep', 'application/json', `${'{"a":['.repeat(5)}{"${jsonEscaped(id)}":1}${']}'.repeat(5)}`],
      // The hidden project's own id, as an escaped object key and escaped deep inside.
      ['the project id as an escaped JSON object key', 'application/json', `{"${jsonEscaped(hiddenProject)}":true}`],
      ['the project id escaped ten containers deep', 'application/json', `${'{"a":['.repeat(5)}"${jsonEscaped(hiddenProject)}"${']}'.repeat(5)}`],
      ['the project id as an escaped key ten containers deep', 'application/json', `${'{"a":['.repeat(5)}{"${jsonEscaped(hiddenProject)}":1}${']}'.repeat(5)}`],
    ];
    for (const [label, contentType, body] of bodies) {
      expect(body, label).not.toContain(id.slice(0, 8));
      expect(body, label).not.toContain(hiddenProject);
      const request = new Request(`${BASE}/api/anything`, { method: 'POST', headers: { 'Content-Type': contentType }, body });
      await expect(authorizeRequest(request), label).rejects.toMatchObject({ name: 'NotVisibleToAccountError' });
    }
    // A multipart field holding the id, and a multipart file holding it.
    for (const value of [id, new File([`environment ${id}`], 'notes.txt', { type: 'text/plain' })]) {
      const form = new FormData();
      form.set('target', value);
      const request = new Request(`${BASE}/api/anything`, { method: 'POST', body: form });
      await expect(authorizeRequest(request)).rejects.toMatchObject({ name: 'NotVisibleToAccountError' });
    }
    // The same shape naming the reachable environment passes.
    const visibleForm = new Request(`${BASE}/api/anything`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `environmentId=${percentEncoded(world.visible.rows.environments!)}`,
    });
    await expect(authorizeRequest(visibleForm)).resolves.toMatchObject({ actor: ACCOUNT });
  });

  test('outside the route wrapper, a body over the largest limit is refused before it is parsed', async () => {
    const { authorizeRequest } = await import('../apps/web/src/auth');
    const { MAX_BODY_LIMIT_BYTES } = await import('../apps/web/src/json-body');
    const request = new Request(`${BASE}/api/anything`, { method: 'POST', body: 'x'.repeat(MAX_BODY_LIMIT_BYTES + 1) });
    await expect(authorizeRequest(request)).rejects.toMatchObject({ name: 'RequestBodyTooLarge', status: 413 });
  });

  test('outside the route wrapper, a body that was already read is refused, never skipped', async () => {
    const { authorizeRequest } = await import('../apps/web/src/auth');
    const request = new Request(`${BASE}/api/anything`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ environmentId: world.hidden.rows.environments! }),
    });
    await request.text();
    await expect(authorizeRequest(request)).rejects.toThrow('The request body was read before the account check');
  });

  test("the hidden project's own id is matched as a whole word, in any body", async () => {
    expect(scope.mentionsProjectId('{"parent":"projects/prod/secrets/x"}', 'prod')).toBe(true);
    expect(scope.mentionsProjectId('project=prod&x=1', 'prod')).toBe(true);
    expect(scope.mentionsProjectId('PROD', 'prod')).toBe(true);
    for (const text of ['production', 'example-prod', 'prod-eu', 'prod_copy', 'reprod', '']) {
      expect(scope.mentionsProjectId(text, 'prod'), text).toBe(false);
    }
    // In a request: a visible environment named after the hidden project's prefix is not refused.
    const { authorizeRequest } = await import('../apps/web/src/auth');
    const text = (body: string) => new Request(`${BASE}/api/anything`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body });
    await expect(authorizeRequest(text(`deploy to ${world.hidden.projectId} now`))).rejects.toMatchObject({ name: 'NotVisibleToAccountError' });
    await expect(authorizeRequest(text(`deploy to ${world.hidden.projectId}-copy now`))).resolves.toMatchObject({ actor: ACCOUNT });
  });

  test('answering "is this install a copy?" names no environment of that project', async () => {
    // Both projects' environments came from another install's database: both are in conflict.
    const other = randomUUID();
    const hiddenEnv = world.hidden.rows.environments!;
    const visibleEnv = world.visible.rows.environments!;
    await world.pool.query('UPDATE environments SET install_id = $2 WHERE organization_id = $1 AND id = ANY($3::uuid[])',
      [world.organizationId, other, [hiddenEnv, visibleEnv]]);
    try {
      const installGet = (await routeModules['../apps/web/src/app/api/install/route.ts']!()).GET!;
      const copyAnswerPost = (await routeModules['../apps/web/src/app/api/install/copy-answer/route.ts']!()).POST!;
      const takeOverPost = (await routeModules['../apps/web/src/app/api/install/take-over/route.ts']!()).POST!;
      const summary = await callRoute(installGet, 'GET', '/api/install', {});
      expect(leaks(summary.body)).toEqual([]);
      for (const answer of ['ask_again', 'copy', 'ask_again']) {
        const response = await callRoute(copyAnswerPost, 'POST', '/api/install/copy-answer', {}, { body: JSON.stringify({ answer }) });
        expect(response.status, response.body).toBe(200);
        expect(leaks(response.body), `copy-answer ${answer}`).toEqual([]);
        expect(response.body).toContain(world.visible.names[0]!);
      }
      // The hidden project's environment came from a second install, which stays in conflict after
      // the first one is taken over: the answer to the take-over must not name it either.
      await world.pool.query('UPDATE environments SET install_id = $2 WHERE organization_id = $1 AND id = $3',
        [world.organizationId, randomUUID(), hiddenEnv]);
      const before = await callRoute(installGet, 'GET', '/api/install', {});
      expect(leaks(before.body)).toEqual([]);
      const takeOver = await callRoute(takeOverPost, 'POST', '/api/install/take-over', {}, { body: JSON.stringify({ previousInstallId: other }) });
      expect(takeOver.status, takeOver.body).toBe(200);
      expect(leaks(takeOver.body)).toEqual([]);
      // The check above is not empty: asked without the account's limits, the same summary names the environment.
      const { installIdentitySummary } = await import('../packages/db/src/install-identity');
      expect(leaks(JSON.stringify(await installIdentitySummary(world.pool, world.organizationId)))).toContain(world.hidden.names[0]!);
    } finally {
      await world.pool.query('UPDATE environments SET install_id = (SELECT install_id FROM soldeck_install) WHERE organization_id = $1 AND id = ANY($2::uuid[])',
        [world.organizationId, [hiddenEnv, visibleEnv]]);
    }
  });

  test('signing in as another account switches what is shown at once, and an account with no project sees an empty Soldeck', async () => {
    const { FakeAccountAccessAdapter } = await import('../packages/core/src/fakes/gcp-permissions');
    const { createMemoryGoogleSessionStore } = await import('../apps/web/src/google-session');
    const get = async (name: string) => {
      const handler = (await routeModules[`../apps/web/src/app/api/${name}/route.ts`]!()).GET!;
      const answer = await callRoute(handler, 'GET', `/api/${name}`, {});
      return { status: answer.status, text: answer.body };
    };
    const envGet = (await routeModules['../apps/web/src/app/api/environments/[id]/route.ts']!()).GET!;
    const signInAs = async (account: string, reachable: string[]) => {
      const accounts = new FakeAccountAccessAdapter();
      accounts.account = account;
      session.setGoogleSessionDependencies({ accounts, store: createMemoryGoogleSessionStore(account) });
      await world.setReachableProjects(account, reachable);
    };
    const lists = ['cloud-targets', 'applications', 'activity', 'audit-log', 'operations', 'external-resources', 'account/discovery'];
    const visibleMarkers = marksOf(world.visible);
    try {
      // The other account reaches exactly the project the first one cannot.
      await signInAs('other@example.com', [world.hidden.projectId]);
      for (const name of lists) {
        const { status, text } = await get(name);
        expect(status, name).toBe(200);
        for (const marker of visibleMarkers) {
          expect(text.includes(marker), `${name} shows ${marker} of the previous account`).toBe(false);
        }
      }
      expect((await get('cloud-targets')).text).toContain(world.hidden.projectId);
      expect((await get('activity')).text).toContain(world.hidden.names[0]!);
      expect((await callRoute(envGet, 'GET', `/api/environments/${world.visible.rows.environments}`, { id: world.visible.rows.environments! })).status).toBe(404);
      expect((await callRoute(envGet, 'GET', `/api/environments/${world.hidden.rows.environments}`, { id: world.hidden.rows.environments! })).status).toBe(200);

      // An account that reaches none of the stored projects: no list names anything.
      await signInAs('nobody@example.com', []);
      for (const name of lists) {
        const { status, text } = await get(name);
        expect(status, name).toBe(200);
        expect(leaks(text), name).toEqual([]);
        expect(text.includes(world.visible.projectId) || text.includes(world.visible.rows.cloud_targets!), name).toBe(false);
      }
      expect(JSON.parse((await get('cloud-targets')).text)).toEqual([]);
      expect(JSON.parse((await get('applications')).text)).toEqual([]);
    } finally {
      session.setGoogleSessionDependencies(null);
      await world.setReachableProjects(ACCOUNT, [world.visible.projectId]);
    }
  });

  test('every table whose rows belong to a project is one the id lookup knows', async () => {
    const { PROJECT_SCOPED_ID_TABLES } = await import('../packages/db/src/project-reach');
    const { rows } = await world.pool.query<{ table_name: string }>(`
      SELECT DISTINCT c.table_name FROM information_schema.columns c
      JOIN information_schema.columns i ON i.table_schema = c.table_schema AND i.table_name = c.table_name
        AND i.column_name IN ('id', 'discovery_id') AND i.data_type = 'uuid'
      WHERE c.table_schema = 'public' AND c.column_name IN ('cloud_target_id', 'environment_id', 'application_id', 'operation_id')`);
    const unknown = rows.map(row => row.table_name).filter(name => !(PROJECT_SCOPED_ID_TABLES as readonly string[]).includes(name));
    expect(unknown).toEqual([]);
  });
});
