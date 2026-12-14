import { createHash } from 'node:crypto';
import {
  canonicalCleanupPolicies, dryRunAfterApply, hasUnusedImageRule, isUnusedImageTag, mergeCleanupPolicies, parseRepositoryImageRef, planImageCleanup,
  planRevisionCleanup, readCleanupState, repositoryImageRefsIn, revisionGuardOf, shortRevisionName, soldeckArtifactRepository, unusedImageTag,
  type ArtifactCleanupPolicies, type CloudRunTrafficEntry, type ImageCleanupPlan, type ImageCleanupSettings, type ImagesInUse,
  type PlannedImage, type PlannedRevision, type RepositoryCleanupState, type RepositoryImage, type ServiceRevisions,
} from '@soldeck/core';
import { GcpApiError, isClosedRegionAnswer } from './gcp-api-error';
import { locationPolicyCheck, type LocationPolicyAnswer, type LocationPolicyCheck } from './gcp-location-policy';
import type { GcpUserTokenProvider } from './gcp-token-provider';

/**
 * Image cleanup of Soldeck's Artifact Registry repository, as the signed-in Google account.
 * The rules and the decision per image are in packages/core/src/image-cleanup.ts; this file reads
 * Artifact Registry and Cloud Run, sets and clears Soldeck's unused marks and sets the repository's
 * cleanup rules.
 *
 * Safety, in short: an image is marked only after a complete read of every Cloud Run revision and
 * job of the project found nothing that uses it; every incomplete read marks nothing. After marking,
 * the revisions are read again and any image that became used is unmarked. A deploy clears the
 * image's mark before it creates a revision (`clearUnusedImageMark`) and again after.
 *
 * Applying a preview also deletes the old revisions of Soldeck's services that it listed (the rule is
 * `planRevisionCleanup` in core). Right before each delete the service is read again, and the delete
 * is refused when its traffic, tags or latest revisions changed since the preview. Cloud Run ignores
 * an etag on a revision delete, so that read, and Cloud Run's own refusal to delete the latest
 * created or a serving revision, are the guard. The images those revisions held are then marked like
 * any other unused image, after a fresh read.
 */

type Requester = Pick<GcpUserTokenProvider, 'requestJson'>;

const REGISTRY = 'https://artifactregistry.googleapis.com/v1';
const RUN_V2 = 'https://run.googleapis.com/v2';
const RUN_V1 = 'https://run.googleapis.com/v1';
const MAX_PAGES = 200;
const DIGEST = /sha256:[a-f0-9]{64}/;
const REGION = /^[a-z]+-[a-z]+[0-9]+$/;

export interface ImageRepositoryLocation {
  projectId: string;
  region: string;
}

interface Repository {
  name?: string;
  format?: string;
  mode?: string;
  cleanupPolicies?: ArtifactCleanupPolicies;
  cleanupPolicyDryRun?: boolean;
}

interface ArtifactPackage { name?: string }
interface ArtifactVersion {
  name?: string;
  createTime?: string;
  relatedTags?: { name?: string; version?: string }[];
  metadata?: { imageSizeBytes?: string | number; mediaType?: string };
}

/** Media types of a multi-platform image (an image index), whose listed images are versions of their own. */
const INDEX_MEDIA_TYPES = new Set(['application/vnd.oci.image.index.v1+json', 'application/vnd.docker.distribution.manifest.list.v2+json']);

interface RunContainer { name?: string; image?: string }
interface RunService {
  name?: string;
  template?: { containers?: RunContainer[] };
  traffic?: CloudRunTrafficEntry[];
  trafficStatuses?: CloudRunTrafficEntry[];
  latestReadyRevision?: string;
  latestCreatedRevision?: string;
}
interface RunRevision {
  name?: string;
  createTime?: string;
  conditions?: { type?: string; state?: string }[];
  etag?: string;
  containers?: RunContainer[];
  containerStatuses?: { name?: string; imageDigest?: string }[];
}
interface RunOperation { name?: string; done?: boolean; error?: { code?: number; message?: string } }

/**
 * What Soldeck's records say, for one apply:
 * - `services`: the services whose old revisions this apply may delete (short names): the ones
 *   Soldeck manages for the Environment the preview is for, in the repository's region;
 * - `references`: the text of Soldeck's records that name revisions or images: pending or approved
 *   work (deploys, rollbacks, traffic changes, changes to resources), active deploys and resource
 *   specs, also of other projects that deploy images of this repository. A revision or image named
 *   in it is kept.
 */
export interface RevisionCleanupScope {
  services: readonly string[];
  references: readonly string[];
}

/** At most this many revisions are deleted by one apply; the preview says how many remain for the next. */
export const MAX_REVISIONS_PER_APPLY = 50;

/** A revision the cleanup deleted, for Activity. */
export interface DeletedRevision {
  projectId: string;
  region: string;
  service: string;
  revision: string;
  createTime: string;
  /** False when Cloud Run was still deleting it when Soldeck stopped waiting. */
  finished: boolean;
}

/** A listed revision Soldeck kept during the apply: pending work named it by then, or Cloud Run refused the delete. */
export interface KeptRevision {
  service: string;
  revision: string;
  reason: 'named_by_pending_work' | 'refused_by_cloud_run';
}

export interface ImageCleanupApplyOptions {
  scope?: RevisionCleanupScope;
  /** Called after each revision delete, before the next one starts. */
  onRevisionDeleted?: (revision: DeletedRevision) => Promise<void>;
  /** Soldeck's records read again right before each delete: a revision they name by then is kept. */
  readReferences?: () => Promise<readonly string[]>;
  /** Waits between reads of a delete operation (tests pass one that does not wait). */
  wait?: (ms: number) => Promise<void>;
  /** The location policy as the request that queued this apply read it: then the apply reads it no more. */
  locationPolicy?: LocationPolicyAnswer;
}
interface RunJob { name?: string; template?: { template?: { containers?: RunContainer[] } } }

/** A read of the repository and its images could not be made: nothing was marked or changed. */
export class ImageCleanupUnavailable extends Error {}
/** The repository or its images changed since the preview the user saw. */
export class ImageCleanupPreviewChanged extends Error {}

function repositoryPath({ projectId, region }: ImageRepositoryLocation) {
  return `projects/${encodeURIComponent(projectId)}/locations/${encodeURIComponent(region)}/repositories/${encodeURIComponent(soldeckArtifactRepository())}`;
}

