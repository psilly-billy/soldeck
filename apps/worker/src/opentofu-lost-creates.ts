/**
 * Resources an apply asked Google Cloud to create that OpenTofu's records do not hold.
 *
 * The Google provider records a new resource only once Google's create operation has finished: when
 * waiting for that operation fails or times out (a Cloud SQL instance that takes longer than the
 * provider waits, a network error while it waits), or when OpenTofu is stopped while it waits, the
 * provider forgets the resource (`d.SetId("")`) while Google goes on to create it. The next plan then
 * wants to create it again, Google answers "already exists", and deleting it in Soldeck would leave
 * it in Google, unseen.
 *
 * So whenever a plan after such an apply still wants to create a resource with a fixed name, Soldeck
 * asks Google whether a resource of that name is there, and takes it into the records
 * (`tofu import`) only when it can prove that the apply made it. Labels alone never prove that: a
 * copy keeps them (a Cloud SQL clone copies the source's labels, a Cloud Run service made again from
 * an exported file keeps its labels, and anyone can copy a description). The proof needs both:
 * - Ownership: Soldeck's marks of this Environment, by the one rule every caller uses
 *   (`classifyResourceOwnership`, which the install label decides), and each mark the create set
 *   (`managed-by`, `soldeck-org`, `soldeck-env`, and `soldeck-install` when the create set it)
 *   equal. For the kinds without labels: the ownership description the create set.
 * - Time: Google says the resource was created while the apply that tried to create it ran
 *   (`CreateWindow`), and that apply was not refused by Google with "already exists" on its first
 *   try (then the name was already taken and that apply made nothing). A copy made before the change
 *   started, or after it ended, fails this. The creation time is Google's own (Cloud Storage
 *   `time_created`, Cloud Run and Secret Manager `create_time`, Compute `creation_timestamp`; for a
 *   Cloud SQL instance and a network, which OpenTofu does not show, the API's `createTime` and
 *   `creationTimestamp` are read). Kinds Google gives no creation time (service accounts, Cloud
 *   Scheduler jobs, Pub/Sub topics) are never taken over.
 *
 * A resource of that name that is not provably made by the apply is never taken over: it is named
 * to the user, with what Soldeck found, and left as it is.
 *
 * How it asks: a plan with an `import` block for that one resource (saved nowhere, writes nothing),
 * whose JSON gives the resource as Google has it (`change.before`, measured with OpenTofu 1.13.9 and
 * provider 7.21.0: on import `labels` is empty and `effective_labels` holds every label). A resource
 * that is not there makes that plan fail with "Cannot import non-existent remote object".
 */
import { classifyResourceOwnership, SOLDECK_INSTALL_LABEL_KEY } from '@soldeck/core';
import { parseTofuPlanView, type TofuPlanView } from '@soldeck/gcp/structural-apply-recovery';
import { OpenTofuCommandError, pendingChanges } from './structural-transient-retry';
import type { RunCommand } from './opentofu-runner-base';

type ResourceChange = NonNullable<TofuPlanView['resource_changes']>[number];
type Values = Record<string, unknown>;

/** Kinds whose creation time OpenTofu does not show: it is read from the Google API instead. */
export type CreationTimeKind = 'sql_instance' | 'network';
/** Reads Google's creation time of a Cloud SQL instance or a network (null: Google has no such resource). */
export type ReadCreationTime = (kind: CreationTimeKind, projectId: string, name: string) => Promise<string | null>;

/**
 * When the apply that may have made a resource ran. `notBefore` is when it started (null: not known,
 * so nothing can be proven); `notAfter` when it ended (null: it may still have been running until
 * now). `refusedAsExisting`: Google refused the first apply that tried it with "already exists".
 */
export interface CreateWindow { notBefore: number | null; notAfter: number | null; refusedAsExisting: boolean }

export interface LostCreateContext {
  projectId: string;
  region: string;
  environmentId: string;
  /** This install's id; with it a resource labelled for another install is never this Environment's. */
  installId?: string | null;
  /** For each change that creates a resource: when the apply that may have made it ran, or null to not look it up. */
  window: (change: ResourceChange) => CreateWindow | null;
  describe: (change: ResourceChange) => string;
  readCreationTime?: ReadCreationTime;
  now?: () => number;
}

const text = (value: unknown) => typeof value === 'string' && value ? value : null;
const first = (value: unknown) => Array.isArray(value) && value[0] && typeof value[0] === 'object' ? value[0] as Values : {};
const labelsOf = (...maps: unknown[]) => Object.assign({}, ...maps.filter(map => map && typeof map === 'object')) as Record<string, unknown>;

