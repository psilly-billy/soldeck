/**
 * The database setup of a Blueprint launch (docs/blueprints.md): once the launch's change has made
 * the database instance, Soldeck creates the logical database and a built-in user with a long random
 * password, writes the generated values (that password, a `DATABASE_URL` with it, n8n's encryption
 * key, Umami's app secret) as new versions of the launch's secrets, and requests one follow-up change
 * that connects the main service: the secrets under their variable names and the plain variables.
 * Approving the launch approved that change, and it carries the launch's image, which deploys once
 * the service is connected.
 *
 * The generated values exist only in this process's memory and in Secret Manager: never in Soldeck's
 * database, a job's data, the audit log, a log line, OpenTofu's state or plan. Only version numbers
 * are recorded.
 *
 * A secret that already holds a value is kept: one you set from its Secret page before the setup ran
 * (for example n8n's encryption key from an older install), or one an earlier setup filled before its
 * follow-up change failed or was discarded. When the kept secret carries the database password
 * (`DATABASE_URL`, n8n's password), Soldeck cannot know that password, so it leaves the user's
 * password alone and says so.
 *
 * Retries: a sweep (every minute, right after a change is applied, and on "Try setup again") runs
 * the setup of every launch that waits for it (`pendingBlueprintSetups`). Each try starts over: the
 * logical database and the user are created when missing, the user's password is set again, and
 * every secret it fills gets a new version, so the password and the secrets always match. A try that
 * stops destroys the versions it wrote (a destroyed version is not billed) and records in Activity
 * what was made and what is missing; the next waits 1, 2, 4… minutes, at most an hour, or less when
 * a change was applied in the environment since. After `BLUEPRINT_SETUP_MAX_TRIES` failed tries it
 * stops until you choose "Try setup again".
 */
import { randomBytes } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { PgBoss } from 'pg-boss';
import { blueprintSetups } from '../../../core/src/blueprints';
import {
  DatabaseAdminError, unavailableReadMessage, type DatabaseAdminMutationInput, type DatabaseAdminPort, type DatabaseTarget,
} from '../../../core/src/database-admin';
import type { CloudSqlOperationHandle } from '../../../core/src/operations';
import { InstallConflictError } from '../../../core/src/install-identity';
import { isOverrideRequiredError } from '../../../core/src/overrides';
import {
  EnvironmentLockedError, InvalidManagedResource, parseServiceSpec, type ManagedResource, type StructuralChange,
} from '../../../core/src/managed-resources';
import type { FirstImageDeployIntent } from './first-image-deployment';
import { backgroundHiddenTargets, runBackgroundSweep } from '../background-work';
import { resolveDatabaseTarget } from '../database-targets';
import { managedResources } from '../managed-resources';
import { assertNoBoundSecretEnvClash, assertNoSecretCleanup, assertUnlocked } from './structural-change-checks';
import {
  BLUEPRINT_SETUP_MAX_TRIES, BLUEPRINT_SETUP_QUEUE, blueprintSetupRetryMinutes, carriedFirstImage, holdsEarlierSetupValue, holdsValue,
  pendingBlueprintSetups,
  setupHistory, type PendingSetup,
} from './blueprint-setup-records';

export { blueprintSetupRetryMinutes } from './blueprint-setup-records';

export interface BlueprintSetupOptions {
  /** Waits between reads of a Cloud SQL operation. */
  sleep?: (ms: number) => Promise<void>;
  /** How long a Cloud SQL operation may take before the try stops (it is tried again later). */
  operationTimeoutMs?: number;
  now?: () => Date;
}

/** A step that cannot go on, in words for the person who launched it. */
class SetupStopped extends Error {}

const OPERATION_POLL_MS = 2_000;
const OPERATION_TIMEOUT_MS = 10 * 60_000;

/** A long random value: 32 random bytes, base64url (43 characters, safe in a URL without escaping). */
function generatedValue() {
  return randomBytes(32).toString('base64url');
}

