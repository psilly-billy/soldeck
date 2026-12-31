/**
 * How the change preview names the OpenTofu resources of a plan: a plain label for the resource
 * kind ("Service", "Bucket") and the name the user gave the resource in Soldeck, never its id.
 */
import type { PlannedResource } from '../../../packages/core/src/managed-resources';
import { TOPIC_PLAN_LABELS } from '../../../packages/core/src/topics';
import { ALERT_PLAN_LABELS } from '../../../packages/core/src/alerts';
import { PRIVATE_CALLS_PLAN_LABELS } from '../../../packages/core/src/private-service-calls';
import { FIREWALL_PLAN_LABEL } from '../../../packages/core/src/service-firewall';
import type { TofuPlanView } from '@soldeck/gcp/structural-apply-recovery';

export const resourceLabels = new Map([
  ['google_cloud_run_v2_service', 'Service'],
  ['google_cloud_run_v2_job', 'Job'],
  ['google_sql_database_instance', 'Database'],
  ['google_secret_manager_secret', 'Secret'],
  ['google_storage_bucket', 'Bucket'],
  ['google_cloud_scheduler_job', 'Scheduler job'],
  ['google_compute_network', 'VPC network'],
  ['google_compute_subnetwork', 'VPC subnet'],
  ['google_compute_global_address', 'Private service range'],
  ['google_service_networking_connection', 'Private service connection'],
  ['google_compute_region_network_endpoint_group', 'Load balancer endpoint for Service'],
  ['google_compute_backend_service', 'Load balancer backend for Service'],
  ['google_compute_security_policy', FIREWALL_PLAN_LABEL],
  ['google_compute_managed_ssl_certificate', 'HTTPS certificate for domain'],
  ['google_compute_url_map', 'Load balancer routing'],
  ['google_compute_target_https_proxy', 'Load balancer HTTPS proxy'],
  ['google_compute_target_http_proxy', 'Load balancer HTTP proxy (redirects to HTTPS)'],
  ['google_compute_global_forwarding_rule', 'Load balancer port'],
  ['google_dns_record_set', 'DNS record for domain'],
  ['google_dns_managed_zone', PRIVATE_CALLS_PLAN_LABELS.zone],
  ['google_service_account', 'Service Account'],
  ['google_cloud_run_v2_job_iam_member', 'Scheduler invocation grant'],
  ['google_cloud_run_v2_service_iam_member', 'Public access (anyone on the internet, allUsers) for Service'],
  ['google_secret_manager_secret_iam_member', 'Secret access grant'],
  ['google_storage_bucket_iam_member', 'Bucket access grant'],
  ['google_project_iam_member', 'Cloud SQL IAM login grant'],
  ['google_pubsub_topic', TOPIC_PLAN_LABELS.topic],
  ['google_pubsub_topic_iam_member', TOPIC_PLAN_LABELS.publisher],
  ['google_pubsub_subscription_iam_member', TOPIC_PLAN_LABELS.puller],
  ['google_service_account_iam_member', TOPIC_PLAN_LABELS.tokenCreator],
  ['google_monitoring_alert_policy', ALERT_PLAN_LABELS.policy],
  ['google_monitoring_uptime_check_config', ALERT_PLAN_LABELS.uptimeCheck],
  ['google_monitoring_notification_channel', ALERT_PLAN_LABELS.channel],
]);

/**
 * The label of a resource kind. A read replica is a Database resource, and a permission for one
 * service to call another an invoker grant, each under its own block name.
 */
export function planResourceLabel(type: string, resourceName?: string): string {
  if (type === 'google_sql_database_instance' && resourceName === 'read_replicas') return 'Database read replica';
  // The environment's load balancer: its public address (the other global address is the private range).
  if (type === 'google_compute_global_address' && resourceName === 'lb') return 'Load balancer address (public)';
  if (type === 'google_compute_url_map' && resourceName === 'lb_redirect') return 'Load balancer redirect from HTTP to HTTPS';
  if (type === 'google_compute_global_forwarding_rule' && resourceName === 'lb_https') return 'Load balancer port 443 (HTTPS)';
  if (type === 'google_compute_global_forwarding_rule' && resourceName === 'lb_http') return 'Load balancer port 80 (redirects to HTTPS)';
  // The records of the private run.app zone ("Calls to Internal services" in infra/opentofu/serverless-core/main.tf).
  if (type === 'google_dns_record_set' && resourceName === 'run_app') return PRIVATE_CALLS_PLAN_LABELS.apexRecord;
  if (type === 'google_dns_record_set' && resourceName === 'run_app_wildcard') return PRIVATE_CALLS_PLAN_LABELS.wildcardRecord;
  // "Permission to call Service worker for Service api": the caller's service account gets the invoker role.
  if (type === 'google_cloud_run_v2_service_iam_member' && resourceName === 'service_invoker') {
    return 'Permission to call (Cloud Run invoker) Service';
  }
  // A topic's subscriptions (infra/opentofu/serverless-core/pubsub.tf): one kind, two blocks.
  if (type === 'google_pubsub_subscription') return resourceName === 'push' ? TOPIC_PLAN_LABELS.push : TOPIC_PLAN_LABELS.pull;
  if (type === 'google_cloud_run_v2_service_iam_member' && resourceName === 'pubsub_push') return TOPIC_PLAN_LABELS.pushInvoker;
  if (type === 'google_service_account' && resourceName === 'pubsub_push') return TOPIC_PLAN_LABELS.pushAccount;
  return resourceLabels.get(type) ?? type;
}

