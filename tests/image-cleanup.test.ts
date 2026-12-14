import { describe, expect, test, vi } from 'vitest';
import {
  effectiveImageCleanup, InvalidImageCleanup, mergeCleanupPolicies, parseImageCleanupSettings, parseRepositoryImageRef,
  planImageCleanup, planRevisionCleanup, readCleanupState, soldeckCleanupPolicies, unusedImageTag,
  type ImagesInUse, type RepositoryImage, type ServiceRevisions,
} from '../packages/core/src/image-cleanup';
import { canonicalCleanupPolicies, type ArtifactCleanupPolicies } from '../packages/core/src/image-cleanup';
import { isEtagGuardedWrite } from '../packages/gcp/src/transient-read';
import { GcpApiError, isClosedRegionAnswer } from '../packages/gcp/src/gcp-api-error';
import { GcpDeploymentExecutionAdapter } from '../packages/gcp/src/gcp-deployment-adapter';
import { GcpUserTokenProvider } from '../packages/gcp/src/gcp-token-provider';
import {
  applyImageCleanup, checkImageMarks, clearUnusedImageMark, ImageCleanupPreviewChanged, previewImageCleanup, readImagesInUse,
  refreshUnusedImageMarks, rolloutImageCleanup, type DeletedRevision,
} from '../packages/gcp/src/image-cleanup';
import type { DeploymentExecution } from '../packages/core/src/deployments';
import { MAX_REVISIONS_PER_APPLY } from '../packages/gcp/src/image-cleanup';
import { EU_ONLY_POLICY, NO_LOCATION_POLICY } from './location-policy-answers';

/**
 * A fake of the Artifact Registry v1 and Cloud Run v2 REST APIs, shaped like their real answers:
 * - repositories.get: `{ name, format, mode, cleanupPolicies?, cleanupPolicyDryRun? }`; 404 when missing.
 * - packages.list: `{ packages: [{ name: projects/P/locations/L/repositories/R/packages/<pkg>, createTime }], nextPageToken? }`.
 * - versions.list (view=FULL): `{ versions: [{ name: …/versions/sha256:…, createTime, relatedTags: [{ name: …/tags/T, version }],
 *   metadata: { imageSizeBytes: "<int64 as string>" } }] }`.
 * - tags.create (POST …/tags?tagId=T, body { name, version }): the Tag; 409 ALREADY_EXISTS when the tag exists.
 * - tags.delete / tags.get: `{}` / the Tag; 404 NOT_FOUND when missing.
 * - repositories.patch (?updateMask=…): the repository.
 * - Cloud Run v2 services.list over `locations/-` and services.get: `{ name, template: { containers: [{ image }] }, traffic: [{ type,
 *   revision?, percent?, tag? }], trafficStatuses: [same], latestReadyRevision, latestCreatedRevision (full names), etag }`.
 *   The list over `locations/-` names in `unreachable` every region the project cannot use, on every read (live:
 *   `{ "unreachable": ["europe-west15", "me-central2", "us-central2", "us-east7", "us-west8"] }`, with no `services` key
 *   when there are none). Listing services or jobs in such a region answers 403 PERMISSION_DENIED with ErrorInfo reason
 *   LOCATION_POLICY_VIOLATED and "Permission denied on 'locations/R' (or it may not exist).", me-central2 adding a Help link
 *   "Access to the region is unavailable…" (`liveClosedRegionBody`, the bodies of the second live check, in a project
 *   with no organisation). Google gives the same answer for a region an organisation policy closes. Some of these
 *   regions are in the v1 locations list, and which ones changes. A region in an outage is unreachable too, and answers
 *   429 or 503 on its own.
 * - Resource Manager v1 projects.getEffectiveOrgPolicy (POST, constraint gcp.resourceLocations): with no policy,
 *   `{ constraint, listPolicy: { allValues: 'ALLOW' } }` and no etag (live); with one, the Policy with its etag, update
 *   time and `listPolicy: { allowedValues: [...] }` (location-policy-answers.ts).
 * - Artifact Registry returns the keys of `cleanupPolicies` in an order that changes between reads (`shuffleRules`).
 * - revisions.list: `{ revisions: [{ name, createTime, etag, conditions: [{ type: 'Ready', state }], containers: [{ name, image }],
 *   containerStatuses: [{ name, imageDigest }] }] }`.
 * - revisions.delete (DELETE …/revisions/R): a long-running Operation `{ name: projects/P/locations/L/operations/ID,
 *   metadata, done: false }`. Cloud Run ignores an `etag` query there (live: a wrong etag still deleted the revision).
 *   404 when it is gone. 400 with Cloud Run's own words for the latest created revision
 *   (`The latest created Revision "R" cannot be directly deleted.`) and for one with traffic
 *   (`Revision "R" cannot be directly deleted because it is actively serving.`). operations.get: `{ name, done: true, response }`.
 * - A multi-platform image: its index is a version with `metadata.mediaType` of an OCI index, and each image it lists is a
 *   version of its own (untagged). The Docker Registry API (`GET https://L-docker.pkg.dev/v2/P/R/PKG/manifests/DIGEST`)
 *   answers the index `{ schemaVersion: 2, mediaType, manifests: [{ mediaType, digest, size, platform }] }`.
 * - Cloud Run v1 locations.list: `{ locations: [{ name, locationId }] }`; v2 jobs.list: `{ jobs: [{ name, template: { template: { containers } } }] }`.
 * Errors are thrown as the real client throws them: `GcpApiError` with the HTTP status.
 */
const project = 'acme-shop-prod';
const region = 'europe-west1';
const repoPath = `projects/${project}/locations/${region}/repositories/soldeck`;
const host = `${region}-docker.pkg.dev/${project}/soldeck`;
const DAY = 86_400_000;
const now = new Date('2026-12-10T12:00:00Z');
const digest = (n: number) => 'sha256:' + n.toString(16).padStart(64, '0');
const daysAgo = (days: number) => new Date(now.getTime() - days * DAY).toISOString();

interface FakeVersion { digest: string; createTime: string; tags: string[]; size?: number; children?: string[] }
interface FakeRevision { image: string; resolved?: string; name?: string; createTime?: string; etag?: string; ready?: boolean }
interface FakeService {
  name: string;
  image: string;
  revisions: FakeRevision[];
  traffic?: { type: string; revision?: string; percent?: number; tag?: string }[];
  latestReady?: string;
  latestCreated?: string;
}

class FakeGoogle {
  repository: { cleanupPolicies?: Record<string, unknown>; cleanupPolicyDryRun?: boolean } | null = { };
  packages = new Map<string, FakeVersion[]>();
  services: FakeService[] = [];
  operations = new Map<string, number>();
  onServiceRead?: () => void;
  /** Runs after a services.get answered: a change Soldeck's read did not see. */
  afterServiceRead?: () => void;
  manifestFailures = 0;
  jobs: { region: string; name: string; image: string }[] = [];
  regions = [region];
  /** Regions the project cannot use (see above). */
  closedRegions: string[] = [];
  /** Regions in an outage: unreachable in the list over all regions, and this status on their own. */
  outages = new Map<string, number>();
  /** Regions the list over all regions names unreachable although they answer on their own. */
  unreachableOnly: string[] = [];
  shuffleRules = false;
  /** The location policy that applies to the project (`listPolicy`), or null for none; a number answers that status. */
  locationPolicy: { allowedValues?: string[]; deniedValues?: string[] } | null | number = null;
  policyReads = 0;
  private repositoryReads = 0;
  failures = new Map<string, number>();
  writes: { method: string; url: string; body?: unknown }[] = [];
  onTagCreate?: () => void;

  add(pkg: string, version: FakeVersion) {
    this.packages.set(pkg, [...this.packages.get(pkg) ?? [], version]);
  }

  tagsOf(pkg: string, d: string) {
    return this.packages.get(pkg)?.find(version => version.digest === d)?.tags ?? [];
  }

