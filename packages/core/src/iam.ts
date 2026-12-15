import { isUuid } from './applications';
import type { SystemResource } from './system-resources';
import { ACCESS_PRESETS, isAccessPresetId, type AccessPresetId } from './access-presets';

export type ApiState = 'enabled' | 'disabled' | 'unknown';
export interface IamIssue { code: string; message: string }
export interface IamSection<T> {
  status: 'available' | 'unavailable';
  data: T | null;
  stale: boolean;
  observedAt: string | null;
  error?: IamIssue;
}
export interface IamCondition { expression: string; title: string; description?: string; location?: string }
export interface ProjectIamBinding { role: string; members: string[]; condition?: IamCondition }
export interface ProjectIamPolicy {
  version?: number;
  etag: string;
  bindings: ProjectIamBinding[];
  auditConfigs?: unknown[];
}
export interface ProjectServiceAccount {
  name?: string;
  email: string;
  uniqueId: string;
  displayName?: string;
  disabled?: boolean;
  description?: string;
}
/**
 * The project's Access page data: Google IAM as the signed-in Google account reads it. Soldeck adds
 * no restriction of its own; a change that Google refuses comes back as Google's reason.
 */
export interface CloudTargetIam {
  cloudTargetId: string;
  projectId: string;
  /**
   * Soldeck's own service accounts seen in this project (lower-case emails, no `serviceAccount:`
   * prefix), for the "Part of Soldeck" badge. Changing them asks for confirmation first.
   */
  systemServiceAccounts?: Array<{ email: string } & SystemResource>;
  /** True while the project is not connected and healthy. */
  onboardingRequired: boolean;
  apis: IamSection<Record<string, ApiState>>;
  policy: IamSection<ProjectIamPolicy>;
  serviceAccounts: IamSection<ProjectServiceAccount[]>;
  viewer: { directBindings: ProjectIamBinding[]; caveat: string };
  protectedEnvironments: { id: string; name: string }[];
  warnings: IamIssue[];
  observedAt: string | null;
  attemptedAt: string | null;
  nextCheckAt: string | null;
  /** True while a check is reading Google IAM. */
  checking?: boolean;
}
export interface IamMutationGuard {
  requestId: string;
  /**
   * Optional: the names of every current Protected Environment of the project, typed by the user.
   * When they match exactly they count as confirming the `protected_environment` warning.
   */
  protectedEnvironmentConfirmations: { environmentId: string; confirmationText: string }[];
}
export interface IamBindingRequest extends IamMutationGuard {
  action: 'grant' | 'revoke';
  member: string;
  role: string;
  expectedEtag: string;
  confirmation: { member: string; role: string };
}
export interface IamServiceAccountCreateRequest extends IamMutationGuard {
  accountId: string;
  displayName: string;
  confirmation: { accountId: string };
}
export interface IamServiceAccountStateRequest extends IamMutationGuard {
  action: 'disable' | 'enable';
  expectedUniqueId: string;
  confirmation: { email: string };
}
/**
 * People-first access change for one member: give them a preset (granting missing preset roles and
 * revoking preset roles the new preset lacks) or remove them (revoking all unconditional roles).
 * `confirmation` repeats the exact role diff the user saw; the server recomputes it from the
 * etag-checked policy and refuses the change when they differ.
 */
