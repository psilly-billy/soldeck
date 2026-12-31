/**
 * Alerts of an Environment: one Cloud Monitoring alert policy that watches one service, job or
 * database Soldeck created in the same Environment and emails up to five people when it fires. An
 * uptime alert also makes an uptime check of the service. Every address gets one email notification
 * channel per environment, shared by the environment's alerts. The module
 * (infra/opentofu/serverless-core/monitoring.tf) builds the policies from these settings.
 */
import { InvalidManagedResource, serviceDomainsOnly, serviceLoadBalancerDomains } from './managed-resources';
import { GLOBAL_PRICES } from './gcp-prices';

export type AlertTargetType = 'service' | 'job' | 'database';
export type AlertConditionId = 'uptime' | 'error_rate' | 'latency' | 'failed_run' | 'cpu' | 'memory' | 'disk';

export interface AlertSpec {
  /** Same naming rule as the other kinds; unique among alerts of the environment. */
  name: string;
  /** The service, job or database of this environment it watches, by name. */
  target: { type: AlertTargetType; name: string };
  condition: AlertConditionId;
  /** Only for conditions that take one; stored only when it differs from the default. */
  threshold?: number;
  /** Only for `uptime`: where on the service the check opens. Stored only when it is not `/`. */
  path?: string;
  /** 1 to 5 addresses, lowercase, sorted, each once. */
  emails: string[];
}

export interface AlertConditionInfo {
  targetType: AlertTargetType;
  label: string;
  description: string;
  threshold?: { unit: string; defaultValue: number; min: number; max: number };
  takesPath?: true;
}

/**
 * What each condition watches. The descriptions say what the module (monitoring.tf) builds: an
 * uptime check every minute from three places, alerting when more than one fails for 5 minutes;
 * every other condition looks at 5 minutes of Google's own metrics.
 */
export const ALERT_CONDITIONS: Record<AlertConditionId, AlertConditionInfo> = {
  uptime: {
    targetType: 'service', label: 'Not answering',
    description: 'Google opens the service every minute from three places. The alert fires when it does not answer with success from more than one of them for 5 minutes.',
    takesPath: true,
  },
  error_rate: {
    targetType: 'service', label: 'Server errors',
    description: 'The share of requests that ended with a server error (5xx) over 5 minutes is above the threshold.',
    threshold: { unit: '%', defaultValue: 5, min: 1, max: 100 },
  },
  latency: {
    targetType: 'service', label: 'Slow responses',
    description: 'The slowest 5% of requests over 5 minutes took longer than the threshold.',
    threshold: { unit: 'ms', defaultValue: 2000, min: 100, max: 60000 },
  },
  failed_run: {
    targetType: 'job', label: 'Failed run',
    description: 'A run of the job ended in failure.',
  },
  cpu: {
    targetType: 'database', label: 'High CPU',
    description: 'The database used more than the threshold of its CPU for 5 minutes.',
    threshold: { unit: '%', defaultValue: 80, min: 1, max: 100 },
  },
  memory: {
    targetType: 'database', label: 'High memory',
    description: 'The database used more than the threshold of its memory for 5 minutes.',
    threshold: { unit: '%', defaultValue: 90, min: 1, max: 100 },
  },
  disk: {
    targetType: 'database', label: 'Disk filling up',
    description: 'The database disk was fuller than the threshold for 5 minutes.',
    threshold: { unit: '%', defaultValue: 85, min: 1, max: 100 },
  },
};

const CONDITION_IDS = Object.keys(ALERT_CONDITIONS) as AlertConditionId[];
const TARGET_TYPES: readonly AlertTargetType[] = ['service', 'job', 'database'];

/** The conditions that can watch this kind of resource, in the order the form offers them. */
export function alertConditionsFor(targetType: AlertTargetType): AlertConditionId[] {
  return CONDITION_IDS.filter(id => ALERT_CONDITIONS[id].targetType === targetType);
}

export const MAX_ALERT_EMAILS = 5;

