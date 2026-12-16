/**
 * The database setup of a Blueprint launch, as the database records know it: where each launch's
 * setup stands, which launches it runs for, and the hooks the structural worker calls
 * (docs/blueprints.md). The setup itself runs in `blueprint-setup.ts`; it needs Google Cloud, these
 * need only the records.
 *
 * Where a setup stands is read from its Activity entries (`details.launchId`), so it needs no table
 * of its own: each failed try (`blueprint_setup_failed`, the last allowed one marked `final`), the
 * follow-up change it requested (`blueprint_setup_completed`, with the change's id), a hold that
 * waits for your decision (`blueprint_setup_waiting`) and "Try setup again" (`blueprint_setup_retry`).
 *
 * A launch's setup runs when its database, its main service and every secret the setup fills are
 * applied and healthy, it has not requested its follow-up change yet (or that change failed or was
 * discarded and you chose "Try setup again"), and it has not stopped after its last allowed try. A
 * launch made before Blueprints set up their database lacks those secrets and has no setup.
 *
 * The launch's image belongs to the setup: as long as the setup has not connected the main service,
 * no change of that service deploys it (`blueprintSetupHoldsImage`). Only the setup's follow-up
 * change does, once applied.
 */
import type { Pool, PoolClient } from 'pg';
import type { PgBoss } from 'pg-boss';
import {
  BLUEPRINT_SETUP_MAX_TRIES, blueprintSetup, blueprintSetups, type BlueprintId, type BlueprintResource, type BlueprintSetupPreview, type BlueprintSetupState,
  type BlueprintSetupStatus,
} from '../../../core/src/blueprints';

export type { BlueprintSetupState, BlueprintSetupStatus } from '../../../core/src/blueprints';

/** The queue of the setup sweep: a job without data, sent when a change is applied, on "Try setup again", and every minute. */
export const BLUEPRINT_SETUP_QUEUE = 'blueprint-database-setup';

export { BLUEPRINT_SETUP_MAX_TRIES };
const MAX_RETRY_WAIT_MINUTES = 60;

/** The minutes the next try waits after `failures` failed tries: 1, 2, 4… at most an hour. */
export function blueprintSetupRetryMinutes(failures: number): number {
  return failures <= 0 ? 0 : Math.min(MAX_RETRY_WAIT_MINUTES, 2 ** (failures - 1));
}

export const SETUP_AUDIT_ACTIONS = ['blueprint_setup_failed', 'blueprint_setup_completed', 'blueprint_setup_waiting', 'blueprint_setup_retry'] as const;

export interface SetupMember {
  key: string;
  id: string;
  name: string;
  resourceType: BlueprintResource['resourceType'];
  spec: Record<string, unknown>;
  appliedSpec: Record<string, unknown> | null;
  status: string;
  computeDriver: string | null;
  released: boolean;
}

/** Where a launch's setup stands, from its Activity entries. */
export interface SetupHistory {
  /** Failed tries since the launch, the last follow-up change or the last "Try setup again". */
  failures: number;
  lastFailureAt: Date | null;
  /** The reason the last failed try gave (never a value). */
  lastReason: string | null;
  /** The last failed try was the last allowed one: Soldeck no longer tries by itself. */
  stopped: boolean;
  /** The follow-up change the setup requested last, or null. */
  followUpChangeId: string | null;
  /** "Try setup again" was chosen since the last follow-up change (or since the launch). */
  retryRequested: boolean;
  retryRequestedAt: Date | null;
  /** Why the setup waits for a decision (a copied database, a records-copy hold), or null. */
  waitingReason: string | null;
  /** The secret versions earlier tries of this setup wrote and handed to a follow-up change, by secret name. */
  writtenVersions: Record<string, string[]>;
}

interface LaunchRow {
  organizationId: string;
  environmentId: string;
  launchId: string;
  blueprintId: BlueprintId;
  actor: string;
  /** The launch's change (the one that created its resources). */
  changeId: string;
  cloudTargetId: string;
}

export interface PendingSetup extends LaunchRow {
  members: SetupMember[];
  setup: BlueprintSetupPreview;
  /** The members by role: the database, the main service and each secret the setup fills, by name. */
  database: SetupMember;
  service: SetupMember;
  secrets: SetupMember[];
  history: SetupHistory;
}

const setupBlueprintIds = Object.keys(blueprintSetups);
const setupSecretKeys = [...new Set(Object.values(blueprintSetups).flatMap(setup => setup!.secrets.map(secret => secret.key)))];

