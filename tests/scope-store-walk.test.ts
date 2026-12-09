/**
 * The second layer of "an account sees only the projects it can reach" (docs/adr/0006): the stores
 * themselves. The request check in front of every route does not look at a filter at all, and it
 * can only refuse an id it was told about, so every store function that is given an id on behalf
 * of an account has to leave out what that account cannot reach, by itself.
 *
 * This walks every exported function of packages/db/src that takes an actor: each store and each
 * of its methods, and each function called directly. Every parameter that carries an id is given
 * - the id of a row in a project the account cannot reach (one row of every kind is tried),
 * - an id that names nothing, and
 * - the id of a row in a project it does reach,
 * and the first two must end exactly alike: the same error or the same empty answer, showing
 * nothing of the hidden project. The third is the control: when it ends like the id of nothing
 * too, the walk has learned nothing about that function (it refuses its input before it looks
 * anything up, or it does not use the id), and the function must be listed below by name with the
 * reason it needs no check here, or the test that checks it. So a new store, or a new method with
 * an id, cannot be forgotten: it is either walked and found sound, or it fails here until someone
 * decides.
 *
 * Every call runs inside a transaction that is rolled back, so nothing a call changes is kept and
 * the walk can call functions that delete. No call reaches Google: a store that gets as far as
 * asking the cloud about a hidden row fails the comparison.
 */
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import type { ActorContext } from '../packages/core/src/actor';
import { marksOf, seedProject, type SeededProject } from './scope-fixtures';
import { createTestDatabase, type TestDatabase } from './test-database';

const modules = import.meta.glob<Record<string, unknown>>('../packages/db/src/*.ts');

const WRITES_AN_ENTRY = 'Writes an Activity entry for a row its caller has found already. Its `actor` is the name the entry carries, not an account, and no request reaches it directly.';
const REFUSES_THE_SPEC_FIRST = 'Refuses the input of the walk first (it is no complete spec). `assertReachable` runs before the Environment is read, as in upsertSecret and listForEnvironment, which the walk decides.';
const NO_ROW_ID = 'No id of a row: the key that makes a repeated request the same request.';
const CHECKED_BY_THE_ADOPTION_TEST = 'The walk has no resource of the kind this needs, so every id ends "not found". tests/scope-resource-adoption.test.ts adopts, claims and releases with a hidden project and with an id of nothing.';
const ONLY_A_DELETED_PROJECT = 'Finds only a project deleted in Google, and the projects of the walk are not. tests/scope-project-deletion.test.ts ("the store itself refuses a project the account cannot reach") deletes one and checks this.';

/**
 * Functions the walk learned nothing about, by `function.method parameter`, each with why it needs
 * no check here or which test checks it. An entry the walk no longer needs, or one that names no
 * function, fails the test.
 */
const NOT_DECIDED_BY_THE_WALK: Record<string, string> = {
  'auditAdminMutation mutationId': WRITES_AN_ENTRY,
  'appendDiscoveryAudit organizationId': WRITES_AN_ENTRY,
  'appendDiscoveryAudit cloudTargetId': WRITES_AN_ENTRY,
  'databaseAdministration.rotatePassword id':
    'Refuses the input of the walk first (it names no maintenance choice). It reads its database through `mutate`, like createUser and deleteUser, which the walk decides.',
  'managedExtras.upsertDatabase environmentId': REFUSES_THE_SPEC_FIRST,
  'managedExtras.upsertBucket environmentId': REFUSES_THE_SPEC_FIRST,
  'managedExtras.upsertJob environmentId': REFUSES_THE_SPEC_FIRST,
  'jobs.schedule id': 'Refuses the input of the walk first (it names no scheduler). It finds its job through `findJob`, like run and cancel, which the walk decides.',
  'resourceAdoption.adopt requestId': NO_ROW_ID,
  'resourceAdoption.claim requestId': NO_ROW_ID,
  'resourceAdoption.release requestId': NO_ROW_ID,
  'resourceAdoption.adopt environmentId': CHECKED_BY_THE_ADOPTION_TEST,
  'resourceAdoption.claim id': CHECKED_BY_THE_ADOPTION_TEST,
  'resourceAdoption.claim environmentId': CHECKED_BY_THE_ADOPTION_TEST,
  'projectDeletions.deleteFromGoogle confirmProjectId':
    'No id of a row: the project ID typed to confirm. It is compared with the project found through `targetId`, which the walk decides.',
  'projectDeletions.findDeleted targetId': ONLY_A_DELETED_PROJECT,
  'projectDeletions.notePurged targetId': ONLY_A_DELETED_PROJECT,
  'projectDeletions.removeFromList targetId': ONLY_A_DELETED_PROJECT,
};

