/**
 * Creating a new Google Cloud project from Soldeck.
 *
 * Soldeck asks Google to create the project as the signed-in Google account (Resource Manager v3
 * `projects.create`) and, when a billing account was chosen, links it (Cloud Billing
 * `projects.updateBillingInfo`). Nothing else is created: no bucket, no API is turned on.
 *
 * This file holds what the browser, the API and the worker adapter share: Google's rules for
 * names and IDs, the ID suggestion, the request parser and the port the Google calls sit behind.
 * It is pure: no fetching.
 */

export const PROJECT_NAME_MIN = 4;
export const PROJECT_NAME_MAX = 30;
export const PROJECT_ID_MIN = 6;
export const PROJECT_ID_MAX = 30;
/** Digits added to a suggested project ID, the way the Cloud Console does. */
export const PROJECT_ID_SUFFIX_DIGITS = 6;

const NAME_PATTERN = /^[A-Za-z0-9'\-! ]+$/;
const ID_PATTERN = /^[a-z][a-z0-9-]*$/;
const PARENT_PATTERN = /^(organizations|folders)\/[0-9]{1,32}$/;
const BILLING_ACCOUNT_PATTERN = /^billingAccounts\/[0-9A-F]{6}-[0-9A-F]{6}-[0-9A-F]{6}$/;
const REGION_PATTERN = /^[a-z]+-[a-z]+[0-9]+$/;

export const PROJECT_ID_TAKEN_MESSAGE =
  'That project ID is already taken. Project IDs are unique across all of Google Cloud. Try another one.';
export const PROJECT_ID_OWNED_MESSAGE =
  'Your Google account already has a project with this ID. Choose it from the list instead, or try another ID.';

/** Why a display name is not acceptable to Google, or null when it is. */
export function newProjectNameProblem(value: string): string | null {
  const name = value.trim();
  if (name.length < PROJECT_NAME_MIN || name.length > PROJECT_NAME_MAX) {
    return `Use ${PROJECT_NAME_MIN} to ${PROJECT_NAME_MAX} characters.`;
  }
  if (!NAME_PATTERN.test(name)) {
    return 'Use only letters, digits, spaces, hyphens, single quotes and exclamation marks.';
  }
  return null;
}

/** Why a project ID is not acceptable to Google, or null when it is. */
export function newProjectIdProblem(value: string): string | null {
  if (value.length < PROJECT_ID_MIN || value.length > PROJECT_ID_MAX) {
    return `Use ${PROJECT_ID_MIN} to ${PROJECT_ID_MAX} characters.`;
  }
  if (!/^[a-z]/.test(value)) return 'Start with a lower-case letter.';
  if (!ID_PATTERN.test(value)) return 'Use only lower-case letters, digits and hyphens.';
  if (value.endsWith('-')) return 'Do not end with a hyphen.';
  return null;
}

/** `digits` random decimal digits, for the end of a suggested project ID. */
export function randomProjectIdSuffix(random: () => number = Math.random, digits = PROJECT_ID_SUFFIX_DIGITS): string {
  let suffix = '';
  while (suffix.length < digits) suffix += String(Math.floor(random() * 10) % 10);
  return suffix;
}

/**
 * A project ID suggested from the display name: a lower-case slug followed by `-` and the numeric
 * `suffix` (which makes it likelier to be free, as the Cloud Console does). Always valid by
 * `newProjectIdProblem` when `suffix` is 1 to 12 digits. A name with no usable letters gives
 * `project-<suffix>`.
 */
export function suggestProjectId(displayName: string, suffix: string): string {
  const digits = suffix.replace(/[^0-9]/g, '').slice(0, 12) || '0';
  const slug = displayName
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^[^a-z]+/, '')
    .replace(/-+$/, '');
  const room = PROJECT_ID_MAX - digits.length - 1;
  const base = slug.slice(0, room).replace(/-+$/, '') || 'project';
  return `${base}-${digits}`;
}

/**
 * The name Soldeck stores for the new project. Soldeck's own names allow letters, numbers, spaces
 * and `._()-`; Google's also allow quotes and exclamation marks, which are dropped here.
 */
export function soldeckNameForNewProject(displayName: string, projectId: string): string {
  const cleaned = displayName.replace(/[^\p{L}\p{M}\p{N} ._()-]+/gu, ' ').replace(/\s+/g, ' ').trim()
    .replace(/^[^\p{L}\p{M}\p{N}]+/u, '').slice(0, 80).trim();
  return cleaned || projectId;
}

export type ProjectCreationField = 'displayName' | 'projectId' | 'parent' | 'billingAccount' | 'defaultRegion';

export class InvalidProjectCreation extends Error {
  constructor(message: string, readonly field?: ProjectCreationField) {
    super(message);
    this.name = 'InvalidProjectCreation';
  }
}