export interface IamMemberAccessRequest extends IamMutationGuard {
  action: 'set_preset' | 'remove';
  member: string;
  preset?: AccessPresetId;
  expectedEtag: string;
  confirmation: { member: string; preset?: AccessPresetId; grant: string[]; revoke: string[] };
}
export interface IamMutationResult {
  status: 'succeeded' | 'no_change';
  correlationId: string;
  policy?: ProjectIamPolicy;
  serviceAccount?: ProjectServiceAccount;
  /** Member access changes only: roles newly bound by this request. */
  grantedRoles?: string[];
  /** Member access changes only: roles removed from the member by this request. */
  revokedRoles?: string[];
}
export interface IamApiError {
  code: string;
  error: string;
  correlationId?: string;
  retryAfterSeconds?: number;
  /** A refused request body: each problem, and what every field of the body must be. */
  problems?: string[];
  expected?: Record<string, string>;
}
export interface IamPort {
  readApiStates(projectId: string, services: readonly string[], signal?: AbortSignal): Promise<Record<string, ApiState>>;
  getProjectPolicy(projectId: string, signal?: AbortSignal): Promise<ProjectIamPolicy>;
  setProjectPolicy(projectId: string, policy: ProjectIamPolicy, signal?: AbortSignal): Promise<ProjectIamPolicy>;
  listServiceAccounts(projectId: string, signal?: AbortSignal): Promise<ProjectServiceAccount[]>;
  getServiceAccount(projectId: string, email: string, signal?: AbortSignal): Promise<ProjectServiceAccount>;
  createServiceAccount(projectId: string, input: Pick<IamServiceAccountCreateRequest, 'accountId' | 'displayName'>,
    signal?: AbortSignal): Promise<ProjectServiceAccount>;
  setServiceAccountState(projectId: string, uniqueId: string, action: 'disable' | 'enable', signal?: AbortSignal): Promise<void>;
}
export class IamError extends Error {
  constructor(readonly code: string, message: string, readonly status = 400,
    readonly details: {
      correlationId?: string; retryAfterSeconds?: number;
      /** `invalid_request` for a body: each problem found, and what every field must be. */
      problems?: string[]; expected?: Record<string, string>;
    } = {}) {
    super(message);
    this.name = 'IamError';
  }
}

const projectIdPattern = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const predefinedRole = /^roles\/[A-Za-z][A-Za-z0-9.]*$/;
const customRole = /^projects\/[a-z][a-z0-9-]{4,28}[a-z0-9]\/roles\/[A-Za-z0-9_.]{3,64}$/;
const googleServiceAgentPattern = /^service-\d+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.iam\.gserviceaccount\.com$/;
const googleSystemAgentPattern = /^\d+@(?:cloudservices|cloudbuild)\.gserviceaccount\.com$/;

/**
 * Returns true when an IAM member is a Google-managed service agent
 * (`service-<number>@*.iam.gserviceaccount.com`, `<number>@cloudservices.gserviceaccount.com`,
 * or `<number>@cloudbuild.gserviceaccount.com`).
 * Does not match user-created service accounts or default Compute/App Engine service accounts.
 */
export function isGoogleServiceAgent(member: string): boolean {
  const trimmed = member.trim();
  if (!trimmed) return false;
  let email = trimmed;
  const colonIndex = trimmed.indexOf(':');
  if (colonIndex >= 0) {
    const kind = trimmed.slice(0, colonIndex).toLowerCase();
    if (kind !== 'serviceaccount') return false;
    email = trimmed.slice(colonIndex + 1);
  }
  const normalized = email.toLowerCase();
  return googleServiceAgentPattern.test(normalized) || googleSystemAgentPattern.test(normalized);
}

export function isIamEmail(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 254 &&
    /^[a-z0-9][a-z0-9_%+-]*(?:\.[a-z0-9_%+-]+)*@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i.test(value) &&
    !/[\s\p{Cc}]/u.test(value);
}

/** What kind of principal an IAM member string names. */
export type IamMemberKind = 'user' | 'group' | 'serviceAccount' | 'domain' | 'public' | 'federated' | 'deleted';

