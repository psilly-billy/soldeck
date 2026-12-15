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

/** Google's answer to a request it refused for certain: an invalid value (400) or no permission or API (403). */
const DEFINITIVE_REFUSAL = /\bgoogleapi: Error (?:400|403)\b/;
/**
 * The provider's words for the write request itself: "Error creating Job: googleapi: Error 400: …",
 * "Error updating …", "Error deleting …", "Error setting IAM policy for …", Cloud SQL's "Error,
 * failed to create instance …". Google's answer then is the answer to that request, so a refusal
 * there means the request made nothing.
 */
const ON_THE_REQUEST = /\b(?:Error (?:creating|updating|patching|deleting|setting IAM policy for)|Error, failed to (?:create|update|patch|delete))\b[\s\S]*?\bgoogleapi: Error \d{3}\b/;
/**
 * The provider's words for a step after Google accepted the request, or for a read: waiting for its
 * operation ("Error waiting to create Job: error while retrieving operation: googleapi: Error 429"),
 * reading the resource back ("Error when reading or editing Job", "Error reading …"), or reading an
 * IAM policy before writing it. Google may hold the resource then while OpenTofu's records do not
 * (the provider forgets an id whose operation it could not follow), so such a failure is never
 * taken as "made nothing": it is verified as an interrupted apply.
 */
const AFTER_THE_REQUEST = /\bError waiting\b|\bretrieving operation\b|\bwaiting for\b|\bwhen reading\b|\bError reading\b|\bError retrieving\b/i;

/**
 * Every error a failed apply reported is a refusal Google answered for certain to the write request
 * itself (HTTP 400 or 403, such as "The provided schedule or timezone are invalid", or a rate limit,
 * see `isRateLimited`): the refused request made nothing. Never an error while waiting for or reading
 * back a request Google accepted, a conflict (409, where the resource may exist already), a timeout
 * or an outage.
 */
export function isDefinitiveRefusal(error: unknown): boolean {
  const blocks = errorBlocks(failureDetail(error));
  return blocks.length > 0 && blocks.every(block => ON_THE_REQUEST.test(block) && !AFTER_THE_REQUEST.test(block) &&
    (DEFINITIVE_REFUSAL.test(block) || isRateLimited(block)) && !isTransientSchedulerError(block));
}

/**
 * Google's answer when a quota or rate limit stopped a request: HTTP 429, or HTTP 403 with the reason
 * `rateLimitExceeded` or `userRateLimitExceeded` (Cloud Storage and other older APIs; the provider
 * prints it as "googleapi: Error 403: <message>, rateLimitExceeded"). The provider retries these
 * itself; one still reported after its retries made nothing. A rate limit passes by itself within
 * minutes; a quota that is full (`isQuotaFull`) does not.
 */
const RATE_LIMIT_REASON = /\b(?:rateLimitExceeded|userRateLimitExceeded|RATE_LIMIT_EXCEEDED|RESOURCE_EXHAUSTED)\b/;
function isRateLimited(block: string): boolean {
  return /\bgoogleapi: Error 429\b/.test(block) || (/\bgoogleapi: Error 403\b/.test(block) && RATE_LIMIT_REASON.test(block));
}

/**
 * A quota that is full and does not empty with time, answered like a rate limit: IAM's "Maximum
 * number of service accounts on project reached." (HTTP 429, rateLimitExceeded), or a limit or quota
 * Google says is reached.
 */
const QUOTA_FULL = /\bmaximum number of\b|\b(?:limit|quota)\b[^.]{0,80}?\breached\b/i;
const isQuotaFull = (block: string) => isRateLimited(block) && QUOTA_FULL.test(block);

