import { ALERT_PERMISSION } from './alerts';
import { FIREWALL_PERMISSION } from './service-firewall';
import { CDN_CLEAR_PERMISSION } from './service-cdn';

/**
 * What the signed-in Google account can do in a GCP project.
 *
 * Soldeck has no roles of its own. A control is enabled or disabled only by the account's real
 * permissions in that project, read with `projects.testIamPermissions` (read-only). This file is
 * the ONE place that maps a Soldeck capability to concrete GCP permissions. UI gating, the
 * per-project capability chips and the server-side access cache all use it.
 *
 * Every permission listed here must be testable at project level (an unknown or non-project
 * permission makes Google reject the whole testIamPermissions call). tests/smoke covers this live.
 */

export const GCP_CAPABILITY_IDS = [
  'deploy', 'databases', 'buckets', 'secrets', 'access', 'apis', 'billing', 'observe',
] as const;
export type GcpCapabilityId = (typeof GCP_CAPABILITY_IDS)[number];

export interface GcpCapability {
  id: GcpCapabilityId;
  /** Chip text. */
  label: string;
  /** One plain sentence: what this lets the user do in Soldeck. */
  description: string;
  /** Permissions that only read. Holding any of them means the account can see this area. */
  view: readonly string[];
  /** Permissions that change something. Holding all of them means full control of this area. */
  manage: readonly string[];
}

export const GCP_CAPABILITIES: Readonly<Record<GcpCapabilityId, GcpCapability>> = {
  deploy: {
    id: 'deploy',
    label: 'Deploy',
    description: 'Deploy, change and delete services and jobs.',
    view: ['run.services.list', 'run.jobs.list'],
    manage: [
      'run.services.create', 'run.services.update', 'run.services.delete', 'run.services.setIamPolicy',
      'run.jobs.create', 'run.jobs.update', 'run.jobs.delete', 'run.jobs.run',
      'iam.serviceAccounts.actAs',
      'artifactregistry.repositories.uploadArtifacts',
      'cloudbuild.builds.create',
    ],
  },
  databases: {
    id: 'databases',
    label: 'Databases',
    description: 'Create, change, back up and delete databases.',
    view: ['cloudsql.instances.list'],
    manage: [
      'cloudsql.instances.create', 'cloudsql.instances.update', 'cloudsql.instances.delete',
      'cloudsql.backupRuns.create', 'cloudsql.backupRuns.delete', 'cloudsql.users.update',
    ],
  },
  buckets: {
    id: 'buckets',
    label: 'Buckets',
    description: 'Create, change and delete storage buckets.',
    view: ['storage.buckets.list'],
    // Not storage.buckets.update / setIamPolicy: Owners and Editors hold those on each bucket (through
    // the projectOwner/projectEditor convenience bindings), not on the project, so a project-level
    // check reports them missing for an Owner (measured live). Google decides per bucket.
    manage: ['storage.buckets.create', 'storage.buckets.delete'],
  },
  secrets: {
    id: 'secrets',
    label: 'Secrets',
    description: 'Create secrets, add versions and delete them.',
    view: ['secretmanager.secrets.list'],
    manage: ['secretmanager.secrets.create', 'secretmanager.secrets.delete', 'secretmanager.versions.add', 'secretmanager.versions.access'],
  },
  access: {
    id: 'access',
    label: 'Access',
    description: "Change who can do what in this project (Google Cloud IAM).",
    view: ['resourcemanager.projects.getIamPolicy', 'iam.serviceAccounts.list'],
    manage: ['resourcemanager.projects.setIamPolicy', 'iam.serviceAccounts.create', 'iam.serviceAccounts.delete'],
  },
  apis: {
    id: 'apis',
    label: 'APIs',
    description: 'Turn Google Cloud APIs on and off.',
    view: ['serviceusage.services.list'],
    manage: ['serviceusage.services.enable', 'serviceusage.services.disable'],
  },
  billing: {
    id: 'billing',
    label: 'Billing',
    description: 'See what this project costs.',
    // The project-level permission behind Google's cost reports. Not resourcemanager.projects.get:
    // anyone who can merely see a project holds that. Billing-account permissions (budgets, resource
    // associations) are not valid in a project-level check: Google rejects the whole call.
    view: ['billing.resourceCosts.get'],
    manage: [],
  },
  observe: {
    id: 'observe',
    label: 'Logs & metrics',
    description: 'Read logs and metrics.',
    view: ['logging.logEntries.list', 'monitoring.timeSeries.list'],
    manage: [],
  },
};

