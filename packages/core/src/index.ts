import type { GcpProjectAccess } from './gcp-permissions';

export * from './buckets';
export * from './billing';

export interface CloudTargetInput {
  projectId: string;
  displayName: string;
  defaultRegion: string;
}

/**
 * The read-only connection check (round 17): can the signed-in Google account reach the project,
 * and what can it do there. The check never changes the project.
 */
export interface VerificationResult {
  status: 'healthy' | 'failed';
  /** Plain notes: on failure why, when healthy what the account can do and which APIs are off. */
  diagnostics: string[];
  /** What the signed-in account can do in the project, when Google could be asked. */
  access?: GcpProjectAccess;
  /**
   * Set when Google reports the project as deleted (`DELETE_REQUESTED`), with Google's `deleteTime`.
   * Soldeck then lists it with the deleted projects instead of reporting a failed check.
   */
  projectDeleted?: { deleteTime: string | null };
}

export interface CloudTarget extends CloudTargetInput {
  id: string;
  organizationId: string;
  status: VerificationResult['status'] | 'unverified' | 'verifying';
  diagnostics: string[];
}

export interface CloudExecutionPort {
  verifyCloudTarget(target: Readonly<CloudTarget>): Promise<VerificationResult>;
}

export class InvalidCloudTarget extends Error {}
export class CloudTargetNotFound extends Error {}
export class CloudTargetConflict extends Error {}

const projectPattern = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const regionPattern = /^[a-z]+-[a-z]+[0-9]+$/;
const displayNamePattern = /^[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N} ._()-]{0,79}$/u;
const DISPLAY_NAME_MESSAGE = 'Enter a display name of up to 80 letters, numbers, spaces, or common punctuation.';

/** The longest project name Soldeck accepts. */
export const PROJECT_DISPLAY_NAME_MAX = 80;

/**
 * A new project name in Soldeck: exactly `{"displayName": "..."}`, trimmed, 1 to 80 letters,
 * numbers, spaces or common punctuation. Only Soldeck stores it; GCP is never changed.
 */
export function parseProjectRename(value: unknown): { displayName: string } {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => key !== 'displayName')) {
    throw new InvalidCloudTarget('Send only the new name, as {"displayName": "..."}.');
  }
  const { displayName } = value as { displayName?: unknown };
  if (typeof displayName !== 'string' || !displayNamePattern.test(displayName.trim())) {
    throw new InvalidCloudTarget(DISPLAY_NAME_MESSAGE);
  }
  return { displayName: displayName.trim() };
}

export function parseCloudTarget(value: unknown): CloudTargetInput {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !['projectId', 'displayName', 'defaultRegion'].includes(key))) {
    throw new InvalidCloudTarget('Provide only a GCP Project ID, display name, and default region. Service Account JSON keys are prohibited.');
  }
  const { projectId, displayName, defaultRegion } = value as Record<string, unknown>;
  if (typeof projectId !== 'string' || !projectPattern.test(projectId) || projectId.trim() !== projectId) {
    throw new InvalidCloudTarget('Enter a valid GCP Project ID.');
  }
  if (typeof displayName !== 'string' || !displayNamePattern.test(displayName.trim())) {
    throw new InvalidCloudTarget(DISPLAY_NAME_MESSAGE);
  }
  if (typeof defaultRegion !== 'string' || !regionPattern.test(defaultRegion) || defaultRegion.trim() !== defaultRegion) {
    throw new InvalidCloudTarget('Enter a GCP region such as europe-west1.');
  }
  return { projectId, displayName: displayName.trim(), defaultRegion };
}

/** APIs the read-only connection check reports on (it never turns any on). */
export const requiredGcpApis = [
  'serviceusage.googleapis.com',
  'cloudresourcemanager.googleapis.com',
  'run.googleapis.com',
  'sqladmin.googleapis.com',
  'secretmanager.googleapis.com',
  'storage.googleapis.com',
] as const;

export class FakeCloudExecutionAdapter implements CloudExecutionPort {
  private readonly targets = new Map<string, VerificationResult>();
  readonly verifications: string[] = [];

  setVerification(target: Pick<CloudTarget, 'organizationId' | 'id'>, result: VerificationResult) {
    this.targets.set(this.key(target), structuredClone(result));
  }

  async verifyCloudTarget(target: CloudTarget): Promise<VerificationResult> {
    const key = this.key(target);
    this.verifications.push(key);
    return structuredClone(this.targets.get(key) ?? {
      status: 'failed',
      diagnostics: ['Soldeck could not reach this project with your Google account.'],
    });
  }

  private key(target: Pick<CloudTarget, 'organizationId' | 'id'>) {
    return target.organizationId + '/' + target.id;
  }
}

export * from './applications';
export * from './external-resources';
export * from './drift-review';
export * from './managed-resources';
export * from './managed-extras';
export * from './cost-estimate';
export { GLOBAL_PRICES, PRICED_REGIONS, regionPrices, type RegionPrices } from './gcp-prices';
export * from './database-deletion';
export * from './managed-edits';
export * from './audit-log';
export * from './audit-teardown';
export * from './deployments';
export * from './operations';
export * from './database-admin';
export * from './database-recovery';

export * from './actor';
export * from './started-by';
export * from './blueprints';
export * from './project-architecture';
export * from './resource-adoption';
export * from './service-domains';
export * from './jobs';
export * from './iam';
export * from './external-identity';
export * from './access-presets';
export * from './apis';
export * from './system-resources';
export * from './state-location';
export * from './install-identity';
export * from './resource-claim';
export * from './overrides';
export * from './waiting-for-change';
export * from './gcp-permissions';
export * from './project-creation';
export * from './project-deletion';
export * from './image-cleanup';
