import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { OwnershipChange, OwnershipPreview } from '../../../packages/core/src/resource-adoption';
import { adoptedServiceAddress, adoptedServiceProviderId, adoptedServiceStatePrefix, verifyAdoptionPlan } from './adoption-plan';
import { describeLiveService, readCloudRunService } from './gcp-adoption-reader';
import { GoogleCallError } from './gcp-denied';
import { artifactDigest, readArtifact, writtenGeneration, type StructuralArtifactStore } from './structural-artifact-store';
import { fixedStateLocation, RecordsBucketMissingError, type ResolveStateOptions, type StateLocationResolver } from './state-location';
import { TeardownNetworkDelayError } from '@soldeck/core';
import { OpenTofuCommandError } from './structural-transient-retry';
import type { TofuStateLockStore } from './tofu-state-lock';
import {
  copyPrivateFile, createPrivateWorkFolder, initTofuSession, limitMessage, redactSensitiveText, removeWorkFolder,
  TofuCommandFailure, writePrivateFile,
} from './tofu-command';
import { lockFileOfPlan } from './tofu-provider-cache';

const ADOPTION_COMMAND_TIMEOUT_MS = 5 * 60_000;

export interface OwnershipSnapshot {
  fingerprint: string;
  stateVersion: string | null;
  bundleDigest: string | null;
}

export interface AdoptionExecutionPort {
  /** `signal` ends the preview when the change is cancelled meanwhile: OpenTofu is stopped and nothing is saved. */
  plan(change: OwnershipChange, signal?: AbortSignal): Promise<{ preview: OwnershipPreview; snapshot: OwnershipSnapshot }>;
  verify(change: OwnershipChange, snapshot: OwnershipSnapshot): Promise<void>;
  mutate(change: OwnershipChange, snapshot: OwnershipSnapshot): Promise<void>;
  inspect(change: OwnershipChange, snapshot: OwnershipSnapshot): Promise<'complete' | 'unchanged' | 'unknown'>;
}

export class StaleOwnershipPreview extends Error {}

/**
 * An ownership command failed for a reason the user can act on. `message` is written for the
 * user: what Google said when Google gave a reason (the missing permission, the API that is off,
 * the service that does not exist), with no token, no signed URL and no local path, and never
 * longer than `TOFU_ERROR_MESSAGE_LIMIT`. The worker stores and shows it as it is.
 */
export class OwnershipFailure extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(limitMessage(redactSensitiveText(message)), options);
    this.name = 'OwnershipFailure';
  }
}

/** A run that was stopped (cancelled) or a request that ran out of time. */
function isStop(error: unknown) {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError');
}

/**
 * A failure of an OpenTofu command or of the sign-in, which the user can act on: OpenTofu's own
 * output, a command Soldeck could not start or stopped, the OpenTofu program setting, the sign-in.
 * Anything else (a defect in Soldeck itself, such as a TypeError) stays an unforeseen error: it is
 * written to the worker log and the user gets the fixed sentence.
 */
function isCommandProblem(error: unknown) {
  return error instanceof OpenTofuCommandError || error instanceof TofuCommandFailure || error instanceof TeardownNetworkDelayError
    || (error instanceof Error && (error.name === 'TofuBinaryError' || error.name === 'GcpCredentialsError')) || isStop(error);
}

function commandFailure(error: unknown): never {
  if (!isCommandProblem(error)) throw error;
  throw new OwnershipFailure((error as Error).message || 'OpenTofu could not run.', { cause: error });
}

/**
 * A failed read or write of the records bucket. The store reports one as a plain `Error` whose
 * message names the HTTP status and nothing secret, and a network failure as fetch's TypeError
 * ("fetch failed", with the system's reason as its cause). Any other engine error (TypeError,
 * ReferenceError, RangeError, SyntaxError...) is a defect in Soldeck and stays unforeseen.
 */
