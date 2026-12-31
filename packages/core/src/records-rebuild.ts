import { LIVE_INSTALL_WINDOW_HOURS, shortInstallId } from './install-identity';
import { serviceLoadBalancerDomains } from './managed-resources';
import { environmentHasPrivateServiceCalls } from './private-service-calls';
import type { EnvironmentRecords } from './project-records';
import { serviceFirewall } from './service-firewall';

/*
 * "Rebuild this environment here": a new install (for example after its database was lost) reads
 * the records copy another install left next to an environment's OpenTofu state
 * (`soldeck/<org>/<env>/records.json`, see project-records.ts) and recreates that environment's
 * rows in its own database, with the original ids, resource specs and deployment sources.
 *
 * Rebuilding changes nothing in Google Cloud and never touches OpenTofu state: the environment
 * keeps its id, so its state prefix (`soldeck/<org>/<env>`) is exactly the one it had. The
 * rebuilt environment keeps the writing install's id as its origin, so the install-identity rules
 * treat it like an environment from a copied database: every change asks first, and "This install
 * replaces the original" makes it this install's own (typing the other install's id when that
 * install looks live).
 *
 * The web app has no Cloud Storage access, so the worker reads the buckets, both for the list and
 * again right before rebuilding.
 */

/** Panel title and button wording. */
export const RECORDS_PANEL_TITLE = 'Records from another install';
export const REBUILD_LABEL = 'Rebuild this environment here';
export const READ_RECORDS_LABEL = 'Read records bucket';

/** Audit actions, one per step. */
export const REBUILD_AUDIT_ACTIONS = {
  requested: 'environment_rebuild_requested',
  refused: 'environment_rebuild_refused',
  rebuilt: 'environment_rebuilt',
} as const;

/** One sentence for what a rebuild does, shown in the panel, the dialog and the docs. */
export const REBUILD_EXPLANATION =
  'Soldeck recreates this environment\'s application, resources and deployment sources in this install\'s database, with their original ids. ' +
  'Nothing changes in Google Cloud and Soldeck\'s records of this environment are not moved, copied or changed.';

/** What the user does next, shown after a rebuild. */
export const REBUILD_NEXT_STEP =
  'The rebuilt environment still names the install that wrote the records, so every change asks first. ' +
  'When that install is gone for good, choose "This install replaces the original" in Soldeck settings → Install to manage it from here.';

/* ------------------------------------------------------------------------------------------------
 * Refusals (one plain sentence each)
 * --------------------------------------------------------------------------------------------- */

export const REBUILD_ENVIRONMENT_EXISTS_REFUSAL =
  'This environment is already in this install, so there is nothing to rebuild.';
export const REBUILD_APPLICATION_OTHER_ORGANIZATION_REFUSAL =
  'This environment\'s application id belongs to another organisation in this install, so Soldeck cannot rebuild it here.';
export const REBUILD_ORGANIZATION_REFUSAL =
  'This records copy was written for another Soldeck organisation. Soldeck derives record paths and resource names from the organisation, ' +
  'so rebuilding it here would point at different resources. It was not rebuilt.';
export const REBUILD_DISCONNECTED_REFUSAL = 'Reconnect this project before rebuilding an environment in it.';
export const REBUILD_COPY_CHANGED_REFUSAL =
  'The records copy changed or was removed since the list was read. Read the records bucket again, then rebuild.';
export const REBUILD_NOT_LISTED_REFUSAL =
  'That records copy is not in this project\'s records buckets. Read the records bucket again, then rebuild.';
export const REBUILD_READ_FAILED_REFUSAL =
  'Soldeck could not read the records copy from the bucket, so it rebuilt nothing. Try again when the bucket can be read.';

export function rebuildProjectRefusal(recordsProjectId: string): string {
  return `This records copy belongs to project ${recordsProjectId}, not to this project. It was not rebuilt.`;
}

export function rebuildRegionRefusal(recordsRegion: string, projectRegion: string): string {
  return `This environment's resources were made in ${recordsRegion}, but this project's default region here is ${projectRegion}. ` +
    'Soldeck places resources in the project\'s default region, so a rebuild here would point at different resources. ' +
    `It was not rebuilt. To rebuild it, connect the project with ${recordsRegion} as its default region.`;
}