  readonly requestJson = vi.fn(async (_projectId: string | null, url: string, init: RequestInit = {}): Promise<unknown> => {
    const method = (init.method ?? 'GET').toUpperCase();
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    const path = url.replace(/^https:\/\/[^/]+\/v[12]\//, '').split('?')[0];
    for (const [prefix, status] of this.failures) {
      if (url.includes(prefix)) throw new GcpApiError(`Permission denied on ${prefix}.`, status, url);
    }
    const closedRegion = /\/locations\/([a-z0-9-]+)\/(?:services|jobs)(?:\?|$)/.exec(url);
    if (closedRegion && this.closedRegions.includes(closedRegion[1]!)) throw await liveClosedRegionError(url, closedRegion[1]!);
    if (url.endsWith(':getEffectiveOrgPolicy')) {
      expect(body).toEqual({ constraint: 'constraints/gcp.resourceLocations' });
      this.policyReads++;
      if (typeof this.locationPolicy === 'number') throw new GcpApiError('The caller does not have permission', this.locationPolicy, url);
      return this.locationPolicy ? { ...EU_ONLY_POLICY, listPolicy: this.locationPolicy } : NO_LOCATION_POLICY;
    }
    if (method !== 'GET') this.writes.push({ method, url, body });
    if (url.startsWith('https://artifactregistry.googleapis.com/v1/')) return this.registry(method, path, url, body);
    if (url.startsWith('https://run.googleapis.com/')) return this.run(method, path, url);
    const manifest = /^https:\/\/[a-z0-9-]+-docker\.pkg\.dev\/v2\/[^/]+\/soldeck\/(.+)\/manifests\/(sha256:[a-f0-9]{64})$/.exec(url);
    if (manifest) {
      expect(new Headers(init.headers).get('Accept')).toContain('application/vnd.oci.image.index.v1+json');
      if (this.manifestFailures > 0) throw new GcpApiError('Forbidden.', 403, url);
      const version = this.packages.get(decodeURIComponent(manifest[1]))?.find(entry => entry.digest === manifest[2]);
      if (!version) throw new GcpApiError('Manifest unknown.', 404, url);
      return {
        schemaVersion: 2, mediaType: 'application/vnd.oci.image.index.v1+json',
        manifests: (version.children ?? []).map((child, i) => ({
          mediaType: 'application/vnd.oci.image.manifest.v1+json', digest: child, size: 1234,
          platform: { architecture: i === 0 ? 'amd64' : 'arm64', os: 'linux' },
        })),
      };
    }
    throw new Error(`Unexpected request ${method} ${url}`);
  });

  private registry(method: string, path: string, url: string, body: { version?: string } | undefined) {
    if (path === repoPath) {
      if (!this.repository) throw new GcpApiError('Requested entity was not found.', 404, url);
      if (method === 'PATCH') {
        expect(new URL(url).searchParams.get('updateMask')).toBe('cleanupPolicies,cleanupPolicyDryRun');
        this.repository = { ...this.repository, ...(body as object) };
      }
      const answer: Record<string, unknown> = { name: repoPath, format: 'DOCKER', mode: 'STANDARD_REPOSITORY', ...this.repository };
      if (this.shuffleRules && answer.cleanupPolicies && this.repositoryReads++ % 2 === 1) {
        answer.cleanupPolicies = Object.fromEntries(Object.entries(answer.cleanupPolicies as object).reverse());
      }
      return answer;
    }
    if (path === `${repoPath}/packages`) {
      return { packages: [...this.packages.keys()].map(name => ({ name: `${repoPath}/packages/${encodeURIComponent(name)}`, createTime: daysAgo(400) })) };
    }
    const match = /^.+\/packages\/([^/]+)\/(versions|tags)(?:\/([^/]+))?$/.exec(path);
    if (!match) throw new Error(`Unexpected Artifact Registry path ${path}`);
    const pkg = decodeURIComponent(match[1]);
    const versions = this.packages.get(pkg) ?? [];
    if (match[2] === 'versions' && match[3]) {
      // versions.get (view=FULL): the version with its tags.
      const version = versions.find(entry => entry.digest === decodeURIComponent(match[3]!));
      if (!version) throw new GcpApiError('Requested entity was not found.', 404, url);
      return {
        name: `${repoPath}/packages/${match[1]}/versions/${version.digest}`, createTime: version.createTime, updateTime: version.createTime,
        relatedTags: version.tags.map(tag => ({ name: `${repoPath}/packages/${match[1]}/tags/${tag}`, version: `${repoPath}/packages/${match[1]}/versions/${version.digest}` })),
        metadata: { imageSizeBytes: String(version.size ?? 1_000_000), mediaType: 'application/vnd.docker.distribution.manifest.v2+json' },
      };
    }
    if (match[2] === 'versions') {
      return {
        versions: versions.map(version => ({
          name: `${repoPath}/packages/${match[1]}/versions/${version.digest}`,
          createTime: version.createTime, updateTime: version.createTime,
          relatedTags: version.tags.map(tag => ({ name: `${repoPath}/packages/${match[1]}/tags/${tag}`, version: `${repoPath}/packages/${match[1]}/versions/${version.digest}` })),
          metadata: {
            imageSizeBytes: String(version.size ?? 1_000_000),
            mediaType: version.children ? 'application/vnd.oci.image.index.v1+json' : 'application/vnd.docker.distribution.manifest.v2+json',
          },
        })),
      };
    }
    if (method === 'POST') {
      const tagId = new URL(url).searchParams.get('tagId')!;
      const target = versions.find(version => body?.version?.endsWith(`/versions/${version.digest}`));
      if (!target) throw new GcpApiError('Version not found.', 404, url);
      if (versions.some(version => version.tags.includes(tagId))) throw new GcpApiError('Tag already exists.', 409, url);
      target.tags.push(tagId);
      this.onTagCreate?.();
      return { name: `${repoPath}/packages/${match[1]}/tags/${tagId}`, version: body!.version };
    }
    const tag = decodeURIComponent(match[3] ?? '');
    const holder = versions.find(version => version.tags.includes(tag));
    if (!holder) throw new GcpApiError('Tag not found.', 404, url);
    if (method === 'DELETE') holder.tags = holder.tags.filter(entry => entry !== tag);
    return method === 'DELETE' ? {} : { name: `${repoPath}/packages/${match[1]}/tags/${tag}`, version: `${repoPath}/packages/${match[1]}/versions/${holder.digest}` };
  }

  private serviceOf(service: FakeService) {
    const servicePath = `projects/${project}/locations/${region}/services/${service.name}`;
    const traffic = service.traffic ?? [{ type: 'TRAFFIC_TARGET_ALLOCATION_TYPE_LATEST', percent: 100 }];
    const latest = service.latestCreated ?? service.revisions.at(-1)?.name ?? `${service.name}-${service.revisions.length - 1}`;
    return {
      name: servicePath, uid: 'uid-' + service.name, generation: '3',
      template: { containers: [{ image: service.image }] },
      traffic,
      trafficStatuses: traffic.map(entry => ({ ...entry, ...(entry.type.endsWith('LATEST') ? { revision: service.latestReady ?? latest } : {}) })),
      latestReadyRevision: `${servicePath}/revisions/${service.latestReady ?? latest}`,
      latestCreatedRevision: `${servicePath}/revisions/${latest}`,
      etag: '"svc-etag"',
    };
  }

  private regionAnswer(where: string, url: string) {
    const status = this.outages.get(where);
    if (status) throw new GcpApiError('The service is currently unavailable.', status, url);
  }

  private run(method: string, path: string, url: string) {
    if (path === `projects/${project}/locations/-/services`) {
      const unreachable = [...this.closedRegions, ...this.outages.keys(), ...this.unreachableOnly].sort();
      const services = unreachable.includes(region) ? [] : this.services.map(service => this.serviceOf(service));
      return { ...(services.length ? { services } : {}), ...(unreachable.length ? { unreachable } : {}) };
    }
    const regional = /^projects\/[^/]+\/locations\/([^/]+)\/services$/.exec(path);
    if (regional) {
      this.regionAnswer(regional[1], url);
      const services = regional[1] === region ? this.services.map(service => this.serviceOf(service)) : [];
      return services.length ? { services } : {};
    }
    const operation = /^projects\/[^/]+\/locations\/[^/]+\/operations\/([^/]+)$/.exec(path);
    if (operation) return { name: path, done: true, response: { '@type': 'type.googleapis.com/google.cloud.run.v2.Revision' } };
    const one = /^projects\/[^/]+\/locations\/[^/]+\/services\/([^/]+)$/.exec(path);
    if (one) {
      this.onServiceRead?.();
      const service = this.services.find(entry => entry.name === one[1]);
      if (!service) throw new GcpApiError('Service not found.', 404, url);
      const answer = this.serviceOf(service);
      this.afterServiceRead?.();
      return answer;
    }
    const revision = /^projects\/[^/]+\/locations\/[^/]+\/services\/([^/]+)\/revisions\/([^/]+)$/.exec(path);
    if (revision && method === 'DELETE') {
      const service = this.services.find(entry => entry.name === revision[1])!;
      const index = service.revisions.findIndex((entry, i) => (entry.name ?? `${service.name}-${i}`) === revision[2]);
      if (index < 0) throw new GcpApiError('Revision not found.', 404, url);
      const live = this.serviceOf(service);
      if (live.latestCreatedRevision.split('/').at(-1) === revision[2]) {
        throw new GcpApiError(`The latest created Revision "${revision[2]}" cannot be directly deleted.`, 400, url);
      }
      if (live.trafficStatuses.some(entry => entry.revision === revision[2] && (entry.percent ?? 0) > 0)) {
        throw new GcpApiError(`Revision "${revision[2]}" cannot be directly deleted because it is actively serving.`, 400, url);
      }
      service.revisions.splice(index, 1);
      const id = `op-${this.operations.size + 1}`;
      this.operations.set(id, 1);
      return { name: `projects/${project}/locations/${region}/operations/${id}`, metadata: { '@type': 'type.googleapis.com/google.cloud.run.v2.Revision' }, done: false };
    }
    if (revision && method === 'GET') {
      const service = this.services.find(entry => entry.name === revision[1])!;
      const found = service.revisions.find((entry, i) => (entry.name ?? `${service.name}-${i}`) === revision[2]);
      if (!found) throw new GcpApiError('Revision not found.', 404, url);
      return { name: path };
    }
    const revisions = /^projects\/[^/]+\/locations\/[^/]+\/services\/([^/]+)\/revisions$/.exec(path);
    if (revisions) {
      const service = this.services.find(entry => entry.name === revisions[1])!;
      return { revisions: service.revisions.map((revision, index) => ({
        name: `projects/${project}/locations/${region}/services/${service.name}/revisions/${revision.name ?? `${service.name}-${index}`}`,
        createTime: revision.createTime ?? daysAgo(200 - index), etag: revision.etag ?? `"rev-${index}"`,
        conditions: [{ type: 'Ready', state: revision.ready === false ? 'CONDITION_FAILED' : 'CONDITION_SUCCEEDED' },
          { type: 'Active', state: 'CONDITION_SUCCEEDED' }],
        containers: [{ name: `${service.name}-1`, image: revision.image }],
        ...(revision.resolved ? { containerStatuses: [{ name: `${service.name}-1`, imageDigest: revision.resolved }] } : {}),
      })) };
    }
    if (path === `projects/${project}/locations`) {
      return { locations: this.regions.map(id => ({ name: `projects/${project}/locations/${id}`, locationId: id })) };
    }
    const jobs = /^projects\/[^/]+\/locations\/([^/]+)\/jobs$/.exec(path);
    if (jobs) {
      this.regionAnswer(jobs[1], url);
      return { jobs: this.jobs.filter(job => job.region === jobs[1]).map(job => ({
        name: `projects/${project}/locations/${job.region}/jobs/${job.name}`,
        template: { template: { containers: [{ image: job.image }] } },
      })) };
    }
    throw new Error(`Unexpected Cloud Run path ${path}`);
  }
}

/** Cloud Run's live answer for a closed region (second live check, services and jobs alike). */
function liveClosedRegionBody(region: string) {
  const message = `Permission denied on 'locations/${region}' (or it may not exist).`;
  return { error: { code: 403, message, status: 'PERMISSION_DENIED', details: [
    { '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'LOCATION_POLICY_VIOLATED', domain: 'googleapis.com',
      metadata: { consumer: 'projects/123456789012', location: region, service: 'run.googleapis.com' } },
    { '@type': 'type.googleapis.com/google.rpc.LocalizedMessage', locale: 'en-US', message },
    ...(region === 'me-central2' ? [{ '@type': 'type.googleapis.com/google.rpc.Help', links: [{
      description: 'Access to the region is unavailable. Please contact our sales team at https://cloud.google.com/contact for further assistance.',
    }] }] : []),
  ] } };
}

/** The error Soldeck's real sender makes of that body. */
async function liveClosedRegionError(url: string, region: string): Promise<unknown> {
  const real = new GcpUserTokenProvider({
    fetchImpl: async () => Response.json(liveClosedRegionBody(region), { status: 403 }), accessToken: 'token', readRetry: { sleep: async () => {} },
  });
  return real.requestJson(project, url).then(() => new Error('Expected a refusal.'), (error: unknown) => error);
}

const provider = (google: FakeGoogle) => ({ requestJson: google.requestJson }) as unknown as Pick<GcpUserTokenProvider, 'requestJson'>;
const location = { projectId: project, region };
const settings = { keepCount: 10, keepDays: 30, dryRun: false };

/** 14 images of `web`, one per 10 days, the newest first: web@digest(1) is 1 day old … web@digest(14) is 131 days old. */
function fourteenImages(google: FakeGoogle) {
  for (let n = 1; n <= 14; n++) google.add('web', { digest: digest(n), createTime: daysAgo(1 + (n - 1) * 10), tags: [`deploy-${n}`] });
}

describe('image cleanup rules and decisions', () => {
  test('Soldeck writes one keep rule for the newest images and one delete rule that matches only its own mark', () => {
    expect(soldeckCleanupPolicies({ keepCount: 10, keepDays: 30 })).toEqual({
      'soldeck-keep-newest': { id: 'soldeck-keep-newest', action: 'KEEP', mostRecentVersions: { keepCount: 10 } },
      'soldeck-delete-unused': {
        id: 'soldeck-delete-unused', action: 'DELETE',
        condition: { tagState: 'TAGGED', tagPrefixes: ['soldeck-unused-'], olderThan: '2592000s' },
      },
    });
    expect(unusedImageTag(digest(5))).toBe('soldeck-unused-' + digest(5).slice(7));
    expect(unusedImageTag(digest(5)).length).toBeLessThanOrEqual(128);
  });

  test('the user\'s own rules stay; Soldeck\'s are read back; anything changed outside is reported', () => {
    const own = { id: 'delete-untagged', action: 'DELETE', condition: { tagState: 'UNTAGGED', olderThan: '604800s' } };
    const merged = mergeCleanupPolicies({ 'delete-untagged': own, 'soldeck-old-rule': { action: 'DELETE' } }, settings);
    expect(Object.keys(merged).sort()).toEqual(['delete-untagged', 'soldeck-delete-unused', 'soldeck-keep-newest']);
    expect(merged['delete-untagged']).toBe(own);
    expect(readCleanupState(merged, false)).toEqual({
      soldeck: settings, changedOutside: [], dryRun: false,
      others: [{ id: 'delete-untagged', description: 'Deletes images untagged, older than 7 days' }],
    });
    const changed = { ...merged, 'soldeck-delete-unused': { id: 'soldeck-delete-unused', action: 'DELETE', condition: { tagState: 'ANY', olderThan: '2592000s' } } };
    expect(readCleanupState(changed, false)).toMatchObject({ soldeck: null, changedOutside: ['soldeck-keep-newest', 'soldeck-delete-unused'] });
    expect(readCleanupState(undefined, undefined)).toEqual({ soldeck: null, changedOutside: [], others: [], dryRun: false });
  });

  test('environments sharing a repository get the most careful choice; input is checked', () => {
    expect(effectiveImageCleanup([
      { keepCount: 10, keepDays: 30, dryRun: false }, { keepCount: 5, keepDays: 90, dryRun: true },
    ])).toEqual({ keepCount: 10, keepDays: 90, dryRun: true });
    expect(effectiveImageCleanup([])).toEqual({ keepCount: 10, keepDays: 30, dryRun: false });
    expect(parseImageCleanupSettings({ keepCount: 3 }, settings)).toEqual({ ...settings, keepCount: 3 });
    for (const bad of [{ keepCount: 0 }, { keepCount: 101 }, { keepDays: 1.5 }, { keepDays: '30' }, { dryRun: 'yes' }, { other: 1 }, []]) {
      expect(() => parseImageCleanupSettings(bad, settings)).toThrow(InvalidImageCleanup);
    }
  });

  test('image references of the repository are parsed; others are not', () => {
    expect(parseRepositoryImageRef(`${host}/web@${digest(1)}`)).toEqual({
      location: region, projectId: project, repository: 'soldeck', packageName: 'web', digest: digest(1),
    });
    expect(parseRepositoryImageRef(`${host}/team/web:v1`)).toMatchObject({ packageName: 'team/web', tag: 'v1' });
    expect(parseRepositoryImageRef('docker.io/library/nginx:latest')).toBeNull();
    expect(parseRepositoryImageRef('gcr.io/acme/web@' + digest(1))).toBeNull();
  });

  test('only an unused image older than the age and outside the newest is eligible; nothing when the read is incomplete', () => {
    const images: RepositoryImage[] = Array.from({ length: 14 }, (_, i) => ({
      packageName: 'web', digest: digest(i + 1), createTime: daysAgo(1 + i * 10), tags: [],
    }));
    const inUse: ImagesInUse = { digests: new Map([['web', new Set([digest(13)])]]), unknownPackages: new Set(), complete: true, problems: [] };
    const plan = planImageCleanup(images, inUse, settings, now);
    // 1–10: newest; 13: in use; 11 (101 days), 12 (111), 14 (131): unused and old.
    expect(plan.images.filter(image => image.decision === 'unused').map(image => image.digest)).toEqual([digest(11), digest(12), digest(14)]);
    expect(plan.images.find(image => image.digest === digest(13))?.decision).toBe('in_use');
    expect(plan.mark.map(image => image.digest)).toEqual([digest(11), digest(12), digest(14)]);
    // Young images are not eligible even outside the newest.
    const young = planImageCleanup(images, inUse, { keepCount: 2, keepDays: 200 }, now);
    expect(young.mark).toEqual([]);
    // An incomplete read or a package Soldeck cannot tell about marks nothing, and unmarks what was marked.
    const marked = images.map(image => image.digest === digest(14) ? { ...image, tags: [unusedImageTag(digest(14))] } : image);
    for (const unsure of [{ ...inUse, complete: false }, { ...inUse, unknownPackages: new Set(['web']) }]) {
      const plan2 = planImageCleanup(marked, unsure, settings, now);
      expect(plan2.mark).toEqual([]);
      expect(plan2.unmark.map(image => image.digest)).toEqual([digest(14)]);
      expect(plan2.deleteCount).toBe(0);
    }
  });
});

describe('image cleanup against Artifact Registry and Cloud Run', () => {
  test('the preview lists what would be deleted and keeps every image a revision or job uses', async () => {
    const google = new FakeGoogle();
    fourteenImages(google);
    google.add('migrate', { digest: digest(100), createTime: daysAgo(300), tags: [] });
    google.add('migrate', { digest: digest(101), createTime: daysAgo(310), tags: [] });
    // A rollback target: an old revision of web runs image 12 (resolved digest of a tag reference).
    google.services = [{ name: 'web', image: `${host}/web@${digest(1)}`, revisions: [
      { image: `${host}/web@${digest(1)}` }, { image: `${host}/web:deploy-12`, resolved: `${host}/web@${digest(12)}` },
    ] }];
    // A job in another region uses migrate@101; images of other repositories are ignored.
    google.regions = [region, 'us-central1'];
    google.jobs = [{ region: 'us-central1', name: 'migrate', image: `${host}/migrate@${digest(101)}` },
      { region, name: 'other', image: 'docker.io/library/busybox:latest' }];
    const preview = await previewImageCleanup(provider(google), location, settings, now);
    expect(preview.repositoryExists).toBe(true);
    expect(preview.problems).toEqual([]);
    expect(preview.plan?.deletions.map(image => `${image.packageName}@${image.digest}`)).toEqual([
      `web@${digest(14)}`, `web@${digest(13)}`, `web@${digest(11)}`,
    ]);
    expect(preview.plan).toMatchObject({ deleteCount: 3, deleteBytes: 3_000_000, inUseCount: 3, unknownCount: 0 });
    // Neither image 12 nor the job's image is listed, nor migrate@100 (the newest of its package).
    expect(google.writes).toEqual([]);
  });

  test('applying marks exactly the previewed images and sets the rules, keeping the user\'s own rule', async () => {
    const google = new FakeGoogle();
    fourteenImages(google);
    google.repository = { cleanupPolicies: { 'delete-untagged': { id: 'delete-untagged', action: 'DELETE', condition: { tagState: 'UNTAGGED' } } } };
    google.services = [{ name: 'web', image: `${host}/web@${digest(1)}`, revisions: [{ image: `${host}/web@${digest(13)}` }] }];
    const preview = await previewImageCleanup(provider(google), location, settings, now);
    const applied = await applyImageCleanup(provider(google), location, settings, preview.previewToken, now);
    expect(applied).toMatchObject({ marked: 3, unmarked: 0 });
    for (const n of [11, 12, 14]) expect(google.tagsOf('web', digest(n))).toContain(unusedImageTag(digest(n)));
    for (const n of [1, 10, 13]) expect(google.tagsOf('web', digest(n)).some(tag => tag.startsWith('soldeck-unused-'))).toBe(false);
    const patch = google.writes.find(write => write.method === 'PATCH');
    expect(patch?.body).toEqual({
      cleanupPolicies: { 'delete-untagged': { id: 'delete-untagged', action: 'DELETE', condition: { tagState: 'UNTAGGED' } }, ...soldeckCleanupPolicies(settings) },
      cleanupPolicyDryRun: false,
    });
    // The marks are set before the rules.
    expect(google.writes.findIndex(write => write.method === 'PATCH')).toBe(google.writes.length - 1);
  });

  test('nothing is written when the repository or its images changed since the preview', async () => {
    const google = new FakeGoogle();
    fourteenImages(google);
    const preview = await previewImageCleanup(provider(google), location, settings, now);
    // A revision now uses image 14, which the preview listed for deletion.
    google.services = [{ name: 'web', image: `${host}/web@${digest(1)}`, revisions: [{ image: `${host}/web@${digest(14)}` }] }];
    await expect(applyImageCleanup(provider(google), location, settings, preview.previewToken, now)).rejects.toBeInstanceOf(ImageCleanupPreviewChanged);
    expect(google.writes).toEqual([]);
  });

  test('an image that a revision starts to use while marks are set is unmarked again before the rules are set', async () => {
    const google = new FakeGoogle();
    fourteenImages(google);
    const preview = await previewImageCleanup(provider(google), location, settings, now);
    // Someone deploys image 12 in the Cloud Console while Soldeck sets the first mark.
    google.onTagCreate = () => {
      google.onTagCreate = undefined;
      google.services = [{ name: 'web', image: `${host}/web@${digest(12)}`, revisions: [{ image: `${host}/web@${digest(12)}` }] }];
    };
    const applied = await applyImageCleanup(provider(google), location, settings, preview.previewToken, now);
    expect(google.tagsOf('web', digest(12)).some(tag => tag.startsWith('soldeck-unused-'))).toBe(false);
    expect(google.tagsOf('web', digest(14))).toContain(unusedImageTag(digest(14)));
    expect(applied).toMatchObject({ marked: 3, unmarked: 1 });
  });

  test('when a listing cannot be read, nothing is marked and existing marks of used images are removed', async () => {
    const google = new FakeGoogle();
    fourteenImages(google);
    google.packages.get('web')!.find(version => version.digest === digest(13))!.tags.push(unusedImageTag(digest(13)));
    google.services = [{ name: 'web', image: `${host}/web@${digest(1)}`, revisions: [{ image: `${host}/web@${digest(13)}` }] }];
    google.failures.set(`locations/${region}/jobs`, 403);
    const inUse = await readImagesInUse(provider(google), location, []);
    expect(inUse.complete).toBe(false);
    expect(inUse.problems[0]).toContain(`Soldeck could not list the Cloud Run jobs in ${region}`);
    const preview = await previewImageCleanup(provider(google), location, settings, now);
    expect(preview.plan?.deleteCount).toBe(0);
    await applyImageCleanup(provider(google), location, settings, preview.previewToken, now);
    expect(google.writes.filter(write => write.method === 'POST')).toEqual([]);
    expect(google.tagsOf('web', digest(13))).toEqual(['deploy-13']);
  });

  test('a revision whose image digest cannot be told keeps every image of its package', async () => {
    const google = new FakeGoogle();
    fourteenImages(google);
    google.services = [{ name: 'web', image: `${host}/web@${digest(1)}`, revisions: [{ image: `${host}/web:gone` }] }];
    const preview = await previewImageCleanup(provider(google), location, settings, now);
    expect(preview.plan).toMatchObject({ deleteCount: 0, unknownCount: 4 });
  });

  test('a repository that does not exist yet is reported, and applying writes nothing', async () => {
    const google = new FakeGoogle();
    google.repository = null;
    const preview = await previewImageCleanup(provider(google), location, settings, now);
    expect(preview).toMatchObject({ repositoryExists: false, plan: null });
    await expect(applyImageCleanup(provider(google), location, settings, preview.previewToken, now)).rejects.toThrow('first deploy from GitHub');
    expect(google.writes).toEqual([]);
  });

  test('the check after a deploy leaves a repository without Soldeck\'s rules alone, and uses the rules\' own numbers', async () => {
    const google = new FakeGoogle();
    fourteenImages(google);
    expect(await refreshUnusedImageMarks(provider(google), location, now)).toBeNull();
    expect(google.writes).toEqual([]);
    expect(google.requestJson).toHaveBeenCalledTimes(1);
    google.repository = { cleanupPolicies: soldeckCleanupPolicies({ keepCount: 12, keepDays: 30 }) };
    expect(await refreshUnusedImageMarks(provider(google), location, now)).toBe('Image cleanup: 2 unused image(s) marked for deletion, 0 mark(s) removed.');
    expect(google.writes.map(write => decodeURIComponent(new URL(write.url).searchParams.get('tagId') ?? ''))).toEqual([
      unusedImageTag(digest(13)), unusedImageTag(digest(14)),
    ]);
  });

  test('a deploy clears the image\'s mark first and refuses when it cannot', async () => {
    const google = new FakeGoogle();
    fourteenImages(google);
    google.repository = { cleanupPolicies: soldeckCleanupPolicies(settings) };
    google.packages.get('web')!.find(version => version.digest === digest(14))!.tags.push(unusedImageTag(digest(14)));
    await clearUnusedImageMark(provider(google), `${host}/web@${digest(14)}`);
    expect(google.tagsOf('web', digest(14))).toEqual(['deploy-14']);
    await clearUnusedImageMark(provider(google), `${host}/web@${digest(14)}`);
    // Images outside a Soldeck repository, or by tag, are not looked up.
    const calls = google.requestJson.mock.calls.length;
    await clearUnusedImageMark(provider(google), `${region}-docker.pkg.dev/${project}/other/web@${digest(14)}`);
    await clearUnusedImageMark(provider(google), `${host}/web:latest`);
    expect(google.requestJson.mock.calls.length).toBe(calls);
    google.failures.set(`/versions/${digest(14)}`, 403);
    await expect(clearUnusedImageMark(provider(google), `${host}/web@${digest(14)}`)).rejects.toThrow('It did not deploy the image');
  });

  test('a deploy removes every tag the delete rule matches, not only the name Soldeck writes, and says so', async () => {
    const google = new FakeGoogle();
    fourteenImages(google);
    google.repository = { cleanupPolicies: soldeckCleanupPolicies(settings) };
    // A tag made by hand: the rule deletes by the prefix, whatever follows it.
    google.packages.get('web')!.find(version => version.digest === digest(14))!.tags.push('soldeck-unused-7436a74c8001', unusedImageTag(digest(14)));
    const line = await clearUnusedImageMark(provider(google), `${host}/web@${digest(14)}`);
    expect(google.tagsOf('web', digest(14))).toEqual(['deploy-14']);
    expect(line).toBe(`Image cleanup: removed the deletion marks soldeck-unused-7436a74c8001, ${unusedImageTag(digest(14))} from the image ` +
      `web@${digest(14).slice(0, 19)}…, so the cleanup cannot delete it while a revision uses it.`);
    expect(await clearUnusedImageMark(provider(google), `${host}/web@${digest(14)}`)).toBeNull();
    // A tag that cannot be removed stops the deploy.
    google.packages.get('web')!.find(version => version.digest === digest(14))!.tags.push('soldeck-unused-x');
    google.failures.set('/tags/soldeck-unused-x', 403);
    await expect(clearUnusedImageMark(provider(google), `${host}/web@${digest(14)}`)).rejects.toThrow('It did not deploy the image');
  });
});

describe('rollouts and image cleanup', () => {
  const execution: DeploymentExecution = {
    deploymentId: '11111111-2222-3333-4444-555555555555', organizationId: 'org-1', environmentId: 'env-1',
    projectId: project, region, managedResourceId: 'res-1', resourceName: 'web', resourceType: 'service',
    source: { sourceType: 'image', image: `${host}/web@${digest(14)}` } as never, commitSha: 'a'.repeat(40),
  };
  const image = `${host}/web@${digest(14)}`;

  test('nothing reaches Cloud Run when the mark cannot be cleared', async () => {
    const requestJson = vi.fn(async () => { throw new Error('Cloud Run must not be called'); });
    const adapter = new GcpDeploymentExecutionAdapter({
      imageCleanup: {
        beforeRollout: async () => { throw new Error('Soldeck could not remove the deletion mark.'); },
        afterRollout: vi.fn(async () => []),
      },
    }, { requestJson, getAccessToken: vi.fn() } as unknown as GcpUserTokenProvider);
    await expect(adapter.rolloutService(execution, image, async () => {}, {
      checkpoint: null, save: async () => {}, allowPromotion: async () => true,
    })).rejects.toThrow('could not remove the deletion mark');
    await expect(adapter.rollout({ ...execution, resourceType: 'job' }, image, async () => {}, {
      checkpoint: null, save: async () => {}, beforeMutation: async () => {},
    } as never)).rejects.toThrow('could not remove the deletion mark');
    expect(requestJson).not.toHaveBeenCalled();
  });

  test('after a successful rollout the marks are checked; a failure there is only logged', async () => {
    const order: string[] = [];
    const afterRollout = vi.fn(async () => { order.push('after'); return ['Image cleanup: 1 unused image(s) marked for deletion, 0 mark(s) removed.']; });
    const adapter = new GcpDeploymentExecutionAdapter({
      imageCleanup: { beforeRollout: async () => { order.push('before'); }, afterRollout },
    }, { requestJson: vi.fn(), getAccessToken: vi.fn() } as unknown as GcpUserTokenProvider);
    vi.spyOn(adapter as unknown as { rolloutServiceRevision: () => Promise<unknown> }, 'rolloutServiceRevision')
      .mockImplementation(async () => { order.push('rollout'); return { revisionName: 'web-1', promoted: true }; });
    const log: string[] = [];
    const hooks = { checkpoint: null, save: async () => {}, allowPromotion: async () => true };
    await expect(adapter.rolloutService(execution, image, async chunk => { log.push(chunk); }, hooks))
      .resolves.toEqual({ revisionName: 'web-1', promoted: true });
    expect(order).toEqual(['before', 'rollout', 'after']);
    expect(afterRollout).toHaveBeenCalledWith(execution, image);
    expect(log).toContain('Image cleanup: 1 unused image(s) marked for deletion, 0 mark(s) removed.\n');
    afterRollout.mockRejectedValueOnce(new Error('Artifact Registry is busy.'));
    await expect(adapter.rolloutService(execution, image, async chunk => { log.push(chunk); }, hooks)).resolves.toBeTruthy();
    expect(log.at(-1)).toBe('Image cleanup could not check the images after this deploy: Artifact Registry is busy.\n');
  });

  test('the hooks clear the mark again after the rollout and refresh under the repository lock', async () => {
    const google = new FakeGoogle();
    fourteenImages(google);
    google.repository = { cleanupPolicies: soldeckCleanupPolicies(settings) };
    google.packages.get('web')!.find(version => version.digest === digest(14))!.tags.push(unusedImageTag(digest(14)));
    google.services = [{ name: 'web', image, revisions: [{ image }] }];
    const locked: string[] = [];
    const lock = async <T>(p: string, r: string, run: () => Promise<T>): Promise<T | 'busy'> => {
      locked.push(`${p}/${r}`);
      return run();
    };
    const hooks = rolloutImageCleanup(provider(google), lock);
    const lines = await hooks.afterRollout(execution, image);
    expect(locked).toEqual([`${project}/${region}`]);
    expect(google.tagsOf('web', digest(14))).toEqual(['deploy-14']);
    // The deploy log says that the deployed image's own mark was removed.
    expect(lines).toEqual([
      `Image cleanup: removed the deletion mark ${unusedImageTag(digest(14))} from the image web@${digest(14).slice(0, 19)}…, ` +
        'so the cleanup cannot delete it while a revision uses it.',
      'Image cleanup: 3 unused image(s) marked for deletion, 0 mark(s) removed.',
    ]);
    // Before the rollout too; nothing is said when the image had no mark.
    google.packages.get('web')!.find(version => version.digest === digest(14))!.tags.push(unusedImageTag(digest(14)));
    expect(await hooks.beforeRollout(execution, image)).toEqual([lines[0]]);
    expect(await hooks.beforeRollout(execution, image)).toEqual([]);
    const busy = rolloutImageCleanup(provider(google), async () => 'busy' as const);
    expect(await busy.afterRollout(execution, image)).toEqual([
      'Image cleanup: another check of this image repository is running, so this deploy did not check it again.',
    ]);
  });
});

describe('old revisions are deleted in the same cleanup', () => {
  const servicePath = `projects/${project}/locations/${region}/services/web`;
  const revisionName = (i: number) => `web-${String(i + 1).padStart(5, '0')}-r`;
  const scope = { services: ['web'], references: [] as string[] };
  const noWait = async () => {};

  /** `web` has 14 revisions, the oldest first; revision i runs image 14 - i and is as old as it. The newest gets all traffic. */
  function fourteenRevisions(google: FakeGoogle) {
    fourteenImages(google);
    google.services = [{
      name: 'web', image: `${host}/web@${digest(1)}`,
      revisions: Array.from({ length: 14 }, (_, i) => ({
        name: revisionName(i), image: `${host}/web@${digest(14 - i)}`, createTime: daysAgo(1 + (13 - i) * 10), etag: `"e${i}"`,
      })),
    }];
  }

  test('a revision is deleted only beyond the newest, when it is not latest, has no traffic or tag, and no pending work names it', () => {
    const revisions = Array.from({ length: 8 }, (_, i) => ({ name: `${servicePath}/revisions/${revisionName(i)}`, createTime: daysAgo(80 - i * 10), ready: true }));
    const service: ServiceRevisions = {
      service: servicePath,
      latestCreatedRevision: `${servicePath}/revisions/${revisionName(7)}`,
      // A rollback left the latest ready revision serving an old one.
      latestReadyRevision: `${servicePath}/revisions/${revisionName(0)}`,
      traffic: [{ type: 'TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION', revision: revisionName(1), percent: 100 },
        { type: 'TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION', revision: revisionName(2), percent: 0, tag: 'old' }],
      // Cloud Run still reports revision 3 as serving while the traffic change settles.
      trafficStatuses: [{ type: 'TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION', revision: revisionName(3), percent: 100 }],
      revisions,
    };
    const decisions = planRevisionCleanup([service], 3, short => short === revisionName(4));
    expect(Object.fromEntries(decisions.map(entry => [entry.name.split('/').at(-1), entry.decision]))).toEqual({
      [revisionName(7)]: 'newest', [revisionName(6)]: 'newest', [revisionName(5)]: 'newest',
      [revisionName(4)]: 'referenced', [revisionName(3)]: 'traffic', [revisionName(2)]: 'traffic', [revisionName(1)]: 'traffic',
      [revisionName(0)]: 'latest',
    });
    // A revision without a creation time, or a service without a latest ready revision, loses nothing.
    expect(planRevisionCleanup([{ ...service, latestReadyRevision: undefined }], 1, () => false).every(entry => entry.decision === 'unknown')).toBe(true);
    expect(planRevisionCleanup([{ ...service, revisions: [...revisions, { name: `${servicePath}/revisions/x`, createTime: '' }] }], 1, () => false)
      .every(entry => entry.decision === 'unknown')).toBe(true);
  });

  test('the preview lists the old revisions and counts their images as unused; nothing is written', async () => {
    const google = new FakeGoogle();
    fourteenRevisions(google);
    const without = await previewImageCleanup(provider(google), location, settings, now);
    expect(without).toMatchObject({ revisions: null, plan: { deleteCount: 0 } });
    const preview = await previewImageCleanup(provider(google), location, settings, now, scope);
    expect(preview.revisions).toEqual({
      deleteCount: 4, keptCount: 10, dryRun: false, remaining: 0,
      deletions: [0, 1, 2, 3].map(i => ({ service: 'web', revision: revisionName(i), createTime: daysAgo(1 + (13 - i) * 10) })),
    });
    expect(preview.plan).toMatchObject({ deleteCount: 4 });
    expect(google.writes).toEqual([]);
    // A service Soldeck does not manage loses no revision.
    expect((await previewImageCleanup(provider(google), location, settings, now, { services: ['other'], references: [] })).revisions?.deleteCount).toBe(0);
    // Any incomplete read deletes no revision.
    google.failures.set(`locations/${region}/jobs`, 403);
    const incomplete = await previewImageCleanup(provider(google), location, settings, now, scope);
    expect(incomplete.revisions).toBeNull();
    await applyImageCleanup(provider(google), location, settings, incomplete.previewToken, now, { scope, wait: noWait });
    expect(google.writes.filter(write => write.method === 'DELETE' && write.url.includes('/revisions/'))).toEqual([]);
    expect(google.services[0].revisions).toHaveLength(14);
  });

  test('applying reads each service again right before each delete, deletes the listed revisions, records each, then marks their images', async () => {
    const google = new FakeGoogle();
    fourteenRevisions(google);
    const preview = await previewImageCleanup(provider(google), location, settings, now, scope);
    const recorded: DeletedRevision[] = [];
    const applied = await applyImageCleanup(provider(google), location, settings, preview.previewToken, now,
      { scope, onRevisionDeleted: async entry => { recorded.push(entry); }, wait: noWait });
    expect(google.services[0].revisions.map(revision => revision.name)).toEqual(Array.from({ length: 10 }, (_, i) => revisionName(i + 4)));
    const deletes = google.writes.filter(write => write.method === 'DELETE' && write.url.includes('/revisions/'));
    // No etag: Cloud Run ignores one on a revision delete.
    expect(deletes.map(write => new URL(write.url).pathname.split('/').at(-1) + new URL(write.url).search))
      .toEqual([0, 1, 2, 3].map(i => revisionName(i)));
    // Each delete follows a fresh read of the service.
    const calls = google.requestJson.mock.calls.map(([, url, init]) => `${(init?.method ?? 'GET')} ${url.split('?')[0].replace(/^https:\/\/[^/]+\/v[12]\//, '')}`);
    for (const write of deletes) {
      const at = calls.findIndex(call => call === `DELETE ${write.url.split('?')[0].replace(/^https:\/\/[^/]+\/v[12]\//, '')}`);
      expect(calls[at - 1]).toBe(`GET ${servicePath}`);
    }
    expect(recorded).toEqual([0, 1, 2, 3].map(i => ({
      projectId: project, region, service: 'web', revision: revisionName(i), createTime: daysAgo(1 + (13 - i) * 10), finished: true,
    })));
    expect(applied.revisionsDeleted).toEqual(recorded);
    for (const n of [11, 12, 13, 14]) expect(google.tagsOf('web', digest(n))).toContain(unusedImageTag(digest(n)));
    expect(applied.marked).toBe(4);
    expect(google.writes.at(-1)?.method).toBe('PATCH');
  });

  test('a delete is refused when the traffic or its tags changed after the preview', async () => {
    const google = new FakeGoogle();
    fourteenRevisions(google);
    const preview = await previewImageCleanup(provider(google), location, settings, now, scope);
    // Before the apply: someone tags an old revision. The apply's own read sees it.
    google.services[0].traffic = [{ type: 'TRAFFIC_TARGET_ALLOCATION_TYPE_LATEST', percent: 100 },
      { type: 'TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION', revision: revisionName(0), percent: 0, tag: 'keep' }];
    await expect(applyImageCleanup(provider(google), location, settings, preview.previewToken, now, { scope, wait: noWait }))
      .rejects.toBeInstanceOf(ImageCleanupPreviewChanged);
    expect(google.writes).toEqual([]);

    // During the apply: the traffic moves to an old revision between the apply's read and the delete.
    const fresh = new FakeGoogle();
    fourteenRevisions(fresh);
    const second = await previewImageCleanup(provider(fresh), location, settings, now, scope);
    fresh.onServiceRead = () => {
      fresh.services[0].traffic = [{ type: 'TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION', revision: revisionName(12), percent: 100 }];
    };
    await expect(applyImageCleanup(provider(fresh), location, settings, second.previewToken, now, { scope, wait: noWait }))
      .rejects.toThrow(`The traffic or the latest revisions of web changed since the preview, so Soldeck did not delete ${revisionName(0)}.`);
    expect(fresh.writes).toEqual([]);
    expect(fresh.services[0].revisions).toHaveLength(14);
  });

  test('in a dry run the revisions are listed and nothing is deleted; images they run are not marked', async () => {
    const google = new FakeGoogle();
    fourteenRevisions(google);
    const dry = { ...settings, dryRun: true };
    const preview = await previewImageCleanup(provider(google), location, dry, now, scope);
    expect(preview.revisions).toMatchObject({ deleteCount: 4, dryRun: true });
    const applied = await applyImageCleanup(provider(google), location, dry, preview.previewToken, now, { scope, wait: noWait });
    expect(applied.revisionsDeleted).toEqual([]);
    expect(google.services[0].revisions).toHaveLength(14);
    expect(google.writes.filter(write => write.method === 'DELETE' || write.method === 'POST')).toEqual([]);
    expect(applied.marked).toBe(0);
  });

  test('a revision delete is sent again after 429/503 through the shared rule; a service delete is not', () => {
    const revision = `https://run.googleapis.com/v2/${servicePath}/revisions/${revisionName(0)}`;
    expect(isEtagGuardedWrite('DELETE', revision, undefined)).toBe(true);
    expect(isEtagGuardedWrite('DELETE', revision, '{}')).toBe(false);
    expect(isEtagGuardedWrite('DELETE', `https://run.googleapis.com/v2/${servicePath}`, undefined)).toBe(false);
    expect(isEtagGuardedWrite('DELETE', `https://run.googleapis.com/v2/projects/${project}/locations/${region}/jobs/j`, undefined)).toBe(false);
  });

  test('a revision delete answered 503 after Cloud Run did it is sent again, finds the revision gone, and counts as deleted', async () => {
    const google = new FakeGoogle();
    fourteenRevisions(google);
    const preview = await previewImageCleanup(provider(google), location, settings, now, scope);
    const sent: string[] = [];
    // Google's REST answers through the real sender (GcpUserTokenProvider), which owns the retry.
    const fetchImpl = vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = String(input);
      const method = (init.method ?? 'GET').toUpperCase();
      if (method === 'DELETE') sent.push(new URL(url).pathname.split('/').at(-1)!);
      try {
        const body = await google.requestJson(project, url, init);
        // The first delete is done, but the answer is lost behind a 503.
        if (method === 'DELETE' && sent.length === 1) {
          return Response.json({ error: { code: 503, status: 'UNAVAILABLE', message: 'The service is currently unavailable.' } }, { status: 503 });
        }
        return Response.json(body ?? {});
      } catch (error) {
        if (!(error instanceof GcpApiError)) throw error;
        return Response.json({ error: { code: error.status, message: error.message } }, { status: error.status });
      }
    });
    const real = new GcpUserTokenProvider({ fetchImpl, accessToken: 'token', readRetry: { sleep: async () => {} } });
    const applied = await applyImageCleanup(real, location, settings, preview.previewToken, now, { scope, wait: noWait });
    expect(sent.slice(0, 2)).toEqual([revisionName(0), revisionName(0)]);
    expect(applied.revisionsDeleted.map(entry => entry.revision)).toEqual([0, 1, 2, 3].map(revisionName));
  });
});

