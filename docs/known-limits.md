# Known limits

This page lists what Soldeck does not do today, so you can decide whether it fits before you rely on it. The last section lists planned work.

## In short

- Soldeck works only with Google Cloud and manages a small set of serverless and storage resources for one person at a time.
- It runs locally as a development server, with no hosted version, no team roles and no automatic backups.
- You cannot edit the configuration of existing resources Soldeck did not create, and services do not have plain environment variables.
- Forms do not show prices beforehand, and viewing real spend requires setting up a Cloud Billing export.

## Scope

- **Google Cloud only.** Soldeck does not manage other clouds.
- **A short list of resource kinds.** Soldeck creates and changes Cloud Run services, Cloud Run jobs (with an optional schedule), Cloud SQL databases and read replicas, Secret Manager secrets and Cloud Storage buckets. It also creates the service accounts and private network those resources need. A deploy from GitHub creates an image repository and builds. A custom domain creates a domain mapping, and the **Access & setup** tab can create a service account. It creates no virtual machines, no Kubernetes clusters, no load balancers, and no queues or topics.
- **Other resources are read-only.** The [project map](project-map.md) shows networks, load balancers, virtual machines, GKE clusters and DNS, but you cannot change them in Soldeck.
- **The settings of existing resources cannot be edited.** Soldeck lists external resources (ones found in your project that Soldeck did not create). It can run day-to-day actions on them, such as moving traffic, running a job, adding a secret version or taking a database backup. It can also delete them after you confirm. It does not edit their configuration, such as CPU, memory or size. See [Existing resources](existing-resources.md).
- **Cloud Scheduler jobs you made elsewhere** can be listed and deleted, not created or changed. A schedule that belongs to a job is part of that job.
- **One person.** Each install has one signed-in Google account at a time. There are no teams, no roles inside Soldeck and no approvals by a second person.

## Services, jobs, databases and buckets

- **A service has no plain environment variables.** Configuration reaches a service through secrets and through the databases and buckets connected to it. Any variable you add in the Google Cloud console is outside Soldeck's records, so the next change Soldeck applies to that service can remove it. Jobs do have plain environment variables.
- **Sizes are presets.** A service or job gets 1 or 2 CPUs and 512Mi, 1Gi, 2Gi or 4Gi of memory. Choosing 4Gi needs 2 CPUs.
- **PostgreSQL only.** Databases are Cloud SQL for PostgreSQL, versions 13 to 18. There is no MySQL and no SQL Server.
- **Three database sizes.** `micro`, `small` and `medium`. Read replicas are `small` or `medium`.
- **Three storage classes for buckets.** Standard, Nearline and Archive.
- **Automatic storage growth of a database has no upper limit by default.** You can set a limit in the database settings.

## Running it

- **The web app runs as a development server.** `pnpm start` starts Next.js in development mode. Soldeck refuses to work when started as a production build.
- **Node.js 22 only.** The supported range is 22.13 or later, below 23. The setup check fails on any other version.
- **No container image of Soldeck.** You run it from a clone of the repository. Only the optional webhook receiver has a Dockerfile.
- **OpenTofu reaches the records bucket with your sign-in file's quota project.** gcloud writes a `quota_project_id` into its application sign-in file. Soldeck's own Google calls and the Google provider do not send it, but OpenTofu sends it with every read and write of a project's records bucket. If your account may not use that project for quota, or the project is gone, changes fail at the records bucket with Google's message about the quota project. `gcloud auth application-default set-quota-project <project>` picks another one.
- **Every change sets OpenTofu up from scratch.** Each preview and each apply runs `tofu init` in a new, empty working directory. Because of this, OpenTofu fetches the Google provider each time. This adds time to every change and needs a network connection.
- **Soldeck must be running.** Changes, deploys from pushes and other background work run only while the web app and worker are running on your computer. You must also be signed in.

## Your data