export function rebuildStateBucketRefusal(foundBucket: string, recordedBucket: string): string {
  return `Soldeck's records of this environment are in gs://${foundBucket}, but this install keeps this project's records in gs://${recordedBucket}. ` +
    'Soldeck never moves its records during a rebuild, so it rebuilt nothing.';
}

/* ------------------------------------------------------------------------------------------------
 * The list
 * --------------------------------------------------------------------------------------------- */

/** One records copy found in a records bucket, for an environment this database does not have. */
export interface RecordsCopyEntry {
  bucket: string;
  /** Object key, `soldeck/<org>/<env>/records.json`. */
  key: string;
  /** Object generation read; the rebuild reads exactly this generation. */
  generation: string;
  applicationId: string;
  applicationName: string;
  environmentId: string;
  environmentName: string;
  region: string;
  resourceCount: number;
  /** The install that wrote it. */
  installId: string;
  installShortId: string;
  writtenAt: string;
  /** The environment's `default.tfstate` is next to it. */
  stateFound: boolean;
  /** What the OpenTofu state next to it says about the copy (see `compareStateWithRecords`). */
  state: RecordsCopyStateCheck;
  /** Other buckets that also hold a copy of this environment, older than this one (a state move leaves its source behind). */
  alsoIn: string[];
  /** Recent signs of that install (see `recordsCopyLiveness`). */
  live: RecordsCopyLiveness;
  /** Why it cannot be rebuilt here, or null. */
  refusal: string | null;
  /**
   * Set when it can be rebuilt only after the user confirms this sentence (the state changed since
   * the copy was written, but holds nothing the copy lacks). Null otherwise.
   */
  confirmation: string | null;
}

/** A records object that could not be used (unreadable, newer format, newer schema, not a copy). */
export interface RecordsCopyProblem {
  bucket: string;
  key: string;
  message: string;
}

export interface RecordsCopyListing {
  cloudTargetId: string;
  readAt: string;
  bucketsChecked: string[];
  copies: RecordsCopyEntry[];
  problems: RecordsCopyProblem[];
  /** Set when a bucket could not be read at all; the list is then incomplete and nothing can be rebuilt. */
  error: string | null;
  /** Copies in these buckets that belong to other projects (a shared legacy bucket): counted, never named. */
  otherProjectCopies: number;
}

/** Why the list offers no rebuild while a bucket could not be read. */
export const REBUILD_INCOMPLETE_LIST_REFUSAL =
  'One of this project\'s records buckets could not be read, so a newer copy of this environment may be there. ' +
  'Soldeck rebuilds nothing until every bucket can be read.';

export function otherProjectCopiesText(count: number): string {
  return count === 1 ? 'One records copy in these buckets belongs to another project and is not listed.'
    : `${count} records copies in these buckets belong to other projects and are not listed.`;
}

/* ------------------------------------------------------------------------------------------------
 * The OpenTofu state next to the copy (a copy may be older than the state)
 * --------------------------------------------------------------------------------------------- */

export interface RecordsCopyStateCheck {
  found: boolean;
  /** The state object's generation now, or null. */
  generation: string | null;
  /** The generation the copy recorded when it was written (null: no state then, or an older copy). */
  copyGeneration: string | null;
  /** The state was written after the copy (its generation is not the one the copy recorded). */
  changedSinceCopy: boolean;
  /**
   * Resources the state holds that the copy has no applied record of, as "kind name". The first
   * change after a rebuild would plan to delete each of them, so the rebuild is refused.
   */
  unknownResources: string[];
  /** The state could not be read as OpenTofu state: treated as unknown, so nothing is rebuilt. */
  unreadable: boolean;
}

type StateBlockMatch =
  | { by: 'row'; recordType: string }
  | { by: 'replica' }
  | { by: 'lb_service' }
  | { by: 'firewall_service' }
  | { by: 'lb_domain' }
  | { by: 'lb_dns_domain' }
  | { by: 'has_lb' }
  | { by: 'has_private_calls' };

