# Known limits

This page lists what Soldeck does not do today, so you can decide whether it fits before you rely on it. The last section lists planned work.

## In short

- Soldeck works only with Google Cloud and manages a small set of serverless and storage resources for one person at a time.
- It runs locally from a clone of the repository, with no hosted version and no team roles. Its automatic backups stay on your computer.
- You cannot edit the configuration of existing resources Soldeck did not create.
- Prices shown before you create something are approximate list prices bundled with Soldeck, and viewing real spend requires setting up a Cloud Billing export.

## Scope

- **Google Cloud only.** Soldeck does not manage other clouds.
- **A short list of resource kinds.** Soldeck creates and changes Cloud Run services, Cloud Run jobs (with an optional schedule), Cloud SQL databases and read replicas, Secret Manager secrets and Cloud Storage buckets. It also creates the service accounts and private network those resources need. A deploy from GitHub creates an image repository and builds. A custom domain creates a domain mapping, and the **Access & setup** tab can create a service account. It creates no virtual machines, no Kubernetes clusters, no load balancers, and no queues or topics.
- **Other resources are read-only.** The [project map](project-map.md) shows networks, load balancers, virtual machines, GKE clusters and DNS, but you cannot change them in Soldeck.
- **The settings of existing resources cannot be edited.** Soldeck lists external resources (ones found in your project that Soldeck did not create). It can run day-to-day actions on them, such as moving traffic, running a job, adding a secret version or taking a database backup. It can also delete them after you confirm. It does not edit their configuration, such as CPU, memory or size. See [Existing resources](existing-resources.md).
- **Cloud Scheduler jobs you made elsewhere** can be listed and deleted, not created or changed. A schedule that belongs to a job is part of that job.
- **One person.** Each install has one signed-in Google account at a time. There are no teams, no roles inside Soldeck and no approvals by a second person.

## Services, jobs, databases and buckets