- **The local database is the record of what belongs to what.** Soldeck's PostgreSQL database holds your projects, environments, resources and history. If you lose it, your Google Cloud resources keep running, but a new install does not treat them as its own.
- **No automatic backup.** `pnpm backup` writes a backup when you run it. Nothing runs it for you. See [Backup and restore](backup-and-restore.md).
- **No restore command.** The backup command prints the steps to restore by hand.
- **A restored or copied database counts as a copy.** After a restore, you confirm that this install replaces the original. See [Two installs on one project](multiple-installs.md).
- **Claiming resources of a lost install works for Cloud Run services only.** You cannot claim another install's databases, buckets, secrets or jobs with "This is mine".

## Cost

- **No price before you create something.** Forms for services, databases, replicas and buckets show no cost. Google bills a database while its instance runs.
- **The estimate is rough.** **Run cost scan** uses one fixed figure per kind of resource. It does not use Google's price list or your usage. See [Billing and cost](billing-and-cost.md).
- **Actual spend needs setup.** You see real charges only after you turn on Cloud Billing export to BigQuery and point Soldeck at the table. The data lags by hours.
- **No budgets and no spending limits.** Soldeck shows existing budgets. It does not create them and stops nothing when one is passed.

## Changes

- **Standard environments apply without a review step.** Soldeck applies each change as soon as its preview is ready. Only a Protected environment waits for your approval.
- **A preview already changes two things.** While preparing a preview, Soldeck turns on the APIs the change needs. On a project's first change, it also creates the records bucket. In a Protected environment, this happens before you approve.
- **One change at a time.** Each environment runs one change to resources at a time. Any request that touches a project waits for a running change there.
- **Access shows direct project bindings only.** Soldeck does not evaluate roles inherited from a folder or organisation, or group membership. Bindings with a condition are read-only. See [Access](access.md).
- **Turning off an API never turns off the APIs that depend on it.** Disable those first. See [APIs](apis.md).

## Local access

- **No password, one access key.** Soldeck has no login of its own. A request must carry an access key that only your user account on this computer can read; a browser gets it once, through the link `pnpm start` prints. It keeps out other users of the computer. It does not keep out software running as you.
- **The key is a cookie for `127.0.0.1`, whatever the port.** Browsers send cookies to every port of a host, and the cookie is the key itself. A web server that another user or program of this computer runs on a local port receives the key if you open its address in the same browser, and can then act as you against Soldeck. That includes Soldeck's own port while Soldeck is stopped. This is not closed yet. Do not open local addresses you did not start yourself in the browser you use for Soldeck; `pnpm access-link --reset` replaces the key.
- **Every browser is linked once.** Another browser, a private window, or `localhost` when you linked `127.0.0.1`, needs its own link.
- **This computer only.** The web server listens on `127.0.0.1` and accepts only `127.0.0.1`, `localhost` and `[::1]` as host names, written exactly so. There is no hosted version and no supported way to reach it from another machine.
- **Hiding values on screen is not protection.** The page still loads blurred values.

See [Signing in](signing-in.md).

## More than one Google account on the same computer

- **Hiding projects is not a security boundary.** Each account sees only the projects it can reach, but all accounts share one local database. See [SECURITY.md](../SECURITY.md#what-another-google-account-sees-on-the-same-computer).
- **Names are unique across accounts.** A grouping name is unique in the whole install, and an Environment name within its grouping. A name taken by something in a project you cannot see is refused with "already exists", without saying where.
- **A guessed project ID can be confirmed.** A request that names the Google Cloud project ID of a stored project you cannot reach answers `404 Not found.`; an ID Soldeck never stored does not. Soldeck's own ids cannot be guessed.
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
- **The WordPress starter creates a PostgreSQL database.**
- **No queue or topic** in "API with async worker" and "Webhook receiver".
- **Bucket names are used as shown**, so a common prefix can collide with a bucket that already exists somewhere in Google Cloud.

See [Blueprints](blueprints.md).

## Planned

These are intended, with no dates:

- Plain environment variables on services.
- A production build served by `pnpm start`.
- Automatic backup of the local database.
- Cost estimates before you create billable resources.
- More resource kinds and sizes.