/** The OpenTofu resource blocks of an environment's own resources and supporting parts. */
const STATE_BLOCKS: Record<string, { type: string; kind: string; match: StateBlockMatch }> = {
  'google_cloud_run_v2_service.services': { type: 'google_cloud_run_v2_service', kind: 'Cloud Run service', match: { by: 'row', recordType: 'service' } },
  'google_cloud_run_v2_job.jobs': { type: 'google_cloud_run_v2_job', kind: 'Cloud Run job', match: { by: 'row', recordType: 'job' } },
  'google_sql_database_instance.databases': { type: 'google_sql_database_instance', kind: 'Cloud SQL instance', match: { by: 'row', recordType: 'database' } },
  'google_sql_database_instance.read_replicas': { type: 'google_sql_database_instance', kind: 'Cloud SQL read replica', match: { by: 'replica' } },
  'google_secret_manager_secret.secrets': { type: 'google_secret_manager_secret', kind: 'secret', match: { by: 'row', recordType: 'secret' } },
  'google_storage_bucket.buckets': { type: 'google_storage_bucket', kind: 'Cloud Storage bucket', match: { by: 'row', recordType: 'bucket' } },
  'google_pubsub_topic.topics': { type: 'google_pubsub_topic', kind: 'Pub/Sub topic', match: { by: 'row', recordType: 'topic' } },
  'google_monitoring_alert_policy.alerts': { type: 'google_monitoring_alert_policy', kind: 'Cloud Monitoring alert policy', match: { by: 'row', recordType: 'alert' } },
  'google_monitoring_uptime_check_config.alerts': { type: 'google_monitoring_uptime_check_config', kind: 'Cloud Monitoring uptime check', match: { by: 'row', recordType: 'alert' } },
  // Load balancer parts, firewall policies and private DNS zone for calls to Internal services.
  'google_compute_global_address.lb': { type: 'google_compute_global_address', kind: 'load balancer address', match: { by: 'has_lb' } },
  'google_compute_region_network_endpoint_group.lb': { type: 'google_compute_region_network_endpoint_group', kind: 'load balancer network endpoint group', match: { by: 'lb_service' } },
  'google_compute_backend_service.lb': { type: 'google_compute_backend_service', kind: 'load balancer backend service', match: { by: 'lb_service' } },
  'google_compute_managed_ssl_certificate.lb': { type: 'google_compute_managed_ssl_certificate', kind: 'HTTPS certificate', match: { by: 'lb_domain' } },
  'google_compute_url_map.lb': { type: 'google_compute_url_map', kind: 'load balancer URL map', match: { by: 'has_lb' } },
  'google_compute_target_https_proxy.lb': { type: 'google_compute_target_https_proxy', kind: 'load balancer HTTPS proxy', match: { by: 'has_lb' } },
  'google_compute_global_forwarding_rule.lb_https': { type: 'google_compute_global_forwarding_rule', kind: 'load balancer HTTPS forwarding rule', match: { by: 'has_lb' } },
  'google_compute_url_map.lb_redirect': { type: 'google_compute_url_map', kind: 'load balancer HTTP redirect map', match: { by: 'has_lb' } },
  'google_compute_target_http_proxy.lb_redirect': { type: 'google_compute_target_http_proxy', kind: 'load balancer HTTP proxy', match: { by: 'has_lb' } },
  'google_compute_global_forwarding_rule.lb_http': { type: 'google_compute_global_forwarding_rule', kind: 'load balancer HTTP forwarding rule', match: { by: 'has_lb' } },
  'google_dns_record_set.lb': { type: 'google_dns_record_set', kind: 'DNS record', match: { by: 'lb_dns_domain' } },
  'google_compute_security_policy.firewall': { type: 'google_compute_security_policy', kind: 'firewall policy', match: { by: 'firewall_service' } },
  'google_dns_managed_zone.run_app': { type: 'google_dns_managed_zone', kind: 'private DNS zone', match: { by: 'has_private_calls' } },
  'google_dns_record_set.run_app': { type: 'google_dns_record_set', kind: 'private DNS record', match: { by: 'has_private_calls' } },
  'google_dns_record_set.run_app_wildcard': { type: 'google_dns_record_set', kind: 'private DNS record', match: { by: 'has_private_calls' } },
};

