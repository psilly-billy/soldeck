# GCP project architecture discovery

The Architecture Map reads the project as your Google account. Refresh the map with discovery. The worker stores a separate snapshot for each organization and target, even if the existing External Resources discovery cannot finish. The map can show partial coverage while it reports the sources that need attention.

## API and IAM access

Relevant APIs need to be enabled in the connected project. The following list gives the project-level read permissions your account needs for the map. Whoever manages the project's access can use a narrow custom role or an existing predefined role that includes them. Check the coverage entry for the exact permission if Google Cloud denies an API call.

- **Compute Engine** requires the Compute Engine API and the list permissions for the mapped Compute collections. These cover networks, subnetworks, routes, firewalls, routers, VPN resources, addresses, forwarding rules, load balancer components, instance groups, service attachments, and instances. The predefined Compute Viewer role is a read-only option. [Compute Engine IAM roles](https://docs.cloud.google.com/compute/docs/access/iam)
- **GKE** requires the Kubernetes Engine API and `container.clusters.list`. The predefined Cluster Viewer role includes it. [GKE IAM roles](https://docs.cloud.google.com/iam/docs/roles-permissions/container)
- **Cloud Run** requires the Cloud Run Admin API and permission to list locations, services, and jobs. The predefined Cloud Run Viewer role is a read-only option. [Cloud Run locations and API methods](https://docs.cloud.google.com/run/docs/reference/rest)
- **Serverless VPC Access** requires the Serverless VPC Access API, `vpcaccess.locations.list`, and `vpcaccess.connectors.list`. The predefined Serverless VPC Access Viewer role includes both. [Serverless VPC Access IAM roles](https://docs.cloud.google.com/iam/docs/roles-permissions/vpcaccess)
- **Cloud SQL, Cloud Storage, and Secret Manager** require their respective APIs and `cloudsql.instances.list`, `storage.buckets.list`, and `secretmanager.secrets.list`. The map uses resource metadata and secret names. [Cloud SQL instances list](https://docs.cloud.google.com/sql/docs/postgres/admin-api/rest/v1/instances/list) ; [Cloud Storage buckets list](https://docs.cloud.google.com/storage/docs/json_api/v1/buckets/list) ; [Secret Manager secrets list](https://docs.cloud.google.com/secret-manager/docs/reference/rest/v1/projects.secrets/list)
- **Cloud DNS** requires the Cloud DNS API, `dns.managedZones.list`, and `dns.resourceRecordSets.list`. The predefined DNS Reader role includes both. [Cloud DNS access control](https://docs.cloud.google.com/dns/docs/access-control)

Discovery uses read-only API calls. The worker retains selected provider fields and explicit references such as a VM network interface, VPN peer IP, forwarding target, or Cloud Run service's secret name. It does not read secret versions or store VPN shared keys, VM startup scripts, workload environment values, or TXT record contents.

## Coverage and interpretation

The map represents configured relationships and provider-reported status. A forwarding rule, VPC interface, VPN tunnel, DNS record, or internet gateway shows how a resource is configured. Effective IAM, route selection, firewall evaluation, health checks, DNS propagation and observed traffic are outside this view.

The project inventory covers the resource types listed above. Kubernetes API objects, effective firewall policies, dynamically learned routes, NEG and instance group member inventory, and other GCP products fall outside its scope. Cloud DNS target relationships use exact A, AAAA, or CNAME matches to observed endpoints. DNS served outside Cloud DNS remains outside discovery. Shared VPC and cross-project references retain the referenced project name and can appear as references until viewed in their own project.

A complete source with zero results confirms that the listing returned no resources. Denied, unavailable, failed, and partial sources leave unknowns. If a source previously returned a resource and the new listing is incomplete, the older resource remains marked stale with its original observation time. A later complete listing can confirm its removal.

Coverage records distinguish an explicitly disabled API (`api_disabled`) from a denied request, an unavailable endpoint, and a failed request. Regional failures retain their scope and reason, while successful regions still contribute resources. Provider error bodies are not stored in the snapshot. Older snapshots without structured reasons continue to display their original coverage messages until the next sync.

A denied region does not necessarily mean your account lacks the list permission. Regional eligibility or organization policies can also deny access. For example, Google documents separate eligibility requirements for [the Dammam region](https://docs.cloud.google.com/docs/dammam-region-access). Discovery still attempts every location returned by the provider; it does not silently exclude restricted regions or mark them complete. Enabling APIs or changing IAM is a separate action from syncing the map.

