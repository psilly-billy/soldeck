import { isDeepStrictEqual } from 'node:util';
import {
  environmentBackendLockKey,
  environmentBackendStateKey,
  StructuralApplyOutcomeUnknownError,
  type StructuralStateVersion,
} from '@soldeck/core';
import { artifactJson, readArtifact, writtenGeneration, type StructuralArtifactStore } from './structural-artifact-store';
import {
  describeStateLock, removeAbandonedStateLock, removeRememberedStateLock, StateLockHeldError, type ThisComputer,
} from './tofu-state-lock';

const phases = ['apply_started', 'applied', 'sql_users_reconciled', 'complete', 'apply_outcome_unknown', 'abandoned'] as const;
type ApplyPhase = typeof phases[number];
export interface ApplyCheckpoint {
  phase: ApplyPhase;
  planDigest: string | null;
  changeId: string;
  runId: string;
  preApplyState: StructuralStateVersion | null;
  executorStatus?: 'pending' | 'running' | 'finished';
  executorLeaseExpiresAt?: string;
  executorHeartbeatAt?: string;
  /**
   * When this apply started, by this computer's clock (absent in checkpoints of older versions). A
   * resource OpenTofu's records lost is taken into them only when Google made it after this time
   * (opentofu-lost-creates.ts).
   */
  applyStartedAt?: string;
  recoveryReason?: string;
  abandonment?: { actor: string; evidenceRef: string; state: StructuralStateVersion | null };
}

export function validVersion(value: unknown): value is StructuralStateVersion | null {
  const state = value as StructuralStateVersion | null | undefined;
  return state === null || !!state && typeof state.lineage === 'string' && !!state.lineage &&
    Number.isSafeInteger(state.serial) && state.serial >= 0 &&
    typeof state.generation === 'string' && /^[1-9][0-9]*$/.test(state.generation);
}

export function sameStateVersion(left: StructuralStateVersion | null, right: StructuralStateVersion | null) {
  return left === null || right === null ? left === right :
    left.lineage === right.lineage && left.serial === right.serial && left.generation === right.generation;
}