interface TofuStateResource {
  mode?: unknown; type?: unknown; name?: unknown;
  instances?: { index_key?: unknown; attributes?: Record<string, unknown> }[];
}

/**
 * Compares the environment's OpenTofu state with the records copy. Each of the environment's own
 * resources is in the state under its row id (`for_each` over the records: infra/opentofu); read
 * replicas under `<database id>/<replica name>`; load balancer parts, firewall policies and the
 * private DNS zone under their service id, domain name or environment count. A resource in the
 * state that the copy has no applied record of is "unknown": a plan built from the rebuilt records
 * would delete it.
 */
export function compareStateWithRecords(
  state: { bytes: Buffer | string; generation: string } | null, records: EnvironmentRecords,
): RecordsCopyStateCheck {
  const copyGeneration = records.stateGeneration ?? null;
  if (!state) {
    return { found: false, generation: null, copyGeneration, changedSinceCopy: copyGeneration !== null, unknownResources: [], unreadable: false };
  }
  const base = { found: true, generation: state.generation, copyGeneration, changedSinceCopy: copyGeneration !== state.generation };
  let parsed: { resources?: unknown };
  try {
    parsed = JSON.parse(typeof state.bytes === 'string' ? state.bytes : state.bytes.toString('utf8')) as { resources?: unknown };
  } catch {
    return { ...base, unknownResources: [], unreadable: true };
  }
  if (!parsed || typeof parsed !== 'object' || (parsed.resources !== undefined && !Array.isArray(parsed.resources))) {
    return { ...base, unknownResources: [], unreadable: true };
  }
  const appliedList = records.resources.filter(resource => resource.appliedSpec);
  const applied = new Map(appliedList.map(resource => [resource.id.toLowerCase(), resource]));
  const appliedLbDomains = new Set<string>();
  const appliedLbDnsDomains = new Set<string>();
  for (const resource of appliedList) {
    if (resource.type !== 'service') continue;
    const domains = serviceLoadBalancerDomains(resource.appliedSpec);
    const dnsZone = typeof (resource.appliedSpec as { dnsZone?: unknown }).dnsZone === 'string'
      && (resource.appliedSpec as { dnsZone: string }).dnsZone.trim() !== '';
    for (const domain of domains) {
      const normalized = domain.toLowerCase();
      appliedLbDomains.add(normalized);
      if (dnsZone) appliedLbDnsDomains.add(normalized);
    }
  }
  const hasLb = appliedLbDomains.size > 0;
  const hasPrivateCalls = environmentHasPrivateServiceCalls(
    appliedList.map(resource => ({ resourceType: resource.type, spec: resource.appliedSpec })),
  );
  const unknown: string[] = [];
  for (const resource of (parsed.resources ?? []) as TofuStateResource[]) {
    if (resource?.mode !== 'managed' || typeof resource.type !== 'string' || typeof resource.name !== 'string') continue;
    const block = STATE_BLOCKS[`${resource.type}.${resource.name}`];
    if (!block) continue;
    for (const instance of resource.instances ?? []) {
      const key = typeof instance?.index_key === 'string' ? instance.index_key.toLowerCase() : '';
      const attributes = instance?.attributes ?? {};
      // An alert policy's and an uptime check's `name` is a path with Google's id: their display name reads better.
      const native = String(attributes.display_name ?? attributes.name ?? attributes.secret_id ?? (key || (instance?.index_key ?? '')));
      let knownHere = false;
      switch (block.match.by) {
        case 'row': {
          const known = applied.get(key);
          knownHere = Boolean(known && known.type === block.match.recordType);
          break;
        }
        case 'replica': {
          const [rowId, replica] = key.split('/');
          const known = applied.get(rowId ?? '');
          knownHere = Boolean(
            known && known.type === 'database'
            && Array.isArray((known.appliedSpec as { readReplicas?: unknown }).readReplicas)
            && ((known.appliedSpec as { readReplicas: { name?: unknown }[] }).readReplicas).some(entry => entry?.name === replica),
          );
          break;
        }
        case 'lb_service': {
          const known = applied.get(key);
          knownHere = Boolean(known && known.type === 'service' && serviceLoadBalancerDomains(known.appliedSpec).length > 0);
          break;
        }
        case 'firewall_service': {
          const known = applied.get(key);
          knownHere = Boolean(
            known && known.type === 'service'
            && serviceLoadBalancerDomains(known.appliedSpec).length > 0
            && serviceFirewall(known.appliedSpec) !== null,
          );
          break;
        }
        case 'lb_domain':
          knownHere = appliedLbDomains.has(key);
          break;
        case 'lb_dns_domain':
          knownHere = appliedLbDnsDomains.has(key);
          break;
        case 'has_lb':
          knownHere = hasLb;
          break;
        case 'has_private_calls':
          knownHere = hasPrivateCalls;
          break;
      }
      if (!knownHere) unknown.push(`${block.kind} ${native}`);
    }
  }
  return { ...base, unknownResources: [...new Set(unknown)].sort(), unreadable: false };
}