export const ALERT_LIMITS = {
  /**
   * Alerts in one environment. Google allows 2,000 alert policies and 100 uptime checks per project
   * (https://docs.cloud.google.com/monitoring/quotas); 20 leaves room for other environments and
   * for policies made outside Soldeck.
   */
  maxAlertsPerEnvironment: 20,
  /** Characters of an uptime path, the leading `/` included. */
  maxPathLength: 200,
  /** Characters of one email address. */
  maxEmailLength: 254,
} as const;

/**
 * Adding an alert. One permission stands for the set an alert needs (its notification channels and
 * uptime check): the roles that hold it with the others (`roles/monitoring.editor`,
 * `roles/monitoring.admin`, Editor, Owner) hold them all. `roles/monitoring.alertPolicyEditor` holds
 * only this one, and Google then refuses the channels when the change is applied.
 */
export const ALERT_PERMISSION = 'monitoring.alertPolicies.create';

/** Runs of one uptime check a month: every minute, from three places, over 30 days (monitoring.tf). */
export const UPTIME_CHECK_RUNS_A_MONTH = 60 * 24 * 30 * 3;

/**
 * What alerts cost, from https://cloud.google.com/stackdriver/pricing as read on 2026-12-30
 * (`GLOBAL_PRICES` in gcp-prices.ts holds the numbers). Nothing is charged per alert today, so an
 * alert has no fixed cost line; uptime checks are charged by use beyond a free allowance per project.
 */
export const ALERT_COST_NOTE = 'Alerts are free today. An uptime check runs about '
  + `${(Math.round(UPTIME_CHECK_RUNS_A_MONTH / 10_000) * 10_000).toLocaleString('en-US')} times a month. A project gets ${GLOBAL_PRICES.uptimeCheckFreeRuns / 1_000_000} million runs a month free, `
  + `about ${Math.floor(GLOBAL_PRICES.uptimeCheckFreeRuns / UPTIME_CHECK_RUNS_A_MONTH)} checks, then `
  + `$${GLOBAL_PRICES.uptimeCheckThousandRuns.toFixed(2)} per 1,000 runs. From September 2027 at the earliest, Google plans to charge `
  + `$${GLOBAL_PRICES.alertConditionMonthFrom2027.toFixed(2)} a month for each alert that is not an uptime alert.`;

/** How the change preview names what an alert makes in Google Cloud, before the alert's name. */
export const ALERT_PLAN_LABELS = {
  policy: 'Alert',
  uptimeCheck: 'Uptime check of Alert',
  channel: 'Email address for alerts',
} as const;

const resourceName = /^[a-z](?:[a-z0-9-]{0,46}[a-z0-9])?$/;
const emailPattern = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** Why an alert cannot have this name, or null. */
export function alertNameProblem(name: unknown): string | null {
  if (typeof name !== 'string' || !resourceName.test(name)) {
    return 'Use a name of up to 48 lowercase letters, numbers or hyphens. Start with a letter and end with a letter or number.';
  }
  return null;
}

