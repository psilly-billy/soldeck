import { EnvironmentNotFound, InvalidImageCleanup, type ImageCleanupSettings } from '@soldeck/core';
import type { ActorContext } from '../../../packages/core/src/actor';
import { imageCleanupStore, type EnvironmentImageCleanup } from '../../../packages/db/src/image-cleanup';
import {
  ImageCleanupPreviewChanged, ImageCleanupUnavailable, previewImageCleanup,
  type ImageCleanupPreview, type ImageRepositoryLocation, type RevisionCleanupScope,
} from '../../worker/src/image-cleanup';
import { GcpUserTokenProvider, locationPolicyCheck, type LocationPolicyCheck } from '../../worker/src/gcp-ops-adapter';
import { respond } from './api-route';
import { authorizeRequest, jsonNoStore } from './auth';
import { gcpRefusalResponse } from './gcp-refusal-response';
import { requestJson } from './json-body';
import { getRuntime } from './runtime';

/**
 * `/api/environments/{id}/image-cleanup`: the image cleanup of the Artifact Registry repository the
 * Environment deploys into.
 * - GET: the Environment's choice, what the shared repository follows, and a preview read from
 *   Google Cloud (reads only).
 * - PATCH `{ keepCount?, keepDays?, dryRun? }`: saves the choice. Soldeck's records only.
 * - POST `{ previewToken, confirmationText? }`: queues the apply of the preview the page showed,
 *   including the old revisions it lists, and answers 202. Refused at once when anything changed
 *   since; a Protected Environment also needs its name typed. The worker runs the apply in the
 *   background (`runImageCleanupWorker`), checks the preview again, and records each step in
 *   Activity. Only this Environment's own services lose old revisions, never those of another
 *   Environment that shares the repository.
 */

export interface ImageCleanupGoogle {
  preview(location: ImageRepositoryLocation, settings: ImageCleanupSettings, scope: RevisionCleanupScope,
    policy?: LocationPolicyCheck): Promise<ImageCleanupPreview>;
  /** One read of the project's location policy, shared by the apply's check here and the worker's apply. */
  locationPolicy?(location: ImageRepositoryLocation): LocationPolicyCheck;
}

export interface ImageCleanupView extends EnvironmentImageCleanup {
  preview: ImageCleanupPreview | null;
  /** Why there is no preview (disconnected project, fake cloud), or a read that failed. */
  previewError: string | null;
}

function realGoogle(): ImageCleanupGoogle {
  const provider = new GcpUserTokenProvider();
  return {
    preview: (location, settings, scope, policy) => previewImageCleanup(provider, location, settings, new Date(), scope, policy),
    locationPolicy: location => locationPolicyCheck(provider, location.projectId),
  };
}

/** Fake cloud mode: a project without an image repository yet. */
const fakeGoogle: ImageCleanupGoogle = {
  async preview(location, settings) {
    return {
      repositoryExists: false, repository: 'soldeck', projectId: location.projectId, region: location.region,
      current: null, settings, plan: null, revisions: null, dryRunAfterApply: settings.dryRun, dryRunKept: false, problems: [], skippedRegions: [], previewToken: 'fake',
    };
  },
};

export interface ImageCleanupDependencies {
  store?: (actor: ActorContext) => Promise<ReturnType<typeof imageCleanupStore>>;
  google?: () => ImageCleanupGoogle;
  boss?: () => Promise<Awaited<ReturnType<typeof getRuntime>>['boss']>;
}

async function defaultBoss() {
  return (await getRuntime()).boss;
}

async function defaultStore(actor: ActorContext) {
  const { pool } = await getRuntime();
  return imageCleanupStore(pool, actor);
}

function defaultGoogle() {
  return process.env.SOLDECK_USE_FAKE_CLOUD === 'true' ? fakeGoogle : realGoogle();
}

function errors(error: unknown): Response | null {
  if (error instanceof InvalidImageCleanup) return jsonNoStore({ error: error.message }, { status: 400 });
  if (error instanceof EnvironmentNotFound) return jsonNoStore({ error: error.message }, { status: 404 });
  if (error instanceof ImageCleanupPreviewChanged) return jsonNoStore({ error: error.message, code: 'preview_changed' }, { status: 409 });
  if (error instanceof ImageCleanupUnavailable) return jsonNoStore({ error: error.message, code: 'image_cleanup_unavailable' }, { status: 502 });
  return gcpRefusalResponse(error);
}

