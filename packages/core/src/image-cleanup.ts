/**
 * Image cleanup of Soldeck's Artifact Registry repository (`soldeck`, one per project and region).
 *
 * Artifact Registry deletes images on its own schedule from cleanup rules set on the repository,
 * but those rules cannot see which images Cloud Run still uses. Soldeck therefore never lets a rule
 * delete an image on age alone. It marks an image as unused with a tag of its own
 * (`soldeck-unused-<digest>`) only after it read every Cloud Run revision and job of the project and
 * found none that uses it, and only when the image is already older than the chosen age and not
 * among the newest images of its service. The repository's delete rule matches only marked images,
 * and a keep rule keeps the newest images of every service whatever happens. A mark is removed
 * before Soldeck deploys the image again and whenever a later check finds the image in use.
 *
 * This file holds the pure parts: settings, the rules, image references and the decision for each
 * image. The Google calls are in packages/gcp/src/image-cleanup.ts.
 */

export const DEFAULT_IMAGE_KEEP_COUNT = 10;
export const DEFAULT_IMAGE_KEEP_DAYS = 30;
export const IMAGE_KEEP_COUNT_MIN = 1;
export const IMAGE_KEEP_COUNT_MAX = 100;
export const IMAGE_KEEP_DAYS_MIN = 1;
export const IMAGE_KEEP_DAYS_MAX = 3650;

/** Tag prefix of Soldeck's "checked: no revision or job uses this image" mark. */
export const UNUSED_IMAGE_TAG_PREFIX = 'soldeck-unused-';
/** Every cleanup rule Soldeck writes has an id with this prefix; rules with other ids are the user's own. */
export const SOLDECK_CLEANUP_POLICY_PREFIX = 'soldeck-';
export const KEEP_NEWEST_POLICY_ID = 'soldeck-keep-newest';
export const DELETE_UNUSED_POLICY_ID = 'soldeck-delete-unused';

const DAY_SECONDS = 86_400;
const DIGEST = /^sha256:[a-f0-9]{64}$/;

/** The image cleanup chosen for an environment. */
export interface ImageCleanupSettings {
  /** Images kept per service (Artifact Registry package), newest first, whatever their age. */
  keepCount: number;
  /** Unused images are deleted only once they are older than this. */
  keepDays: number;
  /** Artifact Registry only reports what it would delete (the repository's `cleanupPolicyDryRun`). */
  dryRun: boolean;
}

export const DEFAULT_IMAGE_CLEANUP: Readonly<ImageCleanupSettings> = Object.freeze({
  keepCount: DEFAULT_IMAGE_KEEP_COUNT, keepDays: DEFAULT_IMAGE_KEEP_DAYS, dryRun: false,
});

export class InvalidImageCleanup extends Error {}

function wholeNumber(value: unknown, name: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new InvalidImageCleanup(`${name} must be a whole number from ${min} to ${max}.`);
  }
  return value;
}

/** Reads `{ keepCount, keepDays, dryRun }` from a request; a missing field keeps `current`. */
export function parseImageCleanupSettings(input: unknown, current: ImageCleanupSettings = DEFAULT_IMAGE_CLEANUP): ImageCleanupSettings {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new InvalidImageCleanup('Send keepCount, keepDays or dryRun.');
  const body = input as Record<string, unknown>;
  const known = new Set(['keepCount', 'keepDays', 'dryRun']);
  const unknown = Object.keys(body).filter(key => !known.has(key));
  if (unknown.length) throw new InvalidImageCleanup(`Unknown field: ${unknown.join(', ')}.`);
  if (body.dryRun !== undefined && typeof body.dryRun !== 'boolean') throw new InvalidImageCleanup('dryRun must be true or false.');
  return {
    keepCount: body.keepCount === undefined ? current.keepCount
      : wholeNumber(body.keepCount, 'The number of images to keep', IMAGE_KEEP_COUNT_MIN, IMAGE_KEEP_COUNT_MAX),
    keepDays: body.keepDays === undefined ? current.keepDays
      : wholeNumber(body.keepDays, 'The number of days', IMAGE_KEEP_DAYS_MIN, IMAGE_KEEP_DAYS_MAX),
    dryRun: body.dryRun === undefined ? current.dryRun : body.dryRun as boolean,
  };
}

