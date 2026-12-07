import { isDeepStrictEqual } from 'node:util';
import { desiredTrafficConfigurationsMatch, effectiveTrafficMatches, type ServiceTrafficTarget } from '../../../packages/core/src/operations';
import type { TofuPlanView } from './structural-apply-recovery';

function pinnedTraffic(value: unknown): ServiceTrafficTarget[] | undefined {
  if (!Array.isArray(value) || !value.length) return;
  const entries: ServiceTrafficTarget[] = [];
  let total = 0;
  for (const target of value) {
    const percent = target?.percent ?? 0;
    if (target?.type !== 'TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION' ||
        typeof target.revision !== 'string' || !target.revision ||
        !Number.isInteger(percent) || percent < 0 || percent > 100) return;
    const revision = target.revision.slice(target.revision.lastIndexOf('/') + 1);
    if (!revision) return;
    entries.push({ type: 'revision', revision, percent, tag: target.tag || undefined });
    total += percent;
  }
  if (total === 100) return entries;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasUnknownValues(value: unknown): boolean {
  if (value === undefined || value === null || value === false) return false;
  if (Array.isArray(value)) return value.some(hasUnknownValues);
  if (isPlainObject(value)) return Object.values(value).some(hasUnknownValues);
  return true;
}

function sameOtherKeys(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  ignoredKey: string,
): boolean {
  const beforeKeys = Object.keys(before).filter(key => key !== ignoredKey);
  const afterKeys = Object.keys(after).filter(key => key !== ignoredKey);
  if (beforeKeys.length !== afterKeys.length) return false;
  for (const key of beforeKeys) {
    if (!Object.prototype.hasOwnProperty.call(after, key)) return false;
    if (!isDeepStrictEqual(before[key], after[key])) return false;
  }
  return true;
}

function isResourceBlockCpuIdleEnableOnly(before: unknown, after: unknown): boolean {
  if (!isPlainObject(before) || !isPlainObject(after)) return false;
  const beforeCpuIdle = before.cpu_idle;
  const afterCpuIdle = after.cpu_idle;
  if (afterCpuIdle !== true) return false;
  if (beforeCpuIdle !== false && beforeCpuIdle !== null && beforeCpuIdle !== undefined) return false;
  return sameOtherKeys(before, after, 'cpu_idle');
}

function isResourcesCpuIdleEnableOnly(before: unknown, after: unknown): boolean {
  if (isDeepStrictEqual(before, after)) return true;
  if (Array.isArray(before) && Array.isArray(after)) {
    if (before.length === 0 && after.length === 1) {
      return isResourceBlockCpuIdleEnableOnly({}, after[0]);
    }
    if (before.length !== after.length || before.length === 0) return false;
    return before.every((entry, index) =>
      isDeepStrictEqual(entry, after[index]) || isResourceBlockCpuIdleEnableOnly(entry, after[index]));
  }
  if ((before === undefined || before === null) && Array.isArray(after) && after.length === 1) {
    return isResourceBlockCpuIdleEnableOnly({}, after[0]);
  }
  if ((before === undefined || before === null) && isPlainObject(after)) {
    return isResourceBlockCpuIdleEnableOnly({}, after);
  }
  if (isPlainObject(before) && isPlainObject(after)) {
    return isResourceBlockCpuIdleEnableOnly(before, after);
  }
  return false;
}

function isTemplateChangeExempt(beforeTemplate: unknown, afterTemplate: unknown): boolean {
  if (isDeepStrictEqual(beforeTemplate, afterTemplate)) return true;
  if (!Array.isArray(beforeTemplate) || !Array.isArray(afterTemplate) || beforeTemplate.length !== afterTemplate.length) {
    return false;
  }
  for (let i = 0; i < beforeTemplate.length; i += 1) {
    const beforeEntry = beforeTemplate[i];
    const afterEntry = afterTemplate[i];
    if (isDeepStrictEqual(beforeEntry, afterEntry)) continue;
    if (!isPlainObject(beforeEntry) || !isPlainObject(afterEntry)) return false;
    if (!sameOtherKeys(beforeEntry, afterEntry, 'containers')) return false;
    const beforeContainers = beforeEntry.containers;
    const afterContainers = afterEntry.containers;
    if (!Array.isArray(beforeContainers) || !Array.isArray(afterContainers) ||
        beforeContainers.length !== afterContainers.length || beforeContainers.length === 0) {
      return false;
    }
    for (let j = 0; j < beforeContainers.length; j += 1) {
      const beforeContainer = beforeContainers[j];
      const afterContainer = afterContainers[j];
      if (isDeepStrictEqual(beforeContainer, afterContainer)) continue;
      if (!isPlainObject(beforeContainer) || !isPlainObject(afterContainer)) return false;
      if (!sameOtherKeys(beforeContainer, afterContainer, 'resources')) return false;
      if (!isResourcesCpuIdleEnableOnly(beforeContainer.resources, afterContainer.resources)) return false;
    }
  }
  return true;
}

export async function checkStructuralServiceTraffic(
  plan: TofuPlanView, project: string, region: string, token?: string, request = fetch,
) {
  for (const resource of plan.resource_changes ?? []) {
    if (resource.type !== 'google_cloud_run_v2_service') continue;
    const { actions, after, after_unknown: unknown } = resource.change;
    if (actions.includes('create') && actions.includes('delete')) {
      throw new Error('Replacing this Cloud Run Service would discard its serving revisions. Create a separate Service for the replacement.');
    }
    if (!actions.includes('update')) continue;
    const before = resource.change.before;
    // Unchanged templates keep the original rule exactly: any after_unknown.template entry still requires pinning.
    if (after && !unknown?.template && isDeepStrictEqual(before?.template, after.template)) continue;
    // Narrow exemption: the only template difference is cpu_idle false/unset -> true and nothing in it is unknown.
    if (after && !isDeepStrictEqual(before?.template, after.template) && !hasUnknownValues(unknown?.template) &&
        isTemplateChangeExempt(before?.template, after.template)) continue;
    const name = before?.name;
    const baseline = pinnedTraffic(before?.traffic);
    if (!baseline || typeof name !== 'string' || !name) {
      throw new Error('Pin Service traffic to explicit serving revisions in Traffic controls, then create a new plan.');
    }
    if (token === undefined) continue;
    const path = [project, region, name].map(encodeURIComponent);
    const response = await request('https://run.googleapis.com/v2/projects/' + path[0] +
      '/locations/' + path[1] + '/services/' + path[2], {
      headers: { Authorization: 'Bearer ' + token }, redirect: 'error', signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error('Could not verify serving revisions before OpenTofu apply (HTTP ' + response.status + ').');
    const service = await response.json();
    const desired = pinnedTraffic(service.traffic);
    const effective = pinnedTraffic(service.trafficStatuses);
    if (service.reconciling || !desired || !effective || !desiredTrafficConfigurationsMatch(baseline, desired) ||
        !effectiveTrafficMatches(baseline, effective)) {
      throw new Error('Service traffic changed or is still reconciling. Refresh the Service and create a new plan.');
    }
  }
}