/** Holding this means the account can see that the project exists. It belongs to no capability. */
export const PROJECT_VISIBLE_PERMISSION = 'resourcemanager.projects.get';

/**
 * Permissions asked about for one control only. Like the project permission above they belong to
 * no capability, so they never change a capability level or the project summary: an Owner still
 * reads "full control" whatever Google answers for them.
 *
 * - `cloudscheduler.jobs.delete`: "Delete from Google Cloud" on a schedule made outside Soldeck.
 *   Listing those schedules is not gated (Google's answer to the listing decides), so
 *   `cloudscheduler.jobs.list` is not asked about.
 * - `compute.networks.removePeering` (`NETWORK_CLEANUP_PERMISSION`): after Soldeck deletes the last
 *   database of an environment it removes the private service connection of the environment's
 *   network as the signed-in account (apps/worker/src/service-networking-peering.ts). Asked for by
 *   the controls that delete such a database: removing it, tearing down its environment, deleting
 *   its application. It is valid in a project-level `testIamPermissions` call.
 * - `resourcemanager.projects.delete`: "Delete project" in the project's Danger zone, which deletes
 *   the Google Cloud project itself.
 * - `iam.serviceAccounts.disable` / `iam.serviceAccounts.enable`: Disable and Enable on a service
 *   account on the project's Access page. Google refuses either without its own permission, which
 *   `roles/iam.serviceAccountAdmin` holds; they are not part of the Access capability, so a
 *   service-account admin's level is unchanged by them.
 *
 * - `compute.globalForwardingRules.create` (`LOAD_BALANCER_PERMISSION`): giving a service its first
 *   domain, which creates the environment's load balancer (the "Domains" field of the service form).
 *   One permission stands for the set a load balancer needs: the roles that hold it
 *   (`roles/compute.loadBalancerAdmin`, `roles/compute.networkAdmin`, Editor, Owner) hold the others.
 * - `pubsub.topics.create` (`PUBSUB_TOPIC_PERMISSION`): adding a topic to an environment. One
 *   permission stands for the set a topic needs (its subscriptions and their grants): the roles that
 *   hold it (`roles/pubsub.editor`, `roles/pubsub.admin`, Editor, Owner) hold the others it uses.
 * - `monitoring.alertPolicies.create` (`ALERT_PERMISSION`, packages/core/src/alerts.ts): adding an
 *   alert to an environment. It stands for the set an alert needs (its email channels and uptime check).
 * - `dns.managedZones.create` (`PRIVATE_DNS_ZONE_PERMISSION`): giving an Internal service its first
 *   caller, which creates the environment's private DNS zone for run.app
 *   (packages/core/src/private-service-calls.ts). The roles that hold it (`roles/dns.admin`, Editor,
 *   Owner) also hold `dns.networks.bindPrivateDNSZone` and the record permissions the zone needs.
 * - `compute.securityPolicies.create` (`FIREWALL_PERMISSION`, packages/core/src/service-firewall.ts):
 *   adding firewall rules to a service's domains, which creates its Cloud Armor policy. One
 *   permission stands for the set: Editor and Owner, which hold it, also hold attaching the policy to
 *   the service's load balancer backend (`compute.backendServices.setSecurityPolicy`).
 *   Turning on caching on a service's domains (packages/core/src/service-cdn.ts) needs no
 *   permission of its own: it is a setting of the same backend, which `LOAD_BALANCER_PERMISSION`
 *   already gates.
 * - `compute.urlMaps.invalidateCache` (`CDN_CLEAR_PERMISSION`, packages/core/src/service-cdn.ts):
 *   clearing what Google has cached for a service's domains, on the environment's URL map.
 * - `compute.networks.create` and `servicenetworking.services.addPeering` (`PRIVATE_NETWORK_PERMISSIONS`):
 *   the environment's private network, made by its first database or first call to an Internal
 *   service. The first stands for the network, its subnet and the address range of the private
 *   service connection (`roles/compute.networkAdmin`, Editor and Owner hold them together); the
 *   second is the connection itself, which `roles/servicenetworking.networksAdmin` holds.
 * - `cloudscheduler.jobs.create` (`SCHEDULER_PERMISSION`) and `run.jobs.setIamPolicy`
 *   (`JOB_INVOKER_PERMISSION`): a job's first schedule, which makes a Cloud Scheduler job and lets
 *   its own service account start the job.
 * - `pubsub.topics.delete` and `monitoring.alertPolicies.delete`: deleting the topics and alerts of
 *   an application (packages/core/src/application-deletion.ts).
 * See packages/core/src/engine-permissions.ts for which save needs which.
 *
 * A cached answer stored before a permission was added here does not say whether the account holds
 * it. Such a permission is listed in `GcpProjectAccess.unknown` and is never gated on until Google
 * has been asked again (packages/db/src/account-access.ts).
 */
