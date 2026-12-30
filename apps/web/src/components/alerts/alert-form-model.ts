/**
 * Pure form state, validation and spec builder for Cloud Monitoring alerts.
 * Mirrors packages/core/src/alerts.ts so invalid settings are caught before anything leaves the browser.
 */
import type { ManagedResource } from '@soldeck/core';
import {
  ALERT_CONDITIONS,
  ALERT_COST_NOTE,
  ALERT_LIMITS,
  ALERT_PERMISSION,
  MAX_ALERT_EMAILS,
  alertConditionsFor,
  alertNameProblem,
  alertPathProblem,
  parseAlertSpec,
  uptimeCheckProblem,
  type AlertConditionId,
  type AlertSpec,
  type AlertTargetType,
} from '../../../../../packages/core/src/alerts';
import { errorMessage } from '@/lib/api';
import type { WorkspaceResource } from '@/components/workspace/model';

export { ALERT_COST_NOTE, ALERT_LIMITS, ALERT_PERMISSION, MAX_ALERT_EMAILS };

const EMAIL_PATTERN = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

export interface AlertTargetOption {
  type: AlertTargetType;
  name: string;
  /** Stored spec of a service target, used to check whether uptime checks are allowed on it. */
  serviceSpec?: Record<string, unknown>;
  /** True when the saved target no longer exists in this environment (shown in edit mode). */
  removed?: boolean;
}

export interface AlertFormValues {
  name: string;
  /** Encoded as `<type>:<name>`, or empty while no target is chosen. */
  targetKey: string;
  condition: AlertConditionId | '';
  /** Empty means the condition's default threshold. */
  threshold: string;
  /** Empty or `/` means the default `/`. Applies only to `uptime`. */
  path: string;
  /** One email address per line (commas also split entries). */
  emails: string;
}

export const ALERT_CREATE_DESCRIPTION =
  'A Google Cloud Monitoring alert that watches one service, job or database in this environment and emails you when it fires.';

/** Encodes a target kind and name for a single `<select>` value. */
export function encodeAlertTarget(type: AlertTargetType, name: string): string {
  return `${type}:${name}`;
}

/** Decodes `<type>:<name>` back into a target object, or null. */
export function decodeAlertTarget(key: string): { type: AlertTargetType; name: string } | null {
  const index = key.indexOf(':');
  if (index <= 0) return null;
  const type = key.slice(0, index);
  const name = key.slice(index + 1);
  if ((type !== 'service' && type !== 'job' && type !== 'database') || !name) return null;
  return { type, name };
}

/** Why an uptime check cannot watch this service, or null when allowed. */
export function uptimeProblemForService(serviceSpec: unknown): string | null {
  return uptimeCheckProblem(serviceSpec);
}

/** Counts live alerts in the environment (matching the server limit). */
export function countEnvironmentAlerts(managed: readonly ManagedResource[]): number {
  return managed.filter(item =>
    item.resourceType === 'alert'
    && !item.releasedAt
    && !(item.status === 'healthy' && !item.appliedSpec),
  ).length;
}

/** Splits email input lines, trims, lowercases, deduplicates and sorts them. */
export function parseAlertEmails(raw: string): string[] {
  const parts = raw
    .split(/[\r\n,]+/)
    .map(item => item.trim().toLowerCase())
    .filter(Boolean);
  return [...new Set(parts)].sort();
}

export function isValidEmailAddress(email: string): boolean {
  return email.length <= ALERT_LIMITS.maxEmailLength && EMAIL_PATTERN.test(email);
}

/** Picks the first allowed condition for a target kind, skipping `uptime` when disabled for that service. */
export function defaultConditionForTarget(targetType: AlertTargetType, serviceSpec?: unknown): AlertConditionId | '' {
  const conditions = alertConditionsFor(targetType);
  for (const id of conditions) {
    if (id === 'uptime' && targetType === 'service' && uptimeProblemForService(serviceSpec) !== null) continue;
    return id;
  }
  return conditions[0] ?? '';
}

function isTargetType(value: unknown): value is AlertTargetType {
  return value === 'service' || value === 'job' || value === 'database';
}