/** Why an uptime path cannot be used, or null. */
export function alertPathProblem(path: unknown): string | null {
  if (typeof path !== 'string' || !path.startsWith('/') || path.length > ALERT_LIMITS.maxPathLength
      || /[?#\s"\\]/.test(path) || [...path].some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)) {
    return `Enter a path that starts with / and has at most ${ALERT_LIMITS.maxPathLength} characters, without ? or # or spaces.`;
  }
  return null;
}

function parseEmails(input: unknown): string[] {
  const message = `Enter 1 to ${MAX_ALERT_EMAILS} email addresses to send the alert to.`;
  if (!Array.isArray(input) || input.length === 0) throw new InvalidManagedResource(message);
  const emails = input.map(item => {
    if (typeof item !== 'string') throw new InvalidManagedResource(message);
    const email = item.trim().toLowerCase();
    if (email.length > ALERT_LIMITS.maxEmailLength || !emailPattern.test(email)) {
      throw new InvalidManagedResource(`${item.trim() || 'An empty value'} is not an email address. Enter addresses like name@example.com.`);
    }
    return email;
  });
  const unique = [...new Set(emails)].sort();
  if (unique.length > MAX_ALERT_EMAILS) throw new InvalidManagedResource(message);
  return unique;
}

/**
 * Validates an Alert spec. The threshold is kept only when it differs from the condition's default
 * and the path only when it is not `/`, so equal settings compare equal. Whether the target is a
 * service, job or database Soldeck created in the environment is asked when the alert is saved
 * (packages/db).
 */
export function parseAlertSpec(input: unknown): AlertSpec {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new InvalidManagedResource('Provide an alert configuration.');
  }
  const fields = input as Record<string, unknown>;
  if (Object.keys(fields).some(key => !['name', 'target', 'condition', 'threshold', 'path', 'emails'].includes(key))) {
    throw new InvalidManagedResource('Alert settings contain an unknown field.');
  }
  const nameProblem = alertNameProblem(fields.name);
  if (nameProblem) throw new InvalidManagedResource(nameProblem);

  const target = fields.target;
  if (!target || typeof target !== 'object' || Array.isArray(target)
      || Object.keys(target).some(key => key !== 'type' && key !== 'name')) {
    throw new InvalidManagedResource('Choose the service, job or database the alert watches.');
  }
  const { type, name: targetName } = target as { type?: unknown; name?: unknown };
  if (!TARGET_TYPES.includes(type as AlertTargetType) || typeof targetName !== 'string' || !resourceName.test(targetName)) {
    throw new InvalidManagedResource('Choose the service, job or database the alert watches.');
  }
  const targetType = type as AlertTargetType;

  const condition = fields.condition as AlertConditionId;
  if (typeof condition !== 'string' || !CONDITION_IDS.includes(condition)) {
    throw new InvalidManagedResource('Choose what the alert watches for.');
  }
  const info = ALERT_CONDITIONS[condition];
  if (info.targetType !== targetType) {
    throw new InvalidManagedResource(`${info.label} can only watch a ${info.targetType}. Choose a ${info.targetType}, or another condition.`);
  }

  let threshold: number | undefined;
  if (fields.threshold !== undefined && fields.threshold !== null) {
    if (!info.threshold) throw new InvalidManagedResource(`${info.label} has no threshold. Leave it out.`);
    const { min, max, unit } = info.threshold;
    const value = fields.threshold;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
      throw new InvalidManagedResource(`Enter a whole number from ${min} to ${max} ${unit === '%' ? 'percent' : 'milliseconds'} for the threshold.`);
    }
    if (value !== info.threshold.defaultValue) threshold = value;
  }

  let path: string | undefined;
  if (fields.path !== undefined && fields.path !== null && fields.path !== '' && fields.path !== '/') {
    if (!info.takesPath) throw new InvalidManagedResource('Only an uptime alert checks a path. Leave the path out.');
    const problem = alertPathProblem(fields.path);
    if (problem) throw new InvalidManagedResource(problem);
    path = fields.path as string;
  }

  const emails = parseEmails(fields.emails);
  return {
    name: fields.name as string,
    target: { type: targetType, name: targetName },
    condition,
    ...(threshold === undefined ? {} : { threshold }),
    ...(path === undefined ? {} : { path }),
    emails,
  };
}

/** The threshold an alert uses: its own, or its condition's default. Null for a condition without one. */
export function alertThreshold(spec: Pick<AlertSpec, 'condition' | 'threshold'>): number | null {
  const info = ALERT_CONDITIONS[spec.condition]?.threshold;
  if (!info) return null;
  return spec.threshold ?? info.defaultValue;
}

const KIND_WORDS: Record<AlertTargetType, string> = { service: 'Service', job: 'Job', database: 'Database' };

/** What an alert watches, without whom it emails: "Service web: Server errors above 5%". */
export function alertWatchSummary(spec: Pick<AlertSpec, 'target' | 'condition' | 'threshold' | 'path'>): string {
  const info = ALERT_CONDITIONS[spec.condition];
  const threshold = alertThreshold(spec);
  const what = info.takesPath
    ? `${info.label} at ${spec.path ?? '/'}`
    : threshold === null ? info.label : `${info.label} above ${threshold.toLocaleString('en-US')}${info.threshold!.unit === '%' ? '%' : ' ms'}`;
  return `${KIND_WORDS[spec.target.type]} ${spec.target.name}: ${what}`;
}

