import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { PgBoss } from 'pg-boss';
import type { ActorContext } from '../../core/src/actor';
import { CloudTargetConflict } from '../../core/src/index';
import type { AccountAccessPort } from '../../core/src/gcp-permissions';
import {
  isProjectCreationRefused, PROJECT_ID_OWNED_MESSAGE, PROJECT_ID_TAKEN_MESSAGE, soldeckNameForNewProject,
  type CreatedProjectLookup, type ProjectCreationField, type ProjectCreationPort, type ProjectCreationRefusalKind, type ProjectCreationRequest,
} from '../../core/src/project-creation';
import { isSignInRequiredError } from '../../../apps/worker/src/gcp-user-credentials';
import { resolveProjectAccess, upsertProjectAccess } from './account-access';
import { putBackJobs } from './background-work';
import { CloudTargetUnreachable } from './index';

/*
 * "Create project" (docs/projects.md): the record of each creation and the worker that carries it.
 *
 * The web request checks the form, writes one `project_creations` row and queues a job, all in one
 * transaction, and answers at once. Everything that asks Google happens here, in the worker, as
 * the account that asked:
 *
 * 1. Create: Resource Manager `projects.create`, with the label `soldeck-creation=<row id>`, then
 *    wait for Google's operation to finish.
 * 2. Link the billing account, when one was chosen.
 * 3. Add the project to Soldeck: the same registration as choosing an existing project (Google is
 *    asked first whether it shows the project, the default environment is made, the read-only
 *    check is queued), then what the account can do in the new project is read.
 *
 * After each step the row says what is known, so a worker that stops at any point resumes where it
 * was. Before the first create request is sent `google_requested_at` is saved (and never changed
 * after); a worker that resumes with that set and no answer saved first looks for the project by its
 * ID and label, so Google is never asked to create it a second time when it already has it.
 *
 * A creation runs only as the account that asked: the signed-in account is checked again right
 * before every call to Google. Otherwise it waits, like other queued work, with limits:
 * - one that has not asked Google within 24 hours of the click ends "not started, nothing was
 *   created" without asking Google; until Google is asked, the account that asked can cancel it;
 * - one that asked Google and whose account stays away for 24 hours ends with what is known.
 * Google's own slowness and failed reads are waited for up to 30 minutes, counted from the first
 * request to Google, with longer waits between tries; then the creation ends "unknown". Every
 * creation ends `succeeded` or `failed` with a plain sentence, and one Activity entry
 * (`project_created`). Each creation has one queued job, put back while it waits.
 */

/** The Audit Log action of "Create project". One entry per creation, written when it ends. */
export const PROJECT_CREATED_ACTION = 'project_created';
export const PROJECT_CREATION_QUEUE = 'project-creation';
/** pg-boss, for callers that have no direct dependency on it. */
export type ProjectCreationQueue = PgBoss;

/**
 * - `succeeded`: the project exists, and billing is linked when a billing account was chosen.
 * - `partial`: the project exists, but the billing account was not linked.
 * - `refused`: Google refused to create the project.
 * - `unknown`: Google did not say (or not in time) whether it created the project.
 * - `failed`: Soldeck could not ask Google; nothing was created.
 * - `cancelled`: the account that asked cancelled it before Google was asked; nothing was created.
 */
export type ProjectCreationOutcome = 'succeeded' | 'partial' | 'refused' | 'unknown' | 'failed' | 'cancelled';

export interface ProjectCreationAudit {
  organizationId: string;
  /** The signed-in Google account. */
  actor: string;
  outcome: ProjectCreationOutcome;
  /** The new Cloud Target, when the project was created and added to Soldeck. */
  cloudTargetId: string | null;
  projectId: string;
  /** The display name the user chose. */
  name: string;
  /** `organizations/…`, `folders/…`, or null for "No organisation". */
  parent: string | null;
  /** The billing account the user chose (`billingAccounts/…`), or null. */
  billingAccount: string | null;
  billingLinked: boolean;
  /** Google's reason, in plain words, for a refusal or a billing link that was not made. */
  reason: string | null;
}

/**
 * Records one "Create project" in the Audit Log. Only what is needed is kept: the IDs and names the
 * user chose, and Google's reason when it said no. Nothing else Google returned is stored.
 */