- **Some service settings made outside Soldeck are not kept.** Environment variables set in the Google Cloud console are kept. Extra containers (sidecars), volumes, a VPC connector, a liveness probe and revision labels added there are removed by the next change Soldeck applies to the environment; the change preview names each one first. Settings Soldeck shows, such as scaling or memory, are set back to the value saved in Soldeck, and so are settings it does not show, such as the runtime service account or CPU allocation. The preview names each one, and such a change waits for your approval. See [Services](services.md#changes-made-outside-soldeck).
- **Some job, database and bucket settings made outside Soldeck are set back.** Environment variables added to a job, database flags added to a database or read replica, and lifecycle rules added to a bucket in the Google Cloud console are kept (see [Jobs](jobs-and-schedules.md#changes-made-outside-soldeck), [Databases](databases.md#changes-made-outside-soldeck), [Buckets](buckets.md#changes-made-outside-soldeck)), except a lifecycle rule whose only condition is zero when a change writes that bucket's rules: the preview says it is removed. Other settings changed there, such as a maintenance window, a network setting, a CORS rule or a retention policy, are set back by the next change to the environment. The preview names each one first, and the change waits for your approval.
- **After an upgrade of the Google provider, a setting may be named once.** A setting the new provider version reads for the first time can look changed outside Soldeck in the first preview after the upgrade.
- **Only services Soldeck created in the same environment can be allowed to call a service.** A job, an existing (adopted) service, or a service in another environment cannot be chosen; grant them the Cloud Run invoker role in Google Cloud yourself. An Internal service cannot be called this way at all, because Soldeck gives services no route through the project's network.
- **Sizes are presets.** A service or job gets 1 or 2 CPUs and 512Mi, 1Gi, 2Gi or 4Gi of memory. Choosing 4Gi needs 2 CPUs.
- **PostgreSQL only.** Databases are Cloud SQL for PostgreSQL, versions 13 to 18. There is no MySQL and no SQL Server.
- **Three database sizes.** `micro`, `small` and `medium`. Read replicas are `small` or `medium`.
- **Three storage classes for buckets.** Standard, Nearline and Archive.
- **A database created before Soldeck set a storage growth limit by default has none.** Soldeck keeps it that way until you set one; each change preview and the database page say so. New databases get a limit of twice their size, at least 100 GB. When the disk reaches the limit it stops growing, and a database whose disk is full can go offline. See [Databases](databases.md#storage-growth-limit).
- **Images from Artifact Registry, and public images from Docker Hub, ghcr.io and quay.io only.** You can deploy an image by tag or digest from Artifact Registry (any region, any project your account can read), or a public image from Docker Hub, ghcr.io or quay.io. A ghcr.io or quay.io image is pulled through a small Artifact Registry repository in your project (`soldeck-ghcr`, `soldeck-quay`), which Soldeck asks before creating, once per region, and which costs storage beyond the free 0.5 GB a month; see [ADR 0020](adr/0020-pull-public-registries-through-a-remote-repository.md). Other registries (gcr.io and others) and private images are refused; copy such an image into Artifact Registry to deploy it. A tag is looked up when you deploy and the digest it names then is what runs; a tag that moves later changes nothing until you deploy it again. Docker Hub limits how often a computer may ask without an account; when it says to wait, Soldeck says so. See [ADR 0019](adr/0019-deploy-images-by-tag-pinned-to-a-digest.md).
- **Image cleanup sees only Cloud Run in the same project.** A deploy from GitHub stores each image in the `soldeck` Artifact Registry repository. Image cleanup keeps the newest images of each service or job (10 by default) and every image a Cloud Run revision or job of the project uses, and deletes the other images once they are old enough (30 days by default). It cannot see images used by other projects, by GKE or by Cloud Run worker pools. Applying image cleanup also deletes old revisions of the environment's own services that have no traffic and no tag, at most 50 per apply, so rollback reaches only the newest ready revisions (10 by default). When the repository has cleanup rules of your own, applying leaves its dry run as it is. A preview reads every Cloud Run region of the project and can take up to a minute. When an organisation policy limits the project's locations, image cleanup marks nothing, because a region the policy closes may still hold an older service. A revision created outside Soldeck from an image Soldeck had already marked as unused can lose its image if Artifact Registry's daily run comes before Soldeck's next check (every hour while someone is signed in, and after each deploy). A repository that existed before image cleanup keeps every image and revision until you apply its preview. See [Services](services.md#image-cleanup).

## Running it

- **The first start after installing or updating builds the web app.** That takes one to three minutes, once. `pnpm start` builds again whenever a file the web app is made from changed, so an edit in the folder costs a build at the next start; `pnpm dev` is the way to work on Soldeck itself. A build that fails stops the start.
- **Node.js 22 and 24 only.** The supported versions are 22.13 or later in the Node 22 line, and Node 24. The setup check fails on any other version, Node 23, 25 and 26 included.
- **One `pnpm start` per folder while files change.** Two `pnpm start` from the same folder on two ports work. But when the files changed in between, the second one has to build, and it refuses while the first one still runs, because the build would replace the files the first one serves: stop the first one, then start again. A `pnpm build` by hand is not held back this way; do not run one while Soldeck runs from the same folder.
- **No container image of Soldeck.** You run it from a clone of the repository. Only the optional webhook receiver has a Dockerfile.
- **OpenTofu reaches the records bucket with your sign-in file's quota project.** gcloud writes a `quota_project_id` into its application sign-in file. Soldeck's own Google calls and the Google provider do not send it, but OpenTofu sends it with every read and write of a project's records bucket. If your account may not use that project for quota, or the project is gone, changes fail at the records bucket. The message names the quota project and the `quota_project_id` setting of your sign-in file. `gcloud auth application-default set-quota-project <project>` picks another one.
- **A worker stopped in the middle of an OpenTofu command can leave the lock on the records.** The next worker of the same install on the same computer removes it by itself once it can prove that nothing of that command still runs (the computer was started again, by the system's boot ID, or neither the worker nor its OpenTofu runs). The lock stays while the OpenTofu that worker started still runs (up to its 90-minute limit), when the worker ran on another computer or in another install, and when Windows does not report a new boot ID after a start from Fast Startup; then the change or teardown offers **Release the lock and check again**. A stopped preview or "This is mine" claim has no such button: release the lock by hand as [Troubleshooting](troubleshooting.md#opentofus-lock-on-the-records-is-held) says.
- **A resource Google made that OpenTofu lost is taken in only with proof.** After an apply that failed or timed out, Soldeck takes a resource of the same name into the records only when it carries this environment's and this install's labels and Google says it was created during that apply. A service account or Cloud Scheduler job has no creation time, so Soldeck never takes one in: such a leftover blocks the retry with "already exists" until you delete it in Google Cloud. The time check trusts this computer's clock and the database's to within the apply's own length.
- **Every change sets OpenTofu up in a new working directory.** Each preview and each apply runs `tofu init` in a new, empty directory. The Google provider is downloaded only once, into `.local/opentofu-providers`, and later changes link to that copy, so this takes under a second and needs no network connection once the provider is there. The first change on a new install, or after that folder is deleted, downloads it (about 38 MB). See [The Google provider](how-it-works.md#the-google-provider).
- **Soldeck must be running.** Changes, deploys from pushes and other background work run only while the web app and worker are running on your computer. You must also be signed in.

## Your data

- **The local database is the record of what belongs to what.** Soldeck's PostgreSQL database holds your projects, environments, resources and history. If you lose it, your Google Cloud resources keep running, but a new install does not treat them as its own.
- **Automatic backups are local.** Soldeck backs its database up once a day while the worker runs, and before a schema upgrade, into `backups/` in the Soldeck folder. A lost or broken disk takes those backups with it: copy them somewhere else yourself. See [Backup and restore](backup-and-restore.md).
- **No restore command.** The backup command prints the steps to restore by hand.
- **A restored or copied database counts as a copy.** After a restore, you confirm that this install replaces the original. See [Two installs on one project](multiple-installs.md).
- **Claiming resources of a lost install one by one works for Cloud Run services only.** Databases, buckets, secrets and jobs come back with their whole environment through **Rebuild this environment here**, which needs the environment's records copy. See [Rebuilding an environment](rebuild-from-records.md).

## Cost

- **Prices before you create something are approximate.** The forms, the blueprint launch and the change preview show about what a month costs, from Google's list prices for the project's region on the date shown. They leave out requests, network traffic, storage and backups as they are used, taxes, free allowances and discounts, and they do not know about prices your billing account negotiated. A region Soldeck has no prices for shows no figure. See [Billing and cost](billing-and-cost.md#approximate-cost-before-you-create-something).
- **The cost scan counts fixed charges only.** **Run cost scan** prices databases and warm minimum instances from the bundled list prices; what is charged by use gets no amount. See [Billing and cost](billing-and-cost.md).
- **Actual spend needs setup.** You see real charges only after you turn on Cloud Billing export to BigQuery and point Soldeck at the table. The data lags by hours.
- **No budgets and no spending limits.** Soldeck shows existing budgets. It does not create them and stops nothing when one is passed.

## Changes

- **Turning reviewing off skips approval.** A Standard environment with **Review changes to resources before they are applied** off applies each change as soon as its preview is ready, unless the change would undo something changed outside Soldeck. While preparing that preview, Soldeck turns on the APIs the change needs and, on a project's first change, creates the records bucket. Environments that review changes, and Protected ones, change nothing before you approve.
- **Operations wait only in Protected environments.** Deploys, rollbacks, traffic moves and other Operations show what they do before you send them, so the review setting does not hold them a second time. An automatic deploy after a GitHub push moves traffic only while the service's auto-promotion is on; pause it on the service page to keep new revisions at 0% until you promote them.
- **A settings change moves traffic like a deploy.** Once a service's new revision is ready, it gets the traffic of the revisions that run the same image, in an environment without review as soon as the change is applied. Pause auto-promotion to keep the traffic where it is. A service whose traffic follows the latest revision is moved by Cloud Run itself. Traffic stays where it is when the image is a tag rather than a digest, or when the move would need more than 10 traffic entries. A revision that fails once it gets traffic has its traffic put back; for a service that followed the latest revision, that pins it to the revision that served. See [Services](services.md#settings-changes-and-traffic).
- **A failed new revision ends the change as failed with its settings applied.** Traffic stays on the earlier revisions, which keep the earlier settings. Applying the same settings again makes no new revision; correct the settings or deploy again.
- **One change at a time.** Each environment runs one change to resources at a time. Any request that touches a project waits for a running change there.
- **Access shows direct project bindings only.** Soldeck does not evaluate roles inherited from a folder or organisation, or group membership. Bindings with a condition are read-only. See [Access](access.md).
- **Turning off an API never turns off the APIs that depend on it.** Disable those first. See [APIs](apis.md).

## Local access

- **No password, one access key.** Soldeck has no login of its own. A request must carry an access key that only your user account on this computer can read; a browser gets it once, through a one-time link that `pnpm start` opens the first time and prints every time. It keeps out other users of the computer. It does not keep out software running as you.
- **The key is a cookie for `127.0.0.1`, whatever the port.** Browsers send cookies to every port of a host, and the cookie is the key itself. A web server that another user or program of this computer runs on a local port receives the key if you open its address in the same browser, and can then act as you against Soldeck. That includes Soldeck's own port while Soldeck is stopped. This is not closed yet. Do not open local addresses you did not start yourself in the browser you use for Soldeck; `pnpm access-link --reset` replaces the key.
- **Every browser is linked once.** Another browser, a private window, or `localhost` when you linked `127.0.0.1`, needs its own link. The **Link this browser** button opens the link in the default browser of the user account that runs Soldeck, at `127.0.0.1`. For any other browser, another profile, a private window or the name `localhost`, paste a link from the terminal into the page.
- **A one-time link is the key for 10 minutes.** Whoever opens it first is linked. On Linux and macOS a link that you click in a terminal is handed to the browser as a program argument, which other users of the computer can read while that program starts. Pasting the link into the page avoids this, and so does the link Soldeck opens by itself: it goes through a private file.
- **Opening a browser needs a desktop.** Over SSH, in CI or on a Linux system without a display, Soldeck opens nothing and the page offers only the field. When Soldeck runs under another user account than the one at the screen, the tab opens for that account, where you may not see it: use the field. A browser installed as a snap or flatpak may not be able to read Soldeck's private file; it then shows an error instead of Soldeck, and the link from the terminal works.
- **`pnpm start`, `pnpm doctor` and a running Soldeck must be the same version.** They recognise each other by a proof that names the connection. After an update, a Soldeck that is still running from before is reported as another program on the port until you restart it.
- **This computer only.** The web server listens on `127.0.0.1` and accepts only `127.0.0.1`, `localhost` and `[::1]` as host names, written exactly so. There is no hosted version and no supported way to reach it from another machine.
- **Hiding values on screen is not protection.** The page still loads blurred values.

See [Signing in](signing-in.md).

## More than one Google account on the same computer

- **Hiding projects is not a security boundary.** Each account sees only the projects it can reach, but all accounts share one local database. See [SECURITY.md](../SECURITY.md#what-another-google-account-sees-on-the-same-computer).
- **Names are unique across accounts.** A grouping name is unique in the whole install, and an Environment name within its grouping. A name taken by something in a project you cannot see is refused with "already exists", without saying where.
- **A guessed project ID can be confirmed.** A request that names the Google Cloud project ID of a stored project you cannot reach answers `404 Not found.`; an ID Soldeck never stored does not. Soldeck's own ids cannot be guessed.
- **A hidden id you already hold can be confirmed.** Where an id addresses something (in the path, or as the thing a request acts on) or filters a list, an id in a project you cannot reach is answered exactly like an id that does not exist. Placed anywhere else in a request, such as a free-text field, a field Soldeck does not know, or a body that is not JSON, a hidden id is refused and an unknown id is not. This tells somebody who already holds the id that it still exists, and nothing else. See [SECURITY.md](../SECURITY.md#what-another-google-account-sees-on-the-same-computer).
- **A link to something deleted answers "Not found" only when it is the thing the page is about.** A page that is filtered to something deleted, for example Activity for an Environment that no longer exists, opens with an empty list or its default view.
- **A dependency in a project Soldeck cannot match is shown as "unread".** When an account that cannot reach every stored project looks at what an existing service refers to, a secret or database named by project number, or in a project Soldeck does not store, is shown as "Scope unread", also when Google found it for the account that made the preview.
- **A deletion in a project you cannot reach can block deleting yours.** Soldeck says so without naming it. Sign in with a Google account that reaches every project of that deletion and finish it there.
- **A GitHub connection belongs to the Google account that made it.** Another Google account on the same install does not see it and connects GitHub itself. Services that are already set up keep deploying; only an account with its own connection changes their Git source. There is no way yet to remove one account's connection in Soldeck. See [Connect a GitHub App](github-app.md#a-github-connection-belongs-to-your-google-account).

## GitHub

- **GitHub only**, through a GitHub App you register yourself. See [Connect a GitHub App](github-app.md).
- **Pushes are found by polling every 5 minutes**, unless you set up the optional webhook receiver.
- **Pushes are deployed only while Soldeck runs and you are signed in.**
- **The repository archive must be 100 MiB or smaller.**
- **A service created from a repository listens on port 8080.**

See [Deploys from GitHub](github-deploys.md).

## Blueprints

- **Infrastructure only.** No application is installed. Services run a placeholder image and secrets stay empty until you act.
- **No WordPress blueprint.** WordPress needs MySQL or MariaDB; Soldeck creates PostgreSQL only.
- **No queue or topic** in "API with async worker" and "Webhook receiver".

See [Blueprints](blueprints.md).

## Planned

These are intended, with no dates:

- Keeping sidecars, volumes, probes and other service settings made outside Soldeck, and the same for jobs.
- More resource kinds and sizes.