/**
 * Stores that do not leave out a hidden project by themselves yet, with each id parameter the walk
 * found unchecked or could not decide. They are safe today only through the first layer: every
 * route that calls them takes the id as an address, which the request check refuses before the
 * handler runs (tests/scope-hidden-missing-parity.test.ts walks every route). Each is to get its
 * own check like the stores that are not listed. A name that is listed but sound, or a new
 * parameter that is not sound, fails the test.
 */
const WITHOUT_ITS_OWN_CHECK: Record<string, string[]> = {
  projectApis: [
    'projectApis.list cloudTargetId',
    'projectApis.enable id',
    'projectApis.disable id',
  ],
  cloudAuditsAndTeardown: [
    'cloudAuditsAndTeardown.requestCloudAudit cloudTargetId',
    'cloudAuditsAndTeardown.listCloudAudits cloudTargetId',
    'cloudAuditsAndTeardown.getCloudAudit auditId',
    'cloudAuditsAndTeardown.requestTeardown environmentId',
    'cloudAuditsAndTeardown.confirmTeardown teardownId',
    'cloudAuditsAndTeardown.listTeardowns environmentId',
    'cloudAuditsAndTeardown.getTeardown teardownId',
    'cloudAuditsAndTeardown.reconcileEnvironmentTeardown teardownId',
  ],
  billing: [
    'billing.get id',
    'billing.clearConfig id',
    'billing.refresh id',
    'billing.saveConfig id',
  ],
  databaseMetrics: [
    'databaseMetrics.read databaseId',
  ],
  deployments: [
    'deployments.candidateHealthTarget deploymentId',
    'deployments.checkCandidateHealth deploymentId',
    'deployments.getRollbackTarget id',
    'deployments.getDeployment id',
    'deployments.listProtectionNames environmentId',
    'deployments.listSources environmentId',
    'deployments.listMigrationJobs environmentId',
    'deployments.listDeployments environmentId',
    'deployments.configureGitSource managedResourceId',
    'deployments.configureGitSource environmentId',
    'deployments.recoverRollout managedResourceId',
    'deployments.recoverRollout deploymentId',
    'deployments.recoverRollout environmentId',
    'deployments.recoverServiceRollout managedResourceId',
    'deployments.recoverServiceRollout deploymentId',
    'deployments.recoverServiceRollout environmentId',
    'deployments.recoverBuild managedResourceId',
    'deployments.recoverBuild deploymentId',
    'deployments.recoverBuild buildId',
    'deployments.recoverBuild environmentId',
    'deployments.recoverMigration managedResourceId',
    'deployments.recoverMigration deploymentId',
    'deployments.recoverMigration environmentId',
    'deployments.listProtectionNames managedResourceId',
    'deployments.listSources managedResourceId',
    'deployments.listDeployments beforeId',
  ],
  driftReview: [
    'driftReview.readSchedule cloudTargetId',
    'driftReview.updateSchedule cloudTargetId',
    'driftReview.listItems cloudTargetId',
    'driftReview.transitionItem id',
  ],
  externalResourceDeletion: [
    'externalResourceDeletion.preview id',
    'externalResourceDeletion.request id',
  ],
  externalResources: [
    'externalResources.requestDiscovery cloudTargetId',
    'externalResources.readArchitecture cloudTargetId',
    'externalResources.listForCloudTarget cloudTargetId',
    'externalResources.getById resourceId',
    'externalResources.observe resourceId',
    'externalResources.attemptStructuralMutation resourceId',
  ],
  githubAppInstallations: [
    'githubAppInstallations.requireEnvironment environmentId',
    'githubAppInstallations.requireService serviceId',
    'githubAppInstallations.requireInstallation installationId',
  ],
  iam: [
    'iam.get id',
    'iam.check id',
    'iam.mutateBinding id',
    'iam.mutateMemberAccess id',
    'iam.createServiceAccount id',
    'iam.setServiceAccountState id',
  ],
  managedResources: [
    'managedResources.upsertResource environmentId',
    'managedResources.releasePreparedCutoverChange changeId',
    'managedResources.removeService environmentId',
    'managedResources.removeResource environmentId',
    'managedResources.listForEnvironment environmentId',
    'managedResources.listChangesForEnvironment environmentId',
    'managedResources.getChange changeId',
    'managedResources.confirmChange changeId',
    'managedResources.previewBlueprint environmentId',
    'managedResources.launchBlueprint environmentId',
    'managedResources.releasePreparedCutoverChange adminMutationId',
    'managedResources.createServiceFromGitHub environmentId',
    'managedResources.upsertService environmentId',
    'managedResources.removeService serviceId',
    'managedResources.reconcileChange changeId',
  ],
  getStateLocations: [
    'getStateLocations.get targetId',
    'getStateLocations.requestMove targetId',
  ],
  getExternalResourceDeletion: [
    'getExternalResourceDeletion.preview resourceId',
    'getExternalResourceDeletion.request resourceId',
  ],
  day2Operations: [
    'day2Operations.confirmOperation operationId',
    'day2Operations.cancelPendingTrafficOperation resourceId',
    'day2Operations.getServiceTrafficControl resourceId',
    'day2Operations.setExternalServiceWritesEnabled externalResourceId',
    'day2Operations.resumeServiceAutoPromotion resourceId',
    'day2Operations.getOperation operationId',
    'day2Operations.triggerJobRun _resourceId',
    'day2Operations.triggerDatabaseBackup resourceId',
    'day2Operations.requestDatabaseBackupDelete resourceId',
    'day2Operations.requestDatabaseOperation resourceId',
    'day2Operations.listDatabaseBackups resourceId',
    'day2Operations.listLiveDatabaseBackups resourceId',
    'day2Operations.requestDatabaseRestore targetEnvironmentId',
    'day2Operations.requestDatabaseRestore targetDatabaseId',
    'day2Operations.requestDatabaseClone sourceDatabaseId',
    'day2Operations.requestDatabaseClone targetEnvironmentId',
    'day2Operations.cancelPendingTrafficOperation operationId',
    'day2Operations.resolveUnknownTrafficOperation operationId',
    'day2Operations.requestCandidateHealthTag resourceId',
    'day2Operations.requestCandidateHealthTag deploymentId',
    'day2Operations.requestServiceTrafficUpdate resourceId',
    'day2Operations.requestServiceRollback resourceId',
    'day2Operations.triggerExternalRevisionRollback externalResourceId',
    'day2Operations.rotateExternalSecret externalResourceId',
  ],
  serviceDomains: [
    'serviceDomains.list id',
    'serviceDomains.create id',
    'serviceDomains.delete id',
  ],
  stateLocations: [
    'stateLocations.get targetId',
    'stateLocations.requestMove targetId',
  ],
  retainedDatabaseBackups: [
    'retainedDatabaseBackups.list cloudTargetId',
    'retainedDatabaseBackups.delete cloudTargetId',
    'retainedDatabaseBackups.delete backupId',
  ],
  admitExternalBucketDelete: [
    'admitExternalBucketDelete id',
  ],
};