/** The members as the catalogue reads them (`blueprintSetup`): key, kind and stored spec. */
const asResources = (members: readonly SetupMember[]) =>
  members.map(member => ({ key: member.key, resourceType: member.resourceType, spec: member.spec })) as unknown as BlueprintResource[];

async function launchMembers(db: Pool | PoolClient, organizationId: string, launchId: string): Promise<SetupMember[]> {
  const { rows } = await db.query<SetupMember>(`
    SELECT br.resource_key AS key, mr.id, mr.name, mr.resource_type AS "resourceType", mr.spec, mr.applied_spec AS "appliedSpec",
      mr.status, mr.compute_driver AS "computeDriver", mr.released_at IS NOT NULL AS released
    FROM blueprint_launch_resources br
    JOIN managed_resources mr ON (mr.organization_id, mr.id) = (br.organization_id, br.managed_resource_id)
    WHERE br.organization_id = $1 AND br.launch_id = $2 ORDER BY br.ordinal`, [organizationId, launchId]);
  return rows;
}

/** Where a launch's setup stands (see the file comment). */
export async function setupHistory(db: Pool | PoolClient, organizationId: string, environmentId: string,
  launchId: string): Promise<SetupHistory> {
  const { rows } = await db.query<{ action: typeof SETUP_AUDIT_ACTIONS[number]; at: Date; details: Record<string, unknown> }>(`
    SELECT action, occurred_at AS at, details FROM audit_log
    WHERE organization_id = $1 AND environment_id = $2 AND action = ANY($3::text[]) AND details->>'launchId' = $4
    ORDER BY id`, [organizationId, environmentId, SETUP_AUDIT_ACTIONS, launchId]);
  const history: SetupHistory = {
    failures: 0, lastFailureAt: null, lastReason: null, stopped: false, followUpChangeId: null,
    retryRequested: false, retryRequestedAt: null, waitingReason: null, writtenVersions: {},
  };
  for (const { action, at, details } of rows) {
    if (action === 'blueprint_setup_failed') {
      history.failures += 1;
      history.lastFailureAt = at;
      history.lastReason = typeof details.reason === 'string' ? details.reason : null;
      history.stopped = details.final === true;
      history.waitingReason = null;
    } else if (action === 'blueprint_setup_completed') {
      history.followUpChangeId = typeof details.changeId === 'string' ? details.changeId : null;
      for (const secret of Array.isArray(details.secrets) ? details.secrets as { name?: unknown; version?: unknown }[] : []) {
        if (typeof secret?.name === 'string' && typeof secret.version === 'string') {
          (history.writtenVersions[secret.name] ??= []).push(secret.version);
        }
      }
      Object.assign(history, { failures: 0, lastFailureAt: null, lastReason: null, stopped: false, retryRequested: false, waitingReason: null });
    } else if (action === 'blueprint_setup_retry') {
      Object.assign(history, { failures: 0, lastFailureAt: null, lastReason: null, stopped: false, retryRequested: true,
        retryRequestedAt: at, waitingReason: null });
    } else {
      history.waitingReason = typeof details.reason === 'string' ? details.reason : null;
    }
  }
  return history;
}

/**
 * Made in Google Cloud and no change of it running: applied once, and healthy, or failed in a later
 * change (the follow-up change that failed leaves the main service so; trying again saves it again).
 */
const ready = (member: SetupMember | undefined): member is SetupMember =>
  Boolean(member && !member.released && (member.status === 'healthy' || member.status === 'failed') && member.appliedSpec);

/** A secret holds a value: set from its Secret page, or written by an earlier setup that requested its follow-up change. */
export const holdsValue = (member: SetupMember) => [member.spec, member.appliedSpec]
  .some(spec => spec?.hasValue === true || (typeof spec?.version === 'string' && spec.version !== ''));

/**
 * The value a secret holds is one an earlier try of this setup wrote (its follow-up change failed or
 * was discarded), not one set by hand: its recorded version is one the setup's completion recorded.
 */
export const holdsEarlierSetupValue = (member: SetupMember, history: Pick<SetupHistory, 'writtenVersions'>) => {
  const version = member.spec?.version ?? member.appliedSpec?.version;
  return typeof version === 'string' && (history.writtenVersions[member.name] ?? []).includes(version);
};

interface LaunchSetup extends LaunchRow {
  members: SetupMember[];
  setup: BlueprintSetupPreview;
  database: SetupMember | undefined;
  service: SetupMember | undefined;
  secrets: (SetupMember | undefined)[];
  history: SetupHistory;
  followUpStatus: string | null;
}