export const NETWORK_CLEANUP_PERMISSION = 'compute.networks.removePeering';
/** A service's first domain creates a load balancer (apps/web/src/components/services/service-domain-fields.tsx). */
export const LOAD_BALANCER_PERMISSION = 'compute.globalForwardingRules.create';
/** Adding a topic to an environment (packages/core/src/topics.ts). */
export const PUBSUB_TOPIC_PERMISSION = 'pubsub.topics.create';
/** An Internal service's first caller creates the environment's private DNS zone (packages/core/src/private-service-calls.ts). */
export const PRIVATE_DNS_ZONE_PERMISSION = 'dns.managedZones.create';
/** "Delete project" in the project's Danger zone (packages/core/src/project-deletion.ts). */
export const PROJECT_DELETE_CHECKED_PERMISSION = 'resourcemanager.projects.delete';
/** Disable and Enable on a service account (apps/web/src/components/workspace/iam-tab.tsx). */
export const SERVICE_ACCOUNT_DISABLE_PERMISSION = 'iam.serviceAccounts.disable';
export const SERVICE_ACCOUNT_ENABLE_PERMISSION = 'iam.serviceAccounts.enable';
/** The environment's private network and its private service connection (packages/core/src/engine-permissions.ts). */
export const PRIVATE_NETWORK_PERMISSIONS: readonly string[] = ['compute.networks.create', 'servicenetworking.services.addPeering'];
/** A job's schedule: the Cloud Scheduler job, and the grant that lets it start the job. */
export const SCHEDULER_PERMISSION = 'cloudscheduler.jobs.create';
export const JOB_INVOKER_PERMISSION = 'run.jobs.setIamPolicy';
/** Deleting an application's topics and alerts. */
export const TOPIC_DELETE_PERMISSION = 'pubsub.topics.delete';
export const ALERT_DELETE_PERMISSION = 'monitoring.alertPolicies.delete';
export const EXTRA_CHECKED_PERMISSIONS: readonly string[] = [
  'cloudscheduler.jobs.delete', NETWORK_CLEANUP_PERMISSION, PROJECT_DELETE_CHECKED_PERMISSION,
  SERVICE_ACCOUNT_DISABLE_PERMISSION, SERVICE_ACCOUNT_ENABLE_PERMISSION, LOAD_BALANCER_PERMISSION,
  PUBSUB_TOPIC_PERMISSION, PRIVATE_DNS_ZONE_PERMISSION, ALERT_PERMISSION, FIREWALL_PERMISSION, CDN_CLEAR_PERMISSION,
  ...PRIVATE_NETWORK_PERMISSIONS, SCHEDULER_PERMISSION, JOB_INVOKER_PERMISSION, TOPIC_DELETE_PERMISSION, ALERT_DELETE_PERMISSION,
];

