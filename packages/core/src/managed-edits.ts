/**
 * Editing a Managed Job or Bucket in place: which changes are risky, the statement a user confirms
 * for each, and whether an edit changes anything at all. The workspace resource form and the
 * server share these rules, so the form asks for exactly the confirmations the server requires.
 *
 * A risk applies when the change is risky compared with the stored spec or with the last applied
 * spec (a failed edit can leave them different; the cloud still holds the applied one).
 */
import type { BucketSpec, JobSpec } from './managed-extras';
import { ConfirmationRequiredError } from './managed-resources';

export const EDIT_RISKS = [
  'disable_public_access_prevention',
  'disable_versioning',
  'lifecycle_deletes_objects',
  'lifecycle_deletes_noncurrent_versions',
  'remove_schedule',
] as const;
export type EditRisk = typeof EDIT_RISKS[number];

/** What the user confirms. One plain sentence each; the UI shows it next to the checkbox. */
export const EDIT_RISK_STATEMENTS: Record<EditRisk, string> = {
  disable_public_access_prevention:
    'Objects in this bucket can be made public: anyone with access to the bucket can grant read access to the internet.',
  disable_versioning:
    'New overwrites and deletions are permanent: Cloud Storage stops keeping noncurrent versions of objects.',
  lifecycle_deletes_objects:
    'Cloud Storage permanently deletes objects older than the new limit, including ones already in the bucket.',
  lifecycle_deletes_noncurrent_versions:
    'Cloud Storage permanently deletes noncurrent versions beyond the new limit, including ones already kept.',
  remove_schedule:
    'This Job stops running on its schedule: Soldeck deletes its Cloud Scheduler trigger.',
};

type Previous<T> = Partial<T> | null | undefined;

function presentSpecs<T>(previous: readonly Previous<T>[]): Partial<T>[] {
  return previous.filter((spec): spec is Partial<T> => Boolean(spec) && typeof spec === 'object');
}

function tightens(next: number | undefined, before: unknown): boolean {
  return next !== undefined && (typeof before !== 'number' || next < before);
}

/**
 * Risky changes in a Bucket edit. With no previous spec (a new Bucket) only turning off public
 * access prevention counts: a new bucket has no objects to delete or versions to lose.
 */
export function bucketEditRisks(next: BucketSpec, previous: readonly Previous<BucketSpec>[]): EditRisk[] {
  const specs = presentSpecs(previous);
  const risks = new Set<EditRisk>();
  const wasEnforced = specs.length === 0 || specs.some(spec => spec.publicAccessPrevention !== 'inherited');
  if (next.publicAccessPrevention === 'inherited' && wasEnforced) risks.add('disable_public_access_prevention');
  for (const spec of specs) {
    if (spec.versioning === true && next.versioning !== true) risks.add('disable_versioning');
    if (tightens(next.lifecycle?.deleteAfterDays, spec.lifecycle?.deleteAfterDays)) risks.add('lifecycle_deletes_objects');
    if (tightens(next.lifecycle?.noncurrentVersionsToKeep, spec.lifecycle?.noncurrentVersionsToKeep)) {
      risks.add('lifecycle_deletes_noncurrent_versions');
    }
  }
  return EDIT_RISKS.filter(risk => risks.has(risk));
}

/** Risky changes in a Job edit: removing its schedule. */
export function jobEditRisks(next: JobSpec, previous: readonly Previous<JobSpec>[]): EditRisk[] {
  const removesSchedule = !next.schedule && presentSpecs(previous).some(spec => typeof spec.schedule === 'string' && spec.schedule !== '');
  return removesSchedule ? ['remove_schedule'] : [];
}

/** `confirmedRisks` of a request body: a list of risk ids. Unknown ids are refused. */
export function parseConfirmedRisks(input: unknown): Set<EditRisk> {
  if (input === undefined || input === null) return new Set();
  if (!Array.isArray(input) || input.some(item => !EDIT_RISKS.includes(item as EditRisk))) {
    throw new ConfirmationRequiredError('Confirmed risks must be a list of known risk ids.');
  }
  return new Set(input as EditRisk[]);
}

/** A risky edit that was sent without its confirmations. The API returns the missing risk ids. */
export class EditConfirmationRequiredError extends ConfirmationRequiredError {
  constructor(readonly risks: EditRisk[]) {
    super(`Confirm before saving: ${risks.map(risk => EDIT_RISK_STATEMENTS[risk]).join(' ')}`);
    this.name = 'EditConfirmationRequiredError';
  }
}

/** Server-side guard for a risky edit: every risk must be in `confirmed`, whoever asks. */
export function assertEditRisksConfirmed(risks: readonly EditRisk[], confirmed: ReadonlySet<EditRisk>): void {
  const missing = risks.filter(risk => !confirmed.has(risk));
  if (missing.length) throw new EditConfirmationRequiredError(missing);
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => [key, canonical(item)]));
  }
  return value;
}

/** Whether two specs are the same configuration: key order and `undefined` fields do not matter. */
export function sameManagedSpec(a: unknown, b: unknown): boolean {
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
}
