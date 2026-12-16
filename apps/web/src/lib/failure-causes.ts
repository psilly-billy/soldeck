/**
 * Turns a raw failure message (from Google Cloud, Cloud Build, or Soldeck itself) into a
 * plain-language cause and a suggested next step for the inspector. Known errors point at the
 * page that fixes them (missing permission → Access & setup, missing bucket → Resources); anything
 * else gets a generic cause. The raw message is never shown here: the inspector keeps it under
 * "Technical details".
 *
 * Pure module: no React, no fetching.
 */
import { projectHref, workspaceHref } from './workspace-urls';

export interface FailureLink {
  label: string;
  href: string;
  /** Opens outside Soldeck (Google Cloud console). */
  external?: boolean;
}

export type FailureCauseKey =
  | 'billing'
  | 'container_start'
  | 'out_of_memory'
  | 'permission'
  | 'api_disabled'
  | 'bucket_missing'
  | 'quota'
  | 'build'
  | 'migration'
  | 'conflict'
  | 'not_found'
  | 'timeout'
  | 'unknown';

export interface FailureCause {
  key: FailureCauseKey;
  /** What went wrong, in plain language. */
  cause: string;
  /** What to do next. */
  nextStep: string;
  /** Where to do it, when Soldeck has a page for it. */
  action: FailureLink | null;
}

export interface FailureContext {
  /** Soldeck project record id (`cloud_targets.id`). */
  cloudTargetId?: string | null;
  environmentId?: string | null;
  /** GCP project ID, for links into the Google Cloud console. */
  projectId?: string | null;
  /** The phase that failed, when the record says so. */
  phase?: 'build' | 'migration' | 'rollout' | null;
  /** Link to the affected resource, used for conflicts. */
  resourceHref?: string | null;
  /** Link to the affected service's or job's logs, for a container that did not start or ran out of memory. */
  logsHref?: string | null;
}

