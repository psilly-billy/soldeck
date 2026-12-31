/**
 * The teardown preview from OpenTofu's destroy plan: each resource the user made named as the change
 * preview names it (plan-names.ts), the supporting pieces counted by kind, and each bucket with the
 * number of files Cloud Storage holds in it now. The wording itself is in
 * packages/core/src/teardown-preview.ts, shared with the fake cloud mode.
 */
import { bucketFilesPhrase, type EnvironmentDestroyResourceInput } from '@soldeck/core';
import { teardownPreviewText, type TeardownPreviewItem } from '../../../packages/core/src/teardown-preview';
import type { TofuPlanView } from '@soldeck/gcp/structural-apply-recovery';
import { GcpBucketsAdapter } from '@soldeck/gcp/gcp-buckets';
import { countBucketObjects } from '@soldeck/gcp/gcp-bucket-object-count';
import { planNameMap, planResourceLabel, planResourceName } from './plan-names';

type PlannedChange = NonNullable<TofuPlanView['resource_changes']>[number] & { name?: string; index?: unknown };

/** The kinds a person made in Soldeck, and the plan attribute that holds each one's own name. */
const OWN_NAME: Record<string, string> = {
  google_cloud_run_v2_service: 'name',
  google_cloud_run_v2_job: 'name',
  google_sql_database_instance: 'name',
  google_secret_manager_secret: 'secret_id',
  google_storage_bucket: 'name',
  google_pubsub_topic: 'name',
  // Google names a policy by a number it picks: the alert is named by its row id, as Soldeck has it.
  google_monitoring_alert_policy: '',
};

/** What each supporting piece is called in the preview's "and N supporting pieces" line. */
const SUPPORTING_NOUNS: Record<string, string> = {
  google_service_account: 'service account',
  google_cloud_run_v2_job_iam_member: 'access grant',
  google_cloud_run_v2_service_iam_member: 'access grant',
  google_secret_manager_secret_iam_member: 'access grant',
  google_storage_bucket_iam_member: 'access grant',
  google_project_iam_member: 'access grant',
  google_cloud_scheduler_job: 'schedule',
  google_compute_network: 'private network',
  google_compute_subnetwork: 'private subnet',
  google_compute_global_address: 'private address range',
  google_service_networking_connection: 'private service connection',
  google_compute_region_network_endpoint_group: 'load balancer piece',
  google_compute_backend_service: 'load balancer piece',
  google_compute_url_map: 'load balancer piece',
  google_compute_target_https_proxy: 'load balancer piece',
  google_compute_target_http_proxy: 'load balancer piece',
  google_compute_global_forwarding_rule: 'load balancer piece',
  google_compute_managed_ssl_certificate: 'HTTPS certificate',
  google_compute_security_policy: 'firewall',
  google_dns_record_set: 'DNS record',
  google_dns_managed_zone: 'private DNS zone',
  google_pubsub_topic_iam_member: 'access grant',
  google_pubsub_subscription_iam_member: 'access grant',
  google_service_account_iam_member: 'access grant',
  google_pubsub_subscription: 'topic subscription',
  google_monitoring_uptime_check_config: 'uptime check',
  google_monitoring_notification_channel: 'alert email address',
};

function supportingNoun(change: PlannedChange): string {
  if (change.type === 'google_compute_global_address' && change.name === 'lb') return 'load balancer address';
  if (change.type === 'google_cloud_run_v2_service_iam_member' && change.name === 'public_invoker') return 'public access setting';
  if (change.type === 'google_dns_record_set' && change.name !== 'lb') return 'private DNS record';
  return SUPPORTING_NOUNS[change.type] ?? 'other piece';
}

/** The bucket names a destroy plan deletes. */
export function plannedBucketDeletions(deletions: readonly PlannedChange[]): string[] {
  return deletions.flatMap(change => {
    const name = change.type === 'google_storage_bucket' ? change.change.before?.name : undefined;
    return typeof name === 'string' && name ? [name] : [];
  });
}

/**
 * Counts each bucket's files as the signed-in account, for the preview. A bucket that could not be
 * listed is left out: the preview then says "every file in it" without a number.
 */
export async function countTeardownBucketFiles(projectId: string, token: string, bucketNames: readonly string[],
  options: { fetcher?: typeof fetch; signal?: AbortSignal } = {}): Promise<Map<string, { count: number; more: boolean }>> {
  const port = new GcpBucketsAdapter({ getAccessToken: async () => token }, options.fetcher);
  const counted = await Promise.all(bucketNames.map(async bucketName =>
    [bucketName, await countBucketObjects(port, { projectId, bucketName }, { signal: options.signal })] as const));
  return new Map(counted.flatMap(([bucketName, files]) => files.status === 'counted' ? [[bucketName, files] as const] : []));
}

/**
 * The line of a change preview for a bucket the change deletes, with the files counted in it now
 * (`files` undefined: they could not be counted). Null for an empty bucket.
 */
export function bucketDeletionFilesLine(bucketName: string, files: { count: number; more: boolean } | undefined): string | null {
  if (!files) return `Soldeck could not count the files in bucket ${bucketName} now: every file in it is deleted with it.`;
  if (files.count === 0) return null;
  return `Bucket ${bucketName} holds ${bucketFilesPhrase(files)} now, older versions included. Deleting it deletes them too, and Soldeck cannot bring them back. `
    + 'Soldeck counts them again when you approve this change.';
}

export function describeTeardown(input: {
  environmentName: string;
  deletions: readonly PlannedChange[];
  view: TofuPlanView;
  managedResources: readonly EnvironmentDestroyResourceInput[];
  bucketFiles?: ReadonlyMap<string, { count: number; more: boolean }>;
  /** Project roles of the Environment's service accounts that the teardown removes. */
  runtimeBindingCount: number;
  /** True when the teardown also removes the service accounts' Cloud SQL sign-in. */
  removesSqlSignIn: boolean;
  notes?: readonly string[];
}): string {
  const names = planNameMap([], input.view);
  for (const resource of input.managedResources) names.set(resource.id, resource.name);
  const items: TeardownPreviewItem[] = [];
  const supporting: string[] = [];
  for (const change of input.deletions) {
    const attribute = OWN_NAME[change.type];
    if (attribute === undefined) {
      supporting.push(supportingNoun(change));
      continue;
    }
    const own = attribute ? change.change.before?.[attribute] : undefined;
    const name = typeof own === 'string' && own ? own.slice(own.lastIndexOf('/') + 1)
      : planResourceName(names, change.index, change.name ?? '') ?? 'without a name';
    const label = planResourceLabel(change.type, change.name);
    items.push(change.type === 'google_storage_bucket' ? { label, name, files: input.bucketFiles?.get(name) ?? null } : { label, name });
  }
  const notes = [
    ...(input.runtimeBindingCount
      ? [`- And remove the Cloud SQL access its service accounts had (${input.runtimeBindingCount} project ${input.runtimeBindingCount === 1 ? 'role' : 'roles'})`]
      : []),
    ...(input.removesSqlSignIn ? ['- And remove any Cloud SQL sign-in its service accounts still have'] : []),
    ...(input.notes ?? []),
  ];
  return teardownPreviewText({ environmentName: input.environmentName, items, supporting, notes });
}
