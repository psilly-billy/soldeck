# The project map: what a sync reads

Reference for the **Map** tab of a project (its **Architecture map**): which permissions a sync needs, how it reads Google Cloud, and how to read gaps and stale items.

> **In short**
> - A sync is Soldeck's read-only scan of a project, made as your Google account. It never changes anything.
> - The map shows configured links (networks, load balancers, DNS, Cloud Run, Cloud SQL and more), not live traffic or effective IAM.
> - A source your account cannot read, or an API that is off, shows as a named gap, never as "nothing there".
> - Resources a newer, incomplete scan missed stay on the map marked stale until a complete scan confirms they are gone.

The worker saves one snapshot of the map per project, even when the scan of resources Soldeck did not create (labelled Existing in GCP) cannot finish. The map then shows partial coverage and lists the sources that need attention.

## Permissions a sync needs

The relevant APIs must be enabled in your connected project. Below are the project-level read permissions your Google account needs for the map. Whoever manages access in the project can grant them with a narrow custom role or a predefined role that includes them. If Google Cloud denies an API call, check the coverage entry to see the exact missing permission.

- **Compute Engine**: needs the Compute Engine API and list permissions for the mapped Compute collections. Those cover networks, subnetworks, routes, firewalls, routers, VPN resources, addresses, forwarding rules, load balancer components, instance groups, service attachments and instances. The predefined Compute Viewer role gives read-only access ([Compute Engine IAM roles](https://docs.cloud.google.com/compute/docs/access/iam)).
- **GKE** (Google Kubernetes Engine): needs the Kubernetes Engine API and `container.clusters.list`. The predefined Cluster Viewer role includes this ([GKE IAM roles](https://docs.cloud.google.com/iam/docs/roles-permissions/container)).
- **Cloud Run**: needs the Cloud Run Admin API and permission to list locations, services and jobs. The predefined Cloud Run Viewer role gives read-only access ([Cloud Run locations and API methods](https://docs.cloud.google.com/run/docs/reference/rest)).
- **Serverless VPC Access**: needs the Serverless VPC Access API, `vpcaccess.locations.list` and `vpcaccess.connectors.list`. The predefined Serverless VPC Access Viewer role includes both ([Serverless VPC Access IAM roles](https://docs.cloud.google.com/iam/docs/roles-permissions/vpcaccess)).
- **Cloud SQL, Cloud Storage, and Secret Manager**: need their respective APIs plus `cloudsql.instances.list`, `storage.buckets.list` and `secretmanager.secrets.list`. The map stores resource metadata and secret names only ([Cloud SQL instances list](https://docs.cloud.google.com/sql/docs/postgres/admin-api/rest/v1/instances/list); [Cloud Storage buckets list](https://docs.cloud.google.com/storage/docs/json_api/v1/buckets/list); [Secret Manager secrets list](https://docs.cloud.google.com/secret-manager/docs/reference/rest/v1/projects.secrets/list)).
- **Cloud DNS**: needs the Cloud DNS API, `dns.managedZones.list` and `dns.resourceRecordSets.list`. The predefined DNS Reader role includes both ([Cloud DNS access control](https://docs.cloud.google.com/dns/docs/access-control)).
- **Service Usage** (optional): `serviceusage.services.list` lets a sync skip the APIs that are off. Without it, the sync asks every API.
- **Organisation policy**: only when a region answers as closed, discovery reads the location policy that applies to the project (Resource Manager `getEffectiveOrgPolicy`). If your account cannot read it, those regions are named gaps (see below).

Discovery makes read-only API calls only.

## How a sync reads the project

A sync runs two scans at the same time: the inventory of external resources and this map. They share their reads, so each listing is asked of Google Cloud once per sync and both scans see the same answer. Two syncs never share: each sync's scans read only with each other. That covers the Cloud Run services and jobs, the Cloud Run locations, Cloud SQL instances, buckets, secrets and the location policy. A scan that starts more than two minutes after the other one, or a retried scan, reads afresh.

- **Cloud Run services** are read with one list over all regions (`locations/-`). Only the regions that list names as unreachable are read on their own. If that list cannot be read, or does not say which regions it missed, every region is read on its own as before.
- **Cloud Run jobs, Cloud Scheduler jobs and Serverless VPC Access connectors** have no list over all regions (Google answers `locations/-` with an error), so they are read region by region.
- **APIs that are off.** Before the first read, the sync asks Service Usage once which APIs are on in the project. An API that is off (Cloud Run, Cloud Scheduler, Serverless VPC Access, Compute Engine, Kubernetes Engine, Cloud SQL, Secret Manager or Cloud DNS) is not asked at all. Its source shows "disabled for this project", the same as when Google answers that the API is off. If your account cannot read Service Usage (`serviceusage.services.list`, in the Service Usage Viewer role), every API is asked as before.

On a project with Cloud Run, Cloud Scheduler and Serverless VPC Access on, a sync sends about a third fewer requests than when the two scans read separately. The worker keeps selected provider fields and explicit references, such as a VM network interface, VPN peer IP, forwarding target or a Cloud Run service's secret name. It never reads secret versions and never stores VPN shared keys, VM startup scripts, workload environment values or TXT record contents.

## Reading the map

The map shows configured relationships and status reported by Google Cloud, not live runtime behaviour:

- What it shows: configured links such as forwarding rules, VPC (virtual private network) interfaces, VPN tunnels, DNS records and internet gateways.
- What is outside this view: effective IAM, route selection, firewall evaluation, health checks, DNS propagation and observed traffic.

The project inventory covers only the resource types listed above:

- Outside scope: Kubernetes API objects, effective firewall policies, dynamically learned routes, NEG (Network Endpoint Group) and instance group member inventory, DNS served outside Cloud DNS, and other GCP products.
- DNS matching: Cloud DNS target links rely on exact A, AAAA or CNAME matches to observed endpoints.
- Cross-project links: Shared VPC (a network shared across projects) and cross-project references keep the referenced project name and can appear as references until viewed in their own project.

### Complete, partial and stale

How Soldeck tracks completeness and stale items:

- A complete source with zero results confirms that Google Cloud returned no resources.
- Denied, unavailable, failed and partial sources leave unknowns.
- If a source returned a resource earlier and a newer scan is incomplete, Soldeck keeps the older resource marked stale with its original observation time. A later complete scan can confirm that it was removed.

### Coverage errors

How coverage errors are recorded:

- Coverage entries separate an explicitly disabled API (`api_disabled`) from a denied request, an unavailable endpoint and a failed request. An API that is off shows only as disabled, for every source, Cloud Run's regional sources included, whichever error format Google answers in.
- Regional failures keep their scope and reason, while regions that succeed still add their resources to the map.
- Raw provider error bodies are never saved in the snapshot. Older snapshots without structured reasons keep showing their original coverage messages until the next sync.

### Regions that answer "Permission denied"

A denied region does not always mean your account lacks the list permission. Regional eligibility rules or organisation policies can also block access. For example, Google documents separate eligibility requirements for [the Dammam region](https://docs.cloud.google.com/docs/dammam-region-access). Discovery still tries every location Google returns. Cloud Run jobs are also read in every region that Cloud Run's list of services over all regions names as unreachable, because the locations list is not stable: it can leave out regions the project cannot use. Cloud Run services are read in those regions too. If that list cannot be read, the Cloud Run services and jobs count as not fully read.

Google answers some regions with "Permission denied on 'locations/REGION' (or it may not exist)" and the reason `LOCATION_POLICY_VIOLATED`. It does so for regions it has not opened to the project, and for regions an organisation policy on resource locations (`constraints/gcp.resourceLocations`) closes. The first kind cannot hold anything of the project; the second can still hold resources created before the policy. So, on the first such answer, discovery reads the location policy that applies to the project, once for the whole sync:

- When no location policy applies, those regions are read as complete and empty. On the map they show as "Not opened to this project by Google" and are not a gap.
- When a location policy applies, or Soldeck cannot read it, each such region is a named gap: "Closed by a location policy", with "Not read: closed to this project by a location policy." The source counts as not fully read, resources found there earlier are kept, and "Delete project" says it may not show everything.

Maps saved before this rule keep the label they had, "Not available under organisation policy", until the next sync.

Enabling APIs or changing IAM is separate from syncing the map.

## Related pages

- [Projects](projects.md#sync-and-check-access): starting a sync and checking access.
- [Existing resources](existing-resources.md): resources Soldeck did not create.
- [Fix a change that waits or failed](fix-changes.md): when Google refuses or is busy.
