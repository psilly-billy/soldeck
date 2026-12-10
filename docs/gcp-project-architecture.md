# GCP project architecture discovery

The Architecture Map reads your Google Cloud project using your Google account. Refresh the map by running discovery (Soldeck's read-only project scan). The worker saves a separate snapshot for each organisation and target, even if external resources discovery cannot finish. External resources are resources found in the project that Soldeck did not create, labelled Existing in GCP. The map can still show partial coverage while listing the sources that need attention.

## API and IAM access

The relevant APIs must be enabled in your connected project. Below are the project-level read permissions your Google account needs for the map. Whoever manages access in the project can grant them with a narrow custom role or a predefined role that includes them. If Google Cloud denies an API call, check the coverage entry to see the exact missing permission.

- **Compute Engine**: needs the Compute Engine API and list permissions for the mapped Compute collections. Those cover networks, subnetworks, routes, firewalls, routers, VPN resources, addresses, forwarding rules, load balancer components, instance groups, service attachments and instances. The predefined Compute Viewer role gives read-only access ([Compute Engine IAM roles](https://docs.cloud.google.com/compute/docs/access/iam)).
- **GKE** (Google Kubernetes Engine): needs the Kubernetes Engine API and `container.clusters.list`. The predefined Cluster Viewer role includes this ([GKE IAM roles](https://docs.cloud.google.com/iam/docs/roles-permissions/container)).
- **Cloud Run**: needs the Cloud Run Admin API and permission to list locations, services and jobs. The predefined Cloud Run Viewer role gives read-only access ([Cloud Run locations and API methods](https://docs.cloud.google.com/run/docs/reference/rest)).
- **Serverless VPC Access**: needs the Serverless VPC Access API, `vpcaccess.locations.list` and `vpcaccess.connectors.list`. The predefined Serverless VPC Access Viewer role includes both ([Serverless VPC Access IAM roles](https://docs.cloud.google.com/iam/docs/roles-permissions/vpcaccess)).
- **Cloud SQL, Cloud Storage, and Secret Manager**: need their respective APIs plus `cloudsql.instances.list`, `storage.buckets.list` and `secretmanager.secrets.list`. The map stores resource metadata and secret names only ([Cloud SQL instances list](https://docs.cloud.google.com/sql/docs/postgres/admin-api/rest/v1/instances/list); [Cloud Storage buckets list](https://docs.cloud.google.com/storage/docs/json_api/v1/buckets/list); [Secret Manager secrets list](https://docs.cloud.google.com/secret-manager/docs/reference/rest/v1/projects.secrets/list)).
- **Cloud DNS**: needs the Cloud DNS API, `dns.managedZones.list` and `dns.resourceRecordSets.list`. The predefined DNS Reader role includes both ([Cloud DNS access control](https://docs.cloud.google.com/dns/docs/access-control)).
- **Organisation policy**: only when a region answers as closed, discovery reads the location policy that applies to the project (Resource Manager `getEffectiveOrgPolicy`). If your account cannot read it, those regions are named gaps (see below).

Discovery makes read-only API calls only. The worker keeps selected provider fields and explicit references, such as a VM network interface, VPN peer IP, forwarding target or a Cloud Run service's secret name. It never reads secret versions and never stores VPN shared keys, VM startup scripts, workload environment values or TXT record contents.

## Coverage and interpretation

The map shows configured relationships and status reported by Google Cloud, not live runtime behaviour:

- What it shows: configured links such as forwarding rules, VPC (virtual private network) interfaces, VPN tunnels, DNS records and internet gateways.
- What is outside this view: effective IAM, route selection, firewall evaluation, health checks, DNS propagation and observed traffic.

The project inventory covers only the resource types listed above:

- Outside scope: Kubernetes API objects, effective firewall policies, dynamically learned routes, NEG (Network Endpoint Group) and instance group member inventory, DNS served outside Cloud DNS, and other GCP products.
- DNS matching: Cloud DNS target links rely on exact A, AAAA or CNAME matches to observed endpoints.
- Cross-project links: Shared VPC (a network shared across projects) and cross-project references keep the referenced project name and can appear as references until viewed in their own project.

How Soldeck tracks completeness and stale items:

- A complete source with zero results confirms that Google Cloud returned no resources.
- Denied, unavailable, failed and partial sources leave unknowns.
- If a source returned a resource earlier and a newer scan is incomplete, Soldeck keeps the older resource marked stale with its original observation time. A later complete scan can confirm that it was removed.

How coverage errors are recorded:

- Coverage entries separate an explicitly disabled API (`api_disabled`) from a denied request, an unavailable endpoint and a failed request.
- Regional failures keep their scope and reason, while regions that succeed still add their resources to the map.
- Raw provider error bodies are never saved in the snapshot. Older snapshots without structured reasons keep showing their original coverage messages until the next sync.

A denied region does not always mean your account lacks the list permission. Regional eligibility rules or organisation policies can also block access. For example, Google documents separate eligibility requirements for [the Dammam region](https://docs.cloud.google.com/docs/dammam-region-access). Discovery still tries every location Google returns. For Cloud Run it also reads every region that Cloud Run's list of services over all regions names as unreachable, because the locations list is not stable: it can leave out regions the project cannot use. If that list cannot be read, the Cloud Run services and jobs count as not fully read. Google answers some regions with "Permission denied on 'locations/REGION' (or it may not exist)" and the reason `LOCATION_POLICY_VIOLATED`. It does so for regions it has not opened to the project, and for regions an organisation policy on resource locations (`constraints/gcp.resourceLocations`) closes. The first kind cannot hold anything of the project; the second can still hold resources created before the policy. So, on the first such answer, discovery reads the location policy that applies to the project, once for the whole sync:

- When no location policy applies, those regions are read as complete and empty. On the map they show as "Not opened to this project by Google" and are not a gap.
- When a location policy applies, or Soldeck cannot read it, each such region is a named gap: "Closed by a location policy", with "Not read: closed to this project by a location policy." The source counts as not fully read, resources found there earlier are kept, and "Delete project" says it may not show everything.

Maps saved before this rule keep the label they had, "Not available under organisation policy", until the next sync.

Enabling APIs or changing IAM is separate from syncing the map.