const domainPattern = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i;
/** GKE workload identity written as a service account: `serviceAccount:<project>.svc.id.goog[<namespace>/<name>]`. */
const gkeWorkloadPattern = /^[a-z][a-z0-9-]{4,28}[a-z0-9]\.svc\.id\.goog\[[a-z0-9-]+\/[a-z0-9.-]+\]$/;
/** Workload and workforce identity: `principal://iam.googleapis.com/...` and `principalSet://iam.googleapis.com/...`. */
const federatedPattern = /^principal(?:Set)?:\/\/iam\.googleapis\.com\/[A-Za-z0-9._~%!$&'()*+,;=:@/-]+$/;
const deletedPattern = /^deleted:(?:user|group|serviceAccount):[^\s?]+\?uid=\d+$/;

/**
 * The kind of a Google IAM member, or null when the text is not one Google's IAM API takes. Syntax
 * only: whether the principal exists, and whether the project may grant to it, is Google's answer.
 *   user:, group:, serviceAccount: (an email, or a GKE workload identity), domain:<domain>,
 *   allUsers / allAuthenticatedUsers (`public`), principal:// and principalSet:// (`federated`),
 *   deleted:<kind>:<email>?uid=<number> (`deleted`, a tombstone Google leaves behind).
 */
export function iamMemberKind(member: unknown): IamMemberKind | null {
  if (typeof member !== 'string' || !member || member.length > 1024 || /[\s\p{Cc}]/u.test(member)) return null;
  if (member === 'allUsers' || member === 'allAuthenticatedUsers') return 'public';
  if (federatedPattern.test(member)) return 'federated';
  if (deletedPattern.test(member)) return 'deleted';
  const index = member.indexOf(':');
  if (index < 0) return null;
  const kind = member.slice(0, index);
  const name = member.slice(index + 1);
  if (kind === 'user' || kind === 'group') return isIamEmail(name) ? kind : null;
  if (kind === 'serviceAccount') return isIamEmail(name) || gkeWorkloadPattern.test(name) ? kind : null;
  if (kind === 'domain') return name.length <= 253 && domainPattern.test(name) ? 'domain' : null;
  return null;
}

/** `allUsers` and `allAuthenticatedUsers`: access for everyone, not for a named principal. */
export function isPublicIamMember(member: string): boolean {
  return member === 'allUsers' || member === 'allAuthenticatedUsers';
}

/*
 * Request bodies of the IAM changes. Only scripts see these answers (the app always sends a whole
 * body), so a refused body says everything at once: which fields are missing or not allowed, which
 * field is wrong and what it must be, and the whole expected body (`expected` in the answer).
 */

/** What each field of a request body must be, in words. A field marked "optional" may be left out. */
type RequestShape = Readonly<Record<string, string>>;

const GUARD_SHAPE: RequestShape = {
  requestId: 'a new UUID for this request; send the same one again to retry it',
  protectedEnvironmentConfirmations: 'optional: [{ environmentId, confirmationText }], the typed names that confirm a Protected environment',
};

const BINDING_SHAPE: RequestShape = {
  ...GUARD_SHAPE,
  action: '"grant" or "revoke"',
  member: 'a Google IAM member, such as "user:name@example.com" or "serviceAccount:…"',
  role: 'a role, such as "roles/viewer" or "projects/<project>/roles/<name>"',
  expectedEtag: 'the policy etag from GET /api/cloud-targets/<id>/iam',
  confirmation: '{ member, role }: the same member and role again',
};

const MEMBER_ACCESS_SHAPE: RequestShape = {
  ...GUARD_SHAPE,
  action: '"set_preset" or "remove"',
  member: 'a Google IAM member, such as "user:name@example.com"',
  preset: 'an access preset id with "set_preset"; leave it out with "remove"',
  expectedEtag: 'the policy etag from GET /api/cloud-targets/<id>/iam',
  confirmation: '{ member, preset, grant, revoke }: the member and preset again, and the roles the change grants and removes',
};

const SERVICE_ACCOUNT_CREATE_SHAPE: RequestShape = {
  ...GUARD_SHAPE,
  accountId: '6 to 30 lowercase letters, digits or hyphens, starting with a letter',
  displayName: 'a name of 1 to 100 characters',
  confirmation: '{ accountId }: the same account id again',
};

const SERVICE_ACCOUNT_STATE_SHAPE: RequestShape = {
  ...GUARD_SHAPE,
  action: '"disable" or "enable"',
  expectedUniqueId: "the service account's uniqueId from GET /api/cloud-targets/<id>/iam",
  confirmation: "{ email }: the service account's email",
};

const OPTIONAL = new Set(['protectedEnvironmentConfirmations', 'preset']);

function refuse(shape: RequestShape, problems: string[]): never {
  throw new IamError('invalid_request', `Invalid IAM request: ${problems.join(' ')}`, 400, {
    problems, expected: { ...shape },
  });
}

/** A checker for one body: `field` stops at the first wrong value and names what it must be (`why` overrides it). */
function checker(shape: RequestShape) {
  const invalid = (field: string, why?: string): never => {
    const top = field.split('.')[0];
    refuse(shape, [why ?? `${field} must be ${shape[top] ?? 'as described in "expected"'}.`]);
  };
  return { invalid };
}

/** At most this many field names the answer repeats, each cut to this length: a body can send anything. */
const MAX_NAMED_FIELDS = 10;
const MAX_FIELD_NAME = 64;

/** Field names a script sent that are not allowed, as the answer repeats them: printable, short, and a few. */
function namedFields(fields: readonly string[]): string {
  const shown = fields.slice(0, MAX_NAMED_FIELDS).map(field => {
    const printable = field.replace(/[^\x20-\x7e]/g, '?');
    return printable.length > MAX_FIELD_NAME ? `${printable.slice(0, MAX_FIELD_NAME - 3)}...` : printable;
  });
  const more = fields.length - shown.length;
  return `${shown.join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
}

/** The body itself: an object, with every required field and no other. All such problems at once. */
function body(input: unknown, shape: RequestShape): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) refuse(shape, ['The body must be a JSON object.']);
  const value = input as Record<string, unknown>;
  const allowed = Object.keys(shape);
  const unknown = Object.keys(value).filter(field => !allowed.includes(field));
  const missing = allowed.filter(field => !OPTIONAL.has(field) && value[field] === undefined);
  const problems = [
    ...(missing.length ? [`Missing: ${missing.join(', ')}.`] : []),
    ...(unknown.length ? [`Not allowed: ${namedFields(unknown)}.`] : []),
  ];
  if (problems.length) refuse(shape, problems);
  return value;
}

/** A nested object of exactly `fields`, named `field` in the answer. */
function nested(input: unknown, fields: string[], field: string, invalid: (field: string) => never): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(key => !fields.includes(key))) invalid(field);
  return input as Record<string, unknown>;
}

function identifier(input: unknown, field: string, invalid: (field: string) => never): string {
  if (typeof input !== 'string' || !input || /[\s\p{Cc}]/u.test(input)) invalid(field);
  return input as string;
}

function guard(input: Record<string, unknown>, invalid: (field: string) => never): IamMutationGuard {
  if (!isUuid(input.requestId)) invalid('requestId');
  const values = input.protectedEnvironmentConfirmations === undefined ? [] : input.protectedEnvironmentConfirmations;
  if (!Array.isArray(values)) invalid('protectedEnvironmentConfirmations');
  const seen = new Set<string>();
  const protectedEnvironmentConfirmations = (values as unknown[]).map(value => {
    const { environmentId, confirmationText } = nested(value, ['environmentId', 'confirmationText'], 'protectedEnvironmentConfirmations', invalid);
    if (!isUuid(environmentId) || typeof confirmationText !== 'string' || !confirmationText ||
        /\p{Cc}/u.test(confirmationText) || seen.has(environmentId.toLowerCase())) invalid('protectedEnvironmentConfirmations');
    seen.add((environmentId as string).toLowerCase());
    return { environmentId: (environmentId as string).toLowerCase(), confirmationText: confirmationText as string };
  }).sort((a, b) => a.environmentId.localeCompare(b.environmentId));
  return { requestId: (input.requestId as string).toLowerCase(), protectedEnvironmentConfirmations };
}

export function parseIamBindingRequest(input: unknown): IamBindingRequest {
  const { invalid } = checker(BINDING_SHAPE);
  const value = body(input, BINDING_SHAPE);
  const { action } = value;
  if (action !== 'grant' && action !== 'revoke') invalid('action');
  const member = identifier(value.member, 'member', invalid);
  const kind = iamMemberKind(member);
  if (!kind) invalid('member');
  // A deleted account can only be removed: Google refuses to give access to one.
  if (kind === 'deleted' && action === 'grant') {
    invalid('member', 'member is a deleted account: Google Cloud gives no access to a deleted account; it can only be removed (action "revoke").');
  }
  const role = identifier(value.role, 'role', invalid);
  if (!predefinedRole.test(role) && !customRole.test(role)) invalid('role');
  const confirmation = nested(value.confirmation, ['member', 'role'], 'confirmation', invalid);
  if (confirmation.member !== member || confirmation.role !== role) invalid('confirmation');
  return {
    ...guard(value, invalid), action: action as IamBindingRequest['action'], member, role,
    expectedEtag: identifier(value.expectedEtag, 'expectedEtag', invalid), confirmation: { member, role },
  };
}

function roleList(input: unknown, field: string, invalid: (field: string) => never): string[] {
  if (!Array.isArray(input)) invalid(field);
  const roles = (input as unknown[]).map(role => {
    if (typeof role !== 'string' || (!predefinedRole.test(role) && !customRole.test(role))) invalid(field);
    return role as string;
  });
  if (new Set(roles).size !== roles.length) invalid(field);
  return roles.sort();
}

/**
 * Parses a people-first member access change. Any principal Google IAM takes (`iamMemberKind`); preset
 * ids must exist in the core preset definition and the confirmed grants must be roles of that preset.
 * Safety concerns (basic roles, own access, Google service agents) are warnings decided on the server.
 */
export function parseIamMemberAccessRequest(input: unknown): IamMemberAccessRequest {
  const { invalid } = checker(MEMBER_ACCESS_SHAPE);
  const value = body(input, MEMBER_ACCESS_SHAPE);
  const { action } = value;
  if (action !== 'set_preset' && action !== 'remove') invalid('action');
  const member = identifier(value.member, 'member', invalid);
  const kind = iamMemberKind(member);
  if (!kind || (kind === 'deleted' && action !== 'remove')) invalid('member');
  let preset: AccessPresetId | undefined;
  if (action === 'set_preset') {
    if (!isAccessPresetId(value.preset)) invalid('preset');
    preset = value.preset as AccessPresetId;
  } else if (value.preset !== undefined) invalid('preset');
  const confirmation = nested(value.confirmation, ['member', 'preset', 'grant', 'revoke'], 'confirmation', invalid);
  if (confirmation.member !== member || confirmation.preset !== preset) invalid('confirmation');
  const grant = roleList(confirmation.grant, 'confirmation.grant', invalid);
  const revoke = roleList(confirmation.revoke, 'confirmation.revoke', invalid);
  if (action === 'remove' && grant.length) invalid('confirmation.grant');
  const presetRoles: readonly string[] = preset ? ACCESS_PRESETS[preset].roles : [];
  if (grant.some(role => !presetRoles.includes(role))) invalid('confirmation.grant');
  return {
    ...guard(value, invalid), action: action as IamMemberAccessRequest['action'], member, ...(preset ? { preset } : {}),
    expectedEtag: identifier(value.expectedEtag, 'expectedEtag', invalid),
    confirmation: { member, ...(preset ? { preset } : {}), grant, revoke },
  };
}

export function parseIamServiceAccountCreateRequest(input: unknown): IamServiceAccountCreateRequest {
  const { invalid } = checker(SERVICE_ACCOUNT_CREATE_SHAPE);
  const value = body(input, SERVICE_ACCOUNT_CREATE_SHAPE);
  const accountId = identifier(value.accountId, 'accountId', invalid);
  if (!projectIdPattern.test(accountId)) invalid('accountId');
  if (typeof value.displayName !== 'string' || /\p{Cc}/u.test(value.displayName)) invalid('displayName');
  const displayName = (value.displayName as string).trim();
  if (!displayName || displayName.length > 100) invalid('displayName');
  if (nested(value.confirmation, ['accountId'], 'confirmation', invalid).accountId !== accountId) invalid('confirmation');
  return { ...guard(value, invalid), accountId, displayName, confirmation: { accountId } };
}

export function parseIamServiceAccountStateRequest(input: unknown, expectedEmail?: string): IamServiceAccountStateRequest {
  const { invalid } = checker(SERVICE_ACCOUNT_STATE_SHAPE);
  const value = body(input, SERVICE_ACCOUNT_STATE_SHAPE);
  const { action } = value;
  if (action !== 'disable' && action !== 'enable') invalid('action');
  const { email } = nested(value.confirmation, ['email'], 'confirmation', invalid);
  if (!isIamEmail(email) || (expectedEmail !== undefined && email !== expectedEmail)) invalid('confirmation');
  return {
    ...guard(value, invalid), action: action as IamServiceAccountStateRequest['action'],
    expectedUniqueId: identifier(value.expectedUniqueId, 'expectedUniqueId', invalid), confirmation: { email: email as string },
  };
}

/** Roles that let a member raise their own access (asked first when granted). */
export { ACCESS_ESCALATION_ROLES, accessEscalationNote } from './iam-escalation-roles';