/**
 * Every environment in the same project and region uses the same repository. It follows the most
 * careful choice among them: the most images, the most days, and a dry run if any asks for one.
 */
export function effectiveImageCleanup(settings: readonly ImageCleanupSettings[]): ImageCleanupSettings {
  if (!settings.length) return { ...DEFAULT_IMAGE_CLEANUP };
  return {
    keepCount: Math.max(...settings.map(entry => entry.keepCount)),
    keepDays: Math.max(...settings.map(entry => entry.keepDays)),
    dryRun: settings.some(entry => entry.dryRun),
  };
}

/** A cleanup rule as the Artifact Registry REST API (v1) returns and accepts it. */
export interface ArtifactCleanupPolicy {
  id?: string;
  action?: string;
  condition?: {
    tagState?: string;
    tagPrefixes?: string[];
    versionNamePrefixes?: string[];
    packageNamePrefixes?: string[];
    olderThan?: string;
    newerThan?: string;
  };
  mostRecentVersions?: { packageNamePrefixes?: string[]; keepCount?: number };
}

export type ArtifactCleanupPolicies = Record<string, ArtifactCleanupPolicy>;

/** The mark Soldeck puts on an image it found unused. One per digest, so it is unique in its package. */
export function unusedImageTag(digest: string): string {
  if (!DIGEST.test(digest)) throw new Error('An image digest is sha256: followed by 64 hex characters.');
  return UNUSED_IMAGE_TAG_PREFIX + digest.slice('sha256:'.length);
}

export function isUnusedImageTag(tag: string): boolean {
  return tag.startsWith(UNUSED_IMAGE_TAG_PREFIX);
}

/** Soldeck's two rules for the settings. */
export function soldeckCleanupPolicies(settings: Pick<ImageCleanupSettings, 'keepCount' | 'keepDays'>): ArtifactCleanupPolicies {
  return {
    [KEEP_NEWEST_POLICY_ID]: {
      id: KEEP_NEWEST_POLICY_ID,
      action: 'KEEP',
      mostRecentVersions: { keepCount: settings.keepCount },
    },
    [DELETE_UNUSED_POLICY_ID]: {
      id: DELETE_UNUSED_POLICY_ID,
      action: 'DELETE',
      condition: { tagState: 'TAGGED', tagPrefixes: [UNUSED_IMAGE_TAG_PREFIX], olderThan: `${settings.keepDays * DAY_SECONDS}s` },
    },
  };
}

/** The repository's rules with Soldeck's replaced by `settings` and every other rule left as it is. */
export function mergeCleanupPolicies(existing: ArtifactCleanupPolicies | undefined, settings: ImageCleanupSettings): ArtifactCleanupPolicies {
  const merged: ArtifactCleanupPolicies = {};
  for (const [id, policy] of Object.entries(existing ?? {})) {
    if (!id.startsWith(SOLDECK_CLEANUP_POLICY_PREFIX)) merged[id] = policy;
  }
  return { ...merged, ...soldeckCleanupPolicies(settings) };
}

function durationDays(value: string | undefined): number | null {
  const match = /^(\d+)(?:\.0+)?s$/.exec(value ?? '');
  if (!match) return null;
  const seconds = Number(match[1]);
  return seconds % DAY_SECONDS === 0 ? seconds / DAY_SECONDS : null;
}

/**
 * JSON text that does not depend on the order of object keys: keys are sorted at every level and
 * undefined values left out. Google returns the keys of a map (such as `cleanupPolicies`) in an
 * order that changes from one read to the next, so two reads are compared or hashed in this form.
 */