/** Google's own words for one refusal, and the address OpenTofu names with it. */
function refusalOf(block: string) {
  const reason = /\bgoogleapi: Error \d{3}: (.*?)(?: with [\w.]+(?:\["[^"]*"\])?(?:,|$)|$)/.exec(block)?.[1]?.trim() ?? '';
  const address = / with ([\w.]+(?:\["[^"]*"\])?)(?:,|$)/.exec(block)?.[1];
  return { reason: reason.length > 300 ? `${reason.slice(0, 297)}...` : reason, address };
}

/**
 * Soldeck's plain sentence for a known refusal (an API that is off, a missing permission, an
 * organization policy), which `mapTofuCommandError` put before "OpenTofu apply failed: …" on the
 * error's message. Empty when there is none.
 */
function plainExplanation(error: unknown): string {
  if (!(error instanceof OpenTofuCommandError)) return '';
  return /^([\s\S]*?)\s*OpenTofu \w+ failed: /.exec(error.message)?.[1]?.trim() ?? '';
}

export interface RefusedApplyPort {
  /** A fresh refresh-and-plan of the approved configuration. */
  readRemaining(): Promise<TofuPlanView>;
  /** Human label for a resource change, e.g. "create Scheduler job nightly". */
  describe(change: ResourceChange): string;
  /** True when the change deletes the resource (the advice is then to delete it again, not to save it). */
  deleting?: boolean;
}

/**
 * After an apply that Google refused for certain (`isDefinitiveRefusal`): one fresh plan says what
 * was applied before the refusal and what was not. When everything still wanted is part of the
 * approved change (same address, same action), OpenTofu recorded each part it made and nothing
 * else was made, so this is an ordinary failure: the message says why (Soldeck's plain sentence for
 * a known refusal, else Google's words), what was applied and what was not. Anything else
 * (something moved, the plan cannot be read, nothing is left) is `unknown`, and the apply is
 * verified as an interrupted one.
 */
export async function explainRefusedApply(approved: TofuPlanView, error: unknown, port: RefusedApplyPort): Promise<TransientRetryOutcome> {
  try {
    const remaining = pendingChanges(await port.readRemaining());
    if (!remaining.length || !remainderWithinApproved(approved, remaining)) return { outcome: 'unknown', attempts: 1, error };
    const remainingAddresses = new Set(remaining.map(change => change.address));
    const done = pendingChanges(approved).filter(change => !remainingAddresses.has(change.address));
    const blocks = errorBlocks(failureDetail(error));
    const limited = blocks.map(isRateLimited);
    const full = blocks.map(isQuotaFull);
    // Soldeck's plain sentence replaces Google's words for a refusal; a rate limit keeps its own sentence.
    const plain = limited.some(Boolean) ? '' : plainExplanation(error);
    const said = blocks.map(refusalOf).map(({ reason, address }, index) => {
      const change = remaining.find(item => item.address === address);
      const what = change ? ` ${port.describe(change).replace(/^(\w+) /, 'to $1 ')}` : '';
      if (full[index]) return `A Google Cloud quota is full, so Google Cloud refused${what}: ${reason || 'see the details below.'}`;
      if (limited[index]) return `Google Cloud asked Soldeck to slow down (a rate limit) when it tried${what}: ${reason || 'see the details below.'}`;
      return plain ? `Google Cloud refused${what}.` : `Google Cloud refused${what}: ${reason || 'see the details below.'}`;
    });
    const sentences = [...new Set(said)].map(sentence => /[.!?]$/.test(sentence) ? sentence : `${sentence}.`);
    const lead = [...sentences, ...plain ? [/[.!?]$/.test(plain) ? plain : `${plain}.`] : []].join(' ');
    const again = port.deleting ? 'delete it again' : 'save the change again';
    // A rate limit passes by itself: wait, then try again. A full quota needs room first, a refusal a fix.
    const steps = [
      ...full.some(Boolean) ? ['Delete what you no longer need of that kind, or ask Google Cloud for a higher quota (IAM & Admin, Quotas)'] : [],
      ...limited.some(rate => !rate) ? ['Fix what Google Cloud refused'] : [],
      ...limited.some((rate, index) => rate && !full[index]) ? ['wait a minute'] : [],
    ];
    const next = `${[...steps, `then ${again}`].join(', ').replace(/^\w/, letter => letter.toUpperCase())}`;
    const message = done.length === 0
      ? `${lead} Nothing was changed in Google Cloud, so nothing is half-applied. ${next}.`
      : `${lead} Applied: ${done.map(port.describe).join('; ')}. Not applied: ${remaining.map(port.describe).join('; ')}. ` +
        `${next}. What was already applied stays applied and is not done again.`;
    return { outcome: 'failed', attempts: 1, message };
  } catch {
    return { outcome: 'unknown', attempts: 1, error };
  }
}
