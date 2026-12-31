/**
 * What saving one resource needs from the signed-in Google account: the resource's own permission
 * and what the same change makes for it. The change runs as that account, so a control that saves
 * is disabled with the first missing permission (`gate(savePermissions(...))`), instead of the
 * person approving a change Google then refuses part way through.
 *
 * Only permissions in `ALL_CHECKED_PERMISSIONS` are returned: an unchecked one would always read as
 * missing. What cannot be told in advance (a bucket's grants, which Google decides per bucket) is
 * left to Google.
 */
import { ALERT_PERMISSION } from './alerts';
import {
  JOB_INVOKER_PERMISSION, PRIVATE_DNS_ZONE_PERMISSION, PRIVATE_NETWORK_PERMISSIONS, PUBSUB_TOPIC_PERMISSION, SCHEDULER_PERMISSION,
} from './gcp-permissions';
import { environmentHasPrivateServiceCalls, serviceCallsArePrivate } from './private-service-calls';

/** Every service and job gets its own runtime service account; a scheduled job also gets one that starts it. */
export const RUNTIME_ACCOUNT_PERMISSION = 'iam.serviceAccounts.create';
/** A database's bound services and jobs get their Cloud SQL roles on the project's access policy. */
export const PROJECT_IAM_PERMISSION = 'resourcemanager.projects.setIamPolicy';

export type SavedResourceKind = 'service' | 'job' | 'database' | 'secret' | 'bucket' | 'topic' | 'alert';

interface ResourceLike { resourceType: string; spec: unknown }

function field(spec: unknown, name: string): unknown {
  return spec && typeof spec === 'object' ? (spec as Record<string, unknown>)[name] : undefined;
}

function names(spec: unknown, name: string): string[] {
  const value = field(spec, name);
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

const OWN_PERMISSION: Record<SavedResourceKind, { create: string; update: string | null }> = {
  service: { create: 'run.services.create', update: 'run.services.update' },
  job: { create: 'run.jobs.create', update: 'run.jobs.update' },
  database: { create: 'cloudsql.instances.create', update: 'cloudsql.instances.update' },
  // Google decides a secret's and a bucket's settings per resource: nothing to check for an edit.
  secret: { create: 'secretmanager.secrets.create', update: null },
  bucket: { create: 'storage.buckets.create', update: null },
  topic: { create: PUBSUB_TOPIC_PERMISSION, update: PUBSUB_TOPIC_PERMISSION },
  alert: { create: ALERT_PERMISSION, update: ALERT_PERMISSION },
};

/**
 * The permissions saving `spec` needs. `applied` is what Soldeck last applied for this resource
 * (missing for a new one). `environment` is every other resource of the environment as last
 * applied: it tells whether the environment's private network and its private DNS zone exist.
 */
export function savePermissions(input: {
  kind: SavedResourceKind;
  spec: unknown;
  applied?: unknown;
  environment: readonly ResourceLike[];
}): string[] {
  const { kind, spec, applied, environment } = input;
  const isNew = applied === undefined || applied === null;
  const own = OWN_PERMISSION[kind];
  const needed: (string | null)[] = [isNew ? own.create : own.update];
  const privateCalls = environmentHasPrivateServiceCalls(environment);
  const hasNetwork = privateCalls || environment.some(resource => resource.resourceType === 'database');
  if ((kind === 'service' || kind === 'job') && isNew) needed.push(RUNTIME_ACCOUNT_PERMISSION);
  if (kind === 'job' && field(spec, 'schedule') && !field(applied, 'schedule')) {
    needed.push(SCHEDULER_PERMISSION, JOB_INVOKER_PERMISSION, RUNTIME_ACCOUNT_PERMISSION);
  }
  // An Internal service's first caller makes the private DNS zone for run.app, on the private network.
  if (kind === 'service' && serviceCallsArePrivate(spec) && !privateCalls) {
    needed.push(PRIVATE_DNS_ZONE_PERMISSION, ...(hasNetwork ? [] : [PRIVATE_NETWORK_PERMISSIONS[0]!]));
  }
  if (kind === 'database') {
    // The first database makes the network and the private service connection its address comes through.
    if (isNew && !hasNetwork) needed.push(...PRIVATE_NETWORK_PERMISSIONS);
    const before = names(applied, 'boundWorkloads');
    if (names(spec, 'boundWorkloads').some(name => !before.includes(name))) needed.push(PROJECT_IAM_PERMISSION);
  }
  return [...new Set(needed.filter((permission): permission is string => permission !== null))];
}