export function canonicalJson(value: unknown): string {
  const sorted = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(entry => sorted(entry) ?? null);
    if (item && typeof item === 'object') {
      const record = item as Record<string, unknown>;
      return Object.fromEntries(Object.keys(record).sort().filter(key => record[key] !== undefined).map(key => [key, sorted(record[key])]));
    }
    return item;
  };
  return JSON.stringify(sorted(value) ?? null);
}

/** A duration such as `86400s` or `86400.000s` as whole seconds (`86400s`); anything else as it is. */
function canonicalDuration(value: string | undefined): string | undefined {
  const match = /^(\d+)(?:\.0+)?s$/.exec(value ?? '');
  return match ? `${Number(match[1])}s` : value;
}

/**
 * The cleanup rules of a repository in one form, for comparing two reads: key order, the order of
 * prefix lists, and values Google leaves out when they are the default (an unspecified enum, an
 * empty list, a keep count of 0), and `86400.000s` for `86400s`, do not make two reads differ.
 */
export function canonicalCleanupPolicies(policies: ArtifactCleanupPolicies | null | undefined): string {
  const list = (values: string[] | undefined) => values?.length ? [...values].sort() : undefined;
  const specified = (value: string | undefined) => value && !value.endsWith('_UNSPECIFIED') ? value : undefined;
  const empty = (value: Record<string, unknown>) => Object.values(value).every(entry => entry === undefined);
  const normalised: Record<string, unknown> = {};
  for (const [id, policy] of Object.entries(policies ?? {})) {
    const condition = {
      tagState: specified(policy.condition?.tagState),
      tagPrefixes: list(policy.condition?.tagPrefixes),
      versionNamePrefixes: list(policy.condition?.versionNamePrefixes),
      packageNamePrefixes: list(policy.condition?.packageNamePrefixes),
      olderThan: canonicalDuration(policy.condition?.olderThan),
      newerThan: canonicalDuration(policy.condition?.newerThan),
    };
    const recent = {
      packageNamePrefixes: list(policy.mostRecentVersions?.packageNamePrefixes),
      keepCount: policy.mostRecentVersions?.keepCount || undefined,
    };
    normalised[id] = {
      id: policy.id || id,
      action: specified(policy.action),
      condition: empty(condition) ? undefined : condition,
      mostRecentVersions: empty(recent) ? undefined : recent,
    };
  }
  return canonicalJson(normalised);
}

/** What a repository has now: Soldeck's settings when both its rules are there as Soldeck writes them, and the other rules. */
export interface RepositoryCleanupState {
  /** Soldeck's rules, read back. Null when they are missing or were changed outside Soldeck. */
  soldeck: ImageCleanupSettings | null;
  /** Soldeck's rule ids that are there but not as Soldeck wrote them. */
  changedOutside: string[];
  /** Rules that are not Soldeck's, by id, with a plain description. */
  others: { id: string; description: string }[];
  dryRun: boolean;
}

export function describeCleanupPolicy(policy: ArtifactCleanupPolicy): string {
  const action = policy.action === 'DELETE' ? 'Deletes' : policy.action === 'KEEP' ? 'Keeps' : 'Does something to';
  if (policy.mostRecentVersions) {
    const prefixes = policy.mostRecentVersions.packageNamePrefixes?.length
      ? ` of packages starting with ${policy.mostRecentVersions.packageNamePrefixes.join(', ')}` : ' of every package';
    return `${action} the ${policy.mostRecentVersions.keepCount ?? '?'} newest images${prefixes}`;
  }
  const parts: string[] = [];
  const condition = policy.condition ?? {};
  if (condition.tagState === 'TAGGED') parts.push('tagged');
  if (condition.tagState === 'UNTAGGED') parts.push('untagged');
  if (condition.tagPrefixes?.length) parts.push(`with a tag starting with ${condition.tagPrefixes.join(', ')}`);
  if (condition.packageNamePrefixes?.length) parts.push(`in packages starting with ${condition.packageNamePrefixes.join(', ')}`);
  if (condition.versionNamePrefixes?.length) parts.push(`with a digest starting with ${condition.versionNamePrefixes.join(', ')}`);
  const older = durationDays(condition.olderThan);
  if (condition.olderThan) parts.push(older === null ? `older than ${condition.olderThan}` : `older than ${older} days`);
  const newer = durationDays(condition.newerThan);
  if (condition.newerThan) parts.push(newer === null ? `newer than ${condition.newerThan}` : `newer than ${newer} days`);
  return `${action} images${parts.length ? ' ' + parts.join(', ') : ''}`;
}

