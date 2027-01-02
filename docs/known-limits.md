# Known limits: what Soldeck does not do

Check what Soldeck does not do today, so you can decide whether it fits before you rely on it. The last section lists planned work.

> **In short**
> - Soldeck works only with Google Cloud and manages a small set of serverless and storage resources, for one person.
> - It runs locally from a clone of the repository, with no hosted version and no team roles. Its automatic backups stay on your computer: copy them elsewhere yourself.
> - You cannot edit the configuration of existing resources Soldeck did not create. Some settings made outside Soldeck are set back by the next change, and the preview names each one first.
> - Prices shown before you create something are approximate list prices bundled with Soldeck. Actual spend is in Google's billing report, linked from Cost & Billing.
> - It must be running, and you must be signed in, for changes, deploys from pushes and other background work.

## Scope

- **Google Cloud only.** Soldeck does not manage other clouds.
- **A short list of resource kinds.** Soldeck creates and changes Cloud Run services, Cloud Run jobs (with an optional schedule), Cloud SQL databases and read replicas, Secret Manager secrets, Cloud Storage buckets, Pub/Sub topics (with push and pull subscriptions) and Cloud Monitoring alerts (with uptime checks and email channels). It also creates the service accounts, private network and private DNS zone those resources need, one HTTPS load balancer per environment when a service there has a domain, and one Cloud Armor security policy per service with domain firewall rules. A deploy from GitHub creates an image repository and builds. A direct domain mapping creates a domain mapping, and the **Access & setup** tab can create a service account. It creates no virtual machines, no Kubernetes clusters, no other load balancers, and no queues (Cloud Tasks).
- **Other resources are read-only.** The [project map](project-map.md) shows networks, load balancers, virtual machines, GKE clusters and DNS, but you cannot change them in Soldeck.
- **The settings of existing resources cannot be edited.** Soldeck lists external resources (ones found in your project that Soldeck did not create). It can run day-to-day actions on them, such as moving traffic, running a job, adding a secret version or taking a database backup. It can also delete them after you confirm. It does not edit their configuration, such as CPU, memory or size. See [Existing resources](existing-resources.md).
- **Cloud Scheduler jobs you made elsewhere** can be listed and deleted, not created or changed. A schedule that belongs to a job is part of that job.
- **One person.** Each install has one signed-in Google account at a time. There are no teams, no roles inside Soldeck and no approvals by a second person.

## Services, jobs, databases and buckets