function describe({ projectId, region }: ImageRepositoryLocation) {
  return `the Artifact Registry repository "${soldeckArtifactRepository()}" in ${projectId}/${region}`;
}

function reason(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * `run(item)` for every item, at most `limit` at a time, results in the order of `items`. Each read
 * keeps its own retry (transient-read.ts); the limit keeps a burst of parallel reads well inside
 * Google's per-minute read quotas.
 */
async function mapLimit<T, R>(items: readonly T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await run(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/** Parallel reads of Cloud Run and Artifact Registry in one check. */
const READ_CONCURRENCY = 8;

/**
 * Whether the regions Cloud Run refused as closed (`isClosedRegionAnswer`: 403 with the reason
 * LOCATION_POLICY_VIOLATED) can count as empty. Null when they can; otherwise why not.
 *
 * Google gives that answer for two kinds of region: one it has not opened to the project (such as
 * me-central2; live, also in a project with no organisation and no policy) and one an
 * organisation policy on resource locations (`constraints/gcp.resourceLocations`) closes. The first
 * cannot hold anything of the project: nothing can be created where the project was never let in.
 * The second can: the policy stops new resources, and a service or job made before it may still
 * use an image. So Soldeck reads the policy that applies to the project, inherited ones included
 * (`readLocationPolicy`, the same rule the inventory uses), once per preview or apply (`policy`).
 * With no location rule in it, every closed region is of the first kind and empty. With one, or
 * when the policy cannot be read, a closed region is a failed read and nothing is marked: a needed
 * image is never marked on a guess.
 */
async function closedRegionsBlock(policy: LocationPolicyCheck): Promise<string | null> {
  const answer = await policy();
  if (answer.kind === 'none') return null;
  return answer.kind === 'limits'
    ? 'an organisation policy limits the locations of this project, so they may hold services or jobs created before it'
    : `Soldeck could not read whether an organisation policy limits the locations of this project (${answer.reason})`;
}

/** One read of the location policy for everything a preview, an apply or a mark check reads. */
function policyFor(request: Requester, location: ImageRepositoryLocation, known?: LocationPolicyAnswer): LocationPolicyCheck {
  return locationPolicyCheck(request, location.projectId, undefined, known);
}

/** Every page of a Google list call. Throws on any failed page. */
async function listAll<T>(request: Requester, projectId: string, url: string, collection: string,
  onPage?: (page: Record<string, unknown>) => void): Promise<T[]> {
  const items: T[] = [];
  let pageToken: string | undefined;
  const seen = new Set<string>();
  for (let page = 0; page < MAX_PAGES; page++) {
    const pageUrl = new URL(url);
    if (pageToken) pageUrl.searchParams.set('pageToken', pageToken);
    const body = await request.requestJson<Record<string, unknown>>(projectId, pageUrl.href);
    const list = body?.[collection];
    if (list !== undefined && !Array.isArray(list)) throw new Error(`Google returned an unexpected ${collection} list.`);
    items.push(...(list ?? []) as T[]);
    onPage?.(body);
    const next = body?.nextPageToken;
    if (next === undefined || next === '') return items;
    if (typeof next !== 'string' || seen.has(next)) throw new Error(`Google returned an unexpected page token for ${collection}.`);
    seen.add(next);
    pageToken = next;
  }
  throw new Error(`The ${collection} list did not end after ${MAX_PAGES} pages.`);
}

/** The repository, or null when it does not exist (no deploy from GitHub has created it yet). */
export async function readImageRepository(request: Requester, location: ImageRepositoryLocation): Promise<Repository | null> {
  try {
    return await request.requestJson<Repository>(location.projectId, `${REGISTRY}/${repositoryPath(location)}`);
  } catch (error) {
    if (error instanceof GcpApiError && error.status === 404) return null;
    throw new ImageCleanupUnavailable(`Soldeck could not read ${describe(location)}: ${reason(error)}`, { cause: error });
  }
}

/** The package of `projects/<id or number>/locations/<region>/repositories/<repository>/packages/<package, encoded>`. */
function packageNameOf(name: string | undefined, location: ImageRepositoryLocation): string | null {
  const parts = name?.split('/') ?? [];
  if (parts.length !== 8 || parts[0] !== 'projects' || parts[2] !== 'locations' || parts[3] !== location.region ||
      parts[4] !== 'repositories' || parts[5] !== soldeckArtifactRepository() || parts[6] !== 'packages' || !parts[7]) return null;
  return decodeURIComponent(parts[7]);
}

/**
 * The digests a multi-platform image lists, from its manifest (Docker Registry API of Artifact
 * Registry, `GET /v2/<project>/<repository>/<package>/manifests/<digest>`). Null when it cannot be
 * read: then nothing of the package is marked.
 */
async function readIndexChildren(request: Requester, location: ImageRepositoryLocation, packageName: string,
  digest: string): Promise<string[] | null> {
  const url = `https://${location.region}-docker.pkg.dev/v2/${encodeURIComponent(location.projectId)}/${soldeckArtifactRepository()}/` +
    `${packageName.split('/').map(encodeURIComponent).join('/')}/manifests/${digest}`;
  try {
    const manifest = await request.requestJson<{ manifests?: { digest?: string }[] }>(location.projectId, url, {
      headers: { Accept: [...INDEX_MEDIA_TYPES].join(', ') },
    });
    const digests = (manifest?.manifests ?? []).map(entry => entry.digest);
    return Array.isArray(manifest?.manifests) && digests.every(entry => typeof entry === 'string' && /^sha256:[a-f0-9]{64}$/.test(entry))
      ? digests as string[] : null;
  } catch {
    return null;
  }
}

/** Every image version of the repository, with its tags, age and size. */
export async function readRepositoryImages(request: Requester, location: ImageRepositoryLocation): Promise<RepositoryImage[]> {
  const path = repositoryPath(location);
  try {
    const packages = await listAll<ArtifactPackage>(request, location.projectId, `${REGISTRY}/${path}/packages?pageSize=1000`, 'packages');
    // The packages in parallel, the versions of each in order.
    const perPackage = await mapLimit(packages, READ_CONCURRENCY, async entry => {
      const images: RepositoryImage[] = [];
      const packageName = packageNameOf(entry.name, location);
      if (!packageName) throw new Error(`Artifact Registry returned an unexpected package name: ${entry.name ?? '(none)'}.`);
      const versions = await listAll<ArtifactVersion>(request, location.projectId,
        `${REGISTRY}/${path}/packages/${encodeURIComponent(packageName)}/versions?view=FULL&pageSize=1000`, 'versions');
      for (const version of versions) {
        const digest = version.name?.split('/versions/')[1];
        if (!digest || !/^sha256:[a-f0-9]{64}$/.test(decodeURIComponent(digest))) {
          throw new Error(`Artifact Registry returned an unexpected version name: ${version.name ?? '(none)'}.`);
        }
        const size = Number(version.metadata?.imageSizeBytes);
        const children = INDEX_MEDIA_TYPES.has(version.metadata?.mediaType ?? '')
          ? await readIndexChildren(request, location, packageName, decodeURIComponent(digest)) : undefined;
        images.push({
          packageName,
          digest: decodeURIComponent(digest),
          createTime: version.createTime ?? '',
          tags: (version.relatedTags ?? []).map(tag => tag.name?.split('/tags/')[1]).filter((tag): tag is string => Boolean(tag))
            .map(tag => decodeURIComponent(tag)),
          ...(Number.isFinite(size) && size >= 0 ? { sizeBytes: size } : {}),
          ...(children !== undefined ? { children } : {}),
        });
      }
      return images;
    });
    return perPackage.flat();
  } catch (error) {
    throw new ImageCleanupUnavailable(`Soldeck could not list the images of ${describe(location)}: ${reason(error)}`, { cause: error });
  }
}

interface CloudRunRead {
  /** Every service of the project, with its revisions; null revisions when they could not be read. */
  services: { service: RunService; revisions: RunRevision[] | null }[];
  jobs: RunJob[];
  problems: string[];
  /** Regions Cloud Run refused as closed and that hold nothing (`closedRegionsBlock`): named in the preview. */
  skippedRegions: string[];
}

/**
 * Every Cloud Run service with its revisions, and every job, in every region of the project.
 * Anything it cannot read in full is a problem, and any problem marks nothing.
 */
async function readCloudRun(request: Requester, location: ImageRepositoryLocation, policy: LocationPolicyCheck): Promise<CloudRunRead> {
  const problems: string[] = [];
  const project = encodeURIComponent(location.projectId);
  let services: RunService[] = [];
  const unreachable = new Set<string>();
  try {
    services = await listAll<RunService>(request, location.projectId, `${RUN_V2}/projects/${project}/locations/-/services?pageSize=100`, 'services',
      page => {
        if (!Array.isArray(page.unreachable)) return;
        for (const entry of page.unreachable) unreachable.add(String(entry));
      });
  } catch (error) {
    problems.push(`Soldeck could not list the Cloud Run services of ${location.projectId}: ${reason(error)}`);
  }
  // The list over all regions names as unreachable every region the project cannot use, on every
  // read. Each is listed on its own: one Cloud Run refuses as closed is decided below; one that
  // answers anything else, or lists services, is read like any other.
  const closed = new Set<string>();
  const regional = await mapLimit([...unreachable].sort(), READ_CONCURRENCY, async region => {
    if (!REGION.test(region)) return { problem: `Cloud Run did not list the services of ${region}.` };
    try {
      let still = false;
      const listed = await listAll<RunService>(request, location.projectId,
        `${RUN_V2}/projects/${project}/locations/${encodeURIComponent(region)}/services?pageSize=100`, 'services',
        page => { if (Array.isArray(page.unreachable) && page.unreachable.length) still = true; });
      return still ? { problem: `Cloud Run did not list the services of ${region}.` } : { listed };
    } catch (error) {
      if (isClosedRegionAnswer(error)) {
        closed.add(region);
        return {};
      }
      return { problem: `Cloud Run did not list the services of ${region}: ${reason(error)}` };
    }
  });
  for (const entry of regional) {
    if (entry.problem) problems.push(entry.problem);
    services.push(...entry.listed ?? []);
  }
  const named = services.filter(service => {
    if (service.name && /^projects\/[^/]+\/locations\/[^/]+\/services\/[^/]+$/.test(service.name)) return true;
    problems.push('Cloud Run returned a service without a name.');
    return false;
  });
  const read: CloudRunRead['services'] = await mapLimit(named, READ_CONCURRENCY, async service => {
    try {
      return { service, revisions: await listAll<RunRevision>(request, location.projectId, `${RUN_V2}/${service.name}/revisions?pageSize=100`, 'revisions') };
    } catch (error) {
      problems.push(`Soldeck could not list the revisions of ${service.name!.split('/').at(-1)}: ${reason(error)}`);
      return { service, revisions: null };
    }
  });

  let regions: string[] = [];
  try {
    const locations = await listAll<{ locationId?: string }>(request, location.projectId, `${RUN_V1}/projects/${project}/locations`, 'locations');
    regions = locations.map(entry => entry.locationId).filter((id): id is string => Boolean(id && REGION.test(id)));
  } catch (error) {
    problems.push(`Soldeck could not list the Cloud Run regions of ${location.projectId}: ${reason(error)}`);
  }
  // Also the regions the services list named: the locations list is not stable (live, a closed
  // region was in it one day and not the next).
  regions = [...new Set([...regions, ...[...unreachable].filter(region => REGION.test(region))])].sort();
  const perRegion = await mapLimit(regions, READ_CONCURRENCY, async region => {
    try {
      return await listAll<RunJob>(request, location.projectId,
        `${RUN_V2}/projects/${project}/locations/${encodeURIComponent(region)}/jobs?pageSize=100`, 'jobs');
    } catch (error) {
      if (isClosedRegionAnswer(error)) closed.add(region);
      else problems.push(`Soldeck could not list the Cloud Run jobs in ${region}: ${reason(error)}`);
      return [];
    }
  });
  const closedRegions = [...closed].sort();
  if (closedRegions.length) {
    const block = await closedRegionsBlock(policy);
    if (block) {
      problems.push(`Cloud Run refused to list ${closedRegions.join(', ')} as closed to this project, and ${block}. ` +
        'So no image is marked for deletion.');
    }
    return { services: read, jobs: perRegion.flat(), problems, skippedRegions: block ? [] : closedRegions };
  }
  return { services: read, jobs: perRegion.flat(), problems, skippedRegions: [] };
}

/**
 * Which images of the repository `read` uses: every revision, every service template (the next
 * revision) and every job template. `without` names revisions to leave out: the ones the cleanup
 * deletes, for the preview of what happens after.
 */
function imagesInUseOf(read: CloudRunRead, location: ImageRepositoryLocation, images: readonly RepositoryImage[],
  without: ReadonlySet<string> = new Set(), references: readonly string[] = []): ImagesInUse {
  const repository = soldeckArtifactRepository();
  const digests = new Map<string, Set<string>>();
  const unknownPackages = new Set<string>();
  const tagIndex = new Map<string, string>();
  for (const image of images) for (const tag of image.tags) tagIndex.set(`${image.packageName}:${tag}`, image.digest);

  const use = (reference: string | undefined, resolvedDigest?: string, resolveTag = false) => {
    if (!reference) return;
    const parsed = parseRepositoryImageRef(reference);
    if (!parsed || parsed.projectId !== location.projectId || parsed.location !== location.region || parsed.repository !== repository) return;
    const digest = parsed.digest ?? resolvedDigest?.match(DIGEST)?.[0] ??
      (resolveTag && parsed.tag ? tagIndex.get(`${parsed.packageName}:${parsed.tag}`) : undefined);
    if (!digest) {
      unknownPackages.add(parsed.packageName);
      return;
    }
    const set = digests.get(parsed.packageName) ?? new Set<string>();
    set.add(digest);
    digests.set(parsed.packageName, set);
  };

  for (const { service, revisions } of read.services) {
    // The template is what the next revision runs, also while Cloud Run is still creating it.
    for (const container of service.template?.containers ?? []) use(container.image, undefined, true);
    for (const revision of revisions ?? []) {
      if (revision.name && without.has(revision.name)) continue;
      for (const container of revision.containers ?? []) {
        const status = revision.containerStatuses?.find(entry => entry.name === container.name) ??
          (revision.containers?.length === 1 ? revision.containerStatuses?.[0] : undefined);
        use(container.image, status?.imageDigest);
      }
    }
  }
  // A job names the image it runs as Cloud Run resolved it when the job was last updated: a tag
  // may have moved since, so a job by tag keeps its whole package.
  for (const job of read.jobs) for (const container of job.template?.template?.containers ?? []) use(container.image);
  // Soldeck's own records: an image a waiting or active deploy, or a resource's spec, names is
  // kept, also when it is deployed in another project. One by tag keeps its whole package.
  for (const text of references) for (const ref of repositoryImageRefsIn(text)) use(`${ref.location}-docker.pkg.dev/${ref.projectId}/${ref.repository}/${ref.packageName}${ref.tag ? `:${ref.tag}` : ''}${ref.digest ? `@${ref.digest}` : ''}`);
  return { digests, unknownPackages, complete: read.problems.length === 0, problems: [...read.problems] };
}

/**
 * Which images of the repository Cloud Run uses: every revision of every service, every service
 * template and every job, in every region of the project. Anything it cannot read in full makes the
 * answer incomplete, and an incomplete answer marks nothing.
 */
export async function readImagesInUse(
  request: Requester, location: ImageRepositoryLocation, images: readonly RepositoryImage[], references: readonly string[] = [],
  policy: LocationPolicyCheck = policyFor(request, location),
): Promise<ImagesInUse> {
  return imagesInUseOf(await readCloudRun(request, location, policy), location, images, new Set(), references);
}

/** The services of `scope` in the repository's region, as the revision rule reads them. */
function serviceRevisionsOf(read: CloudRunRead, location: ImageRepositoryLocation, scope: RevisionCleanupScope): ServiceRevisions[] {
  const wanted = new Set(scope.services.map(name => `projects/${location.projectId}/locations/${location.region}/services/${name}`));
  const list: ServiceRevisions[] = [];
  for (const { service, revisions } of read.services) {
    // Cloud Run may name the project by number; the region and service decide.
    const name = service.name ?? '';
    const [, , , region, , serviceName] = name.split('/');
    if (!revisions || !wanted.has(`projects/${location.projectId}/locations/${region}/services/${serviceName}`)) continue;
    list.push(serviceRevisionsFrom(service, revisions));
  }
  return list;
}

function serviceRevisionsFrom(service: RunService, revisions: RunRevision[]): ServiceRevisions {
  return {
    service: service.name ?? '',
    latestReadyRevision: service.latestReadyRevision,
    latestCreatedRevision: service.latestCreatedRevision,
    traffic: service.traffic ?? [],
    trafficStatuses: service.trafficStatuses ?? [],
    revisions: revisions.map(revision => {
      const ready = revision.conditions?.find(condition => condition.type === 'Ready')?.state;
      return {
        name: revision.name ?? '', createTime: revision.createTime ?? '', ...(revision.etag ? { etag: revision.etag } : {}),
        ...(ready ? { ready: ready === 'CONDITION_SUCCEEDED' } : {}),
      };
    }),
  };
}

function versionName(location: ImageRepositoryLocation, image: Pick<RepositoryImage, 'packageName' | 'digest'>) {
  return `${repositoryPath(location)}/packages/${encodeURIComponent(image.packageName)}/versions/${image.digest}`;
}

async function addMark(request: Requester, location: ImageRepositoryLocation, image: PlannedImage) {
  const packagePath = `${repositoryPath(location)}/packages/${encodeURIComponent(image.packageName)}`;
  const tag = unusedImageTag(image.digest);
  try {
    await request.requestJson(location.projectId, `${REGISTRY}/${packagePath}/tags?tagId=${encodeURIComponent(tag)}`, {
      method: 'POST',
      body: JSON.stringify({ name: `${packagePath}/tags/${tag}`, version: versionName(location, image) }),
    });
  } catch (error) {
    // The mark is one per digest, so one that is already there is this same mark.
    if (error instanceof GcpApiError && error.status === 409) return;
    throw error;
  }
}

async function removeMarks(request: Requester, location: ImageRepositoryLocation, image: Pick<RepositoryImage, 'packageName' | 'tags'>) {
  const packagePath = `${repositoryPath(location)}/packages/${encodeURIComponent(image.packageName)}`;
  for (const tag of image.tags.filter(isUnusedImageTag)) {
    try {
      await request.requestJson(location.projectId, `${REGISTRY}/${packagePath}/tags/${encodeURIComponent(tag)}`, { method: 'DELETE' });
    } catch (error) {
      if (!(error instanceof GcpApiError && error.status === 404)) throw error;
    }
  }
}

export interface ImageCleanupPreview {
  /** False when the repository does not exist yet: the first deploy from GitHub creates it with these rules. */
  repositoryExists: boolean;
  repository: string;
  projectId: string;
  region: string;
  current: RepositoryCleanupState | null;
  settings: ImageCleanupSettings;
  /** Null when the repository does not exist or Soldeck could not read its images. */
  plan: Pick<ImageCleanupPlan, 'deleteCount' | 'deleteBytes' | 'keptCount' | 'keptBytes'> & {
    inUseCount: number;
    unknownCount: number;
    /** Up to 50 of the images that would be deleted, oldest first. */
    deletions: { packageName: string; digest: string; createTime: string; sizeBytes?: number }[];
  } | null;
  /**
   * The old revisions applying deletes, with their images counted above as unused. Null when
   * Soldeck did not look at revisions (no repository, or nothing to look at).
   */
  revisions: {
    deleteCount: number;
    keptCount: number;
    /** Up to 50 of them, oldest first, by short name. */
    deletions: { service: string; revision: string; createTime: string }[];
    /** In a dry run they are listed only, and nothing is deleted. */
    dryRun: boolean;
    /** Revisions the rule would also delete, left for the next apply (`MAX_REVISIONS_PER_APPLY`). */
    remaining: number;
  } | null;
  /**
   * The repository's dry run once applied. It stays as it is when the repository has rules of the
   * user's own (`dryRunAfterApply`), which `dryRunKept` then says.
   */
  dryRunAfterApply: boolean;
  dryRunKept: boolean;
  /** Why some images cannot be marked now. Empty when every read was complete. */
  problems: string[];
  /** Regions Cloud Run refused as closed to the project, counted as empty because no location policy applies. */
  skippedRegions: string[];
  /** Ties an apply to exactly this preview. */
  previewToken: string;
}

const byAge = (a: { createTime: string; name?: string; digest?: string }, b: { createTime: string; name?: string; digest?: string }) =>
  a.createTime.localeCompare(b.createTime) || (a.name ?? a.digest ?? '').localeCompare(b.name ?? b.digest ?? '');

interface Evaluation {
  repository: Repository | null;
  images: RepositoryImage[];
  inUse: ImagesInUse | null;
  plan: ImageCleanupPlan | null;
  imagesError: string | null;
  /** Every revision of the services in scope, with its decision; empty without a scope or after an incomplete read. */
  revisions: PlannedRevision[];
  /** `revisionGuardOf` of each service that loses a revision. */
  guards: Map<string, string>;
  looked: boolean;
  skippedRegions: string[];
}

async function evaluate(request: Requester, location: ImageRepositoryLocation, settings: Pick<ImageCleanupSettings, 'keepCount' | 'keepDays'>,
  now: Date, scope: RevisionCleanupScope | undefined, policy: LocationPolicyCheck): Promise<Evaluation> {
  const none = { inUse: null, plan: null, revisions: [], guards: new Map<string, string>(), looked: false, skippedRegions: [] };
  const repository = await readImageRepository(request, location);
  if (!repository) return { repository, images: [], imagesError: null, ...none };
  let images: RepositoryImage[];
  try {
    images = await readRepositoryImages(request, location);
  } catch (error) {
    return { repository, images: [], imagesError: reason(error), ...none };
  }
  const read = await readCloudRun(request, location, policy);
  // Revisions are deleted only after a complete read of Cloud Run.
  const services = scope && !read.problems.length ? serviceRevisionsOf(read, location, scope) : [];
  const planned = planRevisionCleanup(services, settings.keepCount, short => (scope?.references ?? []).some(text => text.includes(short)));
  // The oldest first, at most MAX_REVISIONS_PER_APPLY of them; the others wait for the next apply.
  const deleting = planned.filter(revision => revision.decision === 'delete').sort(byAge).slice(0, MAX_REVISIONS_PER_APPLY);
  const now_ = new Set(deleting.map(revision => revision.name));
  const revisions = planned.map(revision => revision.decision === 'delete' && !now_.has(revision.name) ? { ...revision, decision: 'later' as const } : revision);
  const guards = new Map<string, string>();
  for (const entry of services) {
    if (deleting.some(revision => revision.service === entry.service)) guards.set(entry.service, revisionGuardOf(entry));
  }
  // The images, as they are once the listed revisions are gone.
  const inUse = imagesInUseOf(read, location, images, now_, scope?.references ?? []);
  return {
    repository, images, inUse, plan: planImageCleanup(images, inUse, settings, now), imagesError: null,
    revisions, guards, looked: Boolean(scope) && !read.problems.length, skippedRegions: read.skippedRegions,
  };
}

function previewOf(location: ImageRepositoryLocation, settings: ImageCleanupSettings, evaluation: Evaluation): ImageCleanupPreview {
  const { repository, plan, inUse } = evaluation;
  const current = repository ? readCleanupState(repository.cleanupPolicies, repository.cleanupPolicyDryRun) : null;
  const deletions = (plan?.images ?? []).filter(image => image.decision === 'unused').sort(byAge);
  const revisions = evaluation.revisions.filter(revision => revision.decision === 'delete').sort(byAge);
  const token = createHash('sha256').update(JSON.stringify({
    location, settings,
    // Canonical: Google returns the rules in an order that changes from one read to the next.
    policies: repository ? canonicalCleanupPolicies(repository.cleanupPolicies) : null,
    dryRun: repository ? Boolean(repository.cleanupPolicyDryRun) : null,
    deletions: deletions.map(image => `${image.packageName}@${image.digest}`),
    revisions: revisions.map(revision => `${revision.name}@${revision.etag ?? ''}`),
    guards: [...evaluation.guards].sort(([a], [b]) => a.localeCompare(b)),
  })).digest('hex');
  return {
    repositoryExists: Boolean(repository),
    repository: soldeckArtifactRepository(),
    projectId: location.projectId,
    region: location.region,
    current,
    settings,
    plan: plan ? {
      deleteCount: plan.deleteCount, deleteBytes: plan.deleteBytes, keptCount: plan.keptCount, keptBytes: plan.keptBytes,
      inUseCount: plan.images.filter(image => image.decision === 'in_use').length,
      unknownCount: plan.images.filter(image => image.decision === 'unknown').length,
      deletions: deletions.slice(0, 50).map(({ packageName, digest, createTime, sizeBytes }) => ({ packageName, digest, createTime, sizeBytes })),
    } : null,
    revisions: evaluation.looked ? {
      deleteCount: revisions.length,
      keptCount: evaluation.revisions.length - revisions.length,
      deletions: revisions.slice(0, 50).map(revision => ({
        service: shortRevisionName(revision.service), revision: shortRevisionName(revision.name), createTime: revision.createTime,
      })),
      dryRun: settings.dryRun,
      remaining: evaluation.revisions.filter(revision => revision.decision === 'later').length,
    } : null,
    dryRunAfterApply: dryRunAfterApply(current, settings),
    dryRunKept: Boolean(current && current.others.length && current.dryRun !== settings.dryRun),
    problems: [...(evaluation.imagesError ? [evaluation.imagesError] : []), ...(inUse?.problems ?? [])],
    skippedRegions: evaluation.skippedRegions,
    previewToken: token,
  };
}

/**
 * What applying `settings` would do to the repository now. Reads only. With `scope`, it also lists
 * the old revisions of those services that applying deletes.
 */
export async function previewImageCleanup(request: Requester, location: ImageRepositoryLocation, settings: ImageCleanupSettings,
  now = new Date(), scope?: RevisionCleanupScope, policy: LocationPolicyCheck = policyFor(request, location)): Promise<ImageCleanupPreview> {
  return previewOf(location, settings, await evaluate(request, location, settings, now, scope, policy));
}

/**
 * Marks and unmarks images for `plan`, then reads the revisions again and unmarks any image that
 * became used. With `allowed`, only images in it are marked (the ones a preview listed).
 */
async function carryOut(request: Requester, location: ImageRepositoryLocation, evaluation: Evaluation,
  settings: Pick<ImageCleanupSettings, 'keepCount' | 'keepDays'>, now: Date, allowed: ReadonlySet<string> | undefined,
  references: readonly string[], policy: LocationPolicyCheck) {
  const { plan, inUse } = evaluation;
  if (!plan || !inUse) return { marked: 0, unmarked: 0 };
  // Removing a mark only ever keeps an image, so it is done first and also after an incomplete read.
  for (const image of plan.unmark) await removeMarks(request, location, image);
  const toMark = plan.mark.filter(image => !allowed || allowed.has(`${image.packageName}@${image.digest}`));
  if (!inUse.complete || !toMark.length) return { marked: 0, unmarked: plan.unmark.length };
  const marked: PlannedImage[] = [];
  for (const image of toMark) {
    await addMark(request, location, image);
    marked.push(image);
  }
  // A revision created while the marks were being set (in Soldeck or outside it) is seen here.
  const again = await readImagesInUse(request, location, evaluation.images, references, policy);
  const replanned = planImageCleanup(evaluation.images, again, settings, now);
  const stillUnused = new Set(replanned.images.filter(image => image.decision === 'unused').map(image => `${image.packageName}@${image.digest}`));
  let withdrawn = 0;
  for (const image of marked) {
    if (stillUnused.has(`${image.packageName}@${image.digest}`)) continue;
    await removeMarks(request, location, { packageName: image.packageName, tags: [unusedImageTag(image.digest)] });
    withdrawn += 1;
  }
  return { marked: marked.length - withdrawn, unmarked: plan.unmark.length + withdrawn };
}

const OPERATION_POLLS = 30;
const OPERATION_POLL_MS = 2_000;

/** Whether Cloud Run refused a delete because the revision serves traffic or is otherwise still needed. */
function refusedAsNeeded(error: unknown): boolean {
  return error instanceof GcpApiError && (error.status === 400 || error.status === 409 || error.status === 412) &&
    /serv|traffic|latest|precondition/i.test(`${error.message} ${error.reason ?? ''}`);
}

/**
 * Deletes one revision the preview listed: reads its service again first and refuses when the
 * traffic, its tags or the latest revisions changed. Nothing else happens between that read and the
 * delete. Cloud Run does not check an etag on a revision delete (it deletes whatever etag is sent),
 * so none is sent: the read, and Cloud Run's own refusal to delete the latest created revision or
 * one that is serving, are the guard. A delete that got 429 or 503 is sent again
 * (`isEtagGuardedWrite`); one that then finds the revision gone counts as deleted.
 * Returns 'deleted', 'deleting' (Cloud Run still deleting it after the wait) or 'refused' (Cloud
 * Run answered that the revision is still needed; it is kept).
 */
async function deleteRevision(request: Requester, location: ImageRepositoryLocation, revision: PlannedRevision, guard: string | undefined,
  wait: (ms: number) => Promise<void>): Promise<'deleted' | 'deleting' | 'refused'> {
  const service = await request.requestJson<RunService>(location.projectId, `${RUN_V2}/${revision.service}`);
  const now = serviceRevisionsFrom(service, []);
  const short = shortRevisionName(revision.name);
  if (!guard || revisionGuardOf(now) !== guard) {
    throw new ImageCleanupPreviewChanged(`The traffic or the latest revisions of ${shortRevisionName(revision.service)} changed since the preview, ` +
      `so Soldeck did not delete ${short}. Look at the new preview, then apply it.`);
  }
  let operation: RunOperation;
  try {
    operation = await request.requestJson<RunOperation>(location.projectId,
      `${RUN_V2}/${revision.service}/revisions/${encodeURIComponent(short)}`, { method: 'DELETE' });
  } catch (error) {
    // Already gone, also when a retry of this same delete finds the first one done.
    if (error instanceof GcpApiError && error.status === 404) return 'deleted';
    if (refusedAsNeeded(error)) {
      // Look before calling it refused: a resend of a delete that was done may be answered so.
      try {
        await request.requestJson(location.projectId, `${RUN_V2}/${revision.service}/revisions/${encodeURIComponent(short)}`);
      } catch (readError) {
        if (readError instanceof GcpApiError && readError.status === 404) return 'deleted';
        throw readError;
      }
      return 'refused';
    }
    throw error;
  }
  for (let poll = 0; !operation.done; poll++) {
    if (!operation.name || poll >= OPERATION_POLLS) return 'deleting';
    await wait(OPERATION_POLL_MS);
    operation = await request.requestJson<RunOperation>(location.projectId, `${RUN_V2}/${operation.name}`);
  }
  if (operation.error) {
    throw new Error(`Cloud Run could not delete the revision ${short}: ${operation.error.message ?? `error ${operation.error.code ?? ''}`.trim()}`);
  }
  return 'deleted';
}

export interface ImageCleanupApplied extends ImageCleanupPreview {
  marked: number;
  unmarked: number;
  /** The revisions this apply deleted (none in a dry run). */
  revisionsDeleted: DeletedRevision[];
  /** Listed revisions kept during the apply. */
  revisionsKept: KeptRevision[];
}

/**
 * Applies the previewed image cleanup: refuses when anything changed since `previewToken`, deletes
 * the old revisions the preview listed (not in a dry run, and none that Soldeck's records name by
 * the time of its delete), clears marks that no longer hold, marks the unused images the preview
 * listed that a fresh read still finds unused, and sets Soldeck's rules on the repository, leaving
 * every other rule, and the dry run of a repository with rules of the user's own, as it is.
 */
export async function applyImageCleanup(request: Requester, location: ImageRepositoryLocation, settings: ImageCleanupSettings,
  previewToken: string, now = new Date(), options: ImageCleanupApplyOptions = {}): Promise<ImageCleanupApplied> {
  // The location policy is read at most once for the whole apply, and not at all when the request
  // that queued it already read it.
  const policy = policyFor(request, location, options.locationPolicy);
  const evaluation = await evaluate(request, location, settings, now, options.scope, policy);
  const preview = previewOf(location, settings, evaluation);
  if (preview.previewToken !== previewToken) {
    throw new ImageCleanupPreviewChanged('The repository, its images or the revisions changed since the preview. Look at the new preview, then apply it.');
  }
  if (!evaluation.repository) {
    throw new ImageCleanupUnavailable(`There is no ${describe(location)} yet. The first deploy from GitHub creates it with these rules.`);
  }
  if (evaluation.imagesError) throw new ImageCleanupUnavailable(evaluation.imagesError);
  const listed = new Set((evaluation.plan?.images ?? []).filter(image => image.decision === 'unused').map(image => `${image.packageName}@${image.digest}`));
  const revisionsDeleted: DeletedRevision[] = [];
  const revisionsKept: KeptRevision[] = [];
  let references = options.scope?.references ?? [];
  let current = evaluation;
  const deleting = evaluation.revisions.filter(revision => revision.decision === 'delete').sort(byAge);
  if (!settings.dryRun && deleting.length) {
    const wait = options.wait ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)));
    for (const revision of deleting) {
      const service = shortRevisionName(revision.service);
      const short = shortRevisionName(revision.name);
      // Work asked for while this apply runs (a rollback to this revision) keeps it.
      if (options.readReferences) references = await options.readReferences();
      if (references.some(text => text.includes(short))) {
        revisionsKept.push({ service, revision: short, reason: 'named_by_pending_work' });
        continue;
      }
      const outcome = await deleteRevision(request, location, revision, evaluation.guards.get(revision.service), wait);
      if (outcome === 'refused') {
        revisionsKept.push({ service, revision: short, reason: 'refused_by_cloud_run' });
        continue;
      }
      const entry: DeletedRevision = {
        projectId: location.projectId, region: location.region, service, revision: short, createTime: revision.createTime,
        finished: outcome === 'deleted',
      };
      revisionsDeleted.push(entry);
      await options.onRevisionDeleted?.(entry);
    }
  }
  // The preview counted the images of the listed revisions as unused. Read afresh, so that only
  // what is unused now is marked: in a dry run, or for a revision kept, the image is still used.
  if (deleting.length) current = await evaluate(request, location, settings, now, { services: [], references }, policy);
  const result = await carryOut(request, location, current, settings, now, listed, references, policy);
  // The rules as they are now: a rule the user added or changed during the apply is not lost, and
  // a change to the rules or the dry run since the preview stops here.
  const latest = await readImageRepository(request, location);
  if (!latest || canonicalCleanupPolicies(latest.cleanupPolicies) !== canonicalCleanupPolicies(evaluation.repository.cleanupPolicies) ||
      Boolean(latest.cleanupPolicyDryRun) !== Boolean(evaluation.repository.cleanupPolicyDryRun)) {
    throw new ImageCleanupPreviewChanged('The cleanup rules of the repository changed while the image cleanup was applied, so Soldeck did not set ' +
      'its rules. Look at the new preview, then apply it.');
  }
  const query = new URLSearchParams({ updateMask: 'cleanupPolicies,cleanupPolicyDryRun' });
  await request.requestJson(location.projectId, `${REGISTRY}/${repositoryPath(location)}?${query}`, {
    method: 'PATCH',
    body: JSON.stringify({
      cleanupPolicies: mergeCleanupPolicies(latest.cleanupPolicies, settings),
      cleanupPolicyDryRun: preview.dryRunAfterApply,
    }),
  });
  return { ...preview, ...result, revisionsDeleted, revisionsKept };
}

