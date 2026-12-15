/**
 * Container image references as the page reads them, without React.
 *
 * The page checks what the user typed with the server's own parser
 * (packages/core/src/image-reference.ts), so the supported forms and the messages are the same in
 * both places and cannot drift apart. The server stays the authority: it parses the reference again,
 * resolves a tag to a digest and deploys the digest.
 *
 * Supported:
 * - Artifact Registry, any region and project: `REGION-docker.pkg.dev/PROJECT/REPOSITORY/IMAGE`
 *   with `:TAG` or `@sha256:DIGEST`.
 * - Public Docker Hub images: `nginx`, `library/nginx`, `n8nio/n8n`, `docker.io/n8nio/n8n`, with
 *   `:TAG` or `@sha256:DIGEST`. Their canonical form is `docker.io/NAMESPACE/NAME`.
 * - Public images from ghcr.io and quay.io (`ghcr.io/OWNER/NAME:TAG`, `quay.io/ORG/NAME:TAG`), with
 *   `:TAG` or `@sha256:DIGEST`. Cloud Run cannot pull from these hosts, so Soldeck pulls them
 *   through an Artifact Registry remote repository in the user's project (`soldeck-ghcr`,
 *   `soldeck-quay`). The page always shows the reference the user gave, never that repository's path.
 * Without a tag or digest the tag is `latest`, and the result says so (`defaultTag`).
 * Every other registry is refused with a message that names what is supported.
 */
import {
  ImageReferenceError, isCloudRunReportOf, parseImageReference as parseOnServerRules, PULL_THROUGH_DELETE_AFTER_DAYS, PULL_THROUGH_KEEP_RECENT,
  pullThroughRegistry, SUPPORTED_IMAGES_SENTENCE as SERVER_SENTENCE, upstreamImageOf, type ImageRegistry as ServerImageRegistry,
} from '../../../../packages/core/src/image-reference';

export type ImageRegistry = ServerImageRegistry;

export interface ImageReference {
  registry: ImageRegistry;
  /** The repository without tag or digest, in canonical form: `docker.io/library/nginx`, `us-docker.pkg.dev/p/r/app`. */
  repository: string;
  /** The tag the user gave, or `latest` when they gave neither tag nor digest. Null for a digest without a tag. */
  tag: string | null;
  /** `sha256:` and 64 hex characters, when the user gave one. */
  digest: string | null;
  /** True when the user gave neither tag nor digest, so the tag `latest` was assumed. */
  defaultTag: boolean;
  /** `repository@digest` when there is a digest, otherwise `repository:tag`. */
  canonical: string;
}

export type ImageReferenceResult = { ok: true; reference: ImageReference } | { ok: false; message: string };

export const SUPPORTED_IMAGES_SENTENCE = SERVER_SENTENCE;

export const IMAGE_EXAMPLES = 'nginx:1.27, n8nio/n8n:latest or us-docker.pkg.dev/my-project/app/web:v2';

const DIGEST = /^sha256:[a-f0-9]{64}$/;

/**
 * The public registry Soldeck pulls `registry` through (ghcr.io, quay.io), with its host and the name of
 * Soldeck's remote repository for it (`soldeck-ghcr`), or null for Artifact Registry and Docker Hub.
 * `upstreamImageOf` names an image in such a repository as the image on its own registry
 * (`europe-west1-docker.pkg.dev/PROJECT/soldeck-ghcr/acme/app@sha256:…` reads `ghcr.io/acme/app@sha256:…`).
 * Both are the server's own, as are the numbers of the repository's cleanup policy, so the page and
 * the server agree on the hosts, names and what the page promises.
 */
export { PULL_THROUGH_DELETE_AFTER_DAYS, PULL_THROUGH_KEEP_RECENT, pullThroughRegistry, upstreamImageOf };

/** Parses what the user typed. Leading and trailing spaces are ignored. */
export function parseImageReference(input: string): ImageReferenceResult {
  try {
    const { registry, repository, tag, digest, defaultTag, canonical } = parseOnServerRules(input);
    return { ok: true, reference: { registry, repository, tag, digest, defaultTag, canonical } };
  } catch (error) {
    if (error instanceof ImageReferenceError) return { ok: false, message: error.message };
    throw error;
  }
}

/** The first problem with an image reference, or null. */
export function imageReferenceProblem(input: string): string | null {
  const result = parseImageReference(input);
  return result.ok ? null : result.message;
}