- **Some service settings made outside Soldeck are not kept.** Environment variables set in the Google Cloud console are kept. Extra containers (sidecars), volumes, a VPC connector, a liveness probe and revision labels added there are removed by the next change Soldeck applies to the environment. Other settings, shown or not (scaling, memory, the runtime service account, CPU allocation), are set back to the value saved in Soldeck. The preview names each one, and such a change waits for your approval. See [Changes made outside Soldeck](service-operations.md#changes-made-outside-soldeck).
- **Some job, database and bucket settings made outside Soldeck are set back.** Environment variables added to a job, database flags added to a database or read replica, and lifecycle rules added to a bucket in the Google Cloud console are kept (see [Jobs](jobs-and-schedules.md#changes-made-outside-soldeck), [Databases](databases.md#changes-made-outside-soldeck), [Buckets](buckets.md#changes-made-outside-soldeck)), except a lifecycle rule whose only condition is zero when a change writes that bucket's rules: the preview says it is removed. Other settings changed there, such as a maintenance window, a network setting, a CORS rule or a retention policy, are set back by the next change to the environment. The preview names each one first, and the change waits for your approval.
- **After an upgrade of the Google provider, a setting may be named once.** A setting the new provider version reads for the first time can look changed outside Soldeck in the first preview after the upgrade.
- **Only services Soldeck created in the same environment can be allowed to call a service.** A job, an existing (adopted) service, or a service in another environment cannot be chosen; grant them the Cloud Run invoker role in Google Cloud yourself. An **Internal** service can take callers from the same environment (Soldeck connects each caller to the environment's private network and creates a private Cloud DNS zone for `run.app`), while a service set to **Only answer on these domains** cannot.
- **A service is copied only between environments of one Google Cloud project.** [Copy to another environment](services.md#copy-a-service-to-another-environment) refuses an environment in another project: Cloud Run there could not read the image. The copy is made once; the two services are not kept the same afterwards.
- **Sizes are presets.** A service or job gets 1, 2, 4 or 8 CPUs and 512Mi, 1Gi, 2Gi, 4Gi, 8Gi, 16Gi or 32Gi of memory. Each CPU count allows a range of memory sizes: 1 CPU up to 2Gi, 2 CPUs up to 8Gi, 4 CPUs from 2Gi to 16Gi, and 8 CPUs from 4Gi to 32Gi.
- **PostgreSQL and MySQL only.** Databases are Cloud SQL for PostgreSQL (versions 13 to 18) or MySQL (versions 8.0 and 8.4). MySQL 5.7 and SQL Server are not offered. A database keeps the engine it was created with: create a new database to switch engines. Slow query logging, statement tracking and custom memory flags (`work_mem`, `maintenance_work_mem`) are PostgreSQL only; MySQL databases do not have them in Soldeck (flags added in Google Cloud are kept).
- **Five database sizes.** `micro`, `small`, `medium`, `large` and `xlarge`. Read replicas are `small`, `medium`, `large` or `xlarge`.
- **Managed databases have no public IP address.** Cloud SQL instances and read replicas Soldeck creates use private IP only (`ipv4_enabled = false`), so you cannot connect with `psql` or `mysql` or run migrations directly from your laptop. Services and jobs bound to the database in the same environment connect over its private VPC (use a bound Cloud Run job under **Connections → Migration jobs** to run migrations), you can import or export through a Cloud Storage bucket, and `cloud-sql-proxy --private-ip` works from a machine with VPC reachability (such as a VM in that VPC, VPN or Interconnect). See [Databases](databases.md#connect-a-service-or-job).
- **Each environment's private network uses a fixed `10.8.0.0/24` range.** Soldeck creates its own VPC per environment when a database is present or when an Internal service has callers, and does not support attaching to an existing or shared VPC. Once created, the VPC and its subnet stay (at no cost) until the environment is torn down, also when the last database or caller goes. Because the subnet is always `10.8.0.0/24`, it cannot be peered with another VPC whose address range overlaps, and Cloud Run Direct VPC egress draws IP addresses from that `/24` range for every running instance attached to the network, so an environment with many concurrent instances on the private network can run out of subnet addresses.
- **Secrets use automatic replication, and there are no customer-managed encryption keys.** Secret Manager secrets created by Soldeck use Google's automatic replication (no regional replication choice), and Soldeck does not configure customer-managed encryption keys (CMEK) on secrets, databases, buckets or topics.
- **No maintenance window setting for databases.** Soldeck does not offer a maintenance window control for Cloud SQL instances, and a maintenance window set in the Google Cloud console is reset by the next change to the environment.
- **No free-text log search, and 24 hours of service logs.** A service's **Logs & Metrics** tab filters by revision, severity and time window (15 minutes to 24 hours), and job execution logs go back 7 days with a severity filter. There is no free-text search in Soldeck; open Cloud Logging in the Google Cloud console to search log text or read older logs.
- **Three storage classes for buckets.** Standard, Nearline and Archive.
- **A database created before Soldeck set a storage growth limit by default has none.** Soldeck keeps it that way until you set one; each change preview and the database page say so. New databases get a limit of twice their size, at least 100 GB. When the disk reaches the limit it stops growing, and a database whose disk is full can go offline. See [Databases](databases.md#storage-growth-limit).

### Images

| Limit | Details |
|---|---|
| Registries | Artifact Registry (any region, any project your account can read), and public images from Docker Hub, ghcr.io and quay.io. Other registries (gcr.io and others) and private images are refused; copy such an image into Artifact Registry to deploy it. See [Choose an image to deploy](images-and-registries.md). |
| ghcr.io and quay.io | Pulled through a small Artifact Registry repository in your project (`soldeck-ghcr`, `soldeck-quay`). Soldeck asks before creating it, once per region; it costs storage beyond the free 0.5 GB a month. See [ADR 0020](adr/0020-pull-public-registries-through-a-remote-repository.md). |
| Tags | A tag is looked up when you deploy, and the digest it names then is what runs. A tag that moves later changes nothing until you deploy it again. See [ADR 0019](adr/0019-deploy-images-by-tag-pinned-to-a-digest.md). |
| Docker Hub | Docker Hub limits how often a computer may ask without an account; when it says to wait, Soldeck says so. |

### Image cleanup

Image cleanup sees only Cloud Run in the same project. How it works: [Keep old images and revisions from piling up](image-cleanup.md).

| Limit | Details |
|---|---|
| What it keeps | The newest images of each service or job (10 by default) and every image a Cloud Run revision or job of the project uses. It deletes the other images in the `soldeck` repository once they are old enough (30 days by default). |
| What it cannot see | Images used by other projects, by GKE or by Cloud Run worker pools. |
| Revisions | Applying also deletes old revisions of the environment's own services that have no traffic and no tag, at most 50 per apply. Rollback then reaches only the newest ready revisions (10 by default). |
| Your own rules | When the repository has cleanup rules of your own, applying leaves its dry run as it is. |
| Previews | A preview reads every Cloud Run region of the project and can take up to a minute. When an organisation policy limits the project's locations, image cleanup marks nothing, because a region the policy closes may still hold an older service. |
| A revision made outside Soldeck | One created from an image Soldeck had already marked as unused can lose its image if Artifact Registry's daily run comes before Soldeck's next check (every hour while someone is signed in, and after each deploy). |
| Existing repositories | A repository that existed before image cleanup keeps every image and revision until you apply its preview. |

## Running it

- **The first start after installing or updating builds the web app.** That takes one to three minutes, once. `pnpm start` builds again whenever a file the web app is made from changed, so an edit in the folder costs a build at the next start; `pnpm dev` is the way to work on Soldeck itself. A build that fails stops the start.
- **Node.js 22 and 24 only.** The supported versions are 22.13 or later in the Node 22 line, and Node 24. The setup check fails on any other version, Node 23, 25 and 26 included.
- **One `pnpm start` per folder while files change.** Two `pnpm start` from the same folder on two ports work. But when the files changed in between, the second one has to build, and it refuses while the first one still runs, because the build would replace the files the first one serves: stop the first one, then start again. A `pnpm build` by hand is not held back this way; do not run one while Soldeck runs from the same folder.
- **Updating from the app needs a clean official clone started with `pnpm start`.** The **Update** button under **Soldeck settings → Updates** is unavailable for `pnpm dev`, modified tracked files, branches with local commits not in a release, forks, downloaded source archives, and releases that require a manual upgrade. If an update fails after upgrading the database schema, Soldeck does not restore the database automatically; it shows the pre-update backup and restore commands instead. See [Update from the app](upgrading.md#update-from-the-app).
- **No container image of Soldeck.** You run it from a clone of the repository. Only the optional webhook receiver has a Dockerfile.
- **Only user sign-in files and service account keys are supported.** Soldeck accepts Google credential files of type `authorized_user` (from `gcloud` sign-in) and `service_account` (plus the metadata server on a Google Cloud VM). Credential files of type `impersonated_service_account` and `external_account` (workload identity federation) are refused. See [Google sign-in settings](settings.md#google-sign-in).
- **OpenTofu reaches the records bucket with your sign-in file's quota project.** gcloud writes a `quota_project_id` into its application sign-in file. Soldeck's own Google calls and the Google provider do not send it, but OpenTofu sends it with every read and write of a project's records bucket. If your account may not use that project for quota, or the project is gone, changes fail at the records bucket. The message names the quota project and the `quota_project_id` setting of your sign-in file. `gcloud auth application-default set-quota-project <project>` picks another one.
- **A worker stopped in the middle of an OpenTofu command can leave the lock on the records.** The next worker of the same install on the same computer removes it by itself once it can prove that nothing of that command still runs. How to release it otherwise: [Fix OpenTofu problems](fix-opentofu.md#opentofus-lock-on-the-records-is-held).

  | Case | What happens |
  |---|---|
  | The computer was started again (a new boot ID), or neither the worker nor its OpenTofu runs | The lock is removed by itself. |
  | The OpenTofu that worker started still runs (up to its 90-minute limit) | The lock stays. The change or teardown offers **Release the lock and check again**. |
  | The worker ran on another computer or in another install | The lock stays, with the same button. |
  | Windows reports no new boot ID after a start from Fast Startup | The lock stays, with the same button. |
  | A stopped preview or "This is mine" claim | There is no such button: release the lock by hand. |

- **A resource Google made that OpenTofu lost is taken in only with proof, and only for eleven resource kinds.** After an apply that failed or timed out, Soldeck checks Cloud SQL instances, Cloud Storage buckets, Cloud Run services, Cloud Run jobs, Secret Manager secrets, global IP addresses, VPC networks and VPC subnets, taking one into the records only when its labels and creation time prove the apply made it. The check also knows Pub/Sub topics, Cloud Scheduler jobs and service accounts, which have no creation time in Google and are never taken over automatically (they block the retry with "already exists" until you delete them in Google Cloud). Other kinds (such as load balancer parts, firewall policies, DNS zones and alerts) are not covered. The time check trusts this computer's clock and the database's to within the apply's own length. See [Resources Google made that OpenTofu did not record](internals.md#resources-google-made-that-opentofu-did-not-record).
- **The first change downloads the Google provider (about 38 MB).** Each preview and each apply sets OpenTofu up in a new, empty directory; later changes reuse the copy in `.local/opentofu-providers` and need no network connection for it, so this takes under a second. See [The Google provider and its cache](internals.md#the-google-provider-and-its-cache).
- **Soldeck must be running.** Changes, deploys from pushes and other background work run only while the web app and worker are running on your computer. You must also be signed in.
- **Keep your computer awake during changes and teardowns.** While OpenTofu applies a change or tears down an environment, the worker renews a 5-minute lease on the run. If your computer sleeps for more than about 5 minutes, renewal fails when it wakes, Soldeck stops OpenTofu, and the run needs recovery (**Needs your decision** with **Check again and continue** or **Discard this change and start over** for a change; **Teardown recovery required** with **Check again and continue** or **Prepare teardown again** for a teardown). See [Fix a change that waits or failed](fix-changes.md#a-change-that-stopped-in-the-middle).

## Your data

- **The local database is the record of what belongs to what.** Soldeck's PostgreSQL database holds your projects, environments, resources and history. If you lose it, your Google Cloud resources keep running, but a new install does not treat them as its own.
- **Automatic backups are local.** Soldeck backs its database up once a day while the worker runs, and before a schema upgrade, into `backups/` in the Soldeck folder. A lost or broken disk takes those backups with it: copy them somewhere else yourself. See [Backup and restore](backup-and-restore.md).
- **No restore command.** The backup command prints the steps to restore by hand.
- **A restored or copied database counts as a copy.** After a restore, you confirm that this install replaces the original. See [After a restore or copy: one question](copied-database.md#after-a-restore-or-copy-one-question).
- **Claiming resources of a lost install one by one works for Cloud Run services only.** Databases, buckets, secrets, jobs, Pub/Sub topics and alerts come back with their whole environment through **Rebuild this environment here**, which needs the environment's records copy. See [Rebuild an environment from its records copy](rebuild-from-records.md).

## Cost

- **Prices before you create something are approximate.** The forms, the blueprint launch and the change preview show about what a month costs, from Google's list prices for the project's region on the date shown. They leave out requests, network traffic, storage and backups as they are used, taxes, free allowances and discounts, and they do not know about prices your billing account negotiated. A region Soldeck has no prices for shows no figure. See [Billing and cost](billing-and-cost.md#approximate-cost-before-you-create-something).
- **The cost scan counts only databases and always-on minimum instances.** **Run cost scan** prices databases and warm minimum instances from the bundled list prices; it does not count load balancers, firewall rules, DNS zones or usage-based resources. See [Billing and cost](billing-and-cost.md).
- **Soldeck shows estimates, not your bill.** Actual spend is in Google's billing report, linked from **Cost & Billing**.
- **Budget alerts do not cap spending.** Soldeck can create, edit and delete monthly budget alerts with a set amount for a single project (up to 5 per project). Budgets covering multiple projects, the whole billing account, custom periods, last-period spend or extra filters stay read-only and are changed in Google Cloud. Alerts only email you; Google stops nothing when a budget is passed.

## Changes

- **Turning reviewing off skips approval.** A Standard environment with **Review changes to resources before they are applied** off applies each change as soon as its preview is ready, unless the change would undo something changed outside Soldeck. While preparing that preview, Soldeck turns on the APIs the change needs and, on a project's first change, creates the records bucket. Environments that review changes, and Protected ones, change nothing before you approve.
- **Operations wait only in Protected environments.** Deploys, rollbacks, traffic moves and other Operations show what they do before you send them, so the review setting does not hold them a second time. An automatic deploy after a GitHub push moves traffic only while the service's auto-promotion is on; pause it on the service page to keep new revisions at 0% until you promote them.
- **A settings change moves traffic like a deploy.** Once a service's new revision is ready, it gets the traffic of the revisions that run the same image. Pause auto-promotion to keep the traffic where it is. The exceptions (an image by tag, more than 10 traffic entries, a service that follows the latest revision) are in [Settings changes and traffic](service-operations.md#settings-changes-and-traffic).
- **A failed new revision ends the change as failed with its settings applied.** Traffic stays on the earlier revisions, which keep the earlier settings. Applying the same settings again makes no new revision; correct the settings or deploy again.
- **One change at a time.** Each environment runs one change to resources at a time, and the single background worker runs structural changes across every project one at a time, so a long change in one project delays queued changes in other projects until it finishes. Any request that touches a project also waits for a running change there.
- **Access shows direct project bindings only.** Soldeck does not evaluate roles inherited from a folder or organisation, or group membership. Bindings with a condition are read-only. See [Access](access.md).
- **Turning off an API never turns off the APIs that depend on it.** Disable those first. See [APIs](apis.md).

## Local access

The full threat model is in [Security: who can reach Soldeck](security-access.md#who-can-reach-soldeck); the steps are in [Sign in, and link your browser to Soldeck](signing-in.md).

- **No password, one access key.** Soldeck has no login of its own. Every request must carry an access key that only your user account on this computer can read; a browser gets it once, through a one-time link that `pnpm start` opens the first time and prints every time. It keeps out other users of the computer, not software running as you.
- **The key is a cookie for `127.0.0.1`, whatever the port.** A web server that another user or program runs on a local port receives the key if you open its address in the same browser. On Linux Soldeck refuses connections from programs of other non-root operating-system users (user id 0, such as WSL2 localhost forwarding, falls back to the access key), so such a server of another user cannot use the key. On Windows, on non-root macOS, and for a program of your own user on every system, it can then act as you against Soldeck. That includes Soldeck's own port while Soldeck is stopped. Do not open local addresses you did not start yourself in the browser you use for Soldeck; `pnpm access-link --reset` replaces the key.
- **Run Soldeck as your own user.** Where the system says who holds a connection (Linux, and macOS with the rights to see it), a browser of another operating-system user is refused, even with the key.
- **Every browser is linked once.** Another browser, another profile, a private window, or `localhost` when you linked `127.0.0.1`, needs its own link: paste one from the terminal into the page. The **Link this browser** button opens only the default browser of the user account that runs Soldeck.
- **Opening a browser needs a desktop.** Over SSH, in CI, on Linux without a display, or when Soldeck runs as another user than the one at the screen, use the paste field. A snap or flatpak browser may not read Soldeck's private file; the link from the terminal works.
- **`pnpm start`, `pnpm doctor` and a running Soldeck must be the same version.** After an update, a Soldeck still running from before is reported as another program on the port until you restart it.
- **This computer only.** The web server listens on `127.0.0.1` and accepts only `127.0.0.1`, `localhost` and `[::1]` as host names, written exactly so. There is no supported way to reach it from another machine.
- **Hiding values on screen is not protection.** The page still loads blurred values.

## More than one Google account on the same computer

Each account sees only the projects it can reach. The rules are in [Security: what another account sees](security-access.md#what-another-google-account-sees-on-the-same-computer).

- **Hiding projects is not a security boundary.** All accounts share one local database.
- **A hidden project can give a little away.** A name taken in a project you cannot see is refused with "already exists", without saying where. A guessed project ID of a stored project, or a Soldeck id you already hold, can be confirmed as existing, and nothing else. The five known cases are listed in [What a hidden project can still give away](security-access.md#what-a-hidden-project-can-still-give-away).
- **A link to something deleted answers "Not found" only when it is the thing the page is about.** A page filtered to something deleted, for example Activity for an Environment that no longer exists, opens with an empty list or its default view.
- **A dependency Soldeck cannot match is shown as "Scope unread".** For an account that cannot reach every stored project, a secret or database an existing service refers to by project number, or in a project Soldeck does not store, shows that way, also when Google found it for the account that made the preview.
- **A deletion in a project you cannot reach can block deleting yours.** Soldeck says so without naming it. Sign in with a Google account that reaches every project of that deletion and finish it there.
- **A GitHub connection belongs to the Google account that made it.** Another account does not see it and connects GitHub itself; services already set up keep deploying. There is no way yet to remove one account's connection in Soldeck. See [Connect a GitHub App](github-app.md#a-github-connection-belongs-to-your-google-account).

## GitHub

- **GitHub only**, through a GitHub App you register yourself. See [Connect a GitHub App](github-app.md).
- **Pushes are found by polling every 5 minutes**, unless you set up the optional webhook receiver.
- **Pushes are deployed only while Soldeck runs and you are signed in.**
- **The repository archive must be 100 MiB or smaller.**
- **A service created from a repository listens on port 8080.**

See [Deploys from GitHub](github-deploys.md).

## Blueprints

- **Starter blueprints install no application.** "Web app with PostgreSQL" and "Scheduled ETL" run a placeholder image until you deploy your own. "n8n automation" and "Self-hosted analytics" deploy the public n8n and Umami images instead.
- **Secrets without a value stay empty until you set one.** A blueprint with a database fills the secrets its database setup makes; `-config` is created empty.
- **Blueprints are PostgreSQL only.** There are no MySQL blueprints (and no WordPress blueprint).

See [Launch a blueprint](blueprints.md).

## Domains on a load balancer

- **One global HTTPS load balancer per environment, with optional domain firewall rules or caching.** No path rules (a domain goes to one service), no wildcard domains, no certificates of your own, no IPv6 address, and no regional or internal load balancer.
- **Domain firewall rules are Standard Cloud Armor only.** Up to 10 rules per service (each matching 1 to 10 IPv4 or IPv6 addresses/ranges, or 1 to 5 countries), a default action (**Allow** or **Block**, needing at least one **Allow** rule when defaulting to **Block**), and an optional per-address rate limit (`10` to `10,000` requests a minute). No preset WAF rule sets, no bot protection, no per-path rules, no preview mode, and no adaptive protection. Rules apply only to requests through your domains (turn on **Only answer on these domains** to close the `run.app` address), and cannot be combined with caching on the same service. An AI agent cannot propose firewall rules.
- **Domain caching (Cloud CDN) is for Public services with domains and no firewall rules.** Two modes (**Files, and what the service marks** with a 1 minute to 24 hour default lifetime, or **Only what the service marks**), with **Clear the cache** to drop every cached copy for the service's domains (Google limits how often you can clear the cache; if it refuses, wait a minute and try again). Cannot be combined with firewall rules on the same service, because Google serves cached copies without checking backend firewall rules. No custom cache keys, no signed URLs, no caching per path, and no serving stale copies while the service is down. An AI agent cannot propose caching.
- **Up to 5 domains per service and 15 per environment.** Google allows 15 certificates on one HTTPS proxy, and Soldeck uses one certificate per domain.
- **Closing the `run.app` address cannot be combined with Services that may call it.** By default the `run.app` address stays reachable alongside your domains. Ticking **Only answer on these domains** closes it to requests from the internet, so callers configured under **Services that may call it** (which call the `run.app` address) cannot be used with it. You also need at least one domain to turn it on.
- **DNS only in Cloud DNS, and only address records.** Soldeck creates the **A** record of a domain when you name a Cloud DNS zone of the same project. It does not create zones, does not check that the zone holds the domain before the change runs, and does not touch DNS hosted elsewhere.
- **The address changes if the last domain goes.** Removing every domain of an environment deletes its load balancer and releases the address.
- **Not for adopted or existing services**, and an AI agent cannot propose a domain.

See [Custom domains](services.md#custom-domains).

## Pub/Sub topics

- **Only topics Soldeck creates.** Topics created outside Soldeck are not listed or adoptable.
- **Fixed delivery settings.** Every push and pull subscription uses a 60-second acknowledgement deadline, 7-day retention, no idle expiration and 10-second to 10-minute retry backoff. There is no dead-letter topic, ordering, filtering, schema, BigQuery subscription or Cloud Storage subscription.
- **Environment workloads only.** Only services and jobs Soldeck created in the same environment can publish, receive pushed messages (services only) or pull messages. Limits: 20 topics per environment, 20 publishers, 5 push targets and 5 pullers per topic.
- **No queues (Cloud Tasks)**, and an AI agent cannot propose a topic.

See [Pub/Sub topics](topics.md).

## Alerts and uptime checks

- **Email only.** Soldeck creates email notification channels in Google Cloud Monitoring (1 to 5 addresses per alert). No SMS, chat or webhook channels.
- **Uptime check address rule.** An uptime check watches the service's `run.app` address by default (custom domains are not checked while `run.app` is open). When **Only answer on these domains** is turned on, it switches to the service's alphabetically first custom domain over HTTPS instead. If you also put **Firewall rules** on those domains, rules that block Google's uptime checkers (Oregon, Virginia and Europe) will make the uptime check fail.
- **Error-rate alerts at low traffic.** A server error-rate alert measures the share of 5xx responses over 5 minutes, so at very low traffic a single failed request can cross the threshold and fire an email.
- **Fixed conditions only.** No custom metric queries, MQL, PromQL or log-based alerts.
- **Services, jobs and databases only.** No alerts on secrets, buckets or topics, and no alerts on external or adopted resources.
- **Only alerts Soldeck created.** Existing Cloud Monitoring alert policies and uptime checks are not listed or adoptable, and an AI agent cannot propose an alert.

See [Alerts and uptime checks](alerts.md).

## AI agents (experimental)

- **Experimental, with three tested tools.** Tested with Claude Code, Codex CLI and Antigravity CLI. Other MCP-over-HTTP clients that send an `Authorization: Bearer` header should work, but are untested.
- **Cloud Run services and APIs only, with a short list of settings.** An agent can propose CPU, memory, 0 to 2 minimum instances, 1 to 10 maximum instances, port, internal or authenticated ingress, and up to 50 plain variables per call. It can propose an image from the project's own Artifact Registry (not pull-through repositories, other projects or public registries) for a new service or an existing one, propose deleting a service, and propose turning on a Google Cloud API.
- **Every proposal waits for you.** An agent cannot deploy, delete or turn anything on itself. It cannot propose a new image or a deletion for an adopted service, cannot propose turning an API off or see which APIs are on, cannot set a service to **Public** (open without sign-in), cannot attach databases, buckets or secrets, and cannot leave proposals for services in Protected environments.
- **Narrow scope.** Rollbacks, databases, buckets, jobs, secrets, IAM access, deleting anything but a service, teardowns, adoption, blueprints, multiple projects per key and remote access are not included.
- **Proposal limits.** At most 5 waiting proposals and 20 proposals per rolling hour per key.
- **Not a wall against local shell agents.** An agent that can run commands on your computer can still run `gcloud` or read Soldeck's own access key, and an agent that can push to a GitHub branch Soldeck deploys automatically can trigger a deploy without a proposal card. Everything an agent reads goes to its AI provider.

See [Connect an AI agent to Soldeck](ai-agents.md).

## Planned

These are intended, with no dates:

- Keeping sidecars, volumes, probes and other service settings made outside Soldeck, and the same for jobs.
- More resource kinds and database settings.

## Related pages

- [Safety and permissions](safety-and-permissions.md): what Soldeck asks before it acts.
- [Security: who can reach Soldeck](security-access.md) and [what Soldeck changes](security-changes.md).
- [Check what your project costs](billing-and-cost.md): what the estimates leave out.
- [Fix a problem](troubleshooting.md): messages and their fixes.