/**
 * The text of an error, for Activity. Google's own refusal (permission, an API that is off) is kept,
 * as every Soldeck message keeps it; anything else is said in general terms. The values this try
 * generated are taken out of it whatever it says, also in the forms a URL or a JSON body would give
 * them (the Google client already leaves them out).
 */
function reasonOf(error: unknown, values: readonly string[]): string {
  const cause = error instanceof Error ? (error as { cause?: unknown }).cause : undefined;
  const google = (value: unknown) => value instanceof Error && (value.name === 'GcpApiError' || value.name === 'GcpCredentialsError');
  // Soldeck's own refusals (a variable that clashes with a secret bound by hand) are plain sentences too.
  let text = error instanceof SetupStopped || error instanceof DatabaseAdminError || error instanceof EnvironmentLockedError
    || error instanceof InvalidManagedResource || google(error)
    ? (error as Error).message
    : unavailableReadMessage(error) ?? (google(cause) ? (cause as Error).message : 'Google Cloud did not answer as expected.');
  for (const value of values) {
    for (const form of new Set([value, encodeURIComponent(value), Buffer.from(value).toString('base64'), JSON.stringify(value).slice(1, -1)])) {
      text = text.split(form).join('[hidden]');
    }
  }
  return text;
}

async function waitForOperation(port: DatabaseAdminPort, handle: CloudSqlOperationHandle, what: string, options: BlueprintSetupOptions) {
  const sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const deadline = Date.now() + (options.operationTimeoutMs ?? OPERATION_TIMEOUT_MS);
  for (;;) {
    const snapshot = await port.getCloudSqlOperation(handle);
    if (snapshot.status === 'DONE') {
      if (snapshot.errors?.length) throw new SetupStopped(`Cloud SQL could not ${what}.`);
      return;
    }
    if (Date.now() >= deadline) throw new SetupStopped(`Cloud SQL did not finish ${what.replace(/^(\w+)/, '$1ing')} in time.`);
    await sleep(OPERATION_POLL_MS);
  }
}

async function submit(port: DatabaseAdminPort, target: DatabaseTarget, mutation: DatabaseAdminMutationInput, what: string,
  options: BlueprintSetupOptions) {
  await waitForOperation(port, await port.submitMutation(target, mutation), what, options);
}

/**
 * Creates the logical database unless it is there. Cloud SQL refuses one that exists at once (HTTP 400,
 * "already exists"), and a create can fail after another try made it: the list decides.
 */
async function ensureLogicalDatabase(port: DatabaseAdminPort, target: DatabaseTarget, name: string, options: BlueprintSetupOptions) {
  const exists = async () => (await port.listDatabases(target)).some(database => database.name === name);
  if (await exists()) return;
  try {
    await submit(port, target, { kind: 'create_database', name }, `create the logical database ${name}`, options);
  } catch (error) {
    if (!(await exists())) throw error;
  }
}

/**
 * Gives the built-in user `password`: created with it when missing (`users.insert`), set again
 * otherwise (`users.update`), also when an earlier try created it. A user of that name that signs
 * in with IAM is not touched.
 * (Cloud SQL accepts `users.insert` of a built-in user that exists and replaces its password, so a
 * user made by another try between the list and the insert still ends with this password.)
 */
async function setUserPassword(port: DatabaseAdminPort, target: DatabaseTarget, user: string, password: string,
  options: BlueprintSetupOptions) {
  const find = async () => (await port.listUsers(target)).find(entry => entry.name === user);
  let existing = await find();
  if (existing && existing.type !== 'BUILT_IN') {
    throw new SetupStopped(`The database user ${user} exists and signs in with IAM, so it has no password. Remove it or set up the app by hand.`);
  }
  if (!existing) {
    try {
      await submit(port, target, { kind: 'create_user', user: { name: user, type: 'BUILT_IN' }, password },
        `create the database user ${user}`, options);
      return;
    } catch (error) {
      existing = await find();
      if (!existing) throw error;
    }
  }
  await submit(port, target, { kind: 'rotate_password', name: user, password, ...(existing.host ? { host: existing.host } : {}) },
    `set the password of the database user ${user}`, options);
}

