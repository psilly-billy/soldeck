import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { ActorContext } from '../../core/src/actor';
import {
  BillingError, type BillingBudget, type BillingPort, type BillingSection, type CloudTargetBilling,
  type ProjectBillingInfo,
} from '../../core/src/billing';
import {
  BUDGET_NAME_PATTERN, BUDGET_OWNERS_FIXED, MAX_PROJECT_BUDGETS, budgetNotFoundError, parseBudgetAlert, parseBudgetDelete, parseBudgetUpdate,
  type BudgetAccess, type ParsedBudgetAlert,
} from '../../core/src/budget-alerts';
import { isUuid } from '../../core/src';
import { isLockNotAvailable, queuedBehindChanges, waitBrieflyForLocks } from './change-queue';
import { hiddenTargetsOf, refuseHidden } from './project-reach';

const TIER_ONE_TTL_MS = 15 * 60_000;
const COOLDOWN_MS = 5 * 60_000;
const LEASE_MS = 90_000;
const key = 'organization_id = $1 AND cloud_target_id = $2';

/*
 * `billing_cost_snapshots.config_revision` and `.costs`, and the table `billing_export_configs`,
 * belonged to the BigQuery actual-costs view removed in 0.1.0-alpha.5. They stay in the schema
 * (no migration drops them) and nothing reads or writes them.
 */

interface Snapshot {
  connection: BillingSection<ProjectBillingInfo> | null;
  budgets: BillingSection<BillingBudget[]> | null;
  budget_access: BudgetAccess | null;
  observed_at: Date | null;
  attempted_at: Date | null;
  next_refresh_at: Date | null;
  refresh_token: string | null;
  refresh_expires_at: Date | null;
}

function emptySection<T>(): BillingSection<T> {
  return { status: 'unavailable', data: null, stale: false, observedAt: null };
}

function staleSection<T>(section: BillingSection<T>): BillingSection<T> {
  return { ...section, stale: true };
}

function failedSection<T>(previous: BillingSection<T>, error: unknown): BillingSection<T> {
  const failure = error instanceof BillingError
    ? { error: error.message, code: error.code, guidance: error.guidance }
    : { error: 'Billing data could not be read.', code: 'provider_unavailable' as const };
  return { ...previous, status: 'unavailable', stale: previous.observedAt !== null, error: failure };
}

/** Budgets cached before Soldeck could change them carry no etag or rights: until the next read, nothing is offered. */
function withBudgetFields(section: BillingSection<BillingBudget[]>): BillingSection<BillingBudget[]> {
  if (!section.data) return section;
  return { ...section, data: section.data.map((budget: Partial<BillingBudget> & Omit<BillingBudget, 'etag' | 'emailProjectOwners' | 'editable' | 'deletable'>) => ({
    ...budget, etag: budget.etag ?? null, emailProjectOwners: budget.emailProjectOwners ?? false,
    editable: budget.editable ?? false, deletable: budget.deletable ?? false,
  })) };
}

function observedSection<T>(data: T | null, observedAt: string, linked = true): BillingSection<T> {
  return { status: linked ? 'available' : 'unlinked', data, stale: false, observedAt };
}

export async function invalidateProjectBillingCache(db: Pool | PoolClient, projectId: string) {
  await db.query(`UPDATE billing_cost_snapshots s SET
    connection = jsonb_set(s.connection, '{stale}', 'true'),
    budgets = jsonb_set(s.budgets, '{stale}', 'true'),
    observed_at = NULL, next_refresh_at = NULL, refresh_token = NULL, refresh_expires_at = NULL
    WHERE EXISTS (SELECT 1 FROM cloud_targets ct
      WHERE (ct.organization_id, ct.id) = (s.organization_id, s.cloud_target_id) AND ct.project_id = $1)`,
  [projectId]);
}