/**
 * After a deploy, and in the hourly check: refreshes the marks of a repository that already has
 * Soldeck's rules, with the numbers those rules hold (numbers saved but not applied are not used).
 * A repository without them is left alone. `references` is Soldeck's records (see
 * `RevisionCleanupScope`): an image they name is kept. Returns a log line.
 */
export async function refreshUnusedImageMarks(request: Requester, location: ImageRepositoryLocation, now = new Date(),
  references: readonly string[] = []): Promise<string | null> {
  const repository = await readImageRepository(request, location);
  const settings = repository ? readCleanupState(repository.cleanupPolicies, repository.cleanupPolicyDryRun).soldeck : null;
  if (!repository || !settings) return null;
  const images = await readRepositoryImages(request, location);
  const policy = policyFor(request, location);
  const inUse = await readImagesInUse(request, location, images, references, policy);
  const evaluation: Evaluation = {
    repository, images, inUse, plan: planImageCleanup(images, inUse, settings, now), imagesError: null,
    revisions: [], guards: new Map(), looked: false, skippedRegions: [],
  };
  const { marked, unmarked } = await carryOut(request, location, evaluation, settings, now, undefined, references, policy);
  if (!inUse.complete) {
    return `Image cleanup: no image was marked for deletion, because ${inUse.problems[0] ?? 'a read was incomplete'}`;
  }
  return marked || unmarked
    ? `Image cleanup: ${marked} unused image(s) marked for deletion, ${unmarked} mark(s) removed.`
    : null;
}