function isRecordsProblem(error: unknown) {
  if (!(error instanceof Error)) return false;
  if (isStop(error)) return true;
  if (error instanceof TypeError) return error.message === 'fetch failed' || error.cause !== undefined && typeof (error.cause as { code?: unknown }).code === 'string';
  return !(error instanceof ReferenceError || error instanceof RangeError || error instanceof SyntaxError
    || error instanceof EvalError || error instanceof URIError);
}

function recordsFailure(error: unknown): never {
  if (error instanceof StaleOwnershipPreview || error instanceof OwnershipFailure || !isRecordsProblem(error)) throw error;
  throw new OwnershipFailure(`Soldeck could not use its records bucket for this service. ${(error as Error).message}`.trim(), { cause: error });
}

/** A refused Google call and a sign-in problem are shown; anything else stays an unforeseen error. */
function shownFailure(error: unknown): never {
  if (error instanceof GoogleCallError || (error instanceof Error && (error.name === 'GcpCredentialsError' || error.name === 'StateLocationError'))) {
    throw new OwnershipFailure(error.message, { cause: error });
  }
  throw error;
}

type State = { version: string | null; exactBinding: boolean };

function statePrefix(change: OwnershipChange) {
  if (!change.environmentId) throw new StaleOwnershipPreview('The Environment was deleted.');
  return adoptedServiceStatePrefix(change.organizationId, change.environmentId, change.managedResourceId);
}

function planKey(change: OwnershipChange) {
  return `${statePrefix(change)}/plans/${change.id}.tfplan`;
}

/** Shown on an adoption preview made in a project that has no records bucket yet. */
export function adoptionSetupNote(projectId: string) {
  return `Soldeck has no records bucket in ${projectId} yet, so this preview changed nothing and made no dry run. ` +
    `When you confirm, Soldeck first creates its private records bucket ${projectId}-soldeck-state (or that name with a short suffix if it is taken), as you. ` +
    'It then checks with OpenTofu that the takeover imports exactly this service and changes nothing, and only then imports it.';
}

function previewOf(change: OwnershipChange, live?: ReturnType<typeof describeLiveService>): OwnershipPreview {
  const canConfirm = change.action === 'release' || live?.spec !== undefined;
  return {
    identity: change.identity, stateAddress: adoptedServiceAddress, canConfirm,
    ...(live?.spec ? { spec: live.spec } : {}),
    dependencies: live?.dependencies ?? [], limitations: live?.limitations ?? [],
    imports: change.action === 'adopt' && canConfirm ? 1 : 0,
    forgets: change.action === 'release' ? 1 : 0,
    diff: { toCreate: 0, toUpdate: 0, toDestroy: 0, toReplace: 0 },
  };
}

export class GcpResourceAdoptionAdapter implements AdoptionExecutionPort {
  private readonly stateLocation: StateLocationResolver;

  /** Pass the worker's per-project resolver, or a fixed bucket and store (tests). */
  constructor(location: StateLocationResolver | string, store?: StructuralArtifactStore) {
    if (typeof location === 'function') this.stateLocation = location;
    else if (store) this.stateLocation = fixedStateLocation(location, store);
    else throw new Error('Configure durable storage for adopted-service state.');
  }

  private location(change: OwnershipChange, options?: ResolveStateOptions) {
    return this.stateLocation({
      organizationId: change.organizationId, projectId: change.identity.projectId, cloudTargetId: change.cloudTargetId,
    }, options);
  }

  /** The records bucket, or null when the project has none yet. Only reads. */
  private existingLocation(change: OwnershipChange) {
    return this.location(change, { create: false }).catch(error => {
      if (error instanceof RecordsBucketMissingError) return null;
      throw error;
    });
  }

