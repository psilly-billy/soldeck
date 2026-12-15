/**
 * Soldeck's own system resources in a connected GCP project: the state bucket, the GitHub source
 * bucket, the Artifact Registry repository it deploys into, its own service accounts, and the
 * Cloud Run service that receives GitHub webhooks.
 *
 * They are recognised at read time from configured names and labels (no stored flag), so the UI can
 * badge them "Part of Soldeck". Nothing is refused because of it: every server path
 * that could delete, empty, adopt or revoke access on one asks "Are you sure?" first, with an
 * overridable warning (`systemResourceWarning`: `state_bucket` for Soldeck's records, otherwise
 * `system_resource`). Matching is exact: never a prefix, so a user's unrelated resource with a
 * similar name is never flagged.
 */

import { pullThroughRegistryOfRepository } from './image-reference';

/** The Artifact Registry repository id Soldeck builds and pushes images into, in every project. */
export const SOLDECK_ARTIFACT_REPOSITORY = 'soldeck';
/** Service accounts of the GitHub push receivers (infra/github-webhook). */
export const SOLDECK_GITHUB_WEBHOOK_SERVICE_ACCOUNTS = ['soldeck-github-webhook', 'soldeck-github-app-receiver'] as const;
/** Cloud Run service name of the GitHub webhook receiver (infra/github-webhook), unless `SOLDECK_GITHUB_WEBHOOK_SERVICE` says otherwise. */
export const SOLDECK_GITHUB_WEBHOOK_SERVICE = 'soldeck-github-webhook';
/** Label key Soldeck sets on the buckets it creates for itself (`soldeck-github-app-source`). */
export const SOLDECK_PURPOSE_LABEL = 'soldeck-purpose';
/** Label key an operator can set (any value) to mark a resource as part of Soldeck itself. */
export const SOLDECK_SYSTEM_LABEL = 'soldeck-system';
/** `soldeck-purpose` value of an OpenTofu state bucket (set on the buckets Soldeck creates; an operator may set it too). */
export const SOLDECK_STATE_BUCKET_PURPOSE = 'soldeck-state';
/** `capability.code` of a bucket detail that is part of Soldeck (information for the UI; never a refusal). */
export const SOLDECK_SYSTEM_RESOURCE_CODE = 'soldeck_system_resource';
/** The service account id older Soldeck versions used; kept here as well as in index.ts to avoid an import cycle. */
const OPERATOR_SERVICE_ACCOUNT_ID = 'soldeck-operator';

export type SystemResourceRole = 'state_bucket' | 'github_source_bucket' | 'artifact_repository' | 'service_account'
  /** Any other resource carrying a `soldeck-system` or `soldeck-purpose` label. */
  | 'labelled'
  /** The Cloud Run service that receives GitHub webhooks, matched by its configured name. */
  | 'webhook_service'
  /** A bucket found to contain Soldeck state objects (`soldeck/`, `soldeck-artifacts/`), possibly another install's. */
  | 'holds_state'
  /** A state bucket Soldeck moved away from ("Move state"): it keeps a copy, Soldeck no longer writes there. */
  | 'former_state_bucket'
  /** A remote repository Soldeck pulls ghcr.io or quay.io images through (`soldeck-ghcr`, `soldeck-quay`). */
  | 'pull_through_repository';
export type SystemResourceKind = 'bucket' | 'artifact_repository' | 'service_account' | 'service' | (string & {});

export interface SystemResource {
  role: SystemResourceRole;
  /** Short badge text: "Soldeck system", or "Holds Soldeck records" for `holds_state`. */
  label: string;
  /** One or two plain sentences: what Soldeck uses it for, and what breaks if it is removed. */
  reason: string;
}