/**
 * Before Soldeck creates a revision or job from `image`: removes every tag on it that Soldeck's
 * delete rule matches (any tag starting with `soldeck-unused-`, not only the name Soldeck writes,
 * because the rule matches by prefix), so the rule cannot delete an image that is about to be used.
 * Images outside a Soldeck repository, images without a digest, and repositories without Soldeck's
 * delete rule (where a mark deletes nothing) are left alone. A failure stops the deploy. Returns a
 * log line naming the tags removed, or null when there were none.
 */
export async function clearUnusedImageMark(request: Requester, image: string): Promise<string | null> {
  const parsed = parseRepositoryImageRef(image);
  if (!parsed?.digest || parsed.repository !== soldeckArtifactRepository()) return null;
  const location = { projectId: parsed.projectId, region: parsed.location };
  const stop = (what: string, error: unknown) => new Error(`Soldeck could not ${what}: ${reason(error)} ` +
    'It did not deploy the image, so that the image cannot be deleted while a revision uses it.', { cause: error });
  // A repository without Soldeck's delete rule deletes nothing by a mark, so the deploy does not
  // need to look for one there. When the rules cannot be read, the mark itself is looked for.
  let rulesRead = false;
  let policies: ArtifactCleanupPolicies | undefined;
  try {
    policies = (await request.requestJson<Repository>(parsed.projectId, `${REGISTRY}/${repositoryPath(location)}`))?.cleanupPolicies;
    rulesRead = true;
  } catch (error) {
    if (error instanceof GcpApiError && error.status === 404) return null;
  }
  if (rulesRead && !hasUnusedImageRule(policies)) return null;
  const packagePath = `${REGISTRY}/${repositoryPath(location)}/packages/${encodeURIComponent(parsed.packageName)}`;
  let tags: string[];
  try {
    const version = await request.requestJson<ArtifactVersion>(parsed.projectId, `${packagePath}/versions/${parsed.digest}?view=FULL`);
    tags = (version?.relatedTags ?? []).map(tag => decodeURIComponent(tag.name?.split('/tags/')[1] ?? '')).filter(isUnusedImageTag);
  } catch (error) {
    if (error instanceof GcpApiError && error.status === 404) return null;
    throw stop(`check whether ${image} is marked for deletion by its image cleanup`, error);
  }
  const removed: string[] = [];
  for (const tag of tags) {
    try {
      await request.requestJson(parsed.projectId, `${packagePath}/tags/${encodeURIComponent(tag)}`, { method: 'DELETE' });
      removed.push(tag);
    } catch (error) {
      if (error instanceof GcpApiError && error.status === 404) continue;
      throw stop(`remove the deletion mark (${tag}) from ${image}`, error);
    }
  }
  if (!removed.length) return null;
  return `Image cleanup: removed the deletion mark${removed.length === 1 ? '' : 's'} ${removed.join(', ')} from the image ` +
    `${parsed.packageName}@${parsed.digest.slice(0, 19)}…, so the cleanup cannot delete it while a revision uses it.`;
}

