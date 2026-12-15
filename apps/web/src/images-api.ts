/**
 * The image read API of the deploy pages. Both routes only read; neither changes anything.
 *
 * - `GET /api/images/tags?ref=<repository without tag>&projectId=<id>`
 *   → `{ registry, repository, tags: [{ tag, digest, updatedAt }] }`, newest first, at most 100.
 * - `GET /api/images/resolve?ref=<full reference>&projectId=<id>[&region=<region>]`
 *   → `{ canonical, registry, repository, tag, digest, platforms, defaultTag }`, where `canonical`
 *   is the pinned image (`repository@sha256:…`) a deploy of this reference runs now, named as the user
 *   knows it. `registry` is `artifact-registry`, `docker-hub`, `ghcr` or `quay`. For a ghcr.io or
 *   quay.io image with `region`, the answer adds `pullThrough: { repository, location, exists }`:
 *   Soldeck's remote repository in that project and region the image is deployed through, and whether
 *   it exists yet (when it does not, the deploy asks before creating it). docs/adr/0020.
 *
 * `projectId` is Soldeck's id of a connected project: the request is checked like every other
 * project read (an address, project-scope.ts). Artifact Registry is read as the signed-in Google
 * account, Docker Hub anonymously (packages/gcp/src/image-resolver.ts). Errors are
 * `{ error: <code>, message }` with a plain message the page shows as it is.
 */
import {
  ImageLookupError, ImageReferenceError, parseImageReference, parseImageRepository, PULL_THROUGH_REGISTRIES, resolveImageReference,
  type ImageResolverPort,
} from '../../../packages/core/src/image-reference';
import type { ActorContext } from '../../../packages/core/src/actor';
import { ImageProjectNotFound, imageReferenceProjects } from '../../../packages/db/src/image-references';
import { respond } from './api-route';
import { authorizeRequest, jsonNoStore } from './auth';
import { getImageResolver, getRuntime } from './runtime';

export interface ImagesApiDependencies {
  resolver: () => ImageResolverPort;
  projects: (actor: ActorContext) => Promise<{ project(cloudTargetId: string): Promise<{ projectId: string }> }>;
}

const defaults: ImagesApiDependencies = {
  resolver: getImageResolver,
  projects: async actor => imageReferenceProjects((await getRuntime()).pool, actor),
};

/** How long one read may take, all registry requests together. */
const READ_TIMEOUT_MS = 25_000;

const failure = (status: number, error: string, message: string) => jsonNoStore({ error, message }, { status });

const answer = (run: () => Promise<unknown>) => respond(run, {
  failure: 'Soldeck could not read the image. Try again.',
  failureStatus: 502,
  code: 'unavailable',
  errors: error => {
    if (error instanceof ImageReferenceError) return failure(400, error.code, error.message);
    if (error instanceof ImageLookupError) return failure(error.status, error.code, error.message);
    if (error instanceof ImageProjectNotFound) return failure(404, 'project_not_found', error.message);
    if (error instanceof DOMException && error.name === 'TimeoutError') {
      return failure(504, 'timeout', 'The image registry did not answer in time. Try again.');
    }
    return null;
  },
});

/** The query of a read: what was asked, after the project was checked for the account. */
async function readQuery(request: Request, deps: ImagesApiDependencies) {
  const actor = await authorizeRequest(request);
  const params = new URL(request.url).searchParams;
  const projectId = params.get('projectId') ?? '';
  const project = await (await deps.projects(actor)).project(projectId);
  return { ref: params.get('ref') ?? '', region: params.get('region'), projectId: project.projectId };
}

/** A Google Cloud region or multi-region, as Artifact Registry names its locations (`europe-west1`, `us`). */
const REGION = /^[a-z]+(?:-[a-z]+[0-9]+)?$/;

export function imagesApi(deps: ImagesApiDependencies = defaults) {
  return {
    tags: (request: Request) => answer(async () => {
      const { ref } = await readQuery(request, deps);
      const repository = parseImageRepository(ref);
      const tags = await deps.resolver().listTags(repository, AbortSignal.timeout(READ_TIMEOUT_MS));
      return { registry: repository.registry, repository: repository.repository, tags: tags.slice(0, 100) };
    }),
    resolve: (request: Request) => answer(async () => {
      const { ref, region, projectId } = await readQuery(request, deps);
      const reference = parseImageReference(ref);
      if (region !== null && !REGION.test(region)) throw new ImageReferenceError('Send region as a Google Cloud region, such as europe-west1.');
      const signal = AbortSignal.timeout(READ_TIMEOUT_MS);
      const resolver = deps.resolver();
      const resolved = await resolveImageReference(reference, resolver, signal);
      if (!('pullThrough' in reference) || !region || !resolver.pullThroughRepository) return resolved;
      const registry = PULL_THROUGH_REGISTRIES[reference.pullThrough.registry];
      const { exists } = await resolver.pullThroughRepository(
        { registry: registry.id, repository: registry.remoteRepository, projectId, region }, signal);
      return { ...resolved, pullThrough: { repository: registry.remoteRepository, location: region, exists } };
    }),
  };
}
