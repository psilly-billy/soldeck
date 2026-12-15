/**
 * The image read API of the deploy pages. Both routes only read; neither changes anything.
 *
 * - `GET /api/images/tags?ref=<repository without tag>&projectId=<id>`
 *   → `{ registry, repository, tags: [{ tag, digest, updatedAt }] }`, newest first, at most 100.
 * - `GET /api/images/resolve?ref=<full reference>&projectId=<id>`
 *   → `{ canonical, registry, repository, tag, digest, platforms, defaultTag }`, where `canonical`
 *   is the pinned image (`repository@sha256:…`) a deploy of this reference runs now.
 *
 * `projectId` is Soldeck's id of a connected project: the request is checked like every other
 * project read (an address, project-scope.ts). Artifact Registry is read as the signed-in Google
 * account, Docker Hub anonymously (packages/gcp/src/image-resolver.ts). Errors are
 * `{ error: <code>, message }` with a plain message the page shows as it is.
 */
import {
  ImageLookupError, ImageReferenceError, parseImageReference, parseImageRepository, resolveImageReference, type ImageResolverPort,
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
  await (await deps.projects(actor)).project(projectId);
  return { ref: params.get('ref') ?? '' };
}

export function imagesApi(deps: ImagesApiDependencies = defaults) {
  return {
    tags: (request: Request) => answer(async () => {
      const { ref } = await readQuery(request, deps);
      const repository = parseImageRepository(ref);
      const tags = await deps.resolver().listTags(repository, AbortSignal.timeout(READ_TIMEOUT_MS));
      return { registry: repository.registry, repository: repository.repository, tags: tags.slice(0, 100) };
    }),
    resolve: (request: Request) => answer(async () => {
      const { ref } = await readQuery(request, deps);
      return resolveImageReference(parseImageReference(ref), deps.resolver(), AbortSignal.timeout(READ_TIMEOUT_MS));
    }),
  };
}