export function billing(pool: Pool, actor: ActorContext, port: BillingPort, options: { now?: () => Date } = {}) {
  const clock = options.now ?? (() => new Date());

  /** `brief`: gives up after a short wait for the project row instead of blocking behind a running change (change-queue.ts). */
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

  /** `lock: false` only reads (for showing the page while a change holds the project row). */
  async function load(client: Pool | PoolClient, id: string, lock = true) {
    const missing = () => new BillingError('not_found', 'Project was not found.', 404);
    if (!isUuid(id)) throw missing();
    // A project the account cannot reach is answered like one that does not exist.
    await refuseHidden(client, actor, id, missing);
    const values = [actor.organizationId, id];
    // Every billing writer locks the target first. Disconnect takes the same row lock.
    const { rows: [target] } = await client.query<{ projectId: string; disconnected: boolean }>(
      `SELECT project_id AS "projectId", disconnected_at IS NOT NULL AS disconnected
       FROM cloud_targets WHERE organization_id = $1 AND id = $2 ${lock ? 'FOR UPDATE' : ''}`, values,
    );
    if (!target) throw missing();
    const { rows: [snapshot] } = await client.query<Snapshot>(
      `SELECT connection, budgets, budget_access, observed_at, attempted_at, next_refresh_at, refresh_token, refresh_expires_at
       FROM billing_cost_snapshots WHERE ${key}`, values,
    );
    const connection = snapshot?.connection ?? emptySection<ProjectBillingInfo>();
    const budgets = withBudgetFields(snapshot?.budgets ?? emptySection<BillingBudget[]>());
    const view: CloudTargetBilling = {
      cloudTargetId: id,
      connection: target.disconnected ? staleSection(connection) : connection,
      budgets: target.disconnected ? staleSection(budgets) : budgets,
      attemptedAt: snapshot?.attempted_at?.toISOString() ?? null,
      nextRefreshAt: snapshot?.next_refresh_at?.toISOString() ?? null,
      budgetAccess: snapshot?.budget_access ?? null,
    };
    return { target, snapshot, view, values };
  }

  function assertConnected(target: { disconnected: boolean }) {
    if (target.disconnected) throw new BillingError('target_disconnected', 'Project is disconnected.', 409);
  }

  async function audit(client: Pool | PoolClient, values: string[], action: string, details: object, outcome = 'succeeded') {
    await client.query(
      `INSERT INTO audit_log (organization_id, cloud_target_id, actor, action, outcome, details)
       VALUES ($1, $2, $3, $4, $5, $6)`, [...values, actor.actor, action, outcome, details],
    );
  }

  async function tierOne(target: { projectId: string }, view: CloudTargetBilling) {
    let connection: BillingSection<ProjectBillingInfo>;
    try {
      const info = await port.readBillingInfo(target);
      connection = observedSection(info, clock().toISOString(), Boolean(info.billingAccountName));
    } catch (error) {
      connection = failedSection(view.connection, error);
    }

    const account = connection.data?.billingAccountName;
    let budgets: BillingSection<BillingBudget[]>;
    let budgetAccess: BudgetAccess | null = null;
    if (connection.error) {
      budgets = staleSection(view.budgets);
      budgetAccess = view.budgetAccess;
    } else if (!account) {
      budgets = observedSection<BillingBudget[]>(null, clock().toISOString(), false);
    } else {
      const previousBudgets = view.connection.data?.billingAccountName === account ? view.budgets : emptySection<BillingBudget[]>();
      const listed = (async () => port.listBudgets(target, account))();
      // The rights only decide which buttons are offered: when they cannot be read they are unknown, and the read goes on.
      const access = (async () => port.readBudgetAccess(target, account))().catch(() => null);
      try {
        budgets = observedSection(await listed, clock().toISOString());
      } catch (error) {
        budgets = failedSection(previousBudgets, error);
      }
      budgetAccess = await access;
    }
    return { connection, budgets, budgetAccess };
  }

  /**
   * Reading the page (`refresh` false) never waits for a running change: it shows what is stored.
   * A refresh the user asked for answers `waiting_for_change` instead (see `refresh` below).
   */
  async function observe(id: string, refresh: boolean): Promise<CloudTargetBilling> {
    const started = await transaction(async client => {
      const state = await load(client, id);
      const { target, snapshot, values } = state;
      const now = clock();
      if (refresh) assertConnected(target);
      if (target.disconnected || (!refresh && snapshot?.observed_at &&
          now.getTime() - snapshot.observed_at.getTime() < TIER_ONE_TTL_MS)) {
        return { state };
      }
      if (snapshot?.refresh_token && snapshot.refresh_expires_at && snapshot.refresh_expires_at > now) {
        if (refresh) throw new BillingError('refresh_in_progress', 'Billing refresh is in progress.', 409);
        return { state };
      }
      if (refresh && snapshot?.next_refresh_at && snapshot.next_refresh_at > now) {
        const retryAfter = Math.ceil((snapshot.next_refresh_at.getTime() - now.getTime()) / 1000);
        throw new BillingError('refresh_rate_limited', 'Billing refresh is cooling down.', 429, undefined, retryAfter);
      }
      const token = randomUUID();
      await client.query(
        `INSERT INTO billing_cost_snapshots
           (organization_id, cloud_target_id, refresh_token, refresh_expires_at, attempted_at, next_refresh_at)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (organization_id, cloud_target_id) DO UPDATE SET
           refresh_token = EXCLUDED.refresh_token, refresh_expires_at = EXCLUDED.refresh_expires_at,
           attempted_at = COALESCE(EXCLUDED.attempted_at, billing_cost_snapshots.attempted_at),
           next_refresh_at = COALESCE(EXCLUDED.next_refresh_at, billing_cost_snapshots.next_refresh_at)`,
        [...values, token, new Date(now.getTime() + LEASE_MS),
          refresh ? now : null, refresh ? new Date(now.getTime() + COOLDOWN_MS) : null],
      );
      return { state, token };
    }, true).catch(async error => {
      if (refresh || !isLockNotAvailable(error)) throw error;
      return { state: await load(pool, id, false), token: undefined };
    });

    const { state: { target, view, values }, token } = started;
    if (!token) return view;
    const { connection, budgets, budgetAccess } = await tierOne(target, view);

    return transaction(async client => {
      const current = await load(client, id);
      if (refresh) assertConnected(current.target);
      return store(client, current);
    }, true).catch(async error => {
      if (!isLockNotAvailable(error)) throw error;
      // A change started in the project meanwhile: give the refresh back (no lease, no cooldown).
      await pool.query(`UPDATE billing_cost_snapshots SET refresh_token = NULL, refresh_expires_at = NULL,
        next_refresh_at = CASE WHEN $4 THEN NULL ELSE next_refresh_at END WHERE ${key} AND refresh_token = $3`,
      [...values, token, refresh]).catch(() => undefined);
      if (refresh) throw error;
      return (await load(pool, id, false)).view;
    });

    async function store(client: PoolClient, current: Awaited<ReturnType<typeof load>>) {
      if (current.target.disconnected || current.snapshot?.refresh_token !== token) {
        if (refresh) throw new BillingError('configuration_changed', 'The billing refresh was interrupted. Refresh again.', 409);
        return current.view;
      }
      await client.query(
        `UPDATE billing_cost_snapshots SET connection = $3, budgets = $4, budget_access = $6, observed_at = $5,
         refresh_token = NULL, refresh_expires_at = NULL WHERE ${key}`,
        [...values, connection, budgets, clock(), budgetAccess === null ? null : JSON.stringify(budgetAccess)],
      );
      if (refresh) {
        const details = { connection: connection.status, budgets: budgets.status };
        const failed = connection.error || budgets.error;
        await audit(client, values, 'billing_refresh', details, failed ? 'failed' : 'succeeded');
      }
      return (await load(client, id)).view;
    }
  }

  async function resolveEnableTargets(view: CloudTargetBilling): Promise<CloudTargetBilling> {
    const hidden = hiddenTargetsOf(actor);
    const sections = [view.connection, view.budgets];
    const projects = [...new Set(sections.flatMap(section => {
      const projectId = section.error?.guidance?.enableApi?.projectId;
      return projectId ? [projectId] : [];
    }))];
    if (!projects.length) return view;
    const { rows } = await pool.query<{ id: string; projectId: string }>(
      `SELECT id, project_id AS "projectId" FROM cloud_targets
       WHERE organization_id = $1 AND project_id = ANY($2::text[]) AND disconnected_at IS NULL
         AND NOT (id = ANY($3::uuid[]))`,
      [actor.organizationId, projects, hidden],
    );
    const connected = new Map(rows.map(row => [row.projectId, row.id]));
    function resolve<T>(section: BillingSection<T>): BillingSection<T> {
      const guidance = section.error?.guidance;
      if (!section.error || !guidance?.enableApi) return section;
      const { projectId, serviceName } = guidance.enableApi;
      const cloudTargetId = connected.get(projectId);
      const enableApi = { projectId, serviceName, ...(cloudTargetId && { cloudTargetId }) };
      return { ...section, error: { ...section.error, guidance: { ...guidance, enableApi } } };
    }
    return { ...view, connection: resolve(view.connection), budgets: resolve(view.budgets) };
  }

  /** A refresh that meets a running change in the project answers `waiting_for_change`. */
  const queued = <T>(id: string, run: () => Promise<T>) =>
    queuedBehindChanges(pool, { organizationId: actor.organizationId, cloudTargetId: id, hiddenCloudTargetIds: hiddenTargetsOf(actor) }, run);

  /** The billing account linked to the project now, asked of Google: a cached one may have changed. */
  async function linkedAccount(target: { projectId: string }): Promise<string> {
    const { billingAccountName } = await port.readBillingInfo(target);
    if (!billingAccountName) {
      throw new BillingError('billing_unlinked', 'This project has no billing account linked. Link one in Google Cloud first.', 409);
    }
    return billingAccountName;
  }

  /**
   * The budget `name` names, among this project's own budgets as Google lists them now. A name of
   * another billing account, another project's budget or one Google no longer has is answered
   * "Budget not found.", so this route can never change a budget that is not this project's.
   */
  async function ownBudget(target: { projectId: string }, account: string, name: string): Promise<BillingBudget> {
    if (!BUDGET_NAME_PATTERN.test(name) || !name.startsWith(`${account}/budgets/`)) throw budgetNotFoundError();
    const budget = (await port.listBudgets(target, account)).find(item => item.name === name);
    if (!budget) throw budgetNotFoundError();
    return budget;
  }

  function alertDetails(alert: ParsedBudgetAlert) {
    return {
      displayName: alert.displayName, amount: alert.amount, emailProjectOwners: alert.emailProjectOwners,
      thresholds: alert.thresholds.map(({ percent, forecast }) => ({ percent, forecast })),
    };
  }

  type BudgetChange = { budget: BillingBudget | null; billing: CloudTargetBilling };

  /**
   * Budget changes go straight to Google: Soldeck stores no budget of its own. Afterwards the cached
   * billing figures are dropped and read again, whatever the refresh cooldown says, so the page shows
   * what Google holds now.
   */
  async function changeBudget(id: string, action: 'create' | 'update' | 'delete', raw: unknown): Promise<BudgetChange> {
    const { target, values, view } = await load(pool, id, false);
    assertConnected(target);
    const request = action === 'create' ? { alert: parseBudgetAlert(raw, target.projectId), name: null, etag: null }
      : action === 'update' ? parseBudgetUpdate(raw, target.projectId)
        : { ...parseBudgetDelete(raw), alert: null, etag: null };
    const account = await linkedAccount(target);

    let details: Record<string, unknown>;
    // Sent with the amount when known: Google wants the account's currency on a create, the budget's own on an edit.
    let currency: string | null;
    if (request.name === null) {
      const own = (await port.listBudgets(target, account)).filter(budget => budget.scope === 'project');
      if (own.length >= MAX_PROJECT_BUDGETS) {
        throw new BillingError('budget_limit_reached',
          `This project already has ${MAX_PROJECT_BUDGETS} budgets of its own. Delete one before adding another.`, 409);
      }
      currency = view.connection.data?.billingAccountName === account ? view.budgetAccess?.currency ?? null : null;
      currency ??= await (async () => (await port.readBudgetAccess(target, account)).currency)().catch(() => null);
      details = { ...alertDetails(request.alert!), currency };
    } else {
      const current = await ownBudget(target, account, request.name);
      if (action === 'update' && !current.editable) {
        throw new BillingError('budget_not_editable', current.deletable
          ? 'Soldeck edits only monthly budgets with a set amount. Change this budget in Google Cloud.'
          : 'This budget covers more than this project. Change it in Google Cloud.', 409);
      }
      if (action === 'delete' && !current.deletable) {
        throw new BillingError('budget_not_editable', 'This budget covers more than this project. Delete it in Google Cloud.', 409);
      }
      if (request.alert) {
        const asked = typeof raw === 'object' && raw !== null ? (raw as { emailProjectOwners?: unknown }).emailProjectOwners : undefined;
        if (typeof asked === 'boolean' && asked !== current.emailProjectOwners) throw new BillingError('invalid_request', BUDGET_OWNERS_FIXED, 400);
        // Left out, it stays as it is, and the Activity entry says what the budget has.
        request.alert.emailProjectOwners = current.emailProjectOwners;
      }
      currency = current.amount.type === 'specified' ? current.amount.money.currency : null;
      details = { budgetName: request.name, ...(request.alert ? { ...alertDetails(request.alert), currency } : { displayName: current.displayName }) };
    }

    const event = `billing_budget_${action}`;
    const correlationId = randomUUID();
    const entry = (outcome: string, extra: object = {}) =>
      audit(pool, values, event, { correlationId, projectId: target.projectId, ...details, ...extra }, outcome);
    await entry('requested');
    let budget: BillingBudget | null = null;
    try {
      if (action === 'create') budget = await port.createBudget(target, account, request.alert!, currency);
      else if (action === 'update') budget = await port.updateBudget(target, request.name!, request.alert!, request.etag, currency);
      else await port.deleteBudget(target, request.name!);
    } catch (error) {
      const failure = error instanceof BillingError ? error
        : new BillingError('provider_error', 'Google Cloud did not answer the budget change. Refresh to see whether it was made.', 502);
      await entry('failed', { code: failure.code, errorMessage: failure.message });
      await invalidateProjectBillingCache(pool, target.projectId);
      throw failure;
    }
    await entry('succeeded', budget ? { budgetName: budget.name } : {});
    await invalidateProjectBillingCache(pool, target.projectId);
    return { budget, billing: await resolveEnableTargets(await observe(id, false)) };
  }

  return {
    get: async (id: string) => resolveEnableTargets(await observe(id, false)),

    /** Creates a monthly budget for this project alone (`BudgetAlertInput`). */
    createBudget: (cloudTargetId: string, input: unknown) => changeBudget(cloudTargetId, 'create', input),
    /** Edits one of this project's own budgets: `{ name, etag?, ...BudgetAlertInput }`. */
    updateBudget: (cloudTargetId: string, input: unknown) => changeBudget(cloudTargetId, 'update', input),
    /** Deletes one of this project's own budgets: `{ name }`. */
    deleteBudget: (cloudTargetId: string, input: unknown) => changeBudget(cloudTargetId, 'delete', input),

    async refresh(id: string) {
      return resolveEnableTargets(await queued(id, () => observe(id, true)));
    },
  };
}
