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
    readonly details: { correlationId?: string; retryAfterSeconds?: number } = {}) {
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

function invalid(field: string): never {
  throw new IamError('invalid_request', `Invalid IAM request field: ${field}.`);
}
function record(input: unknown, fields: string[]) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(field => !fields.includes(field))) invalid('object');
  return input as Record<string, unknown>;
}
function identifier(input: unknown, field: string): string {
  if (typeof input !== 'string' || !input || /[\s\p{Cc}]/u.test(input)) invalid(field);
  return input;
}
const guardFields = ['requestId', 'protectedEnvironmentConfirmations'];
function guard(input: Record<string, unknown>): IamMutationGuard {
  if (!isUuid(input.requestId)) invalid('requestId');
  const values = input.protectedEnvironmentConfirmations === undefined ? [] : input.protectedEnvironmentConfirmations;
  if (!Array.isArray(values)) invalid('protectedEnvironmentConfirmations');
  const seen = new Set<string>();
  const protectedEnvironmentConfirmations = values.map(value => {
    const { environmentId, confirmationText } = record(value, ['environmentId', 'confirmationText']);
    if (!isUuid(environmentId) || typeof confirmationText !== 'string' || !confirmationText ||
        /\p{Cc}/u.test(confirmationText) || seen.has(environmentId.toLowerCase())) invalid('protectedEnvironmentConfirmations');
    seen.add(environmentId.toLowerCase());
    return { environmentId: environmentId.toLowerCase(), confirmationText };
  }).sort((a, b) => a.environmentId.localeCompare(b.environmentId));
  return { requestId: input.requestId.toLowerCase(), protectedEnvironmentConfirmations };
}

export function parseIamBindingRequest(input: unknown): IamBindingRequest {
  const value = record(input, [...guardFields, 'action', 'member', 'role', 'expectedEtag', 'confirmation']);
  const { action } = value;
  if (action !== 'grant' && action !== 'revoke') invalid('action');
  const member = identifier(value.member, 'member');
  const kind = iamMemberKind(member);
  // A deleted account can only be removed: Google refuses to give access to one.
  if (!kind || (kind === 'deleted' && action === 'grant')) invalid('member');
  const role = identifier(value.role, 'role');
  if (!predefinedRole.test(role) && !customRole.test(role)) invalid('role');
  const confirmation = record(value.confirmation, ['member', 'role']);
  if (confirmation.member !== member || confirmation.role !== role) invalid('confirmation');
  return { ...guard(value), action, member, role, expectedEtag: identifier(value.expectedEtag, 'expectedEtag'), confirmation: { member, role } };
}

function roleList(input: unknown, field: string): string[] {
  if (!Array.isArray(input)) invalid(field);
  const roles = input.map(role => {
    if (typeof role !== 'string' || (!predefinedRole.test(role) && !customRole.test(role))) invalid(field);
    return role;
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
  const value = record(input, [...guardFields, 'action', 'member', 'preset', 'expectedEtag', 'confirmation']);
  const { action } = value;
  if (action !== 'set_preset' && action !== 'remove') invalid('action');
  const member = identifier(value.member, 'member');
  const kind = iamMemberKind(member);
  if (!kind || (kind === 'deleted' && action !== 'remove')) invalid('member');
  let preset: AccessPresetId | undefined;
  if (action === 'set_preset') {
    if (!isAccessPresetId(value.preset)) invalid('preset');
    preset = value.preset;
  } else if (value.preset !== undefined) invalid('preset');
  const confirmation = record(value.confirmation, ['member', 'preset', 'grant', 'revoke']);
  if (confirmation.member !== member || confirmation.preset !== preset) invalid('confirmation');
  const grant = roleList(confirmation.grant, 'confirmation.grant');
  const revoke = roleList(confirmation.revoke, 'confirmation.revoke');
  if (action === 'remove' && grant.length) invalid('confirmation.grant');
  const presetRoles: readonly string[] = preset ? ACCESS_PRESETS[preset].roles : [];
  if (grant.some(role => !presetRoles.includes(role))) invalid('confirmation.grant');
  return {
    ...guard(value), action, member, ...(preset ? { preset } : {}),
    expectedEtag: identifier(value.expectedEtag, 'expectedEtag'),
    confirmation: { member, ...(preset ? { preset } : {}), grant, revoke },
  };
}

export function parseIamServiceAccountCreateRequest(input: unknown): IamServiceAccountCreateRequest {
  const value = record(input, [...guardFields, 'accountId', 'displayName', 'confirmation']);
  const accountId = identifier(value.accountId, 'accountId');
  if (!projectIdPattern.test(accountId)) invalid('accountId');
  if (typeof value.displayName !== 'string' || /\p{Cc}/u.test(value.displayName)) invalid('displayName');
  const displayName = value.displayName.trim();
  if (!displayName || displayName.length > 100) invalid('displayName');
  if (record(value.confirmation, ['accountId']).accountId !== accountId) invalid('confirmation');
  return { ...guard(value), accountId, displayName, confirmation: { accountId } };
}

export function parseIamServiceAccountStateRequest(input: unknown, expectedEmail?: string): IamServiceAccountStateRequest {
  const value = record(input, [...guardFields, 'action', 'expectedUniqueId', 'confirmation']);
  const { action } = value;
  const { email } = record(value.confirmation, ['email']);
  if (action !== 'disable' && action !== 'enable') invalid('action');
  if (!isIamEmail(email) || (expectedEmail !== undefined && email !== expectedEmail)) invalid('confirmation');
  return { ...guard(value), action, expectedUniqueId: identifier(value.expectedUniqueId, 'expectedUniqueId'), confirmation: { email } };
}

/** Roles that let a member raise their own access (asked first when granted). */
export { ACCESS_ESCALATION_ROLES, accessEscalationNote } from './iam-escalation-roles';