export interface ProjectCreationRequest {
  displayName: string;
  projectId: string;
  /** `organizations/123`, `folders/456`, or null: the project belongs to the account directly. */
  parent: string | null;
  /** `billingAccounts/012345-6789AB-CDEF01`, or null: no billing account for now. */
  billingAccount: string | null;
  /** Soldeck's default region for the new Cloud Target. Never sent to Google. */
  defaultRegion: string;
}

const REQUEST_KEYS: readonly string[] = ['displayName', 'projectId', 'parent', 'billingAccount', 'defaultRegion'];

/** Validates the body of `POST /api/account/project-creation`. The browser's own checks are never trusted. */
export function parseProjectCreationRequest(value: unknown): ProjectCreationRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new InvalidProjectCreation('Send the new project as a JSON object.');
  }
  const unknownKey = Object.keys(value).find(key => !REQUEST_KEYS.includes(key));
  if (unknownKey) {
    throw new InvalidProjectCreation('Send only displayName, projectId, parent, billingAccount and defaultRegion.');
  }
  const { displayName, projectId, parent = null, billingAccount = null, defaultRegion } = value as Record<string, unknown>;
  if (typeof displayName !== 'string') throw new InvalidProjectCreation('Enter a name for the project.', 'displayName');
  const nameProblem = newProjectNameProblem(displayName);
  if (nameProblem) throw new InvalidProjectCreation(`Project name: ${nameProblem}`, 'displayName');
  if (typeof projectId !== 'string') throw new InvalidProjectCreation('Enter a project ID.', 'projectId');
  const idProblem = newProjectIdProblem(projectId);
  if (idProblem) throw new InvalidProjectCreation(`Project ID: ${idProblem}`, 'projectId');
  if (parent !== null && (typeof parent !== 'string' || !PARENT_PATTERN.test(parent))) {
    throw new InvalidProjectCreation('Choose an organisation or a folder, or "No organisation".', 'parent');
  }
  if (billingAccount !== null && (typeof billingAccount !== 'string' || !BILLING_ACCOUNT_PATTERN.test(billingAccount))) {
    throw new InvalidProjectCreation('Choose a billing account from the list, or "None for now".', 'billingAccount');
  }
  if (typeof defaultRegion !== 'string' || !REGION_PATTERN.test(defaultRegion)) {
    throw new InvalidProjectCreation('Enter a GCP region such as europe-west1.', 'defaultRegion');
  }
  return { displayName: displayName.trim(), projectId, parent, billingAccount, defaultRegion };
}

/** The permission a parent must grant, and the one a billing account must grant. */
export const PROJECT_CREATE_PERMISSION = 'resourcemanager.projects.create';
export const BILLING_LINK_PERMISSION = 'billing.resourceAssociate';

/** "Your Google account doesn't have `<permission>` in <name>." */
export function missingPermissionReason(permission: string, where: string): string {
  return `Your Google account doesn't have ${permission} in ${where}.`;
}

/**
 * - `id_taken`: someone else's project has the ID (PROJECT_ID_TAKEN_MESSAGE): another ID is the fix.
 * - `id_owned`: the account's own project has the ID (PROJECT_ID_OWNED_MESSAGE), not made by this
 *   creation: it may be the project the user wanted (a lost answer, a second click), so it is chosen
 *   from the list rather than replaced by a new project with another ID.
 * - `terms`: the account has not accepted the Google Cloud Terms of Service yet. Google asks for
 *   that once, in the Cloud console; no API accepts them (TERMS_NOT_ACCEPTED_MESSAGE).
 */
export type ProjectCreationRefusalKind =
  | 'id_taken' | 'id_owned' | 'invalid' | 'quota' | 'org_policy' | 'permission' | 'billing' | 'terms' | 'unavailable' | 'timeout' | 'other';

/**
 * The Google Cloud console. A Google account that never used Google Cloud is asked to accept the
 * Terms of Service when it first opens it, and only there: Google offers no API for it.
 */
export const GOOGLE_CLOUD_CONSOLE_URL = 'https://console.cloud.google.com/';
/** Google's free trial sign-up: accepts the terms and makes a billing account (a card is needed). */
export const GOOGLE_CLOUD_FREE_TRIAL_URL = 'https://console.cloud.google.com/freetrial';
/** Google's documentation explaining free trial limits, end conditions and the 30-day grace period. */
export const GOOGLE_CLOUD_FREE_TRIAL_DOCS_URL = 'https://docs.cloud.google.com/free/docs/free-cloud-features';
/** Google's page to make a billing account, for an account that already accepted the terms. */
export const GOOGLE_CLOUD_BILLING_CREATE_URL = 'https://console.cloud.google.com/billing/create';