describe('the regular check of the marks', () => {
  test('an image a revision made outside Soldeck uses loses its mark at the next check; one failing repository does not stop the others', async () => {
    const google = new FakeGoogle();
    fourteenImages(google);
    google.repository = { cleanupPolicies: soldeckCleanupPolicies(settings) };
    await refreshUnusedImageMarks(provider(google), location, now);
    expect(google.tagsOf('web', digest(14))).toContain(unusedImageTag(digest(14)));
    // Someone deploys the marked image 14 in the Cloud Console.
    google.services = [{ name: 'web', image: `${host}/web@${digest(14)}`, revisions: [{ image: `${host}/web@${digest(14)}` }] }];
    google.failures.set('projects/acme-broken/', 403);
    const lock = async <T>(_p: string, r: string, run: () => Promise<T>): Promise<T | 'busy'> => r === 'busy-region' ? 'busy' : run();
    const lines = await checkImageMarks(provider(google), [
      { projectId: 'acme-broken', region }, { projectId: project, region: 'busy-region' }, location,
    ], lock);
    expect(google.tagsOf('web', digest(14))).toEqual(['deploy-14']);
    expect(lines[0]).toMatch(/^acme-broken\/europe-west1: Image cleanup could not check the marks: .*Permission denied/);
    expect(lines).toHaveLength(2);
    expect(lines.at(-1)).toBe(`${project}/${region}: Image cleanup: 0 unused image(s) marked for deletion, 1 mark(s) removed.`);
  });
});