  private async state(change: OwnershipChange): Promise<State> {
    const { store } = await this.location(change);
    const object = await readArtifact(store, `${statePrefix(change)}/default.tfstate`).catch(recordsFailure);
    if (!object) return { version: null, exactBinding: false };
    const state = JSON.parse(object.bytes.toString()) as {
      version?: number; lineage?: string; serial?: number;
      resources?: { module?: string; mode: string; type: string; name: string; provider: string;
        instances: { index_key?: string; deposed?: string; attributes?: { id?: string } }[] }[];
    };
    if (state.version !== 4 || !state.lineage || !Number.isInteger(state.serial) || !Array.isArray(state.resources)) {
      throw new StaleOwnershipPreview('Isolated state has an unexpected format.');
    }
    const [resource] = state.resources;
    const exactBinding = state.resources.length === 1 && resource.module === undefined && resource.mode === 'managed' &&
      `${resource.type}.${resource.name}` === adoptedServiceAddress &&
      /^provider\["registry\.(opentofu\.org|terraform\.io)\/hashicorp\/google"\]$/.test(resource.provider) &&
      resource.instances.length === 1 && resource.instances[0].index_key === undefined &&
      resource.instances[0].deposed === undefined && resource.instances[0].attributes?.id === adoptedServiceProviderId(change.identity);
    if (state.resources.length && !exactBinding) throw new StaleOwnershipPreview('Isolated state has unexpected resources.');
    return { version: `${state.lineage}/${state.serial}/${object.generation}`, exactBinding };
  }

  /**
   * `savedPlan`: the approved plan, written into the folder before `init`. The folder then gets the
   * lock file the plan was made with (OpenTofu stores it in the plan and applies the plan only with
   * that same lock); otherwise it gets the module's committed lock file.
   */
  private async withTofu<T>(
    change: OwnershipChange, run: (cwd: string, tofu: (args: string[]) => Promise<string>) => Promise<T>, signal?: AbortSignal,
    savedPlan?: Buffer,
  ) {
    const { bucket, store } = await this.location(change);
    const cwd = await createPrivateWorkFolder(tmpdir(), 'soldeck-adopted-service-');
    try {
      // The module and a provider lock file: `init` installs only a provider whose hashes it names.
      const module = (file: string) => fileURLToPath(new URL(`../../../infra/opentofu/adopted-service/${file}`, import.meta.url));
      await copyPrivateFile(module('main.tf'), join(cwd, 'main.tf'));
      const planned = savedPlan ? lockFileOfPlan(savedPlan) : null;
      if (savedPlan) await writePrivateFile(join(cwd, 'adopt.tfplan'), savedPlan);
      if (planned) await writePrivateFile(join(cwd, '.terraform.lock.hcl'), planned);
      else await copyPrivateFile(module('.terraform.lock.hcl'), join(cwd, '.terraform.lock.hcl'));
      const session = await initTofuSession({
        cwd,
        bucket,
        prefix: statePrefix(change),
        readonlyLockfile: true,
        extraEnv: {
          TF_VAR_project_id: change.identity.projectId,
          TF_VAR_region: change.identity.region,
          TF_VAR_service_name: change.identity.nativeName,
        },
        timeout: ADOPTION_COMMAND_TIMEOUT_MS,
        // Soldeck takes OpenTofu's lock in the records bucket itself, so a stopped command leaves none.
        stateLock: store.remove ? store as TofuStateLockStore : null,
        ...(signal ? { signal } : {}),
      }).catch(commandFailure);
      return await run(cwd, args => session(args).catch(commandFailure));
    } finally {
      await removeWorkFolder(cwd);
    }
  }

  plan(change: OwnershipChange, signal?: AbortSignal) {
    return this.planChange(change, signal).catch(shownFailure);
  }