/** Why a copy that is older than the state cannot be rebuilt (names what would be deleted). */
export function rebuildUnknownResourcesRefusal(names: readonly string[]): string {
  return `Soldeck's records of this environment hold resources this records copy does not know: ${names.join(', ')}. ` +
    'The copy was written before they were made, so the first change after a rebuild would delete them. Nothing was rebuilt. ' +
    'If the install that wrote it still runs, let it finish its work so it writes a new copy, then read the bucket again.';
}

export function rebuildNewerElsewhereRefusal(bucket: string): string {
  return `A newer records copy of this environment is in gs://${bucket}. Read the records bucket again and rebuild from that one.`;
}

export const REBUILD_STATE_UNREADABLE_REFUSAL =
  'Soldeck\'s records next to this records copy cannot be read, so Soldeck cannot check that the copy knows every resource in them. Nothing was rebuilt.';

export const REBUILD_NO_STATE_REFUSAL =
  'This records copy says resources were applied, but Soldeck\'s records are missing next to it. ' +
  'A rebuild would try to create them again, so nothing was rebuilt.';

/** The confirmation asked when the state changed after the copy was written (no unknown resource). */
export const REBUILD_STATE_CHANGED_CONFIRMATION =
  'Soldeck\'s records of this environment changed after this records copy was written, so the copy may hold older settings than Google Cloud has. ' +
  'It knows every resource in those records. The first change after the rebuild waits for your approval and shows every difference.';

/** Refusal of a rebuild request that did not confirm `REBUILD_STATE_CHANGED_CONFIRMATION`. */
export const REBUILD_STATE_CHANGED_REFUSAL =
  `${REBUILD_STATE_CHANGED_CONFIRMATION} Confirm this in the rebuild dialog to rebuild it.`;

/** What the state says about rebuilding: a refusal, a confirmation to ask for, or nothing. */
export function stateCheckDecision(check: RecordsCopyStateCheck, records: EnvironmentRecords): { refusal: string | null; confirmation: string | null } {
  if (check.unreadable) return { refusal: REBUILD_STATE_UNREADABLE_REFUSAL, confirmation: null };
  if (check.unknownResources.length) return { refusal: rebuildUnknownResourcesRefusal(check.unknownResources), confirmation: null };
  if (!check.found && records.resources.some(resource => resource.appliedSpec)) return { refusal: REBUILD_NO_STATE_REFUSAL, confirmation: null };
  if (check.found && check.changedSinceCopy) return { refusal: null, confirmation: REBUILD_STATE_CHANGED_CONFIRMATION };
  return { refusal: null, confirmation: null };
}

/* ------------------------------------------------------------------------------------------------
 * Is the install that wrote it still running?
 * --------------------------------------------------------------------------------------------- */