/** Values for parameters that are no ids, by name: enough for a function to get as far as reading its row. */
const otherValues = (): Record<string, unknown> => ({
  input: { name: 'walked-name', protectionTier: 'standard', cloudTargetId: visible.rows.cloud_targets },
  value: 'protected',
  body: { name: 'walked' },
  raw: {},
  query: new URLSearchParams(),
  executionName: 'walked-execution',
  google: 'NOT_VISIBLE',
});

/** The same for one function, where its input has a shape of its own. */
const INPUTS: Record<string, Record<string, unknown>> = {
  'managedExtras.upsertBucket': { input: { name: 'walked-bucket' } },
  'managedExtras.upsertJob': { input: { name: 'walked-job', image: 'europe-west1-docker.pkg.dev/example/walked/job:1' } },
  'managedExtras.upsertDatabase': { input: { name: 'walked-database' } },
  'managedExtras.upsertSecret': { input: { name: 'walked-secret' } },
  'databaseAdministration.reconcileMutation': { body: {} },
  'databaseAdministration.createUser': { body: { name: 'walked', password: 'A-walked-password-of-some-length-1!' } },
  'databaseAdministration.rotatePassword': { body: { name: 'walked', password: 'A-walked-password-of-some-length-1!' } },
  'jobs.cancel': { raw: { expectedExecutionUid: 'walked-uid' } },
  'jobs.schedule': { raw: { action: 'pause' } },
};

