/**
 * Soldeck's Artifact Registry remote repositories for public registries Cloud Run cannot pull from
 * (`soldeck-ghcr`, `soldeck-quay`): one per project and region, read and created as the signed-in
 * Google account (docs/adr/0020-pull-public-registries-through-a-remote-repository.md).
 *
 * A remote repository is Docker format, mode remote, with the registry as its custom upstream and no
 * credentials (public images only), and vulnerability scanning off (it would charge per image when the
 * project has the Container Scanning API on). Its cleanup policy keeps the cached copies small: versions cached
 * more than 30 days ago are deleted, except the 3 most recent of each image. Cloud Run keeps its own
 * copy of the image a revision runs, and a version the cleanup deleted is fetched again from the
 * registry when it is next asked for, so the cleanup never breaks a running service.
 *
 * Created only when the user approved it: the preview of a new service's setup names it, and a deploy
 * to an existing service asks first (`pull_through_repository`).
 */
import {
  ImageLookupError, PULL_THROUGH_DELETE_AFTER_DAYS, PULL_THROUGH_KEEP_RECENT, PULL_THROUGH_REGISTRIES, type PullThroughRepositoryTarget,
} from '@soldeck/core/image-reference';
import { GcpApiError, GcpReadUnavailableError } from './gcp-api-error';
import type { GcpReads } from './gcp-token-provider';
import { GcpCredentialsError } from './gcp-user-credentials';

const ARTIFACT_REGISTRY_API = 'https://artifactregistry.googleapis.com/v1';
const DAY_SECONDS = 24 * 60 * 60;

export interface RemoteRepository {
  name?: string;
  format?: string;
  mode?: string;
  remoteRepositoryConfig?: {
    dockerRepository?: { customRepository?: { uri?: string }; publicRepository?: string };
    upstreamCredentials?: unknown;
  };
}

interface RepositoryOperation {
  name?: string;
  done?: boolean;
  error?: { code?: number; message?: string };
}

function repositoriesUrl(target: Pick<PullThroughRepositoryTarget, 'projectId' | 'region'>): string {
  return `${ARTIFACT_REGISTRY_API}/projects/${encodeURIComponent(target.projectId)}/locations/${encodeURIComponent(target.region)}/repositories`;
}

/** How messages name the repository: "the Artifact Registry repository soldeck-ghcr in europe-west1 of project p". */
export function describePullThroughRepository(target: PullThroughRepositoryTarget): string {
  return `the Artifact Registry repository ${target.repository} in ${target.region} of project ${target.projectId}`;
}

/** The repository Soldeck creates: what the user approved, and what `matchesPullThrough` accepts. */
export function pullThroughRepositoryBody(target: PullThroughRepositoryTarget) {
  const registry = PULL_THROUGH_REGISTRIES[target.registry];
  return {
    format: 'DOCKER',
    mode: 'REMOTE_REPOSITORY',
    description: `Soldeck: public images from ${registry.host}, pulled through for Cloud Run`,
    labels: { 'managed-by': 'soldeck', 'soldeck-purpose': `pull-through-${registry.id}` },
    remoteRepositoryConfig: {
      description: `${registry.host} (public images, no credentials)`,
      dockerRepository: { customRepository: { uri: registry.upstreamUri } },
    },
    cleanupPolicies: {
      'soldeck-keep-recent': {
        id: 'soldeck-keep-recent', action: 'KEEP', mostRecentVersions: { keepCount: PULL_THROUGH_KEEP_RECENT },
      },
      'soldeck-delete-old': {
        id: 'soldeck-delete-old', action: 'DELETE',
        condition: { tagState: 'ANY', olderThan: `${PULL_THROUGH_DELETE_AFTER_DAYS * DAY_SECONDS}s` },
      },
    },
    cleanupPolicyDryRun: false,
    // A remote Docker repository is scanned like any other when the project has the Container Scanning
    // API on, and Artifact Analysis charges for each image it scans. Soldeck turns scanning off for its
    // cache, so pulling an image through never adds that charge.
    vulnerabilityScanningConfig: { enablementConfig: 'DISABLED' },
  };
}

