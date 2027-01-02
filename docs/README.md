# Soldeck documentation

Find the page you need: start from the path for what you want to do, or look a page up in the lists below.

> **In short**
> - New here? Read [Get started](getting-started.md), then [Safety and permissions](safety-and-permissions.md).
> - Something broke? Run `pnpm doctor`, then open [Fix a problem](troubleshooting.md).
> - Changing Soldeck's code or docs? Start with [AGENTS.md](../AGENTS.md) and [Contributing](../CONTRIBUTING.md).
> - The words Soldeck uses are in the [Glossary](../CONTEXT.md).

## Pick your path

| You are | Read, in this order |
|---|---|
| **New user**: installing and deploying a first service | [Get started](getting-started.md), [Safety and permissions](safety-and-permissions.md), [Known limits](known-limits.md), [How Soldeck works](how-it-works.md) |
| **Daily user**: looking after services, databases and the rest | [Deploy and run services](services.md), [Create and run databases](databases.md), [Deploy from GitHub](github-deploys.md), [Back up and restore Soldeck's database](backup-and-restore.md) |
| **Fixing a problem** | [Fix a problem](troubleshooting.md), [Fix a deploy or build](fix-deploys.md), [Fix a change that waits or failed](fix-changes.md), [Database changes that stop halfway](database-recovery.md) |
| **Checking security** | [SECURITY.md](../SECURITY.md), [Who can reach Soldeck](security-access.md), [What Soldeck changes](security-changes.md) |
| **Contributor**: changing Soldeck itself | [Contributing](../CONTRIBUTING.md), [How Soldeck works](how-it-works.md), [Soldeck internals](internals.md), [Releasing Soldeck](releasing.md), [ADR 0018](adr/0018-package-boundaries.md) |
| **AI agent** working on the repository | [AGENTS.md](../AGENTS.md), [Glossary](../CONTEXT.md), [Contributing](../CONTRIBUTING.md), [How Soldeck works](how-it-works.md) |

## Where is…

| Thing | Where it is | More |
|---|---|---|
| Your settings (`.env`) | `.env` in the Soldeck folder, made from `.env.example` by the installer | [Settings](settings.md) |
| Backups of Soldeck's database | `backups/` in the Soldeck folder; the newest is shown on **System health** | [Back up and restore](backup-and-restore.md) |
| The records bucket | One private bucket per Google Cloud project, `<project-id>-soldeck-state` | [Where state and records are kept](how-it-works.md#where-state-and-records-are-kept) |
| The access key | `%LOCALAPPDATA%\Soldeck` on Windows, `~/Library/Application Support/Soldeck` on macOS, `~/.config/soldeck` elsewhere | [Link your browser once](signing-in.md#link-your-browser-once) |
| Agent keys | `agents.json` in the same private settings folder as the access key (hashes only; removed if you reset the access key) | [Connect an AI agent to Soldeck](ai-agents.md) |
| Logs of Soldeck | The terminal where `pnpm start` runs (lines start with `[web]` or `[worker]`); the last build's output in `.local/logs/web-build.log` | [Worker startup lines and logs](fix-starting.md#worker-startup-lines-and-logs) |
| Logs of your services and jobs | The **Logs & Metrics** tab of a service, and the run history of a job | [Logs and metrics](services.md#logs-and-metrics) |

## Start here

| Page | What it covers |
|---|---|
| [Get started: install Soldeck and deploy your first service](getting-started.md) | The tools you need, installing, signing in, your first project and your first service |
| [How Soldeck works](how-it-works.md) | The parts of Soldeck, how a change travels from a click to Google Cloud, where records are kept, what runs in the background |
| [Safety and permissions](safety-and-permissions.md) | Reviewing and approving changes, Protected environments, which projects you see |
| [Known limits: what Soldeck does not do](known-limits.md) | What Soldeck does not do today, and what is planned |

## Guides, one per area

| Page | What it covers |
|---|---|
| [Work with projects and environments](projects.md) | The Projects page, creating a project, environments, the tabs, Activity, tearing down |
| [Disconnect, delete or restore a project](project-removal.md) | Disconnect versus delete, what each asks, deleted projects, projects you can no longer reach |
| [Deploy and run services](services.md) | Cloud Run services: creating, deploying, traffic, rollback, private calls, custom domains, firewall rules, caching, logs and metrics |
| [Choose an image to deploy](images-and-registries.md) | Image names, Artifact Registry, Docker Hub, ghcr.io and quay.io, tags and digests |
| [Keep old images and revisions from piling up](image-cleanup.md) | Image cleanup: what is kept, what is deleted, permissions |
| [Run jobs and schedules](jobs-and-schedules.md) | Cloud Run jobs: creating, running, run history, cron schedules and time zones |
| [Create and run databases](databases.md) | Cloud SQL for PostgreSQL and MySQL: creating, connecting, users, backups, restore, clone, replicas, deleting |
| [Create and manage buckets](buckets.md) | Cloud Storage buckets: creating, giving a service access, emptying and deleting |
| [Store and use secrets](secrets.md) | Secret Manager secrets: creating, setting and rotating a value, how a value reaches a service |
| [Pub/Sub topics](topics.md) | Pub/Sub topics: creating, publishers, push and pull delivery, variables and fixed settings |
| [Alerts and uptime checks](alerts.md) | Cloud Monitoring alerts and uptime checks for services, jobs and databases, emailed by Google |
| [See and change who has access to a project](access.md) | Who has access to a project, roles and service accounts |
| [Turn Google Cloud APIs on and off](apis.md) | The project's Google Cloud APIs, and the ones Soldeck turns on by itself |
| [Check what your project costs](billing-and-cost.md) | The cost scan estimate, monthly budget alerts, and where to see actual spend |
| [Deploy from GitHub](github-deploys.md) | Deploying a repository, what a build creates, how Soldeck picks up pushes |
| [Read the project map](project-map.md) | The diagram of a project and how to read it |
| [Blueprints: launch a ready-made set of resources](blueprints.md) | The four ready-made sets of resources and what each creates |
| [Work with resources Soldeck did not create](existing-resources.md) | External resources, taking over a service, another install's resources, outside changes |
| [Connect an AI agent to Soldeck](ai-agents.md) | Experimental: connect a local AI agent over MCP to read one project and propose Cloud Run service changes, deploys, deletions and APIs |

## Running Soldeck

| Page | What it covers |
|---|---|
| [Sign in, and link your browser to Soldeck](signing-in.md) | Signing in with Google, linking your browser with the access key, who can reach Soldeck |
| [Settings, commands and environment variables](settings.md) | The `.env` file, every variable, every command, settings in the app, running a second copy |
| [Back up and restore Soldeck's database](backup-and-restore.md) | What to back up, `pnpm backup`, restoring |
| [Upgrade Soldeck to a newer version](upgrading.md) | Moving to a newer version and rolling back |
| [Run more than one Soldeck install](multiple-installs.md) | Two installs on the same project, two folders, two installs in one browser |
| [After a restore or copy of Soldeck's database](copied-database.md) | How a copy is detected, the take-over question, what Soldeck refuses until you answer |
| [Rebuild an environment from its records copy](rebuild-from-records.md) | After a lost database: bring environments back from the records bucket |

## Fixing problems

| Page | What it covers |
|---|---|
| [Fix a problem](troubleshooting.md) | Find your message, and what `pnpm doctor` checks |
| [Fix problems starting Soldeck](fix-starting.md) | Ports, Docker, the database password, Soldeck's own database, startup lines and logs |
| [Fix sign-in and refused requests](fix-signing-in.md) | Google sign-in, missing projects, the access key, HTTP answers from Soldeck's web server |
| [Fix a change that waits or failed](fix-changes.md) | The worker, refusals from Google Cloud, a change that stopped in the middle, teardowns |
| [Fix OpenTofu problems](fix-opentofu.md) | Installing OpenTofu, its provider, its lock on an environment's records |
| [Fix a deploy or build](fix-deploys.md) | Images, setup of a new service, builds, migrations, revisions, rollouts, blueprints |

## Reference and internals

These pages go deeper than most people need. They are for anyone debugging or changing Soldeck.

| Page | What it covers |
|---|---|
| [Security: who can reach Soldeck, and what another account sees](security-access.md) | The access key and every protection of the local port, what another Google account on the same install sees |
| [Security: what Soldeck changes and how changes are protected](security-changes.md) | What each action changes in your projects, approval, secrets, images, answers from Google |
| [Warnings and refusals: reference](warnings-and-refusals.md) | Every warning you can confirm, and every hard refusal |
| [Soldeck internals: provider cache, locks and recovery](internals.md) | The OpenTofu provider cache, locks and recovery after a stopped worker, how the preview is worded |
| [Soldeck internals: records copy, reads and which projects you see](internals-records-and-reach.md) | The records copy rules, retries to Google Cloud, the workspace, reach rules, answers for API clients |
| [Services and jobs: identities, recovery and traffic](service-operations.md) | Service accounts for services and jobs, deploy recovery, changes made outside Soldeck, traffic after a settings change |
| [Database changes that stop halfway: recovery reference](database-recovery.md) | How Soldeck keeps database changes, password rotation and transfers safe to interrupt |
| [Database read replicas: how they are managed](database-replicas.md) | How Soldeck owns and changes read replicas |
| [Database metrics: how Soldeck reads them](database-observability.md) | Where the database metrics come from |
| [Connect a GitHub App for deploys from GitHub](github-app.md) | Registering the GitHub App, push detection, the optional webhook receiver |
| [GitHub webhook receiver](../infra/github-webhook/README.md) | The optional Cloud Run service that receives GitHub pushes |
| [The project map: what a sync reads](gcp-project-architecture.md) | The Google APIs and permissions the project map reads with |
| [Soldeck glossary](../CONTEXT.md) | The words Soldeck uses, and what each means |
| [Releasing Soldeck](releasing.md) | Cutting a signed release, rehearsal, version rules and GitHub rulesets |

## Decisions

Short records of why Soldeck is built the way it is.

| Record | Decision |
|---|---|
| [ADR 0001](adr/0001-byoc-control-plane.md) | Resources live in your own Google Cloud projects |
| [ADR 0002](adr/0002-hybrid-opentofu-and-gcp-apis.md) | OpenTofu for infrastructure, Google APIs for day-to-day actions |
| [ADR 0003](adr/0003-keyless-sa-impersonation.md) | Service account impersonation (superseded by ADR 0005) |
| [ADR 0004](adr/0004-typescript-monorepo-and-postgres-queue.md) | One TypeScript repository, with the queue in PostgreSQL |
| [ADR 0005](adr/0005-act-as-the-signed-in-google-account.md) | Soldeck acts as the signed-in Google account |
| [ADR 0006](adr/0006-show-only-reachable-projects.md) | Show only the projects the signed-in account can reach |
| [ADR 0007](adr/0007-github-connections-belong-to-a-google-account.md) | A GitHub connection belongs to the Google account that made it |
| [ADR 0008](adr/0008-access-key-for-the-local-port.md) | Every request to the local port carries an access key |
| [ADR 0009](adr/0009-nothing-changes-before-approval.md) | Nothing changes in Google Cloud before you approve the change |
| [ADR 0010](adr/0010-show-what-goes-and-what-stays.md) | Before a project is deleted or disconnected, Soldeck shows what goes and what stays |
| [ADR 0011](adr/0011-approximate-prices-from-a-bundled-table.md) | About what a month costs before something billable is created, from a dated, bundled price table; new databases get a storage growth limit |
| [ADR 0012](adr/0012-image-cleanup-keeps-what-revisions-use.md) | Image cleanup deletes only deployment images Soldeck checked no revision or job uses, after an applied preview |
| [ADR 0013](adr/0013-serve-a-production-build.md) | `pnpm start` serves a production build on 127.0.0.1 and builds it when its files changed |
| [ADR 0014](adr/0014-one-workspace-request-per-poll.md) | An open workspace polls one address and receives only what changed; the architecture map loads only for the map |
| [ADR 0015](adr/0015-pinned-provider-and-shared-provider-cache.md) | The OpenTofu provider is pinned by committed checksums and every `init` is read-only; it is downloaded once into a cache per Soldeck folder |
| [ADR 0016](adr/0016-records-copy-in-project.md) | A copy of Soldeck's records of each environment is kept next to its OpenTofu state in the project's records bucket, written only by the install that holds it |
| [ADR 0017](adr/0017-automatic-local-backups.md) | Soldeck backs its local database up daily and before every schema upgrade, and does not upgrade without a backup; the backups and `.env` are readable by the user only |
| [ADR 0018](adr/0018-package-boundaries.md) | The Google Cloud code the web app and the worker share lives in `packages/gcp`; the web app, the worker, the scripts, the layered packages, the parts of a split store and the fakes stay apart, and `pnpm lint` refuses an import across those lines |
| [ADR 0019](adr/0019-deploy-images-by-tag-pinned-to-a-digest.md) | An image is deployed by tag or digest, from Artifact Registry or public Docker Hub; a tag is resolved to its digest when the deploy is requested, and both are recorded |
| [ADR 0020](adr/0020-pull-public-registries-through-a-remote-repository.md) | Public images from ghcr.io and quay.io are pulled through a remote repository per project and region (`soldeck-ghcr`, `soldeck-quay`), created as a Soldeck system resource after the user approves it, and kept when an environment is deleted |
| [ADR 0021](adr/0021-blueprint-database-setup.md) | A Blueprint with a database creates its database user and fills its secrets once the instance exists, then connects the main service in one follow-up change the launch's approval covers; the image waits for that change, failed tries are retried with an end and leave no billed versions, and "Try setup again" restarts the setup |
| [ADR 0022](adr/0022-agent-proposals-of-more-kinds.md) | An AI agent may also propose a new image for a service, deleting a service and turning on an API; every kind stays an inert note the person confirms in the usual form or dialog |
| [ADR 0023](adr/0023-domains-on-an-environment-load-balancer.md) | A domain is a setting of a service; all domains of an environment share one HTTPS load balancer that the environment's change creates, with a certificate per domain |
| [ADR 0024](adr/0024-a-service-may-answer-only-on-its-domains.md) | A service with domains may close its `run.app` address to the internet; this is a tick on the domains, not a fourth reach, and it excludes callers and own-address variables |
| [ADR 0025](adr/0025-pubsub-topics.md) | A Pub/Sub topic is a resource of an environment that names who publishes and who receives; grants are per topic and per subscription, pushes sign in as one delivery account per environment, and delivery settings are fixed |
| [ADR 0026](adr/0026-budget-alerts-live-in-google-cloud.md) | A budget alert is written straight to the project's billing account and read back; Soldeck changes only monthly budgets for that one project, sends only the fields its form shows, and asks the billing account for the permission |
| [ADR 0027](adr/0027-mysql-is-a-second-engine-of-the-database-resource.md) | A database can be Cloud SQL for MySQL as well as PostgreSQL: one resource kind, the version field names the engine, the engine is fixed at creation, and PostgreSQL-only settings are refused for MySQL |
| [ADR 0028](adr/0028-more-sizes-and-a-time-zone-for-schedules.md) | Services and jobs take 4 or 8 CPUs and up to 32 GiB, databases add large and xlarge, all still presets under one shared CPU and memory rule; a job schedule takes an optional time zone, and UTC is stored as nothing |
| [ADR 0029](adr/0029-callers-reach-an-internal-service-through-the-private-network.md) | An Internal service can have callers: each caller joins the environment's private network, and a private DNS zone for run.app sends its calls over Private Google Access, so the caller's code and its other internet traffic do not change |
| [ADR 0030](adr/0030-an-alert-is-a-resource-that-watches-one-other.md) | An alert is a seventh kind of resource: it watches one service, job or database for one of a short list of conditions and emails up to five people, with Cloud Monitoring doing the watching |
| [ADR 0031](adr/0031-firewall-rules-are-a-setting-of-a-service-with-domains.md) | A service with domains can have firewall rules as a setting: allow or block by address or country and limit requests per address, enforced by one Cloud Armor policy per service on the load balancer |
| [ADR 0032](adr/0032-caching-is-a-setting-of-a-public-service-with-domains.md) | A Public service with domains can cache its answers with Cloud CDN as a setting, in one of two modes; it is refused with sign-in and with firewall rules, and clearing the cache is an operation |
| [ADR 0033](adr/0033-a-save-is-checked-against-what-the-change-makes-and-a-deleted-workload-is-forgotten.md) | Save is disabled unless the account holds every permission the change needs, the Admin preset holds the roles Soldeck uses, and a deleted service or job is removed from everything it was attached to |
| [ADR 0034](adr/0034-a-service-is-copied-to-another-environment-through-that-environments-own-forms.md) | A service is copied to another environment of its application by opening that environment's own forms filled in: the image by digest and the portable settings, under a name of its own, within one project only |

## Project pages

- [README](../README.md): what Soldeck is, at a glance.
- [Security](../SECURITY.md): the security policy: how Soldeck acts, what it stores, sign out and revoke, reporting a vulnerability.
- [Contributing](../CONTRIBUTING.md): development setup, tests, conventions, and how to write docs and retake screenshots.
- [AGENTS.md](../AGENTS.md): the rules for AI coding agents working on this repository (for connecting an AI agent to your running Soldeck, see [Connect an AI agent to Soldeck](ai-agents.md)).
- [Changelog](../CHANGELOG.md)