function validTimestamp(value: unknown) {
  if (typeof value !== 'string') return false;
  const match = /^((?:[+-]\d{6}|\d{4})-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?Z$/.exec(value);
  const time = Date.parse(value);
  return !!match && Number.isFinite(time) &&
    new Date(time).toISOString() === match[1] + '.' + (match[2] ?? '').slice(0, 3).padEnd(3, '0') + 'Z';
}

export function hasLiveExecutorLease(checkpoint: ApplyCheckpoint) {
  return checkpoint.executorStatus === 'running' && checkpoint.executorLeaseExpiresAt !== undefined &&
    Date.parse(checkpoint.executorLeaseExpiresAt) > Date.now();
}

export function unknownApply(planRef: string, reason: string) {
  return new StructuralApplyOutcomeUnknownError(
    `OpenTofu apply outcome is unknown. Recovery is required. ${reason}`, planRef, reason,
  );
}

export async function openApplyJournal(store: StructuralArtifactStore, prefix: string, planRef: string, changeId: string) {
  const key = prefix + '/apply.json';
  try {
    const object = await readArtifact(store, key);
    let checkpoint = object ? JSON.parse(object.bytes.toString()) as ApplyCheckpoint : null;
    if (object && (!checkpoint || !phases.includes(checkpoint.phase) || checkpoint.changeId !== changeId ||
        !(checkpoint.planDigest === null ? checkpoint.phase === 'abandoned' :
          typeof checkpoint.planDigest === 'string' && /^[a-f0-9]{64}$/.test(checkpoint.planDigest)) ||
        typeof checkpoint.runId !== 'string' ||
        !checkpoint.runId || !validVersion(checkpoint.preApplyState) ||
        (checkpoint.executorStatus !== undefined && !['pending', 'running', 'finished'].includes(checkpoint.executorStatus)) ||
        (checkpoint.executorLeaseExpiresAt !== undefined && !validTimestamp(checkpoint.executorLeaseExpiresAt)) ||
        (checkpoint.executorHeartbeatAt !== undefined && !validTimestamp(checkpoint.executorHeartbeatAt)) ||
        (checkpoint.applyStartedAt !== undefined && !validTimestamp(checkpoint.applyStartedAt)) ||
        (checkpoint.phase === 'apply_outcome_unknown' && typeof checkpoint.recoveryReason !== 'string') ||
        (checkpoint.phase === 'abandoned' && (!checkpoint.abandonment ||
          typeof checkpoint.abandonment.actor !== 'string' || !checkpoint.abandonment.actor ||
          typeof checkpoint.abandonment.evidenceRef !== 'string' || !checkpoint.abandonment.evidenceRef ||
          !validVersion(checkpoint.abandonment.state))))) {
      throw new Error('Invalid apply checkpoint.');
    }
    let generation = object?.generation ?? '0';
    let tail: Promise<unknown> = Promise.resolve();
    const write = (next: ApplyCheckpoint | ((previous: ApplyCheckpoint | null) => ApplyCheckpoint)) => {
      const written = tail.then(async () => {
        if (checkpoint?.phase === 'abandoned') throw new Error('This saved OpenTofu plan was abandoned.');
        const updated = typeof next === 'function' ? next(checkpoint) : next;
        if (updated.planDigest === null && updated.phase !== 'abandoned') throw new Error('Missing plan digest.');
        generation = writtenGeneration(await store.put(key, artifactJson(updated), generation));
        checkpoint = updated;
        return updated;
      });
      tail = written.catch(() => {});
      return written;
    };
    return { checkpoint, write };
  } catch {
    throw unknownApply(planRef, 'The durable apply checkpoint could not be read or validated.');
  }
}

export async function readBackendStateVersion(store: StructuralArtifactStore, backendPrefix: string) {
  return (await readBackendState(store, backendPrefix)).version;
}

/** One managed resource instance of OpenTofu's state file, as the state file stores it. */
interface StoredResource {
  mode?: string;
  type?: string;
  name?: string;
  module?: string;
  instances?: { index_key?: string | number; deposed?: string; attributes?: Record<string, unknown> }[];
}

/**
 * The backend state in one read: its version, and the attributes of every managed resource of the
 * root module by OpenTofu address (`type.name["key"]`), as Soldeck's last apply stored them. The
 * attributes have the shape `tofu show -json` gives (`values`), without asking Google Cloud anything.
 */
export async function readBackendState(store: StructuralArtifactStore, backendPrefix: string) {
  const state = await readArtifact(store, environmentBackendStateKey(backendPrefix));
  const values = new Map<string, Record<string, unknown>>();
  if (!state) return { version: null, values };
  const parsed = JSON.parse(state.bytes.toString()) as StructuralStateVersion & { resources?: StoredResource[] };
  const version = { ...parsed, generation: state.generation } as StructuralStateVersion;
  if (!validVersion(version)) throw new Error('Invalid OpenTofu backend state version.');
  for (const resource of Array.isArray(parsed.resources) ? parsed.resources : []) {
    if (resource?.mode !== 'managed' || resource.module || !resource.type || !resource.name) continue;
    for (const instance of resource.instances ?? []) {
      if (instance.deposed || !instance.attributes || typeof instance.attributes !== 'object') continue;
      const key = instance.index_key === undefined ? '' : typeof instance.index_key === 'number' ? `[${instance.index_key}]`
        : `[${JSON.stringify(instance.index_key)}]`;
      values.set(`${resource.type}.${resource.name}${key}`, instance.attributes);
    }
  }
  return { version: { lineage: version.lineage, serial: version.serial, generation: version.generation }, values };
}

/**
 * Throws when OpenTofu's lock on the records of `backendPrefix` is there. The message
 * (`describeStateLock`) says who took it, when, its ID, and how to release it. Soldeck removes a
 * lock its own command took right after that command (see `tofu-state-lock.ts`), so a lock found
 * here may belong to a program that is still working.
 *
 * Two exceptions, both removed by their generation:
 * - a lock this worker took and could not remove after its command ended (or whose creation's answer
 *   was lost) (`removeRememberedStateLock`);
 * - with `installId`, the lock a stopped worker of this install on this computer left, once this
 *   computer proves nothing of its command still runs (`removeAbandonedStateLock`).
 */
export async function assertBackendUnlocked(
  store: StructuralArtifactStore, backendPrefix: string, options: { installId?: string; computer?: Partial<ThisComputer> } = {},
) {
  const key = environmentBackendLockKey(backendPrefix);
  // A lock removed here is looked at once more: somebody may have taken a new one meanwhile.
  for (let attempt = 0; ; attempt++) {
    const lock = await store.exists(key);
    if (lock.kind === 'storage_error') throw new Error('The OpenTofu backend lock could not be inspected.');
    if (!lock.value) return;
    const held = await store.get(key).catch(() => null);
    if (held?.kind === 'not_found') return;
    // A failed removal stays remembered, and the lock is described as held.
    if (attempt < 2 && held?.kind === 'ok' && (await removeRememberedStateLock(store, key, held.value).catch(() => false) ||
        await removeAbandonedStateLock(store, key, held.value, options.installId, options.computer).catch(() => false))) continue;
    // The message names the object by its full gs:// address, so the bucket is the store's own.
    const bucket = store.location?.startsWith('gs://') ? store.location.slice('gs://'.length) : null;
    throw new StateLockHeldError(describeStateLock(bucket || null, key, held?.kind === 'ok' ? held.value : null, undefined, options));
  }
}

interface TofuResource {
  address: string;
  mode: string;
  type: string;
  values?: Record<string, unknown>;
}
interface TofuModule {
  resources?: TofuResource[];
  child_modules?: TofuModule[];
}
interface StateView {
  values?: { root_module?: TofuModule };
}
export interface TofuPlanView {
  format_version: string;
  planned_values: StateView['values'];
  prior_state?: StateView;
  resource_changes?: {
    address: string;
    type: string;
    previous_address?: string;
    deposed?: string;
    mode: string;
    change: { actions: string[]; before?: Record<string, unknown>; after?: Record<string, unknown>; after_unknown?: Record<string, unknown> };
  }[];
  errored?: boolean;
  complete?: boolean;
}

export function parseTofuPlanView(raw: string): TofuPlanView {
  const plan = JSON.parse(raw) as TofuPlanView;
  if (!plan || !/^1\.[0-9]+$/.test(plan.format_version) || !plan.planned_values ||
      typeof plan.planned_values !== 'object' || plan.errored || plan.complete === false) {
    throw new Error('OpenTofu returned invalid or incomplete saved plan details.');
  }
  return plan;
}

export function managedTofuResources(module?: TofuModule): TofuResource[] {
  if (!module) return [];
  return [
    ...(module.resources ?? []).filter(resource => resource.mode === 'managed'),
    ...(module.child_modules ?? []).flatMap(managedTofuResources),
  ];
}

const identityFields = [
  'id', 'name', 'project', 'region', 'location', 'account_id', 'secret_id',
  'service_account_id', 'job', 'bucket', 'member', 'role', 'network', 'service',
  'master_instance_name', 'reserved_peering_ranges',
];

function matchesApprovedResources(approved: TofuPlanView, state: StateView) {
  const planned = managedTofuResources(approved.planned_values?.root_module);
  const actual = new Map(managedTofuResources(state.values?.root_module).map(resource => [resource.address, resource]));
  if (planned.length !== actual.size) return false;
  for (const resource of planned) {
    const live = actual.get(resource.address);
    if (!live || live.type !== resource.type || !resource.values || !live.values) return false;
    const identity = identityFields.filter(field => resource.values?.[field] != null);
    if (!identity.length || identity.some(field => !isDeepStrictEqual(resource.values?.[field], live.values?.[field]))) return false;
  }
  return (approved.resource_changes ?? []).every(change => {
    if (change.mode !== 'managed') return true;
    if (change.previous_address && change.previous_address !== change.address && actual.has(change.previous_address)) return false;
    const { actions, before } = change.change;
    if (actions.join(',') === 'delete') return !!change.deposed || !actual.has(change.address);
    if (actions.includes('delete') && actions.includes('create')) {
      // Replacements with a reused provider ID cannot be distinguished by their address.
      const storedId = actual.get(change.address)?.values?.id;
      return !!before?.id && !!storedId && !isDeepStrictEqual(before.id, storedId);
    }
    return true;
  });
}

export function stateHasAdvanced(state: StructuralStateVersion | null, before: StructuralStateVersion | null) {
  return !!state && (!before || state.lineage === before.lineage && state.serial > before.serial);
}

/**
 * The executor of `checkpoint` provably runs no OpenTofu any more, so an absent lock and unmoved
 * records mean what they say: it never got to change the records (it stopped before OpenTofu started,
 * or OpenTofu was stopped before it wrote them). True when its lease ran out (it renews the lease
 * while OpenTofu runs, and starts OpenTofu only within it), when it never launched (`pending`), or
 * when it recorded that it finished. An executor without a lease (an older Soldeck) proves nothing.
 */
export function executorProvablyStopped(checkpoint: ApplyCheckpoint) {
  if (checkpoint.executorStatus === 'finished' || checkpoint.executorStatus === 'pending') return true;
  return checkpoint.executorStatus === 'running' && checkpoint.executorLeaseExpiresAt !== undefined && !hasLiveExecutorLease(checkpoint);
}

/** OpenTofu's verification plan still wants changes: what they are, as people read them. */
export class RemainingChangesError extends Error {
  constructor(readonly remaining: NonNullable<TofuPlanView['resource_changes']>, message = 'OpenTofu verification found remaining changes.') {
    super(message);
    this.name = 'RemainingChangesError';
  }
}

export async function verifyInterruptedApply(
  store: StructuralArtifactStore,
  backendPrefix: string,
  started: ApplyCheckpoint,
  approved: TofuPlanView,
  verify: () => Promise<{ persistedState: StateView; refreshedState: StateView; stateAfterImport?: StructuralStateVersion | null }>,
  requireAdvancement = true,
  allowAbsentState = false,
  installId?: string,
): Promise<string | null> {
  try {
    await assertBackendUnlocked(store, backendPrefix, { installId });
    const state = await readBackendStateVersion(store, backendPrefix);
    const before = started.preApplyState;
    const stateMatchesBaseline = state
      ? !before || state.lineage === before.lineage && state.serial >= before.serial
      : allowAbsentState && before === null;
    if (!stateMatchesBaseline) {
      return 'Backend state is missing or has not advanced on the recorded lineage.';
    }
    // An absent lock alone cannot distinguish a worker paused before spawning tofu.
    if (requireAdvancement && (!state || !stateHasAdvanced(state, before))) {
      return 'Backend state has not advanced on the recorded lineage. The previous executor may still be starting.';
    }
    const { persistedState, refreshedState, stateAfterImport } = await verify();
    if (!matchesApprovedResources(approved, persistedState) || !matchesApprovedResources(approved, refreshedState)) {
      return 'Persisted or refreshed resource identities differ from the approved plan.';
    }
    await assertBackendUnlocked(store, backendPrefix, { installId });
    // Soldeck's own import of a resource Google made moved the records on: they must be as it left them.
    if (!sameStateVersion(await readBackendStateVersion(store, backendPrefix), stateAfterImport === undefined ? state : stateAfterImport)) {
      return 'Backend state changed during verification.';
    }
    return null;
  } catch (error) {
    // A lock in the way is said as it is: who holds it, since when, and how to release it.
    const held = error instanceof StateLockHeldError ? error
      : error instanceof Error && error.cause instanceof StateLockHeldError ? error.cause : null;
    if (held) return held.message;
    // What is left is said as it is (the runner names each part).
    if (error instanceof RemainingChangesError) return error.message;
    return 'Soldeck could not confirm afterwards which parts of the change were made.';
  }
}
