import type { Pool } from 'pg';
import {
  StateLocationError, decideStateLocation, type StateBucketSource,
} from '@soldeck/core';
import { findStateRowFor, tryRecordStateBucket, tryRecordStateBucketError } from '@soldeck/db';
import { stateBucketCreatedNote } from './gcp-state-bucket';
import type { StructuralArtifactStore } from '@soldeck/gcp/structural-artifact-store';

export interface StateTarget {
  organizationId: string;
  projectId: string;
  cloudTargetId?: string | null;
}

/** Where one target's OpenTofu state, locks, saved plans and IAM ledger live. */
export interface StateLocation {
  bucket: string;
  source: StateBucketSource;
  store: StructuralArtifactStore;
  /**
   * Set only on the call that created the bucket: one plain sentence the operation must show
   * ("Soldeck created the bucket ... It is private.").
   */
  createdNote?: string;
}

export interface ResolveStateOptions {
  /**
   * False: find the bucket without changing anything in Google Cloud. A missing bucket ends in
   * `RecordsBucketMissingError` instead of being created. Used by previews that wait for approval.
   * Missing means true.
   */
  create?: boolean;
}

/**
 * The project has no records bucket yet and the caller may not create it (a preview waiting for
 * approval). `bucket` is the name Soldeck tries first.
 */
export class RecordsBucketMissingError extends Error {
  constructor(readonly projectId: string, readonly bucket: string) {
    super(`Soldeck has no records bucket in ${projectId} yet.`);
    this.name = 'RecordsBucketMissingError';
  }
}

/** One resolver serves every connected project; each call resolves the target's own bucket. */
export type StateLocationResolver = (target: StateTarget, options?: ResolveStateOptions) => Promise<StateLocation>;

/** A single fixed bucket and store (tests and one-off tools). */
export function fixedStateLocation(bucket: string, store: StructuralArtifactStore): StateLocationResolver {
  if (!bucket.trim()) throw new Error('Configure a GCS state bucket for OpenTofu.');
  return async () => ({ bucket, source: 'legacy', store });
}

export interface StateLocationResolverOptions {
  pool: Pool;
  /**
   * Creates or reuses the bucket inside the project, as the signed-in Google account. Omitted: this
   * resolver never creates a bucket. Only reached from a change the user started (see below).
   */
  ensureBucket?: (target: { projectId: string; region: string }, options?: { readOnly?: boolean }) =>
    Promise<{ bucket: string; created?: boolean } | null>;
  storeFor: (bucket: string) => StructuralArtifactStore;
  /** How long a write of the location waits for the project row before it is put off (default 2 s). */
  recordLockTimeoutMs?: number;
  /** How often a put-off write is tried again (default 2 s). */
  recordRetryMs?: number;
}

/**
 * The worker's shared resolver. The rule (see `decideStateLocation`): a recorded location always
 * wins; otherwise the bucket inside the project is created lazily (or reused) and recorded as `project`,
 * also while `SOLDECK_STATE_BUCKET` is set (only targets recorded as `legacy` by the startup
 * backfill use that shared bucket). It never creates a bucket for a target that has a recorded
 * location, and never for a disconnected target. A creation failure is recorded on the target for the UI.
 * Callers are the paths of a change the user asked for (plan, apply, adoption, state move); connecting
 * a project and background jobs never call it, so connecting changes nothing in the project.
 * A preview that waits for approval, a claim check and a teardown preview pass `create: false`:
 * they reuse a bucket that is already there and never create one (`RecordsBucketMissingError`).
 *
 * Recording the location never waits for the change that asked for it. That change may keep the
 * project row locked until it finishes (`FOR SHARE OF ct` in the adoption, deployment and operation
 * workers; the structural and teardown workers hold it only while they claim their work and record
 * its outcome), and it is waiting for this resolver, so an UPDATE that waited
 * for the row would hang the first change in every project forever (found live). When
 * the row is locked, the bucket is used at once, remembered here, and written as soon as the row
 * is free.
 */