export function readCleanupState(policies: ArtifactCleanupPolicies | undefined, dryRun: boolean | undefined): RepositoryCleanupState {
  const entries = Object.entries(policies ?? {});
  // By id: Google returns the rules in an order that changes from one read to the next.
  const others = entries.filter(([id]) => !id.startsWith(SOLDECK_CLEANUP_POLICY_PREFIX))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([id, policy]) => ({ id, description: describeCleanupPolicy(policy) }));
  const ours = entries.filter(([id]) => id.startsWith(SOLDECK_CLEANUP_POLICY_PREFIX));
  const keep = policies?.[KEEP_NEWEST_POLICY_ID];
  const remove = policies?.[DELETE_UNUSED_POLICY_ID];
  const keepCount = keep?.action === 'KEEP' && !keep.condition && !keep.mostRecentVersions?.packageNamePrefixes?.length
    ? keep.mostRecentVersions?.keepCount : undefined;
  const keepDays = remove?.action === 'DELETE' && remove.condition?.tagState === 'TAGGED' &&
    remove.condition.tagPrefixes?.length === 1 && remove.condition.tagPrefixes[0] === UNUSED_IMAGE_TAG_PREFIX &&
    !remove.condition.packageNamePrefixes?.length && !remove.condition.versionNamePrefixes?.length && !remove.condition.newerThan
    ? durationDays(remove.condition.olderThan) : null;
  const valid = typeof keepCount === 'number' && Number.isInteger(keepCount) && keepCount >= 1 && keepDays !== null && keepDays >= 1;
  const expected = new Set([KEEP_NEWEST_POLICY_ID, DELETE_UNUSED_POLICY_ID]);
  const changedOutside = ours.map(([id]) => id).filter(id => !expected.has(id) || !valid);
  return {
    soldeck: valid && ours.length === 2 ? { keepCount: keepCount!, keepDays: keepDays!, dryRun: dryRun === true } : null,
    changedOutside,
    others,
    dryRun: dryRun === true,
  };
}

/** An image in an Artifact Registry Docker repository, by reference. */
export interface RepositoryImageRef {
  /** `<location>-docker.pkg.dev` location: a region such as `europe-west1`, or a multi-region such as `us`. */
  location: string;
  projectId: string;
  repository: string;
  /** The package (image) name; may contain `/`. */
  packageName: string;
  tag?: string;
  digest?: string;
}

const IMAGE_REF = /^([a-z0-9-]+)-docker\.pkg\.dev\/([a-z][a-z0-9-]{4,28}[a-z0-9])\/([a-z0-9][a-z0-9._-]*)\/([a-z0-9._/-]+?)(?::([A-Za-z0-9_][A-Za-z0-9_.-]{0,127}))?(?:@(sha256:[a-f0-9]{64}))?$/;

/** Parses `<location>-docker.pkg.dev/<project>/<repository>/<package>[:tag][@sha256:…]`; null for anything else. */
export function parseRepositoryImageRef(reference: string): RepositoryImageRef | null {
  const match = IMAGE_REF.exec(reference.trim());
  if (!match) return null;
  const [, location, projectId, repository, packageName, tag, digest] = match;
  if (packageName.startsWith('/') || packageName.endsWith('/') || packageName.includes('//')) return null;
  return { location, projectId, repository, packageName, ...(tag ? { tag } : {}), ...(digest ? { digest } : {}) };
}