/** The check itself, and what it is built from: they answer whether a row is hidden, which is the point. */
const THE_CHECK_ITSELF = new Set(['isHiddenFrom', 'hiddenTargetsOf']);

const CHANGE_QUEUE = 'Its `scope` is not an account: it is the project or Environment a change waits for, with the hidden projects of whoever asked. tests/waiting-for-change.test.ts and tests/scope-project-deletion.test.ts check that a change of a hidden project is not told.';
const INSTALL_ANSWER = 'Takes no id of a row: it acts on every Environment of the projects the account reaches. tests/scope-install-notice-and-activity.test.ts and tests/multiple-installs-take-over.test.ts check what it leaves alone.';

/** Exported functions that take an actor but no id of a stored row, with what they are. */
const TAKE_NO_ID: Record<string, string> = {
  findRunningChange: CHANGE_QUEUE,
  waitingForChange: CHANGE_QUEUE,
  queuedBehindChanges: CHANGE_QUEUE,
  requestTransaction: CHANGE_QUEUE,
  requestedDiscoveryTransaction: CHANGE_QUEUE,
  driftIdentityKey: 'No account and no stored row: it writes the identity of a resource as one text.',
  githubConnectionAccount: 'Reads the Google account out of the actor. It is given no id.',
  takeOverInstall: INSTALL_ANSWER,
  closeTakeOverNotice: INSTALL_ANSWER,
  answerInstallCopy: INSTALL_ANSWER,
};

let database: TestDatabase;
let pool: Pool;
let stop: () => Promise<void>;
let organizationId: string;
let visible: SeededProject;
let hidden: SeededProject;
let restricted: ActorContext;

beforeAll(async () => {
  database = await createTestDatabase();
  vi.stubEnv('DATABASE_URL', database.url);
  vi.stubEnv('SOLDECK_USE_FAKE_CLOUD', 'true');
  const { getRuntime } = await import('../apps/web/src/runtime');
  const runtime = await getRuntime();
  pool = runtime.pool;
  stop = async () => {
    await runtime.boss.stop({ close: true }).catch(() => {});
    await pool.end().catch(() => {});
  };
  organizationId = (await import('../packages/db/src/index')).DEFAULT_ORGANIZATION_ID;
  visible = await seedProject(pool, runtime.boss, organizationId, 'example-walk-seen-0001', 'Seen');
  hidden = await seedProject(pool, runtime.boss, organizationId, 'example-walk-veiled-0001', 'Veiled');
  restricted = { actor: 'you@example.com', googleEmail: 'you@example.com', organizationId, hiddenCloudTargetIds: [hidden.rows.cloud_targets!] };
  // The fixture has one Service of each origin. The stores of buckets, jobs, databases and secrets
  // find only their own kind, so each project gets one of each, provisioned.
  for (const project of [visible, hidden]) {
    for (const kind of ['bucket', 'job', 'database', 'secret']) {
      const name = `${project.rows.cloud_targets!.slice(0, 8)}-${kind}`;
      const { rows: [managed] } = await pool.query<{ id: string }>(`INSERT INTO managed_resources
          (organization_id, environment_id, resource_type, name, spec, applied_spec, status)
        VALUES ($1, $2, $3, $4, '{}'::jsonb, '{}'::jsonb, 'healthy') RETURNING id`, [organizationId, project.rows.environments, kind, `m-${name}`]);
      project.rows[`managed_resources: ${kind}`] = managed!.id;
      if (kind === 'database') {
        // A change of this database, so that one can be found through its database.
        await pool.query(`UPDATE database_admin_mutations SET database_id = $2 WHERE organization_id = $1 AND id = $3`,
          [organizationId, managed!.id, project.rows.database_admin_mutations]);
      }
      if (kind === 'secret') continue;
      const { rows: [external] } = await pool.query<{ id: string }>(`INSERT INTO external_resources
          (organization_id, cloud_target_id, resource_type, native_name, region)
        VALUES ($1, $2, $3, $4, 'europe-west1') RETURNING id`, [organizationId, project.rows.cloud_targets, kind, `x-${name}`]);
      project.rows[`external_resources: ${kind}`] = external!.id;
    }
  }
}, 120_000);

