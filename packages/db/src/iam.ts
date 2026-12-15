import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { ActorContext } from '../../core/src/actor';
import { isUuid } from '../../core/src/applications';
import { requiredGcpApis } from '../../core/src';
import {
  IamError, iamMemberKind, isGoogleServiceAgent,
  parseIamBindingRequest, parseIamServiceAccountCreateRequest, parseIamServiceAccountStateRequest, parseIamMemberAccessRequest,
  type ApiState, type CloudTargetIam, type IamMutationGuard, type IamMutationResult, type IamPort, type IamSection,
  type ProjectIamBinding, type ProjectIamPolicy, type ProjectServiceAccount,
} from '../../core/src/iam';
import {
  applyAccessRoleDiff, memberUnconditionalRoles, planAccessPresetChange, planAccessRemoval,
} from '../../core/src/access-presets';
import { requireOverrides, splitConfirmOverrides, type OverridableWarning } from '../../core/src/overrides';
import { externalIdentityWarning } from '../../core/src/external-identity';
import { accessEscalationNote } from '../../core/src/iam-escalation-roles';
import { bucketProjectEnvironments, lockBucketProject, protectedAliasesWarning } from './buckets';
import { isLockNotAvailable, queuedBehindChanges, waitBrieflyForLocks } from './change-queue';
import { hiddenTargetsOf, refuseHidden } from './project-reach';
import { WAITING_FOR_CHANGE_CODE } from '../../core/src/waiting-for-change';
import {
  classifySystemResource, systemResourceConfigFromEnv, systemResourceWarning,
  type SystemResource, type SystemResourceConfig,
} from '../../core/src/system-resources';

/*
 * The Access page: a front-end to Google Cloud IAM, as the signed-in Google account.
 * Google decides what the account may change. Soldeck adds no restriction of its own: what used to
 * be refused (basic roles, the account's own access, the last Owner, Google service agents,
 * Soldeck's own service accounts, Protected Environments, access for everyone or a whole domain,
 * access for a workload identity or another identity from outside Google) is
 * an overridable warning asked once per request (packages/core/src/overrides.ts) and recorded in
 * Activity. Hard refusals left are input validation, the policy etag (someone changed it meanwhile)
 * and one request id per change.
 */

const services = [...requiredGcpApis, 'iam.googleapis.com', 'cloudbilling.googleapis.com',
  'billingbudgets.googleapis.com', 'bigquery.googleapis.com', 'compute.googleapis.com',
  'vpcaccess.googleapis.com', 'artifactregistry.googleapis.com'];
const snapshotKey = 'organization_id = $1 AND cloud_target_id = $2';
/**
 * `target_capability_checks.catalog_version` of every snapshot the signed-in account wrote (policy, service
 * accounts and APIs as one Google account reads them; no operator capability check). Older rows
 * belong to the operator account and never match the signed-in account's principal.
 */
const SNAPSHOT_FORMAT = 4;
const leaseMs = 90_000;
const cooldownMs = 300_000;
/** A check right after a successful IAM change skips the cooldown so the new roles can show up. */
const postMutationRecheckMs = 120_000;

const BASIC_ROLES: Readonly<Record<string, string>> = {
  'roles/owner': 'Owner can do everything in this project, including deleting it and changing who has access.',
  'roles/editor': 'Editor can change almost everything in this project, including deleting its resources.',
};

interface Target {
  project_id: string;
  status: string;
  disconnected_at: Date | null;
  verification_id: string | null;
}
interface Snapshot {
  execution_principal: string;
  apis: CloudTargetIam['apis'] | null;
  policy: CloudTargetIam['policy'] | null;
  service_accounts: CloudTargetIam['serviceAccounts'] | null;
  observed_at: Date | null;
  attempted_at: Date | null;
  next_check_at: Date | null;
  refresh_token: string | null;
  refresh_expires_at: Date | null;
  invalidated_at: Date | null;
}
interface MutationReceipt {
  cloud_target_id: string;
  payload_hash: string;
  status: 'requested' | 'succeeded' | 'failed' | 'unknown';
  correlation_id: string;
  result: IamMutationResult | null;
  error_code: string | null;
  error_message: string | null;
  error_status: number | null;
}
type MutationAction = 'iam_binding_grant' | 'iam_binding_revoke' | 'iam_member_access' | 'iam_sa_create' |
  'iam_sa_disable' | 'iam_sa_enable';
type MutationPlan = { noChange: true } | {
  noChange?: false;
  write: (signal: AbortSignal) => Promise<Pick<IamMutationResult, 'policy' | 'serviceAccount' | 'grantedRoles' | 'revokedRoles'>>;
};
type Warnings = readonly (OverridableWarning | null | undefined | false)[];

export const IAM_SNAPSHOT_TTL_MS = 24 * 60 * 60 * 1000;

function empty<T>(): IamSection<T> {
  return { status: 'unavailable', data: null, stale: false, observedAt: null };
}

function within<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve().then(run).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

