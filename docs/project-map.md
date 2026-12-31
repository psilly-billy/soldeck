# Read the project map

This page helps you read the **Map** tab of a project: what is in the project and how the pieces are connected.

> **In short**
> - The map is a read-only snapshot from the last **Sync**: services, jobs, databases, buckets, networks and the links between them.
> - It shows managed resources (created by Soldeck) and external ones (found in the project, labelled **Existing in GCP**).
> - It has four views: **Diagram**, **List**, **Not in any environment** and **Outside changes**.
> - Arrows show configured links, not live traffic.
> - To change something, open the resource; the map itself only looks.

## Read the diagram

![The Architecture map: the internet, services, a background job, a database, secrets, a bucket and the private network, with the links between them](images/map.png)

The link from the Internet to a service says who can call it: "Public endpoint" when anyone can, "Sign-in required" when callers need a Google sign-in, and "Sign-in unknown" for a service Soldeck does not manage, because the map does not read its permission list.

The diagram is headed **Architecture map**. Under the heading, a line gives the date of the snapshot and says "Configured resources, not live traffic."

**Lenses** highlight part of the diagram and dim the rest:

- **Full Topology**
- **Public Surface**: internet-facing configurations.
- **Data & Storage**
- **Problems and outside changes**

**Summary chips** above the diagram count what was found, for example "1 public service · 1 sign-in required", "1 internal service", "3 databases", "1 change outside Soldeck" and "2 sources not fully read".

**Controls**: a search box ("Find a resource…"), zoom buttons, and **Collapse groups**.

**Arrows** show configured links, such as a service set up to use a database, a secret or a VPC connector. The caption says so: "Arrows show configured links. Live traffic isn't measured."

Select a resource to open its details: **Incoming connections**, **Outgoing dependencies**, **Evidence** (the setting that proves each link) and **Technical details**.

## Change what you see

The map is for looking. To change something, open the resource:

- Resources in an environment are on that environment's **Resources** tab.
- Resources that Soldeck did not create are described in [Existing resources](existing-resources.md).

## Reference

### The four views

| View | What it shows |
|---|---|
| **Diagram** | The architecture map: resources as boxes, grouped, with arrows for configured links |
| **List** | The **Resource map**: the resources of the project in two columns, **Workloads** and **Data & Secrets** (including Pub/Sub topics), with the links between them and service-to-service calls (marking private-network calls separately). Alerts are not drawn as nodes; manage them on **Resources** or the watched resource's **Overview** tab. You can filter by environment and by who created a resource. |
| **Not in any environment** | Resources found in the project that Soldeck does not manage and that are not linked to an environment |
| **Outside changes** | Changes that Soldeck detected were made outside Soldeck, for review |

### What Soldeck reads

| Area | Resource types |
|---|---|
| Cloud Run | Services and jobs, per location |
| Data | Cloud SQL instances, Cloud Storage buckets, Secret Manager secrets (names only, never values) |
| Networking | VPC networks, subnets, routes, firewall rules, routers, VPN gateways and tunnels, addresses, VPC connectors, service attachments |
| Load balancing | Forwarding rules, proxies, URL maps, backend services and backend buckets, network endpoint groups, target pools |
| Compute | Virtual machines, instance groups |
| Kubernetes | GKE clusters (the cluster itself, not what runs in it) |
| DNS | Cloud DNS zones and records |

## What can go wrong

Soldeck reports each source separately, so one failed read does not hide the rest.

- A source Soldeck could not read fully is counted in "sources not fully read". This can happen when your account lacks a permission or a Google endpoint does not answer. A region Google has not opened to the project is not a gap. A region that a location policy closes is a gap, named "Not read: closed to this project by a location policy", because it can still hold resources created before the policy. See [Project architecture](gcp-project-architecture.md).
- A resource from a source that could not be refreshed keeps its last known state, marked "Last known configuration. This source could not refresh."
- An API that is not enabled in the project is not a gap. There is nothing to read there.

If a missing permission has since been granted, choose **Check my access again** on the **Access & setup** tab (see [Access](access.md)) and run **Sync** again. For other sync problems, see [Google Cloud refused or was busy](fix-changes.md#google-cloud-refused-or-was-busy).

## How it works

### Where the data comes from

The map is a snapshot. Soldeck reads the configuration of the project from Google Cloud as your signed-in account, stores what it found, and draws that. Reading is all it does: a sync never changes anything in the project.

- Choose **Sync** to read the project again.
- A notice appears when resources changed in Soldeck after the last sync.
- Before the first sync, the diagram says "No architecture snapshot yet" and "Sync to load this project's topology and configuration links."

Which Google APIs and permissions the reading needs is listed in [GCP project architecture discovery](gcp-project-architecture.md). The map and the list of existing resources come from the same sync, which asks Google Cloud for each listing once and does not ask APIs that are off in the project.

### What the map does not tell you

- **No live traffic.** An arrow means "configured to reach", not "is sending requests".
- **Only the listed resource types.** The diagram states: "Soldeck checks only the resource types listed here. Dynamically learned routes and Kubernetes objects are not checked."
- **Public Surface is about network exposure.** Its note reads: "Highlights verified internet-facing configurations (not anonymous IAM access). Bucket access policies and custom-domain mappings are not fully assessed." A bucket that is public through its access policy may therefore not be marked.
- **It can be out of date.** The map shows the last sync, not the present moment.

## Related pages

- [Existing resources](existing-resources.md): resources Soldeck did not create, and outside changes.
- [GCP project architecture discovery](gcp-project-architecture.md): the APIs, permissions and rules behind the map.
- [Projects](projects.md): the project area and its tabs.
- [Safety and permissions](safety-and-permissions.md): what a sync is allowed to do.