export interface SystemResourceConfig {
  /** `SOLDECK_STATE_BUCKET` (the legacy shared location). Bucket names are global, so it matches in whichever project it lives. */
  stateBucket: string | null;
  /**
   * Every state bucket a target currently uses, recorded in the database.
   * Exact names only; built by `systemResourceConfig()` in packages/db.
   */
  stateBuckets?: readonly string[];
  /**
   * State buckets a target moved away from, mapped to the bucket it moved to (`null` when targets
   * moved to different buckets). A name that is still some target's current bucket is not listed.
   */
  formerStateBuckets?: Readonly<Record<string, string | null>>;
  /**
   * Per GCP project id: the bucket that project's state moved away from and where it went. Used when
   * the old bucket is still another project's current bucket, so it cannot be called "previous" outright.
   */
  movedStateBuckets?: Readonly<Record<string, { from: string; to: string }>>;
  /**
   * Buckets the account can already see (a project it reaches moved away from them, or they live in
   * a project it reaches) that a project it cannot reach still keeps its records in. They are
   * described as in use, without naming who uses them. Empty when the account reaches everything.
   */
  stateBucketsStillInUse?: readonly string[];
  /** `SOLDECK_GITHUB_APP_SOURCE_BUCKET`, when a shared or per-project override is configured. */
  githubSourceBucket: string | null;
  /** `SOLDECK_ARTIFACT_REPOSITORY`, default `soldeck`. */
  artifactRepository: string;
  /** Service account ids (the part before `@`): the operator plus the GitHub receivers, plus `SOLDECK_SYSTEM_SERVICE_ACCOUNTS`. */
  serviceAccountIds: string[];
  /** `SOLDECK_GITHUB_WEBHOOK_SERVICE` (comma-separated), default `soldeck-github-webhook`: Cloud Run service names. */
  githubWebhookServices: string[];
  /**
   * GCP projects that host the GitHub webhook receiver: `SOLDECK_GITHUB_WEBHOOK_PROJECT`
   * (comma-separated), else the projects named in the receiver's Pub/Sub subscription and secret
   * version settings. Empty (or missing) when unknown: the receiver is then recognised only where it
   * is found (a discovered Cloud Run service with its name).
   */
  githubWebhookProjects?: string[];
}

type Env = Record<string, string | undefined>;

function list(value: string | undefined): string[] {
  return (value ?? '').split(',').map(entry => entry.trim().toLowerCase()).filter(Boolean);
}

/** The Artifact Registry repository id, honouring `SOLDECK_ARTIFACT_REPOSITORY`. */
export function soldeckArtifactRepository(env: Env = process.env): string {
  return env.SOLDECK_ARTIFACT_REPOSITORY?.trim() || SOLDECK_ARTIFACT_REPOSITORY;
}

/** Configured GitHub webhook Cloud Run service names; unset or blank means the default name. */
function githubWebhookServices(env: Env): string[] {
  const names = list(env.SOLDECK_GITHUB_WEBHOOK_SERVICE);
  return names.length ? [...new Set(names)] : [SOLDECK_GITHUB_WEBHOOK_SERVICE];
}

/** Settings that name a resource of the receiver's own project (`projects/<id>/…`), see infra/github-webhook. */
const WEBHOOK_PROJECT_SETTINGS = [
  'SOLDECK_GITHUB_WEBHOOK_SUBSCRIPTION', 'SOLDECK_GITHUB_WEBHOOK_SECRET_VERSION',
  'SOLDECK_GITHUB_APP_WEBHOOK_SUBSCRIPTION', 'SOLDECK_GITHUB_APP_WEBHOOK_SECRET_VERSION',
] as const;