/** `sha256:ab12cd34ef56…`: the first 12 hex characters, enough to tell digests apart on a page. */
export function shortDigest(digest: string): string {
  const match = /^(sha256:)([a-f0-9]{12})[a-f0-9]*$/.exec(digest);
  return match ? `${match[1]}${match[2]}…` : digest;
}

/** The digest at the end of a pinned image (`…@sha256:…`), or null. */
export function digestOf(image: string | null | undefined): string | null {
  const digest = image?.split('@')[1];
  return digest && DIGEST.test(digest) ? digest : null;
}

/**
 * How a deployed image is shown: the reference the user gave and the digest it ran,
 * "nginx:1.27 (sha256:ab12cd34ef56…)", "ghcr.io/acme/app:v1 (sha256:ab12cd34ef56…)". A deployment from
 * a digest, or an older one that recorded only the digest, shows the image as before; an image pulled
 * through one of Soldeck's remote repositories shows as the image on its own registry
 * (`upstreamImageOf`).
 */
export function deployedImageLabel(deployment: { image?: string | null; imageReference?: string | null }): string | null {
  const image = deployment.image ?? null;
  const shown = image === null ? null : upstreamImageOf(image);
  const reference = deployment.imageReference?.trim();
  const digest = digestOf(image);
  if (!reference || !digest || reference === image || digestOf(reference)) return shown;
  return `${friendlyReference(reference)} (${shortDigest(digest)})`;
}

/**
 * A recorded reference as people write it: Docker Hub's canonical `docker.io/library/nginx:1.27`
 * reads `nginx:1.27`, and `docker.io/n8nio/n8n:3.6.4` reads `n8nio/n8n:3.6.4`. Others are unchanged.
 */
export function friendlyReference(reference: string): string {
  return reference.replace(/^docker\.io\/library\/(?=[^/]+$)/, '').replace(/^docker\.io\/(?=[^/]+\/[^/]+$)/, '');
}

/**
 * The tag form of a running image, from the deployments that pinned it: Cloud Run reports only the
 * digest. Null when no deployment recorded a reference for this image.
 */
export function imageReferenceFor(image: string | null | undefined,
  deployments: readonly { image?: string | null; imageReference?: string | null }[]): string | null {
  if (!image) return null;
  return deployments.find(item => item.image === image && item.imageReference)?.imageReference ?? null;
}

/** A running image with its tag when a deployment recorded one; otherwise the image as Cloud Run reports it. */
export function runningImageLabel(image: string | null | undefined,
  deployments: readonly { image?: string | null; imageReference?: string | null }[]): string | null {
  if (!image) return null;
  return deployedImageLabel({ image, imageReference: imageReferenceFor(image, deployments) });
}

/**
 * A revision's image as the page names it. Cloud Run reports a revision of a Docker Hub image as Google's
 * mirror of its linux/amd64 image (`mirror.gcr.io/library/nginx@sha256:<another digest>`). When the
 * revision was made by a deployment of that image, the deployment's tag and digest are shown, so the
 * revision reads like the deployment and Activity: "nginx:1.27 (sha256:6784fb0834aa…)".
 */
export function revisionImageLabel(revisionImage: string,
  deployment: { image?: string | null; imageReference?: string | null } | null | undefined): string {
  const image = deployment?.image && isCloudRunReportOf(deployment.image, revisionImage) ? deployment.image : revisionImage;
  return deployedImageLabel({ image, imageReference: deployment?.imageReference }) ?? revisionImage;
}

/** A service name suggested from the image, for example `web` for `…/repo/web:v2` and `n8n` for `n8nio/n8n`. */
export function imageBaseName(input: string): string {
  const parsed = parseImageReference(input);
  const repository = parsed.ok ? parsed.reference.repository : input.split('@')[0].replace(/:[^/]*$/, '');
  return repository.split('/').at(-1) ?? '';
}

/** The short label of an image deployment in a list: "nginx:1.27 (sha256:ab12…)", or "Image digest" as before. */
export function imageDeploymentChip(deployment: { image?: string | null; imageReference?: string | null }): string {
  return deployment.imageReference && digestOf(deployment.image) ? deployedImageLabel(deployment)! : 'Image digest';
}

/** The reference a deployment record (or audit details) gives for its image, when it has one. */
export function recordedImageReference(record: object | null | undefined): string | null {
  const value = record ? (record as { imageReference?: unknown }).imageReference : undefined;
  return typeof value === 'string' && value.trim() ? value : null;
}