export type RecordsCopyLivenessSign =
  /** Its OpenTofu lock object (`default.tflock`) is there: it is applying right now (Google's write time of the lock). */
  | 'state_lock'
  /** Its install marker's heartbeat (`lastSeenAt`), rewritten every few hours by a running install. */
  | 'heartbeat'
  /** Cloud Storage's update time of its marker, records copy or state. */
  | 'object_update'
  /** Google created a resource labelled with its id for this environment. */
  | 'resource_created';

export interface RecordsCopyLiveness {
  looksLive: boolean;
  /** The newest sign that it ran (Google's time), ISO, or null. */
  lastSeenAt: string | null;
  /** What that sign was. */
  seenBy: RecordsCopyLivenessSign | null;
  windowHours: number;
  /**
   * A sync saw resources in this project labelled with that install's id for this environment.
   * Not a sign that it runs (labels stay after an install stops), only that its resources exist.
   */
  labelled: boolean;
}

/**
 * Whether the install that wrote a records copy looks live: something only a running install does,
 * timed by Google, within `LIVE_INSTALL_WINDOW_HOURS` (see there). Labels alone never count. The same
 * window the take-over uses: when it looks live, the take-over after a rebuild needs that install's id typed.
 */
export function recordsCopyLiveness(signs: {
  lockAt?: string | null; heartbeatAt?: string | null; objectUpdatedAt?: readonly (string | null | undefined)[];
  labelledCreatedAt?: string | null; labelled?: boolean;
}, now: Date = new Date()): RecordsCopyLiveness {
  const candidates: { at: number; iso: string; seenBy: RecordsCopyLivenessSign }[] = [];
  const add = (value: string | null | undefined, seenBy: RecordsCopyLivenessSign) => {
    const at = value ? Date.parse(value) : Number.NaN;
    if (Number.isFinite(at)) candidates.push({ at, iso: new Date(at).toISOString(), seenBy });
  };
  add(signs.lockAt, 'state_lock');
  add(signs.heartbeatAt, 'heartbeat');
  for (const updated of signs.objectUpdatedAt ?? []) add(updated, 'object_update');
  add(signs.labelledCreatedAt, 'resource_created');
  candidates.sort((a, b) => b.at - a.at);
  const newest = candidates[0];
  const windowMs = LIVE_INSTALL_WINDOW_HOURS * 60 * 60 * 1000;
  return {
    looksLive: Boolean(newest && now.getTime() - newest.at < windowMs),
    lastSeenAt: newest?.iso ?? null,
    seenBy: newest?.seenBy ?? null,
    windowHours: LIVE_INSTALL_WINDOW_HOURS,
    labelled: signs.labelled === true,
  };
}

const SIGN_TEXT: Record<RecordsCopyLivenessSign, string> = {
  state_lock: 'is currently changing this environment',
  heartbeat: 'reported in as running',
  object_update: 'updated this environment\'s records',
  resource_created: 'created a resource of this environment',
};

/** Plain line for the panel. `at` formats a time for the page. */
export function recordsCopyLivenessText(live: RecordsCopyLiveness, installId: string, at: (iso: string) => string = iso => iso): string {
  const other = `Install ${shortInstallId(installId)}`;
  const labelled = live.labelled ? ' Its resources are still labelled with its id, which says only that they exist.' : '';
  if (!live.looksLive || !live.seenBy || !live.lastSeenAt) {
    const last = live.lastSeenAt ? ` It was last seen running at ${at(live.lastSeenAt)}.` : '';
    return `${other} was not seen running in the last ${live.windowHours} hours.${last}${labelled}`;
  }
  return `${other} was seen running at ${at(live.lastSeenAt)} (it ${SIGN_TEXT[live.seenBy]}), so it may still be running. ` +
    `After a rebuild, taking over needs its id typed.${labelled}`;
}

/* ------------------------------------------------------------------------------------------------
 * The decision
 * --------------------------------------------------------------------------------------------- */