async function launchSetup(db: Pool | PoolClient, row: LaunchRow): Promise<LaunchSetup | null> {
  const members = await launchMembers(db, row.organizationId, row.launchId);
  const setup = blueprintSetup(row.blueprintId, asResources(members));
  if (!setup) return null;
  const byName = (name: string) => members.find(member => member.name === name);
  const history = await setupHistory(db, row.organizationId, row.environmentId, row.launchId);
  const { rows: [followUp] } = history.followUpChangeId
    ? await db.query<{ status: string }>('SELECT status FROM structural_changes WHERE organization_id = $1 AND id = $2',
      [row.organizationId, history.followUpChangeId])
    : { rows: [] };
  return {
    ...row, members, setup, database: byName(setup.database), service: byName(setup.service),
    secrets: setup.secrets.map(secret => byName(secret.name)), history, followUpStatus: followUp?.status ?? (history.followUpChangeId ? 'discarded' : null),
  };
}

const activeChangeStatuses = ['planning', 'awaiting_confirmation', 'applying', 'recovery_required'];

/** Where one launch's setup stands. */
function stateOf(launch: LaunchSetup): BlueprintSetupState {
  const { history, followUpStatus } = launch;
  if (followUpStatus === 'succeeded') return 'done';
  if (followUpStatus && activeChangeStatuses.includes(followUpStatus)) return 'connecting';
  if (followUpStatus && !history.retryRequested) return 'follow_up_stopped';
  if (history.stopped) return 'stopped';
  const resourcesReady = ready(launch.database) && launch.database.resourceType === 'database'
    && ready(launch.service) && launch.service.resourceType === 'service' && launch.secrets.every(ready);
  if (!resourcesReady) return 'waiting_for_launch';
  if (history.waitingReason) return 'held';
  return history.failures > 0 ? 'retrying' : 'pending';
}

/** The launches with a setup: in connected projects the account reaches (`hiddenCloudTargetIds` are left out), or in one environment. */
async function launchesWithSetup(db: Pool | PoolClient, filter: { hiddenCloudTargetIds?: readonly string[];
  organizationId?: string; environmentId?: string; launchId?: string }): Promise<LaunchSetup[]> {
  const { rows } = await db.query<LaunchRow>(`
    SELECT bl.organization_id AS "organizationId", bl.environment_id AS "environmentId", bl.id AS "launchId",
      bl.blueprint_id AS "blueprintId", bl.actor, bl.structural_change_id AS "changeId", ct.id AS "cloudTargetId"
    FROM blueprint_launches bl
    JOIN environments e ON (e.organization_id, e.id) = (bl.organization_id, bl.environment_id)
    JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (e.organization_id, e.cloud_target_id)
    WHERE ct.disconnected_at IS NULL AND NOT (ct.id = ANY($1::uuid[])) AND bl.blueprint_id = ANY($2::text[])
      AND ($4::uuid IS NULL OR bl.organization_id = $4) AND ($5::uuid IS NULL OR bl.environment_id = $5)
      AND ($6::uuid IS NULL OR bl.id = $6)
      AND EXISTS (SELECT 1 FROM blueprint_launch_resources br
        JOIN managed_resources mr ON (mr.organization_id, mr.id) = (br.organization_id, br.managed_resource_id)
        WHERE (br.organization_id, br.launch_id) = (bl.organization_id, bl.id) AND br.resource_key = ANY($3::text[])
          AND mr.resource_type = 'secret' AND mr.released_at IS NULL)
    ORDER BY bl.created_at, bl.id`,
  [filter.hiddenCloudTargetIds ?? [], setupBlueprintIds, setupSecretKeys, filter.organizationId ?? null, filter.environmentId ?? null,
    filter.launchId ?? null]);
  const launches: LaunchSetup[] = [];
  for (const row of rows) {
    const found = await launchSetup(db, row);
    if (found) launches.push(found);
  }
  return launches;
}

/** The launches whose setup runs now or after its wait (`pending`, `retrying`, `held`). */
export async function pendingBlueprintSetups(db: Pool | PoolClient, filter: { hiddenCloudTargetIds?: readonly string[];
  organizationId?: string; environmentId?: string; launchId?: string } = {}): Promise<PendingSetup[]> {
  return (await launchesWithSetup(db, filter))
    .filter(launch => ['pending', 'retrying', 'held'].includes(stateOf(launch)))
    .map(launch => ({ ...launch, database: launch.database!, service: launch.service!, secrets: launch.secrets as SetupMember[] }));
}

const minutes = (count: number) => count === 1 ? 'a minute' : `${count} minutes`;

