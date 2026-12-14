// Cloud Run reads shared by discovery, deployments and Day-2 operations: waiting on an operation, a
// migration run's outcome, conditions, traffic and who may call a service.
import type { ObservedCondition, ObservedServiceAuthentication, ObservedServiceTrafficAllocation } from '@soldeck/core';
import {
  type CloudRunCondition,
  type CloudRunExecutionResource,
  type CloudRunRevisionResource,
  type CloudRunTrafficTarget,
  type LongRunningOperation,
  shortResourceName,
  sleep,
} from './gcp-resource-shapes';
import type { GcpUserTokenProvider } from './gcp-token-provider';
import { GcpApiError } from './gcp-api-error';

export function migrationExecutionOutcome(operation: LongRunningOperation<CloudRunExecutionResource>) {
  if (operation.done !== true) return 'running';
  const result = operation.response;
  if (operation.error || (result?.failedCount ?? 0) > 0 || (result?.cancelledCount ?? 0) > 0 ||
      result?.conditions?.some(condition => condition.type === 'Completed' && condition.state === 'CONDITION_FAILED')) return 'failed';
  const succeeded = result?.succeededCount ?? 0;
  if (result?.conditions?.some(condition => condition.type === 'Completed' && condition.state === 'CONDITION_SUCCEEDED') ||
      (succeeded > 0 && (!result?.taskCount || succeeded === result.taskCount) && !result?.runningCount)) return 'succeeded';
  return 'unavailable';
}

export async function pollCloudRunOperation<TResponse = Record<string, unknown>>(
  tokenProvider: GcpUserTokenProvider,
  projectId: string,
  operation: LongRunningOperation<TResponse>,
  pollIntervalMs: number,
  maxPollAttempts: number,
  throwTerminalError = true,
): Promise<LongRunningOperation<TResponse>> {
  let current = operation;
  let attempts = 0;

  while (!current.done) {
    if (!current.name) {
      throw new GcpApiError('Cloud Run operation response did not include an operation name.', 500, 'run.googleapis.com');
    }
    if (attempts >= maxPollAttempts) {
      throw new GcpApiError(`Timed out waiting for Cloud Run operation ${current.name}.`, 504, current.name);
    }
    attempts += 1;
    await sleep(pollIntervalMs);
    current = await tokenProvider.requestJson<LongRunningOperation<TResponse>>(
      projectId,
      `https://run.googleapis.com/v2/${current.name}`,
    );
  }

  if (current.error && throwTerminalError) {
    throw new GcpApiError(
      current.error.message ?? `Cloud Run operation ${current.name ?? ''} failed.`,
      current.error.code ?? 500,
      current.name ?? 'run.googleapis.com',
    );
  }

  return current;
}

export function observeCloudRunConditions(conditions: CloudRunCondition[] = []): ObservedCondition[] {
  return conditions.map(({ type, state, reason, revisionReason, executionReason, message }) => ({
    type: type ?? 'UNKNOWN',
    state: state ?? 'UNKNOWN',
    reason: reason ?? revisionReason ?? executionReason,
    message,
  }));
}

export function observeCloudRunTraffic(entries: CloudRunTrafficTarget[] = []): ObservedServiceTrafficAllocation[] {
  return entries.map(({ type, revision, percent, tag, uri }) => ({
    type: type === 'TRAFFIC_TARGET_ALLOCATION_TYPE_LATEST' ? 'latest'
      : type === 'TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION' ? 'revision'
      : 'unknown',
    revision: shortResourceName(revision) || undefined,
    percent: percent ?? 0,
    tag,
    uri,
  }));
}

export function observeServiceAuthentication(
  invokerIamDisabled: boolean | undefined,
  allUsersInvoker: boolean | undefined,
): ObservedServiceAuthentication {
  const evidence = { invokerIamDisabled, allUsersInvoker };
  if (invokerIamDisabled === true) {
    return {
      ...evidence,
      state: 'anonymous_allowed',
      evidence: 'invoker_check_disabled',
      detail: 'Invoker IAM check is disabled on this Cloud Run service (anonymous requests are allowed within ingress rules).',
    };
  }
  if (allUsersInvoker === true) {
    return {
      ...evidence,
      state: 'anonymous_allowed',
      evidence: 'direct_service_policy',
      detail: 'The Service IAM policy directly grants Cloud Run invocation to allUsers. Ingress rules still apply.',
    };
  }
  if (allUsersInvoker === false) {
    return {
      ...evidence,
      state: 'unknown',
      evidence: 'direct_service_policy',
      detail: 'Soldeck could not tell whether this service is public. No direct public-access grant was found; inherited access rules were not checked.',
    };
  }
  return {
    ...evidence,
    state: 'unknown',
    evidence: 'unavailable',
    detail: 'The Service IAM policy could not be read. Verify policy access and inherited permissions in GCP Console.',
  };
}

export async function inspectAllUsersInvoker(
  tokenProvider: GcpUserTokenProvider,
  projectId: string,
  serviceUrl: string,
): Promise<boolean | undefined> {
  try {
    const policy = await tokenProvider.requestJson<{
      bindings?: Array<{ role?: string; members?: string[]; condition?: object }>;
    }>(projectId, `${serviceUrl}:getIamPolicy?options.requestedPolicyVersion=3`);
    return (policy.bindings ?? []).some(binding =>
      (binding.role === 'roles/run.invoker' || binding.role === 'roles/run.servicesInvoker') &&
      binding.members?.includes('allUsers') && !binding.condition,
    );
  } catch {
    return undefined;
  }
}

export function cloudRunServiceUrl(projectId: string, region: string, nativeName: string): string {
  return `https://run.googleapis.com/v2/projects/${encodeURIComponent(projectId)}/locations/${encodeURIComponent(region)}/services/${encodeURIComponent(nativeName)}`;
}

export function readyCloudRunRevision(revision: CloudRunRevisionResource): boolean {
  return revision.conditions?.some(condition => condition.type === 'Ready' && condition.state === 'CONDITION_SUCCEEDED') ?? false;
}