function providerFailure(error: unknown) {
  return error instanceof IamError ? error :
    new IamError('provider_unavailable', 'Google Cloud IAM did not return a definitive result.', 502);
}

function assertConnected(target: Target, message = 'Project is disconnected. Reconnect it first.') {
  if (target.disconnected_at) throw new IamError('target_disconnected', message, 409);
}

/**
 * Adds `member` to the unconditional binding for `role`, or appends a new unconditional binding.
 * Conditional bindings and every other binding are returned unchanged.
 */
function withUnconditionalMember(bindings: readonly ProjectIamBinding[], role: string, member: string): ProjectIamBinding[] {
  const next = [...bindings];
  const index = next.findIndex(binding => binding.role === role && !binding.condition);
  if (index < 0) next.push({ role, members: [member] });
  else next[index] = { ...next[index], members: [...next[index].members, member] };
  return next;
}

/** True when `member` is the only active unconditional Owner of the project. */
function isLastOwner(policy: ProjectIamPolicy, member: string) {
  const key = member.toLowerCase();
  const owners = policy.bindings.filter(binding => binding.role === 'roles/owner' && !binding.condition)
    .flatMap(binding => binding.members);
  return owners.some(value => value.toLowerCase() === key) &&
    !owners.some(value => value.toLowerCase() !== key && !value.startsWith('deleted:'));
}

function sameTarget(left: Target, right: Target) {
  return left.project_id === right.project_id && right.disconnected_at === null &&
    left.verification_id === right.verification_id && left.status === right.status;
}

export async function invalidateProjectIamCache(db: Pool | PoolClient, projectId: string, now = new Date()) {
  await db.query(`UPDATE target_capability_checks s SET invalidated_at = $2,
    refresh_token = NULL, refresh_expires_at = NULL FROM cloud_targets ct
    WHERE (ct.organization_id, ct.id) = (s.organization_id, s.cloud_target_id) AND ct.project_id = $1`, [projectId, now]);
}

/**
 * The `protected_environment` warning when the GCP project runs Protected Environments (any
 * organization), or null. The older typed confirmation (the exact name of every one of them) counts
 * as accepting it. Locks the project's cloud targets and environments first, so a Protected
 * Environment created meanwhile is either seen here or waits for this transaction.
 */
export async function protectedEnvironmentWarning(client: PoolClient, projectId: string, organizationId: string,
  confirmations: ReadonlyArray<{ environmentId: string; confirmationText: string }> = []): Promise<OverridableWarning | null> {
  // Environment creation takes a shared lock on its Cloud Target before inserting.
  await client.query(`SELECT id FROM cloud_targets WHERE project_id = $1
    ORDER BY organization_id, id FOR UPDATE`, [projectId]);
  return protectedAliasesWarning(await bucketProjectEnvironments(client, projectId, true), organizationId, confirmations);
}