export function createStateLocationResolver(options: StateLocationResolverOptions): StateLocationResolver {
  const stores = new Map<string, StructuralArtifactStore>();
  const inflight = new Map<string, Promise<StateLocation>>();
  const lockTimeoutMs = options.recordLockTimeoutMs ?? 2_000;
  const retryMs = options.recordRetryMs ?? 2_000;
  /** Buckets in use whose location is not written yet (the project row was locked), by cloud target id. */
  const unrecorded = new Map<string, { organizationId: string; bucket: string; grantedAtMs: number }>();

  /** Writes a put-off location once the project row is free. Never throws. */
  async function recordLater(targetId: string): Promise<void> {
    const waiting = unrecorded.get(targetId);
    if (!waiting) return;
    try {
      const recorded = await tryRecordStateBucket(options.pool, waiting.organizationId, targetId, waiting.bucket, 'project', lockTimeoutMs);
      if (recorded) {
        if (unrecorded.get(targetId) === waiting) unrecorded.delete(targetId);
        return;
      }
    } catch (error) {
      console.warn(`Soldeck could not record the state bucket of a project yet: ${error instanceof Error ? error.message : 'unknown error'}`);
    }
    const timer = setTimeout(() => { void recordLater(targetId); }, retryMs);
    timer.unref?.();
  }
  /** `grantedAtMs`: when the project bucket was created or its access granted, so the store can ride out IAM propagation. */
  const located = (bucket: string, source: StateBucketSource, grantedAtMs?: number | null, createdNote?: string): StateLocation => {
    let store = stores.get(bucket);
    if (!store) {
      store = options.storeFor(bucket);
      stores.set(bucket, store);
    }
    if (source === 'project' && grantedAtMs) store.expectAccessPropagation?.(grantedAtMs);
    return { bucket, source, store, ...(createdNote ? { createdNote } : {}) };
  };

  async function resolve(target: StateTarget, create: boolean): Promise<StateLocation> {
    const row = await findStateRowFor(options.pool, target);
    if (!row) throw new StateLocationError('failed', `Project ${target.projectId} is not connected to Soldeck.`);
    const decision = decideStateLocation(row);
    if (decision.kind === 'recorded') {
      unrecorded.delete(row.id);
      return located(decision.bucket, decision.source, row.ensuredAtMs);
    }
    const waiting = unrecorded.get(row.id);
    if (waiting) return located(waiting.bucket, 'project', waiting.grantedAtMs);
    if (row.disconnected) {
      throw new StateLocationError('failed', 'This project is disconnected. Connect it again so Soldeck can create its state bucket.');
    }
    if (!options.ensureBucket) throw new StateLocationError('failed', 'This worker cannot create state buckets.');
    try {
      // Read-only: reuse a bucket that is already there, never create or change one.
      const found = await options.ensureBucket({ projectId: row.projectId, region: row.region }, create ? undefined : { readOnly: true });
      if (!found) throw new RecordsBucketMissingError(row.projectId, `${row.projectId}-soldeck-state`);
      const { bucket, created } = found;
      const grantedAtMs = Date.now();
      const note = created ? stateBucketCreatedNote(bucket, row.projectId) : undefined;
      if (note) console.log(note);
      const recorded = await tryRecordStateBucket(options.pool, row.organizationId, row.id, bucket, 'project', lockTimeoutMs);
      if (recorded) return located(recorded.bucket, recorded.source, grantedAtMs, recorded.bucket === bucket ? note : undefined);
      // The change that asked holds the project row. Use the bucket now; write the location when the row is free.
      unrecorded.set(row.id, { organizationId: row.organizationId, bucket, grantedAtMs });
      const timer = setTimeout(() => { void recordLater(row.id); }, retryMs);
      timer.unref?.();
      return located(bucket, 'project', grantedAtMs, note);
    } catch (error) {
      if (error instanceof RecordsBucketMissingError) throw error;
      const failure = error instanceof StateLocationError ? error
        : new StateLocationError('failed', `Soldeck could not create this project's state bucket.${
          error instanceof Error && error.message ? ` ${error.message}` : ''}`, { cause: error });
      await tryRecordStateBucketError(options.pool, row.organizationId, row.id,
        { code: failure.code, message: failure.message }, lockTimeoutMs).catch(() => {});
      throw new StateLocationError(failure.code, `This project's state bucket is not created yet. ${failure.message}`, { cause: error });
    }
  }

  return (target, resolveOptions) => {
    const create = resolveOptions?.create !== false;
    const key = `${target.organizationId}/${target.cloudTargetId ?? ''}/${target.projectId}/${create ? 'create' : 'find'}`;
    const pending = inflight.get(key);
    if (pending) return pending;
    const next = resolve(target, create).finally(() => inflight.delete(key));
    inflight.set(key, next);
    return next;
  };
}
