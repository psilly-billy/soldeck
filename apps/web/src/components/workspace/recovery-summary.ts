/**
 * Plain-language summary of a structural change that stopped and needs a decision
 * (`status = recovery_required`). Pure: no React, no fetching.
 *
 * The worker records the provider error with engine framing around it ("OpenTofu apply outcome is
 * unknown…", resource addresses like `google_sql_database_instance.databases["<uuid>"]`). The
 * operator first sees one sentence about what broke, named by resource, and whether anything was
 * changed. The provider error stays available behind "Show full error", without the engine framing.
 */

import { plainMessage } from '../../lib/plain-messages';

/** Resolves a Managed Resource id to its name and kind label (`Database`, `Bucket`, …). */
export type RecoveryNameLookup = (resourceId: string) => { name: string; kindLabel: string | null } | undefined;

export interface RecoverySummary {
  /** What broke, in one or two short sentences, by resource name. */
  headline: string;
  /** Whether anything was changed, and what Soldeck did about it. */
  changed: string;
  /** The provider error without engine framing; `null` when nothing useful was recorded. */
  fullError: string | null;
}

/** Engine resource types as an operator would name them. Mirrors the worker's plan labels. */
const TYPE_LABELS: Record<string, string> = {
  google_cloud_run_v2_service: 'Service',
  google_cloud_run_v2_job: 'Job',
  google_sql_database_instance: 'Database',
  google_sql_database: 'Database',
  google_sql_user: 'Database user',
  google_secret_manager_secret: 'Secret',
  google_secret_manager_secret_version: 'Secret value',
  google_storage_bucket: 'Bucket',
  google_pubsub_topic: 'Topic',
  google_pubsub_subscription: 'Topic subscription',
  google_pubsub_topic_iam_member: 'Topic access grant',
  google_pubsub_subscription_iam_member: 'Topic subscription access grant',
  google_monitoring_alert_policy: 'Alert',
  google_monitoring_uptime_check_config: 'Alert uptime check',
  google_monitoring_notification_channel: 'Alert email channel',
  google_cloud_scheduler_job: 'Scheduler job',
  google_compute_network: 'VPC network',
  google_compute_subnetwork: 'VPC subnet',
  google_compute_global_address: 'Private service range',
  google_service_networking_connection: 'Private service connection',
  google_compute_region_network_endpoint_group: 'Load balancer endpoint',
  google_compute_backend_service: 'Load balancer backend',
  google_compute_security_policy: 'Firewall rules',
  google_compute_managed_ssl_certificate: 'HTTPS certificate',
  google_compute_url_map: 'Load balancer routing',
  google_compute_target_https_proxy: 'Load balancer HTTPS proxy',
  google_compute_target_http_proxy: 'Load balancer HTTP proxy',
  google_compute_global_forwarding_rule: 'Load balancer port',
  google_dns_record_set: 'DNS record',
  google_dns_managed_zone: 'Private DNS zone',
  google_service_account: 'Service account',
};

/** Blocks of one resource type that the worker labels on their own (planResourceLabel). */
const BLOCK_LABELS: Record<string, string> = {
  'google_cloud_run_v2_service_iam_member.service_invoker': 'permission to call',
  'google_cloud_run_v2_service_iam_member.public_invoker': 'public access',
  'google_dns_record_set.run_app': 'private DNS record for run.app',
  'google_dns_record_set.run_app_wildcard': 'private DNS record for every run.app address',
  'google_dns_managed_zone.run_app': 'private DNS zone for run.app',
};