export async function recordProjectCreation(db: Pick<Pool | PoolClient, 'query'>, entry: ProjectCreationAudit): Promise<void> {
  const details = {
    projectId: entry.projectId,
    name: entry.name,
    parent: entry.parent,
    billingAccount: entry.billingAccount,
    billingLinked: entry.billingLinked,
    ...(entry.reason ? { reason: entry.reason } : {}),
    startedBy: { kind: 'operator', name: entry.actor },
  };
  await db.query(
    `INSERT INTO audit_log (organization_id, cloud_target_id, actor, action, outcome, details)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [entry.organizationId, entry.cloudTargetId, entry.actor, PROJECT_CREATED_ACTION, entry.outcome, details],
  );
}

/* ------------------------------------------------------------------------------------------------
 * The record
 * --------------------------------------------------------------------------------------------- */

/** A finished creation is still answered as "the latest creation" for this long. */
export const RECENT_CREATION_MS = 15 * 60_000;

export const NEW_PROJECT_ACCESS_PENDING =
  'Google is still setting up this new project. Soldeck will check what your account can do again in a minute.';
export const WAITING_FOR_WORKER =
  'Waiting for Soldeck\'s background worker to start. It runs with Soldeck; the creation starts as soon as it does.';
export const WAITING_FOR_SIGN_IN =
  'Your Google sign-in on this computer has ended. Sign in to Soldeck again, and the creation carries on by itself.';
export const WAITING_FOR_GOOGLE =
  'Google is taking longer than usual to finish. Soldeck keeps checking; you can close this window.';
export const WAITING_FOR_NEW_PROJECT =
  'Google created the project but does not show it to your account yet. Soldeck tries again in a few seconds.';
export const NOT_ADDED_NOTE = 'The project was created, but Soldeck could not add it. Choose it from the list of projects.';
export const NOT_FINISHED_NOTE =
  'The project was created, but Soldeck could not finish adding it. Choose it from the list of projects.';
export const BILLING_NOT_LINKED_BY_SOLDECK =
  'Soldeck could not link the billing account. Link it to the project in the Google Cloud console under Billing.';
export const UNKNOWN_OUTCOME_MESSAGE =
  'Soldeck could not finish creating the project. Check your project list before you try again.';
export const NOT_STARTED_MESSAGE =
  'Soldeck could not start creating the project. Nothing was created in Google Cloud. Try again.';
/** How long a creation may wait before Google is first asked. After that it ends without asking Google. */
export const NOT_STARTED_LIMIT_MS = 24 * 60 * 60_000;
export const NOT_STARTED_IN_TIME_MESSAGE =
  'Soldeck did not start creating the project within 24 hours, so it dropped the request. Nothing was created in Google Cloud. Try again if you still want the project.';
export const CANCELLED_MESSAGE = 'You cancelled the creation before Soldeck asked Google. Nothing was created in Google Cloud.';
/**
 * Saved as `waiting` after Google said the ID is in use for a creation that asked before. It also
 * tells the next step not to send the create request again, only to look for the project.
 */
export const WAITING_FOR_ID_CHECK =
  'Google says this project ID is in use. Soldeck is checking whether it is the project it asked for; Google can take a few minutes to show a new project.';
export const WAITING_FOR_GOOGLE_READ =
  'Soldeck cannot reach Google Cloud right now. It keeps trying, with longer waits in between; you can close this window.';
export const GOOGLE_UNREACHABLE_MESSAGE =
  'Soldeck could not reach Google Cloud for 30 minutes to find out whether the project was created. Check your project list before you try again.';
export const ID_IN_USE_UNKNOWN_MESSAGE =
  'Google says this project ID is in use, but did not show Soldeck the project it asked for within 30 minutes. Check your project list: if the project is not there, the ID is taken, so try another one.';
export const PROJECT_BEING_DELETED_NOTE =
  'Google created the project, but it is being deleted (it was deleted in Google Cloud), so Soldeck did not add it.';

export type ProjectCreationStep = 'queued' | 'creating' | 'linking_billing' | 'adding';

export interface ProjectCreationError {
  message: string;
  /**
   * Google's refusal kind, `unknown` (Soldeck does not know whether the project exists), `failed`
   * (nothing was created) or `cancelled` (the account cancelled it before Google was asked).
   */
  kind: ProjectCreationRefusalKind | 'unknown' | 'failed' | 'cancelled';
  field: ProjectCreationField | null;
}

/** One creation, as the browser sees it. */
export interface ProjectCreationRun {
  id: string;
  projectId: string;
  displayName: string;
  parent: string | null;
  /** The organisation's or folder's name, or "No organisation". */
  parentName: string;
  billingAccount: string | null;
  billingAccountName: string | null;
  status: 'running' | 'succeeded' | 'failed';
  step: ProjectCreationStep;
  /** `none`: no billing account was chosen. `pending`: not linked yet. */
  billing: 'none' | 'pending' | 'linked' | 'not_linked';
  /** Google's reason when the billing account could not be linked. */
  billingReason: string | null;
  error: ProjectCreationError | null;
  /** What exists in Google Cloud: the project, no project, or Soldeck does not know. */
  project: 'created' | 'not_created' | 'unknown';
  /** The new Cloud Target, once the project was added to Soldeck. */
  cloudTargetId: string | null;
  /** Something the user should know about a creation that succeeded. */
  note: string | null;
  /** Why a running creation is waiting, in a plain sentence. */
  waiting: string | null;
  /** True while Google has not been asked yet: the account that asked can still cancel it. */
  cancellable: boolean;
  startedAt: string;
  finishedAt: string | null;
}

interface CreationRow {
  organizationId: string;
  id: string;
  account: string;
  projectId: string;
  displayName: string;
  parent: string | null;
  parentName: string;
  billingAccount: string | null;
  billingAccountName: string | null;
  defaultRegion: string;
  status: ProjectCreationRun['status'];
  step: ProjectCreationStep;
  googleRequestedAt: Date | null;
  operationName: string | null;
  projectCreatedAt: Date | null;
  billing: ProjectCreationRun['billing'];
  billingReason: string | null;
  error: ProjectCreationError | null;
  note: string | null;
  waiting: string | null;
  createdAt: Date;
  finishedAt: Date | null;
  cloudTargetId: string | null;
}

const rowColumns = `c.organization_id AS "organizationId", c.id, c.account, c.project_id AS "projectId",
  c.display_name AS "displayName", c.parent, c.parent_name AS "parentName", c.billing_account AS "billingAccount",
  c.billing_account_name AS "billingAccountName", c.default_region AS "defaultRegion", c.status, c.step,
  c.google_requested_at AS "googleRequestedAt", c.operation_name AS "operationName",
  c.project_created_at AS "projectCreatedAt", c.billing, c.billing_reason AS "billingReason", c.error, c.note,
  c.waiting, c.created_at AS "createdAt", c.finished_at AS "finishedAt",
  CASE WHEN c.project_created_at IS NULL THEN NULL ELSE (SELECT t.id FROM cloud_targets t
    WHERE t.organization_id = c.organization_id AND t.project_id = c.project_id AND t.disconnected_at IS NULL LIMIT 1)
  END AS "cloudTargetId"`;

function normalizeAccount(account: string | null | undefined): string {
  return (account ?? '').trim().toLowerCase();
}

function toRun(row: CreationRow): ProjectCreationRun {
  const unknown = row.error?.kind === 'unknown' || row.error?.kind === 'timeout' || row.error?.kind === 'unavailable';
  return {
    id: row.id,
    projectId: row.projectId,
    displayName: row.displayName,
    parent: row.parent,
    parentName: row.parentName,
    billingAccount: row.billingAccount,
    billingAccountName: row.billingAccountName,
    status: row.status,
    step: row.step,
    billing: row.billing,
    billingReason: row.billingReason,
    error: row.error,
    project: row.projectCreatedAt ? 'created' : row.status === 'failed' && !unknown ? 'not_created'
      : row.status === 'failed' || row.googleRequestedAt ? 'unknown' : 'not_created',
    cloudTargetId: row.cloudTargetId,
    note: row.note,
    waiting: row.waiting ?? (row.step === 'queued' && row.status === 'running' ? WAITING_FOR_WORKER : null),
    cancellable: row.status === 'running' && !row.googleRequestedAt,
    startedAt: row.createdAt.toISOString(),
    finishedAt: row.finishedAt?.toISOString() ?? null,
  };
}

/** What the account may not see: stored projects it cannot reach (docs/adr/0006). */
export interface CreationVisibility {
  hiddenCloudTargetIds?: readonly string[];
  hiddenProjectIds?: readonly string[];
}

function isHidden(row: CreationRow, hidden: CreationVisibility): boolean {
  if (row.cloudTargetId && hidden.hiddenCloudTargetIds?.some(id => id.toLowerCase() === row.cloudTargetId!.toLowerCase())) return true;
  return Boolean(hidden.hiddenProjectIds?.includes(row.projectId));
}

export interface ProjectCreationJob {
  organizationId: string;
  creationId: string;
}

export async function ensureProjectCreationQueue(boss: PgBoss): Promise<void> {
  // A step that dies with its worker is picked up again; the row itself is the durable record.
  const options = { expireInSeconds: 900, retryLimit: 50, retryDelay: 15 };
  await boss.createQueue(PROJECT_CREATION_QUEUE, options);
  if (typeof boss.updateQueue === 'function') await boss.updateQueue(PROJECT_CREATION_QUEUE, options);
}

async function enqueue(boss: PgBoss, job: ProjectCreationJob, client?: PoolClient) {
  const id = await boss.send(PROJECT_CREATION_QUEUE, job, {
    ...(client ? { db: { executeSql: (sql: string, values?: unknown[]) => client.query(sql, values) } } : {}),
  });
  if (!id) throw new Error('The project creation could not be queued.');
}

/**
 * Creations that are running but have no job waiting or running: their job was lost (a database
 * restored from a backup, a queue cleared). Each creation has one job for its whole life, put back
 * while it waits, so a restart adds a job only where there is none.
 */
async function creationsWithoutJob(pool: Pool): Promise<ProjectCreationJob[]> {
  const { rows } = await pool.query<ProjectCreationJob>(`SELECT c.organization_id AS "organizationId", c.id AS "creationId"
    FROM project_creations c
    WHERE c.status = 'running' AND NOT EXISTS (SELECT 1 FROM pgboss.job j
      WHERE j.name = $1 AND j.state IN ('created', 'retry', 'active')
        AND j.data->>'creationId' = c.id::text AND j.data->>'organizationId' = c.organization_id::text)`,
  [PROJECT_CREATION_QUEUE]);
  return rows;
}

export interface ProjectCreationInput extends ProjectCreationRequest {
  parentName: string;
  billingAccountName: string | null;
}

export class ProjectCreationBusy extends Error {
  readonly status = 409;
  readonly code = 'project_creation_running';
  constructor() {
    super('A creation of a project with this ID is already running. Wait for it to finish.');
    this.name = 'ProjectCreationBusy';
  }
}

/**
 * Records a creation and queues the worker, in one transaction. When the same account is already
 * creating (or has just created) a project with this ID, that creation is answered instead and
 * nothing is queued: a double click, a repeated request or a second tab never asks Google twice.
 */
export async function requestProjectCreation(pool: Pool, boss: PgBoss, scope: { organizationId: string; account: string },
  input: ProjectCreationInput, hidden: CreationVisibility = {}): Promise<{ run: ProjectCreationRun; started: boolean }> {
  const account = normalizeAccount(scope.account);
  // The web app may start before the worker has created the queue.
  await ensureProjectCreationQueue(boss);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`project-creation\n${scope.organizationId}\n${account}\n${input.projectId}`]);
    const { rows: [existing] } = await client.query<CreationRow>(`SELECT ${rowColumns} FROM project_creations c
      WHERE c.organization_id = $1 AND c.account = $2 AND c.project_id = $3
        AND (c.status = 'running' OR (c.status = 'succeeded' AND c.finished_at > clock_timestamp() - make_interval(secs => $4)))
      ORDER BY c.created_at DESC LIMIT 1`, [scope.organizationId, account, input.projectId, RECENT_CREATION_MS / 1000]);
    if (existing) {
      if (!isHidden(existing, hidden)) {
        await client.query('COMMIT');
        return { run: toRun(existing), started: false };
      }
      if (existing.status === 'running') throw new ProjectCreationBusy();
    }
    const { rows: [inserted] } = await client.query<{ id: string }>(`INSERT INTO project_creations
      (organization_id, account, project_id, display_name, parent, parent_name, billing_account, billing_account_name,
       default_region, status, step, billing)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'running', 'queued', $10) RETURNING id`,
    [scope.organizationId, account, input.projectId, input.displayName, input.parent, input.parentName,
      input.billingAccount, input.billingAccount ? input.billingAccountName ?? input.billingAccount : null,
      input.defaultRegion, input.billingAccount ? 'pending' : 'none']);
    await enqueue(boss, { organizationId: scope.organizationId, creationId: inserted!.id }, client);
    const { rows: [row] } = await client.query<CreationRow>(`SELECT ${rowColumns} FROM project_creations c
      WHERE c.organization_id = $1 AND c.id = $2`, [scope.organizationId, inserted!.id]);
    await client.query('COMMIT');
    return { run: toRun(row!), started: true };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * The account's creation `id`, or else its running creation, else its latest one that finished in
 * the last 15 minutes. Read-only. Creations of projects the account cannot reach are left out.
 */
export async function readProjectCreation(pool: Pool, scope: { organizationId: string; account: string },
  options: { id?: string | null; now?: number } & CreationVisibility = {}): Promise<ProjectCreationRun | null> {
  const account = normalizeAccount(scope.account);
  const visible = (rows: CreationRow[]) => rows.filter(row => !isHidden(row, options));
  if (options.id) {
    const { rows } = await pool.query<CreationRow>(`SELECT ${rowColumns} FROM project_creations c
      WHERE c.organization_id = $1 AND c.account = $2 AND c.id = $3`, [scope.organizationId, account, options.id]);
    const [row] = visible(rows);
    return row ? toRun(row) : null;
  }
  const since = new Date((options.now ?? Date.now()) - RECENT_CREATION_MS);
  const { rows } = await pool.query<CreationRow>(`SELECT ${rowColumns} FROM project_creations c
    WHERE c.organization_id = $1 AND c.account = $2 AND (c.status = 'running' OR c.finished_at > $3)
    ORDER BY (c.status = 'running') DESC, coalesce(c.finished_at, c.created_at) DESC LIMIT 20`,
  [scope.organizationId, account, since]);
  const [row] = visible(rows);
  return row ? toRun(row) : null;
}

/** The account's creations that succeeded in the last 15 minutes, newest first. Read-only. */
export async function recentCreations(pool: Pool, scope: { organizationId: string; account: string },
  hidden: CreationVisibility = {}, now = Date.now()): Promise<ProjectCreationRun[]> {
  const { rows } = await pool.query<CreationRow>(`SELECT ${rowColumns} FROM project_creations c
    WHERE c.organization_id = $1 AND c.account = $2 AND c.status = 'succeeded' AND c.finished_at > $3
    ORDER BY c.finished_at DESC LIMIT 20`,
  [scope.organizationId, normalizeAccount(scope.account), new Date(now - RECENT_CREATION_MS)]);
  return rows.filter(row => !isHidden(row, hidden)).map(toRun);
}

export class ProjectCreationNotCancellable extends Error {
  readonly status = 409;
  readonly code = 'project_creation_not_cancellable';
  constructor(message: string) {
    super(message);
    this.name = 'ProjectCreationNotCancellable';
  }
}

/**
 * Cancels the account's creation `id` while Soldeck has not asked Google yet: it ends "cancelled,
 * nothing was created" with its Activity entry, and the worker never asks Google for it. Null when
 * the account has no such creation (or may not see it). Once Google was asked (or the creation
 * ended) it cannot be cancelled: `ProjectCreationNotCancellable`.
 *
 * The row is locked, and the worker saves the time of its first request to Google (only while the
 * creation is running) before it sends it, so a cancel and a first request never both happen.
 */
export async function cancelProjectCreation(pool: Pool, scope: { organizationId: string; account: string }, id: string,
  hidden: CreationVisibility = {}): Promise<ProjectCreationRun | null> {
  const account = normalizeAccount(scope.account);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [row] } = await client.query<CreationRow>(`SELECT ${rowColumns} FROM project_creations c
      WHERE c.organization_id = $1 AND c.account = $2 AND c.id = $3 FOR UPDATE`, [scope.organizationId, account, id]);
    if (!row || isHidden(row, hidden)) {
      await client.query('COMMIT');
      return null;
    }
    if (row.status !== 'running') throw new ProjectCreationNotCancellable('This creation has already ended.');
    if (row.googleRequestedAt) {
      throw new ProjectCreationNotCancellable(
        'Soldeck has already asked Google to create this project, so it can no longer be cancelled. Wait for it to finish.');
    }
    const cancelled: ProjectCreationError = { message: CANCELLED_MESSAGE, kind: 'cancelled', field: null };
    const { rows: [ended] } = await client.query<CreationRow>(`UPDATE project_creations c SET status = 'failed', error = $3::jsonb,
        waiting = NULL, finished_at = clock_timestamp(), updated_at = clock_timestamp(),
        worker_lease_token = NULL, worker_lease_expires_at = NULL
      WHERE c.organization_id = $1 AND c.id = $2 RETURNING ${rowColumns}`, [scope.organizationId, id, JSON.stringify(cancelled)]);
    await recordProjectCreation(client, {
      organizationId: scope.organizationId, actor: account, outcome: 'cancelled', cloudTargetId: null, projectId: ended!.projectId,
      name: ended!.displayName, parent: ended!.parent, billingAccount: ended!.billingAccount, billingLinked: false, reason: CANCELLED_MESSAGE,
    });
    await client.query('COMMIT');
    return toRun(ended!);
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/* ------------------------------------------------------------------------------------------------
 * The worker's side
 * --------------------------------------------------------------------------------------------- */

/** The part of the Cloud Targets service a creation uses: the same path as choosing an existing project. */
export interface ProjectCreationTargets {
  /** Asks Google first whether it shows the project (in the worker), stores it and queues its check. */
  register(input: { projectId: string; displayName: string; defaultRegion: string }): Promise<{ id: string }>;
  /** Queues the read-only connection check (nothing while one runs). */
  verify(cloudTargetId: string): Promise<void>;
}

export interface ProjectCreationWorkDependencies {
  pool: Pool;
  creator: ProjectCreationPort;
  accounts: AccountAccessPort;
  /** The Cloud Targets service, as the account that asked. */
  targets: (actor: ActorContext) => Promise<ProjectCreationTargets>;
  /** The Google account Soldeck acts as now (the signed-in one), or null. */
  signedInAccount: () => Promise<string | null>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** How often the new project's access is asked for before Soldeck stops waiting (default 5). */
  accessAttempts?: number;
  /** Wait between two of those attempts (default 2 s). */
  accessRetryDelayMs?: number;
}

/** What one step of a creation came to. `again`: come back after that many seconds. */
export type ProjectCreationStepResult =
  | { outcome: 'settled' }
  | { outcome: 'busy'; again: number }
  | { outcome: 'waiting'; again: number; googleUnreachable?: true };

/**
 * How long Soldeck keeps waiting for Google (an operation, a failed read, a new project to show)
 * before it says so. Counted from the first request to Google (or, for a new project to show, from
 * when Google created it).
 */
const GIVE_UP_MS = 30 * 60_000;
/** Seconds between two looks at Google while it is slow or cannot be reached (doubled while it cannot, up to the maximum). */
const GOOGLE_RETRY_SECONDS = 15;
const MAX_GOOGLE_RETRY_SECONDS = 240;
const LEASE = `interval '4 minutes'`;

class RunEnded extends Error {}

const defaultSleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

type Patch = Partial<{
  step: ProjectCreationStep;
  googleRequestedAt: Date;
  operationName: string | null;
  projectCreatedAt: Date;
  billing: ProjectCreationRun['billing'];
  billingReason: string | null;
  note: string | null;
  waiting: string | null;
}>;

const PATCH_COLUMNS: Record<keyof Patch, string> = {
  step: 'step', googleRequestedAt: 'google_requested_at', operationName: 'operation_name',
  projectCreatedAt: 'project_created_at', billing: 'billing', billingReason: 'billing_reason', note: 'note', waiting: 'waiting',
};

function setClause(patch: Patch, first: number): { sql: string; values: unknown[] } {
  const entries = Object.entries(patch).filter(([, value]) => value !== undefined) as Array<[keyof Patch, unknown]>;
  return {
    sql: entries.map(([key], index) => `${PATCH_COLUMNS[key]} = $${first + index}`).join(', '),
    values: entries.map(([, value]) => value),
  };
}

/**
 * The signed-in account is not the one that asked (or nobody is signed in). Checked right before
 * every call to Google, so a switch of account in the middle of a step never sends a request for
 * one account's creation with another account's sign-in.
 */
class AccountAway extends Error {}

/**
 * One step of a creation: takes the row (unless another step holds it), and moves it as far as it
 * can go. Safe to repeat at any point: what is saved says what Google already has. `hold.token`
 * is set to this step's hold on the row, so a caller that sees the step fail can let go of that
 * hold (and only that one).
 */
export async function advanceProjectCreation(deps: ProjectCreationWorkDependencies, organizationId: string,
  creationId: string, hold: { token?: string } = {}): Promise<ProjectCreationStepResult> {
  const { pool, creator } = deps;
  const now = () => deps.now?.() ?? Date.now();
  const token = randomUUID();
  hold.token = token;
  const { rows: [taken] } = await pool.query<CreationRow>(`UPDATE project_creations c
    SET worker_lease_token = $3, worker_lease_expires_at = clock_timestamp() + ${LEASE}
    WHERE c.organization_id = $1 AND c.id = $2 AND c.status = 'running'
      AND (c.worker_lease_expires_at IS NULL OR c.worker_lease_expires_at <= clock_timestamp())
    RETURNING ${rowColumns}`, [organizationId, creationId, token]);
  if (!taken) return stillRunning(pool, organizationId, creationId);
  let row: CreationRow = taken;

  const release = () => pool.query(`UPDATE project_creations SET worker_lease_token = NULL, worker_lease_expires_at = NULL
    WHERE organization_id = $1 AND id = $2 AND worker_lease_token = $3`, [organizationId, creationId, token]);
  const actor: ActorContext = { organizationId, actor: row.account, googleEmail: row.account };

  /** Only as the account that asked: called right before every call to Google. */
  async function asTheAccount() {
    if (normalizeAccount(await deps.signedInAccount()) !== row.account) throw new AccountAway();
  }

  /** Saves what this step learned and keeps the hold on the row. */
  async function save(patch: Patch) {
    const { sql, values } = setClause(patch, 4);
    const saved = await pool.query(`UPDATE project_creations SET ${sql ? `${sql}, ` : ''}updated_at = clock_timestamp(),
        worker_lease_expires_at = clock_timestamp() + ${LEASE}
      WHERE organization_id = $1 AND id = $2 AND worker_lease_token = $3 AND status = 'running'`,
    [organizationId, creationId, token, ...values]);
    if (!saved.rowCount) throw new RunEnded();
    row = { ...row, ...patch } as CreationRow;
  }

  /** Waits for Google: comes back later. */
  async function later(waiting: string, seconds: number) {
    await save({ waiting });
    await release();
    return { outcome: 'waiting' as const, again: seconds };
  }

  async function end(status: 'succeeded' | 'failed', patch: Patch & { error?: ProjectCreationError | null },
    outcome: ProjectCreationOutcome, reason: string | null) {
    const { error, ...rest } = patch;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { sql, values } = setClause({ ...rest, waiting: null }, 6);
      const { rows: [ended] } = await client.query<CreationRow>(`UPDATE project_creations c
        SET status = $4, error = $5::jsonb, ${sql}, finished_at = clock_timestamp(), updated_at = clock_timestamp(),
            worker_lease_token = NULL, worker_lease_expires_at = NULL
        WHERE c.organization_id = $1 AND c.id = $2 AND c.worker_lease_token = $3 AND c.status = 'running'
        RETURNING ${rowColumns}`, [organizationId, creationId, token, status, error ? JSON.stringify(error) : null, ...values]);
      if (!ended) throw new RunEnded();
      await recordProjectCreation(client, {
        organizationId, actor: ended.account, outcome, cloudTargetId: ended.cloudTargetId, projectId: ended.projectId,
        name: ended.displayName, parent: ended.parent, billingAccount: ended.billingAccount,
        billingLinked: ended.billing === 'linked', reason,
      });
      await client.query('COMMIT');
    } catch (failure) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw failure;
    } finally {
      client.release();
    }
    return { outcome: 'settled' as const };
  }

  /** Soldeck does not know whether Google has the project: ends so, with `message`. */
  const unknown = (message: string, field: ProjectCreationField | null = null) =>
    end('failed', { error: { message, kind: 'unknown', field } }, 'unknown', message);

  /** Google refused to create the project: nothing exists, and the run ends with Google's reason. */
  async function refused(error: { message: string; kind: ProjectCreationRefusalKind; field?: ProjectCreationField }) {
    let failure: ProjectCreationError = { message: error.message, kind: error.kind, field: error.field ?? null };
    if (failure.kind === 'permission' && !failure.field && row.parent) failure = { ...failure, field: 'parent' };
    return end('failed', { error: failure }, 'refused', failure.message);
  }

  /** Google waited on for 30 minutes from the first request: Soldeck stops and says it does not know. */
  const tooLong = () => row.googleRequestedAt !== null && now() - row.googleRequestedAt.getTime() > GIVE_UP_MS;

  /**
   * Google could not be asked whether it has the project (a failed read says nothing about it):
   * tried again, with longer waits in between, until 30 minutes after the first request.
   */
  async function googleUnreachable(): Promise<ProjectCreationStepResult> {
    if (tooLong()) return unknown(GOOGLE_UNREACHABLE_MESSAGE);
    await save({ waiting: WAITING_FOR_GOOGLE_READ });
    await release();
    return { outcome: 'waiting', again: GOOGLE_RETRY_SECONDS, googleUnreachable: true };
  }

  /** Looks for the project this creation asked for, by its ID and label. `null`: Google could not be asked. */
  async function lookUp(): Promise<CreatedProjectLookup | null> {
    await asTheAccount();
    try {
      return await creator.findCreatedProject(row.projectId, row.id);
    } catch (error) {
      if (isSignInRequiredError(error)) throw error;
      return null;
    }
  }

  /**
   * Google says the ID is in use, and Soldeck asked for this project before (an answer that was
   * lost): Google may still be creating the project it asked for, which it shows only once it is
   * done. Soldeck looks again until 30 minutes after the first request, then says it does not know.
   */
  async function idInUse(): Promise<ProjectCreationStepResult> {
    if (tooLong()) return unknown(ID_IN_USE_UNKNOWN_MESSAGE, 'projectId');
    return later(WAITING_FOR_ID_CHECK, GOOGLE_RETRY_SECONDS);
  }

  /**
   * The ID is in use: by the project this creation asked for (it goes on), by one of the account's
   * own, or by someone else. "Taken" is said only when proved: Google showed a project with this ID
   * without this creation's label, or this creation never asked Google before, so the project in
   * the way cannot be its own.
   */
  async function idTaken(error: { message: string; kind: ProjectCreationRefusalKind; field?: ProjectCreationField },
    askedBefore: boolean): Promise<ProjectCreationStepResult | CreatedProjectLookup> {
    const found = await lookUp();
    if (found?.found === 'ours') return found;
    if (found?.found === 'other') return refused({ ...error, message: PROJECT_ID_OWNED_MESSAGE });
    if (!askedBefore) return refused({ ...error, message: PROJECT_ID_TAKEN_MESSAGE });
    return found ? idInUse() : googleUnreachable();
  }

  try {
    // Never asked Google, and asked for more than 24 hours ago: dropped without asking Google.
    if (!row.googleRequestedAt && now() - row.createdAt.getTime() > NOT_STARTED_LIMIT_MS) {
      return await end('failed', { error: { message: NOT_STARTED_IN_TIME_MESSAGE, kind: 'failed', field: null } },
        'failed', NOT_STARTED_IN_TIME_MESSAGE);
    }
    // Only as the account that asked. Another account signed in: the creation waits for it.
    await asTheAccount();

    // 1. Create the project, or find the one this creation already asked for.
    if (!row.projectCreatedAt) {
      let found: CreatedProjectLookup | null = null;
      /** True when this step sent the creation's first request: no earlier one can hold the ID. */
      let firstRequestHere = false;
      if (!row.operationName && row.googleRequestedAt) {
        // Asked before, answer not saved (the worker stopped, or Google's answer was lost): does Google have it?
        const look = await lookUp();
        if (!look) return await googleUnreachable();
        if (look.found === 'ours') found = look;
        else if (look.found === 'other') return await refused({ message: PROJECT_ID_OWNED_MESSAGE, kind: 'id_taken', field: 'projectId' });
        // Google already said the ID is in use: asking again changes nothing, Soldeck only looks.
        else if (row.waiting === WAITING_FOR_ID_CHECK) return await idInUse();
      }
      if (!found && !row.operationName) {
        const askedBefore = row.googleRequestedAt !== null;
        await asTheAccount();
        // The time of the first request is kept: the 30 minutes count from it.
        await save({ step: 'creating', waiting: null, ...(askedBefore ? {} : { googleRequestedAt: new Date(now()) }) });
        firstRequestHere = !askedBefore;
        try {
          const operation = await creator.requestProject({
            projectId: row.projectId, displayName: row.displayName, parent: row.parent, marker: row.id,
          });
          if (operation.done || !operation.name) found = { found: 'ours', active: true };
          else await save({ operationName: operation.name });
        } catch (error) {
          if (!isProjectCreationRefused(error)) throw error;
          if (error.kind === 'id_taken') {
            const taken = await idTaken(error, askedBefore);
            if ('outcome' in taken) return taken;
            found = taken;
          } else if (error.kind === 'unavailable' || error.kind === 'timeout') {
            // Google did not answer: it may or may not have the project. Looked for next time.
            if (tooLong()) return await unknown(error.message);
            return await later(WAITING_FOR_GOOGLE, 30);
          } else {
            return await refused(error);
          }
        }
      }
      if (!found && row.operationName) {
        await asTheAccount();
        try {
          await creator.waitForProject({ name: row.operationName, done: false });
          found = { found: 'ours', active: true };
        } catch (error) {
          if (!isProjectCreationRefused(error)) throw error;
          if (error.kind === 'timeout' || error.kind === 'unavailable') {
            if (tooLong()) return await unknown(error.message);
            return await later(WAITING_FOR_GOOGLE, GOOGLE_RETRY_SECONDS);
          }
          if (error.kind !== 'id_taken') return await refused(error);
          // Unless this step sent the first request, an earlier request of this creation may be the one that holds the ID.
          const taken = await idTaken(error, !firstRequestHere);
          if ('outcome' in taken) return taken;
          found = taken;
        }
      }
      // From here on the project exists. Whatever happens next, it is never reported as "not created".
      await save({
        projectCreatedAt: new Date(now()), waiting: null,
        step: row.billingAccount && row.billing === 'pending' ? 'linking_billing' : 'adding',
      });
      if (found && !found.active) {
        // Deleted in Google Cloud meanwhile: nothing is linked to it or added to Soldeck.
        const billing = row.billing === 'pending' ? 'not_linked' : row.billing;
        return await end('succeeded', {
          note: PROJECT_BEING_DELETED_NOTE, billing, billingReason: billing === 'not_linked' ? PROJECT_BEING_DELETED_NOTE : row.billingReason,
        }, billing === 'not_linked' ? 'partial' : 'succeeded', billing === 'not_linked' ? PROJECT_BEING_DELETED_NOTE : null);
      }
    }

    // 2. Link the billing account. Linking again what is linked changes nothing.
    if (row.billingAccount && row.billing === 'pending') {
      if (row.step !== 'linking_billing') await save({ step: 'linking_billing' });
      await asTheAccount();
      try {
        await creator.linkBillingAccount(row.projectId, row.billingAccount);
        await save({ billing: 'linked', step: 'adding' });
      } catch (error) {
        if (!isProjectCreationRefused(error)) throw error;
        await save({ billing: 'not_linked', billingReason: error.message, step: 'adding' });
      }
    }

    // 3. Add it to Soldeck, once: a project this creation already added is found by its ID.
    if (row.step !== 'adding') await save({ step: 'adding' });
    const targets = await deps.targets(actor);
    let cloudTargetId = await connectedTarget(pool, organizationId, row.projectId);
    let note: string | null = null;
    if (!cloudTargetId) {
      await asTheAccount();
      try {
        cloudTargetId = (await targets.register({
          projectId: row.projectId,
          displayName: soldeckNameForNewProject(row.displayName, row.projectId),
          defaultRegion: row.defaultRegion,
        })).id;
      } catch (error) {
        if (error instanceof CloudTargetConflict) {
          cloudTargetId = await connectedTarget(pool, organizationId, row.projectId);
        } else if (error instanceof CloudTargetUnreachable) {
          // Google does not show the brand-new project to the account yet, or could not be asked.
          if (now() - (row.projectCreatedAt ?? row.createdAt).getTime() <= GIVE_UP_MS) return await later(WAITING_FOR_NEW_PROJECT, 10);
          note = NOT_ADDED_NOTE;
        } else {
          throw error;
        }
      }
    }
    if (cloudTargetId) {
      await save({ waiting: null });
      await asTheAccount();
      await checkNewProjectAccess(deps, row.account, row.projectId).catch(() => undefined);
      // `register` already queued a check, but it started while a brand-new project's permissions
      // were still spreading and often fails. When that first check has ended, this asks again;
      // while it still runs, this does nothing.
      await targets.verify(cloudTargetId).catch(() => undefined);
    } else {
      note ??= NOT_ADDED_NOTE;
    }
    return await end('succeeded', { note }, row.billing === 'not_linked' ? 'partial' : 'succeeded', row.billingReason);
  } catch (error) {
    // Ended meanwhile (cancelled, or stopped), or another step took the row after this one's hold ran out.
    if (error instanceof RunEnded) return stillRunning(pool, organizationId, creationId);
    if (error instanceof AccountAway || isSignInRequiredError(error)) {
      // Asked Google, and the account that asked stayed away for 24 hours: ends with what is known.
      if (row.googleRequestedAt && now() - row.googleRequestedAt.getTime() > NOT_STARTED_LIMIT_MS) {
        await release();
        await stopStuckProjectCreation(pool, organizationId, creationId);
        return { outcome: 'settled' };
      }
      // The computer's Google sign-in ended: the creation waits, then carries on where it was.
      if (!(error instanceof AccountAway)) await save({ waiting: WAITING_FOR_SIGN_IN }).catch(() => undefined);
      await release();
      return { outcome: 'waiting', again: 30 };
    }
    // Anything else (the database, a bug): the caller tries the step again.
    throw error;
  }
}

/** Another step holds the row (`busy`), or the creation is over (`settled`). */
async function stillRunning(pool: Pool, organizationId: string, creationId: string): Promise<ProjectCreationStepResult> {
  const { rowCount } = await pool.query(`SELECT 1 FROM project_creations WHERE organization_id = $1 AND id = $2 AND status = 'running'`,
    [organizationId, creationId]);
  return rowCount ? { outcome: 'busy', again: 15 } : { outcome: 'settled' };
}

async function connectedTarget(pool: Pool, organizationId: string, projectId: string): Promise<string | null> {
  const { rows: [target] } = await pool.query<{ id: string }>(`SELECT id FROM cloud_targets
    WHERE organization_id = $1 AND project_id = $2 AND disconnected_at IS NULL LIMIT 1`, [organizationId, projectId]);
  return target?.id ?? null;
}

/**
 * What the account can do in the new project. Google can take a few seconds before a new project
 * answers `testIamPermissions`, so this asks a few times; an answer that is still empty is stored
 * as "not known yet" (nothing is disabled, and it is asked again in a minute).
 */
async function checkNewProjectAccess(deps: ProjectCreationWorkDependencies, account: string, projectId: string) {
  const attempts = Math.max(1, deps.accessAttempts ?? 5);
  for (let attempt = 1; ; attempt++) {
    const access = await resolveProjectAccess(deps.pool, deps.accounts, account, projectId, { refresh: true });
    if (!access.error && access.level !== 'none') return;
    if (attempt >= attempts) {
      if (!access.error) {
        await upsertProjectAccess(deps.pool, { ...access, account: normalizeAccount(account), error: NEW_PROJECT_ACCESS_PENDING });
      }
      return;
    }
    await (deps.sleep ?? defaultSleep)(deps.accessRetryDelayMs ?? 2_000);
  }
}

/**
 * Ends a creation that Soldeck itself kept failing to move on (not Google's answer), or whose
 * account stayed away for a day after Google was asked, with what is known: the project exists,
 * Soldeck does not know, or nothing was created.
 */
export async function stopStuckProjectCreation(pool: Pool, organizationId: string, creationId: string): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [row] } = await client.query<CreationRow>(`SELECT ${rowColumns} FROM project_creations c
      WHERE c.organization_id = $1 AND c.id = $2 AND c.status = 'running' FOR UPDATE`, [organizationId, creationId]);
    if (!row) {
      await client.query('COMMIT');
      return;
    }
    let status: 'succeeded' | 'failed';
    let outcome: ProjectCreationOutcome;
    let error: ProjectCreationError | null = null;
    let note: string | null = null;
    let billing = row.billing;
    let billingReason = row.billingReason;
    if (row.projectCreatedAt) {
      status = 'succeeded';
      if (billing === 'pending') {
        billing = 'not_linked';
        billingReason = BILLING_NOT_LINKED_BY_SOLDECK;
      }
      note = row.cloudTargetId ? null : NOT_FINISHED_NOTE;
      outcome = billing === 'not_linked' ? 'partial' : 'succeeded';
    } else if (row.googleRequestedAt) {
      status = 'failed';
      error = { message: UNKNOWN_OUTCOME_MESSAGE, kind: 'unknown', field: null };
      outcome = 'unknown';
    } else {
      status = 'failed';
      error = { message: NOT_STARTED_MESSAGE, kind: 'failed', field: null };
      outcome = 'failed';
    }
    await client.query(`UPDATE project_creations SET status = $3, error = $4::jsonb, note = $5, billing = $6,
        billing_reason = $7, waiting = NULL, finished_at = clock_timestamp(), updated_at = clock_timestamp(),
        worker_lease_token = NULL, worker_lease_expires_at = NULL
      WHERE organization_id = $1 AND id = $2`,
    [organizationId, creationId, status, error ? JSON.stringify(error) : null, note, billing, billingReason]);
    await recordProjectCreation(client, {
      organizationId, actor: row.account, outcome, cloudTargetId: row.cloudTargetId, projectId: row.projectId,
      name: row.displayName, parent: row.parent, billingAccount: row.billingAccount, billingLinked: billing === 'linked',
      reason: error?.message ?? (billing === 'not_linked' ? billingReason : null),
    });
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export interface ProjectCreationWorkerOptions {
  /** Unexpected failures in a row after which a creation stops with what is known. Default 10. */
  maxUnexpectedFailures?: number;
  /** Seconds before a step that hit an unexpected failure is tried again. Default 15. */
  retrySeconds?: number;
}

/**
 * One step with Soldeck's own failures counted: a step that fails is tried again later, and after
 * `maxUnexpectedFailures` in a row the creation ends with what is known. Google that cannot be
 * reached is not counted there: the step waits for it (up to 30 minutes from the first request),
 * twice as long after each failed try, up to 4 minutes. Returns when to come back, or null when
 * the creation is over.
 */
export async function stepProjectCreation(deps: ProjectCreationWorkDependencies, job: ProjectCreationJob,
  failures: Map<string, number>, options: ProjectCreationWorkerOptions = {}): Promise<number | null> {
  const googleKey = `${job.creationId} google`;
  const hold: { token?: string } = {};
  try {
    const result = await advanceProjectCreation(deps, job.organizationId, job.creationId, hold);
    failures.delete(job.creationId);
    if (result.outcome === 'waiting' && result.googleUnreachable) {
      const tries = (failures.get(googleKey) ?? 0) + 1;
      failures.set(googleKey, tries);
      return Math.min(result.again * 2 ** (tries - 1), MAX_GOOGLE_RETRY_SECONDS);
    }
    failures.delete(googleKey);
    return result.outcome === 'settled' ? null : result.again;
  } catch (error) {
    const count = (failures.get(job.creationId) ?? 0) + 1;
    const message = error instanceof Error ? error.message : '';
    if (count >= (options.maxUnexpectedFailures ?? 10)) {
      failures.delete(job.creationId);
      failures.delete(googleKey);
      console.error(`Project creation ${job.creationId} kept failing and was stopped.`, message);
      await stopStuckProjectCreation(deps.pool, job.organizationId, job.creationId);
      return null;
    }
    failures.set(job.creationId, count);
    console.error(`Project creation ${job.creationId} hit a problem and will be tried again.`, message);
    // This step's own hold only: a hold another step took meanwhile is left alone.
    await deps.pool.query(`UPDATE project_creations SET worker_lease_token = NULL, worker_lease_expires_at = NULL
      WHERE organization_id = $1 AND id = $2 AND worker_lease_token = $3`, [job.organizationId, job.creationId, hold.token ?? null]);
    return options.retrySeconds ?? 15;
  }
}

/**
 * Carries project creations. Registered on the worker's queue like every other worker, so it obeys
 * the sign-in gate (`gateBackgroundWork`): while nobody is signed in, creations wait.
 *
 * Each creation has one job. A step that has to come back later puts that same job back with a
 * later start, as the sign-in gate does, instead of queueing a new one; a job that was running when
 * the worker stopped is retried by the queue. At start, only a creation with no job at all gets one.
 */
export async function runProjectCreationWorker(boss: PgBoss, deps: ProjectCreationWorkDependencies,
  options: ProjectCreationWorkerOptions = {}) {
  await ensureProjectCreationQueue(boss);
  const failures = new Map<string, number>();
  const workerId = await boss.work<ProjectCreationJob>(PROJECT_CREATION_QUEUE, { pollingIntervalSeconds: 1 }, async ([job]) => {
    if (!job) return;
    const again = await stepProjectCreation(deps, job.data, failures, options);
    if (again !== null) await putBackJobs(deps.pool, PROJECT_CREATION_QUEUE, [job.id], again);
  });
  for (const job of await creationsWithoutJob(deps.pool)) await enqueue(boss, job);
  return { workerId };
}