/**
 * Google's own page for accepting the Google Cloud Terms of Service: the link Google gives in its
 * "terms of service 'cloud' … must be accepted" refusal (tos_id `cloud`).
 */
export const GOOGLE_CLOUD_TERMS_URL = 'https://console.developers.google.com/terms/cloud';

/** Google refused because the account has not accepted the Google Cloud Terms of Service yet. */
export const TERMS_NOT_ACCEPTED_MESSAGE =
  `Your Google account has not accepted the Google Cloud Terms of Service yet. Google asks for this once, on its own page: open Google's terms page (${GOOGLE_CLOUD_TERMS_URL}), accept the terms, then try again.`;

/** Google refused (or could not be asked). `message` is Google's own reason in plain words. */
export class ProjectCreationRefused extends Error {
  readonly code = 'project_creation_refused';
  constructor(
    message: string,
    readonly kind: ProjectCreationRefusalKind,
    /** The form field the refusal is about, when it is about one. */
    readonly field?: ProjectCreationField,
    /** The HTTP status that fits the refusal. */
    readonly status = 400,
  ) {
    super(message);
    this.name = 'ProjectCreationRefused';
  }
}

export function isProjectCreationRefused(error: unknown): error is ProjectCreationRefused {
  return error instanceof ProjectCreationRefused ||
    (error instanceof Error && error.name === 'ProjectCreationRefused' &&
      (error as { code?: unknown }).code === 'project_creation_refused');
}

export interface GcpBillingAccountChoice {
  /** `billingAccounts/012345-6789AB-CDEF01`. */
  name: string;
  displayName: string;
  /** False for a closed account: it cannot be linked. */
  open: boolean;
  /** Whether the account holds `billing.resourceAssociate` there. Null: not checked or the check failed. */
  canLink: boolean | null;
}

export interface GcpBillingAccountList {
  accounts: GcpBillingAccountChoice[];
  /** A plain sentence when the accounts could not be listed. */
  note: string | null;
}

/**
 * The label Soldeck puts on a project it creates: `soldeck-creation=<id of the creation record>`.
 * After a restart Soldeck can tell the project it asked for from one that happens to have the same
 * ID (packages/db/src/project-creation.ts). It is the only label Soldeck sets on the project.
 */
export const PROJECT_CREATION_LABEL = 'soldeck-creation';

/**
 * What Google shows of a project ID, for a creation that may already have reached Google:
 * - `ours`: the account sees the project and it carries this creation's label;
 * - `other`: the account sees a project with this ID without that label;
 * - `none`: Google does not show the account a project with this ID.
 * `active`: the project is ACTIVE (not being deleted).
 */
export interface CreatedProjectLookup {
  found: 'ours' | 'other' | 'none';
  active: boolean;
}

/** Google's long-running operation for `projects.create`. */
export interface ProjectCreationOperation {
  name: string;
  done: boolean;
}

/**
 * The Google calls behind "Create project", as the signed-in account. The real adapter is
 * packages/gcp/src/gcp-project-creation.ts. Read methods never throw for "denied".
 */
export interface ProjectCreationPort {
  /** Per parent: whether the account holds `resourcemanager.projects.create` there. Null: the check failed. */
  canCreateProjectsIn(parents: readonly string[], signal?: AbortSignal): Promise<Record<string, boolean | null>>;
  listBillingAccounts(signal?: AbortSignal): Promise<GcpBillingAccountList>;
  /**
   * Asks Google to create the project. Throws `ProjectCreationRefused` with Google's reason. With
   * `marker`, the project gets the label `soldeck-creation=<marker>`.
   */
  requestProject(
    input: Pick<ProjectCreationRequest, 'projectId' | 'displayName' | 'parent'> & { marker?: string }, signal?: AbortSignal,
  ): Promise<ProjectCreationOperation>;
  /**
   * Whether the project with this ID is the one created with `marker` (its `soldeck-creation`
   * label). Throws when Google could not be asked.
   */
  findCreatedProject(projectId: string, marker: string, signal?: AbortSignal): Promise<CreatedProjectLookup>;
  /** Waits until Google finished creating it. Throws `ProjectCreationRefused` when the operation ends in an error. */
  waitForProject(operation: ProjectCreationOperation, signal?: AbortSignal): Promise<void>;
  /** Links the billing account. Throws `ProjectCreationRefused` (kind `billing`) with Google's reason. */
  linkBillingAccount(projectId: string, billingAccount: string, signal?: AbortSignal): Promise<void>;
  /** True when the signed-in account can already see an active project with this ID. */
  accountHasProject(projectId: string, signal?: AbortSignal): Promise<boolean>;
}