/** An image version of the repository, as Soldeck read it (Artifact Registry `versions`, view FULL). */
export interface RepositoryImage {
  packageName: string;
  digest: string;
  /** When the version was created in the repository: what the cleanup rules measure age from. */
  createTime: string;
  tags: string[];
  sizeBytes?: number;
  /**
   * For a multi-platform image (an image index): the digests of the images it lists, which are
   * versions of the same package. Null when Soldeck could not read them: then nothing of the
   * package is marked. Absent for a single image.
   */
  children?: string[] | null;
}

/** The images Cloud Run uses, by package. */
export interface ImagesInUse {
  digests: ReadonlyMap<string, ReadonlySet<string>>;
  /** Packages with a revision or job whose image digest could not be told: none of their images is marked. */
  unknownPackages: ReadonlySet<string>;
  /** False when any listing could not be read in full: then Soldeck marks nothing. */
  complete: boolean;
  /** Plain sentences: what could not be read. */
  problems: string[];
}

/**
 * - `in_use`: a revision or job uses it.
 * - `newest`: among the newest `keepCount` of its package.
 * - `recent`: younger than `keepDays`.
 * - `unknown`: Soldeck could not tell whether it is used.
 * - `child`: listed by a multi-platform image that is kept, so it is kept with it.
 * - `unused`: checked, unused, old enough and not among the newest. Only these are marked.
 */
export type ImageDecision = 'in_use' | 'newest' | 'recent' | 'unknown' | 'child' | 'unused';

export interface PlannedImage extends RepositoryImage {
  decision: ImageDecision;
  /** Carries Soldeck's unused mark now. */
  marked: boolean;
}

export interface ImageCleanupPlan {
  images: PlannedImage[];
  /** Images to mark now. */
  mark: PlannedImage[];
  /** Marked images that are no longer eligible: their mark is removed. */
  unmark: PlannedImage[];
  /** What Artifact Registry deletes on its next run once the plan is carried out (every `unused` image). */
  deleteCount: number;
  deleteBytes: number;
  keptCount: number;
  keptBytes: number;
}

/** Decides, per image, whether it may be marked. Never marks when `inUse` is incomplete. */
export function planImageCleanup(
  images: readonly RepositoryImage[],
  inUse: ImagesInUse,
  settings: Pick<ImageCleanupSettings, 'keepCount' | 'keepDays'>,
  now: Date,
): ImageCleanupPlan {
  const byPackage = new Map<string, RepositoryImage[]>();
  for (const image of images) byPackage.set(image.packageName, [...byPackage.get(image.packageName) ?? [], image]);
  const planned: PlannedImage[] = [];
  const cutoff = now.getTime() - settings.keepDays * DAY_SECONDS * 1000;
  for (const [packageName, versions] of byPackage) {
    const time = (image: RepositoryImage) => {
      const parsed = Date.parse(image.createTime);
      return Number.isFinite(parsed) ? parsed : Number.POSITIVE_INFINITY;
    };
    // The images a multi-platform image lists are versions of their own, but not images a service
    // deploys: they do not count toward the newest, and they are kept while their index is kept.
    const parents = new Map<string, string[]>();
    for (const image of versions) for (const child of image.children ?? []) parents.set(child, [...parents.get(child) ?? [], image.digest]);
    const unreadIndex = versions.some(image => image.children === null);
    const used = inUse.digests.get(packageName);
    const decide = (image: RepositoryImage, newest: boolean): ImageDecision => {
      const created = time(image);
      return used?.has(image.digest) ? 'in_use'
        : newest ? 'newest'
          : !inUse.complete || inUse.unknownPackages.has(packageName) || unreadIndex || !Number.isFinite(created) ? 'unknown'
            : created > cutoff ? 'recent'
              : 'unused';
    };
    const decisions = new Map<string, ImageDecision>();
    const top = [...versions].filter(image => !parents.has(image.digest))
      .sort((a, b) => time(b) - time(a) || a.digest.localeCompare(b.digest));
    top.forEach((image, index) => decisions.set(image.digest, decide(image, index < settings.keepCount)));
    for (const image of versions) {
      if (decisions.has(image.digest)) continue;
      const own = decide(image, false);
      const parentKept = (parents.get(image.digest) ?? []).some(parent => decisions.get(parent) !== 'unused');
      decisions.set(image.digest, own === 'in_use' ? own : parentKept ? 'child' : own);
    }
    for (const image of versions) planned.push({ ...image, decision: decisions.get(image.digest)!, marked: image.tags.some(isUnusedImageTag) });
  }
  const size = (list: PlannedImage[]) => list.reduce((sum, image) => sum + (image.sizeBytes ?? 0), 0);
  const unused = planned.filter(image => image.decision === 'unused');
  const kept = planned.filter(image => image.decision !== 'unused');
  return {
    images: planned,
    mark: unused.filter(image => !image.marked),
    unmark: kept.filter(image => image.marked),
    deleteCount: unused.length,
    deleteBytes: size(unused),
    keptCount: kept.length,
    keptBytes: size(kept),
  };
}