/** The warnings the launch accepted: the follow-up change is the launch's, so it accepts them too. */
async function launchOverrides(db: Pool, launch: PendingSetup): Promise<Set<string>> {
  const { rows: [row] } = await db.query<{ overrides: string[] }>(`SELECT ARRAY(
      SELECT unnest(COALESCE((SELECT confirmed_overrides FROM structural_changes WHERE organization_id = $1 AND id = $2), '{}'::text[]))
      UNION SELECT jsonb_array_elements_text(COALESCE(details->'acceptedOverrides', '[]'::jsonb)) FROM audit_log
        WHERE organization_id = $1 AND action = 'blueprint_launch' AND details->>'launchId' = $3::text
    ) AS overrides`, [launch.organizationId, launch.changeId, launch.launchId]);
  return new Set(row?.overrides ?? []);
}

type SetupAuditAction = 'blueprint_setup_completed' | 'blueprint_setup_failed' | 'blueprint_setup_waiting';

async function audit(db: Pool | PoolClient, launch: PendingSetup, action: SetupAuditAction, outcome: string, details: object) {
  await db.query(`INSERT INTO audit_log (organization_id, application_id, environment_id, cloud_target_id, actor, action, outcome, details)
    SELECT e.organization_id, e.application_id, e.id, e.cloud_target_id, 'blueprint setup', $3, $4, $5
    FROM environments e WHERE e.organization_id = $1 AND e.id = $2`,
  [launch.organizationId, launch.environmentId, action, outcome, { launchId: launch.launchId, blueprintId: launch.blueprintId, ...details }]);
}

/**
 * Why the environment holds the setup until you decide (a copied database, a records copy), or null
 * for a change in progress (it ends by itself; the next sweep tries again).
 */
function holdReason(error: unknown): string | null {
  if (isOverrideRequiredError(error)) {
    return `${error.warnings.map(warning => warning.message).join(' ')} Soldeck finishes the setup once that is decided.`;
  }
  if (error instanceof InstallConflictError) return `${error.message} Soldeck finishes the setup once that is decided.`;
  if (error instanceof EnvironmentLockedError) return null;
  throw error;
}

/** Records a hold in Activity once: again only when its reason changes. */
async function recordHold(pool: Pool, launch: PendingSetup, reason: string) {
  if (launch.history.waitingReason === reason) return;
  await audit(pool, launch, 'blueprint_setup_waiting', 'waiting', {
    reason, message: `The database setup of ${launch.setup.service} waits: ${reason}`,
  });
}

/**
 * One try of a launch's setup. Answers `done`, `waiting` (the environment has something in progress
 * or waits for your decision: nothing was asked of Google) or `failed` (recorded in Activity).
 */
