// The runtime service account's Cloud SQL IAM membership, outside OpenTofu.
import type { PlannedResource } from '@soldeck/core';
import {
  legacyEnvironmentRuntimeServiceAccountEmail,
  reconcileRuntimeCloudSqlIamMembers,
  type ReconcileRuntimeCloudSqlIamOptions,
} from '@soldeck/gcp/runtime-iam-reconciler';
import type { Target } from './opentofu-runner-base';

/** Legacy per-environment runtime Service Account email (retained for migration/revocation). */
export function runtimeServiceAccountEmail(organizationId: string, environmentId: string, projectId: string): string {
  return legacyEnvironmentRuntimeServiceAccountEmail(organizationId, environmentId, projectId);
}

export function hasIamAuthDatabaseBinding(resources: readonly PlannedResource[]): boolean {
  const workloadNames = new Set(
    resources
      .filter(r => r.resourceType === 'service' || r.resourceType === 'job')
      .map(r => String(r.spec.name ?? '')),
  );
  if (workloadNames.size === 0) return false;
  return resources.some(r =>
    r.resourceType === 'database' &&
    r.spec.iamAuthEnabled === true &&
    Array.isArray(r.spec.boundWorkloads) &&
    r.spec.boundWorkloads.some(name => typeof name === 'string' && workloadNames.has(name)),
  );
}

export type ReconcileRuntimeCloudSqlIamUserOptions = ReconcileRuntimeCloudSqlIamOptions;

/**
 * Legacy helper wrapper preserved for backward-compatible tests/callers.
 * Delegates to `reconcileRuntimeCloudSqlIamMembers`.
 */
export async function reconcileRuntimeCloudSqlIamUser(
  target: Target,
  shouldHaveRole: boolean,
  options: ReconcileRuntimeCloudSqlIamUserOptions = {},
): Promise<void> {
  const legacyMember = `serviceAccount:${legacyEnvironmentRuntimeServiceAccountEmail(
    target.organizationId,
    target.environmentId,
    target.projectId,
  )}`;
  await reconcileRuntimeCloudSqlIamMembers(
    target,
    shouldHaveRole ? [legacyMember] : [],
    [legacyMember],
    options,
  );
}