// Google's wording when the project has no billing account, or its billing account is closed or off. These
// come as 403s ("billing account disabled") or 404s ("Billing account … is not found"), so they are
// checked before the permission and not-found rules.
const BILLING = /BILLING_DISABLED|billing account[^.\n]{0,80}(?:not found|disabled|closed|is not open)|billing (?:must|needs to) be enabled|requires billing|billing (?:to be|is not|has not been|isn't) enabled|billing is disabled|billing is turned off|has no billing account|enable billing on project/i;
// Cloud Run's out-of-memory wording ("Memory limit of 512 MiB exceeded with 530 MiB used", "OOMKilled").
const OUT_OF_MEMORY = /memory limit[^.\n]{0,40}exceeded|exceeded[^.\n]{0,40}memory|out of memory|\bOOM(?:Killed)?\b/i;
// Cloud Run's "container did not start" wording. It names the "allocated timeout", so it is checked
// before the timeout rule: trying again cannot help when the container exits or listens elsewhere.
const CONTAINER_START = /failed to start and (?:then )?listen on the port|container failed to start|listen(?:ing)? on the port defined|startup (?:TCP |HTTP |gRPC )?probe failed|failed the configured startup probe|PORT=\d+[^\n]{0,160}allocated timeout/i;
const PERMISSION = /permission|PERMISSION_DENIED|\b403\b|forbidden|not authori[sz]ed|unauthori[sz]ed|iam\.serviceAccounts\.actAs|does not have [\w.]+ access/i;
const API_DISABLED = /SERVICE_DISABLED|accessNotConfigured|has not been used in project|API has not been (?:used|enabled)|API is (?:not enabled|disabled)|enable it by visiting|\bAPI(?: \([\w.-]+\))? is turned off\b/i;
const BUCKET_MISSING = /NoSuchBucket|specified bucket does not exist|bucket[^.\n]{0,80}(?:does not exist|not found|was not found)/i;
const QUOTA = /quota|RESOURCE_EXHAUSTED|rate ?limit|too many requests|\b429\b/i;
const BUILD = /cloud ?build|build (?:step )?failed|failed to build|docker(?:file)? build|buildpacks?/i;
const MIGRATION = /migration/i;
const CONFLICT = /etag|precondition|FAILED_PRECONDITION|\b409\b|conflict|\bABORTED\b|changed (?:since|while|during)/i;
const NOT_FOUND = /NOT_FOUND|not found|\b404\b|does not exist|no longer exists/i;
const TIMEOUT = /timed? ?out|took too long|deadline|DEADLINE_EXCEEDED|ETIMEDOUT|ECONNRESET|socket hang up|\bUNAVAILABLE\b|\b503\b|\b504\b/i;

function accessLink(context: FailureContext): FailureLink | null {
  if (!context.cloudTargetId) return null;
  return { label: 'Open Access & setup', href: projectHref(context.cloudTargetId, { tab: 'access', env: context.environmentId ?? undefined }) };
}

function billingLink(context: FailureContext): FailureLink | null {
  if (!context.cloudTargetId) return null;
  return { label: 'Open Cost & Billing', href: projectHref(context.cloudTargetId, { tab: 'billing', env: context.environmentId ?? undefined }) };
}

/** The service's logs, or the service itself when Soldeck has no logs link. */
function logsLink(context: FailureContext): FailureLink | null {
  if (context.logsHref) return { label: 'Open logs', href: context.logsHref };
  if (context.resourceHref) return { label: 'Open the service', href: context.resourceHref };
  return null;
}

function apisLink(context: FailureContext): FailureLink | null {
  if (!context.cloudTargetId) return null;
  return { label: 'Open APIs', href: projectHref(context.cloudTargetId, { tab: 'apis', env: context.environmentId ?? undefined }) };
}

function resourcesLink(context: FailureContext, kind?: 'bucket'): FailureLink | null {
  if (!context.cloudTargetId) return null;
  return {
    label: 'Open Resources',
    href: workspaceHref(context.cloudTargetId, context.environmentId ?? null, { tab: 'resources', ...(kind ? { kind } : {}) }),
  };
}

/** Plain-language cause and next step for a failure message. Never throws. */
export function describeFailure(message: string | null | undefined, context: FailureContext = {}): FailureCause {
  const text = (message ?? '').trim();
  if (BILLING.test(text)) {
    return {
      key: 'billing',
      cause: 'Billing is turned off for this Google Cloud project, or it has no billing account.',
      nextStep: 'Link an open billing account to the project (Cost & Billing links to the Google Cloud billing page), then try again.',
      action: billingLink(context),
    };
  }
  if (API_DISABLED.test(text)) {
    return {
      key: 'api_disabled',
      cause: 'A Google Cloud API this needs is turned off in the project.',
      nextStep: 'Turn the API on, then try again.',
      action: apisLink(context),
    };
  }
  if (PERMISSION.test(text)) {
    return {
      key: 'permission',
      cause: 'Your Google account is missing a permission in this Google Cloud project.',
      nextStep: 'Get the missing role from a project Owner (or add it on the Access page if you can), then try again.',
      action: accessLink(context),
    };
  }
  if (BUCKET_MISSING.test(text)) {
    return {
      key: 'bucket_missing',
      cause: 'The Cloud Storage bucket it uses no longer exists.',
      nextStep: 'Check the bucket in Resources, or choose another one, then try again.',
      action: resourcesLink(context, 'bucket'),
    };
  }
  if (QUOTA.test(text)) {
    return {
      key: 'quota',
      cause: 'A Google Cloud quota or rate limit was reached.',
      nextStep: 'Wait a few minutes and try again, or ask Google Cloud for a higher quota.',
      action: context.projectId
        ? { label: 'Open quotas in Google Cloud', href: `https://console.cloud.google.com/iam-admin/quotas?project=${encodeURIComponent(context.projectId)}`, external: true }
        : null,
    };
  }
  if (context.phase === 'build' || (!context.phase && BUILD.test(text))) {
    return {
      key: 'build',
      cause: 'The container image did not build.',
      nextStep: 'Check the build output under Technical details, fix the code, then deploy again.',
      action: null,
    };
  }
  if (context.phase === 'migration' || (!context.phase && MIGRATION.test(text))) {
    return {
      key: 'migration',
      cause: 'The pre-deploy migration did not finish, so the new version was not rolled out.',
      nextStep: 'Check the migration output under Technical details, fix it, then deploy again.',
      action: null,
    };
  }
  if (OUT_OF_MEMORY.test(text)) {
    return {
      key: 'out_of_memory',
      cause: 'The container used more memory than the service allows, so Cloud Run stopped it.',
      nextStep: 'Check the logs to see what used the memory. Then give the service more Memory in its settings, or make the app use less, and deploy again.',
      action: logsLink(context),
    };
  }
  if (CONTAINER_START.test(text)) {
    return {
      key: 'container_start',
      cause: 'The container did not start: it stopped on its own, or it listens on a different port than the service\'s Port setting.',
      nextStep: 'Check the logs for why it stopped. Make sure the service\'s Port matches the port the app listens on (8080 unless you changed it), then deploy again. Trying again without a change will not help.',
      action: logsLink(context),
    };
  }
  if (CONFLICT.test(text)) {
    return {
      key: 'conflict',
      cause: 'The resource changed in Google Cloud while Soldeck was updating it.',
      nextStep: 'Review its current state, then try again.',
      action: context.resourceHref ? { label: 'Open the resource', href: context.resourceHref } : null,
    };
  }
  if (NOT_FOUND.test(text)) {
    return {
      key: 'not_found',
      cause: 'Something it needs no longer exists in Google Cloud.',
      nextStep: 'Sync the project so Soldeck sees the current resources, then try again.',
      action: resourcesLink(context),
    };
  }
  if (TIMEOUT.test(text)) {
    return {
      key: 'timeout',
      cause: 'Google Cloud did not respond in time.',
      nextStep: 'Try again in a few minutes.',
      action: null,
    };
  }
  return {
    key: 'unknown',
    cause: 'Soldeck could not finish this.',
    nextStep: 'The full error message is under Technical details. Try again, or check the resource in Google Cloud.',
    action: null,
  };
}