/** True when `repository` is a remote Docker repository of `target`'s registry (the uri as Google stores it, with or without a final `/`). */
export function matchesPullThrough(repository: RemoteRepository, target: PullThroughRepositoryTarget): boolean {
  const uri = repository.remoteRepositoryConfig?.dockerRepository?.customRepository?.uri?.replace(/\/+$/, '').toLowerCase();
  return repository.format === 'DOCKER' && repository.mode === 'REMOTE_REPOSITORY' && uri === PULL_THROUGH_REGISTRIES[target.registry].upstreamUri;
}

function conflict(target: PullThroughRepositoryTarget): ImageLookupError {
  const registry = PULL_THROUGH_REGISTRIES[target.registry];
  return new ImageLookupError(`A repository named ${target.repository} already exists in ${target.region} of project ${target.projectId}, `
    + `but it is not a remote repository of ${registry.host}, so Soldeck cannot pull ${registry.host} images through it. `
    + 'Rename or delete that repository in the Google Cloud console, then deploy again.', 'pull_through_conflict');
}

/**
 * The plain refusal for a failed read or write of the repository. Its code tells the deployment worker
 * what to do: `unavailable`, `rate_limited` and `timeout` are worth trying again (Google did not answer,
 * or asked to slow down); `denied`, `sign_in` and `refused` are final (asking again gives the same answer).
 */
function refusal(error: unknown, target: PullThroughRepositoryTarget, writing: boolean): never {
  if (error instanceof ImageLookupError) throw error;
  if (error instanceof GcpCredentialsError) throw new ImageLookupError(error.message, 'sign_in');
  if (error instanceof GcpApiError && error.status === 403) {
    throw new ImageLookupError(error.reason === 'SERVICE_DISABLED' ? error.message
      : `Your Google account cannot ${writing ? 'create' : 'read'} ${describePullThroughRepository(target)}. `
        + `It needs the Artifact Registry ${writing ? 'Administrator' : 'Reader'} role in that project `
        + `(${writing ? 'artifactregistry.repositories.create' : 'artifactregistry.repositories.get'}).`, 'denied');
  }
  if (error instanceof GcpApiError && !(error instanceof GcpReadUnavailableError) && ![408, 429, 500, 502, 503, 504].includes(error.status)) {
    // Any other refusal (HTTP 400 for a request Google will not take, such as an organisation policy on
    // what may be created where, 401, 404 on create, 412, ...) is Google's final answer.
    throw new ImageLookupError(`Artifact Registry refused ${writing ? 'to create' : 'to show'} ${describePullThroughRepository(target)}: `
      + `${error.message}`, 'refused');
  }
  // No answer, a time-out, a rate limit or a server error: worth trying again.
  throw new ImageLookupError(`Artifact Registry did not answer while Soldeck ${writing ? 'created' : 'looked for'} `
    + `${describePullThroughRepository(target)}. Try again in a minute.`, error instanceof GcpApiError && error.status === 429 ? 'rate_limited' : 'unavailable');
}

/**
 * gRPC codes of a finished creation operation that are worth trying again: DEADLINE_EXCEEDED (4),
 * ABORTED (10), INTERNAL (13), UNAVAILABLE (14). Every other code is final; ALREADY_EXISTS (6) means
 * another deploy created the repository, which is then checked like one that was there.
 */
const TRANSIENT_OPERATION_CODES = new Set([4, 10, 13, 14]);

/** Reads the repository: absent, Soldeck's remote repository, or (thrown) another repository with that id. */
export async function readPullThroughRepository(reads: GcpReads, target: PullThroughRepositoryTarget,
  signal?: AbortSignal): Promise<{ exists: boolean }> {
  let repository: RemoteRepository;
  try {
    repository = await reads.requestJson<RemoteRepository>(target.projectId, `${repositoriesUrl(target)}/${encodeURIComponent(target.repository)}`,
      { redirect: 'error', ...(signal ? { signal } : {}) });
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof GcpApiError && error.status === 404) return { exists: false };
    refusal(error, target, false);
  }
  if (!matchesPullThrough(repository, target)) throw conflict(target);
  return { exists: true };
}