/** Sentences the worker adds around the provider error. None of them help the operator decide. */
const ENGINE_FRAMING = [
  /OpenTofu apply outcome is unknown\.\s*/gi,
  /Recovery is required\.\s*/gi,
  /OpenTofu (?:destroy )?apply failed:\s*/gi,
  /OpenTofu backend exclusivity or a zero-change verification plan could not be established\.\s*/gi,
  /Soldeck could not confirm afterwards which parts of the change were made\.\s*/gi,
];

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const ADDRESS = /\b(google_[a-z0-9_]+)\.([a-z0-9_]+)(?:\[(?:"([^"]+)"|(\d+))\])?/i;

function stripFraming(message: string | null | undefined): string {
  let text = message ?? '';
  for (const pattern of ENGINE_FRAMING) text = text.replace(pattern, '');
  return text.trim();
}

/** The provider error without the engine's framing sentences, in plain words (`plainMessage`). */
export function cleanRecoveryError(message: string | null | undefined): string | null {
  return plainMessage(stripFraming(message)) || null;
}

/** The resource Google Cloud refused, named the way the operator knows it. */
function refusedResource(message: string, lookup: RecoveryNameLookup): string | null {
  const match = ADDRESS.exec(message);
  if (!match) return null;
  const [, type, block, key] = match;
  const own = BLOCK_LABELS[`${type.toLowerCase()}.${block.toLowerCase()}`];
  // A grant's key starts with the id of the Service it is on (`<service>` or `<service>/service/<caller>`).
  const on = type.toLowerCase().endsWith('_iam_member') && key ? lookup(key.split('/')[0])?.name : undefined;
  if (own) return `the ${own}${on ? ` on the Service ${on}` : ''}`;
  const known = key ? lookup(key) : undefined;
  const label = known?.kindLabel ?? TYPE_LABELS[type.toLowerCase()] ?? 'resource';
  if (known) return `the ${label} ${known.name}`;
  // A name that is not an internal id is already what the operator typed.
  if (key && !UUID.test(key)) return `the ${label} ${key}`;
  return `a ${label}`;
}

/** Why Google Cloud refused, as a short clause, when the error says so clearly. */
function refusalReason(message: string): string | null {
  if (/when the instance is stopped|instance is not running/i.test(message)) return 'because it is stopped';
  // Both are answered 409 too, so they are read before the busy answer below.
  if (/bucket name is not available|bucket namespace is shared/i.test(message)) {
    return 'because that name is already used by a bucket somewhere else in Google Cloud, where bucket names are shared by everyone';
  }
  if (/already exists|alreadyExists/i.test(message)) return 'because something with that name already exists';
  if (/Error 409|cannot be queued|operation (?:is )?(?:already )?in progress|another operation/i.test(message)) {
    return 'because Google Cloud was still busy with another change to it';
  }
  if (/BILLING_DISABLED|billing account[^.\n]{0,80}(?:not found|disabled|closed|is not open)|billing (?:must|needs to) be enabled|requires billing|billing (?:to be|is not|has not been|isn't) enabled|billing is (?:disabled|turned off)|has no billing account|enable billing on project/i.test(message)) {
    return 'because billing is turned off or not linked for this project';
  }
  if (/Error 403|permission|PERMISSION_DENIED/i.test(message)) return 'because your Google account does not have permission';
  if (/Error 429|quota|rate limit|RESOURCE_EXHAUSTED/i.test(message)) return 'because a Google Cloud quota or limit was reached';
  if (/Error 404|notFound|was not found/i.test(message)) return 'because Google Cloud could not find it';
  return null;
}

/**
 * One-sentence summary for the recovery panel. `subject` is the change's own target, already
 * phrased (`the Bucket media`), and `verbing` the change's verb as a gerund (`creating`).
 */
export function recoverySummary(input: {
  errorMessage: string | null;
  subject: string;
  verbing: string;
  lookup: RecoveryNameLookup;
}): RecoverySummary {
  const fullError = cleanRecoveryError(input.errorMessage);
  // Classify on the recorded wording; show the plain one.
  const message = stripFraming(input.errorMessage);
  const fromGoogle = /googleapi|Error \d{3}\b/i.test(message);
  const refused = refusedResource(message, input.lookup);
  const reason = refusalReason(message);
  const target = refused ?? input.subject;

  let headline: string;
  if (/lock is held|lock on this environment's records is still held/i.test(message)) {
    headline = `Soldeck stopped while ${input.verbing} ${input.subject} because the lock on this environment's records was still held. The details below say who holds it and how to release it.`;
  } else if (/holds a live lease|still be starting/i.test(message)) {
    headline = `Soldeck stopped while ${input.verbing} ${input.subject} because another run still seemed to be working on this environment.`;
  } else if (fromGoogle || reason) {
    headline = `Google Cloud refused to change ${target}${reason ? ' ' + reason : ''}.`;
    if (refused && refused !== input.subject) {
      headline += ` This happened while ${input.verbing} ${input.subject}.`;
    }
  } else {
    headline = `Soldeck stopped part-way through ${input.verbing} ${input.subject}.`;
  }

  return {
    headline,
    changed: 'Soldeck could not confirm which parts of this change were made before it stopped, so it has paused changes to this environment until you choose what to do.',
    fullError,
  };
}

/** `Create` → `creating`, for "while creating the Bucket media". */
export function gerund(verb: string): string {
  const lower = verb.toLowerCase();
  if (lower.endsWith('e')) return lower.slice(0, -1) + 'ing';
  return lower + 'ing';
}