function statusOf(launch: LaunchSetup, imageWaiting: boolean): BlueprintSetupStatus {
  const state = stateOf(launch);
  const { setup, history } = launch;
  const service = setup.service;
  const image = imageWaiting ? ` Its image deploys once ${service} is connected.` : '';
  const nextAttemptAt = state === 'retrying' && history.lastFailureAt
    ? new Date(new Date(history.lastFailureAt).getTime() + blueprintSetupRetryMinutes(history.failures) * 60_000).toISOString() : null;
  const message = {
    waiting_for_launch: `The database setup of ${service} starts once the launch's resources are set up. If the launch's change failed, `
      + 'save it again (or the resource that failed); the setup follows by itself.',
    pending: `Soldeck sets up the database of ${service} within a minute: the logical database ${setup.logicalDatabase}, `
      + `the user ${setup.user} and the secrets.${image}`,
    retrying: `The last try of the database setup of ${service} stopped (try ${history.failures} of ${BLUEPRINT_SETUP_MAX_TRIES}): `
      + `${history.lastReason ?? 'see Activity.'} Soldeck tries again in about ${minutes(blueprintSetupRetryMinutes(history.failures))}, `
      + `or choose Try setup again once the cause is fixed.${image}`,
    held: `The database setup of ${service} waits: ${history.waitingReason}${image}`,
    stopped: `Soldeck stopped setting up the database of ${service} after ${BLUEPRINT_SETUP_MAX_TRIES} tries: `
      + `${history.lastReason ?? 'see Activity.'} Fix the cause, then choose Try setup again.${image}`,
    // Approving the launch approved this change, but it still waits when its preview sets back something
    // changed outside Soldeck: then it needs the user, and "in progress" would leave them waiting.
    connecting: launch.followUpStatus === 'awaiting_confirmation'
      ? `The change that connects ${service} to its database waits for your approval: its preview sets back something `
        + `changed outside Soldeck. Review its preview and apply it.${image} If you discard it, choose Try setup again later.`
      : `The change that connects ${service} to its database is in progress.${image}`,
    follow_up_stopped: `The change that connects ${service} to its database ${launch.followUpStatus === 'failed' ? 'failed' : 'was discarded'}, `
      + `so ${service} is not connected to its database. Choose Try setup again to request it again; it reuses the values already `
      + `in the secrets.${image} Deploying the app by hand before that would run it without its database.`,
    done: `${service} is connected to its database.`,
  }[state];
  return {
    launchId: launch.launchId, blueprintId: launch.blueprintId, service, database: setup.database, state, message, nextAttemptAt,
    canRetry: state === 'retrying' || state === 'stopped' || state === 'follow_up_stopped', imageWaiting,
  };
}

/** Whether a launch's image still waits for its setup (a first image on a change of its main service, never deployed). */
async function imageWaitsFor(db: Pool | PoolClient, launch: LaunchSetup): Promise<boolean> {
  if (!launch.service || stateOf(launch) === 'done') return false;
  return Boolean((await carriedFirstImage(db, launch.organizationId, launch.service.id)));
}

/** The setups of an environment's launches, oldest first, as the page and `GET …/blueprints/setup` show them. */
export async function blueprintSetupStatuses(db: Pool | PoolClient, organizationId: string, environmentId: string,
  hiddenCloudTargetIds: readonly string[] = []): Promise<BlueprintSetupStatus[]> {
  const statuses: BlueprintSetupStatus[] = [];
  for (const launch of await launchesWithSetup(db, { organizationId, environmentId, hiddenCloudTargetIds })) {
    statuses.push(statusOf(launch, await imageWaitsFor(db, launch)));
  }
  return statuses;
}

/** One launch's setup, or null when the launch has none (or is not in this environment). */
export async function blueprintSetupStatus(db: Pool | PoolClient, organizationId: string, environmentId: string,
  launchId: string): Promise<BlueprintSetupStatus | null> {
  const [launch] = await launchesWithSetup(db, { organizationId, environmentId, launchId });
  return launch ? statusOf(launch, await imageWaitsFor(db, launch)) : null;
}

/**
 * The first image the setup hands to its follow-up change: the newest one a change of the main
 * service carries that was never deployed, also from a follow-up change that failed or was
 * discarded ("Try setup again" requests it again with its image). None once the service has a
 * deployment (deployed by hand meanwhile: it keeps what it runs).
 */
