# Services

This guide explains how you create, configure, deploy, inspect, route traffic on, map custom domains to, and delete Cloud Run services in Soldeck. For workload service account internals, rollout recovery and candidate health checks, see [Services and Jobs internals](service-operations.md).

## In short

- A managed service is a Cloud Run service created by Soldeck; an external service was found in the project and is labelled Existing in GCP.
- You can create a service by deploying from GitHub or a container image, or start with an empty placeholder service.
- Managed services take plain environment variables, and receive secrets, databases and buckets through bindings.
- Soldeck changes only the environment variables it set. Variables set in the Cloud Console or with gcloud are kept, and the change preview names anything set outside Soldeck that a change would undo.
- You can stage revisions (deployed versions of a service), split or roll back live traffic, map custom domains, and inspect logs and metrics.

## Creating and deploying a Service

Inside an environment workspace, you can create a managed service (a service created by Soldeck) in two ways:

- **Deploy** (in the workspace header): opens a four-step deploy flow (**1. Source**, **2. Repository** or **Image**, **3. Service**, **4. Review**).
  - Choose a **GitHub repository** (see [GitHub deploys](github-deploys.md)) or a **Container image** (an Artifact Registry image pinned by digest, `REGION-docker.pkg.dev/PROJECT/REPOSITORY/IMAGE@sha256:...`).
  - Under **Deploy to**, pick **New service** or an existing managed service in the environment.
  - For a container image on a Standard environment, the new revision (one deployed version of a service) receives 100% of traffic unless you tick **Deploy without traffic (promote later from the service page)**.
  - On a Protected environment, services always stage at 0% traffic until you promote them.
  - For a new service you can add plain **Environment variables** under **3. Service**. The same rules apply as in **Edit configuration** (see the table below), and they are checked before anything is sent.
  - When the environment is Protected or reviews changes to resources, the Review step says that creating the service also waits for your approval in the workspace.
- **New resource → Service** (in the workspace header): creates an empty Cloud Run service running a placeholder container. This lets you configure bindings first and deploy code later.

You can also start a multi-resource setup, such as a service with a database, from **Start from a blueprint** at the bottom of the Deploy page. See [Blueprints](blueprints.md).

Creating a service requires `run.services.create`. Deploying an image or code right away also requires `run.services.update`. See [Safety and permissions](safety-and-permissions.md).

## Service settings and allowed values

![The New Service form](images/new-service.png)

You choose these settings when creating or editing a managed service. In the Deploy flow, sizing fields appear under **Advanced**.

| Setting | Allowed values | Default |
|---|---|---|
| **Name** (**Service name** in the Deploy flow) | 1 to 48 lower-case letters, numbers or hyphens; starts with a letter, ends with a letter or number. Cannot be changed after creation. | Suggested from image or repo |
| **Port** | Integer `1` to `65535`. | `8080` |
| **CPU** | `1 vCPU` or `2 vCPU` (request-based CPU billing: CPU is allocated while handling requests). | `1 vCPU` |
| **Memory** | `512Mi`, `1Gi`, `2Gi`, `4Gi`. `4Gi` requires `2 vCPU`. | `512Mi` |
| **Minimum instances** | Integer `0` to `1000` (`0` scales to zero when idle). Must not exceed maximum instances. | `0` |
| **Maximum instances** | Integer `1` to `1000`. | `3` |
| **Maximum concurrency** | Optional integer `1` to `1000` requests per instance. | Blank (Cloud Run default) |
| **Request timeout** | Optional integer `1` to `3600` seconds. | Blank (Cloud Run default) |
| **Who can reach it** | **Internal**, **Authenticated**, or **Public** (see below). | **Authenticated** |
| **External databases** | Optional, up to 16 synced external Cloud SQL databases in the project. | None |
| **Environment variables** | Up to 100 name and value pairs. A name has letters, numbers and underscores and does not start with a number. `PORT` and names starting with `K_`, `CLOUD_RUN_`, `SOLDECK_` or `X_GOOGLE_` are reserved. A value is up to 32 KiB. | None |

### Access options (**Who can reach it**)

These options control ingress (which network traffic can reach the service) and whether callers must sign in:

- **Internal**: Cloud Run accepts traffic only from inside your project's internal network (`INGRESS_TRAFFIC_INTERNAL_ONLY`).
- **Authenticated** (default): the service gets a public URL (`INGRESS_TRAFFIC_ALL`). Callers must authenticate with Google Cloud IAM (Google Cloud's permission system) permission to invoke it.
- **Public**: the service accepts internet traffic (`INGRESS_TRAFFIC_ALL`). Soldeck grants `roles/run.invoker` to `allUsers` so anyone on the internet can call it without signing in. Turning **Public** on requires `run.services.setIamPolicy` and ticking the confirmation checkbox (**Anyone on the internet can open this service without signing in.**).

## Configuration, bindings and workload service accounts

Managed services get runtime configuration through plain environment variables and through resource bindings:

- **Environment variables**: add them when you create the service (also in the Deploy flow), and set, change or remove them under **Edit configuration**. They are plain values, not secrets: anyone who can read the service's configuration in Soldeck or Google Cloud sees them. Use a secret for passwords and keys. A variable cannot take the name a bound secret is injected under.

- **Secrets**: bind a secret to the service from the secret's configuration (see [Secrets](secrets.md)). Soldeck grants the service's service account (the Google Cloud identity the service runs as) read access and injects the secret as an environment variable once it has a value.
- **Databases**: bind a managed database to the service from the database's configuration to connect the service to the environment's private VPC network (see [Databases](databases.md)). You can also select synced **External databases** on the service itself. That mounts `/cloudsql` (or uses private TCP) and sets `SOLDECK_EXTERNAL_DATABASES` with non-secret connection metadata.
- **Buckets**: bind a bucket to the service from the bucket's configuration to grant object read and write access (see [Buckets](buckets.md)).

### Changes made outside Soldeck

Soldeck changes only the environment variables it set: the ones listed on the service in Soldeck, the ones it injects for secrets bound to this service, and the external databases variable. A variable named like a secret that is bound to a different service is not Soldeck's on this one and is kept. A variable Soldeck injects from a bound secret that was changed in Google Cloud (to a typed value or another secret) is named in the preview, which sets it back to the secret. Before each change it reads the live service. Every other variable, for example one added in the Cloud Console or with `gcloud run services update --update-env-vars`, is passed back unchanged, so applying the change keeps it. To take over such a variable, add it in Soldeck with the same name; from then on Soldeck manages its value.

The change preview says, in plain words:

- which variables the change adds, changes or removes (by name; values stay out of the preview and the activity log);
- which variables set outside Soldeck it keeps;
- each setting changed outside Soldeck that the change would set back or remove. For the settings Soldeck shows (minimum and maximum instances, concurrency, request timeout, CPU, memory, port and ingress) it names the value in Google Cloud and the value the change sets. For settings Soldeck does not show, it names what it would remove: extra containers (sidecars), volumes, a VPC connector, a liveness probe, and revision labels.
- every other setting changed outside Soldeck that the change would set back, for example "Service api: the runtime service account is console-made@… in Google Cloud, changed outside Soldeck. This change sets it to sdw-…@…" or "CPU allocation is always on in Google Cloud … This change sets it to only during requests". This covers every setting of every kind of resource Soldeck manages (services, jobs, databases, buckets, secrets, schedules), also ones that have no name in Soldeck; those are named by their OpenTofu setting name. A resource deleted outside Soldeck that the change creates again is named too, and so is a nested setting such as a schedule's target address.

How Soldeck tells: before each preview OpenTofu reads every resource from Google Cloud and records what differs from what Soldeck last applied. A setting that changed in Google Cloud since then, and that the change would set again, was changed outside Soldeck. Your own edit in Soldeck is not one, and neither are values Google Cloud keeps for itself (the etag, timestamps, which tool made the last change), the revision name and image of Soldeck's own deploys, or variables that only come back in another order.

Settings Soldeck shows are Soldeck's: a value changed in the Cloud Console is set back to the value saved in Soldeck at the next change to the environment, and the preview says so. Such a change always waits for you; to keep what was changed outside Soldeck, click **Discard this change** and make the same edit in Soldeck instead. Change them in Soldeck instead. Settings Soldeck does not show are not kept yet; see [Known limits](known-limits.md).

A change that would set back or remove something changed outside Soldeck always waits for your approval, also in a Standard environment that does not review its changes. Its preview starts by saying so and names each setting. Nothing is undone until you choose **Apply change**. In a Standard environment one click applies it; a Protected environment asks for its name as usual.

Each managed service runs as its own service account (`sdw-<26 hex characters>`) created by Soldeck. Soldeck grants it only the IAM roles needed for its bound secrets, buckets and databases. See [Services and Jobs internals](service-operations.md#workload-service-accounts).

## The Service page and its tabs

Select any service in **Resources** to open its detail page. The header includes **Deploy** (for managed services Soldeck created), **Refresh**, an auto-refresh toggle (every 10 seconds), **GCP Console**, and a menu for editing, ownership actions, or deleting.

| Tab | What it holds |
|---|---|
| **Overview** | Service URL, **Access & networking** (configured exposure, live ingress and authentication state), **Traffic routing**, **Stage a revision** (managed services), and **Runtime configuration (checked in GCP)** including drift alerts if live Cloud Run differs from Soldeck's spec. |
| **Deployments** | Live Cloud Run revisions (20 per page, with **Load more revisions**), traffic percentages, tags, linked deployment commit or image digest, who started it, per-revision traffic and rollback buttons, **Logs** shortcut, and candidate health checks for staged revisions. |
| **Logs & Metrics** | Per-revision Cloud Monitoring **Metrics** and Cloud Logging **Logs**. |
| **Settings** | **Custom domains & HTTPS**, Git source configuration (managed services), **Ownership** (**Adopt into Soldeck** or **Release ownership**), **Configuration** (**Edit configuration**), and the danger zone (**Delete service**). |

## Deploy history, traffic and rollback

Environment-wide rollout records live on the environment's **Deployments** tab. They include Cloud Build and pre-deploy migration diagnostics and recovery actions.

On a service's **Overview** tab, **Stage a revision** lets you create a 0%-traffic candidate revision using **Stage from Git** or **Stage image digest**. This requires `run.services.update`.

You control live traffic from the service's **Overview** and **Deployments** tabs (requires `run.services.update`):

- **Edit traffic split** (**Overview → Traffic routing**): assign integer percentages totalling `100%` across up to 10 ready revisions, then choose **Apply traffic split**. Existing revision tags on GCP are preserved.
- **Promote to 100%** or **Send 100% here** (**Deployments** tab): send 100% of traffic to a ready revision.
- **Restore previous split** (**Overview → Traffic routing**) or **Restore deployment baseline** (**Deployments** tab): roll traffic back to the previous pinned allocation or to the routing saved before a deployment.

Rolling back traffic pauses automatic promotion for future deployments until you choose **Resume auto-promotion**. It does not reverse database schema migrations.

On a Protected environment, traffic changes wait for you to type the environment name and choose **Confirm traffic change** (or **Cancel traffic request**).

On an external service (found in the project and not created by Soldeck, labelled Existing in GCP), Soldeck defaults to **Asks first** before traffic or domain changes. You can switch between **Change without asking** and **Ask before each change**.

## Custom domains

Open **Settings → Custom domains & HTTPS** on the service page to view or manage Cloud Run direct domain mappings.

- Direct domain mapping is a Google Cloud preview feature supported by Soldeck in 10 regions: `asia-east1`, `asia-northeast1`, `asia-southeast1`, `europe-north1`, `europe-west1`, `europe-west4`, `us-central1`, `us-east1`, `us-east4`, and `us-west1`. In other regions, Soldeck shows **Direct domain mapping unavailable in this region**. Use the **Global Load Balancer** link instead, which opens GCP Console.
- To add a mapping, choose **Map domain**, enter an ASCII domain name (up to 64 characters), tick the confirmation, and choose **Create domain mapping**. Your Google account must already be a verified owner of the domain in Google Search Console. On a Protected environment, you also type the environment name.
- Soldeck displays the DNS records (`Type`, `Name`, `Target / rrdata`) to add at your DNS provider. It polls while the status is **Pending DNS / TLS** until it reaches **HTTPS ready**.
- To remove a mapping, choose **Remove mapping** and type the domain name (and the environment name if Protected). Removing a mapping does not affect the Cloud Run service or external DNS records.

## Logs and metrics

Open the **Logs & Metrics** tab on any created service:

- **Metrics**: shows a per-revision table of **Requests**, **5xx rate**, and **p95 latency** for **Last 15 minutes**, **Last hour** (default), **Last 6 hours**, or **Last 24 hours**. This requires `monitoring.timeSeries.list` and the Cloud Monitoring API. Missing samples appear as `No data`, separate from a measured zero.
- **Logs**: shows Cloud Logging entries filtered by **Revision** (**All revisions** or one revision), **Time window** (15 minutes to 24 hours), and severity (**All**, **Warnings & errors**, **Errors**), with **Load older logs** pagination. Reading logs requires `logging.logEntries.list` and the Cloud Logging API.

## Editing and deleting a Service

- **Editing**: open **Settings** on a managed service Soldeck created (or open the row menu in **Resources**) and choose **Edit configuration**. This requires `run.services.update`. Saving queues an OpenTofu plan; on a Protected environment, on one that reviews changes to resources, and whenever the plan would undo something changed outside Soldeck, it waits for your approval in **Activity**. The plan names every environment variable it adds, changes or removes, and anything changed outside Soldeck that it would undo (see [Changes made outside Soldeck](#changes-made-outside-soldeck)). Adopted services keep their configuration in GCP, and you cannot edit that configuration in Soldeck. Use **Release ownership** if you want to stop tracking them.
- **Deleting**: open **Settings** and choose **Delete service** (also available in the menu; requires `run.services.delete`). Soldeck plans and destroys the Cloud Run service and all of its revisions through OpenTofu. On a Protected environment, it waits for typed approval in **Activity**. An adopted service has no delete action in Soldeck. For an external service, choose **Delete from Google Cloud** in the menu or **Delete service** on **Settings** (see [Existing resources](existing-resources.md)).