interface Kind {
  id: (after: Values, scope: LostCreateContext) => string | null;
  labels?: (values: Values) => Record<string, unknown>;
  /** Google's creation time as OpenTofu shows it, or where to read it. Absent: Google gives none. */
  created?: ((live: Values) => string | null) | CreationTimeKind;
}

const createTime = (live: Values) => text(live.create_time);
const creationTimestamp = (live: Values) => text(live.creation_timestamp);

/** How each kind is found in Google by the name the plan gives it, where its ownership marks are, and its creation time. */
const KINDS: Record<string, Kind> = {
  google_sql_database_instance: {
    id: (after, { projectId }) => text(after.name) && `projects/${projectId}/instances/${after.name}`,
    labels: values => labelsOf(first(values.settings).user_labels),
    created: 'sql_instance',
  },
  google_storage_bucket: {
    id: (after, { projectId }) => text(after.name) && `${projectId}/${after.name}`,
    labels: values => labelsOf(values.labels, values.effective_labels),
    created: live => text(live.time_created),
  },
  google_cloud_run_v2_service: {
    id: (after, { projectId, region }) => text(after.name) && `projects/${projectId}/locations/${text(after.location) ?? region}/services/${after.name}`,
    labels: values => labelsOf(values.labels, values.effective_labels),
    created: createTime,
  },
  google_cloud_run_v2_job: {
    id: (after, { projectId, region }) => text(after.name) && `projects/${projectId}/locations/${text(after.location) ?? region}/jobs/${after.name}`,
    labels: values => labelsOf(values.labels, values.effective_labels),
    created: createTime,
  },
  google_secret_manager_secret: {
    id: (after, { projectId }) => text(after.secret_id) && `projects/${projectId}/secrets/${after.secret_id}`,
    labels: values => labelsOf(values.labels, values.effective_labels),
    created: createTime,
  },
  google_compute_global_address: {
    id: (after, { projectId }) => text(after.name) && `projects/${projectId}/global/addresses/${after.name}`,
    labels: values => labelsOf(values.labels, values.effective_labels),
    created: creationTimestamp,
  },
  google_compute_network: {
    id: (after, { projectId }) => text(after.name) && `projects/${projectId}/global/networks/${after.name}`,
    created: 'network',
  },
  google_compute_subnetwork: {
    id: (after, { projectId, region }) => text(after.name) && `projects/${projectId}/regions/${text(after.region) ?? region}/subnetworks/${after.name}`,
    created: creationTimestamp,
  },
  // Google gives no creation time for these: one of them is never taken over, only named to the user.
  google_pubsub_topic: {
    id: (after, { projectId }) => text(after.name) && `projects/${projectId}/topics/${after.name}`,
    labels: values => labelsOf(values.labels, values.effective_labels),
  },
  google_cloud_scheduler_job: {
    id: (after, { projectId, region }) => text(after.name) && `projects/${projectId}/locations/${text(after.region) ?? region}/jobs/${after.name}`,
  },
  google_service_account: {
    id: (after, { projectId }) => text(after.account_id) && `projects/${projectId}/serviceAccounts/${after.account_id}@${projectId}.iam.gserviceaccount.com`,
  },
};

const OWNERSHIP_KEYS = ['managed-by', 'soldeck-org', 'soldeck-env'] as const;

/** The marks the plan gives the new resource, by which Google's copy is recognised as this Environment's. */
function ownershipMarks(type: string, after: Values) {
  const labels = KINDS[type]?.labels?.(after);
  if (labels && OWNERSHIP_KEYS.every(key => typeof labels[key] === 'string' && labels[key])) {
    const keys = [...OWNERSHIP_KEYS, ...typeof labels[SOLDECK_INSTALL_LABEL_KEY] === 'string' ? [SOLDECK_INSTALL_LABEL_KEY] : []];
    return { labels: Object.fromEntries(keys.map(key => [key, labels[key]])) as Record<string, string> };
  }
  const description = text(after.description);
  return description && /(^|, )managed-by=soldeck, soldeck-org=[^,]+, soldeck-env=[^,]+/.test(description) ? { description } : null;
}

/** Whether Google's resource carries this Environment's marks, as the create set them. */
function carriesTheMarks(type: string, marks: NonNullable<ReturnType<typeof ownershipMarks>>, live: Values, context: LostCreateContext) {
  if (marks.labels) {
    const labels = KINDS[type]?.labels?.(live) ?? {};
    if (!Object.entries(marks.labels).every(([key, value]) => labels[key] === value)) return false;
    // The shared rule: a resource labelled for another install is not this install's, whatever its environment label says.
    const owner = classifyResourceOwnership(labels, {
      installId: context.installId ?? null, knownEnvironmentIds: new Set([context.environmentId.toLowerCase()]),
    });
    return owner.owner === 'this_install' && owner.environmentId === context.environmentId.toLowerCase();
  }
  return live.description === marks.description;
}