/** Every permission Soldeck asks Google about, de-duplicated, in a stable order. */
export const ALL_CHECKED_PERMISSIONS: readonly string[] = [...new Set([
  PROJECT_VISIBLE_PERMISSION,
  ...GCP_CAPABILITY_IDS.flatMap(id => [...GCP_CAPABILITIES[id].view, ...GCP_CAPABILITIES[id].manage]),
  ...EXTRA_CHECKED_PERMISSIONS,
])];

/** testIamPermissions accepts at most 100 permissions per call. */
export const TEST_IAM_PERMISSIONS_BATCH = 100;

/**
 * - `full`: every manage permission (or, for a view-only capability, every view permission).
 * - `partial`: some but not all manage permissions.
 * - `view`: can see it, cannot change it.
 * - `none`: cannot even see it.
 */
export type GcpCapabilityLevel = 'full' | 'partial' | 'view' | 'none';
/** Project summary bucket, as shown in "full control in X, partial in Y, read-only in Z". */
export type GcpProjectAccessLevel = 'full' | 'partial' | 'read_only' | 'none';

export interface GcpCapabilityAccess {
  id: GcpCapabilityId;
  level: GcpCapabilityLevel;
  /** Permissions of this capability the account does not hold in the project. */
  missing: string[];
}

export interface GcpProjectAccess {
  projectId: string;
  /** The Google account that was checked. */
  account: string | null;
  /** ISO time of the check. */
  checkedAt: string;
  /** Permissions Google says the account holds, out of `ALL_CHECKED_PERMISSIONS`. */
  granted: string[];
  capabilities: GcpCapabilityAccess[];
  level: GcpProjectAccessLevel;
  /** Set when Google could not be asked (network, API off, signed out). Then nothing is gated. */
  error?: string;
  /**
   * Permissions Soldeck checks now that Google was not asked about when this answer was stored (an
   * answer cached by an older version). Not known to be missing: no control is disabled for them.
   */
  unknown?: string[];
}

export function capabilityAccess(capability: GcpCapability, granted: ReadonlySet<string>): GcpCapabilityAccess {
  const all = [...capability.view, ...capability.manage];
  const missing = all.filter(permission => !granted.has(permission));
  const manageHeld = capability.manage.filter(permission => granted.has(permission)).length;
  const viewHeld = capability.view.filter(permission => granted.has(permission)).length;
  let level: GcpCapabilityLevel;
  if (capability.manage.length === 0) {
    level = viewHeld === 0 ? 'none' : viewHeld === capability.view.length ? 'full' : 'view';
  } else if (manageHeld === capability.manage.length) level = 'full';
  else if (manageHeld > 0) level = 'partial';
  else level = viewHeld > 0 ? 'view' : 'none';
  return { id: capability.id, level, missing };
}

/** Builds the per-project answer from the permissions Google returned. */
export function summarizeProjectAccess(
  projectId: string,
  grantedPermissions: readonly string[],
  account: string | null,
  checkedAt: string = new Date().toISOString(),
): GcpProjectAccess {
  const granted = new Set(grantedPermissions);
  const capabilities = GCP_CAPABILITY_IDS.map(id => capabilityAccess(GCP_CAPABILITIES[id], granted));
  const managing = capabilities.filter(entry => GCP_CAPABILITIES[entry.id].manage.length > 0);
  let level: GcpProjectAccessLevel;
  if (managing.every(entry => entry.level === 'full')) level = 'full';
  else if (managing.some(entry => entry.level === 'full' || entry.level === 'partial')) level = 'partial';
  else level = capabilities.some(entry => entry.level !== 'none') || granted.has(PROJECT_VISIBLE_PERMISSION) ? 'read_only' : 'none';
  return {
    projectId, account, checkedAt, level, capabilities,
    granted: ALL_CHECKED_PERMISSIONS.filter(permission => granted.has(permission)),
  };
}

/**
 * The sentence shown on a disabled control, or `null` when the account may try the action.
 * `access` undefined means the check has not answered yet; an `error` means Google could not be
 * asked, and then nothing is disabled (Google decides when the action runs).
 */
