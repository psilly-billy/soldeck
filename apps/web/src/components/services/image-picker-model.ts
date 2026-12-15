/**
 * The image picker without React: what to look up for what the user typed, and how the answers read.
 *
 * - A valid reference without a digest (`nginx`, `nginx:1.27`, `…/app/web:v2`) lists the
 *   repository's tags and resolves the tag, so the form can say what will run before anything is
 *   deployed: "nginx:1.27 → digest sha256:ab12cd34ef56… (linux/amd64)".
 * - A digest is already pinned: nothing is looked up, and the form says it runs as given.
 * - An invalid reference shows the parser's message and looks nothing up.
 * - An image from ghcr.io or quay.io says, before anything is deployed, that Soldeck pulls it through
 *   a small Artifact Registry repository in the project, and that creating it is a change to approve
 *   (`pullThroughNotice`).
 */
import type { ImageTag, PullThroughRepository, ResolvedImage } from '@/lib/image-api';
import { GLOBAL_PRICES } from '../../../../../packages/core/src/gcp-prices';
import {
  parseImageReference, PULL_THROUGH_DELETE_AFTER_DAYS, PULL_THROUGH_KEEP_RECENT, pullThroughRegistry, shortDigest, type ImageReference,
} from '@/lib/image-reference';

/** Cloud Run runs linux/amd64 images only. */
export const CLOUD_RUN_PLATFORM = 'linux/amd64';

export interface PickerLookup {
  reference: ImageReference | null;
  /** The parser's message for an invalid value; null when valid or empty. */
  problem: string | null;
  /** The repository whose tags to list, or null. */
  tagsFor: string | null;
  /** The reference to resolve to a digest (as typed), or null. */
  resolve: string | null;
}

export function pickerLookup(input: string): PickerLookup {
  const value = input.trim();
  if (!value) return { reference: null, problem: null, tagsFor: null, resolve: null };
  const parsed = parseImageReference(value);
  if (!parsed.ok) return { reference: null, problem: parsed.message, tagsFor: null, resolve: null };
  const { reference } = parsed;
  if (reference.digest) return { reference, problem: null, tagsFor: null, resolve: null };
  return { reference, problem: null, tagsFor: reference.repository, resolve: value };
}

/** The value after picking a tag: the name as the user typed it, with that tag. */
export function referenceWithTag(input: string, tag: string): string {
  const value = input.trim().split('@')[0];
  const lastSlash = value.lastIndexOf('/');
  const colon = value.lastIndexOf(':');
  return `${colon > lastSlash ? value.slice(0, colon) : value}:${tag}`;
}

/** "updated 2026-12-02", from the tag's last push. Empty when the registry gave no date. */
export function tagUpdatedLabel(tag: Pick<ImageTag, 'updatedAt'>): string {
  const time = tag.updatedAt ? Date.parse(tag.updatedAt) : Number.NaN;
  return Number.isNaN(time) ? '' : `updated ${new Date(time).toISOString().slice(0, 10)}`;
}

/** True for `linux/amd64` and any `linux/amd64/<variant>`, as the server accepts (assertRunsOnCloudRun). */
function runsOnCloudRun(platform: string): boolean {
  return platform === CLOUD_RUN_PLATFORM || platform.startsWith(`${CLOUD_RUN_PLATFORM}/`);
}

/** "(linux/amd64)" when the image offers it (or a variant of it); otherwise the platforms it has. Empty when not known. */
export function platformLabel(platforms: readonly string[]): string {
  if (platforms.length === 0) return '';
  const amd64 = platforms.find(runsOnCloudRun);
  return amd64 ? `(${amd64})` : `(${platforms.join(', ')})`;
}

/** True when the image lists its platforms and linux/amd64 is not among them: Cloud Run cannot run it. */
export function lacksCloudRunPlatform(resolved: Pick<ResolvedImage, 'platforms'>): boolean {
  return resolved.platforms.length > 0 && !resolved.platforms.some(runsOnCloudRun);
}

/** "nginx:1.27 → digest sha256:ab12cd34ef56… (linux/amd64)". */
export function resolvedPreview(typed: string, resolved: Pick<ResolvedImage, 'digest' | 'platforms'>): string {
  const platforms = platformLabel(resolved.platforms);
  return `${typed.trim()} → digest ${shortDigest(resolved.digest)}${platforms ? ` ${platforms}` : ''}`;
}

/** What the form says for a reference pinned by digest. */
export function pinnedPreview(reference: ImageReference): string {
  return `${reference.repository} at digest ${shortDigest(reference.digest ?? '')}. It runs exactly as given.`;
}

/** The note shown when no tag was typed, so `latest` is assumed. */
export function defaultTagNote(reference: ImageReference): string | null {
  return reference.defaultTag ? 'No tag given, so Soldeck uses the tag latest. Pick a tag below to pin a version.' : null;
}

/**
 * What the form says before deploying an image Cloud Run cannot pull itself (ghcr.io, quay.io): Soldeck
 * pulls it through a small Artifact Registry repository in the project, one per registry and region.
 * `known` is the server's answer for that region (`pullThrough` of the resolve answer), or null when
 * it did not say, so the form does not claim either way. Null for every other image.
 */
export function pullThroughNotice(reference: Pick<ImageReference, 'registry'> | null, region: string | null | undefined,
  known: PullThroughRepository | null = null): string | null {
  const registry = reference ? pullThroughRegistry(reference.registry) : null;
  if (!registry) return null;
  const repository = known?.repository ?? registry.remoteRepository;
  const where = known?.location ?? region ?? null;
  const place = where ? `${repository}, region ${where}` : `${repository}, in the region you deploy to`;
  const price = `at Artifact Registry's storage price (first ${GLOBAL_PRICES.artifactRegistryFreeGib} GB a month free)`;
  const cleanup = `copies cached more than ${PULL_THROUGH_DELETE_AFTER_DAYS} days ago are deleted, except the ${PULL_THROUGH_KEEP_RECENT} most recent of each image`;
  if (known?.exists) {
    // It may have been made by hand, with other settings: its cleanup rule is Soldeck's only if Soldeck made it.
    return `Soldeck pulls images from ${registry.host} through the Artifact Registry repository ${place} in your project. `
      + `It is already there, so nothing new is created. It keeps copies of the images you deploy, ${price}; `
      + `if Soldeck created it, ${cleanup}.`;
  }
  // An existing service or Job asks "Are you sure?" before the deploy; a new service's setup preview names it.
  const creating = known ? 'Soldeck asks before it creates it' : 'If it is not there yet, Soldeck asks before it creates it';
  return `Soldeck pulls images from ${registry.host} through a small Artifact Registry repository in your project (${place}). `
    + `${creating}. It keeps copies of the images you deploy, ${price}, with image scanning off; ${cleanup}.`;
}