/** "10 newest images of each service, every image a revision or job uses, …" for the preview and the page. */
export function describeImageCleanup(settings: ImageCleanupSettings): string {
  const images = settings.keepCount === 1 ? 'the newest image' : `the ${settings.keepCount} newest images`;
  const days = settings.keepDays === 1 ? '1 day' : `${settings.keepDays} days`;
  return `Keeps ${images} of each service or job and every image a Cloud Run revision or job uses. ` +
    `Deletes the other images once they are ${days} old` +
    (settings.dryRun ? ', in a dry run: Artifact Registry only logs what it would delete.' : '.');
}

/**
 * Old Cloud Run revisions are deleted in the same cleanup, so that their images become unused.
 * A revision is deleted only when every one of these holds:
 * - it is older than the newest `keepCount` revisions of its service that became ready (by
 *   creation time; a revision that never became ready does not count, and is deleted once older);
 * - it is neither the service's latest created nor its latest ready revision;
 * - no traffic entry names it, in the service's traffic or in what Cloud Run reports as serving
 *   (`trafficStatuses`), whatever the percent or tag;
 * - no pending or approved Soldeck change, rollback or traffic record names it.
 * A service whose revisions Soldeck could not read in full, or with a revision without a creation
 * time or a Ready condition, loses none. Jobs keep their executions: an execution does not hold an image, the job's
 * current template does, and that image is always kept.
 */
export interface CloudRunTrafficEntry {
  type?: string;
  revision?: string;
  percent?: number;
  tag?: string;
}

export interface ServiceRevisions {
  /** `projects/P/locations/L/services/S`. */
  service: string;
  latestReadyRevision?: string;
  latestCreatedRevision?: string;
  traffic: CloudRunTrafficEntry[];
  trafficStatuses: CloudRunTrafficEntry[];
  /** `ready`: the revision's Ready condition succeeded. A revision without a Ready condition keeps the whole service. */
  revisions: { name: string; createTime: string; etag?: string; ready?: boolean }[];
}

/** `later`: deletable, but beyond what one apply deletes; the next apply takes it. */
export type RevisionDecision = 'newest' | 'latest' | 'traffic' | 'referenced' | 'unknown' | 'delete' | 'later';

export interface PlannedRevision {
  /** `projects/P/locations/L/services/S/revisions/R`. */
  name: string;
  service: string;
  createTime: string;
  etag?: string;
  decision: RevisionDecision;
}

/** The last part of a Cloud Run resource name (`…/revisions/R` gives `R`). */
export function shortRevisionName(name: string | undefined): string {
  return name?.split('/').at(-1) ?? '';
}

/**
 * What decides whether a revision may be deleted, as one string: the traffic, its tags and the
 * latest revisions. A deletion is refused when this changed since the preview.
 */