export async function setUpBlueprintLaunch(pool: Pool, boss: PgBoss, port: DatabaseAdminPort, launch: PendingSetup,
  options: BlueprintSetupOptions = {}): Promise<'done' | 'waiting' | 'failed'> {
  const description = blueprintSetups[launch.blueprintId]!;
  const { setup } = launch;
  const confirmed = await launchOverrides(pool, launch);
  try {
    // The follow-up change needs the environment free: nothing is asked of Google until it is.
    await assertUnlocked(pool, launch.organizationId, launch.environmentId, undefined, false, confirmed);
  } catch (error) {
    const reason = holdReason(error);
    if (reason) await recordHold(pool, launch, reason);
    return 'waiting';
  }
  // Secrets that hold a value are kept (see the file comment).
  const kept = launch.secrets.map(holdsValue);
  const passwordKept = description.secrets.some((entry, index) => entry.value !== 'random-key' && kept[index]);
  // Values an earlier try of this setup wrote (its follow-up change failed or was discarded) match the
  // password it set: only values set by hand are named as kept, and only those can leave the password unknown.
  const earlier = launch.secrets.map(secret => holdsEarlierSetupValue(secret, launch.history));
  const handKeptNames = launch.secrets.filter((_secret, index) => kept[index] && !earlier[index]).map(secret => secret.name);
  const reusedNames = launch.secrets.filter((_secret, index) => kept[index] && earlier[index]).map(secret => secret.name);
  const passwordByHand = description.secrets.some((entry, index) => entry.value !== 'random-key' && kept[index] && !earlier[index]);
  const fill = description.secrets.map((entry, index) => ({ entry, secret: launch.secrets[index]! })).filter((_item, index) => !kept[index]);
  const made: string[] = [];
  const steps = [
    `the logical database ${setup.logicalDatabase} in ${setup.database}`,
    ...(passwordKept ? [] : [`the database user ${setup.user} and its password`]),
    ...fill.map(({ secret }) => `a value in the secret ${secret.name}`),
    `the change that connects ${setup.service} to the database`,
  ];
  const values: string[] = [];
  const written: { id: string; name: string; version: string; variable: string }[] = [];
  let target: DatabaseTarget | undefined;
  try {
    target = await resolveDatabaseTarget(pool, launch.organizationId, launch.database.id);
    const details = await port.details(target);
    if (details.state !== 'RUNNABLE') {
      throw new SetupStopped(`The database ${setup.database} is not running (Cloud SQL says ${details.state}). Start it; Soldeck then finishes the setup.`);
    }
    if (!details.privateIp) throw new SetupStopped(`The database ${setup.database} has no private IP address yet.`);
    await ensureLogicalDatabase(port, target, setup.logicalDatabase, options);
    made.push(steps[0]!);
    // Only when a secret is filled with it: a password nobody keeps would lock the app out.
    const password = passwordKept ? '' : generatedValue();
    if (!passwordKept) {
      values.push(password);
      await setUserPassword(port, target, setup.user, password, options);
      made.push(steps[1]!);
    }
    const host = details.privateIp.includes(':') ? `[${details.privateIp}]` : details.privateIp;
    const urlOptions = description.urlOptions ?? 'sslmode=require';
    const confirmation = target.protectionTier === 'protected' ? target.environmentName : undefined;
    // Under the per-secret locks every write to a secret's value takes (`assertNoSecretCleanup`).
    const locks = await pool.connect();
    let rollbackFailed = false;
    try {
      await locks.query('BEGIN');
      await assertNoSecretCleanup(locks, target.projectId, fill.map(({ secret }) => secret.name));
      for (const { entry, secret } of fill) {
        const value = entry.value === 'database-password' ? password
          : entry.value === 'database-url'
            ? `postgresql://${setup.user}:${password}@${host}:5432/${setup.logicalDatabase}?${urlOptions}`
            : generatedValue();
        values.push(value);
        // Only to the secret OpenTofu made: never one beside it when it was deleted outside Soldeck.
        const { secretVersion } = await port.publishDestinationPassword(target, secret.name, value, confirmation, { createMissing: false });
        if (!/^[1-9][0-9]{0,19}$/.test(secretVersion)) throw new SetupStopped(`Secret Manager answered no version for ${secret.name}.`);
        written.push({ id: secret.id, name: secret.name, version: secretVersion, variable: entry.variable });
        made.push(`a value in the secret ${secret.name}`);
      }
      await locks.query('COMMIT');
    } catch (error) {
      try {
        await locks.query('ROLLBACK');
      } catch {
        rollbackFailed = true;
      }
      throw error;
    } finally {
      locks.release(rollbackFailed);
    }
    const env = description.variables.map(variable => ({
      name: variable.name, value: typeof variable.value === 'string' ? variable.value : details.privateIp!,
    }));
    const firstImage = await carriedFirstImage(pool, launch.organizationId, launch.service.id) as unknown as FirstImageDeployIntent | undefined;
    const keptNote = [
      ...(reusedNames.length ? [`Reused the values the earlier setup wrote in ${reusedNames.join(' and ')}.`] : []),
      ...(handKeptNames.length
        ? [`Kept the value already in ${handKeptNames.join(' and ')}${passwordByHand
          ? `; Soldeck did not set the password of the database user ${setup.user}, because that secret carries it: `
            + `create the user ${setup.user} with that password yourself if it does not have it` : ''}.`]
        : []),
    ].join(' ') || null;
    const service = launch.service;
    // The same checks as any save of the service (`upsertService`): its rules, and no variable that
    // clashes with a secret bound to it. The clash is checked in the change's own transaction, which
    // holds the Environment's lock, so a secret saved at the same moment cannot slip in between.
    let saved: ReturnType<typeof parseServiceSpec> | undefined;
    // Recorded for the person who launched the Blueprint, as the launch's own change is.
    await managedResources(pool, boss, launch.organizationId, { actor: launch.actor }).upsertResource(launch.environmentId, 'service', service.name,
      service.computeDriver as ManagedResource['computeDriver'],
      (_environment, existing) => (saved = parseServiceSpec(connectedSpec((existing?.spec ?? service.spec) as Record<string, unknown>, env))),
      async (client: PoolClient, change: StructuralChange) => {
        await assertNoBoundSecretEnvClash(client, launch.organizationId, launch.environmentId, saved!);
        // The values are in Secret Manager now: the secrets hold them, as a value set from the Secret page.
        // The follow-up change mounts them into the service by these versions.
        for (const { id, version } of written) {
          const recorded = { hasValue: true, version };
          await client.query(`UPDATE managed_resources SET spec = spec || $4::jsonb, applied_spec = applied_spec || $4::jsonb,
            updated_at = clock_timestamp() WHERE organization_id = $1 AND environment_id = $2 AND id = $3`,
          [launch.organizationId, launch.environmentId, id, recorded]);
        }
        await audit(client, launch, 'blueprint_setup_completed', 'succeeded', {
          changeId: change.id, database: setup.database, logicalDatabase: setup.logicalDatabase, user: setup.user,
          secrets: written.map(({ name, version, variable }) => ({ name, version, variable })),
          ...(handKeptNames.length ? { keptSecrets: handKeptNames } : {}),
          ...(reusedNames.length ? { reusedSecrets: reusedNames } : {}),
          ...(keptNote ? { message: keptNote } : {}),
          ...(passwordByHand ? { passwordKept: true } : {}),
          // Names only: the address of the database is configuration, not activity.
          variables: env.map(variable => variable.name),
          ...(firstImage ? { image: firstImage.imageReference ?? firstImage.image } : {}),
        });
      },
      { preApprovedBy: launch.actor, confirmOverrides: confirmed, ...(firstImage ? { firstImage: () => firstImage } : {}) });
    return 'done';
  } catch (error) {
    const reason = reasonOf(error, values);
    // A stopped try leaves no billed version behind: the next try writes new ones.
    const leftOver: string[] = [];
    for (const version of written) {
      const destroyed = port.destroyDestinationSecretVersion
        ? await port.destroyDestinationSecretVersion(target!, { secretId: version.name, secretVersion: version.version })
          .then(() => true, () => false)
        : false;
      if (!destroyed) leftOver.push(`version ${version.version} of ${version.name}`);
    }
    const history = await setupHistory(pool, launch.organizationId, launch.environmentId, launch.launchId);
    const failures = history.failures + 1;
    const final = failures >= BLUEPRINT_SETUP_MAX_TRIES;
    const wait = blueprintSetupRetryMinutes(failures);
    const missing = steps.filter(step => !made.includes(step));
    const next = final
      ? `Soldeck stopped trying after ${BLUEPRINT_SETUP_MAX_TRIES} tries. Fix the cause, then choose Try setup again.`
      : `Soldeck tries again in ${wait === 1 ? 'a minute' : `${wait} minutes`} (try ${failures} of ${BLUEPRINT_SETUP_MAX_TRIES}), `
        + 'or at once when you choose Try setup again, and sets the password again then.';
    await audit(pool, launch, 'blueprint_setup_failed', 'failed', {
      errorMessage: `The database setup of ${setup.service} stopped: ${reason} `
        + `Made: ${made.length ? made.join(', ') : 'nothing yet'}. Missing: ${missing.join(', ')}. ${next}`
        + (written.length && !leftOver.length ? ' The secret versions this try wrote were destroyed.' : '')
        + (leftOver.length ? ` Soldeck could not destroy ${leftOver.join(' and ')}; destroy it in Secret Manager, `
          + 'or it is billed like any other version.' : ''),
      reason, made, missing, nextAttemptInMinutes: final ? null : wait, ...(final ? { final: true } : {}),
      ...(handKeptNames.length ? { keptSecrets: handKeptNames } : {}),
    });
    return 'failed';
  }
}

