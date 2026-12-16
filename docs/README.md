# Soldeck documentation

This is the list of every documentation page. If you are new, read the first three pages in order.

## Start here

| Page | What it covers |
|---|---|
| [Getting started](getting-started.md) | The tools you need, installing, signing in, your first project and your first service |
| [How it works](how-it-works.md) | The parts of Soldeck, how a change travels from a click to Google Cloud, where records are kept |
| [Safety and permissions](safety-and-permissions.md) | What Soldeck changes in a project, the warnings you can confirm, what it refuses, which projects you see, hiding values on screen |
| [Known limits](known-limits.md) | What Soldeck does not do today, and what is planned |

## Guides, one per area

| Page | What it covers |
|---|---|
| [Projects, applications and environments](projects.md) | The Projects page, creating a project, the tabs of a project and of an environment, Activity, disconnecting and deleting |
| [Services](services.md) | Cloud Run services: creating, deploying, traffic, rollback, custom domains, logs and metrics |
| [Jobs and schedules](jobs-and-schedules.md) | Cloud Run jobs: creating, running, run history, cron schedules |
| [Databases](databases.md) | Cloud SQL for PostgreSQL: creating, connecting, users, backups, restore, clone, replicas, deleting |
| [Buckets](buckets.md) | Cloud Storage buckets: creating, giving a service access, emptying and deleting |
| [Secrets](secrets.md) | Secret Manager secrets: creating, setting and rotating a value, how a value reaches a service |
| [Access](access.md) | Who has access to a project, roles and service accounts |
| [APIs](apis.md) | The project's Google Cloud APIs, turning one on or off, the APIs Soldeck turns on by itself |
| [Billing and cost](billing-and-cost.md) | The cost scan estimate, budgets, and actual spend from a billing export |
| [Deploys from GitHub](github-deploys.md) | Deploying a repository, what a build creates, how Soldeck picks up pushes |
| [The project map](project-map.md) | The diagram of a project and how to read it |
| [Blueprints](blueprints.md) | The nine ready-made sets of resources and what each creates |
| [Existing resources](existing-resources.md) | Resources Soldeck did not create, taking over a service, changes made outside Soldeck |

## Running Soldeck

| Page | What it covers |
|---|---|
| [Signing in](signing-in.md) | How sign-in works, how Soldeck uses your Google login, who can reach Soldeck |
| [Settings, commands and environment variables](settings.md) | The `.env` file, every variable, every command, settings in the app, running a second copy |
| [Backup and restore](backup-and-restore.md) | What to back up, `pnpm backup`, restoring |
| [Upgrading](upgrading.md) | Moving to a newer version, rolling back, moving from the service-account model of earlier versions |
| [Two installs on one project](multiple-installs.md) | Two copies of Soldeck on the same project, copied databases, taking over |
| [Rebuilding an environment from its records copy](rebuild-from-records.md) | After a lost database: bring environments back from the records bucket |
| [Troubleshooting](troubleshooting.md) | `pnpm doctor`, the common error messages and their fixes |

## Reference and internals

These pages go deeper than most people need. They are for anyone debugging or changing Soldeck.

| Page | What it covers |
|---|---|
| [Services and jobs internals](service-operations.md) | Service accounts for services and jobs, and how Soldeck records and recovers deploys and traffic changes |
| [Database recovery](database-recovery.md) | How Soldeck keeps database changes, password rotation and transfers safe to interrupt |
| [Database replicas](database-replicas.md) | How Soldeck owns and changes read replicas |
| [Database observability](database-observability.md) | Where the database metrics come from |
| [Connect a GitHub App](github-app.md) | Registering the GitHub App, push detection, the optional webhook receiver |
| [The webhook receiver](../infra/github-webhook/README.md) | The optional Cloud Run service that receives GitHub pushes |
| [Project architecture discovery](gcp-project-architecture.md) | The Google APIs and permissions the project map reads with |
| [Glossary](../CONTEXT.md) | The words Soldeck uses, and what each means |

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

## Project pages

- [README](../README.md): what Soldeck is, at a glance.
- [Security](../SECURITY.md): what Soldeck does in your projects, what it stores, sign out and revoke, reporting a vulnerability.
- [Contributing](../CONTRIBUTING.md): development setup, tests and conventions.
- [Changelog](../CHANGELOG.md)