export function revisionGuardOf(service: Pick<ServiceRevisions, 'latestReadyRevision' | 'latestCreatedRevision' | 'traffic' | 'trafficStatuses'>): string {
  const entries = (list: CloudRunTrafficEntry[]) => list
    .map(entry => [entry.type ?? '', shortRevisionName(entry.revision), entry.percent ?? 0, entry.tag ?? ''].join('|'))
    .sort();
  return JSON.stringify({
    ready: shortRevisionName(service.latestReadyRevision), created: shortRevisionName(service.latestCreatedRevision),
    traffic: entries(service.traffic), serving: entries(service.trafficStatuses),
  });
}

/**
 * Decides, per revision, whether it is deleted. `isReferenced` answers whether a pending or approved
 * Soldeck change names the revision (by its short name).
 */
export function planRevisionCleanup(services: readonly ServiceRevisions[], keepCount: number,
  isReferenced: (revision: string) => boolean): PlannedRevision[] {
  const planned: PlannedRevision[] = [];
  for (const service of services) {
    const latest = new Set([shortRevisionName(service.latestReadyRevision), shortRevisionName(service.latestCreatedRevision)]);
    const named = new Set([...service.traffic, ...service.trafficStatuses].map(entry => shortRevisionName(entry.revision)).filter(Boolean));
    const time = (createTime: string) => Date.parse(createTime);
    const known = service.revisions.every(revision => Number.isFinite(time(revision.createTime)) && typeof revision.ready === 'boolean');
    const ordered = [...service.revisions].sort((a, b) => (time(b.createTime) - time(a.createTime)) || a.name.localeCompare(b.name));
    // Only revisions that became ready count toward the newest: one that never did cannot be
    // rolled back to. Every revision newer than the last ready one kept is kept too.
    let readySeen = 0;
    let keepNewer = true;
    ordered.forEach(revision => {
      const short = shortRevisionName(revision.name);
      const newest = keepNewer;
      if (revision.ready) readySeen += 1;
      if (readySeen >= keepCount) keepNewer = false;
      const decision: RevisionDecision = !known || !latest.size || latest.has('') ? 'unknown'
        : newest ? 'newest'
          : latest.has(short) ? 'latest'
            : named.has(short) ? 'traffic'
              : isReferenced(short) ? 'referenced'
                : 'delete';
      planned.push({ name: revision.name, service: service.service, createTime: revision.createTime,
        ...(revision.etag ? { etag: revision.etag } : {}), decision });
    });
  }
  return planned;
}

const IMAGE_REF_IN_TEXT = /[a-z0-9-]+-docker\.pkg\.dev\/[a-z][a-z0-9-]{4,28}[a-z0-9]\/[a-z0-9][a-z0-9._-]*\/[a-z0-9._/-]+?(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?(?:@sha256:[a-f0-9]{64})?(?![a-z0-9._/@:-])/g;

/** Every Artifact Registry image reference in a text (a deploy's source, a spec), parsed. */
export function repositoryImageRefsIn(text: string): RepositoryImageRef[] {
  return [...text.matchAll(IMAGE_REF_IN_TEXT)].map(match => parseRepositoryImageRef(match[0])).filter((ref): ref is RepositoryImageRef => ref !== null);
}

/** Whether a repository has Soldeck's delete rule, so that a mark there can lead to a deletion. */
export function hasUnusedImageRule(policies: ArtifactCleanupPolicies | undefined): boolean {
  return Object.values(policies ?? {}).some(policy => policy.action === 'DELETE' &&
    (policy.condition?.tagPrefixes ?? []).some(prefix => prefix.startsWith(UNUSED_IMAGE_TAG_PREFIX) || UNUSED_IMAGE_TAG_PREFIX.startsWith(prefix)));
}

/**
 * The repository's dry run after an apply. The dry run is one setting for every rule of the
 * repository, so when the repository has rules of the user's own, Soldeck leaves it as it is:
 * ending it would make their rules delete, starting it would stop them. Otherwise it follows
 * `settings`.
 */
export function dryRunAfterApply(current: Pick<RepositoryCleanupState, 'others' | 'dryRun'> | null, settings: Pick<ImageCleanupSettings, 'dryRun'>): boolean {
  return current && current.others.length > 0 ? current.dryRun : settings.dryRun;
}