describe('review fixes', () => {
  const revisionName = (i: number) => `web-${String(i + 1).padStart(5, '0')}-r`;
  const scope = { services: ['web'], references: [] as string[] };
  const noWait = async () => {};
  const own = { id: 'delete-old', action: 'DELETE', condition: { tagState: 'ANY', olderThan: '604800s' } };

  function fourteenRevisions(google: FakeGoogle) {
    fourteenImages(google);
    google.services = [{
      name: 'web', image: `${host}/web@${digest(1)}`,
      revisions: Array.from({ length: 14 }, (_, i) => ({
        name: revisionName(i), image: `${host}/web@${digest(14 - i)}`, createTime: daysAgo(1 + (13 - i) * 10), etag: `"e${i}"`,
      })),
    }];
  }

  test("a repository in a dry run with rules of the user's own stays in it, and the preview says so", async () => {
    const google = new FakeGoogle();
    fourteenImages(google);
    google.repository = { cleanupPolicies: { 'delete-old': own }, cleanupPolicyDryRun: true };
    const preview = await previewImageCleanup(provider(google), location, settings, now);
    expect(preview).toMatchObject({ dryRunAfterApply: true, dryRunKept: true });
    await applyImageCleanup(provider(google), location, settings, preview.previewToken, now);
    expect(google.repository).toMatchObject({ cleanupPolicyDryRun: true, cleanupPolicies: { 'delete-old': own } });
    // Without rules of the user's own, the repository follows the choice.
    const plain = new FakeGoogle();
    fourteenImages(plain);
    plain.repository = { cleanupPolicyDryRun: true };
    const second = await previewImageCleanup(provider(plain), location, settings, now);
    expect(second).toMatchObject({ dryRunAfterApply: false, dryRunKept: false });
    await applyImageCleanup(provider(plain), location, settings, second.previewToken, now);
    expect(plain.repository?.cleanupPolicyDryRun).toBe(false);
  });

  test('a rule the user adds while the apply runs is kept: Soldeck stops before it sets its rules', async () => {
    const google = new FakeGoogle();
    fourteenImages(google);
    const preview = await previewImageCleanup(provider(google), location, settings, now);
    google.onTagCreate = () => { google.repository = { ...google.repository, cleanupPolicies: { 'delete-old': own } }; };
    await expect(applyImageCleanup(provider(google), location, settings, preview.previewToken, now)).rejects.toBeInstanceOf(ImageCleanupPreviewChanged);
    expect(google.writes.some(write => write.method === 'PATCH')).toBe(false);
    expect(google.repository?.cleanupPolicies).toEqual({ 'delete-old': own });
  });

  test('a job by tag keeps its whole package: the tag may have moved since Cloud Run resolved it', async () => {
    const google = new FakeGoogle();
    for (let n = 1; n <= 12; n++) google.add('migrate', { digest: digest(200 + n), createTime: daysAgo(40 + n * 10), tags: n === 1 ? ['stable'] : [] });
    google.jobs = [{ region, name: 'migrate', image: `${host}/migrate:stable` }];
    const preview = await previewImageCleanup(provider(google), location, settings, now);
    expect(preview.plan).toMatchObject({ deleteCount: 0, unknownCount: 2 });
  });

  test("an image Soldeck's records name is kept, also by the hourly check; one named by tag keeps its package", async () => {
    const google = new FakeGoogle();
    fourteenImages(google);
    google.add('api', { digest: digest(300), createTime: daysAgo(400), tags: [] });
    for (let n = 1; n <= 10; n++) google.add('api', { digest: digest(300 + n), createTime: daysAgo(n), tags: [] });
    const references = [`{"image":"${host}/web@${digest(14)}"}`, `queued deploy of ${host}/api:release`];
    const preview = await previewImageCleanup(provider(google), location, settings, now, { services: [], references });
    expect(preview.plan?.deletions.map(image => image.digest)).toEqual([digest(13), digest(12), digest(11)]);
    expect(preview.plan?.unknownCount).toBe(1);
    google.repository = { cleanupPolicies: soldeckCleanupPolicies(settings) };
    await refreshUnusedImageMarks(provider(google), location, now, references);
    expect(google.tagsOf('web', digest(14))).toEqual(['deploy-14']);
    expect(google.tagsOf('api', digest(300))).toEqual([]);
  });

  test('only ready revisions count toward the newest: failed candidates do not push out the last good release', async () => {
    const google = new FakeGoogle();
    fourteenRevisions(google);
    // The 3 newest revisions never became ready, and all traffic stays on revision 10.
    for (const i of [11, 12, 13]) google.services[0].revisions[i].ready = false;
    google.services[0].latestReady = revisionName(10);
    google.services[0].traffic = [{ type: 'TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION', revision: revisionName(10), percent: 100 }];
    const preview = await previewImageCleanup(provider(google), location, { ...settings, keepCount: 3 }, now, scope);
    const deleted = preview.revisions!.deletions.map(entry => entry.revision);
    // Ready revisions 10, 9 and 8 stay with the newer failed ones; 0–7 go.
    expect(deleted).toEqual([0, 1, 2, 3, 4, 5, 6, 7].map(revisionName));
  });

  test('pending work read again before each delete keeps a revision a rollback asked for meanwhile', async () => {
    const google = new FakeGoogle();
    fourteenRevisions(google);
    const preview = await previewImageCleanup(provider(google), location, settings, now, scope);
    let reads = 0;
    const readReferences = async () => (++reads >= 2 ? [`{"revisionName":"${revisionName(2)}"}`] : []);
    const applied = await applyImageCleanup(provider(google), location, settings, preview.previewToken, now, { scope, readReferences, wait: noWait });
    expect(applied.revisionsDeleted.map(entry => entry.revision)).toEqual([revisionName(0), revisionName(1), revisionName(3)]);
    expect(applied.revisionsKept).toEqual([{ service: 'web', revision: revisionName(2), reason: 'named_by_pending_work' }]);
    // Its image stays: the kept revision still runs it.
    expect(google.tagsOf('web', digest(12)).some(tag => tag.startsWith('soldeck-unused-'))).toBe(false);
    expect(google.tagsOf('web', digest(14))).toContain(unusedImageTag(digest(14)));
  });

  test('one apply deletes at most 50 revisions, the oldest first; the preview says how many remain', async () => {
    const google = new FakeGoogle();
    google.add('web', { digest: digest(1), createTime: daysAgo(1), tags: [] });
    google.services = [{ name: 'web', image: `${host}/web@${digest(1)}`, revisions: Array.from({ length: 70 }, (_, i) => ({
      name: revisionName(i), image: `${host}/web@${digest(1)}`, createTime: daysAgo(100 - i), etag: `"e${i}"`,
    })) }];
    const preview = await previewImageCleanup(provider(google), location, settings, now, scope);
    expect(preview.revisions).toMatchObject({ deleteCount: MAX_REVISIONS_PER_APPLY, remaining: 70 - 10 - MAX_REVISIONS_PER_APPLY });
    const applied = await applyImageCleanup(provider(google), location, settings, preview.previewToken, now, { scope, wait: noWait });
    expect(applied.revisionsDeleted).toHaveLength(50);
    expect(google.services[0].revisions[0].name).toBe(revisionName(50));
  });

  test('Cloud Run refusing to delete the latest created revision keeps it, in its own words', async () => {
    const google = new FakeGoogle();
    fourteenRevisions(google);
    const preview = await previewImageCleanup(provider(google), location, settings, now, scope);
    // Right after Soldeck read the service, a new revision is created from it, so it is now the latest created.
    let first = true;
    google.afterServiceRead = () => {
      if (!first) return;
      first = false;
      google.services[0].latestCreated = revisionName(0);
    };
    await expect(applyImageCleanup(provider(google), location, settings, preview.previewToken, now, { scope, wait: noWait }))
      .rejects.toBeInstanceOf(ImageCleanupPreviewChanged);
    expect(google.services[0].revisions.map(entry => entry.name)).toContain(revisionName(0));
    expect(google.writes.filter(write => write.method === 'DELETE')).toHaveLength(1);
  });

  test('Cloud Run refusing to delete a revision that serves traffic keeps it; the next delete stops on the changed traffic', async () => {
    const google = new FakeGoogle();
    fourteenRevisions(google);
    const preview = await previewImageCleanup(provider(google), location, settings, now, scope);
    // Right after Soldeck read the service before the first delete, traffic moves to that revision.
    let first = true;
    google.afterServiceRead = () => {
      if (!first) return;
      first = false;
      google.services[0].traffic = [{ type: 'TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION', revision: revisionName(0), percent: 100 }];
    };
    await expect(applyImageCleanup(provider(google), location, settings, preview.previewToken, now, { scope, wait: noWait }))
      .rejects.toBeInstanceOf(ImageCleanupPreviewChanged);
    // Refused by Cloud Run, the revision is still there; the next delete saw the changed traffic and stopped.
    expect(google.services[0].revisions.map(entry => entry.name)).toContain(revisionName(0));
    expect(google.writes.filter(write => write.method === 'DELETE')).toHaveLength(1);
  });

  test("a multi-platform image's images are kept while it is kept, and nothing of its package is marked when they cannot be read", async () => {
    const google = new FakeGoogle();
    fourteenImages(google);
    // Image 13 is an index listing two platform images, each an old untagged version of its own.
    google.packages.get('web')!.find(version => version.digest === digest(13))!.children = [digest(500), digest(501)];
    google.add('web', { digest: digest(500), createTime: daysAgo(121), tags: [] });
    google.add('web', { digest: digest(501), createTime: daysAgo(121), tags: [] });
    google.services = [{ name: 'web', image: `${host}/web@${digest(1)}`, revisions: [{ image: `${host}/web@${digest(13)}` }] }];
    const preview = await previewImageCleanup(provider(google), location, settings, now);
    // The platform images neither count toward the newest 10 nor get marked while the index is used.
    expect(preview.plan?.deletions.map(image => image.digest)).toEqual([digest(14), digest(12), digest(11)]);
    // When the index is unused, its images go with it.
    google.services = [];
    const unused = await previewImageCleanup(provider(google), location, settings, now);
    expect(unused.plan?.deletions.map(image => image.digest).sort()).toEqual([digest(11), digest(12), digest(13), digest(14), digest(500), digest(501)].sort());
    google.manifestFailures = 1;
    expect((await previewImageCleanup(provider(google), location, settings, now)).plan).toMatchObject({ deleteCount: 0 });
  });

  test('a region closed while an organisation policy limits the locations, or when that cannot be read, is a problem: nothing is marked', async () => {
    const policies: ({ allowedValues?: string[]; deniedValues?: string[] } | number)[] = [
      { allowedValues: ['in:eu-locations'] }, { deniedValues: ['in:asia-east1-locations'] }, 403,
    ];
    for (const policy of policies) {
      const google = new FakeGoogle();
      fourteenImages(google);
      google.regions = [region, 'asia-east1'];
      google.closedRegions = ['asia-east1'];
      google.locationPolicy = policy;
      const preview = await previewImageCleanup(provider(google), location, settings, now);
      expect(preview.plan?.deleteCount).toBe(0);
      expect(preview.skippedRegions).toEqual([]);
      expect(preview.problems).toEqual([typeof policy === 'number'
        ? 'Cloud Run refused to list asia-east1 as closed to this project, and Soldeck could not read whether an organisation policy limits ' +
          'the locations of this project (The caller does not have permission). So no image is marked for deletion.'
        : 'Cloud Run refused to list asia-east1 as closed to this project, and an organisation policy limits the locations of this project, ' +
          'so they may hold services or jobs created before it. So no image is marked for deletion.']);
    }
  });

  test('a deploy looks for no mark in a repository without Soldeck\'s delete rule', async () => {
    const google = new FakeGoogle();
    fourteenImages(google);
    google.failures.set(`/versions/${digest(14)}`, 403);
    await clearUnusedImageMark(provider(google), `${host}/web@${digest(14)}`);
    expect(google.requestJson.mock.calls.map(([, url]) => url).filter(url => url.includes('/tags/') || url.includes('/versions/'))).toEqual([]);
    google.repository = { cleanupPolicies: soldeckCleanupPolicies(settings) };
    await expect(clearUnusedImageMark(provider(google), `${host}/web@${digest(14)}`)).rejects.toThrow('It did not deploy the image');
  });

  test('one apply reads the location policy once, and not at all when the request that queued it read it', async () => {
    const google = new FakeGoogle();
    fourteenRevisions(google);
    google.regions = [region, 'me-central2'];
    google.closedRegions = ['me-central2'];
    const preview = await previewImageCleanup(provider(google), location, settings, now, scope);
    expect(preview.skippedRegions).toEqual(['me-central2']);
    expect(google.policyReads).toBe(1);
    // The apply reads Cloud Run three times (check, again after the deletes, again after the marks): one policy read.
    google.policyReads = 0;
    const applied = await applyImageCleanup(provider(google), location, settings, preview.previewToken, now, { scope, wait: noWait });
    expect(applied.revisionsDeleted).toHaveLength(4);
    expect(applied.marked).toBe(4);
    expect(google.policyReads).toBe(1);

    const again = new FakeGoogle();
    fourteenRevisions(again);
    again.regions = [region, 'me-central2'];
    again.closedRegions = ['me-central2'];
    const second = await previewImageCleanup(provider(again), location, settings, now, scope);
    again.policyReads = 0;
    await applyImageCleanup(provider(again), location, settings, second.previewToken, now, { scope, wait: noWait, locationPolicy: { kind: 'none' } });
    expect(again.policyReads).toBe(0);
    // An answer carried from the request still decides: a policy that limits the locations marks nothing.
    const third = new FakeGoogle();
    fourteenImages(third);
    third.regions = [region, 'me-central2'];
    third.closedRegions = ['me-central2'];
    const before = await previewImageCleanup(provider(third), location, settings, now);
    await expect(applyImageCleanup(provider(third), location, settings, before.previewToken, now, { locationPolicy: { kind: 'limits' } }))
      .rejects.toBeInstanceOf(ImageCleanupPreviewChanged);
  });

  test("Google's live answer for no policy (allValues ALLOW, no etag) lets closed regions count as empty", async () => {
    const google = new FakeGoogle();
    fourteenImages(google);
    google.regions = [region, 'me-central2'];
    google.closedRegions = ['me-central2'];
    const preview = await previewImageCleanup(provider(google), location, settings, now);
    expect(preview.problems).toEqual([]);
    expect(preview.skippedRegions).toEqual(['me-central2']);
    expect(preview.plan?.deleteCount).toBeGreaterThan(0);
  });

  test('the mark is cleared again also when the rollout throws after it may have created the revision', async () => {
    const calls: string[] = [];
    const adapter = new GcpDeploymentExecutionAdapter({
      imageCleanup: {
        beforeRollout: async () => { calls.push('before'); return ['Image cleanup: removed the deletion mark.']; },
        afterRollout: async () => { calls.push('after'); return []; },
      },
    }, { requestJson: async () => { throw new GcpApiError('Service Unavailable', 503, 'x'); } } as unknown as GcpUserTokenProvider);
    const execution = { projectId: project, region, resourceName: 'web', resourceType: 'service', deploymentId: 'd1' } as unknown as DeploymentExecution;
    const logged: string[] = [];
    await expect(adapter.rolloutService(execution, `${host}/web@${digest(1)}`, async line => { logged.push(line); }, {
      checkpoint: { baseline: [], phase: 'stage', etag: 'e', submitted: true }, save: async () => {}, allowPromotion: async () => true,
    } as never)).rejects.toBeTruthy();
    expect(calls).toEqual(['before', 'after']);
    expect(logged[0]).toBe('Image cleanup: removed the deletion mark.\n');
    calls.length = 0;
    await expect(adapter.rollout({ ...execution, resourceType: 'job' }, `${host}/web@${digest(1)}`, async () => {}, {
      checkpoint: null, save: async () => {}, beforeMutation: async () => {},
    } as never)).rejects.toBeTruthy();
    expect(calls).toEqual(['before', 'after']);
  });
});