/** Only addresses and IDs OpenTofu reads as written are put into the import block. */
const SAFE_ADDRESS = /^[a-z0-9_]+\.[a-z0-9_]+(?:\["[A-Za-z0-9_./-]{1,200}"\]|\[\d{1,4}\])?$/;
const SAFE_ID = /^[A-Za-z0-9_./@:-]{1,400}$/;

const NOT_THERE = /Cannot import non-existent remote object/;

export interface LostCreates {
  /** Taken into the records (described as `describe` names them). */
  adopted: string[];
  /** A resource of that name is in Google but does not carry this Environment's marks. */
  foreign: string[];
  /**
   * A resource of that name carries this Environment's marks, but Soldeck cannot prove the apply made
   * it (made before the apply started or after it ended, Google refused the create as "already
   * exists", or Google gives no creation time): it may be a copy.
   */
  unproven: string[];
  /** Could not be asked (Google did not answer, or the kind or its name cannot be looked up). */
  unchecked: string[];
}

/** The file of the working folder that holds the import block while it is checked. */
export interface ImportBlockFile { write(text: string): Promise<void>; remove(): Promise<void> }

/** Whether Google made the resource while the apply ran, by Google's creation time. */
async function madeInWindow(change: ResourceChange, live: Values, window: CreateWindow, context: LostCreateContext) {
  if (window.refusedAsExisting || window.notBefore === null) return false;
  const created = KINDS[change.type]?.created;
  if (!created) return false;
  const name = text(live.name);
  const at = typeof created === 'function' ? created(live)
    : name && context.readCreationTime ? await context.readCreationTime(created, context.projectId, name) : null;
  const time = at ? Date.parse(at) : NaN;
  if (!Number.isFinite(time)) return false;
  return time >= window.notBefore && time <= (window.notAfter ?? (context.now ?? Date.now)());
}

/**
 * For every change of `plan` that creates a resource and for which `context.window` gives a window:
 * if Google holds a resource of that name that the apply provably made (see the header), `tofu
 * import` takes it into the records. Writes nothing to Google. `importBlock` writes and removes the
 * one file in the working folder of `run` that holds the import block; the runner owns every write
 * to that folder.
 */
export async function adoptLostCreates(
  run: RunCommand, importBlock: ImportBlockFile, plan: TofuPlanView, context: LostCreateContext,
): Promise<LostCreates> {
  const result: LostCreates = { adopted: [], foreign: [], unproven: [], unchecked: [] };
  for (const change of pendingChanges(plan)) {
    if (change.change.actions.join(',') !== 'create' || change.deposed) continue;
    const window = context.window(change);
    if (!window) continue;
    const after = (change.change.after ?? {}) as Values;
    const kind = KINDS[change.type];
    if (!kind) continue;
    const id = kind.id(after, context);
    const marks = ownershipMarks(change.type, after);
    if (!id || !marks || !SAFE_ADDRESS.test(change.address) || !SAFE_ID.test(id)) {
      result.unchecked.push(context.describe(change));
      continue;
    }
    let live: Values | null;
    try {
      await importBlock.write(`import {\n  to = ${change.address}\n  id = "${id}"\n}\n`);
      await run(['plan', '-input=false', '-lock-timeout=60s', `-target=${change.address}`, '-out=lost-create.tfplan']);
      const view = parseTofuPlanView(await run(['show', '-json', 'lost-create.tfplan']));
      const found = view.resource_changes?.find(candidate => candidate.address === change.address &&
        (candidate as ResourceChange & { change: { importing?: unknown } }).change.importing);
      live = (found?.change.before ?? null) as Values | null;
      if (!live) result.unchecked.push(context.describe(change));
    } catch (error) {
      const detail = error instanceof OpenTofuCommandError ? error.detail : error instanceof Error ? error.message : '';
      if (!NOT_THERE.test(detail)) result.unchecked.push(context.describe(change));
      continue;
    } finally {
      // The import block must not stay: `tofu import` below, and every later plan, run without it.
      await importBlock.remove();
    }
    if (!live) continue;
    if (!carriesTheMarks(change.type, marks, live, context)) {
      result.foreign.push(context.describe(change));
      continue;
    }
    let made: boolean;
    try {
      made = await madeInWindow(change, live, window, context);
    } catch {
      result.unchecked.push(context.describe(change));
      continue;
    }
    if (!made) {
      result.unproven.push(context.describe(change));
      continue;
    }
    await run(['import', '-input=false', '-lock-timeout=60s', change.address, id]);
    result.adopted.push(context.describe(change));
  }
  return result;
}