export async function carriedFirstImage(db: Pool | PoolClient, organizationId: string, serviceId: string) {
  const { rows: [carried] } = await db.query<{ intent: Record<string, unknown> }>(`
    SELECT github_deploy - 'ended' - 'requestId' AS intent FROM structural_changes
    WHERE organization_id = $1 AND resource_id = $2 AND github_deploy->>'kind' = 'image'
      AND NOT (github_deploy ? 'firstDeploymentId') AND COALESCE(github_deploy->>'ended', 'discarded') = 'discarded'
      AND NOT EXISTS (SELECT 1 FROM deployments d WHERE d.organization_id = $1 AND d.managed_resource_id = $2)
    ORDER BY created_at DESC, id DESC LIMIT 1`, [organizationId, serviceId]);
  return carried?.intent;
}

/**
 * Whether a first image a change of this resource carries must wait for a Blueprint setup: the
 * resource is the main service of a launch whose setup has not connected it yet, and the change is
 * not the setup's own follow-up change. Such an image is neither deployed nor ended by the change.
 */
export async function blueprintSetupHoldsImage(db: Pool | PoolClient, organizationId: string, environmentId: string,
  resourceId: string, changeId: string): Promise<boolean> {
  const { rows } = await db.query<{ launchId: string }>(`SELECT DISTINCT br.launch_id AS "launchId" FROM blueprint_launch_resources br
    JOIN blueprint_launches bl ON (bl.organization_id, bl.id) = (br.organization_id, br.launch_id)
    WHERE br.organization_id = $1 AND br.environment_id = $2 AND br.managed_resource_id = $3 AND bl.blueprint_id = ANY($4::text[])`,
  [organizationId, environmentId, resourceId, setupBlueprintIds]);
  for (const { launchId } of rows) {
    const [launch] = await launchesWithSetup(db, { organizationId, environmentId, launchId });
    if (!launch || launch.service?.id !== resourceId) continue;
    if (launch.history.followUpChangeId === changeId) return false;
    if (stateOf(launch) !== 'done') return true;
  }
  return false;
}

/**
 * Called in the transaction that records a successful change: when a launch in its environment
 * waits for its database setup, the setup sweep is queued (it starts once the transaction commits,
 * and a try waiting after a failure runs at once, since something changed). Answers whether a first
 * image the change carries waits for a setup (`blueprintSetupHoldsImage`) instead of deploying now.
 */
export async function queueBlueprintSetupAfterApply(client: PoolClient, boss: PgBoss, organizationId: string,
  environmentId: string, resourceId: string, changeId: string): Promise<boolean> {
  const pending = await pendingBlueprintSetups(client, { organizationId, environmentId });
  if (pending.length) await boss.send(BLUEPRINT_SETUP_QUEUE, {}, { db: { executeSql: (sql, values) => client.query(sql, values) } });
  return blueprintSetupHoldsImage(client, organizationId, environmentId, resourceId, changeId);
}

/**
 * What the preview of a change adds about a Blueprint's database setup (never a value): for the
 * launch's change, what the setup does; for a later change of a main service whose setup has not
 * connected it, that an image waits for the setup. Null for any other change.
 */
export async function blueprintSetupPlanNote(client: PoolClient, organizationId: string, changeId: string): Promise<string | null> {
  const { rows: [launch] } = await client.query<{ id: string; blueprintId: BlueprintId }>(`SELECT id, blueprint_id AS "blueprintId"
    FROM blueprint_launches WHERE organization_id = $1 AND structural_change_id = $2`, [organizationId, changeId]);
  if (!launch) {
    const { rows: [change] } = await client.query<{ environmentId: string; resourceId: string }>(`SELECT environment_id AS "environmentId",
      resource_id AS "resourceId" FROM structural_changes WHERE organization_id = $1 AND id = $2`, [organizationId, changeId]);
    if (!change || !(await blueprintSetupHoldsImage(client, organizationId, change.environmentId, change.resourceId, changeId))) return null;
    return 'This service waits for its Blueprint\'s database setup: applying this change deploys no image. '
      + 'The image deploys once the setup has connected the service to its database.';
  }
  const members = await launchMembers(client, organizationId, launch.id);
  const setup = blueprintSetup(launch.blueprintId, asResources(members));
  if (!setup) return null;
  return [
    setup.notes[0],
    `Secrets it fills: ${setup.secrets.map(secret => `${secret.name} (${setup.service} reads it as ${secret.variable})`).join(', ')}.`,
    ...(setup.variables.length
      ? [`Plain variables it sets on ${setup.service}: ${setup.variables.map(variable => `${variable.name} (${variable.value})`).join(', ')}.`]
      : []),
  ].join('\n');
}