describe('what a live project answers', () => {
  const closed = ['europe-west15', 'me-central2', 'us-central2', 'us-east7', 'us-west8'];
  /** 14 images; image 1 runs in `web`. Images 11 to 14 are unused and old enough. */
  function project14(google: FakeGoogle) {
    fourteenImages(google);
    google.services = [{ name: 'web', image: `${host}/web@${digest(1)}`, revisions: [{ image: `${host}/web@${digest(1)}` }] }];
    // As in a normal project: the list over all regions always names these unreachable, and two of
    // them are in the locations list too.
    google.closedRegions = closed;
    google.regions = [region, 'me-central2', 'us-west8'];
  }

  test('regions Google has not opened to a project with no location policy are empty: the read is complete and unused images are marked', async () => {
    // Google's live answer, read by Soldeck's real sender, carries the reason.
    const refusal = await liveClosedRegionError(`https://run.googleapis.com/v2/projects/${project}/locations/me-central2/jobs`, 'me-central2');
    expect(refusal).toMatchObject({ status: 403, reason: 'LOCATION_POLICY_VIOLATED' });
    expect(isClosedRegionAnswer(refusal)).toBe(true);
    expect(isClosedRegionAnswer(new GcpApiError("Permission 'run.jobs.list' denied on resource.", 403, 'x', 'IAM_PERMISSION_DENIED'))).toBe(false);
    const google = new FakeGoogle();
    project14(google);
    const preview = await previewImageCleanup(provider(google), location, settings, now);
    expect(preview.problems).toEqual([]);
    expect(preview.skippedRegions).toEqual(closed);
    expect(preview.plan?.deletions.map(image => image.digest)).toEqual([digest(14), digest(13), digest(12), digest(11)]);
    google.repository = { cleanupPolicies: soldeckCleanupPolicies(settings) };
    expect(await refreshUnusedImageMarks(provider(google), location, now)).toBe('Image cleanup: 4 unused image(s) marked for deletion, 0 mark(s) removed.');
  });

  test('a region in an outage, or a refusal that is not about the region, still marks nothing', async () => {
    for (const status of [429, 503]) {
      const google = new FakeGoogle();
      project14(google);
      google.outages.set('us-east1', status);
      google.regions.push('us-east1');
      const preview = await previewImageCleanup(provider(google), location, settings, now);
      expect(preview.problems).toEqual([
        'Cloud Run did not list the services of us-east1: The service is currently unavailable.',
        'Soldeck could not list the Cloud Run jobs in us-east1: The service is currently unavailable.',
      ]);
      google.repository = { cleanupPolicies: soldeckCleanupPolicies(settings) };
      expect(await refreshUnusedImageMarks(provider(google), location, now)).toMatch(/^Image cleanup: no image was marked for deletion/);
      expect(google.writes).toEqual([]);
    }
    // A missing permission names the permission, not the region: a failed read.
    const google = new FakeGoogle();
    project14(google);
    google.failures.set('locations/us-west8/jobs', 403);
    const preview = await previewImageCleanup(provider(google), location, settings, now);
    expect(preview.problems).toEqual(['Soldeck could not list the Cloud Run jobs in us-west8: Permission denied on locations/us-west8/jobs.']);
    expect(preview.plan).toMatchObject({ deleteCount: 0, unknownCount: 4 });
  });

  test('a region the list over all regions skipped but that answers on its own is read in full', async () => {
    const google = new FakeGoogle();
    project14(google);
    google.unreachableOnly = [region];
    google.services[0].revisions.push({ image: `${host}/web@${digest(14)}` });
    const preview = await previewImageCleanup(provider(google), location, settings, now);
    expect(preview.problems).toEqual([]);
    // Image 14 is used by a revision only the region's own list returned.
    expect(preview.plan?.deletions.map(image => image.digest)).toEqual([digest(13), digest(12), digest(11)]);
  });

  test('jobs are listed also in regions the services list named but the locations list leaves out', async () => {
    const google = new FakeGoogle();
    project14(google);
    // The locations list changes from day to day; asia-east2 is not in it today.
    google.unreachableOnly = ['asia-east2'];
    google.jobs = [{ region: 'asia-east2', name: 'nightly', image: `${host}/web@${digest(13)}` }];
    const preview = await previewImageCleanup(provider(google), location, settings, now);
    expect(preview.problems).toEqual([]);
    expect(preview.plan?.deletions.map(image => image.digest)).toEqual([digest(14), digest(12), digest(11)]);
  });

  test("the rules compare the same whatever order Google returns their keys in", async () => {
    const own = { id: 'user-keep-release', action: 'KEEP', condition: { tagState: 'TAGGED', tagPrefixes: ['release-', 'v'] } };
    const rules: ArtifactCleanupPolicies = { ...soldeckCleanupPolicies(settings), 'user-keep-release': own };
    const reordered = Object.fromEntries(Object.entries(rules).reverse());
    expect(canonicalCleanupPolicies(reordered)).toBe(canonicalCleanupPolicies(rules));
    // Defaults Google may leave out or spell out, and the order of a prefix list, do not count.
    expect(canonicalCleanupPolicies({
      ...rules,
      'user-keep-release': { ...own, condition: { tagPrefixes: ['v', 'release-'], tagState: 'TAGGED', versionNamePrefixes: [] } },
      'soldeck-delete-unused': { ...rules['soldeck-delete-unused'], condition: { ...rules['soldeck-delete-unused'].condition, olderThan: '2592000.000s' } },
    })).toBe(canonicalCleanupPolicies(rules));
    expect(canonicalCleanupPolicies({ ...rules, 'soldeck-keep-newest': { ...rules['soldeck-keep-newest'], mostRecentVersions: { keepCount: 11 } } }))
      .not.toBe(canonicalCleanupPolicies(rules));
    expect(canonicalCleanupPolicies({ a: { action: 'ACTION_TYPE_UNSPECIFIED' } })).toBe(canonicalCleanupPolicies({ a: {} }));
    expect(readCleanupState({ zeta: own, alpha: own }, false).others.map(rule => rule.id)).toEqual(['alpha', 'zeta']);

    // Every read of the repository returns the keys in another order: previews and applies still agree.
    const google = new FakeGoogle();
    fourteenImages(google);
    google.repository = { cleanupPolicies: rules };
    google.shuffleRules = true;
    for (let i = 0; i < 4; i++) {
      const preview = await previewImageCleanup(provider(google), location, settings, now);
      await applyImageCleanup(provider(google), location, settings, preview.previewToken, now);
    }
    expect(Object.keys(google.repository.cleanupPolicies!).sort()).toEqual(['soldeck-delete-unused', 'soldeck-keep-newest', 'user-keep-release']);
  });
});
