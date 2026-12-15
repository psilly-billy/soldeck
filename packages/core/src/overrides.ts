/**
 * Overridable warnings.
 *
 * Soldeck adds no restrictions on top of Google Cloud. A safety check that is not a GCP permission
 * and not a data-integrity guard never refuses outright: the server answers HTTP 409 with
 * `code: confirmation_required` and the list of warnings, and the same request succeeds once it
 * carries `confirmOverrides: [<code>, ...]` naming every warning the user accepted.
 *
 * Nothing destructive happens by accident (the flag must be explicit, per warning), and an
 * informed override is never refused. Data-integrity guards (OpenTofu state locks, one operation
 * at a time per resource) are NOT warnings and stay hard refusals.
 */

/** `code` of every "are you sure?" answer, in API bodies and on the error class. */
export const CONFIRMATION_REQUIRED_CODE = 'confirmation_required';
/** Request body field that carries the accepted warning codes. */
export const CONFIRM_OVERRIDES_FIELD = 'confirmOverrides';

/** The warnings Soldeck knows. Add a code here before using it, so UI copy and tests stay in one list. */
export const OVERRIDE_CODES = [
  /** The resource is part of Soldeck itself (operator-era accounts, webhook receiver, image repository, labelled resources). */
  'system_resource',
  /** The bucket holds Soldeck's own records of what it created in a project. */
  'state_bucket',
  /** The API is used by something running in the project (or by Soldeck). */
  'api_in_use',
  /** This database was copied from another Soldeck install that may still be running. */
  'copied_database',
  /** The Environment is marked protected. */
  'protected_environment',
  /** Granting or removing a basic role (Owner, Editor). */
  'basic_role',
  /**
   * Granting a role that lets the member raise their own access: change who has access (and so make
   * themselves Owner) or act as a service account (packages/core/src/iam-escalation-roles.ts).
   */
  'privilege_escalation',
  /** The change affects the signed-in account's own access. */
  'own_access',
  /** Deleting or changing something that still has dependants (bound workloads, attached resources). */
  'in_use',
  /**
   * Deleting a bucket together with every object in it (or that may be in it, when Soldeck could
   * not list them). Its own code, so "something else uses this" (`in_use`) and "this deletes the
   * files in it" are confirmed separately.
   */
  'not_empty',
  /** Skipping a recommended safety step (for example a final backup). */
  'skip_safety_step',
  /** Removing access from, or changing, a Google-managed service agent. */
  'google_service_agent',
  /**
   * Deleting something from Google Cloud for good, on a request that carries no other explicit
   * confirmation (a typed name). The page's own "Delete?" dialog sends it; a bare request is asked.
   */
  'permanent_delete',
  /** Deleting, or changing the traffic or domains of, a resource found in the project that Soldeck did not create (an External Resource). */
  'not_created_by_soldeck',
  /** Giving access to everyone (`allUsers`, `allAuthenticatedUsers`) or to a whole domain. */
  'public_access',
  /**
   * Giving access to an identity that is not a Google account: workload or workforce identity
   * federation (`principal://`, `principalSet://`) or a Kubernetes service account of a GKE cluster.
   */
  'external_identity',
  /** Deleting the only Environment of a connected project (its page then offers to create a new empty one). */
  'only_environment',
  /** Turning off "Review changes to resources before they are applied": changes then apply as soon as their preview is ready. */
  'review_changes_off',
  /**
   * In an environment that reviews its changes, something that takes effect as soon as it is sent and
   * is not held for review (a new Secret value written to Secret Manager).
   */
  'runs_before_review',
  /**
   * A change whose estimated fixed charges rise by more than the install's amount (Settings), or that
   * lets a database's storage grow with no limit (packages/core/src/cost-confirmation.ts). Asked in
   * every environment, also when changes do not wait for review.
   */
  'high_cost',
  /**
   * A deploy of a ghcr.io or quay.io image that creates Soldeck's Artifact Registry remote repository for
   * that registry in the project and region (docs/adr/0020-pull-public-registries-through-a-remote-repository.md).
   */
  'pull_through_repository',
] as const;
export type OverrideCode = (typeof OVERRIDE_CODES)[number];