export interface EnsurePullThroughOptions {
  /** Waits between reads of the creation's operation (tests pass 0). */
  pollIntervalMs?: number;
  maxPollAttempts?: number;
  signal?: AbortSignal;
}

/**
 * Creates the repository when it does not exist (`create: true`, the user approved it), and checks it
 * is Soldeck's remote repository. Returns a log line when it created it (or another deploy created it
 * at the same moment), null when it was there. A
 * missing repository without approval is refused with a plain message: nothing is created.
 */
export async function ensurePullThroughRepository(reads: GcpReads, target: PullThroughRepositoryTarget, create: boolean,
  options: EnsurePullThroughOptions = {}): Promise<string | null> {
  if ((await readPullThroughRepository(reads, target, options.signal)).exists) return null;
  const registry = PULL_THROUGH_REGISTRIES[target.registry];
  if (!create) {
    throw new ImageLookupError(`${describePullThroughRepository(target)}, which Soldeck pulls ${registry.host} images through, `
      + 'does not exist (it was deleted after this deploy was asked for). Deploy the image again: Soldeck asks before it creates the repository.',
    'not_found');
  }
  let operation: RepositoryOperation | undefined;
  let createdByAnother = false;
  try {
    operation = await reads.requestJson<RepositoryOperation>(target.projectId,
      `${repositoriesUrl(target)}?repositoryId=${encodeURIComponent(target.repository)}`, {
        method: 'POST', redirect: 'error', body: JSON.stringify(pullThroughRepositoryBody(target)),
        ...(options.signal ? { signal: options.signal } : {}),
      });
  } catch (error) {
    // Another deploy created it in between: it is checked below like one that was there.
    if (!(error instanceof GcpApiError && error.status === 409)) refusal(error, target, true);
    createdByAnother = true;
  }
  const interval = options.pollIntervalMs ?? 1_000;
  const attempts = options.maxPollAttempts ?? 60;
  for (let attempt = 0; operation?.name && !operation.done && attempt < attempts; attempt += 1) {
    const path = operation.name.split('/');
    if (path.length !== 6 || path[0] !== 'projects' || path[2] !== 'locations' || path[3] !== target.region || path[4] !== 'operations') {
      throw new ImageLookupError(`Artifact Registry answered with an unexpected operation while creating ${describePullThroughRepository(target)}.`, 'refused');
    }
    if (interval) await new Promise(resolve => setTimeout(resolve, interval));
    try {
      operation = await reads.requestJson<RepositoryOperation>(target.projectId, `${ARTIFACT_REGISTRY_API}/${operation.name}`,
        { redirect: 'error', ...(options.signal ? { signal: options.signal } : {}) });
    } catch (error) {
      refusal(error, target, true);
    }
  }
  if (operation?.error?.code === 6) createdByAnother = true;
  if (operation?.error && operation.error.code !== 6) {
    throw new ImageLookupError(`Artifact Registry could not create ${describePullThroughRepository(target)}`
      + `${operation.error.message ? `: ${operation.error.message.replace(/\.+$/, '')}` : ''}.`,
    operation.error.code === 7 ? 'denied' : TRANSIENT_OPERATION_CODES.has(operation.error.code ?? -1) ? 'unavailable' : 'refused');
  }
  if (operation && operation.name && !operation.done) {
    throw new ImageLookupError(`Artifact Registry is still creating ${describePullThroughRepository(target)}. Soldeck tries again shortly.`, 'unavailable');
  }
  if (!(await readPullThroughRepository(reads, target, options.signal)).exists) {
    throw new ImageLookupError(`${describePullThroughRepository(target)} is not there yet. Soldeck tries again shortly.`, 'unavailable');
  }
  if (createdByAnother) {
    return `Another deploy created ${describePullThroughRepository(target)} meanwhile; this deploy pulls the image through it.`;
  }
  return `Created ${describePullThroughRepository(target)}, a remote repository of ${registry.host}, to pull this image through. `
    + `Versions cached more than ${PULL_THROUGH_DELETE_AFTER_DAYS} days ago are deleted, except the ${PULL_THROUGH_KEEP_RECENT} most recent of each image.`;
}