type RepositoryLock = <T>(projectId: string, region: string, run: () => Promise<T>) => Promise<T | 'busy'>;
/** Soldeck's records for a repository (`RevisionCleanupScope.references`). */
export type RecordReferences = (projectId: string, region: string) => Promise<readonly string[]>;

/** The deploy adapter's `imageCleanup` hooks (gcp-deployment-adapter.ts), as the signed-in account. */
export function rolloutImageCleanup(request: Requester, withLock: RepositoryLock, records: RecordReferences = async () => []) {
  return {
    /** Log lines: says when the image's deletion mark was removed. */
    async beforeRollout(_execution: { projectId: string; region: string }, image: string): Promise<string[]> {
      const removed = await clearUnusedImageMark(request, image);
      return removed ? [removed] : [];
    },
    /** Runs after the rollout, also when it failed: it may have created the revision before it failed. */
    async afterRollout(execution: { projectId: string; region: string }, image: string): Promise<string[]> {
      const lines: string[] = [];
      // Again now that the revision exists: a check that read the revisions before it was created
      // may have marked the image in between.
      try {
        const removed = await clearUnusedImageMark(request, image);
        if (removed) lines.push(removed);
      } catch (error) {
        lines.push(`Image cleanup: ${reason(error)}`);
      }
      const location = { projectId: execution.projectId, region: execution.region };
      try {
        const result = await withLock(location.projectId, location.region,
          async () => refreshUnusedImageMarks(request, location, new Date(), await records(location.projectId, location.region)));
        if (result === 'busy') lines.push('Image cleanup: another check of this image repository is running, so this deploy did not check it again.');
        else if (result) lines.push(result);
      } catch (error) {
        lines.push(`Image cleanup: no image was marked for deletion: ${reason(error)}`);
      }
      return lines;
    },
  };
}