/** The main service's settings once connected: its own plain variables with the setup's set over them. */
function connectedSpec(spec: Record<string, unknown>, env: { name: string; value: string }[]): Record<string, unknown> {
  const kept = (Array.isArray(spec.env) ? spec.env as { name: string; value: string }[] : [])
    .filter(variable => !env.some(entry => entry.name === variable.name));
  return { ...spec, ...(kept.length + env.length ? { env: [...kept, ...env] } : {}) };
}

/**
 * Whether a launch's try may run now: no failed try yet, its wait is over, you chose "Try setup
 * again" since, or a change was applied in the environment since (it may have fixed the cause).
 */
async function tryDue(pool: Pool, launch: PendingSetup, now: Date): Promise<boolean> {
  const { history } = launch;
  if (!history.lastFailureAt) return true;
  const last = new Date(history.lastFailureAt).getTime();
  if (now.getTime() >= last + blueprintSetupRetryMinutes(history.failures) * 60_000) return true;
  const { rows: [applied] } = await pool.query<{ at: Date | null }>(`SELECT max(completed_at) AS at FROM structural_changes
    WHERE organization_id = $1 AND environment_id = $2 AND status = 'succeeded'`, [launch.organizationId, launch.environmentId]);
  return Boolean(applied?.at && new Date(applied.at).getTime() > last);
}

