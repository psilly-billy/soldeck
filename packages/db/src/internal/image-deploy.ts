/**
 * The image of a deploy as the requests take it (`stageImage`, a new service's `firstImage`):
 * what the user typed, resolved to the pinned image that runs (packages/core/src/image-reference.ts).
 */
import type { PoolClient } from 'pg';
import { BlueprintError } from '../../../core/src/blueprints';
import { DeploymentConflict, InvalidDeploymentConfig } from '../../../core/src/deployments';
import type { FirstImageDeployIntent } from './first-image-deployment';
import { InvalidManagedResource } from '../../../core/src/managed-resources';
import {
  checkShownDigest, ImageLookupError, ImageReferenceError, parseImageReference, pullThroughCreationNotice, pullThroughRegistry, resolveImageForDeploy, type DeployLocation,
  type ImageForDeploy, type ImageResolverPort,
} from '../../../core/src/image-reference';
import type { OverridableWarning } from '../../../core/src/overrides';

/**
 * What the user typed for an image deploy, as the image that runs and the tag it came from
 * (image-reference.ts). Called before any lock is taken: it may ask a registry. `expectedDigest` is the
 * digest the page showed ("Will run: … digest sha256:…"); when the tag points elsewhere now, the
 * request is refused (`DeploymentConflict`, HTTP 409) so nothing runs that the person did not see.
 * Any other refusal is an `InvalidDeploymentConfig` with the plain message.
 */
export async function imageForDeploy(input: unknown, resolver: ImageResolverPort | undefined, expectedDigest?: unknown,
  location?: DeployLocation): Promise<ImageForDeploy> {
  try {
    const signal = AbortSignal.timeout(30_000);
    const deploy = await resolveImageForDeploy(input, resolver, signal, location);
    checkShownDigest(deploy, expectedDigest);
    if (deploy.pullThrough) {
      // Whether the remote repository exists decides whether the deploy asks before creating it.
      if (!resolver?.pullThroughRepository) {
        throw new ImageLookupError('Soldeck cannot check its Artifact Registry repositories here, so it cannot deploy this image.', 'unavailable');
      }
      const { exists } = await resolver.pullThroughRepository(deploy.pullThrough, signal);
      return { ...deploy, pullThroughExists: exists };
    }
    return deploy;
  } catch (error) {
    if (error instanceof ImageLookupError && (error.code === 'tag_moved' || error.code === 'pull_through_conflict')) {
      throw new DeploymentConflict(error.message);
    }
    if (error instanceof ImageReferenceError || error instanceof ImageLookupError) throw new InvalidDeploymentConfig(error.message);
    if (error instanceof DOMException && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
      throw new InvalidDeploymentConfig('The image registry did not answer in time. Try again.');
    }
    throw error;
  }
}

/** True when what the user typed for an image confirms `deploy`: the pinned image, or the reference as typed. */
export function confirmsImage(confirmationText: unknown, deploy: ImageForDeploy): boolean {
  return typeof confirmationText === 'string' && (confirmationText === deploy.image || confirmationText.trim() === deploy.typed);
}

/**
 * The "Are you sure?" warning of a deploy that creates Soldeck's remote repository for a pull-through
 * image (`pull_through_repository`), or null when the image needs none or the repository is there.
 */
export function pullThroughWarning(deploy: ImageForDeploy): OverridableWarning | null {
  if (!deploy.pullThrough || deploy.pullThroughExists !== false) return null;
  return { code: 'pull_through_repository', message: pullThroughCreationNotice(deploy.pullThrough) };
}

/** The deployment source of an image deploy: the pinned image, the reference the user gave, and an approved creation. */
export function imageDeploymentSource(deploy: ImageForDeploy, image: string) {
  return {
    sourceType: 'image_digest' as const, image,
    ...(deploy.imageReference ? { imageReference: deploy.imageReference } : {}),
    ...(pullThroughWarning(deploy) ? { createPullThroughRepository: true as const } : {}),
  };
}

/**
 * `firstImage` of a new service (see `upsertService`), or undefined when the request has none. The
 * image may be given by tag: it is resolved to its digest here (`imageForDeploy`), so call this only
 * once the Environment was found for the account (a registry is never asked for a hidden project).
 */
export async function parseFirstImageRequest(value: unknown, resolver: ImageResolverPort | undefined, location?: DeployLocation):
  Promise<{ deploy: ImageForDeploy; confirmationText: unknown; promote: boolean } | undefined> {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new InvalidManagedResource('Send the first image as { image, confirmationText, promote, expectedDigest }.');
  }
  const { image, confirmationText, promote = false, expectedDigest } = value as Record<string, unknown>;
  if (typeof promote !== 'boolean') throw new InvalidManagedResource('Choose whether the new revision gets traffic.');
  try {
    // A tag that moved since the page showed its digest stays a DeploymentConflict (HTTP 409).
    return { deploy: await imageForDeploy(image, resolver, expectedDigest, location), confirmationText, promote };
  } catch (error) {
    if (error instanceof InvalidDeploymentConfig) throw new InvalidManagedResource(error.message);
    throw error;
  }
}

/**
 * The image a Blueprint launch deploys once its main service is set up (`blueprintLaunchImage`),
 * resolved to its digest when the launch is requested, before any lock is taken. Null for none.
 * `expectedDigest` is the digest the launch sheet showed; another digest now refuses the launch.
 */
export async function resolveBlueprintImage(reference: string | undefined, resolver: ImageResolverPort | undefined,
  expectedDigest?: unknown): Promise<ImageForDeploy | null> {
  if (!reference) return null;
  // Every Blueprint image is on Docker Hub. One on a registry Soldeck pulls through a repository in the
  // project would need that repository approved first, which a launch does not ask: refused before any registry is asked.
  if (pullThroughRegistry(parseImageReference(reference).registry)) {
    throw new BlueprintError('image_unavailable', `The Blueprint's image ${reference} is on a registry Soldeck pulls through a repository `
      + 'in your project, which a Blueprint launch does not create. Nothing was created.', 422);
  }
  try {
    return await imageForDeploy(reference, resolver, expectedDigest);
  } catch (error) {
    if (error instanceof DeploymentConflict) throw new BlueprintError('image_tag_moved', `${error.message} Nothing was created.`, 409);
    if (!(error instanceof InvalidDeploymentConfig)) throw error;
    throw new BlueprintError('image_unavailable', `Soldeck could not look up the Blueprint's image ${reference}: ${error.message} `
      + 'Nothing was created. Try the launch again.', 502);
  }
}

/**
 * Carries a Blueprint's resolved image on the launch's change as its main service's first image,
 * as the Deploy page's first image travels with a new service (`queueProvisionedFirstDeployment`).
 * In a Protected environment it starts without traffic, like every first image there. A Blueprint image is
 * never one Soldeck pulls through a repository in the project (`resolveBlueprintImage` refuses those), so
 * the launch never creates such a repository.
 */
export async function carryBlueprintImage(client: PoolClient, organizationId: string, changeId: string,
  environment: { name: string; protectionTier: string }, deploy: ImageForDeploy, actor: string): Promise<FirstImageDeployIntent> {
  const protectedName = environment.protectionTier === 'protected' ? environment.name : null;
  const intent: FirstImageDeployIntent = { kind: 'image', image: deploy.image, promote: !protectedName, actor, protectedName,
    ...(deploy.imageReference ? { imageReference: deploy.imageReference } : {}) };
  await client.query('UPDATE structural_changes SET github_deploy = $3 WHERE organization_id = $1 AND id = $2', [organizationId, changeId, intent]);
  return intent;
}
