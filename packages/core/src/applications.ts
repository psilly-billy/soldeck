import type { InstallConflict } from './install-identity';
export type ProtectionTier = 'standard' | 'protected';

export interface Application {
  id: string;
  organizationId: string;
  name: string;
}

export interface Environment {
  id: string;
  organizationId: string;
  applicationId: string;
  cloudTargetId: string;
  name: string;
  protectionTier: ProtectionTier;
  /**
   * Review changes to resources before they are applied. When true, a change to resources stops at its
   * preview and waits until someone applies it. A Protected Environment always waits, whatever
   * this says (see `changesWaitForReview`). Always present on Environments read from the database.
   */
  reviewChanges?: boolean;
  /**
   * Present (on the workspace and project reads) when this environment came from a copy of another
   * Soldeck install's database: every change to its resources is refused, with `reason`.
   */
  installConflict?: InstallConflict;
}

export class InvalidApplication extends Error {}
export class ApplicationNotFound extends Error {}
export class ApplicationConflict extends Error {}
export class InvalidEnvironment extends Error {}
export class EnvironmentNotFound extends Error {}
export class EnvironmentConflict extends Error {}

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);
}

function field(input: unknown, key: string): unknown {
  return input !== null && typeof input === 'object' && !Array.isArray(input) && Object.hasOwn(input, key)
    ? (input as Record<string, unknown>)[key]
    : undefined;
}

function parseName(input: unknown, kind: string, Invalid: typeof InvalidApplication) {
  const raw = field(input, 'name');
  const name = typeof raw === 'string' ? raw.trim() : '';
  if (!name || name.length > 100 || /[\u0000-\u001f\u007f]/.test(name)) {
    throw new Invalid(`${kind} name must contain 1 to 100 characters and no control characters.`);
  }
  return name;
}

export function parseApplication(input: unknown) {
  return { name: parseName(input, 'Application', InvalidApplication) };
}

export function parseProtectionTier(value: unknown): ProtectionTier {
  if (value === 'standard' || value === 'protected') return value;
  throw new InvalidEnvironment('Protection tier must be standard or protected.');
}

/** True when a change to this Environment's resources stops at its preview until someone applies it. */
export function changesWaitForReview(environment: Pick<Environment, 'protectionTier' | 'reviewChanges'>): boolean {
  return environment.protectionTier === 'protected' || environment.reviewChanges === true;
}

/** `reviewChanges` in a request body: true or false; missing means `fallback`. */
export function parseReviewChanges(value: unknown, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (typeof value === 'boolean') return value;
  throw new InvalidEnvironment('reviewChanges must be true or false.');
}

export function parseEnvironment(input: unknown) {
  const name = parseName(input, 'Environment', InvalidEnvironment);
  const cloudTargetId = field(input, 'cloudTargetId');
  if (!isUuid(cloudTargetId)) throw new InvalidEnvironment('Select a connected project.');
  const protectionTier = parseProtectionTier(field(input, 'protectionTier'));
  return { name, cloudTargetId, protectionTier, reviewChanges: newEnvironmentReviewChanges(protectionTier, field(input, 'reviewChanges')) };
}

/**
 * Whether a new Environment reviews its changes. Missing means on, the safe side: a change then
 * waits at its preview until someone applies it. A Protected Environment always reviews. Turning it
 * off for a new Standard Environment asks `review_changes_off`, as turning it off later does.
 */
export function newEnvironmentReviewChanges(protectionTier: ProtectionTier, value: unknown): boolean {
  return protectionTier === 'protected' || parseReviewChanges(value, true);
}

/** The "Are you sure?" for an Environment whose changes will not wait for review, at creation and in Settings. */
export function reviewChangesOffWarning(environmentName: string) {
  return {
    code: 'review_changes_off' as const,
    message: `Changes in ${environmentName} will apply as soon as their preview is ready, without waiting for you.`,
  };
}

/** An Environment as shown inside its project, with its Application grouping name. */
export interface ProjectEnvironment extends Environment {
  /** Name of the Application that holds the Environment. Shown in Project Danger zone ("Delete application"), records rebuild, and when disambiguating duplicate Environment names. */
  applicationName: string;
  /** True for the Environment that `/projects/{id}` opens. */
  isDefault: boolean;
}

/** A disconnected project that still has Environments, so its workspaces stay reachable. */
export interface DisconnectedProjectEnvironments {
  id: string;
  projectId: string;
  displayName: string;
  disconnectedAt: Date;
  environments: ProjectEnvironment[];
}

/**
 * The one rule for a project's default Environment.
 *
 * `environments` must all belong to the project and be ordered by grouping name, then
 * Environment name (the order the database returns them in). The default is the `default`
 * Environment of the grouping named after the GCP project ID, else that grouping's first
 * Environment, else the `default` or first Environment of the next grouping.
 */
export function pickDefaultEnvironment<T extends Pick<Environment, 'applicationId' | 'name'> & { applicationName: string }>(
  projectId: string,
  environments: readonly T[],
): T | null {
  const groups = new Map<string, T[]>();
  for (const environment of environments) {
    const group = groups.get(environment.applicationId) ?? [];
    group.push(environment);
    groups.set(environment.applicationId, group);
  }
  const ordered = [...groups.values()];
  const primary = ordered.find(group => group[0].applicationName === projectId);
  for (const group of primary ? [primary, ...ordered.filter(item => item !== primary)] : ordered) {
    const preferred = group.find(environment => environment.name === 'default') ?? group[0];
    if (preferred) return preferred;
  }
  return null;
}

export function parseEnvironmentName(input: unknown) {
  return { name: parseName(input, 'Environment', InvalidEnvironment) };
}

/**
 * Input of `POST /api/cloud-targets/{id}/environments`. A missing tier means Standard. A missing
 * `reviewChanges` means on (`newEnvironmentReviewChanges`).
 */
export function parseProjectEnvironment(input: unknown) {
  const tier = field(input, 'protectionTier');
  const protectionTier = tier === undefined ? 'standard' as const : parseProtectionTier(tier);
  return {
    name: parseName(input, 'Environment', InvalidEnvironment),
    protectionTier,
    reviewChanges: newEnvironmentReviewChanges(protectionTier, field(input, 'reviewChanges')),
  };
}

/** Input of `DELETE /api/environments/{id}`. */
export function parseEnvironmentDeletion(input: unknown) {
  const confirmationText = field(input, 'confirmationText');
  return { confirmationText: typeof confirmationText === 'string' ? confirmationText : '' };
}