export function permissionGateReason(input: {
  access: Pick<GcpProjectAccess, 'granted' | 'error' | 'unknown'> | null | undefined;
  /** One permission, or several that are all needed. */
  permission: string | readonly string[];
  /** The project's display name (or id). */
  project: string;
  loading?: boolean;
}): string | null {
  if (input.loading) return 'Checking what your Google account can do…';
  if (!input.access || input.access.error) return null;
  const needed = typeof input.permission === 'string' ? [input.permission] : input.permission;
  // A permission Google was never asked about is not known to be missing.
  const unknown = input.access.unknown ?? [];
  const missing = needed.filter(permission => !input.access!.granted.includes(permission) && !unknown.includes(permission));
  if (missing.length === 0) return null;
  return `Your Google account doesn't have ${missing.join(', ')} in ${input.project}.`;
}

/** Counts for "You can see N projects: full control in X, partial in Y, read-only in Z". */
export function summarizeAccountAccess(projects: readonly Pick<GcpProjectAccess, 'level' | 'error'>[]) {
  const counts = { total: projects.length, full: 0, partial: 0, readOnly: 0, none: 0, unknown: 0 };
  for (const project of projects) {
    if (project.error) counts.unknown++;
    else if (project.level === 'full') counts.full++;
    else if (project.level === 'partial') counts.partial++;
    else if (project.level === 'read_only') counts.readOnly++;
    else counts.none++;
  }
  return counts;
}

/** A node of the account's resource hierarchy, as Cloud Resource Manager search returns it. */
export interface GcpAccountOrganization { name: string; displayName: string }
export interface GcpAccountFolder { name: string; displayName: string; parent: string }
export interface GcpAccountProject {
  projectId: string;
  projectNumber: string | null;
  displayName: string;
  /** `organizations/123`, `folders/456`, or null for a project with no organisation. */
  parent: string | null;
}

export interface GcpAccountHierarchy {
  account: string | null;
  organizations: GcpAccountOrganization[];
  folders: GcpAccountFolder[];
  projects: GcpAccountProject[];
  /** Plain-words notes about parts that could not be listed (for example folders without permission). */
  notes: string[];
}

/**
 * Read-only port for everything Soldeck asks Google about the signed-in account. The real adapter
 * lives in packages/gcp/src/gcp-account-access.ts and uses the user's own credentials.
 */
export interface AccountAccessPort {
  /** The signed-in Google account email, or null when nobody is signed in. */
  signedInAccount(signal?: AbortSignal): Promise<string | null>;
  /** Organisations, folders and every active project the account can see. */
  listHierarchy(signal?: AbortSignal): Promise<GcpAccountHierarchy>;
  /** testIamPermissions for one project. Never throws for "denied": an unreadable project yields `error`. */
  checkProject(projectId: string, signal?: AbortSignal): Promise<GcpProjectAccess>;
}

/**
 * `code` of an API error body when Google refused an action for the signed-in account at run time:
 * `{ error: <Google's reason in plain words>, code: 'gcp_permission_denied', permission?, project? }`.
 * The web layer passes `error` through untouched (see `deniedMessage` in apps/web/src/lib/api.ts).
 */
export const GCP_PERMISSION_DENIED_CODE = 'gcp_permission_denied';

/**
 * True when Google refused a call for a reason the user can act on: a missing permission or an API
 * that is off (403), a used-up quota (429), or a sign-in that has expired. Code that wraps a Google
 * call in its own message passes these on instead, so the API answers them as every route does
 * (`googleErrorResponse` in apps/web/src/gcp-refusal-response.ts) and the user reads Google's reason.
 * Matched on the error's name and fields, not its class, so it works across package copies.
 */
export function isGoogleRefusal(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === 'GcpCredentialsError' || (error as { code?: unknown }).code === 'sign_in_required') return true;
  const status = (error as { status?: unknown }).status;
  return error.name === 'GcpApiError' && (status === 401 || status === 403 || status === 429);
}

export interface GcpPermissionDeniedBody {
  error: string;
  code: typeof GCP_PERMISSION_DENIED_CODE;
  /** The permission Google named, when it named one. */
  permission?: string;
  /** The project's display name or id. */
  project?: string;
}
