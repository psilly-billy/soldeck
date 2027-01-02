# Soldeck

Soldeck is a control panel for your own Google Cloud projects, for one person on their own computer. It runs there and acts as your own Google account. From one screen you deploy and look after Cloud Run services and jobs, PostgreSQL and MySQL databases, storage buckets, secrets, Pub/Sub topics and Cloud Monitoring alerts.

![One environment in Soldeck: its services, job, database, bucket and secrets](docs/images/overview.png)

Why it exists, in the author's words: [Why I built Soldeck](https://psilly-billy.github.io/soldeck/blog/why-i-built-soldeck/).

## See it in action

| [![Video: Soldeck explained in one minute](docs/images/video-explainer.jpg)](https://youtu.be/uXe7_5W2K-8) | [![Video: from nothing to a running app](docs/images/video-first-app.jpg)](https://youtu.be/MSU506TBQZo) | [![Video: your AI agent proposes, you decide](docs/images/video-agent.jpg)](https://youtu.be/O4aICmdTB00) |
| :-: | :-: | :-: |
| [What Soldeck is](https://youtu.be/uXe7_5W2K-8) (1 min) | [From nothing to a running app](https://youtu.be/MSU506TBQZo) (1.5 min) | [Your AI agent proposes, you decide](https://youtu.be/O4aICmdTB00) (1.5 min) |

## Is Soldeck for you?

- **Good fit:** one person running Cloud Run services and jobs, PostgreSQL and MySQL on Cloud SQL, buckets, secrets, Pub/Sub topics and Cloud Monitoring alerts in their own Google Cloud, who wants a plain-words preview and an approximate monthly price before every change, with no platform fee and nobody else holding their credentials.
- **Use something else if:**
  - you work in a team (Soldeck has no user accounts, no roles of its own and no second-person approval);
  - anything must deploy while your computer is off (Soldeck runs only on your computer);
  - you want to edit the configuration of existing resources Soldeck did not create (existing resources stay read-only; only Cloud Run services can be taken over);
  - you need compliance controls such as customer-managed encryption keys or regional secret replication (there are no customer-managed keys, and secrets are replicated automatically by Google);
  - you are happy with the Google Cloud console, plain OpenTofu or Terraform, or a hosted platform such as Render or Railway, or need resources outside the list below.
- **Release status:** Soldeck is in public alpha (newest release: [`v0.1.0-alpha.9`](https://github.com/psilly-billy/soldeck/releases)). Read the [known limits](docs/known-limits.md) first.

## What Soldeck manages

Soldeck creates, changes and deletes these, as your Google account:

- Cloud Run services and jobs, with an optional schedule for a job
- Cloud SQL for PostgreSQL and MySQL instances and read replicas, with their users and logical databases
- Cloud Storage buckets
- Secret Manager secrets
- Pub/Sub topics, with publisher grants and push or pull subscriptions
- Cloud Monitoring alerts and uptime checks for services, jobs and databases, emailed by Google
- what those need: a service account for each service and job, the private network and private DNS zone that databases and private service calls use, the image repository and builds for deploys from GitHub, a pull-through repository for images from ghcr.io and quay.io, and for custom domains an HTTPS load balancer (with optional Cloud Armor firewall rules or Cloud CDN caching) or a domain mapping
- in a project: who has which role, service accounts, which APIs are on, and monthly budget alerts; also new projects and their billing link

Soldeck does not manage virtual machines, GKE clusters, load balancers and DNS beyond what a service's own domains need, queues (Cloud Tasks), SQL Server databases, or anything outside Google Cloud. The project map shows networks, load balancers, virtual machines, GKE clusters and DNS, read-only. Resources in your projects that Soldeck did not create are listed: you can run day-to-day actions on them or delete them, but not change their settings. See [Known limits](docs/known-limits.md).

## What it does

Everything in this list works today. Each line links to its guide.

**Projects**

- Lists every Google Cloud project your account can see, and what your account can do in each. [Guide](docs/projects.md)
- Creates a new project and links a billing account to it. [Guide](docs/projects.md#creating-a-project)
- Groups resources into environments. In a new environment, every change to resources shows a preview first and waits until you click **Apply change**. A Protected environment also asks you to type its name. [Guide](docs/safety-and-permissions.md#reviewing-and-approving-changes)
- Draws a map of a project: services, jobs, databases, buckets, networks and how they are connected. [Guide](docs/project-map.md)

![The project map: internet-facing services, a background job, a database, secrets, a bucket and the private network, with the links between them](docs/images/map.png)

**Services and jobs (Cloud Run)**

- Deploys a service (1 to 8 vCPU, up to 32Gi memory) from a container image (Artifact Registry, or a public image from Docker Hub, ghcr.io or quay.io, by tag or digest), or from a GitHub repository that Cloud Build builds for you. [Guide](docs/services.md)
- Deploys again when you push to a branch. [Guide](docs/github-deploys.md)
- Copies a service to another environment of the same application: the same image by digest and the same settings, through that environment's own forms. [Guide](docs/services.md#copy-a-service-to-another-environment)
- Splits traffic between revisions (deployed versions of a service), sends all traffic to one, and rolls back. [Guide](docs/services.md#deploy-history-traffic-and-rollback)
- Lets services call each other in the same environment, including **Internal** services over the environment's private network and private Cloud DNS zone for `run.app`. [Guide](docs/services.md#services-that-may-call-it)
- Gives a service your own domains over HTTPS, through a load balancer Soldeck creates for the environment (any region, with **Only answer on these domains** to close the `run.app` address to the internet), or with Cloud Run's direct domain mapping where Google offers it, with optional Google Cloud Armor firewall rules (allow or block by address range or country, plus per-address rate limiting) or Google Cloud CDN caching (with one-click cache clear). [Domains](docs/services.md#custom-domains) · [Firewall rules](docs/services.md#firewall-rules) · [Caching](docs/services.md#caching)
- Shows logs, requests, error rate and latency for each revision. [Guide](docs/services.md#logs-and-metrics)
- Runs a job (1 to 8 vCPU, up to 32Gi memory) on demand or on a cron schedule (UTC or any IANA time zone), and keeps its run history and logs. [Guide](docs/jobs-and-schedules.md)

![The Deploy page: choose a container image or a GitHub repository, then the service, then review](docs/images/deploy.png)

**Databases (Cloud SQL for PostgreSQL and MySQL)**

- Creates a private PostgreSQL (versions 13 to 18) or MySQL (versions 8.0 and 8.4) instance, with optional high availability and read replicas. [Guide](docs/databases.md)
- Takes backups, restores them, clones an instance (also to a point in time), and imports or exports through a bucket. [Guide](docs/databases.md#backups-restore-clone-and-transfer)
- Manages users and logical databases, and rotates a password. [Guide](docs/databases.md#users-logical-databases-and-password-rotation)
- Starts, stops and restarts an instance, and shows CPU, memory, disk and connections. [Guide](docs/databases.md#metrics-and-logs)

![A database page: instance facts, start, stop and restart, and the services connected to it](docs/images/database.png)

**Buckets, secrets, topics and alerts**

- Creates a bucket with versioning, lifecycle rules and public access prevention. [Guide](docs/buckets.md)
- Creates a secret, sets its value and rotates it. The value goes straight to Secret Manager; Soldeck does not keep it. [Guide](docs/secrets.md)
- Creates a Pub/Sub topic with chosen publishers, HTTPS push delivery to services and pull subscriptions for services and jobs, setting `SOLDECK_TOPIC_<NAME>` and `SOLDECK_SUBSCRIPTION_<NAME>` automatically. [Guide](docs/topics.md)
- Creates Cloud Monitoring alerts and uptime checks watching a service, job or database in the environment, with Google emailing 1 to 5 addresses when a rule fires. [Guide](docs/alerts.md)
- Connects a service or job to a database, bucket or secret. Each service and job runs as its own service account, with access only to what you connected. [Guide](docs/service-operations.md)

**Access, APIs and cost**

- Shows who has access to a project, adds and removes members, grants and revokes roles, and creates service accounts. [Guide](docs/access.md)
- Lists the project's APIs and turns one on or off. [Guide](docs/apis.md)
- Shows the billing link and budgets of a project, a rough monthly estimate, monthly budget alerts you set, edit and delete, and links to Google's billing report for your actual spend. [Guide](docs/billing-and-cost.md)

**What is already in your project**

- Lists the resources Soldeck did not create, without changing them. It can take over a Cloud Run service, rebuild another install's environments from their records copy, and delete a resource after you confirm. [Guide](docs/existing-resources.md)
- Shows changes that were made outside Soldeck. [Guide](docs/existing-resources.md#outside-changes-drift)
- Starts a set of resources from one of four blueprints, for example a web app with PostgreSQL or n8n. A blueprint with a database also creates its database user and fills its secrets. [Guide](docs/blueprints.md)
- Keeps a history of every change under Activity. [Guide](docs/projects.md#activity)

**AI agents (experimental)**

Connect an AI agent running on your computer (tested with Claude Code, Codex CLI and Antigravity CLI) to one project with its own key under **Soldeck settings → AI agents**. The agent can read a reduced view of that project and leave proposals (a new service, new settings or a new image for a service, deleting a service, turning on an API), which change nothing until you review the card and confirm it yourself. [Guide](docs/ai-agents.md)

## Why you might like it

- **It acts as your own Google account.** Soldeck has no service account and no roles of its own. Google Cloud IAM (Google's permission system) decides what is allowed, and Google's audit logs show your account. Soldeck keeps Google access tokens in memory only and never writes them to disk. [More](docs/signing-in.md#how-soldeck-uses-your-google-login)
- **It runs only on your computer, and only for you.** The web app listens on `127.0.0.1`, so another computer cannot connect to it. It refuses requests that another website tries to send to it, and requests from other users of the same computer: your browser is linked to it once, through a link `pnpm start` prints. There is no hosted service. Aside from your own Google Cloud calls (and optional GitHub or public image registries), the only outbound call is an unauthenticated check to GitHub Releases for newer Soldeck versions about once a day (more often after a failed check or when you press **Check now**), sending no version, install id or account data, which can be turned off with `SOLDECK_UPDATE_CHECK=off` ([Security](SECURITY.md#update-check)). [More](docs/signing-in.md#only-this-computer-and-only-you-can-reach-soldeck)
- **It backs up its own records.** Soldeck's local database is the only copy of your projects, environments and history. Soldeck backs it up every day while it runs and before each upgrade of its schema, keeps the last few, and shows the newest on the **System health** page. `pnpm backup` takes one whenever you want. [More](docs/backup-and-restore.md)
- **It updates itself from the app.** When a newer signed release is out, **Soldeck settings → Updates** checks the release's SSH signature, backs up the local database, switches to the new tag, builds it and restarts Soldeck for you. [More](docs/upgrading.md)
- **It warns before a risky change.** Risky actions include granting Owner, making something public, turning off an API in use, deleting a database without a final backup, deleting a bucket that still holds files, or a change that adds more than an amount you set to the monthly bill. Soldeck explains what could go wrong and asks first. You can still go ahead. [More](docs/warnings-and-refusals.md#warnings-you-can-confirm)

  ![The warning before granting Owner: "Are you sure? Owner can do everything in this project, including deleting it and changing who has access."](docs/images/warning-owner.png)

- **It shows only what your account can reach.** Soldeck hides projects your account cannot reach. Where you can only look, Soldeck turns off the buttons and names the missing permission. [More](docs/safety-and-permissions.md#which-projects-you-see)

  ![A read-only project: what the account can do, and the permissions it is missing](docs/images/access-read-only.png)

- **It hides sensitive details on screen.** Soldeck blurs email addresses, account IDs and similar values until you click them. That way, a screenshot or shared screen does not show them. In the first screenshot on this page, the account name in the top corner is blurred. [More](docs/safety-and-permissions.md#hiding-sensitive-details-on-screen)

## Install

You need [Git](https://git-scm.com/downloads), [Node.js 24](https://nodejs.org/en/download) (22.13 or later works too), [Docker](https://docs.docker.com/get-docker/), the [Google Cloud CLI](https://cloud.google.com/sdk/docs/install) and [OpenTofu](https://opentofu.org/docs/intro/install/). After you clone the repository, the installer checks for everything except Git and, on Windows and macOS, offers to install what is missing.

```sh
git clone https://github.com/psilly-billy/soldeck.git soldeck
cd soldeck
git checkout v0.1.0-alpha.9
```

Replace `v0.1.0-alpha.9` with the newest release on the [releases page](https://github.com/psilly-billy/soldeck/releases) so you do not run unreleased code from `main`. Checking out a tag leaves you on a detached HEAD, which Soldeck handles. To check the tag's signature first, run `git -c gpg.ssh.allowedSignersFile=.github/allowed_signers verify-tag v0.1.0-alpha.9` (see [Upgrade Soldeck](docs/upgrading.md#3-get-the-new-version)).

```sh
# Windows
powershell -ExecutionPolicy Bypass -File install.ps1

# macOS and Linux
./install.sh
```

```sh
pnpm start
```

The first start builds Soldeck, which takes one to three minutes; later starts take seconds. Wait for "Soldeck is ready", open the link it prints and click **Sign in with Google**. The link connects your browser to your Soldeck once; after that http://127.0.0.1:3000 is enough. Nothing changes in Google Cloud until you ask for it: choosing a project only reads.

[Getting started](docs/getting-started.md) walks through the install, signing in, your first project and your first service.

## Documentation

| Start here | |
|---|---|
| [Get started](docs/getting-started.md) | Install, sign in, first project, first service |
| [How it works](docs/how-it-works.md) | The parts of Soldeck and how a change reaches Google Cloud |
| [Safety and permissions](docs/safety-and-permissions.md) | What Soldeck changes, what it asks first, what it refuses |
| [Known limits](docs/known-limits.md) | What Soldeck does not do |
| [Settings and commands](docs/settings.md) | The `.env` file, every command, running a second copy |
| [Fix a problem](docs/troubleshooting.md) | `pnpm doctor`, then find your message and its fix |
| [Back up and restore](docs/backup-and-restore.md), [Upgrade](docs/upgrading.md) | Looking after the local database and moving to a newer version |

The [documentation index](docs/README.md) has a reading path for each kind of reader (new user, daily user, fixing a problem, checking security, contributor, AI coding agent) and a guide for each feature.

## Not yet

These are plans, not promises, and have no dates.

- More database options and settings.
- Kubernetes (GKE) clusters and workloads.

The order follows what people ask for. The larger steps are on the [milestones page](https://github.com/psilly-billy/soldeck/milestones).

For what Soldeck does not do today, see [Known limits](docs/known-limits.md).

## Project

- [Security](SECURITY.md): what Soldeck does in your projects, what it stores, how to sign out and revoke, how to report a vulnerability.
- [Contributing](CONTRIBUTING.md): development setup, tests, conventions, and how to write docs and retake screenshots.
- [AGENTS.md](AGENTS.md): the rules for AI coding agents working on this repository.
- [Changelog](CHANGELOG.md)
- [Licence](LICENSE): Apache 2.0.