/** Sentences for the user about what `adoptLostCreates` found, or none. `deleting`: the change deletes it in Soldeck. */
export function describeLostCreates({ adopted, foreign, unproven, unchecked }: LostCreates, deleting = false): string[] {
  const names = (list: string[]) => list.map(item => item.replace(/^create /, '')).join('; ');
  const leftAlone = deleting ? 'Soldeck left it alone: it stays in Google Cloud after this deletion. Delete it in Google Cloud yourself if you no longer need it.'
    : 'Soldeck left it alone. Choose another name, or delete or import that resource in Google Cloud first.';
  return [
    ...adopted.length ? [`Google Cloud had already made ${names(adopted)} during the change that did not finish, though OpenTofu had not recorded it; Soldeck took it into the records.`] : [],
    ...foreign.length ? [`Google Cloud already has ${names(foreign)} under that name, and it was not made by this environment. ${leftAlone}`] : [],
    ...unproven.length ? [`Google Cloud has ${names(unproven)} with this environment's labels, but Soldeck cannot prove that the change made it: `
      + 'it was made before the change started or after it ended, Google refused the change because the name was taken, or Google gives no creation time for it. '
      + `It may be a copy (a copy keeps the labels of what it was copied from). ${leftAlone}`] : [],
    ...unchecked.length ? [`Soldeck could not check whether Google Cloud already has ${names(unchecked)}. Look in Google Cloud before you try again.`] : [],
  ];
}

/** One apply that did not finish, of one resource (`OpenTofuEnvironment.attemptWindows`). */
export interface AttemptRecord { resourceId: string; startedAt: string | null; endedAt: string | null; errorMessage: string | null }

/** Whether `message` says Google refused to create `name` because it already exists. */
export function refusedAsExisting(message: string | null | undefined, name: string) {
  if (!message) return false;
  return message.split(/(?=Error:)|\n\n/).some(part => /already exists|alreadyExists|Error 409/i.test(part) &&
    new RegExp(`(^|[^A-Za-z0-9_-])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^A-Za-z0-9_-]|$)`).test(part));
}

const timeOf = (value: string | null) => {
  const time = value ? Date.parse(value) : NaN;
  return Number.isFinite(time) ? time : null;
};

/**
 * The names an apply that did not finish tried to give resources that Soldeck never recorded as
 * applied (`attempted` are the specs of such applies, `applied` the last applied ones), each with the
 * window in which those applies ran (`records`, oldest first). Only a create of one of these names
 * can have been lost, so only these are looked up when a change is planned (`attemptedCreate`): a
 * new resource costs no extra plan.
 */
export function attemptedNames(
  attempted: readonly { id: string; spec: unknown }[], applied: readonly { id: string }[], records: readonly AttemptRecord[] = [],
): Map<string, CreateWindow> {
  const recorded = new Set(applied.map(resource => resource.id));
  const names = new Map<string, CreateWindow>();
  for (const { id, spec } of attempted) {
    if (recorded.has(id) || !spec || typeof spec !== 'object') continue;
    const tries = records.filter(record => record.resourceId === id)
      .sort((left, right) => (timeOf(left.startedAt) ?? 0) - (timeOf(right.startedAt) ?? 0));
    const starts = tries.map(record => timeOf(record.startedAt));
    const ends = tries.map(record => timeOf(record.endedAt));
    const window = (name: string): CreateWindow => ({
      notBefore: starts.length && starts.every(start => start !== null) ? starts[0]! : null,
      notAfter: ends.length && ends.every(end => end !== null) ? Math.max(...ends as number[]) : null,
      refusedAsExisting: refusedAsExisting(tries[0]?.errorMessage, name),
    });
    const { name, readReplicas } = spec as { name?: unknown; readReplicas?: unknown };
    if (typeof name === 'string') names.set(name, window(name));
    if (Array.isArray(readReplicas)) {
      for (const replica of readReplicas) if (typeof replica?.name === 'string') names.set(replica.name, window(replica.name));
    }
  }
  return names;
}

/** The window of `change` when it creates a resource with one of `names` (see `attemptedNames`), else null. */
export function attemptedCreate(names: ReadonlyMap<string, CreateWindow>) {
  return (change: ResourceChange): CreateWindow | null => {
    const after = (change.change.after ?? {}) as Values;
    const name = text(after.name) ?? text(after.secret_id);
    return name ? names.get(name) ?? null : null;
  };
}