afterAll(async () => {
  await stop?.();
  await database?.drop();
  vi.unstubAllEnvs();
}, 60_000);

/** The names of a function's parameters, read from its source. A destructured one is `{...}`. */
function parametersOf(fn: (...args: never[]) => unknown): string[] {
  const source = fn.toString();
  const open = source.indexOf('(');
  let depth = 0;
  let end = open;
  for (let index = open; index < source.length; index += 1) {
    const character = source[index];
    if (character === '(' || character === '{' || character === '[') depth += 1;
    if (character === ')' || character === '}' || character === ']') depth -= 1;
    if (depth === 0) { end = index; break; }
  }
  const names: string[] = [];
  let current = '';
  depth = 0;
  for (const character of source.slice(open + 1, end)) {
    if (character === '(' || character === '{' || character === '[') depth += 1;
    if (character === ')' || character === '}' || character === ']') depth -= 1;
    if (character === ',' && depth === 0) { names.push(current); current = ''; } else current += character;
  }
  if (current.trim()) names.push(current);
  return names.map(name => name.trim()).map(name => (name.startsWith('{') ? '{...}' : name.replace(/=[\s\S]*$/, '').replace(/^\.\.\./, '').trim()));
}

class ReachedTheCloud extends Error {
  constructor() { super('The walk reaches no cloud.'); }
}

/** A port, a queue, or a bag of dependencies: whatever is called on it fails, so no call leaves the database. */
const noCloud: unknown = new Proxy(function noCloud() {}, {
  get: (_target, property) => (property === 'then' ? undefined : noCloud),
  apply: () => {
    const refused = Promise.reject(new ReachedTheCloud());
    // A store may race this with a timer and never look at it again.
    refused.catch(() => {});
    return refused;
  },
});

const ACTOR_NAMES = new Set(['actor', 'scope', '{...}']);
const takesActor = (names: readonly string[]) => names.some(name => ACTOR_NAMES.has(name));
/** What a function is handed besides the values of a request: the database, the queue, the actor, its ports. */
const isPlumbing = (name: string) => ['pool', 'db', 'client', 'boss', 'enqueue', 'deps', 'dependencies', 'options', 'configured', 'signal'].includes(name)
  || ACTOR_NAMES.has(name) || /port$/i.test(name);

/** The queue: nothing is queued (a store that needs its job queued fails there, after it has read its rows). */
const noQueue: unknown = new Proxy(function noQueue() {}, {
  get: (_target, property) => (property === 'then' ? undefined : noQueue),
  apply: () => Promise.resolve(null),
});

function plumbing(name: string, db: Pool): unknown {
  if (['pool', 'db', 'client'].includes(name)) return db;
  if (name === 'boss' || name === 'enqueue') return noQueue;
  if (ACTOR_NAMES.has(name)) return restricted;
  if (name === 'options' || name === 'configured' || name === 'signal') return undefined;
  return noCloud;
}