  private async planChange(change: OwnershipChange, signal?: AbortSignal) {
    const live = await readCloudRunService(change.identity, change.action === 'adopt', change.claim);
    if (change.action === 'release' && !live.identityVerified) {
      throw new StaleOwnershipPreview('Cloud Run did not return the exact adopted service identity.');
    }
    // The preview changes nothing in Google Cloud: without a records bucket there is no state to read
    // and no dry run; the bucket is created when the takeover is confirmed (see `mutateChange`).
    const located = await this.existingLocation(change);
    const state: State = located ? await this.state(change) : { version: null, exactBinding: false };
    if (state.exactBinding !== (change.action === 'release')) throw new StaleOwnershipPreview('The isolated binding has changed.');
    const preview = previewOf(change, live);
    if (change.action === 'release') {
      preview.spec = undefined;
      preview.limitations = [];
      preview.dependencies = [];
    }
    const snapshot: OwnershipSnapshot = { fingerprint: live.fingerprint, stateVersion: state.version, bundleDigest: null };
    if (change.action === 'adopt' && preview.canConfirm && !located) {
      preview.setupOnConfirm = adoptionSetupNote(change.identity.projectId);
    } else if (change.action === 'adopt' && preview.canConfirm) {
      snapshot.bundleDigest = await this.withTofu(change, async (cwd, tofu) => {
        await tofu(['plan', '-input=false', '-no-color', '-lock-timeout=60s', '-out=adopt.tfplan']);
        verifyAdoptionPlan(JSON.parse(await tofu(['show', '-json', 'adopt.tfplan'])), change.identity);
        const plan = await readFile(join(cwd, 'adopt.tfplan'));
        const { store } = await this.location(change);
        // A preview cancelled meanwhile saves nothing.
        if (signal?.aborted) throw new OwnershipFailure('The preview was cancelled before it finished.');
        // A refused write comes back as a result, not as a rejection: both end as a records failure.
        await store.putImmutable(planKey(change), plan).then(writtenGeneration).catch(recordsFailure);
        return artifactDigest(plan);
      }, signal);
      const planned = await this.state(change);
      if (planned.version !== state.version) {
        // The first time OpenTofu uses a backend prefix it writes an empty state object. That is not a
        // concurrent change (nothing is bound yet): record that version, so `verify` compares against it.
        // Any other difference means someone else changed the isolated state.
        if (state.version !== null || planned.exactBinding) throw new StaleOwnershipPreview('The isolated state changed during planning.');
        snapshot.stateVersion = planned.version;
      }
    }
    return { preview, snapshot };
  }

  verify(change: OwnershipChange, snapshot: OwnershipSnapshot) {
    return this.verifyChange(change, snapshot).catch(shownFailure);
  }

  private async verifyChange(change: OwnershipChange, snapshot: OwnershipSnapshot) {
    const [live, state] = await Promise.all([readCloudRunService(change.identity), this.state(change)]);
    if (!live.identityVerified || live.fingerprint !== snapshot.fingerprint || state.version !== snapshot.stateVersion ||
        state.exactBinding !== (change.action === 'release')) {
      throw new StaleOwnershipPreview('The service or its isolated state changed. Request a new preview.');
    }
    // An adoption previewed without a records bucket has no saved plan: it is planned and checked when confirmed.
    if (change.action === 'adopt' && snapshot.bundleDigest !== null) await this.savedPlan(change, snapshot);
  }

  private async savedPlan(change: OwnershipChange, snapshot: OwnershipSnapshot) {
    const artifact = await readArtifact((await this.location(change)).store, planKey(change)).catch(recordsFailure);
    if (!artifact || artifactDigest(artifact.bytes) !== snapshot.bundleDigest) {
      throw new StaleOwnershipPreview('The approved saved plan is unavailable or has changed.');
    }
    return artifact.bytes;
  }

  mutate(change: OwnershipChange, snapshot: OwnershipSnapshot) {
    return this.mutateChange(change, snapshot).catch(shownFailure);
  }

  private async mutateChange(change: OwnershipChange, snapshot: OwnershipSnapshot) {
    const savedPlan = change.action === 'adopt' && snapshot.bundleDigest !== null ? await this.savedPlan(change, snapshot) : undefined;
    await this.withTofu(change, async (_cwd, tofu) => {
      await this.verifyChange(change, snapshot);
      if (change.action === 'adopt' && snapshot.bundleDigest === null) {
        // Previewed before the project had a records bucket (created for this confirmed takeover by
        // `withTofu`). Plan now and apply only a plan that imports exactly this service and changes nothing.
        await tofu(['plan', '-input=false', '-no-color', '-lock-timeout=60s', '-out=adopt.tfplan']);
        verifyAdoptionPlan(JSON.parse(await tofu(['show', '-json', 'adopt.tfplan'])), change.identity);
        await tofu(['apply', '-input=false', '-no-color', '-lock-timeout=60s', 'adopt.tfplan']);
      } else if (change.action === 'adopt') {
        // `withTofu` wrote the approved plan and its own lock file before `init`.
        verifyAdoptionPlan(JSON.parse(await tofu(['show', '-json', 'adopt.tfplan'])), change.identity);
        await tofu(['apply', '-input=false', '-no-color', '-lock-timeout=60s', 'adopt.tfplan']);
      } else {
        await tofu(['state', 'rm', '-lock-timeout=60s', adoptedServiceAddress]);
      }
    }, undefined, savedPlan);
  }

