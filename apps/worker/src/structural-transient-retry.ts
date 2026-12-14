import type { TofuPlanView } from '@soldeck/gcp/structural-apply-recovery';

/**
 * A failed OpenTofu command. The message keeps a short, cleaned prefix of the CLI output for
 * the user; `detail` keeps all of it (still cleaned and redacted), so every error OpenTofu
 * reported can be classified, including the `with <resource address>` line of each one.
 */
export class OpenTofuCommandError extends Error {
  constructor(message: string, readonly detail: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'OpenTofuCommandError';
  }
}

/** Google refused to queue a mutation behind one still running on the same resource. Nothing was done. */
const QUEUE_REFUSAL = /\bsync mutate calls cannot be queued\b/i;
const SCHEDULER = /\bgoogle_cloud_scheduler_job\b|\bcloudscheduler\.googleapis\.com\b/i;
/** A concurrency abort (409 ABORTED) or a short outage (503 UNAVAILABLE). */
const ABORTED = /\bError 409\b[\s\S]*\b(?:aborted|concurrent (?:modification|update|request)s?)\b/i;
const UNAVAILABLE = /\bError 503\b|\bUNAVAILABLE\b/;
/** Real conflicts and refusals are never retried, whatever else the error says. */
const NOT_TRANSIENT = /\balready exists\b|\bALREADY_EXISTS\b|\bFAILED_PRECONDITION\b|\bPERMISSION_DENIED\b|\bError 40[0134]\b/i;

function errorBlocks(detail: string) {
  return detail.split(/(?:^|\s)Error: /).map(block => block.trim()).filter(Boolean);
}

/**
 * One OpenTofu error is a transient Cloud Scheduler refusal: "sync mutate calls cannot be queued"
 * (HTTP 409, the previous mutation of the same job has not settled yet), or a 409 ABORTED /
 * 503 UNAVAILABLE answer for a `google_cloud_scheduler_job`.
 */
export function isTransientSchedulerError(block: string): boolean {
  if (NOT_TRANSIENT.test(block)) return false;
  if (QUEUE_REFUSAL.test(block)) return true;
  return SCHEDULER.test(block) && (ABORTED.test(block) || UNAVAILABLE.test(block));
}

function failureDetail(error: unknown) {
  if (error instanceof OpenTofuCommandError) return error.detail;
  return error instanceof Error ? error.message : '';
}

/** Every error a failed apply reported is a transient Cloud Scheduler refusal (and there is at least one). */
export function isTransientSchedulerFailure(error: unknown): boolean {
  const blocks = errorBlocks(failureDetail(error));
  return blocks.length > 0 && blocks.every(isTransientSchedulerError);
}

export function failureMentionsScheduler(error: unknown) {
  return SCHEDULER.test(failureDetail(error));
}

type ResourceChange = NonNullable<TofuPlanView['resource_changes']>[number];

/** Managed resource changes that still do something (not no-op or read). */
export function pendingChanges(plan: TofuPlanView): ResourceChange[] {
  return (plan.resource_changes ?? []).filter(change => change.mode === 'managed' &&
    !change.change.actions.every(action => action === 'no-op' || action === 'read'));
}

function allowedRemainder(approved: readonly string[], remaining: readonly string[]) {
  if (approved.join(',') === remaining.join(',')) return true;
  // A replacement whose delete already happened only has its create left.
  return approved.includes('delete') && approved.includes('create') && remaining.join(',') === 'create';
}

/**
 * Every change a fresh plan still wants is one the operator approved, on the same address with
 * the same action. Anything else means the project moved under us and nothing is retried.
 */
export function remainderWithinApproved(approved: TofuPlanView, remaining: readonly ResourceChange[]) {
  const approvedChanges = new Map(pendingChanges(approved).map(change => [change.address, change.change.actions]));
  return remaining.every(change => {
    const actions = approvedChanges.get(change.address);
    return !!actions && !change.deposed && allowedRemainder(actions, change.change.actions);
  });
}

export const DEFAULT_TRANSIENT_RETRY_DELAYS_MS: readonly number[] = [2_000, 4_000, 6_000, 8_000];

export function sleepWithSignal(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export type TransientRetryOutcome =
  /** A re-read shows the approved change is in effect. */
  | { outcome: 'applied'; attempts: number }
  /** Retries ran out; the final re-read proved exactly what is and is not applied. */
  | { outcome: 'failed'; attempts: number; message: string }
  /** Something other than a transient refusal happened; fall back to the normal verification. */
  | { outcome: 'unknown'; attempts: number; error: unknown };

export interface TransientRetryPort {
  /** A fresh refresh-and-plan of the approved configuration, saved for `applyRemainder`. */
  readRemaining(): Promise<TofuPlanView>;
  /** Applies the plan the last `readRemaining` saved. */
  applyRemainder(): Promise<void>;
  sleep(ms: number): Promise<void>;
  /** Human label for a resource change, e.g. "delete Scheduler job nightly". */
  describe(change: ResourceChange): string;
}

/**
 * After an apply failed only on transient Cloud Scheduler refusals: wait, re-read, and send the
 * remaining approved changes again, a bounded number of times. Before every retry the live state
 * is re-read (a refresh plan); when nothing remains the change is already in effect and nothing
 * is sent again. When retries run out, a last re-read says what was applied, for the message.
 */
export async function retryTransientApply(
  approved: TofuPlanView, firstError: unknown, delays: readonly number[], port: TransientRetryPort,
): Promise<TransientRetryOutcome> {
  let attempts = 1;
  let lastError = firstError;
  const busy = failureMentionsScheduler(firstError) ? 'Cloud Scheduler was busy' : 'Google Cloud was busy';
  const reread = async (): Promise<ResourceChange[] | null> => {
    const remaining = pendingChanges(await port.readRemaining());
    return remainderWithinApproved(approved, remaining) ? remaining : null;
  };
  try {
    for (const delay of delays) {
      await port.sleep(delay);
      const remaining = await reread();
      if (!remaining) return { outcome: 'unknown', attempts, error: lastError };
      if (!remaining.length) return { outcome: 'applied', attempts };
      attempts += 1;
      try {
        await port.applyRemainder();
        return { outcome: 'applied', attempts };
      } catch (error) {
        if (!isTransientSchedulerFailure(error)) return { outcome: 'unknown', attempts, error };
        lastError = error;
      }
    }
    const remaining = await reread();
    if (!remaining) return { outcome: 'unknown', attempts, error: lastError };
    if (!remaining.length) return { outcome: 'applied', attempts };
    const remainingAddresses = new Set(remaining.map(change => change.address));
    const done = pendingChanges(approved).filter(change => !remainingAddresses.has(change.address));
    const tried = `after ${attempts} attempts`;
    const message = done.length === 0
      ? `${busy} and refused the change ${tried}. Nothing was changed in Google Cloud, so nothing is half-applied. Retry the change.`
      : `${busy} and refused part of the change ${tried}. Applied: ${done.map(port.describe).join('; ')}. ` +
        `Not applied yet: ${remaining.map(port.describe).join('; ')}. ` +
        'Retry the change to finish it; what was already applied is not repeated.';
    return { outcome: 'failed', attempts, message };
  } catch (error) {
    return { outcome: 'unknown', attempts, error: lastError ?? error };
  }
}