/** The tables a parameter's id may name a row of, by the parameter's name. Any other id-like name: every table. */
const TABLES_OF: Record<string, string[]> = {
  environmentId: ['environments'], envId: ['environments'], targetEnvironmentId: ['environments'],
  cloudTargetId: ['cloud_targets'], targetId: ['cloud_targets'],
  applicationId: ['applications'],
  managedResourceId: ['managed_resources'], serviceId: ['managed_resources'],
  externalResourceId: ['external_resources'], externalId: ['external_resources'],
  resourceId: ['managed_resources', 'external_resources'], databaseId: ['managed_resources: database', 'external_resources: database'],
  operationId: ['operations'], deploymentId: ['deployments'], changeId: ['structural_changes'], discoveryId: ['discovery_runs'],
  mutationId: ['database_admin_mutations'], teardownId: ['environment_teardowns'], auditId: ['cloud_audits'],
  deletionId: ['application_deletions'], itemId: ['drift_review_items'],
};
const isIdName = (name: string) => /(?:^id|Id)s?$/.test(name);
/** The rows to try for a parameter: one of each kind of the tables its name stands for. */
const tablesOf = (name: string) => {
  const tables = TABLES_OF[name.replace(/s$/, '')];
  return Object.keys(visible.rows).filter(row => !tables || tables.includes(row) || tables.includes(row.split(':')[0]!));
};

/** How a call ended, as text that can be compared: what it returned, or the error it threw. */
function ending(value: unknown, sent: string): string {
  const seen = new WeakSet<object>();
  const text = JSON.stringify(value, (_key, entry: unknown) => {
    if (typeof entry === 'function') return '[function]';
    if (typeof entry === 'bigint') return String(entry);
    if (entry instanceof Date) return '<time>';
    if (entry && typeof entry === 'object') {
      if (seen.has(entry)) return '[seen]';
      seen.add(entry);
    }
    return entry;
  }) ?? 'undefined';
  return text.replaceAll(sent, '<the id>').replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}(?::?\d{2})?)?/g, '<time>');
}

/**
 * Runs `call` with a pool whose every statement goes through one connection inside a transaction
 * that is rolled back afterwards. A transaction the code opens itself becomes a savepoint, and a
 * statement outside one gets a savepoint of its own, so a failed statement ends the way it would
 * outside a transaction.
 */
async function rolledBack(call: (db: Pool) => unknown, sent: string): Promise<string> {
  const client = await pool.connect();
  let depth = 0;
  let statement = 0;
  // One statement at a time: a store may send several at once, and a savepoint of one must not end another's.
  let last: Promise<unknown> = Promise.resolve();
  const run = (text: unknown, values?: unknown): Promise<unknown> => {
    const next = last.then(() => one(text, values));
    last = next.catch(() => {});
    return next;
  };
  const one = async (text: unknown, values?: unknown): Promise<unknown> => {
    const sql = typeof text === 'string' ? text : (text as { text?: string })?.text ?? '';
    const word = sql.trim().replace(/;\s*$/, '').toUpperCase();
    if (/^(BEGIN|START TRANSACTION)\b/.test(word)) { depth += 1; return client.query(`SAVEPOINT walk_${depth}`); }
    if (/^(COMMIT|END)\b/.test(word)) {
      if (depth === 0) return { rows: [], rowCount: 0 };
      depth -= 1;
      return client.query(`RELEASE SAVEPOINT walk_${depth + 1}`);
    }
    if (/^ROLLBACK\b(?!\s+TO\b)/.test(word)) {
      if (depth === 0) return { rows: [], rowCount: 0 };
      depth -= 1;
      await client.query(`ROLLBACK TO SAVEPOINT walk_${depth + 1}`);
      return client.query(`RELEASE SAVEPOINT walk_${depth + 1}`);
    }
    if (depth > 0) return client.query(text as string, values as unknown[]);
    statement += 1;
    const name = `one_${statement}`;
    await client.query(`SAVEPOINT ${name}`);
    try {
      const result = await client.query(text as string, values as unknown[]);
      await client.query(`RELEASE SAVEPOINT ${name}`);
      return result;
    } catch (error) {
      await client.query(`ROLLBACK TO SAVEPOINT ${name}`).catch(() => {});
      throw error;
    }
  };
  const inside = { query: run, release() {}, on() { return inside; }, off() { return inside; }, once() { return inside; }, removeListener() { return inside; } };
  const db = { query: run, connect: async () => inside as unknown as PoolClient, on() { return db; }, end: async () => {} } as unknown as Pool;
  await client.query('BEGIN');
  try {
    const timeout = new Promise<never>((_resolve, reject) => { setTimeout(() => reject(new Error('The call did not end within ten seconds.')), 10_000).unref(); });
    try {
      return `returned ${ending(await Promise.race([Promise.resolve().then(() => call(db)), timeout]), sent)}`;
    } catch (error) {
      const failure = error as Error & { status?: unknown; code?: unknown };
      return `threw ${failure?.constructor?.name ?? 'Error'} ${String(failure?.status ?? '')} ${ending(failure?.message ?? String(error), sent)}`;
    }
  } finally {
    await client.query('ROLLBACK').catch(() => {});
    client.release();
  }
}