/** Attribute that holds a resource's own name in the plan, by resource kind. */
const NAME_ATTRIBUTE: Record<string, string> = {
  google_cloud_run_v2_service: 'name',
  google_cloud_run_v2_job: 'name',
  google_sql_database_instance: 'name',
  google_storage_bucket: 'name',
  google_secret_manager_secret: 'secret_id',
  google_pubsub_topic: 'name',
};

/**
 * An alert's policy and uptime check have no name of their own in the plan: the module writes the
 * alert's name into their display names (infra/opentofu/serverless-core/monitoring.tf).
 */
const ALERT_DISPLAY_NAME: Record<string, RegExp> = {
  google_monitoring_alert_policy: /^Soldeck alert ([a-z0-9-]+): /,
  google_monitoring_uptime_check_config: /^Soldeck uptime check ([a-z0-9-]+) of /,
};

/**
 * A service's firewall policy is named by a hash: the module writes the service's name at the end of
 * its description (infra/opentofu/serverless-core/firewall.tf), keyed by the service's id like the
 * service itself.
 */
const FIREWALL_DESCRIPTION = /, service=([a-z][a-z0-9-]*)$/;

/**
 * Resource id to name: the resources of this plan first, then any others given (the last applied
 * ones, so a resource being deleted is still named), then the name OpenTofu has for a resource
 * that neither list holds (a Bucket being deleted, for example).
 */
export function planNameMap(resources: readonly PlannedResource[], view?: TofuPlanView): Map<string, string> {
  const names = new Map<string, string>();
  for (const { id, spec } of resources) {
    if (!names.has(id) && typeof spec?.name === 'string' && spec.name) names.set(id, spec.name);
  }
  for (const change of view?.resource_changes ?? []) {
    const index = (change as { index?: unknown }).index;
    if (typeof index !== 'string' || names.has(index)) continue;
    const values = change.change.before ?? change.change.after;
    if (change.type === 'google_compute_security_policy') {
      const description = values?.description;
      const serviceName = typeof description === 'string' ? FIREWALL_DESCRIPTION.exec(description)?.[1] : undefined;
      if (serviceName) names.set(index, serviceName);
      continue;
    }
    const alertPattern = ALERT_DISPLAY_NAME[change.type];
    if (alertPattern) {
      const displayName = values?.display_name;
      const alertName = typeof displayName === 'string' ? alertPattern.exec(displayName)?.[1] : undefined;
      if (alertName) names.set(index, alertName);
      continue;
    }
    const attribute = NAME_ATTRIBUTE[change.type];
    if (!attribute) continue;
    const value = values?.[attribute];
    if (typeof value === 'string' && value) names.set(index, value.slice(value.lastIndexOf('/') + 1));
  }
  return names;
}

const WORKLOAD_LABELS: Record<string, string> = { service: 'Service', job: 'Job' };

/**
 * The name shown after a plan line's label. A `for_each` key is a Managed Resource id (shown by
 * name), a key made of ids (a runtime Service Account `service/<id>`, a grant `<secret id>/job/<id>`,
 * a read replica `<database id>/<replica>`), or a name; a `count` index (`0`) means nothing to the
 * operator, so the label stands alone.
 */
export function planResourceName(names: ReadonlyMap<string, string>, key: unknown, resourceName: string): string | null {
  if (typeof key === 'number') return null;
  if (typeof key !== 'string') return resourceName;
  const direct = names.get(key);
  if (direct) return direct;
  const workload = /^(service|job)\/([^/]+)$/.exec(key);
  if (workload && names.has(workload[2])) return `for ${WORKLOAD_LABELS[workload[1]]} ${names.get(workload[2])}`;
  const grant = /^([^/]+)\/(service|job)\/([^/]+)$/.exec(key);
  if (grant && (names.has(grant[1]) || names.has(grant[3]))) {
    return `${names.get(grant[1]) ?? grant[1]} for ${WORKLOAD_LABELS[grant[2]]} ${names.get(grant[3]) ?? grant[3]}`;
  }
  const replica = /^([^/]+)\/([^/]+)$/.exec(key);
  if (replica && names.has(replica[1])) return replica[2];
  return key;
}