/** One line for lists: "Service web: Server errors above 5%. Emails ann@example.com and 1 more." */
export function alertSummary(spec: AlertSpec): string {
  const [first, ...rest] = spec.emails;
  const to = first === undefined ? 'Emails nobody' : `Emails ${first}${rest.length ? ` and ${rest.length} more` : ''}`;
  return `${alertWatchSummary(spec)}. ${to}.`;
}

/** The Alert spec stored for a resource, or null when it is not one. */
function storedAlert(resource: { resourceType: string; spec: unknown }): AlertSpec | null {
  if (resource.resourceType !== 'alert' || !resource.spec || typeof resource.spec !== 'object') return null;
  const target = (resource.spec as { target?: unknown }).target;
  if (!target || typeof target !== 'object') return null;
  return resource.spec as AlertSpec;
}

/** The alerts among these resources that watch the named service, job or database. */
export function alertsWatching(
  resources: readonly { resourceType: string; spec: unknown }[], targetType: AlertTargetType, targetName: string,
): AlertSpec[] {
  return resources.flatMap(resource => {
    const alert = storedAlert(resource);
    return alert && alert.target.type === targetType && alert.target.name === targetName ? [alert] : [];
  });
}

/** Every address an environment's alerts email, each once, sorted: one notification channel each. */
export function alertEmails(alerts: readonly Pick<AlertSpec, 'emails'>[]): string[] {
  return [...new Set(alerts.flatMap(alert => alert.emails))].sort();
}

/** An Internal service cannot be checked: uptime checks come from the internet. */
export const UPTIME_INTERNAL_SERVICE = 'This service is Internal, and uptime checks come from the internet, so they cannot reach it. '
  + 'Watch its server errors or slow responses instead.';
/** A service that needs sign-in and answers only on its domains: the check signs in only on run.app. */
export const UPTIME_SIGNED_IN_DOMAINS_ONLY = 'This service needs sign-in and answers only on its domains. '
  + 'An uptime check can sign in only on its run.app address. Make it Public, let it answer on its run.app address too, '
  + 'or watch its server errors instead.';

/**
 * Why this service cannot have an uptime check, or null. A check runs from Google's checkers on the
 * internet: an Internal service refuses them (a private check needs Service Directory and an
 * internal load balancer, which Soldeck does not make). A check of the run.app address signs in as
 * Google's monitoring agent, which may call any service of the project; a check of a domain cannot
 * sign in, so a service that answers only on its domains must be Public.
 */
export function uptimeCheckProblem(serviceSpec: unknown): string | null {
  if (!serviceSpec || typeof serviceSpec !== 'object') return null;
  const { ingress, allowUnauthenticated } = serviceSpec as { ingress?: unknown; allowUnauthenticated?: unknown };
  if (ingress === 'private') return UPTIME_INTERNAL_SERVICE;
  if (serviceDomainsOnly(serviceSpec) && allowUnauthenticated !== true) return UPTIME_SIGNED_IN_DOMAINS_ONLY;
  return null;
}

/**
 * Where the uptime check of a service goes: its run.app address (Google signs in when the service
 * is not Public), or its first domain for a Public service that answers only on its domains. Null
 * when it cannot be checked (`uptimeCheckProblem`). The module makes the same choice.
 */
export function uptimeCheckTarget(serviceSpec: unknown): { kind: 'run_app'; signIn: boolean } | { kind: 'domain'; host: string } | null {
  if (uptimeCheckProblem(serviceSpec) || !serviceSpec || typeof serviceSpec !== 'object') return null;
  if (serviceDomainsOnly(serviceSpec)) {
    // Alphabetical, as monitoring.tf sorts them, so a spec saved in another order checks the same host.
    const [host] = [...serviceLoadBalancerDomains(serviceSpec)].sort();
    return host ? { kind: 'domain', host } : null;
  }
  return { kind: 'run_app', signIn: (serviceSpec as { allowUnauthenticated?: unknown }).allowUnauthenticated !== true };
}