/** What this install's database says about a records copy's environment and project. */
export interface RebuildContext {
  /** The organisation of the acting account (every install has one fixed organisation). */
  organizationId: string;
  project: { projectId: string; defaultRegion: string; disconnected: boolean; stateBucket: string | null };
  /** The environment id exists here (in any organisation). */
  environmentExists: boolean;
  /** The organisation an application with the records' application id belongs to here, or null. */
  applicationOrganizationId: string | null;
  /** The bucket the copy was found in. */
  foundBucket: string;
}

/** Why this records copy cannot be rebuilt here, or null when it can. */
export function rebuildRefusal(records: EnvironmentRecords, context: RebuildContext): string | null {
  if (context.environmentExists) return REBUILD_ENVIRONMENT_EXISTS_REFUSAL;
  if (records.organizationId.toLowerCase() !== context.organizationId.toLowerCase()) return REBUILD_ORGANIZATION_REFUSAL;
  if (context.applicationOrganizationId && context.applicationOrganizationId.toLowerCase() !== context.organizationId.toLowerCase()) {
    return REBUILD_APPLICATION_OTHER_ORGANIZATION_REFUSAL;
  }
  if (records.environment.project.projectId !== context.project.projectId) {
    return rebuildProjectRefusal(records.environment.project.projectId);
  }
  if (context.project.disconnected) return REBUILD_DISCONNECTED_REFUSAL;
  if (records.environment.region !== context.project.defaultRegion) {
    return rebuildRegionRefusal(records.environment.region, context.project.defaultRegion);
  }
  if (context.project.stateBucket && context.project.stateBucket !== context.foundBucket) {
    return rebuildStateBucketRefusal(context.foundBucket, context.project.stateBucket);
  }
  return null;
}

/** Names are unique here; a taken name gets this suffix, and the user can rename it afterwards. */
export function rebuiltName(name: string, installId: string): string {
  const suffix = ` (from install ${shortInstallId(installId)})`;
  return `${name.slice(0, Math.max(1, 100 - suffix.length))}${suffix}`;
}

/** What a finished rebuild reports. */
export interface RebuildResult {
  environmentId: string;
  environmentName: string;
  applicationId: string;
  applicationName: string;
  /** The application already existed here (same id) and was reused. */
  applicationReused: boolean;
  resourceCount: number;
  deploymentSourceCount: number;
  /** The install that wrote the records: the environment's origin until a take-over. */
  originInstallId: string;
  /** Plain notes (renamed because the name was taken, GitHub connection to set up again, state bucket recorded). */
  notes: string[];
  /** The take-over will need that install's id typed. */
  looksLive: boolean;
}

/* ------------------------------------------------------------------------------------------------
 * The first change after a rebuild (or after this database's records replaced a newer copy)
 * --------------------------------------------------------------------------------------------- */

/**
 * Why the first change waits. The records may know less than the OpenTofu state: a resource made
 * after the copy was written (or after the restored backup) is in the state and in no record here,
 * and OpenTofu plans to delete what has no record.
 */
export function firstChangeReviewNote(reason: 'rebuilt' | 'replaced', unrequestedDeletes: readonly string[]): string {
  const why = reason === 'rebuilt'
    ? 'This is the first change since this environment was rebuilt from its records copy'
    : 'This is the first change since this database\'s records replaced a newer records copy';
  const head = `${why}, so it waits for your approval whatever this environment's settings say. ` +
    'Its records may not know everything that exists in Google Cloud.';
  if (!unrequestedDeletes.length) return `${head} It deletes nothing you did not ask for.`;
  return `${head} It deletes or replaces these, which you did not ask for: ${unrequestedDeletes.join('; ')}. ` +
    'If any of them should stay, do not apply this change.';
}

/**
 * The deletes and replacements of a preview (`- Delete …`, `-/+ Replace …` lines) that the change
 * did not ask for. A change that removes a resource asked for the lines that end with its name.
 */
export function unrequestedDeletes(planOutput: string, askedToDelete: string | null): string[] {
  return planOutput.split('\n').map(line => line.trim())
    .filter(line => line.startsWith('- Delete ') || line.startsWith('-/+ Replace '))
    .filter(line => !(askedToDelete && line.startsWith('- Delete ') && line.endsWith(` ${askedToDelete}`)));
}