/** How often the worker checks the marks of every repository while someone is signed in. */
export const IMAGE_MARK_CHECK_INTERVAL_MS = 60 * 60 * 1000;

/**
 * The regular check (the worker runs it every `IMAGE_MARK_CHECK_INTERVAL_MS`): refreshes the marks of
 * each repository that has Soldeck's rules. A revision created outside Soldeck (in the Console, with
 * gcloud) from a marked image has its mark removed at the next check, before Artifact Registry's
 * daily run can reach it in most cases. One repository that fails or is busy does not stop the
 * others. Returns log lines.
 */
export async function checkImageMarks(request: Requester, repositories: readonly ImageRepositoryLocation[], withLock: RepositoryLock,
  signal?: AbortSignal, records: RecordReferences = async () => []): Promise<string[]> {
  const lines: string[] = [];
  for (const location of repositories) {
    if (signal?.aborted) break;
    const where = `${location.projectId}/${location.region}`;
    try {
      const result = await withLock(location.projectId, location.region,
        async () => refreshUnusedImageMarks(request, location, new Date(), await records(location.projectId, location.region)));
      if (typeof result === 'string' && result !== 'busy') lines.push(`${where}: ${result}`);
    } catch (error) {
      lines.push(`${where}: Image cleanup could not check the marks: ${reason(error)}`);
    }
  }
  return lines;
}