interface Walked {
  /** `store.method parameter`, or `function parameter` for one called directly. */
  name: string;
  /** Calls the function with `id` for the parameter and rows the account reaches for every other id. */
  call: (db: Pool, id: string, origin: string) => unknown;
  tables: string[];
  origins: string[];
}

/** A value for a parameter that is not the one being tried. */
function otherValue(name: string, label: string): unknown {
  if (isIdName(name)) return /s$/.test(name) ? [visible.rows[tablesOf(name)[0]!]] : visible.rows[tablesOf(name)[0]!];
  return (INPUTS[label] ?? {})[name] ?? otherValues()[name];
}

/** Every id parameter of one function, as something that can be called with an id. */
function walksOf(label: string, names: readonly string[], invoke: (db: Pool, args: unknown[]) => unknown): Walked[] {
  const hasOrigin = names.some(name => name === 'origin' || name === 'ownership');
  return names.filter(name => !isPlumbing(name) && isIdName(name)).map(name => ({
    name: `${label} ${name}`,
    tables: tablesOf(name),
    origins: hasOrigin ? ['managed', 'external'] : [''],
    call: (db, id, origin) => invoke(db, names.map(other => {
      if (isPlumbing(other)) return plumbing(other, db);
      if (other === name) return /s$/.test(name) ? [id] : id;
      if (other === 'origin' || other === 'ownership') return origin;
      return otherValue(other, label);
    })),
  }));
}

