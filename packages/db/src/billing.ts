import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { ActorContext } from '../../core/src/actor';
import {
  BillingError, parseBillingExportConfigInput, type BillingBudget, type BillingCosts,
  type BillingExportConfig, type BillingPort, type BillingSection, type CloudTargetBilling,
  type ProjectBillingInfo,
} from '../../core/src/billing';
import { isUuid } from '../../core/src';
import { isLockNotAvailable, queuedBehindChanges, waitBrieflyForLocks } from './change-queue';
import { hiddenTargetsOf, refuseHidden } from './project-reach';

const TIER_ONE_TTL_MS = 15 * 60_000;
const COOLDOWN_MS = 5 * 60_000;
const LEASE_MS = 90_000;
const key = 'organization_id = $1 AND cloud_target_id = $2';

interface Snapshot {
  config_revision: string | null;
  connection: BillingSection<ProjectBillingInfo> | null;
  budgets: BillingSection<BillingBudget[]> | null;
  costs: BillingSection<BillingCosts> | null;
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

function observedSection<T>(data: T | null, observedAt: string, linked = true): BillingSection<T> {
  return { status: linked ? 'available' : 'unlinked', data, stale: false, observedAt };
}

export async function invalidateProjectBillingCache(db: Pool | PoolClient, projectId: string) {
  await db.query(`UPDATE billing_cost_snapshots s SET
    connection = jsonb_set(s.connection, '{stale}', 'true'),
    budgets = jsonb_set(s.budgets, '{stale}', 'true'),
    costs = jsonb_set(s.costs, '{stale}', 'true'),
    observed_at = NULL, next_refresh_at = NULL, refresh_token = NULL, refresh_expires_at = NULL
    WHERE EXISTS (SELECT 1 FROM cloud_targets ct
      WHERE (ct.organization_id, ct.id) = (s.organization_id, s.cloud_target_id) AND ct.project_id = $1)
      OR EXISTS (SELECT 1 FROM billing_export_configs c
      WHERE (c.organization_id, c.cloud_target_id) = (s.organization_id, s.cloud_target_id) AND c.billing_project_id = $1)`,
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
    const { rows: [config] } = await client.query<BillingExportConfig>(
      `SELECT billing_project_id AS "billingProjectId", dataset_id AS "datasetId", table_name AS "tableName",
        revision, updated_at AS "updatedAt", updated_by AS "updatedBy" FROM billing_export_configs WHERE ${key}`, values,
    );
    const { rows: [snapshot] } = await client.query<Snapshot>(
      `SELECT * FROM billing_cost_snapshots WHERE ${key}`, values,
    );
    const connection = snapshot?.connection ?? emptySection<ProjectBillingInfo>();
    const budgets = snapshot?.budgets ?? emptySection<BillingBudget[]>();
    const costs = (config && snapshot?.config_revision === config.revision && snapshot.costs) || emptySection<BillingCosts>();
    const view: CloudTargetBilling = {
      cloudTargetId: id,
      config: config ? { ...config, updatedAt: new Date(config.updatedAt).toISOString() } : null,
      connection: target.disconnected ? staleSection(connection) : connection,
      budgets: target.disconnected ? staleSection(budgets) : budgets,
      costs: target.disconnected ? staleSection(costs) : costs,
      attemptedAt: snapshot?.attempted_at?.toISOString() ?? null,
      nextRefreshAt: snapshot?.next_refresh_at?.toISOString() ?? null,
    };
    return { target, snapshot, view, values };
  }

  function assertConnected(target: { disconnected: boolean }) {
    if (target.disconnected) throw new BillingError('target_disconnected', 'Project is disconnected.', 409);
  }

  async function audit(client: PoolClient, values: string[], action: string, details: object, outcome = 'succeeded') {
    await client.query(
      `INSERT INTO audit_log (organization_id, cloud_target_id, actor, action, outcome, details)
       VALUES ($1, $2, $3, $4, $5, $6)`, [...values, actor.actor, action, outcome, details],
    );
  }

  async function invalidateCosts(client: PoolClient, values: string[], revision: string | null) {
    await client.query(
      `UPDATE billing_cost_snapshots SET config_revision = $3, costs = NULL,
       refresh_token = NULL, refresh_expires_at = NULL WHERE ${key}`, [...values, revision],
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
    if (connection.error) {
      budgets = staleSection(view.budgets);
    } else if (!account) {
      budgets = observedSection<BillingBudget[]>(null, clock().toISOString(), false);
    } else {
      const previousBudgets = view.connection.data?.billingAccountName === account ? view.budgets : emptySection<BillingBudget[]>();
      try {
        budgets = observedSection(await port.listBudgets(target, account), clock().toISOString());
      } catch (error) {
        budgets = failedSection(previousBudgets, error);
      }
    }
    return { connection, budgets };
  }

  async function tierTwo(target: { projectId: string }, view: CloudTargetBilling, now: Date) {
    if (!view.config) return view.costs;
    const { billingProjectId, datasetId, tableName } = view.config;
    const invoiceMonth = now.toISOString().slice(0, 7).replace('-', '');
    try {
      const costs = await port.readCosts(target, { billingProjectId, datasetId, tableName }, invoiceMonth);
      return observedSection(costs, clock().toISOString());
    } catch (error) {
      return failedSection(view.costs, error);
    }
  }

  /**
   * Reading the page (`refresh` false) never waits for a running change: it shows what is stored.
   * A refresh the user asked for answers `waiting_for_change` instead (see `refresh` below).
   */
  async function observe(id: string, refresh: boolean): Promise<CloudTargetBilling> {
    const started = await transaction(async client => {
      const state = await load(client, id);
      const { target, snapshot, view, values } = state;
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
           (organization_id, cloud_target_id, config_revision, refresh_token, refresh_expires_at, attempted_at, next_refresh_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (organization_id, cloud_target_id) DO UPDATE SET
           config_revision = EXCLUDED.config_revision, refresh_token = EXCLUDED.refresh_token,
           refresh_expires_at = EXCLUDED.refresh_expires_at,
           attempted_at = COALESCE(EXCLUDED.attempted_at, billing_cost_snapshots.attempted_at),
           next_refresh_at = COALESCE(EXCLUDED.next_refresh_at, billing_cost_snapshots.next_refresh_at)`,
        [...values, view.config?.revision ?? null, token, new Date(now.getTime() + LEASE_MS),
          refresh ? now : null, refresh ? new Date(now.getTime() + COOLDOWN_MS) : null],
      );
      return { state, token, now };
    }, true).catch(async error => {
      if (refresh || !isLockNotAvailable(error)) throw error;
      return { state: await load(pool, id, false), token: undefined, now: undefined };
    });

    const { state: { target, view, values }, token, now } = started;
    if (!token || !now) return view;
    const [{ connection, budgets }, costs] = await Promise.all([
      tierOne(target, view),
      refresh ? tierTwo(target, view, now) : view.costs,
    ]);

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
      if (current.target.disconnected || current.snapshot?.refresh_token !== token ||
          current.view.config?.revision !== view.config?.revision ||
          current.snapshot.config_revision !== (view.config?.revision ?? null)) {
        if (refresh) throw new BillingError('configuration_changed', 'Billing configuration or refresh lease changed.', 409);
        return current.view;
      }
      await client.query(
        `UPDATE billing_cost_snapshots SET connection = $3, budgets = $4, costs = $5, observed_at = $6,
         refresh_token = NULL, refresh_expires_at = NULL WHERE ${key}`,
        [...values, connection, budgets, view.config && (refresh || current.snapshot.costs) ? costs : null, clock()],
      );
      if (refresh) {
        const details = { connection: connection.status, budgets: budgets.status, costs: costs.status };
        const failed = connection.error || budgets.error || costs.error;
        await audit(client, values, 'billing_refresh', details, failed ? 'failed' : 'succeeded');
      }
      return (await load(client, id)).view;
    }
  }

  async function resolveEnableTargets(view: CloudTargetBilling): Promise<CloudTargetBilling> {
    const hidden = hiddenTargetsOf(actor);
    const sections = [view.connection, view.budgets, view.costs];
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
    return { ...view, connection: resolve(view.connection), budgets: resolve(view.budgets), costs: resolve(view.costs) };
  }

  /** A change of billing settings that meets a running change in the project answers `waiting_for_change`. */
  const queued = <T>(id: string, run: () => Promise<T>) =>
    queuedBehindChanges(pool, { organizationId: actor.organizationId, cloudTargetId: id, hiddenCloudTargetIds: hiddenTargetsOf(actor) }, run);

  return {
    get: async (id: string) => resolveEnableTargets(await observe(id, false)),

    async saveConfig(id: string, input: unknown) {
      const config = parseBillingExportConfigInput(input);
      return queued(id, () => transaction(async client => {
        const { target, values } = await load(client, id);
        assertConnected(target);
        const revision = randomUUID();
        await client.query(
          `INSERT INTO billing_export_configs (organization_id, cloud_target_id, billing_project_id, dataset_id,
              table_name, revision, updated_at, updated_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           ON CONFLICT (organization_id, cloud_target_id) DO UPDATE SET billing_project_id = EXCLUDED.billing_project_id,
              dataset_id = EXCLUDED.dataset_id, table_name = EXCLUDED.table_name, revision = EXCLUDED.revision,
              updated_at = EXCLUDED.updated_at, updated_by = EXCLUDED.updated_by`,
          [...values, config.billingProjectId, config.datasetId, config.tableName, revision, clock(), actor.actor],
        );
        await invalidateCosts(client, values, revision);
        await audit(client, values, 'billing_export_config_saved', { ...config, revision });
        return (await load(client, id)).view;
      }, true));
    },

    async clearConfig(id: string) {
      return queued(id, () => transaction(async client => {
        const { values, view } = await load(client, id);
        await client.query(`DELETE FROM billing_export_configs WHERE ${key}`, values);
        await invalidateCosts(client, values, null);
        await audit(client, values, 'billing_export_config_cleared', { revision: view.config?.revision ?? null });
        return (await load(client, id)).view;
      }, true));
    },

    async refresh(id: string) {
      return resolveEnableTargets(await queued(id, () => observe(id, true)));
    },
  };
}