/** Defaults for a new alert, or the saved spec when editing (or pre-filling from a watched resource). */
export function initialAlertValues(
  resource?: WorkspaceResource,
  initialSpec?: Record<string, unknown>,
  targetOptions: readonly AlertTargetOption[] = [],
): AlertFormValues {
  const spec = resource?.managed?.spec ?? initialSpec ?? {};
  const name = resource?.name ?? (typeof spec.name === 'string' ? spec.name : '');
  const rawTarget = spec.target && typeof spec.target === 'object' ? (spec.target as Record<string, unknown>) : null;
  const target = rawTarget && isTargetType(rawTarget.type) && typeof rawTarget.name === 'string' && rawTarget.name
    ? { type: rawTarget.type, name: rawTarget.name }
    : null;
  const targetKey = target ? encodeAlertTarget(target.type, target.name) : '';
  const matchedOption = target
    ? targetOptions.find(option => option.type === target.type && option.name === target.name)
    : undefined;

  const allowedConditions = target ? alertConditionsFor(target.type) : [];
  const rawCondition = typeof spec.condition === 'string' ? (spec.condition as AlertConditionId) : '';
  const condition: AlertConditionId | '' = rawCondition && allowedConditions.includes(rawCondition)
    ? rawCondition
    : target
      ? defaultConditionForTarget(target.type, matchedOption?.serviceSpec)
      : '';

  const conditionMeta = condition ? ALERT_CONDITIONS[condition] : undefined;
  const rawThreshold = typeof spec.threshold === 'number' && Number.isFinite(spec.threshold) ? spec.threshold : undefined;
  const threshold = conditionMeta?.threshold && rawThreshold !== undefined && rawThreshold !== conditionMeta.threshold.defaultValue
    ? String(rawThreshold)
    : '';

  const rawPath = typeof spec.path === 'string' ? spec.path.trim() : '';
  const path = conditionMeta?.takesPath && rawPath && rawPath !== '/' ? rawPath : '';

  const emails = Array.isArray(spec.emails)
    ? spec.emails.filter((item): item is string => typeof item === 'string' && item.trim() !== '').join('\n')
    : '';

  return { name, targetKey, condition, threshold, path, emails };
}

/**
 * Request payload for POST /api/environments/{id}/alerts.
 * Omits `threshold` when blank or equal to the condition default, omits `path` when blank or `/`,
 * and trims, lowercases, deduplicates and sorts `emails`.
 */
export function buildAlertSpec(values: AlertFormValues): Record<string, unknown> {
  const target = decodeAlertTarget(values.targetKey);
  const condition = values.condition;
  const meta = condition ? ALERT_CONDITIONS[condition] : undefined;

  let threshold: number | undefined;
  if (meta?.threshold && values.threshold.trim() !== '') {
    const parsed = Number(values.threshold.trim());
    if (Number.isInteger(parsed) && parsed !== meta.threshold.defaultValue) {
      threshold = parsed;
    }
  }

  let path: string | undefined;
  if (meta?.takesPath) {
    const trimmed = values.path.trim();
    if (trimmed !== '' && trimmed !== '/') path = trimmed;
  }

  const emails = parseAlertEmails(values.emails);

  return {
    name: values.name,
    ...(target ? { target } : {}),
    ...(condition ? { condition } : {}),
    ...(threshold !== undefined ? { threshold } : {}),
    ...(path !== undefined ? { path } : {}),
    emails,
  };
}

/** Validates form values and parses them through `@soldeck/core`'s `parseAlertSpec`. */
export function parseAlertFormValues(
  values: AlertFormValues,
  options?: { targetServiceSpec?: unknown },
): { spec: AlertSpec } | { problem: string } {
  const nameProblem = alertNameProblem(values.name);
  if (nameProblem) return { problem: nameProblem };

  const target = decodeAlertTarget(values.targetKey);
  if (!target) {
    return { problem: 'Choose the service, job or database the alert watches.' };
  }
  const allowed = alertConditionsFor(target.type);
  if (!values.condition || !allowed.includes(values.condition)) {
    return { problem: 'Choose what the alert watches for.' };
  }
  if (values.condition === 'uptime' && target.type === 'service') {
    const uptimeReason = uptimeProblemForService(options?.targetServiceSpec);
    if (uptimeReason) return { problem: uptimeReason };
  }

  const meta = ALERT_CONDITIONS[values.condition];
  if (meta.threshold && values.threshold.trim() !== '') {
    const parsed = Number(values.threshold.trim());
    if (!Number.isInteger(parsed) || parsed < meta.threshold.min || parsed > meta.threshold.max) {
      return {
        problem: `Enter a whole number from ${meta.threshold.min} to ${meta.threshold.max} ${meta.threshold.unit === '%' ? 'percent' : 'milliseconds'} for the threshold.`,
      };
    }
  }

  if (meta.takesPath) {
    const trimmed = values.path.trim();
    if (trimmed !== '' && trimmed !== '/') {
      const pathProblem = alertPathProblem(trimmed);
      if (pathProblem) return { problem: pathProblem };
    }
  }

  const emails = parseAlertEmails(values.emails);
  if (emails.length === 0 || emails.length > MAX_ALERT_EMAILS) {
    return { problem: `Enter 1 to ${MAX_ALERT_EMAILS} email addresses to send the alert to.` };
  }
  const malformed = emails.find(email => !isValidEmailAddress(email));
  if (malformed) {
    return { problem: `${malformed} is not an email address. Enter addresses like name@example.com.` };
  }

  try {
    return { spec: parseAlertSpec(buildAlertSpec(values)) };
  } catch (error) {
    return { problem: errorMessage(error, 'Enter valid alert settings.') };
  }
}

/** Why the signed-in Google account cannot create or change alerts, or null. */
export function alertGate(gate: (permission: string) => string | null): string | null {
  return gate(ALERT_PERMISSION);
}