describe('every store function that is given an id on behalf of an account', () => {
  test('ends for a row the account cannot reach exactly as for an id that names nothing', async () => {
    const walked: Walked[] = [];
    const noId: string[] = [];
    const seenFunctions = new Set<unknown>();
    for (const [file, load] of Object.entries(modules).sort(([a], [b]) => a.localeCompare(b))) {
      const exported = await load();
      for (const [exportName, value] of Object.entries(exported)) {
        if (typeof value !== 'function' || seenFunctions.has(value) || /^class\s/.test(value.toString()) || THE_CHECK_ITSELF.has(exportName)) continue;
        seenFunctions.add(value);
        const fn = value as (...args: unknown[]) => unknown;
        const names = parametersOf(fn);
        if (!takesActor(names)) continue;
        if (names.some(name => !isPlumbing(name) && isIdName(name))) {
          // Called directly with the ids of a request.
          walked.push(...walksOf(exportName, names, (db, args) => fn(...args)));
          continue;
        }
        // A store: every one of its methods. Building one reads nothing, so it is built here with
        // no database at all; a function that is no store fails or answers with a promise.
        const build = (db: unknown) => fn(...names.map(name => (isPlumbing(name) ? plumbing(name, db as Pool) : undefined)));
        let store: Record<string, unknown> | null = null;
        try { store = build(noCloud) as Record<string, unknown> | null; } catch { store = null; }
        if (store && typeof (store as { then?: unknown }).then === 'function') { (store as unknown as Promise<unknown>).catch(() => {}); store = null; }
        if (!store || typeof store !== 'object') { noId.push(exportName); continue; }
        let methods = 0;
        for (const [methodName, method] of Object.entries(store)) {
          if (typeof method !== 'function') continue;
          const walks = walksOf(`${exportName}.${methodName}`, parametersOf(method as () => unknown).map(name => (name === '{...}' ? 'input' : name)),
            (db, args) => (build(db) as Record<string, (...rest: unknown[]) => unknown>)[methodName]!(...args));
          walked.push(...walks);
          methods += walks.length;
        }
        if (!methods) noId.push(exportName);
        expect(file).toContain('packages/db/src');
      }
    }
    expect(walked.length).toBeGreaterThan(150);

    const differences: Array<{ name: string; text: string }> = [];
    const learnedNothing: string[] = [];
    const marks = marksOf(hidden);
    for (const walk of walked) {
      let learned = false;
      let lastForNothing = '';
      for (const origin of walk.origins) {
        const nothing = randomUUID();
        const forNothing = await rolledBack(db => walk.call(db, nothing, origin), nothing);
        lastForNothing = forNothing;
        for (const table of walk.tables) {
          const hiddenId = hidden.rows[table];
          if (!hiddenId) continue;
          const forHidden = await rolledBack(db => walk.call(db, hiddenId, origin), hiddenId);
          const what = `${walk.name}${origin ? ` (${origin})` : ''}: a hidden row of ${table}`;
          if (forHidden !== forNothing) differences.push({ name: walk.name, text: `${what} ended "${forHidden.slice(0, 200)}", an id that names nothing "${forNothing.slice(0, 200)}"` });
          const shown = marks.filter(mark => forHidden.includes(mark));
          if (shown.length) differences.push({ name: walk.name, text: `${what} shows ${shown.join(', ')}` });
          if (!learned) {
            const visibleId = visible.rows[table];
            if (visibleId) learned = await rolledBack(db => walk.call(db, visibleId, origin), visibleId) !== forNothing;
          }
        }
      }
      if (!learned) { learnedNothing.push(walk.name); console.log(`[undecided] ${walk.name}: ${lastForNothing.slice(0, 160)}`); }
    }
    const unchecked = new Set(Object.values(WITHOUT_ITS_OWN_CHECK).flat());
    const differing = new Set(differences.map(difference => difference.name));
    console.log(`[walk] ${walked.length} id parameters; differing ${differing.size}; learned nothing about ${learnedNothing.length}`);
    console.log(`[walk] differing: ${JSON.stringify([...differing])}`);
    console.log(`[walk] learned nothing: ${JSON.stringify(learnedNothing)}`);
    console.log(`[walk] take no id: ${JSON.stringify(noId)}`);
    expect(differences.filter(difference => !unchecked.has(difference.name)).map(difference => difference.text)).toEqual([]);
    expect(learnedNothing.filter(name => !Object.hasOwn(NOT_DECIDED_BY_THE_WALK, name) && !unchecked.has(name)), 'the walk learned nothing about these: list each in NOT_DECIDED_BY_THE_WALK with the reason it needs no check here, or the test that checks it').toEqual([]);
    expect(Object.keys(NOT_DECIDED_BY_THE_WALK).filter(name => !learnedNothing.includes(name)), 'listed, but the walk decides these now (or there is no such function)').toEqual([]);
    expect([...unchecked].filter(name => !differing.has(name) && !learnedNothing.includes(name)), 'listed as without its own check, but sound now (or there is no such function): take it off the list').toEqual([]);
    expect([...unchecked].filter(name => Object.hasOwn(NOT_DECIDED_BY_THE_WALK, name))).toEqual([]);
    expect(noId.sort()).toEqual(Object.keys(TAKE_NO_ID).sort());
    for (const reason of [...Object.values(NOT_DECIDED_BY_THE_WALK), ...Object.values(TAKE_NO_ID)]) expect(reason.length).toBeGreaterThan(15);
  }, 1_800_000);
});