/** Projects hosting the webhook receiver: configured, else read from the receiver's subscription and secret settings. */
function githubWebhookProjects(env: Env): string[] {
  const configured = list(env.SOLDECK_GITHUB_WEBHOOK_PROJECT);
  if (configured.length) return [...new Set(configured)];
  const detected = WEBHOOK_PROJECT_SETTINGS.map(key => /^projects\/([a-z][a-z0-9-]{4,28}[a-z0-9])\//.exec(env[key]?.trim() ?? '')?.[1])
    .filter((id): id is string => Boolean(id));
  return [...new Set(detected)];
}

export function systemResourceConfigFromEnv(env: Env = process.env): SystemResourceConfig {
  const githubReceivers = env.SOLDECK_GITHUB_WEBHOOK_SERVICE_ACCOUNTS !== undefined
    ? list(env.SOLDECK_GITHUB_WEBHOOK_SERVICE_ACCOUNTS)
    : [...SOLDECK_GITHUB_WEBHOOK_SERVICE_ACCOUNTS];
  return {
    stateBucket: env.SOLDECK_STATE_BUCKET?.trim() || null,
    githubSourceBucket: env.SOLDECK_GITHUB_APP_SOURCE_BUCKET?.trim() || null,
    artifactRepository: soldeckArtifactRepository(env),
    serviceAccountIds: [...new Set([OPERATOR_SERVICE_ACCOUNT_ID, ...githubReceivers, ...list(env.SOLDECK_SYSTEM_SERVICE_ACCOUNTS)])],
    githubWebhookServices: githubWebhookServices(env),
    githubWebhookProjects: githubWebhookProjects(env),
  };
}

export const SYSTEM_RESOURCE_LABEL = 'Soldeck system';
/** Badge text of a bucket that holds Soldeck state objects. */
export const HOLDS_SOLDECK_STATE_LABEL = 'Holds Soldeck records';
/** Object prefixes Soldeck writes state and plan artifacts under, in any state bucket. */
export const SOLDECK_STATE_OBJECT_PREFIXES = ['soldeck/', 'soldeck-artifacts/'] as const;
/** Why a bucket that holds Soldeck state objects needs a confirmation before it is deleted or emptied. */
export const HOLDS_SOLDECK_STATE_REFUSAL =
  'This bucket holds Soldeck\'s records (possibly from another Soldeck install). Deleting or emptying it loses them.';

const reasons: Record<SystemResourceRole, string> = {
  state_bucket: 'This bucket holds Soldeck\'s records of every resource it manages. Deleting or emptying it would break Soldeck for this project.',
  github_source_bucket: 'Soldeck keeps source code here while it builds GitHub deployments. Deleting or emptying it would break deploys from GitHub.',
  artifact_repository: 'Soldeck stores the container images it builds here. Deleting it would break deploys and rollbacks.',
  pull_through_repository: 'Soldeck pulls public images from another registry (ghcr.io or quay.io) through this remote repository. '
    + 'It holds only cached copies, and running services keep their own copy of the image they run. Deleting it stops new deploys '
    + 'of those images in every environment of this project and region until it is there again: the next such deploy asks to create it.',
  service_account: 'Soldeck uses this service account (for example to receive GitHub pushes). Removing its access or disabling it could break that part of Soldeck.',
  labelled: 'This resource is labelled as part of Soldeck itself. Deleting or changing it from here could break Soldeck for this project.',
  webhook_service: 'This Cloud Run service receives GitHub pushes for Soldeck. Deleting or changing it from here would stop deploys from GitHub.',
  holds_state: HOLDS_SOLDECK_STATE_REFUSAL,
  former_state_bucket: formerStateBucketReason(null),
};

/** Badge text of a state bucket Soldeck moved away from. */
export const FORMER_STATE_BUCKET_LABEL = 'Previous records location (kept)';

/** One plain sentence for a state bucket Soldeck moved away from. */
export function formerStateBucketReason(movedTo: string | null): string {
  return `Soldeck kept its records in this bucket before it moved them${movedTo ? ` to ${movedTo}` : ''}. `
    + 'It keeps a copy, and Soldeck no longer writes here. Deleting it loses that copy.';
}

/** A bucket this project's state moved away from while other projects still keep theirs in it. */
export function sharedFormerStateBucketReason(movedTo: string): string {
  return `Soldeck's records for this project moved to ${movedTo}. Other projects connected to Soldeck still keep their records in this bucket, `
    + 'so deleting or emptying it would break Soldeck for them.';
}

/**
 * A bucket Soldeck still keeps records in for a project the account cannot see. Says that it is in
 * use and nothing about who uses it. `movedTo`: where this project's own records went, when it
 * moved away from the bucket.
 */
export function stateBucketStillInUseReason(movedTo: string | null): string {
  return `${movedTo ? `Soldeck's records for this project moved to ${movedTo}. ` : ''}`
    + 'Soldeck still keeps records in this bucket, so deleting or emptying it would break Soldeck.';
}

/** The account older Soldeck versions worked through. Recognised so the Access page can say what it is. */
const LEGACY_OPERATOR_REASON = 'Older versions of Soldeck used this service account to work in this project. '
  + 'Soldeck no longer uses it. Remove it once nothing else needs it.';

function system(role: SystemResourceRole): SystemResource {
  return { role, label: role === 'holds_state' ? HOLDS_SOLDECK_STATE_LABEL : SYSTEM_RESOURCE_LABEL, reason: reasons[role] };
}

function formerStateBucket(movedTo: string | null): SystemResource {
  return { role: 'former_state_bucket', label: FORMER_STATE_BUCKET_LABEL, reason: formerStateBucketReason(movedTo) };
}

/** `serviceAccount:x@p.iam.gserviceaccount.com`, `x@p.iam.gserviceaccount.com` or a resource name → account id, else null. */
export function serviceAccountIdOf(value: string): string | null {
  const email = value.replace(/^serviceAccount:/i, '').split('/').at(-1)!.toLowerCase();
  const match = /^([a-z][a-z0-9-]{4,28}[a-z0-9])@[a-z][a-z0-9-]{4,28}[a-z0-9]\.iam\.gserviceaccount\.com$/.exec(email);
  return match ? match[1] : null;
}

/**
 * A state bucket recognised by its labels alone (no recorded or configured name): `soldeck-system`
 * plus either `soldeck-purpose=soldeck-state`, or one of the names Soldeck gives a state bucket in
 * this project (`<projectId>-soldeck-state`, optionally with its 8-hex suffix). Both labels are
 * needed for any other name, so an ordinary `soldeck-system` bucket stays `labelled`.
 */
function isLabelledStateBucket(projectId: string, name: string, labels: Record<string, unknown> | null | undefined) {
  if (!labels || typeof labels !== 'object' || !Object.prototype.hasOwnProperty.call(labels, SOLDECK_SYSTEM_LABEL)) return false;
  if (labels[SOLDECK_PURPOSE_LABEL] === SOLDECK_STATE_BUCKET_PURPOSE) return true;
  const base = `${projectId}-soldeck-state`;
  return name === base || (name.startsWith(`${base}-`) && /^[0-9a-f]{8}$/.test(name.slice(base.length + 1)));
}

function hasSystemLabel(labels: Record<string, unknown> | null | undefined) {
  if (!labels || typeof labels !== 'object') return false;
  return Object.prototype.hasOwnProperty.call(labels, SOLDECK_SYSTEM_LABEL) ||
    Object.prototype.hasOwnProperty.call(labels, SOLDECK_PURPOSE_LABEL);
}

export interface SystemResourceSubject {
  projectId: string;
  kind: SystemResourceKind;
  /** Bucket name, repository id, or service account email / member. */
  name: string;
  labels?: Record<string, unknown> | null;
  /** Buckets: discovery found Soldeck state objects in it. */
  holdsSoldeckState?: boolean;
}

/**
 * `null` when the resource is an ordinary resource, otherwise what Soldeck uses it for. Pure: the
 * caller passes the config (normally `systemResourceConfigFromEnv()`).
 */
export function classifySystemResource(subject: SystemResourceSubject, config: SystemResourceConfig): SystemResource | null {
  const { projectId, kind, name, labels } = subject;
  if (kind === 'bucket') {
    // A bucket some target still uses wins over one a target moved away from.
    if (config.stateBuckets?.includes(name)) {
      const moved = config.movedStateBuckets?.[projectId];
      // This project moved away, but other projects still keep their state here.
      if (moved?.from === name) return { ...system('state_bucket'), reason: sharedFormerStateBucketReason(moved.to) };
      return system('state_bucket');
    }
    // Checked before "moved away from": a bucket still written to is never called a kept copy.
    if (config.stateBucketsStillInUse?.includes(name)) {
      const moved = config.movedStateBuckets?.[projectId];
      return { ...system('state_bucket'), reason: stateBucketStillInUseReason(moved?.from === name ? moved.to : null) };
    }
    const former = config.formerStateBuckets;
    if (former && Object.prototype.hasOwnProperty.call(former, name)) return formerStateBucket(former[name] ?? null);
    if (config.stateBucket && name === config.stateBucket) return system('state_bucket');
    if ((config.githubSourceBucket && name === config.githubSourceBucket) || name === `${projectId}-github-app-source`) {
      return system('github_source_bucket');
    }
    if (labels && typeof labels === 'object' && (labels as Record<string, unknown>)[SOLDECK_PURPOSE_LABEL] === 'soldeck-github-app-source') {
      return system('github_source_bucket');
    }
    if (isLabelledStateBucket(projectId, name, labels)) return system('state_bucket');
    if (hasSystemLabel(labels)) return system('labelled');
    return subject.holdsSoldeckState ? system('holds_state') : null;
  }
  if (kind === 'artifact_repository') {
    const id = name.split('/').at(-1);
    // Matched by name: deploys of ghcr.io and quay.io images run from the repository with that name. (Soldeck
    // does not list Artifact Registry repositories yet, so no page shows this today.)
    if (id && pullThroughRegistryOfRepository(id)) return system('pull_through_repository');
    return id === config.artifactRepository || hasSystemLabel(labels) ? system('artifact_repository') : null;
  }
  if (kind === 'service_account') {
    const id = serviceAccountIdOf(name);
    if (id === OPERATOR_SERVICE_ACCOUNT_ID) return { ...system('service_account'), reason: LEGACY_OPERATOR_REASON };
    if (id && config.serviceAccountIds.includes(id)) return system('service_account');
    return hasSystemLabel(labels) ? system('service_account') : null;
  }
  if (kind === 'service') {
    // Cloud Run services only. A short name or `projects/…/locations/…/services/NAME`; exact match.
    // When the receiver's project is known, a same-named service in any other project is ordinary.
    const id = name.split('/').at(-1)!.toLowerCase();
    const projects = config.githubWebhookProjects ?? [];
    if (config.githubWebhookServices.includes(id) && (!projects.length || projects.includes(projectId))) {
      return system('webhook_service');
    }
  }
  return hasSystemLabel(labels) ? system('labelled') : null;
}

/** Whether `name` is one of the configured webhook receiver Cloud Run service names. */
export function isGithubWebhookServiceName(name: string, config: SystemResourceConfig): boolean {
  return config.githubWebhookServices.includes(name.split('/').at(-1)!.toLowerCase());
}

/**
 * Creating a Soldeck service with the receiver's name is refused only in a project that hosts the
 * receiver: one configured (or read from its settings) in `githubWebhookProjects`, or one where
 * discovery found a Cloud Run service with that name (`receiverFound`). Other projects may use it.
 */
export function webhookServiceNameReservation(projectId: string, name: string, config: SystemResourceConfig,
  receiverFound: boolean): SystemResource | null {
  if (!isGithubWebhookServiceName(name, config)) return null;
  return receiverFound || (config.githubWebhookProjects ?? []).includes(projectId) ? system('webhook_service') : null;
}

/** Roles whose loss means Soldeck loses (a copy of) its records of what it manages. */
const RECORD_ROLES: ReadonlySet<SystemResourceRole> = new Set(['state_bucket', 'holds_state', 'former_state_bucket']);

/**
 * The "Are you sure?" warning for changing one of Soldeck's own resources. Buckets that
 * hold Soldeck's records warn with `state_bucket`, everything else with `system_resource`.
 * `projectName` names the project in the state bucket sentence; `action` ends the question
 * ("delete this bucket").
 */
export function systemResourceWarning(resource: SystemResource, action: string, projectName?: string):
{ code: 'state_bucket' | 'system_resource'; message: string } {
  if (resource.role === 'state_bucket' && resource.reason === reasons.state_bucket) {
    return {
      code: 'state_bucket',
      message: `Soldeck keeps its record of what it created in ${projectName ?? 'this project'} here. `
        + 'Without it Soldeck no longer knows what it manages there.',
    };
  }
  if (RECORD_ROLES.has(resource.role)) return { code: 'state_bucket', message: resource.reason };
  if (resource.reason === LEGACY_OPERATOR_REASON) return { code: 'system_resource', message: resource.reason };
  return { code: 'system_resource', message: `This is part of Soldeck. ${resource.reason} Are you sure you want to ${action}?` };
}
