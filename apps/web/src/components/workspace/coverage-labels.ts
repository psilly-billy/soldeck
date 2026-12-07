/** Plain names of the GCP resource types the architecture scan reads, keyed by API collection. */
export const coverageSourceNames: Record<string, string> = {
  'compute.networks': 'VPC networks',
  'compute.subnetworks': 'VPC subnets',
  'compute.instances': 'Compute Engine VMs',
  'compute.routes': 'VPC routes',
  'container.clusters': 'GKE clusters',
  'run.locations': 'Cloud Run regions',
  'run.services': 'Cloud Run services',
  'run.jobs': 'Cloud Run jobs',
  'vpcaccess.connectors': 'Serverless VPC Access connectors',
  'sql.instances': 'Cloud SQL instances',
  'storage.buckets': 'Cloud Storage buckets',
  'dns.managedZones': 'Cloud DNS zones',
  'dns.resourceRecordSets': 'Cloud DNS records',
  'secretmanager.secrets': 'Secret Manager secrets',
};

function readable(value: string) {
  return value.replace(/([a-z\d])([A-Z])/g, '$1 $2').replace(/[-_]+/g, ' ').replace(/^./, letter => letter.toUpperCase());
}

/** `sql.instances` → `Cloud SQL instances`; unknown collections get a readable fallback. */
export function coverageSourceLabel(source: string): string {
  const collection = source.split('.')[1];
  return coverageSourceNames[source] ?? (collection ? readable(collection) : source);
}