  inspect(change: OwnershipChange, snapshot: OwnershipSnapshot) {
    return this.inspectChange(change, snapshot).catch(shownFailure);
  }

  private async inspectChange(change: OwnershipChange, snapshot: OwnershipSnapshot): Promise<'complete' | 'unchanged' | 'unknown'> {
    const state = await this.state(change);
    if (state.version === snapshot.stateVersion) return 'unchanged';
    if (state.version && snapshot.stateVersion) {
      const [lineage, serial] = state.version.split('/');
      const [previousLineage, previousSerial] = snapshot.stateVersion.split('/');
      if (lineage !== previousLineage || Number(serial) <= Number(previousSerial)) return 'unknown';
    }
    if (state.version && state.exactBinding === (change.action === 'adopt')) return 'complete';
    return 'unknown';
  }
}

export class FakeResourceAdoptionAdapter implements AdoptionExecutionPort {
  readonly bindings = new Map<string, { revision: number; present: boolean }>();
  /** Live Cloud Run labels by service name (none by default). */
  readonly labels = new Map<string, Record<string, string>>();
  readonly drift = new Set<string>();
  readonly unsupported = new Set<string>();
  readonly uncertain = new Set<string>();

  async plan(change: OwnershipChange) {
    const state = this.bindings.get(statePrefix(change));
    if ((state?.present ?? false) !== (change.action === 'release')) throw new StaleOwnershipPreview('The isolated binding has changed.');
    const live = describeLiveService(change.identity, {
      name: adoptedServiceProviderId(change.identity), uid: 'fake-service', etag: 'initial',
      ingress: 'INGRESS_TRAFFIC_ALL', labels: this.labels.get(change.identity.nativeName),
      template: {
        containers: [{ image: 'fake/image', resources: { limits: {
          cpu: this.unsupported.has(change.identity.nativeName) ? '8' : '1', memory: '512Mi',
        } }, ports: [{ containerPort: 8080 }] }],
        scaling: { minInstanceCount: 0, maxInstanceCount: 10 },
        maxInstanceRequestConcurrency: 80, timeout: '300s',
      },
    }, change.claim);
    return { preview: previewOf(change, change.action === 'adopt' ? live : undefined), snapshot: {
      fingerprint: 'initial', stateVersion: String(this.bindings.get(statePrefix(change))?.revision ?? 0),
      bundleDigest: change.action === 'adopt' ? change.id : null,
    } };
  }

  async verify(change: OwnershipChange, snapshot: OwnershipSnapshot) {
    if (this.drift.has(change.identity.nativeName) ||
        String(this.bindings.get(statePrefix(change))?.revision ?? 0) !== snapshot.stateVersion) {
      throw new StaleOwnershipPreview('The service or its isolated state changed. Request a new preview.');
    }
  }

  async mutate(change: OwnershipChange, snapshot: OwnershipSnapshot) {
    await this.verify(change, snapshot);
    this.bindings.set(statePrefix(change), {
      revision: Number(snapshot.stateVersion) + 1,
      present: change.action === 'adopt',
    });
    if (this.uncertain.has(change.identity.nativeName)) throw new Error('Fake interrupted mutation.');
  }

  async inspect(change: OwnershipChange, snapshot: OwnershipSnapshot) {
    const state = this.bindings.get(statePrefix(change));
    if (String(state?.revision ?? 0) === snapshot.stateVersion) return 'unchanged';
    return state?.present === (change.action === 'adopt') ? 'complete' : 'unknown';
  }
}