/** One sweep: the setup of every launch that waits for it and whose try is due. One launch never stops the others. */
export async function runBlueprintSetups(pool: Pool, boss: PgBoss, port: DatabaseAdminPort, options: BlueprintSetupOptions = {}) {
  const hidden = await backgroundHiddenTargets(boss);
  const now = (options.now ?? (() => new Date()))();
  for (const launch of await pendingBlueprintSetups(pool, { hiddenCloudTargetIds: hidden })) {
    try {
      if (!(await tryDue(pool, launch, now))) continue;
      await runOne(pool, boss, port, launch, options);
    } catch (error) {
      // Not a refusal from Google (those are recorded in Activity): the cause stays on the console,
      // and the next sweep tries this launch again. No generated value exists at this point.
      console.error(`The database setup of ${launch.setup.service} could not run: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

/** One try of one launch, under a session lock so only one runs at a time, also across workers. */
async function runOne(pool: Pool, boss: PgBoss, port: DatabaseAdminPort, launch: PendingSetup, options: BlueprintSetupOptions) {
  const client = await pool.connect();
  try {
    const { rows: [lock] } = await client.query<{ acquired: boolean }>(
      'SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS acquired', [`blueprint-setup/${launch.launchId}`]);
    if (!lock?.acquired) return;
    try {
      // Read again under the lock: another try may have finished it.
      const [current] = await pendingBlueprintSetups(pool, { organizationId: launch.organizationId, environmentId: launch.environmentId,
        launchId: launch.launchId });
      if (current) await setUpBlueprintLaunch(pool, boss, port, current, options);
    } finally {
      await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [`blueprint-setup/${launch.launchId}`]);
    }
  } finally {
    client.release();
  }
}

/**
 * The setup sweep: every minute, whenever a change is applied (`queueBlueprintSetupAfterApply`) and
 * on "Try setup again". Its first run is queued, not awaited: a try can wait minutes for Cloud SQL,
 * and the worker's start must not.
 */
export async function runBlueprintSetupWorker(pool: Pool, boss: PgBoss, port: DatabaseAdminPort) {
  await boss.createQueue(BLUEPRINT_SETUP_QUEUE);
  await boss.schedule(BLUEPRINT_SETUP_QUEUE, '* * * * *');
  await runBackgroundSweep(boss, BLUEPRINT_SETUP_QUEUE, () => runBlueprintSetups(pool, boss, port), { firstRun: 'queued' });
}