export function iam(pool: Pool, actor: ActorContext, port: IamPort,
  options: { now?: () => Date; checkDeadlineMs?: number; mutationDeadlineMs?: number; onBackgroundCheck?: (promise: Promise<void>) => void;
    systemResources?: SystemResourceConfig } = {}) {
  const clock = options.now ?? (() => new Date());
  const systemConfig = options.systemResources ?? systemResourceConfigFromEnv();
  const systemAccount = (member: string): SystemResource | null =>
    classifySystemResource({ projectId: '', kind: 'service_account', name: member }, systemConfig);
  const keys = (id: string) => [actor.organizationId, id];
  const account = (actor.googleEmail ?? actor.actor).toLowerCase();
  /** The snapshot belongs to the Google account that read it: another account checks again. */
  const principal = `user:${account}`;
  const isOwnMember = (member: string) => member.toLowerCase() === principal;

  function isRefreshActive(stored: Snapshot | undefined, nowMs: number) {
    return Boolean(
      stored?.execution_principal === principal &&
      stored.refresh_token &&
      stored.refresh_expires_at &&
      stored.refresh_expires_at.getTime() > nowMs,
    );
  }

  /**
   * `brief`: a transaction started by a request. It gives up after a short wait for the project
   * row instead of blocking behind a running change (see change-queue.ts).
   */
  async function transaction<T>(run: (client: PoolClient) => Promise<T>, brief = false): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      if (brief) await waitBrieflyForLocks(client);
      const result = await run(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async function target(db: Pool | PoolClient, id: string, lock = false): Promise<Target> {
    const missing = () => new IamError('not_found', 'Project was not found.', 404);
    if (!isUuid(id)) throw missing();
    // A project the account cannot reach is answered like one that does not exist.
    await refuseHidden(db, actor, id, missing);
    const { rows: [row] } = await db.query<Target>(`SELECT project_id, status, disconnected_at, verification_id
      FROM cloud_targets WHERE organization_id = $1 AND id = $2 ${lock ? 'FOR UPDATE' : ''}`, keys(id));
    if (!row) throw missing();
    return row;
  }

  async function snapshot(db: Pool | PoolClient, id: string) {
    const { rows: [row] } = await db.query<Snapshot>(`SELECT * FROM target_capability_checks WHERE ${snapshotKey}`, keys(id));
    return row;
  }

  async function protectedEnvsForProject(db: Pool | PoolClient, projectId: string) {
    const orgId = actor.organizationId.toLowerCase();
    return (await bucketProjectEnvironments(db, projectId, false))
      .filter(environment => environment.protectionTier === 'protected' && environment.organizationId === orgId)
      .map(environment => ({ id: environment.id, name: environment.name }));
  }

  function view(
    id: string,
    row: Target,
    stored: Snapshot | undefined,
    protectedEnvironments: { id: string; name: string }[],
  ): CloudTargetIam {
    const projectId = row.project_id;
    const current = stored?.execution_principal === principal ? stored : undefined;
    const invalidated = Boolean(current?.invalidated_at || row.disconnected_at);
    const nowMs = clock().getTime();
    const section = <T>(value: IamSection<T> | null | undefined): IamSection<T> => {
      if (!value) return empty();
      const observedMs = Date.parse(value.observedAt ?? '');
      const expired = value.data !== null && (!Number.isFinite(observedMs) || nowMs - observedMs >= IAM_SNAPSHOT_TTL_MS);
      return { ...value, stale: value.stale || invalidated || expired };
    };
    const policy = section(current?.policy);
    const directBindings = (policy.data?.bindings ?? []).flatMap(binding => {
      const members = binding.members.filter(isOwnMember);
      return members.length ? [{ ...binding, members }] : [];
    });
    const warnings = (policy.data?.bindings ?? [])
      .filter(binding => Object.prototype.hasOwnProperty.call(BASIC_ROLES, binding.role))
      .flatMap(binding => binding.members.filter(member => member.startsWith('serviceAccount:')).map(member => ({
        code: 'broad_service_account_role',
        message: `${member} has a direct ${binding.role} binding${binding.condition ? ' with a condition' : ''}.`,
      })));
    const accountEmails = new Set<string>([
      ...(policy.data?.bindings ?? []).flatMap(binding => binding.members)
        .filter(member => member.startsWith('serviceAccount:')).map(member => member.slice('serviceAccount:'.length).toLowerCase()),
      ...(current?.service_accounts?.data ?? []).map(serviceAccount => serviceAccount.email.toLowerCase()),
    ]);
    const systemServiceAccounts = [...accountEmails].sort().flatMap(email => {
      const system = systemAccount(email);
      return system ? [{ email, ...system }] : [];
    });
    return {
      cloudTargetId: id, projectId,
      systemServiceAccounts,
      onboardingRequired: row.status !== 'healthy' || Boolean(row.disconnected_at),
      apis: section(current?.apis), policy, serviceAccounts: section(current?.service_accounts),
      viewer: { directBindings, caveat: 'Shows direct project bindings only. Inherited access, group membership, and condition applicability are not evaluated.' },
      protectedEnvironments,
      warnings, observedAt: current?.observed_at?.toISOString() ?? null,
      attemptedAt: current?.attempted_at?.toISOString() ?? null,
      nextCheckAt: current?.next_check_at?.toISOString() ?? null,
      checking: isRefreshActive(current, nowMs),
    };
  }

  async function executeCheck(id: string, row: Target, previous: CloudTargetIam, token: string): Promise<CloudTargetIam> {
    const signal = AbortSignal.timeout(options.checkDeadlineMs ?? 45_000);
    const project = row.project_id;
    async function observe<T>(stale: IamSection<T>, read: () => Promise<T>): Promise<IamSection<T>> {
      try {
        return { status: 'available', data: await within(signal, read), stale: false, observedAt: clock().toISOString() };
      } catch (error) {
        const { code, message } = providerFailure(error);
        return { ...stale, status: 'unavailable', stale: stale.data !== null, error: { code, message } };
      }
    }

    const [apis, policy, accounts] = await Promise.all([
      observe<Record<string, ApiState>>(previous.apis, () => port.readApiStates(project, services, signal)),
      observe<ProjectIamPolicy>(previous.policy, () => port.getProjectPolicy(project, signal)),
      observe<ProjectServiceAccount[]>(previous.serviceAccounts, () => port.listServiceAccounts(project, signal)),
    ]);

    const store = transaction(async client => {
      const currentTarget = await target(client, id, true);
      const current = await snapshot(client, id);
      if (current?.refresh_token !== token || current.execution_principal !== principal ||
          !sameTarget(row, currentTarget) || !current.refresh_expires_at || current.refresh_expires_at <= clock()) {
        await client.query(`UPDATE target_capability_checks SET refresh_token = NULL, refresh_expires_at = NULL
          WHERE ${snapshotKey} AND refresh_token = $3`, [...keys(id), token]);
        return view(id, currentTarget, await snapshot(client, id), await protectedEnvsForProject(client, currentTarget.project_id));
      }
      const observedAt = [apis, policy, accounts].some(section => section.status === 'available')
        ? clock() : current.observed_at;
      await client.query(`UPDATE target_capability_checks SET apis = $3, policy = $4,
        service_accounts = $5, observed_at = $6, catalog_version = $7, refresh_token = NULL,
        refresh_expires_at = NULL, invalidated_at = NULL WHERE ${snapshotKey}`,
      [...keys(id), apis, policy, accounts, observedAt, SNAPSHOT_FORMAT]);
      return view(id, currentTarget, await snapshot(client, id), await protectedEnvsForProject(client, currentTarget.project_id));
    }, true);
    return store.catch(async error => {
      // A change started in the project while Google was read: give the check back (no lease, no
      // cooldown), so the same check can be asked again once the change has finished.
      if (isLockNotAvailable(error)) {
        await pool.query(`UPDATE target_capability_checks SET refresh_token = NULL, refresh_expires_at = NULL, next_check_at = NULL
          WHERE ${snapshotKey} AND refresh_token = $3`, [...keys(id), token]).catch(() => undefined);
      }
      throw error;
    });
  }

  /** Takes the check lease for this account's snapshot (a snapshot of another account is replaced). */
  async function claimLease(client: PoolClient, id: string, now: Date, token: string) {
    await client.query(`INSERT INTO target_capability_checks
      (organization_id, cloud_target_id, execution_principal, catalog_version, attempted_at, next_check_at, refresh_token, refresh_expires_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
      ON CONFLICT (organization_id, cloud_target_id) DO UPDATE SET attempted_at = EXCLUDED.attempted_at,
      next_check_at = EXCLUDED.next_check_at, refresh_token = EXCLUDED.refresh_token,
      refresh_expires_at = EXCLUDED.refresh_expires_at, execution_principal = EXCLUDED.execution_principal,
      catalog_version = EXCLUDED.catalog_version,
      capabilities = NULL,
      apis = CASE WHEN target_capability_checks.execution_principal = EXCLUDED.execution_principal
        THEN target_capability_checks.apis END,
      policy = CASE WHEN target_capability_checks.execution_principal = EXCLUDED.execution_principal
        THEN target_capability_checks.policy END,
      service_accounts = CASE WHEN target_capability_checks.execution_principal = EXCLUDED.execution_principal
        THEN target_capability_checks.service_accounts END,
      observed_at = CASE WHEN target_capability_checks.execution_principal = EXCLUDED.execution_principal
        THEN target_capability_checks.observed_at END`,
    [...keys(id), principal, SNAPSHOT_FORMAT, now, new Date(now.getTime() + cooldownMs),
      token, new Date(now.getTime() + leaseMs)]);
  }

  /** The first visit of this account (nothing read for it yet) reads Google IAM in the background. */
  function needsFirstCheck(row: Target, stored: Snapshot | undefined, nowMs: number) {
    const current = stored?.execution_principal === principal ? stored : undefined;
    return row.disconnected_at === null && row.status === 'healthy' && !current?.observed_at &&
      !isRefreshActive(current, nowMs) && !(current?.next_check_at && current.next_check_at.getTime() > nowMs);
  }

  async function tryClaimFirstCheck(id: string) {
    const token = randomUUID();
    return transaction(async client => {
      const row = await target(client, id, true);
      const latest = await snapshot(client, id);
      const now = clock();
      if (!needsFirstCheck(row, latest, now.getTime())) return { claimed: false as const, row, stored: latest };
      await claimLease(client, id, now, token);
      return { claimed: true as const, row, stored: await snapshot(client, id), previous: view(id, row, latest, []), token };
    }, true);
  }

  async function get(id: string) {
    const row = await target(pool, id);
    const [stored, protectedEnvironments] = await Promise.all([
      snapshot(pool, id),
      protectedEnvsForProject(pool, row.project_id),
    ]);
    if (!needsFirstCheck(row, stored, clock().getTime())) return view(id, row, stored, protectedEnvironments);
    // Reading the page never waits for a running change: the first check is then left for the next read.
    const claim = await tryClaimFirstCheck(id).catch(error => {
      if (isLockNotAvailable(error)) return { claimed: false as const, row, stored };
      throw error;
    });
    if (!claim.claimed) return view(id, claim.row, claim.stored, protectedEnvironments);
    const background = executeCheck(id, claim.row, claim.previous, claim.token)
      .then(() => undefined)
      .catch(async () => {
        try {
          await pool.query(`UPDATE target_capability_checks SET refresh_token = NULL, refresh_expires_at = NULL
            WHERE ${snapshotKey} AND refresh_token = $3`, [...keys(id), claim.token]);
        } catch {
          // Best-effort lease release; the lease also expires after leaseMs.
        }
      });
    options.onBackgroundCheck?.(background);
    return view(id, claim.row, claim.stored, protectedEnvironments);
  }

  function check(id: string) {
    return queuedBehindChanges(pool, { organizationId: actor.organizationId, cloudTargetId: id, hiddenCloudTargetIds: hiddenTargetsOf(actor) },
      () => checkNow(id));
  }

  async function checkNow(id: string) {
    const token = randomUUID();
    const { row, previous } = await transaction(async client => {
      const row = await target(client, id, true);
      assertConnected(row, 'Project is disconnected. Reconnect it before checking access.');
      const previous = await snapshot(client, id);
      const now = clock();
      if (isRefreshActive(previous, now.getTime())) {
        throw new IamError('check_in_progress', 'An IAM check is already running.', 409);
      }
      if (previous?.execution_principal === principal && previous.next_check_at && previous.next_check_at > now &&
          !await recentlyMutated(client, id, now)) {
        throw new IamError('check_rate_limited', 'Wait before checking IAM again.', 429, {
          retryAfterSeconds: Math.ceil((previous.next_check_at.getTime() - now.getTime()) / 1000),
        });
      }
      await claimLease(client, id, now, token);
      return { row, previous: view(id, row, previous, []) };
    }, true);

    return executeCheck(id, row, previous, token);
  }

  /** True when an IAM change on this target was written within the last two minutes (a no-op does not count). */
  async function recentlyMutated(client: PoolClient, id: string, now: Date) {
    const { rowCount } = await client.query(`SELECT 1 FROM iam_mutation_requests
      WHERE organization_id = $1 AND cloud_target_id = $2 AND status = 'succeeded' AND result->>'status' = 'succeeded'
      AND completed_at > $3 LIMIT 1`,
    [...keys(id), new Date(now.getTime() - postMutationRecheckMs)]);
    return Boolean(rowCount);
  }

  /**
   * One guarded, audited, idempotent IAM change. Every warning of the request (`warn`, plus the
   * project's Protected Environments) is asked once, before the request is recorded, so a confirmed
   * retry with the same request id is a new attempt. The accepted warnings go into Activity.
   *
   * While another change runs in the project the request is not recorded and nothing is sent to
   * Google: the caller gets `waiting_for_change` and sends the same request (same id) again.
   */
  function mutate(id: string, action: MutationAction, input: IamMutationGuard, confirmed: ReadonlySet<string>,
    warn: (project: string, signal: AbortSignal) => Promise<Warnings>,
    prepare: (project: string, signal: AbortSignal) => Promise<MutationPlan>,
    context: object = {},
    afterWrite?: (client: PoolClient, result: IamMutationResult) => Promise<void>): Promise<IamMutationResult> {
    return queuedBehindChanges(pool, { organizationId: actor.organizationId, cloudTargetId: id, hiddenCloudTargetIds: hiddenTargetsOf(actor) },
      () => mutateNow(id, action, input, confirmed, warn, prepare, context, afterWrite));
  }

  async function mutateNow(id: string, action: MutationAction, input: IamMutationGuard, confirmed: ReadonlySet<string>,
    warn: (project: string, signal: AbortSignal) => Promise<Warnings>,
    prepare: (project: string, signal: AbortSignal) => Promise<MutationPlan>,
    context: object = {},
    /** Runs in the success transaction after a confirmed write, for extra audit rows. */
    afterWrite?: (client: PoolClient, result: IamMutationResult) => Promise<void>): Promise<IamMutationResult> {
    const correlationId = randomUUID();
    const body = JSON.stringify({ id: id.toLowerCase(), action, input });
    const hash = createHash('sha256').update(body).digest('hex');
    const idempotencyKey = [actor.organizationId, input.requestId];
    const requestKey = 'organization_id = $1 AND request_id = $2';
    let auditContext: object = context;
    const initial = await transaction(async client => {
      const row = await target(client, id);
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`iam-request/${actor.organizationId}/${input.requestId}`]);
      const { rows: [prior] } = await client.query<MutationReceipt>(
        `SELECT * FROM iam_mutation_requests WHERE ${requestKey}`, idempotencyKey);
      if (prior) {
        if (prior.cloud_target_id.toLowerCase() !== id.toLowerCase()) {
          throw new IamError('request_conflict', 'Request ID is already in use.', 409);
        }
        const details = { correlationId: prior.correlation_id };
        if (prior.payload_hash !== hash) throw new IamError('request_conflict', 'Request ID is already in use.', 409, details);
        if (prior.result) return { result: prior.result };
        if (prior.status === 'requested' || prior.status === 'unknown') {
          throw new IamError('mutation_outcome_unknown', 'The previous IAM request has no confirmed outcome.', 409, details);
        }
        throw new IamError(prior.error_code ?? 'provider_rejected', prior.error_message ?? 'IAM request failed.',
          prior.error_status ?? 409, details);
      }
      await lockBucketProject(client, row.project_id);
      const locked = await target(client, id, true);
      assertConnected(locked);
      const signal = AbortSignal.timeout(options.mutationDeadlineMs ?? 25_000);
      const accepted = requireOverrides(confirmed, [
        await protectedEnvironmentWarning(client, locked.project_id, actor.organizationId, input.protectedEnvironmentConfirmations),
        ...await within(signal, () => warn(locked.project_id, signal)),
      ]);
      auditContext = { ...context, ...(accepted.length ? { confirmedWarnings: accepted } : {}) };
      await client.query(`INSERT INTO iam_mutation_requests
        (id, organization_id, cloud_target_id, request_id, payload_hash, action, status, actor, execution_principal,
        protected_confirmations, correlation_id, created_at)
        VALUES ($1,$2,$3,$4,$5,$6,'requested',$7,$8,$9,$10,$11)`,
      [randomUUID(), ...keys(id), input.requestId, hash, action, actor.actor, principal,
        JSON.stringify(input.protectedEnvironmentConfirmations), correlationId, clock()]);
      await audit(client, id, action, 'requested', { ...input, ...auditContext, correlationId, account: principal });
      return { row: locked };
    }, true);
    if ('result' in initial && initial.result) return initial.result;
    const row = initial.row!;

    let startedWrite = false;
    try {
      return await transaction(async client => {
        await lockBucketProject(client, row.project_id);
        const current = await target(client, id, true);
        if (!sameTarget(row, current)) throw new IamError('target_changed', 'Project changed. Refresh and retry.', 409);
        const signal = AbortSignal.timeout(options.mutationDeadlineMs ?? 25_000);
        const plan = await within(signal, () => prepare(current.project_id, signal));
        let result: IamMutationResult = { status: 'no_change', correlationId };
        if (!plan.noChange) {
          startedWrite = true;
          result = { status: 'succeeded', correlationId, ...await within(signal, () => plan.write(signal)) };
          await invalidateProjectIamCache(client, current.project_id, clock());
          await storeWrittenResult(client, id, result);
          await afterWrite?.(client, result);
        }
        await client.query(`UPDATE iam_mutation_requests SET status = 'succeeded', result = $3, completed_at = $4
          WHERE ${requestKey}`, [...idempotencyKey, result, clock()]);
        await audit(client, id, action, 'succeeded', { ...auditContext, ...result });
        return result;
      }, true);
    } catch (error) {
      if (!startedWrite && isLockNotAvailable(error)) {
        // Another change took the project between the two steps. Nothing was sent to Google: the
        // request is forgotten, so the same request id can be sent again when the change is done.
        await transaction(async client => {
          const removed = await client.query(`DELETE FROM iam_mutation_requests WHERE ${requestKey} AND status = 'requested'`,
            idempotencyKey);
          if (removed.rowCount) await audit(client, id, action, 'failed', { ...auditContext, correlationId, code: WAITING_FOR_CHANGE_CODE });
        });
        throw error;
      }
      const failure = providerFailure(error);
      const unknown = startedWrite && (failure.status >= 500 || failure.status === 429);
      await transaction(async client => {
        const update = await client.query(`UPDATE iam_mutation_requests SET status = $3, error_code = $4,
          error_message = $5, error_status = $6, completed_at = $7 WHERE ${requestKey} AND status = 'requested'`,
        [...idempotencyKey, unknown ? 'unknown' : 'failed', failure.code, failure.message, failure.status, clock()]);
        if (update.rowCount) {
          if (unknown) await invalidateProjectIamCache(client, row.project_id, clock());
          await audit(client, id, action, unknown ? 'unknown' : 'failed', { ...auditContext, correlationId, code: failure.code });
        }
      });
      if (unknown) throw new IamError('mutation_outcome_unknown', 'Google Cloud may have applied the IAM request.', 502, { correlationId });
      throw new IamError(failure.code, failure.message, failure.status, { correlationId });
    }
  }

  /**
   * After a confirmed write, keep this target's cached view in step with Google instead of leaving it only invalidated.
   * A policy write returns the full new policy (and etag), so the policy section becomes fresh; every other section is
   * marked stale, which is what the project-wide invalidation above means for them. A service account write patches
   * the cached list in place but keeps the invalidation, because the rest of the list was not re-read.
   */
  async function storeWrittenResult(client: PoolClient, id: string, result: IamMutationResult) {
    const stored = await snapshot(client, id);
    if (!stored || stored.execution_principal !== principal) return;
    if (result.policy) {
      const staleSection = <T>(section: IamSection<T> | null) => section ? { ...section, stale: true } : section;
      const policy: IamSection<ProjectIamPolicy> = {
        status: 'available', data: result.policy, stale: false, observedAt: clock().toISOString(),
      };
      await client.query(`UPDATE target_capability_checks SET policy = $3, apis = $4,
        service_accounts = $5, invalidated_at = NULL WHERE ${snapshotKey}`,
      [...keys(id), policy, staleSection(stored.apis), staleSection(stored.service_accounts)]);
      return;
    }
    const written = result.serviceAccount;
    const accounts = stored.service_accounts;
    if (written && accounts?.data) {
      const matches = (item: ProjectServiceAccount) => item.uniqueId === written.uniqueId ||
        item.email.toLowerCase() === written.email.toLowerCase();
      const data = accounts.data.some(matches)
        ? accounts.data.map(item => matches(item) ? { ...item, ...written } : item)
        : [...accounts.data, written];
      await client.query(`UPDATE target_capability_checks SET service_accounts = $3 WHERE ${snapshotKey}`,
        [...keys(id), { ...accounts, data }]);
    }
  }

  async function audit(client: PoolClient, id: string, action: MutationAction, outcome: string, details: object) {
    await client.query(`INSERT INTO audit_log (organization_id, cloud_target_id, actor, action, outcome, details)
      VALUES ($1,$2,$3,$4,$5,$6)`, [...keys(id), actor.actor, action, outcome, details]);
  }

  /** `system_resource` (or `state_bucket`) warning for changing one of Soldeck's own service accounts. */
  function systemAccountWarning(member: string, action: string): OverridableWarning | null {
    const system = systemAccount(member);
    return system ? systemResourceWarning(system, action) : null;
  }

  function googleAgentWarning(member: string): OverridableWarning | null {
    return isGoogleServiceAgent(member) ? {
      code: 'google_service_agent',
      message: 'This account is managed by Google for a Google Cloud service. Removing its access can break that service.',
    } : null;
  }

  function ownAccessWarning(member: string, what: string): OverridableWarning | null {
    return isOwnMember(member) ? {
      code: 'own_access',
      message: `This ${what} your own Google account. You may lose access you need, including the access to undo it.`,
    } : null;
  }

  function basicRoleWarning(role: string, action: 'grant' | 'revoke', member: string): OverridableWarning | null {
    const meaning = BASIC_ROLES[role];
    if (!meaning) return null;
    const name = role === 'roles/owner' ? 'Owner' : 'Editor';
    return {
      code: 'basic_role',
      message: action === 'grant' ? meaning : `This removes the ${name} role from ${member}. ${meaning}`,
    };
  }

  /**
   * `privilege_escalation` for granting roles that let their member raise their own access (change who
   * has access, or act as a service account), asked like Owner. One warning with a sentence per role:
   * the confirmation dialog lists one entry per code.
   */
  function escalationWarning(roles: readonly string[]): OverridableWarning | null {
    const notes = roles.flatMap(role => accessEscalationNote(role) ?? []);
    return notes.length ? { code: 'privilege_escalation', message: notes.join(' ') } : null;
  }

  /** `public_access` for giving `role` to everyone on the internet, every Google account, or a whole domain. */
  function publicAccessWarning(member: string, roles: readonly string[]): OverridableWarning | null {
    if (!roles.length) return null;
    const kind = iamMemberKind(member);
    const access = roles.length === 1 ? roles[0] : `${roles.length} roles`;
    if (member === 'allUsers') {
      return { code: 'public_access', message: `Anyone on the internet, without signing in, gets ${access} in this project.` };
    }
    if (kind === 'public') {
      return { code: 'public_access', message: `Anyone with a Google account, inside or outside your organization, gets ${access} in this project.` };
    }
    if (kind === 'domain') {
      return { code: 'public_access', message: `Every account at ${member.slice('domain:'.length)} gets ${access} in this project.` };
    }
    return null;
  }

  /** `own_access` when removing Owner from `member` leaves the project without an unconditional Owner. */
  async function lastOwnerWarning(project: string, member: string, signal: AbortSignal): Promise<OverridableWarning | null> {
    return isLastOwner(await port.getProjectPolicy(project, signal), member) ? {
      code: 'own_access',
      message: `${member} is the only Owner of this project. Without an Owner, nobody may be able to change who has access.`,
    } : null;
  }

  async function mutateBinding(id: string, raw: unknown) {
    const { body, confirmed } = splitConfirmOverrides(raw);
    const input = parseIamBindingRequest(body);
    const { action, member, role, expectedEtag } = input;
    return mutate(id, action === 'grant' ? 'iam_binding_grant' : 'iam_binding_revoke', input, confirmed, async (project, signal) => [
      basicRoleWarning(role, action, member),
      action === 'grant' && escalationWarning([role]),
      action === 'grant' && publicAccessWarning(member, [role]),
      // `external_identity`: a workload identity, a workforce identity or a Kubernetes service account. Taking access away is not asked.
      action === 'grant' && externalIdentityWarning(member, [role]),
      action === 'revoke' && systemAccountWarning(member, 'remove a role from this service account'),
      action === 'revoke' && googleAgentWarning(member),
      action === 'revoke' && ownAccessWarning(member, 'removes a role from'),
      action === 'revoke' && role === 'roles/owner' && await lastOwnerWarning(project, member, signal),
    ], async (project, signal) => {
      if (role.startsWith('projects/') && role.split('/')[1] !== project) {
        throw new IamError('invalid_request', 'Custom IAM role must belong to this project.');
      }
      const policy = await port.getProjectPolicy(project, signal);
      if (!policy.etag || policy.etag !== expectedEtag) throw new IamError('etag_conflict', 'Project IAM policy changed. Refresh and retry.', 409);
      const matches = (value: string) => value.toLowerCase() === member.toLowerCase();
      const unconditional = policy.bindings.filter(binding => binding.role === role && !binding.condition);
      const present = unconditional.some(binding => binding.members.some(matches));
      if ((action === 'grant') === present) return { noChange: true };
      const bindings = action === 'grant' ? withUnconditionalMember(policy.bindings, role, member) :
        policy.bindings.flatMap(binding => {
          if (binding.role !== role || binding.condition) return [binding];
          const members = binding.members.filter(value => !matches(value) && !value.startsWith('deleted:'));
          return members.length ? [{ ...binding, members }] : [];
        });
      return { write: async writeSignal => ({ policy: await port.setProjectPolicy(project, { ...policy, bindings }, writeSignal) }) };
    });
  }

  /**
   * People-first access change for one member, as one etag-checked read-modify-write through the same
   * guarded and audited `mutate` path as single bindings. The role diff is recomputed here from the
   * current policy and must equal the diff the user confirmed. Only unconditional bindings change.
   * Each granted or revoked role also gets its own `iam_binding_grant` / `iam_binding_revoke` audit row.
   */
  async function mutateMemberAccess(id: string, raw: unknown) {
    const { body, confirmed } = splitConfirmOverrides(raw);
    const input = parseIamMemberAccessRequest(body);
    const { action, member, preset, expectedEtag, confirmation } = input;
    const removing = action === 'remove' || confirmation.revoke.length > 0;
    const auditContext = { member, preset: preset ?? null, memberAction: action, grant: confirmation.grant, revoke: confirmation.revoke };
    return mutate(id, 'iam_member_access', input, confirmed, async (project, signal) => [
      ...[...confirmation.grant].map(role => basicRoleWarning(role, 'grant', member)),
      ...[...confirmation.revoke].map(role => basicRoleWarning(role, 'revoke', member)),
      escalationWarning(confirmation.grant),
      publicAccessWarning(member, confirmation.grant),
      externalIdentityWarning(member, confirmation.grant),
      removing && systemAccountWarning(member, 'remove access from this service account'),
      googleAgentWarning(member),
      removing && ownAccessWarning(member, 'changes the access of'),
      confirmation.revoke.includes('roles/owner') && await lastOwnerWarning(project, member, signal),
    ], async (project, signal) => {
      const policy = await port.getProjectPolicy(project, signal);
      if (!policy.etag || policy.etag !== expectedEtag) throw new IamError('etag_conflict', 'Project IAM policy changed. Refresh and retry.', 409);
      const current = memberUnconditionalRoles(policy.bindings, member);
      const diff = action === 'remove' ? planAccessRemoval(current) : planAccessPresetChange(current, preset!);
      const same = (left: string[], right: string[]) => left.length === right.length && left.every((role, i) => role === right[i]);
      if (!same(diff.grant, confirmation.grant) || !same(diff.revoke, confirmation.revoke)) {
        throw new IamError('confirmation_mismatch', 'Access for this member changed. Refresh and review the change again.', 409);
      }
      if (!diff.grant.length && !diff.revoke.length) return { noChange: true };
      const bindings = applyAccessRoleDiff(policy.bindings, member, diff);
      return { write: async writeSignal => ({
        policy: await port.setProjectPolicy(project, { ...policy, bindings }, writeSignal),
        grantedRoles: diff.grant,
        revokedRoles: diff.revoke,
      }) };
    }, auditContext, async (client, result) => {
      for (const role of result.grantedRoles ?? []) {
        await audit(client, id, 'iam_binding_grant', 'succeeded', { member, role, correlationId: result.correlationId, via: 'access_member' });
      }
      for (const role of result.revokedRoles ?? []) {
        await audit(client, id, 'iam_binding_revoke', 'succeeded', { member, role, correlationId: result.correlationId, via: 'access_member' });
      }
    });
  }

  async function createServiceAccount(id: string, raw: unknown) {
    const { body, confirmed } = splitConfirmOverrides(raw);
    const input = parseIamServiceAccountCreateRequest(body);
    return mutate(id, 'iam_sa_create', input, confirmed, async () => [], async project => ({
      write: async signal => ({ serviceAccount: await port.createServiceAccount(project, input, signal) }),
    }));
  }

  async function setServiceAccountState(id: string, email: string, raw: unknown) {
    const { body, confirmed } = splitConfirmOverrides(raw);
    const input = parseIamServiceAccountStateRequest(body, email);
    const disabling = input.action === 'disable';
    return mutate(id, disabling ? 'iam_sa_disable' : 'iam_sa_enable', input, confirmed, async () => [
      disabling && systemAccountWarning(email, 'disable this service account'),
    ], async (project, signal) => {
      const serviceAccount = await port.getServiceAccount(project, email, signal);
      if (serviceAccount.uniqueId !== input.expectedUniqueId || serviceAccount.email.toLowerCase() !== email.toLowerCase()) {
        throw new IamError('identity_changed', 'The service account identity changed.', 409);
      }
      if (Boolean(serviceAccount.disabled) === disabling) return { noChange: true };
      return { write: async writeSignal => {
        await port.setServiceAccountState(project, serviceAccount.uniqueId, input.action, writeSignal);
        return { serviceAccount: { ...serviceAccount, disabled: disabling } };
      } };
    });
  }

  return { get, check, mutateBinding, mutateMemberAccess, createServiceAccount, setServiceAccountState };
}