const answer = (run: () => Promise<unknown>) => respond(run, {
  failure: 'Soldeck could not read or change the image cleanup. Try again.',
  failureStatus: 502,
  errors,
});

async function readBody(request: Request): Promise<Record<string, unknown>> {
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new InvalidImageCleanup('Send an application/json request body.');
  }
  const body = await requestJson(request);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new InvalidImageCleanup('Send a JSON object.');
  return body as Record<string, unknown>;
}

const locationOf = (environment: EnvironmentImageCleanup): ImageRepositoryLocation =>
  ({ projectId: environment.projectId, region: environment.region });

type Store = ReturnType<typeof imageCleanupStore>;

async function view(environment: EnvironmentImageCleanup, google: ImageCleanupGoogle, store: Store): Promise<ImageCleanupView> {
  if (environment.disconnected) {
    return { ...environment, preview: null, previewError: 'Reconnect this GCP project from Projects to see and apply its image cleanup.' };
  }
  try {
    const scope = await store.revisionScope(environment);
    return { ...environment, preview: await google.preview(locationOf(environment), environment.effective, scope), previewError: null };
  } catch (error) {
    if (error instanceof ImageCleanupUnavailable) return { ...environment, preview: null, previewError: error.message };
    throw error;
  }
}

export function getImageCleanup(id: string, request: Request, deps: ImageCleanupDependencies = {}) {
  return answer(async () => {
    const actor = await authorizeRequest(request);
    const store = await (deps.store ?? defaultStore)(actor);
    return view(await store.get(id), (deps.google ?? defaultGoogle)(), store);
  });
}

export function saveImageCleanup(id: string, request: Request, deps: ImageCleanupDependencies = {}) {
  return answer(async () => {
    const actor = await authorizeRequest(request);
    const store = await (deps.store ?? defaultStore)(actor);
    return store.save(id, await readBody(request));
  });
}

export function applyImageCleanupRequest(id: string, request: Request, deps: ImageCleanupDependencies = {}) {
  return answer(async () => {
    const actor = await authorizeRequest(request);
    const body = await readBody(request);
    const store = await (deps.store ?? defaultStore)(actor);
    const environment = await store.get(id);
    if (typeof body.previewToken !== 'string' || !body.previewToken) {
      throw new InvalidImageCleanup('Send the previewToken of the preview you are applying.');
    }
    if (environment.disconnected) {
      return jsonNoStore({ error: 'Reconnect this GCP project from Projects to apply its image cleanup.' }, { status: 409 });
    }
    if (environment.protectionTier === 'protected' && body.confirmationText !== environment.environmentName) {
      return jsonNoStore({
        error: `This is a Protected Environment. Type ${environment.environmentName} to apply the image cleanup.`,
        code: 'confirmation_required',
      }, { status: 409 });
    }
    const google = (deps.google ?? defaultGoogle)();
    // A stale preview is refused at once; the worker checks it again before it changes anything.
    // The location policy read here (only when a region is closed) goes with the apply: read once per apply.
    const policy = google.locationPolicy?.(locationOf(environment));
    const preview = await google.preview(locationOf(environment), environment.effective, await store.revisionScope(environment), policy);
    if (preview.previewToken !== body.previewToken) {
      throw new ImageCleanupPreviewChanged('The repository, its images or the revisions changed since the preview. Look at the new preview, then apply it.');
    }
    if (!preview.repositoryExists) {
      throw new ImageCleanupUnavailable('There is no image repository yet. The first deploy from GitHub creates it with these rules.');
    }
    await store.requestApply(environment, body.previewToken, await (deps.boss ?? defaultBoss)(), policy?.answered);
    return jsonNoStore({ queued: true, revisionsToDelete: preview.revisions && !preview.revisions.dryRun ? preview.revisions.deleteCount : 0 },
      { status: 202 });
  });
}