export interface OverridableWarning {
  code: OverrideCode;
  /** One or two plain sentences: what could go wrong. Shown as is in the confirmation dialog. */
  message: string;
}

export interface ConfirmationRequiredBody {
  error: string;
  code: typeof CONFIRMATION_REQUIRED_CODE;
  warnings: OverridableWarning[];
}

/** Thrown by any server path whose warnings were not all accepted. Route error mappers answer it with HTTP 409. */
export class OverrideRequiredError extends Error {
  readonly status = 409;
  readonly code = CONFIRMATION_REQUIRED_CODE;

  constructor(readonly warnings: readonly OverridableWarning[]) {
    super(warnings.length === 1
      ? `${warnings[0]!.message} Confirm to continue.`
      : `Confirm ${warnings.length} warnings to continue: ${warnings.map(warning => warning.message).join(' ')}`);
    this.name = 'OverrideRequiredError';
  }

  toBody(): ConfirmationRequiredBody {
    return { error: this.message, code: CONFIRMATION_REQUIRED_CODE, warnings: [...this.warnings] };
  }
}

export function isOverrideRequiredError(error: unknown): error is OverrideRequiredError {
  return error instanceof OverrideRequiredError ||
    (typeof error === 'object' && error !== null && (error as { code?: unknown }).code === CONFIRMATION_REQUIRED_CODE &&
      Array.isArray((error as { warnings?: unknown }).warnings));
}

const KNOWN_CODES: ReadonlySet<string> = new Set(OVERRIDE_CODES);

/**
 * Reads `confirmOverrides` from a request body (or the value itself). Unknown codes and non-strings
 * are ignored, so a stale client can never confirm something the server did not ask about.
 */
export function parseConfirmOverrides(input: unknown): ReadonlySet<OverrideCode> {
  const raw = Array.isArray(input)
    ? input
    : input && typeof input === 'object' && !Array.isArray(input)
      ? (input as Record<string, unknown>)[CONFIRM_OVERRIDES_FIELD]
      : undefined;
  const accepted = new Set<OverrideCode>();
  if (!Array.isArray(raw)) return accepted;
  for (const entry of raw) {
    if (typeof entry === 'string' && KNOWN_CODES.has(entry)) accepted.add(entry as OverrideCode);
  }
  return accepted;
}

/**
 * Splits `confirmOverrides` off a request body. `body` is the input without the field, so strict
 * field validators need no change; `confirmed` goes to `requireOverrides(confirmed, warnings)`. A
 * body that is not an object is returned as is with nothing confirmed.
 *
 *   const { body, confirmed } = splitConfirmOverrides(await readJsonBody(request));
 */
export function splitConfirmOverrides<T>(input: T): { body: T; confirmed: ReadonlySet<OverrideCode> } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { body: input, confirmed: new Set() };
  const { [CONFIRM_OVERRIDES_FIELD]: _confirmed, ...rest } = input as Record<string, unknown>;
  return { body: rest as T, confirmed: parseConfirmOverrides(input) };
}

/**
 * The one gate: throws `OverrideRequiredError` listing every warning not yet accepted.
 * Collect all warnings for the action first and call this once, so the user confirms once.
 * Returns the accepted warnings that applied (record them in the audit entry).
 */
export function requireOverrides(
  confirmed: ReadonlySet<string> | readonly string[] | undefined,
  warnings: readonly (OverridableWarning | null | undefined | false)[],
): OverridableWarning[] {
  const accepted = confirmed instanceof Set ? confirmed : new Set(confirmed ?? []);
  const applicable = warnings.filter((warning): warning is OverridableWarning => Boolean(warning));
  // One entry per code is enough to confirm: keep the first message of each.
  const pending = applicable.filter(warning => !accepted.has(warning.code));
  if (pending.length) throw new OverrideRequiredError(pending);
  return applicable;
}
