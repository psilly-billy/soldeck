# Deploy and run services

This page helps you deploy a Cloud Run service with Soldeck, configure it, move its traffic, and fix it when a deploy goes wrong.

> **In short**
> - Choose **Deploy** in an environment to deploy a GitHub repository or a container image as a new service, or to an existing one.
> - You can deploy an Artifact Registry image, or a public image from Docker Hub, ghcr.io or quay.io, by tag or digest. What runs is always pinned to the digest you saw.
> - A service takes plain **Environment variables**; secrets, databases and buckets reach it through bindings.
> - You can stage revisions at 0% traffic, split or roll back traffic, map custom domains, and read logs and metrics on the service page.
> - Soldeck keeps settings you made in the Cloud Console where it can, and the change preview names anything a change would undo.

A **managed service** is a Cloud Run service Soldeck created. An **external service** was found in the project and is labelled **Existing in GCP** (see [Existing resources](existing-resources.md)). A **revision** is one deployed version of a service.

## What do you want to do?

| I want to… | Go to |
|---|---|
| Deploy an image or a repository | [Deploy a service](#deploy-a-service) |
| Know which image names work, or deploy from ghcr.io or quay.io | [Choose an image to deploy](images-and-registries.md) |
| Change memory, scaling, who can reach it, or variables | [Service settings and allowed values](#service-settings-and-allowed-values) |
| Let one service call another | [Services that may call it](#services-that-may-call-it) |
| Give it a secret, a database or a bucket | [Configuration and bindings](#configuration-and-bindings) |
| Stage, promote or roll back a revision | [Deploy history, traffic and rollback](#deploy-history-traffic-and-rollback) |
| Use my own domain | [Custom domains](#custom-domains) |
| Allow or block traffic by address or country, or limit requests | [Firewall rules](#firewall-rules) |
| Cache answers close to visitors on your domains | [Caching](#caching) |
| Read logs and metrics | [Logs and metrics](#logs-and-metrics) |
| Edit or delete the service | [Edit or delete a service](#edit-or-delete-a-service) |
| Run what works in one environment in another | [Copy a service to another environment](#copy-a-service-to-another-environment) |
| Keep old images from piling up | [Image cleanup](#image-cleanup) |
| Fix a failed deploy | [What can go wrong](#what-can-go-wrong) |

## Deploy a service

1. Open an environment and choose **Deploy** in the workspace header. The flow has four steps: **1. Source**, **2. Repository** or **Image**, **3. Service**, **4. Review**.
2. Under **1. Source**, choose **GitHub repository** (see [Deploys from GitHub](github-deploys.md)) or **Container image**. Until a GitHub App is set up, the page opens with **Container image** chosen.
3. For a container image, type it under **Image to deploy** (see [Choose an image to deploy](images-and-registries.md)). The card describes Artifact Registry and Docker Hub images; the field also takes public ghcr.io and quay.io images.
4. Under **Deploy to**, pick **New service** or an existing managed service of the environment.
5. Under **3. Service**, enter the **Service name** and choose **Who can reach it**. For a new service you can add plain **Environment variables**; they follow the rules in [the settings table](#service-settings-and-allowed-values) and are checked before anything is sent. **Port** (the port your container listens on, 8080 by default) is under the image; the sizing fields are under **Advanced**.
6. On a Standard environment, the new revision gets 100% of traffic. Tick **Deploy without traffic (promote later from the service page)** to keep it at 0%. On a Protected environment a revision always starts at 0% until you promote it.
7. Open **4. Review** and choose **Deploy**. Where the environment is Protected or reviews changes, the Review step says that creating the service also waits for your approval (see [Safety and permissions](safety-and-permissions.md)).

**New resource → Service** opens this same Deploy page. For a service with a database and secrets in one go, choose **Start from a blueprint** at the bottom of the Deploy page (see [Blueprints](blueprints.md)).

Creating a service needs `run.services.create`. Deploying an image or code right away also needs `run.services.update`.

### What happens after you choose Deploy

For a new service, Soldeck keeps the image with the service and deploys it once the setup of the service finishes.

- You can close the page after **Deploy**. The service never stays on its placeholder because the page was closed.
- If setup fails before anything is created in Google Cloud, trying it again still deploys the same image.
- The image is deployed at most once, and only by the setup of the new service. A discarded setup, a setup that created the service but did not finish, and every later settings change deploy nothing.
- Where changes wait for approval, the preview of the setup names the image and whether it gets traffic.

## Choosing the image

The **Image to deploy** field takes an Artifact Registry image, or a public image from Docker Hub, ghcr.io or quay.io, by tag or by digest, for example `nginx:1.27`. It lists the repository's tags and shows the digest a tag points to now; Soldeck deploys that digest, so a tag that moves later changes nothing that runs. Other registries and private images are refused. All forms and rules: [Choose an image to deploy](images-and-registries.md).

### Images from ghcr.io and quay.io

Cloud Run cannot pull from ghcr.io or quay.io itself, so Soldeck pulls those images through a small remote repository in your project (`soldeck-ghcr` or `soldeck-quay`, one per region). The first time in a region, Soldeck asks before the deploy creates it, with the cost. How it works: [Images from ghcr.io and quay.io](images-and-registries.md#images-from-ghcrio-and-quayio).

## Service settings and allowed values

You choose these when you create or edit a managed service. In the Deploy flow, sizing fields are under **Advanced**.

| Setting | Allowed values | Default |
|---|---|---|
| **Name** (**Service name** in the Deploy flow) | 1 to 48 lower-case letters, numbers or hyphens; starts with a letter, ends with a letter or number. Cannot be changed after creation. | Suggested from image or repo |
| **Port** | `1` to `65535`. | `8080` |
| **CPU** | `1 vCPU`, `2 vCPU`, `4 vCPU` or `8 vCPU`. CPU is allocated while handling requests. | `1 vCPU` |
| **CPU always allocated** | Only in the service form of the **Resources** tab. On: CPU stays allocated between requests, for apps that work in the background (n8n does not start without it). Each instance is then charged for all the time it runs, and the cost estimate prices each minimum instance at Google's instance-based rate for the whole month; with minimum instances `0` Cloud Run stops it within about 15 minutes of its last request. | Off |
| **Memory** | `512Mi`, `1Gi`, `2Gi`, `4Gi`, `8Gi`, `16Gi` or `32Gi`. Allowed ranges per CPU count: `1 vCPU` takes `512Mi` to `2Gi`, `2 vCPU` takes `512Mi` to `8Gi`, `4 vCPU` takes `2Gi` to `16Gi`, and `8 vCPU` takes `4Gi` to `32Gi`. | `512Mi` |
| **Minimum instances** | `0` to `1000`; not more than the maximum. `0` scales to zero when idle. Each instance above `0` is charged all month; the form shows about how much. | `0` |
| **Maximum instances** | `1` to `1000`. | `3` |
| **Maximum concurrency** | Optional, `1` to `1000` requests per instance. | Cloud Run default |
| **Request timeout** | Optional, `1` to `3600` seconds. | Cloud Run default |
| **Who can reach it** | **Internal**, **Authenticated** or **Public** (below). | **Authenticated** |
| **External databases** | Up to 16 synced external Cloud SQL databases in the project. | None |
| **Services that may call it** | Up to 20 other services Soldeck created in the same environment. Works for Internal, Authenticated and Public services; not offered with **Only answer on these domains**. | None |
| **Domains** | Optional, for **Authenticated** or **Public** services. Up to 5 domains per service and 15 per environment, served over HTTPS through the environment's shared load balancer, with optional **Only answer on these domains** (closes `run.app` from the internet) and **Cloud DNS zone for these domains**. See [Domains on a load balancer](#domains-on-a-load-balancer). | None |
| **Firewall rules** | Optional, for services with at least one domain and no caching. Up to 10 ordered rules (each allowing or blocking 1 to 10 IPv4/IPv6 addresses or ranges, or 1 to 5 countries), **Everything else** (**Allow** or **Block**), and an optional request limit (`10` to `10,000` requests a minute per address). Enforced by Google Cloud Armor. See [Firewall rules](#firewall-rules). | None |
| **Caching** | Optional, for **Public** services with at least one domain and no firewall rules. **Files, and what the service marks** (with **Keep copies for** from 1 minute to 24 hours, default 1 hour) or **Only what the service marks**. Served by Google Cloud CDN. See [Caching](#caching). | Off |
| **Environment variables** | Up to 100 pairs. A name has letters, numbers and underscores and does not start with a number. `PORT` and names starting with `K_`, `CLOUD_RUN_`, `SOLDECK_` or `X_GOOGLE_` are reserved. A value is up to 32 KiB. All variables together are at most 512 KiB (a quote, backslash or line break counts as two bytes, another control character as six), so the request stays under the 1 MiB Soldeck takes. Keep a large value in a secret. | None |

### Access options (**Who can reach it**)

| Option | Network | Sign-in |
|---|---|---|
| **Internal** | Only traffic from inside the project's network (`INGRESS_TRAFFIC_INTERNAL_ONLY`). | Callers need permission in IAM (Google Cloud's permission system) to invoke it, such as services chosen under **Services that may call it**. |
| **Authenticated** (default) | Public URL (`INGRESS_TRAFFIC_ALL`, or `INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER` with **Only answer on these domains**). | Callers need permission in IAM (Google Cloud's permission system) to invoke it. |
| **Public** | Public URL (`INGRESS_TRAFFIC_ALL`, or `INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER` with **Only answer on these domains**). | None: Soldeck grants `roles/run.invoker` to `allUsers`. Needs `run.services.setIamPolicy` and the tick **Anyone on the internet can open this service without signing in.** |

### Services that may call it

You can let one service of an environment call another directly, whether the called service is **Internal**, **Authenticated** or **Public**. In the called service's **Edit configuration**, choose the callers under **Services that may call it**. For each caller, Soldeck:

1. grants the caller's own service account the Cloud Run invoker role (`roles/run.invoker`) on this one service, and nothing else;
2. sets `SOLDECK_SERVICE_URL_<NAME>` on the caller, where `<NAME>` is the called service's name in upper case with `_` for `-` (for `shop-worker`: `SOLDECK_SERVICE_URL_SHOP_WORKER`). The value is `https://<name>-<project number>.<region>.run.app`.

The caller calls that address and sends a Google ID token for it in the `Authorization: Bearer <token>` header. On Cloud Run it gets one from the metadata server: `GET http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity?audience=<the address>` with the header `Metadata-Flavor: Google`. Google's client libraries do the same. This works the same way for an **Internal** service: nothing changes in the caller's code.

When the called service is **Internal**:

- Soldeck connects each caller to the environment's private network (creating the private network if the environment has none yet), with Private Google Access turned on for its subnet, and creates a private Cloud DNS zone for `run.app` attached to that network. That routes the caller's request to the `run.app` address inside Google's network so the **Internal** service accepts it.
- The private DNS zone costs about $0.20 a month (one per environment that uses it), and needs the Cloud DNS API (`dns.googleapis.com`), which Soldeck turns on when you apply the change (along with the Compute Engine API if the environment has no private network yet).
- A caller connected to that network reaches every `run.app` address through Google's private route. Its other internet traffic is unchanged.
- Adding or removing a caller on an **Internal** service, or switching a service with callers to or from **Internal**, changes the caller's network connection and gives the caller a new revision.
- When the last caller goes, the private DNS zone and its records go with it. The private network and its subnet stay, at no cost, until the environment is torn down: Cloud Run keeps a detached service's address in the subnet for an hour or two, so Google refuses to delete the subnet right away.

Other rules:

- A service set to **Only answer on these domains** cannot take callers, because callers use its `run.app` address.
- Only services Soldeck created in the same environment can be chosen: jobs, adopted or existing services, and services in another environment cannot be chosen.
- Choosing callers needs `run.services.setIamPolicy`, like **Public**. Giving an **Internal** service the environment's first caller also needs `dns.managedZones.create` (and `compute.networks.create` if the environment has no private network yet).
- Adding a caller gives it a new variable (and, for an **Internal** service, connects it to the private network), so the caller gets a new revision. It gets the caller's traffic once ready, like any settings change; the form and the preview say so.
- The preview names each permission ("Create Permission to call (Cloud Run invoker) Service shop-worker for Service shop-api") and the variable the caller gets or loses. Removing a caller removes both.
- When a caller is deleted, its preview names the permission that goes with it, and Soldeck takes its name off every list in the environment. A new service with the same name gets nothing until you choose it again.
- The service page lists callers under **Access & networking**; a caller in a change not yet applied is shown as pending.

## Configuration and bindings

| What | How it reaches the service |
|---|---|
| **Environment variables** | Set when you create the service, and change them under **Edit configuration**. They are plain values: anyone who can read the service's configuration sees them. Use a secret for passwords and keys. A variable cannot take the name a bound secret uses. |
| **Secrets** | Bind from the secret's form. Soldeck grants the service account read access and injects the secret as a variable once it has a value. See [Secrets](secrets.md). |
| **Databases** | Bind from the database's form; the service joins the environment's private network. Or pick synced **External databases** on the service: that mounts `/cloudsql` (or uses private TCP) and sets `SOLDECK_EXTERNAL_DATABASES` with connection details that are not secret. See [Databases](databases.md). |
| **Buckets** | Bind from the bucket's form to grant object read and write access. See [Buckets](buckets.md). |

Each managed service runs as its own **service account** (the Google identity it runs as), named `sdw-` and 26 hex characters. Soldeck grants it only what its bound secrets, buckets and databases need, plus the invoker role on each service that lists it as a caller. Deleting a service also removes it from the secrets, databases and buckets it was attached to (along with any caller lists, topics and alerts), so a new service with the same name gets nothing until you attach it again. See [Services and jobs: identities, recovery and traffic](service-operations.md#workload-service-accounts).

## The service page

Select a service in **Resources**. The header has **Deploy** (managed services), **Refresh**, an auto-refresh switch (every 10 seconds), **GCP Console**, and a menu for editing, ownership and deleting.

| Tab | What it holds |
|---|---|
| **Overview** | Service URL, **Access & networking**, **Traffic routing**, **Stage a revision** (managed services), **Alerts** (managed services), and **Runtime configuration (checked in GCP)** with alerts when live Cloud Run differs from Soldeck's settings. |
| **Deployments** | Revisions (20 per page, **Load more revisions**), traffic, tags, the commit or image of each, who started it, traffic and rollback buttons, a **Logs** shortcut, and health checks for staged revisions. |
| **Logs & Metrics** | Metrics and logs per revision. |
| **Settings** | **Domains on the load balancer** (managed services, with firewall rules, caching and **Clear the cache**), **Custom domains & HTTPS**, Git source (managed services), **Ownership** (**Adopt into Soldeck** or **Release ownership**), **Configuration** (**Edit configuration**), and **Delete service**. |

## Deploy history, traffic and rollback

The environment's **Deployments** tab holds every rollout, with Cloud Build and pre-deploy migration details and recovery actions.

To stage a candidate at 0% traffic, use **Stage a revision** on the service's **Overview**: **Stage from Git** or **Stage image**. **Stage image** takes the same image forms as the Deploy flow ([Choose an image to deploy](images-and-registries.md)).

Traffic controls (all need `run.services.update`):

| Control | Where | What it does |
|---|---|---|
| **Edit traffic split** → **Apply traffic split** | **Overview → Traffic routing** | Whole percentages totalling 100% across up to 10 ready revisions. Existing tags are kept. |
| **Promote to 100%** / **Send 100% here** | **Deployments** | Sends all traffic to one ready revision. |
| **Restore previous split** | **Overview → Traffic routing** | Rolls back to the previous pinned split. |
| **Restore deployment baseline** | **Deployments** | Rolls back to the routing saved before a deployment. |
| **Resume auto-promotion** | Service page | Turns automatic promotion back on after a rollback. |

- A rollback pauses automatic promotion for later deployments until you choose **Resume auto-promotion**. It does not undo database migrations.
- After any traffic change, the **Deployments** tab marks as active the deployment whose revision serves the most traffic. When an older revision serves, **Runtime configuration** lists what each serving revision runs.
- On a Protected environment, a traffic change waits until you type the environment name and choose **Confirm traffic change** (or **Cancel traffic request**).
- On an external service Soldeck **Asks first** before traffic or domain changes. You can switch between **Change without asking** and **Ask before each change**.
- If Soldeck stops in the middle of a rollback, the worker notices within a minute and marks it failed with "Verify active Cloud Run traffic in GCP before retrying", with an Activity entry.

## Custom domains

There are two ways to give a service your own domain. Use **a load balancer** unless you have a reason not to: it works in every region and is not a preview feature.

| | [Domains on a load balancer](#domains-on-a-load-balancer) | [Direct domain mapping](#direct-domain-mapping) |
|---|---|---|
| Where it works | Every region | 10 regions |
| Google's status | Generally available | Preview |
| Fixed cost | About $18 a month for the project's first 5 forwarding rules (covers up to 2 environments with domains; each extra rule adds about $7 a month) | None |
| How it is made | A setting of the service, with the usual preview and approval | At once, from the service page |
| Domain ownership | Not checked: the certificate is issued once the domain's DNS points at the load balancer | Your Google account must be a verified owner |
| Closing the `run.app` address | Optional (**Only answer on these domains**) | No: the `run.app` address stays reachable |

### Domains on a load balancer

1. On the service page, choose **Edit configuration** (or fill in the same fields when you create the service).
2. Under **Domains**, enter one domain per line, for example `www.example.com`. A service takes up to 5, and an environment up to 15.
3. Optional: tick **Only answer on these domains** if the service should stop answering on its `run.app` address from the internet.
4. Optional: under **Cloud DNS zone for these domains**, enter the name of a Cloud DNS zone in this project that holds the domains (the zone's name, such as `example-com`, not the domain). Soldeck then creates each domain's address record there. Leave it empty when the DNS is hosted somewhere else.
5. Save, read the preview and approve it as for any change. The preview lists each piece it creates, such as **Load balancer address (public)** and **HTTPS certificate for domain www.example.com**, and the cost.
6. Open **Settings** on the service page. **Domains on the load balancer** shows the address. Unless you named a Cloud DNS zone, create an **A** record for each domain that points at it, where the domain's DNS is hosted.
7. Wait for **HTTPS ready**. Google issues each certificate once it sees the domain pointing at the load balancer. This usually takes under an hour and can take longer. Until then the domain shows **Waiting for DNS** or **Certificate being issued**, and the panel looks again every 15 seconds.

What you get:

- **One load balancer per environment.** The first domain in an environment creates it, with one public address shared by every domain of that environment. Later domains add only a certificate and a rule. Removing the last domain deletes the load balancer and releases the address, so a domain you add later gets a new address.
- **HTTPS only.** Port 443 serves your domains with certificates Google issues and renews. Port 80 only redirects to HTTPS. A request for a name that is not one of the domains (the bare address, for example) is redirected to the environment's first domain in alphabetical order.
- **The service must be Authenticated or Public.** An **Internal** service cannot have a domain, and choosing **Internal** removes its domains. On an **Authenticated** service, callers still need permission and a Google identity token on the domain, exactly as on its `run.app` address.
- **Closing the `run.app` address is optional.** By default the `run.app` address keeps working alongside your domains. Tick **Only answer on these domains** to close it: requests to the `run.app` address from the internet then stop answering (Google answers 404), and the service cannot also use **Services that may call it**, because those callers use the `run.app` address. A service whose Blueprint gives it its own `run.app` address in a variable (n8n, for its webhooks) cannot use it either. Your domains keep working, and Google's own callers in the same project (Pub/Sub or Cloud Scheduler, for example) keep reaching the service. Soldeck can no longer test a staged revision of the service from your computer, because that test calls the `run.app` address: the check says so and stays **unavailable**.
- **A domain belongs to one service** in the project. Soldeck refuses to give it to a second one: "`<domain>` is already a domain of service `<name>` in this project."
- **Cost.** About $18 a month for the project's first 5 forwarding rules, plus about $0.008 per GB that passes through. Soldeck uses 2 forwarding rules per environment with domains (HTTPS and HTTP redirect), so 1 or 2 environments with domains share that $18; a 3rd environment with domains brings the project to 6 rules (adding about $7 a month for the 6th rule), and each further environment with domains adds 2 rules (about $15 a month, at $0.01 an hour per extra rule). The address and the certificates are free. The cost estimate counts the base charge once.
- **Permissions and APIs.** Needs the Compute Engine API (and the Cloud DNS API when you name a zone), which Soldeck turns on with the change as it does for other resources, and the permission to create a load balancer (`compute.globalForwardingRules.create`, held by Owner, Editor and Compute Load Balancer Admin). Without it the **Domains** field is disabled and says so; a service that already has domains keeps the field, so you can still remove one.
- **Not for adopted services.** Only a service Soldeck created can have these domains.

To remove a domain, delete its line under **Edit configuration** and approve the change. Soldeck deletes its certificate, its rule and, when it created one, its DNS record. A DNS record you created yourself stays: remove it where the DNS is hosted.

If a certificate stays on **Waiting for DNS**, check that the domain's **A** record points at the address shown and that the domain has no **AAAA** record pointing somewhere else. **Needs attention** comes with the reason, for example CAA records that do not allow Google (`pki.goog`) to issue a certificate.

### Firewall rules

A service Soldeck created with at least one domain on the environment's load balancer can have firewall rules under **Edit configuration → Firewall rules**. Google Cloud Armor enforces them on the load balancer, with one security policy per service that has rules.

What each setting does:

- **Rules (up to 10, in order).** Rules are tried from top to bottom and the first rule that matches decides. Each rule chooses **Allow** or **Block** and matches either:
  - **Addresses**: 1 to 10 IPv4 or IPv6 addresses or ranges, comma or line separated, for example `203.0.113.7` or `198.51.100.0/24` (CIDR notation, where `/24` is the size of the address block).
  - **Countries**: 1 to 5 countries, searched and shown by name. Country matching uses Google's view of where an address is located; a visitor behind a VPN counts as where the VPN exits.
- **Everything else.** What happens to a request that matches no rule above: **Allow** or **Block**. Choosing **Block** requires at least one **Allow** rule, so the service cannot be locked out completely.
- **Limit requests per address (optional).** A whole number from `10` to `10,000` requests a minute per client address. It counts every request the rules let through. Visitors sharing one office address share that limit.

What visitors see and how it behaves:

- **403 and 429 answers.** A blocked request gets HTTP `403`. A client address over the per-minute request limit gets HTTP `429` until the minute ends.
- **Applies only through your domains.** Requests sent straight to the service's `run.app` address do not pass through the load balancer and skip these rules. Unless **Only answer on these domains** is turned on, Soldeck shows a warning next to the section and on the service page. Turn on **Only answer on these domains** if you want the rules to cover every request from the internet.
- **Removing the last domain clears the rules.** Because firewall rules live on the load balancer, a service with no domains cannot keep them. When you remove the last domain in the form, Soldeck clears the firewall rules and tells you so before you save.
- **Propagation.** Changes to rules take effect within a few minutes after the change is applied, not at once.
- **Service page summary.** **Settings → Domains on the load balancer** shows a read-only summary of the service's rules (with country names), the default action, any request limit, and the `run.app` warning when it applies.
- **Limits.** Up to 10 rules per service, 10 addresses or ranges per address rule, 5 countries per country rule, and a request limit between `10` and `10,000` requests a minute. Available only for services Soldeck created with at least one domain (not Internal or adopted services; an AI agent cannot propose firewall rules).
- **Permission and API.** Adding or changing firewall rules needs `compute.securityPolicies.create` (held by Owner, Editor and Compute Security Admin), and uses the Compute Engine API (`compute.googleapis.com`). Without that permission, the **Firewall rules** section is disabled and names the missing permission, except that existing firewall rules can still be removed.
- **Cost.** Google charges for Standard Cloud Armor per security policy (about $5 a month), per rule (about $1 a month, including the default rule and, when **Everything else** is **Allow** with a request limit, the extra catch-all rule that applies the limit), and by use per million requests checked (about $0.75 per million), with no free allowance. Because each service with rules gets its own policy, each such service adds its own Cloud Armor charges on top of the load balancer. Soldeck includes the fixed policy and rule charges in the cost estimate.
- **What is not offered.** Standard Cloud Armor only: no preset WAF (web application firewall) rule sets, no bot protection, no per-path rules, no preview mode, and no adaptive protection. Rules added or edited directly on the policy in the Google Cloud console are set back at Soldeck's next change, like any other outside change. Firewall rules cannot be combined with [Caching](#caching) on the same service.

### Caching

A **Public** service Soldeck created with at least one domain on the environment's load balancer can turn on caching under **Edit configuration → Caching**. Google Cloud CDN (a content delivery network) keeps copies of answers close to visitors and serves them without asking your service.

What each mode caches:

- **Files, and what the service marks.** Google caches common static files (images, styles, scripts, fonts and video) automatically, along with anything else the service marks as cacheable. HTML pages are not cached unless the service marks them. When the service does not say how long to keep a cached file, Google uses **Keep copies for** (from 1 minute to 24 hours, `60` to `86,400` seconds; default 1 hour, and at most 24 hours even if the service asks for longer).
- **Only what the service marks.** Nothing is cached unless the service sends a `Cache-Control` header that allows it. The service controls how long each copy is kept.

How your service controls what is cached:

- **Mark an answer cacheable** by sending a `Cache-Control` header such as `Cache-Control: public, max-age=3600` (where `max-age` is the lifetime in seconds, often called a TTL or time to live).
- **Keep an answer out of the cache** by sending `Cache-Control: private` or `Cache-Control: no-store`.
- **Never mark per-person answers cacheable.** Never send a public `Cache-Control` header on answers that differ per signed-in person (account pages, private API answers or responses tied to a session cookie): Google serves cached copies without asking the service, so one visitor's answer would be served to others.

How it behaves and what limits apply:

- **Domains and Public services only.** Only requests through your domains pass through the load balancer and can be cached; the `run.app` address is never cached. Caching is offered only on a **Public** service because Google answers cached copies to anyone who asks without checking sign-in, which would bypass sign-in on an **Authenticated** or **Internal** service. If you remove the last domain or switch away from **Public**, the form turns caching off automatically and tells you so before you save.
- **Cannot be combined with firewall rules.** Caching and **Firewall rules** cannot both be turned on for the same service. Google checks Cloud Armor backend firewall rules only on cache misses, so cached copies would still reach visitors or countries blocked by your rules. Turn off one before turning on the other.
- **No error caching and no stale copies.** Soldeck sets both explicitly in each mode: error answers are not cached (`negative_caching = false`), and stale copies are never served (`serve_while_stale = 0`), not while the service is down or slow and not while a copy is checked again.
- **Clearing the cache.** Because Google serves cached copies without asking the service, a change to a cached file shows only after its copy runs out or you clear the cache. Once caching is applied, **Settings → Domains on the load balancer** shows a read-only **Caching** summary and a **Clear the cache** button. Confirming asks Google to drop (invalidate) every cached copy for each of the service's domains so the next visitors are served by the service again. Clearing the cache runs directly as an operation with no change preview and reports per domain: if Google drops cached copies for some domains and refuses others (for example because of Google's per-minute limit), Soldeck names which domains were cleared and which were not, with Google's reason.
- **Permission.** Turning caching on or off changes the load balancer backend and uses the same permission as domains (`compute.globalForwardingRules.create`). **Clear the cache** needs `compute.urlMaps.invalidateCache` (held by Owner, Editor and Compute Load Balancer Admin); without it, the button is disabled and names the missing permission.
- **Cost.** Google Cloud CDN has no fixed monthly charge. Google charges by use: about $0.08 per GB served from the cache (first 10 TB a month to North America or Europe), $0.01 per GB copied into the cache (within North America or Europe), and $0.0075 per 10,000 cache lookups.
- **What is not offered.** No custom cache keys, no signed URLs, no caching per path, and no serving stale copies while the service is down. Available only for services Soldeck created (not adopted services; an AI agent cannot propose caching).

### Direct domain mapping

Open **Settings → Custom domains & HTTPS** on the service page.

1. Choose **Map domain**.
2. Enter an ASCII domain name (up to 64 characters). Your Google account must already be a verified owner of the domain in Google Search Console.
3. Tick the confirmation and choose **Create domain mapping**. On a Protected environment, also type the environment name.
4. Add the DNS records Soldeck shows (`Type`, `Name`, `Target / rrdata`) at your DNS provider. The status goes from **Pending DNS / TLS** to **HTTPS ready**.

To remove one, choose **Remove mapping** and type the domain name (and the environment name if Protected). This does not change the service or your DNS records.

Direct domain mapping is a Google Cloud preview feature, offered in 10 regions: `asia-east1`, `asia-northeast1`, `asia-southeast1`, `europe-north1`, `europe-west1`, `europe-west4`, `us-central1`, `us-east1`, `us-east4` and `us-west1`. Elsewhere the page says **Direct domain mapping unavailable in this region**: use [domains on a load balancer](#domains-on-a-load-balancer) there.

## Logs and metrics

Open **Logs & Metrics** on the service page.

| View | What it shows | Needs |
|---|---|---|
| **Metrics** | Per revision: **Requests**, **5xx rate**, **p95 latency**, over **Last 15 minutes**, **Last hour** (default), **Last 6 hours** or **Last 24 hours**. Missing samples show as `No data`, not zero. | Cloud Monitoring API, `monitoring.timeSeries.list` |
| **Logs** | Cloud Logging entries by **Revision**, **Time window** (15 minutes to 24 hours) and severity (**All**, **Warnings & errors**, **Errors**), with **Load older logs**. | Cloud Logging API, `logging.logEntries.list` |

To get an email when a managed service stops answering, returns server errors or slows down, add an alert from the **Alerts** panel on its **Overview** tab or **New resource → Alert**. See [Alerts and uptime checks](alerts.md).

## Edit or delete a service

- **Edit**: on a managed service, open **Settings** (or the row menu in **Resources**) and choose **Edit configuration** (needs `run.services.update`). Saving prepares a change preview. It names every variable it adds, changes or removes, and anything changed outside Soldeck it would undo. Whether it waits for you depends on the environment; see [Safety and permissions](safety-and-permissions.md).
- **Delete**: open **Settings** and choose **Delete service…** (also in the menu; needs `run.services.delete`). Soldeck deletes the service and all its revisions, and removes it from any secrets, databases, buckets, caller lists, topics and alerts it was attached to so a new service with the same name gets nothing. On a Protected environment it waits for typed approval in **Activity**.
- An **adopted** service keeps its configuration in Google Cloud: you cannot edit or delete it from Soldeck. Use **Release ownership** to stop tracking it. For an external service, see [Existing resources](existing-resources.md).

## Copy a service to another environment

When a service works in one environment (say `dev`), you can run the same image with the same settings in another environment of the same application (say `prod`) without typing everything again.

1. Open the service, open its menu and choose **Copy to another environment**. The item is disabled, with the reason, while the service has no image running yet or the application has no other environment. An adopted or external service does not have it: Soldeck has no settings of its own to copy for those.
2. Choose the environment. An environment in another Google Cloud project is listed but cannot be chosen: copying between projects is not supported yet. An environment that is being deleted cannot be chosen either.
3. Under **Copy onto**, choose a service of that environment, or **A new service**. Google Cloud uses a service name once per project and region, so two environments of one project cannot both have a service called `api`. The copy therefore gets a name of its own: Soldeck proposes one with the environment in it (`api-dev` becomes `api-prod`, `api` becomes `api-prod`) and picks the service that already has that name when there is one. You can change the name of a new service in the form.
4. Read the summary. It shows the image that will run, named by its digest (`...@sha256:...`), so the other environment runs exactly what runs here even if a tag such as `latest` has moved since. For a new service it lists the settings it starts with. For a service that exists it lists only the settings that differ: the value there now and the value after the copy.
5. Choose **Continue**. Soldeck opens the other environment with a panel named **Copying `api-dev` from `dev`** and one step for each thing to do. Each step opens the usual form of that environment, filled in, and is marked **Done** once you sent it:
   - a new service: the deploy form with the image and the settings. If **CPU always allocated** is on in the source, a second step turns it on once the new service is set up, because the deploy form has no field for it;
   - a service that exists: **Update settings** opens the service form when settings differ, then **Deploy image** opens the deploy form when the image differs;
   - when nothing differs, the panel says so and offers no step.

Nothing changes until you save or deploy in those forms. Previews, approval, typed confirmation on a Protected environment and permission checks are the same as for a change you make by hand.

**What is copied:** the image, port, CPU, memory, maximum concurrency, request timeout, CPU always allocated, minimum and maximum instances, and **Who can reach it**. These are the settings the service runs with now. A setting you saved here whose change has not been applied yet is not copied.

**What is not copied:**

- Environment variables are copied with their values only into a new service, because it has none. Check each value: it may point at something of the other environment. A service that exists keeps its own variables.
- Never copied: domains, firewall rules, caching, services that may call it, attached secrets, databases, buckets and topics, alerts, and the Git source. Set these up in the target environment.

The copy is a one-time action. The two services are not linked afterwards: a later deploy or change in one environment does nothing in the other. If you reload the page in the middle of a new service's steps, the panel compares with the service that now exists and shows what is left.

## Image cleanup

A deploy from GitHub stores its image in the Artifact Registry repository `soldeck`, and Cloud Run keeps every revision. Image cleanup keeps the newest 10 ready revisions and images of each service (and images of each job), every image a revision or job still uses, and deletes the rest once they are older than 30 days. You preview it and apply it in the environment's **Environment settings → Image cleanup**. Full rules, permissions and limits: [Image cleanup](image-cleanup.md).

## What can go wrong

| Symptom | Fix |
|---|---|
| The image field refuses the image, or creating `soldeck-ghcr` fails | See [Choose an image to deploy](images-and-registries.md#what-can-go-wrong). |
| "The tag now points to another image" | The tag moved after you looked. Check the new digest under the field and deploy again. |
| The new revision does not become ready | No traffic moves. The change ends as failed with the revision, Cloud Run's reason and where traffic is. Correct the settings and apply again. See [Fix a deploy or build](fix-deploys.md). |
| The revision fails once it gets traffic (for example a disabled secret version) | Soldeck puts the traffic back where it was. Fix the setting (enable the version, or bind another) and apply again. |
| A change waits even though the environment does not review changes | It would undo something changed outside Soldeck. See [Changes made outside Soldeck](#changes-made-outside-soldeck). |
| A rollback or change stopped half way | See [A change that stopped in the middle](fix-changes.md#a-change-that-stopped-in-the-middle). |

## How it works

Before each change Soldeck reads the live service and keeps what was changed outside Soldeck where it can; a change that would set something back always waits for your **Apply change**. A settings change gives the service a new revision, which Soldeck rolls out like a deploy of the same image. Both are explained in [Services and jobs: identities, recovery and traffic](service-operations.md).

### Changes made outside Soldeck

See [Changes made outside Soldeck](service-operations.md#changes-made-outside-soldeck): which variables Soldeck keeps, and what the preview says.

### Settings changes and traffic

See [Settings changes and traffic](service-operations.md#settings-changes-and-traffic): when traffic moves to the new revision, and when it stays.

## Related pages

- [Deploys from GitHub](github-deploys.md): build a branch and deploy it.
- [Jobs and schedules](jobs-and-schedules.md): Cloud Run jobs.
- [Alerts and uptime checks](alerts.md): uptime, error rate and latency email alerts for managed services.
- [Choose an image to deploy](images-and-registries.md): image names and registries.
- [Image cleanup](image-cleanup.md): old images and revisions.
- [Services and jobs: identities, recovery and traffic](service-operations.md): service accounts, rollout recovery, health checks.
- [Safety and permissions](safety-and-permissions.md): when changes wait for you.
- [Fix a deploy or build](fix-deploys.md): failed deploys.
