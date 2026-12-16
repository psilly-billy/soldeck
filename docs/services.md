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
  - Choose a **GitHub repository** (see [GitHub deploys](github-deploys.md)) or a **Container image**: an Artifact Registry image or a public image from Docker Hub, ghcr.io or quay.io, by tag or by digest (see [Choosing the image](#choosing-the-image)).
  - Under **Deploy to**, pick **New service** or an existing managed service in the environment.
  - For a container image on a Standard environment, the new revision (one deployed version of a service) receives 100% of traffic unless you tick **Deploy without traffic (promote later from the service page)**.
  - On a Protected environment, services always stage at 0% traffic until you promote them.
  - For a new service you can add plain **Environment variables** under **3. Service**. The same rules apply as in **Edit configuration** (see the table below), and they are checked before anything is sent.
  - When the environment is Protected or reviews changes to resources, the Review step says that creating the service also waits for your approval in the workspace.
  - For a new service, Soldeck keeps the image with the service and deploys it as soon as setup finishes. You can close the page after **Deploy**; the service never stays on its placeholder because the page was closed. If setup fails before anything is created in Google Cloud, trying it again still deploys the same image. The image is deployed at most once, and only by the setup of the new service: a discarded setup, a setup that created the service but did not finish, and every later settings change deploy nothing. Where changes wait for approval, the preview of the setup names the image and whether it gets traffic. Until a GitHub App is set up, the page opens with **Container image** chosen.
- **New resource → Service** (in the workspace header): creates an empty Cloud Run service running a placeholder container. This lets you configure bindings first and deploy code later.

### Choosing the image

The **Image to deploy** field takes these forms:

| What you type | What it is |
|---|---|
| `nginx`, `nginx:1.27`, `library/nginx:1.27` | An official Docker Hub image. Without a tag Soldeck uses `latest` and says so under the field. |
| `n8nio/n8n:latest`, `docker.io/n8nio/n8n:3.6.4` | Any other public Docker Hub image. |
| `REGION-docker.pkg.dev/PROJECT/REPOSITORY/IMAGE:TAG` | An Artifact Registry image by tag, in any region and any project your Google account can read. |
| `ghcr.io/OWNER/NAME:TAG`, `quay.io/ORG/NAME:TAG` | A public image from GitHub's registry (ghcr.io) or Quay (quay.io). See [Images from ghcr.io and quay.io](#images-from-ghcrio-and-quayio). |
| `...@sha256:` and 64 hex characters | Any of the above pinned by digest. An Artifact Registry digest works exactly as before. |

Other registries, such as `gcr.io` or `registry.gitlab.com`, and private images on Docker Hub, ghcr.io or quay.io are refused with a message that says what is supported. An image that offers linux/amd64 in a variant (such as `linux/amd64/v2`) counts as linux/amd64.

Once you have typed a repository, the field lists its tags, newest first, each with the date it was last updated. Choose one to use it. Under the field Soldeck shows what will run before you deploy, for example "nginx:1.27 → digest sha256:ab12cd34ef56… (linux/amd64)". Cloud Run runs linux/amd64 images only; an image without that version is flagged here and refused when you deploy.

What runs is always pinned, and it is the digest you saw. When you choose **Deploy**, the page sends the digest it showed; Soldeck looks the tag up again and deploys that digest. If the tag was moved to another image in the meantime, nothing is deployed: the page says "The tag now points to another image", shows the new digest under the field, and you deploy again once you have checked it. Moving the tag later changes nothing that runs; to run the newer image, deploy the tag again. The service page, the Deployments tab and Activity show both, for example "nginx:1.27 (sha256:ab12cd34ef56…)". Older deployments, made from a digest, show the digest as before.

In the Google Cloud console a revision of a Docker Hub image shows another name and digest, for example `mirror.gcr.io/library/nginx@sha256:fafd5f552965…`: Cloud Run pulls Docker Hub images through Google's mirror and names the linux/amd64 image it picked from the multi-platform image. A multi-platform image from Artifact Registry shows its linux/amd64 digest the same way. It is the image you deployed. Soldeck checks this before it counts the revision as deployed, and the service page shows the tag and digest you deployed.

Soldeck reads Artifact Registry as your signed-in Google account, and Docker Hub, ghcr.io and quay.io without signing in. If a registry is slow, refuses, or limits requests (Docker Hub does this for busy computers), the field says so in plain words and you can still type a tag yourself. The tag list and the preview only read; nothing changes until you deploy.

#### Images from ghcr.io and quay.io

Cloud Run cannot pull images from ghcr.io or quay.io itself. Soldeck pulls them through a small Artifact Registry repository in your project, one for each registry and region: `soldeck-ghcr` for ghcr.io and `soldeck-quay` for quay.io. It is a "remote" repository: it fetches an image from ghcr.io or quay.io the first time Cloud Run asks for it and keeps a copy.

How to deploy one:

1. Type the image, for example `ghcr.io/OWNER/NAME:TAG`, and choose a tag from the list if you like. When the registry gives no dates, the tags are listed without them.
2. Under the field Soldeck says what will run, as for any image, and how the image is pulled. If the project has no `soldeck-ghcr` (or `soldeck-quay`) repository in that region yet, it says so: Soldeck asks before it creates it, it stores the images you deploy at Artifact Registry's storage price (the first 0.5 GB a month are free) with image scanning off, and copies cached more than 30 days ago are deleted, except the 3 most recent of each image. It stays when an environment is deleted, because other environments in the same project and region may use it. If the repository is already there, it says nothing new is created.
3. Choose **Deploy**. The first time in a region, Soldeck asks before it creates the repository: for an existing service or job, an "Are you sure?" question with the cost; for a new service, the setup's preview names it, and approving the setup approves it. Nothing about the repository appears under **Changes**: the deploy creates it, just before the image is deployed.

The service page, the Deployments tab, the Job's **Container image** panel and Activity name the image as you gave it, for example "ghcr.io/OWNER/NAME:TAG (sha256:ab12cd34ef56…)", never by its path in the repository. The deployment's technical details also list that path (`REGION-docker.pkg.dev/PROJECT/soldeck-ghcr/OWNER/NAME@sha256:…`) under **Pulled through Artifact Registry as**, because that is the name the Google Cloud console shows.

Only public images work. A private image is refused before anything is deployed, with "Soldeck deploys public images from ghcr.io and quay.io only." If ghcr.io or quay.io limits requests, the field says so and you can try again a minute later. For a repository with more than 3,000 tags on ghcr.io the field does not list tags (the newest ones are past what Soldeck reads); type the tag you want.

The names `soldeck-ghcr` and `soldeck-quay` are Soldeck's. Pages show any image in a repository with one of these names as the ghcr.io or quay.io image it came from, so do not give your own repositories these names. An Artifact Registry image you type by its own address is always deployed as it is, whatever its repository is called.

If the Artifact Registry API is turned off in the project (a project that only ran Docker Hub images can have it off), the field says so under the image: turn it on in **APIs**, then try again.

What happens on the server: Soldeck reads ghcr.io and quay.io without signing in and never sends your Google sign-in to them. For an existing service, the deploy asks "Are you sure?" before the repository is created; for a new service, the setup asks and its preview says it again. The repository itself is created by the deployment, just before Cloud Run is told the image, and only when you approved it with that deploy. Soldeck creates it with vulnerability scanning turned off: when a project has the Container Scanning API on, Google scans every image that lands in a Docker repository, remote ones included, and charges for each scan. Creating it needs the Artifact Registry Administrator role (or Owner) on the project. If Google refuses the creation for good (for example an organization policy, or a quota), the deploy fails at once with Google's reason. If Google does not answer, or asks Soldeck to slow down, the deploy waits and tries again on its own; nothing has been sent to Cloud Run yet, so the deployment's page offers **Recheck rollout** (try now) and **Mark rollout failed** (end it). When the tries run out, about an hour later, the deployment ends as failed with the reason, and the environment is free again. A repository with the same name that is not a remote repository of that registry stops the deploy; Soldeck never changes it. Image cleanup never deletes the copies in these repositories. Soldeck does not list these repositories on the Map; to remove one you no longer need, delete it in the Google Cloud console or with `gcloud artifacts repositories delete soldeck-ghcr --location REGION --project PROJECT`. The next deploy that needs it asks to create it again. See [ADR 0020](adr/0020-pull-public-registries-through-a-remote-repository.md).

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
| **CPU always allocated** | In the service form of the **Resources** tab (not in the Deploy flow). On: CPU stays allocated while an instance runs, also between requests, for apps that work in the background (n8n does not start without it). Each instance is then charged for all the time it runs (Cloud Run's instance-based billing); with minimum instances `0` Cloud Run stops it within about 15 minutes of its last request. | Off |
| **Memory** | `512Mi`, `1Gi`, `2Gi`, `4Gi`. `4Gi` requires `2 vCPU`. | `512Mi` |
| **Minimum instances** | Integer `0` to `1000` (`0` scales to zero when idle). Must not exceed maximum instances. Each instance above `0` is kept warm and charged all month; the form shows about how much. | `0` |
| **Maximum instances** | Integer `1` to `1000`. | `3` |
| **Maximum concurrency** | Optional integer `1` to `1000` requests per instance. | Blank (Cloud Run default) |
| **Request timeout** | Optional integer `1` to `3600` seconds. | Blank (Cloud Run default) |
| **Who can reach it** | **Internal**, **Authenticated**, or **Public** (see below). | **Authenticated** |
| **External databases** | Optional, up to 16 synced external Cloud SQL databases in the project. | None |
| **Services that may call it** | Optional, up to 20 other services Soldeck created in the same environment. Not offered for an Internal service. See [below](#services-that-may-call-it). | None |
| **Environment variables** | Up to 100 name and value pairs. A name has letters, numbers and underscores and does not start with a number. `PORT` and names starting with `K_`, `CLOUD_RUN_`, `SOLDECK_` or `X_GOOGLE_` are reserved. A value is up to 32 KiB. All variables together are at most 512 KiB (a quote, backslash or line break counts as two bytes, another control character as six), so the request stays under the 1 MiB Soldeck takes. Keep a large value in a Secret. | None |

### Access options (**Who can reach it**)

These options control ingress (which network traffic can reach the service) and whether callers must sign in:

- **Internal**: Cloud Run accepts traffic only from inside your project's internal network (`INGRESS_TRAFFIC_INTERNAL_ONLY`).
- **Authenticated** (default): the service gets a public URL (`INGRESS_TRAFFIC_ALL`). Callers must authenticate with Google Cloud IAM (Google Cloud's permission system) permission to invoke it.
- **Public**: the service accepts internet traffic (`INGRESS_TRAFFIC_ALL`). Soldeck grants `roles/run.invoker` to `allUsers` so anyone on the internet can call it without signing in. Turning **Public** on requires `run.services.setIamPolicy` and ticking the confirmation checkbox (**Anyone on the internet can open this service without signing in.**).

### Services that may call it

One service of an environment can be allowed to call another one directly. Choose the callers under **Services that may call it** in the called service's **Edit configuration**. For each one, Soldeck:

- grants the caller's own service account the Cloud Run invoker role (`roles/run.invoker`) on this one service. Nothing else is granted, and nobody else gets access;
- sets the variable `SOLDECK_SERVICE_URL_<NAME>` on the caller, where `<NAME>` is the called service's name in upper case with `_` for `-`. For the service `shop-worker` it is `SOLDECK_SERVICE_URL_SHOP_WORKER`. The value is the service's address, `https://<name>-<project number>.<region>.run.app`.

The caller sends a Google ID token for that address in the `Authorization: Bearer <token>` header. On Cloud Run it gets the token from the metadata server: `GET http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity?audience=<the address>` with the header `Metadata-Flavor: Google`. Google's client libraries do the same.

The called service must be **Authenticated** (or **Public**). An **Internal** service accepts requests only from the project's network, and one Cloud Run service calls another over the internet, so Soldeck refuses callers for it. Choosing **Internal** in the form clears the list.

The change preview names each permission, for example "Create Permission to call (Cloud Run invoker) Service shop-worker for Service shop-api", and the variable the caller gets or loses. Removing a caller from the list removes its permission and its variable. When a caller is deleted, the deletion preview names the permission that goes with it, and Soldeck takes the caller's name off every list in the environment. A new service that later takes the same name gets no permission until you choose it again. The Service page shows the callers under **Access & networking**. It says a caller may call the service only once that change is applied; a caller chosen in a change that is not applied yet is shown as pending.

Choosing callers needs the `run.services.setIamPolicy` permission, like **Public**: without it the list cannot be changed.

The caller gets a new variable, so adding it to the list changes the caller too: it gets a new revision with the address. Once that revision is ready it gets the caller's traffic, like any other settings change (see [Settings changes and traffic](#settings-changes-and-traffic)), so the running caller has the address. The form says so before you save, and the preview says what happens to the caller's traffic.

The blueprints "API with async worker" and "Webhook receiver" use this setting to let the main service call the second one.

## Configuration, bindings and workload service accounts

Managed services get runtime configuration through plain environment variables and through resource bindings:

- **Environment variables**: add them when you create the service (also in the Deploy flow), and set, change or remove them under **Edit configuration**. They are plain values, not secrets: anyone who can read the service's configuration in Soldeck or Google Cloud sees them. Use a secret for passwords and keys. A variable cannot take the name a bound secret is injected under.

- **Secrets**: bind a secret to the service from the secret's configuration (see [Secrets](secrets.md)). Soldeck grants the service's service account (the Google Cloud identity the service runs as) read access and injects the secret as an environment variable once it has a value.
- **Databases**: bind a managed database to the service from the database's configuration to connect the service to the environment's private VPC network (see [Databases](databases.md)). You can also select synced **External databases** on the service itself. That mounts `/cloudsql` (or uses private TCP) and sets `SOLDECK_EXTERNAL_DATABASES` with non-secret connection metadata.
- **Buckets**: bind a bucket to the service from the bucket's configuration to grant object read and write access (see [Buckets](buckets.md)).

### Changes made outside Soldeck

Soldeck changes only the environment variables it set: the ones listed on the service in Soldeck, the ones it injects for secrets bound to this service, the address of each service it may call (`SOLDECK_SERVICE_URL_<NAME>`), and the external databases variable. A variable Soldeck tried to set in an apply that then failed, stopped or was abandoned counts as Soldeck's too, until the next successful apply, so taking it out again in Soldeck removes it. A variable named like a secret that is bound to a different service is not Soldeck's on this one and is kept. A variable Soldeck injects from a bound secret that was changed in Google Cloud (to a typed value or another secret) is named in the preview, which sets it back to the secret. Before each change it reads the live service. Every other variable, for example one added in the Cloud Console or with `gcloud run services update --update-env-vars`, is passed back unchanged, so applying the change keeps it. To take over such a variable, add it in Soldeck with the same name; from then on Soldeck manages its value.

The change preview says, in plain words:

- which variables the change adds, changes or removes (by name; values stay out of the preview and the activity log);
- which variables set outside Soldeck it keeps;
- each setting changed outside Soldeck that the change would set back or remove. For the settings Soldeck shows (minimum and maximum instances, concurrency, request timeout, CPU, memory, port and ingress) it names the value in Google Cloud and the value the change sets. For settings Soldeck does not show, it names what it would remove: extra containers (sidecars), volumes, a VPC connector, a liveness probe, and revision labels.
- every other setting changed outside Soldeck that the change would set back, for example "Service api: the runtime service account is console-made@… in Google Cloud, changed outside Soldeck. This change sets it to sdw-…@…" or "CPU allocation is always on in Google Cloud … This change sets it to only during requests". This covers every setting of every kind of resource Soldeck manages (services, jobs, databases, buckets, secrets, schedules), also ones that have no name in Soldeck; those are named by their OpenTofu setting name. A resource deleted outside Soldeck that the change creates again is named too, and so is a nested setting such as a schedule's target address.

How Soldeck tells: before each preview OpenTofu reads every resource from Google Cloud and records what differs from what Soldeck last applied. A setting that changed in Google Cloud since then, and that the change would set again, was changed outside Soldeck. Your own edit in Soldeck is not one, and neither are values Google Cloud keeps for itself (the etag, timestamps, which tool made the last change), the revision name and image of Soldeck's own deploys, or variables that only come back in another order.

When the change is applied, the new settings reach the running service the same way as any other settings change: see [Settings changes and traffic](#settings-changes-and-traffic). If the traffic stays where it is (for example because automatic promotion is paused), the preview says so, and the revisions serving now keep the settings changed outside Soldeck until traffic moves.

Settings Soldeck shows are Soldeck's: a value changed in the Cloud Console is set back to the value saved in Soldeck at the next change to the environment, and the preview says so. Such a change always waits for you; to keep what was changed outside Soldeck, click **Discard this change** and make the same edit in Soldeck instead. Change them in Soldeck instead. Settings Soldeck does not show are not kept yet; see [Known limits](known-limits.md).

A change that would set back or remove something changed outside Soldeck always waits for your approval, also in a Standard environment that does not review its changes. Its preview starts by saying so and names each setting. Nothing is undone until you choose **Apply change**. In a Standard environment one click applies it; a Protected environment asks for its name as usual.

### Settings changes and traffic

Changing a setting that is part of the service's revision (memory, CPU, scaling, concurrency, request timeout, port, environment variables, bound secrets and databases, the address of a service it may call, the runtime service account) makes Cloud Run create a new revision. The new revision runs the same image as the last deploy. Soldeck rolls it out like a deploy of that image: after the change is applied (and approved, where the environment reviews changes), the new revision gets the traffic once Cloud Run reports it ready. The change preview says what happens to each service's traffic, in a sentence such as "Service api gets a new revision with these settings. Once Cloud Run reports it ready, Soldeck sends it the 100% that api-00004 (100%) serves now (same image), like a deploy of the same image."

Only the share of revisions that run the same image moves. Traffic stays where it is, and the preview says why, when:

- automatic promotion is paused for the service (after a rollback). Send traffic to the new revision yourself, or resume auto-promotion;
- the revisions serving now run another image than the new revision would. This is the case after **Stage a revision** or a deploy without traffic (the new revision would run the staged image), and after a rollback. The new revision then has both the staged image and the new settings: send it traffic in **Traffic controls** when you are ready to release both. Promoting the earlier staged revision does not carry the new settings;
- the image is a tag (such as `:latest`) rather than a digest (`@sha256:…`). Cloud Run resolves a tag again for each new revision, so the new revision may run newer code. Soldeck's own deploys always use digests. Cloud Run reports each revision's image as the digest it resolved, so Soldeck compares digests. A service that was never deployed runs the module's placeholder image (Google's `us-docker.pkg.dev/cloudrun/container/hello` sample, which holds none of your code); it counts as the same image whatever digest Cloud Run resolved it to, so such a service gets its new settings, for example the address of a service it may call;
- the move would need more than 10 traffic entries (revisions and tags), Cloud Run's limit. Remove tags you no longer use in **Traffic controls** first;
- Soldeck cannot read which image a serving revision runs.

With split traffic (for example a canary), only the share of the revision that runs the same image moves to the new revision; the other revisions keep their shares. Tags stay on their revisions at 0%.

A service whose traffic follows the latest revision (one never deployed through Soldeck) is left to Cloud Run: Cloud Run sends all traffic to the new revision once it is ready. When that would put another image live (the last revision created failed and runs another image) or automatic promotion is paused, Soldeck says so in the preview. When you apply the change it first checks every service of the change, then pins the traffic of each such service to the revisions serving now (no traffic moves), applies nothing else, and previews the change again with the pinned traffic; where the environment reviews changes, you approve that preview too. If a pin fails after others were made, the message names each pin made. A service whose traffic follows the latest revision but that has no ready revision (nothing serves) can be changed: Cloud Run sends the new revision all traffic once it is ready.

If the new revision does not become ready, no traffic moves: it stays on the revisions that served before, which keep the earlier settings. The change ends as failed with a message naming the revision, why Cloud Run did not start it, and where traffic is. The settings are applied; correct them and apply again, or deploy again.

A revision can be ready and still fail once it gets traffic: Cloud Run checks some things only then, such as access to a bound secret's version (a disabled version, for example). So after moving traffic Soldeck waits until Cloud Run reports the service ready with the new revision serving. If the revision fails, Soldeck puts the traffic back where it was (for a service whose traffic followed the latest revision, it pins it to the revision that served, because "latest" would still point at the failed one), and the change ends as failed with Cloud Run's reason. A revision that fails *before* it gets any traffic needs nothing put back: a service that follows the latest revision keeps following it, Cloud Run keeps serving the latest ready revision, and the message says so. Correct the settings (for example enable the secret version, or bind another) and apply again.

When a service's traffic is set to a revision that failed (Cloud Run then keeps serving the revisions that served before), the next preview says so: "Its traffic is set to web-00005 (100%), but web-00005 failed (…), so Cloud Run serves web-00004 (100%) instead." Applying a corrected change sends the new revision the share set on the failed one, and Activity says it was set on the failed revision, not that it served. This holds also when Cloud Run reports the revision that serves as a "latest" entry, which it does for a service that followed the latest revision before its traffic was moved by hand. If the traffic changed after the preview, Soldeck does not move it. If Cloud Run is still updating the service when the new revision is ready, Soldeck waits for it within the same time limit; if it does not finish, the change ends as failed, saying that traffic was not moved. **Activity** records where each service's traffic went (**Send traffic to new settings**), and the Service page shows under **Traffic routing** which revision serves and whether it has the latest settings. Only the newest revision is known to have them; the page says the serving revisions *may* have earlier settings, because a deploy of a new image keeps the same settings. When the newest revision gets no traffic, the page says why from what Cloud Run reports: still being prepared; failed, with Cloud Run's reason and how to recover; or ready with no traffic yet (a staged deploy, kept or paused traffic), with a hint to send it traffic in **Traffic controls**.

### Changes after a deploy

A Soldeck deploy names its revision. The next change to the environment keeps that name when nothing else in the service's revision changes, so the service has no change in the preview and Cloud Run makes no new revision. When the service's settings do change, the name is left out and Cloud Run names the new revision, so a name is never used twice. If the service gets a newer revision in Google Cloud between the preview and applying it, nothing is applied and the change is previewed again.

Each managed service runs as its own service account (`sdw-<26 hex characters>`) created by Soldeck. Soldeck grants it only the IAM roles needed for its bound secrets, buckets and databases, and the invoker role on each service that lists it under **Services that may call it**. See [Services and Jobs internals](service-operations.md#workload-service-accounts).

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

On a service's **Overview** tab, **Stage a revision** lets you create a 0%-traffic candidate revision using **Stage from Git** or **Stage image**. **Stage image** takes the same image forms as the Deploy flow ([Choosing the image](#choosing-the-image)). This requires `run.services.update`.

You control live traffic from the service's **Overview** and **Deployments** tabs (requires `run.services.update`):

- **Edit traffic split** (**Overview → Traffic routing**): assign integer percentages totalling `100%` across up to 10 ready revisions, then choose **Apply traffic split**. Existing revision tags on GCP are preserved.
- **Promote to 100%** or **Send 100% here** (**Deployments** tab): send 100% of traffic to a ready revision.
- **Restore previous split** (**Overview → Traffic routing**) or **Restore deployment baseline** (**Deployments** tab): roll traffic back to the previous pinned allocation or to the routing saved before a deployment.

Rolling back traffic pauses automatic promotion for future deployments until you choose **Resume auto-promotion**. It does not reverse database schema migrations. After any traffic change, the Deployments tab marks as active the deployment whose revision serves the most traffic, and when an older revision serves, the **Runtime configuration** panel lists what each serving revision runs next to the image of the newest revision.

If Soldeck stops in the middle of a rollback, or the background job of a change to resources dies, the record stays as it was until the worker notices: it checks every minute and then marks the rollback failed (with "Verify active Cloud Run traffic in GCP before retrying") or the change failed (a change that was being applied needs recovery instead), each with an Activity entry. Opening a page or the API only shows the record; the next change you make to that environment also notices.

On a Protected environment, traffic changes wait for you to type the environment name and choose **Confirm traffic change** (or **Cancel traffic request**).

On an external service (found in the project and not created by Soldeck, labelled Existing in GCP), Soldeck defaults to **Asks first** before traffic or domain changes. You can switch between **Change without asking** and **Ask before each change**.

## Image cleanup

A deploy from GitHub stores the image it builds in the Artifact Registry repository `soldeck` of the project's region, one package per service or job (`REGION-docker.pkg.dev/PROJECT/soldeck/NAME`). Cloud Run keeps every revision of a service, and each revision holds on to its image. Image cleanup keeps both from growing forever:

- It keeps the newest ready revisions and the newest images of each service, and the newest images of each job: 10 of each by default. A revision that never became ready does not count.
- When you apply it, it deletes older revisions of the environment's own services that have no traffic and no traffic tag. Rollback then reaches only the newest ready revisions (10 by default).
- It keeps every image a Cloud Run revision or job of the project uses, in any region, however old, and every image a waiting or active Soldeck deploy names, in any project that uses this repository. A job that names its image by a tag keeps every image of its package, because the tag may have moved since Cloud Run resolved it.
- It keeps the images a multi-platform image lists (one per platform) for as long as it keeps the multi-platform image.
- It deletes the other images once they are older than 30 days by default. Artifact Registry does the deleting, in the background, about once a day.

Change the numbers in the environment's **Settings → Image cleanup** (1 to 100, and 1 to 3650 days). Environments in the same project and region share the repository; it follows the most careful choice among them (the highest number, the most days). **Dry run** makes Artifact Registry only write what it would delete to the project's Data Access audit logs, which must be turned on for Artifact Registry to see them. In a dry run no revision is deleted either; the preview only lists them. The dry run is one switch for the whole repository. When the repository has cleanup rules of your own, applying leaves the dry run as it is, so your rules do not start deleting because of Soldeck; the preview says so. Change it in the Cloud Console if you want to.

Saving the numbers changes nothing in Google Cloud. Below them, the preview shows the rules the repository has now and the ones it will have, any other cleanup rules on the repository (they stay as they are), the old revisions that applying deletes, and which images would be deleted on Artifact Registry's next run, with their size. **Apply image cleanup** applies exactly that preview; a Protected environment also asks you to type its name. If the repository, its images, or the traffic of a service changed in between, Soldeck asks you to look at the new preview first. The apply runs in the background, so you can leave the page. One apply deletes at most 50 revisions, the oldest first; the preview says how many are left for the next apply. Activity records the request, each deleted revision and the outcome. When environments share the repository, every one of them sees the apply in Activity. If you change the numbers but do not apply them, the page says that the repository still uses the numbers applied before.

Which revisions are deleted. A revision is deleted only when all of these hold:

- It belongs to a service Soldeck manages in the environment you apply from. Services of other environments that share the repository keep their revisions, and so do adopted services and services released from Soldeck.
- It is older than the newest ready revisions of its service, by creation time.
- It is neither the service's latest created nor its latest ready revision.
- No traffic entry names it, whatever the percent or tag, in the traffic you set or in what Cloud Run reports as serving.
- No deploy, rollback, traffic change or change to resources that is waiting, approved or running names it, and it is not a service's active deploy.
- Soldeck read every service, revision and job of the project in full.

Right before each delete, Soldeck reads its own pending work again and keeps a revision that work now names, then reads the service again and stops if its traffic, its tags or its latest revisions changed since the preview. The delete follows that read at once. Cloud Run does not check an etag on a revision delete, so that read, and Cloud Run's own refusal to delete the latest created revision or one that is serving, are the guard. If Cloud Run refuses a delete, Soldeck keeps the revision and says so in Activity. The images those revisions held then count as unused and follow the image rules above. Jobs keep their executions: an execution does not hold an image, the job's current template does, and that image is always kept.

A repository that existed before image cleanup keeps every image and revision until you apply its preview. A repository the first deploy from GitHub creates gets the image rules right away; they delete nothing in its first 30 days. Revisions are deleted only when you apply a preview.

How Soldeck makes sure an image in use is not deleted: Artifact Registry's rules cannot see Cloud Run. So the delete rule only matches images that carry Soldeck's mark, a tag `soldeck-unused-<digest>`. Soldeck sets the mark only after it read every revision and job of the project and found none that uses the image, the image is old enough, and it is not among the newest of its service. If any of those reads fails, it marks nothing. Cloud Run answers some regions with "Permission denied on 'locations/REGION' (or it may not exist)" and the reason LOCATION_POLICY_VIOLATED. It does so for regions Google has not opened to the project (such as me-central2 in most projects), and for regions an organisation policy on resource locations closes. Soldeck reads the location policy that applies to the project, at most once per preview and once per apply (the apply uses the answer read when you chose Apply). With none, those regions hold nothing of the project; they are skipped, and the preview names them. With one, or when Soldeck cannot read it, such a region may still hold a service made before the policy, so it counts as a failed read and nothing is marked. A region that answers 429, 5xx or not at all is a failed read too. An apply whose reads were incomplete is recorded in Activity as **Partial**, with the problems named. A preview reads the regions in parallel and can still take up to a minute; the page shows how long it has been reading. Before Soldeck deploys an image it removes the image's mark (every tag starting with `soldeck-unused-`, because the rule matches that prefix) and says so in the deploy log; it does not deploy when it cannot. A repository without Soldeck's delete rule has no marks to remove, so this step then needs no permission on tags. After each deploy, also one that failed, and every hour while someone is signed in to Soldeck, it checks the repository again and removes the mark of any image a revision now uses. The decision record has the details and the limits: [ADR 0012](adr/0012-image-cleanup-keeps-what-revisions-use.md). In short, Soldeck cannot see images used by other projects, GKE or Cloud Run worker pools. A revision someone creates outside Soldeck from an image that Soldeck already marked can lose that image if Artifact Registry's daily run comes before Soldeck's next check, which is likely when Soldeck is not running.

Applying needs `artifactregistry.repositories.update` and `artifactregistry.tags.create` and `artifactregistry.tags.delete` on the repository (for example `roles/artifactregistry.repoAdmin`), permission to list Cloud Run services, revisions and jobs (`roles/run.viewer`), and `run.revisions.delete` to delete old revisions (for example `roles/run.developer`).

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
- **Deleting**: open **Settings** and choose **Delete service…** (also available in the menu; requires `run.services.delete`). Soldeck plans and destroys the Cloud Run service and all of its revisions through OpenTofu. On a Protected environment, it waits for typed approval in **Activity**. An adopted service has no delete action in Soldeck. For an external service, choose **Delete service…** in the menu or on **Settings** (see [Existing resources](existing-resources.md)).
