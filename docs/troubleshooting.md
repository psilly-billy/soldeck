# Fix a problem

Find the message Soldeck showed you, then the page that says what to do about it. Pages are grouped by what you were doing when the message appeared.

> **In short**
> - Run `pnpm doctor` first. It checks your tools, Google sign-in, database, web app and worker, and changes nothing.
> - Look up your message in [Find your message](#find-your-message), then open its page.
> - Startup errors usually mean a port is already in use or Docker is not running.
> - Permission errors come from Google Cloud. They clear once your Google account gets the missing permission.
> - Soldeck prints its output to the terminal where you started it. The only log file is the web app's build output.

## Find your message

| If you see… | Go to |
|---|---|
| A port "already in use", Docker, `pnpm setup:local`, "could not be built", "listens on …, which other computers can reach" | [Fix problems starting Soldeck](fix-starting.md#starting-soldeck) |
| "Database password", "password authentication failed" | [Database password](fix-starting.md#database-password) |
| A schema version, "restored or copied", "Made by another Soldeck install", "Soldeck stopped changing …" | [Soldeck's own database](fix-starting.md#soldecks-own-database) |
| gcloud, "not signed in", "sign-in has expired", `GOOGLE_APPLICATION_CREDENTIALS`, a project that is missing | [Signing in](fix-signing-in.md#signing-in) |
| HTTP 400, 401, 403, 413 or 503, "Link this browser to Soldeck", "Continue to Soldeck" | [Refused requests](fix-signing-in.md#refused-requests) |
| A message that ends "The terminal where Soldeck runs shows why (request `<id>`)." | [Refused requests](fix-signing-in.md#refused-requests) |
| "Waiting for another change", "The background worker is not running" | [The worker and waiting](fix-changes.md#the-worker-and-waiting) |
| "doesn't have `<permission>`", Terms of Service, a rate limit, a quota, "Google Cloud did not answer" | [Google Cloud refused or was busy](fix-changes.md#google-cloud-refused-or-was-busy) |
| **Check again and continue**, "The change is not complete in Google Cloud" | [A change that stopped in the middle](fix-changes.md#a-change-that-stopped-in-the-middle) |
| **Teardown recovery required**, "Remaining resources not verified" | [Teardown](fix-changes.md#teardown) |
| OpenTofu, `SOLDECK_TOFU_BIN`, a provider checksum, a lock on the records | [Fix OpenTofu problems](fix-opentofu.md) |
| An image, a tag, a registry, linux/amd64, Cloud Build, a migration, a revision that did not start, a rollout | [Fix a deploy or build](fix-deploys.md) |
| A blueprint's database setup, **Try setup again** | [Blueprints](fix-deploys.md#blueprints) |

## Start with `pnpm doctor`

Running `pnpm doctor` changes nothing. It prints one line per check, marked `[ ok ]`, `[warn]`, `[FAIL]` or `[skip]`, with the fix under each line that needs one. At the end it prints a summary such as "9 ok, 1 warning, 0 failed", and exits with an error if any check fails.

| Section | What it checks |
|---|---|
| Tools | Node.js (24, 26, or 22.13 or later in the Node 22 line), pnpm (11), Docker with Compose v2 and a running daemon, the Google Cloud CLI, and OpenTofu. A Docker that does not answer within 90 seconds is reported as such, not as stopped. Each warning says whether the tool is required to run Soldeck, needed before connecting a GCP project, or needed only to deploy. |
| Google sign-in | Which Google account Soldeck acts as, or that you are not signed in yet. |
| Database | Whether the database answers, its schema version compared with what this checkout expects, the install id, and whether the database looks restored or copied. For the bundled database also whether it still has the password of older versions, and that its container listens on this computer only. |
| Web app and worker | Whether the web app answers on its port, and whether the worker has reported in recently. |
| GCP project | Runs only with `pnpm doctor --project <project-id>`. Checks what your Google account can do in that project. Read-only. |

**System health** at the bottom of the sidebar shows part of the same in the app: **PostgreSQL**, **Schema version**, **Background worker**, **Authentication** and **Google sign-in**. It refreshes every 30 seconds while a Soldeck tab is open and visible; an open workspace gets the worker's status every few seconds. While the worker is not running, a notice at the top of each page says so (see [The worker and waiting](fix-changes.md#the-worker-and-waiting)).

## Pages by what you were doing

| Page | Covers |
|---|---|
| [Fix problems starting Soldeck](fix-starting.md) | Ports, Docker, the database password, Soldeck's own database, the worker's startup lines and logs |
| [Fix sign-in and refused requests](fix-signing-in.md) | Google sign-in, missing projects, the access key and HTTP answers from Soldeck's web server |
| [Fix a change that waits or failed](fix-changes.md) | The worker, refusals and busy answers from Google Cloud, a change that stopped in the middle, teardowns |
| [Fix OpenTofu problems](fix-opentofu.md) | Installing OpenTofu, its provider and lock file, its lock on an environment's records |
| [Fix a deploy or build](fix-deploys.md) | Images, setup of a new service, GitHub builds, migrations, revisions, rollouts, blueprints |

The sections below keep older links working. Each one says where its text is now.

## Starting Soldeck

Ports, Docker, `pnpm setup:local` and `pnpm backup` messages: see [Fix problems starting Soldeck](fix-starting.md#starting-soldeck).

### Database password

Messages from `pnpm doctor` and `pnpm setup:local` about the bundled database's password: see [Database password](fix-starting.md#database-password).

## Signing in

See [Signing in](fix-signing-in.md#signing-in).

## Changes and previews

A change is how Soldeck creates, edits or deletes a managed resource. Its problems are on [Fix a change that waits or failed](fix-changes.md) and [Fix OpenTofu problems](fix-opentofu.md):

- <a id="the-worker-and-waiting"></a>[The worker and waiting](fix-changes.md#the-worker-and-waiting)
- <a id="google-cloud-refused-or-was-busy"></a>[Google Cloud refused or was busy](fix-changes.md#google-cloud-refused-or-was-busy)
- <a id="opentofu-itself"></a>[OpenTofu itself](fix-opentofu.md#opentofu-itself)
- <a id="a-change-that-stopped-in-the-middle"></a>[A change that stopped in the middle](fix-changes.md#a-change-that-stopped-in-the-middle)

### OpenTofu's lock on the records is held

Who holds the lock, when Soldeck removes it by itself, and how to release it safely: see [OpenTofu's lock on the records is held](fix-opentofu.md#opentofus-lock-on-the-records-is-held).

## Deploys and builds

See [Fix a deploy or build](fix-deploys.md):

- <a id="the-image-is-refused"></a>[The image is refused](fix-deploys.md#the-image-is-refused)
- <a id="setup-of-a-new-service-did-not-finish"></a>[Setup of a new service did not finish](fix-deploys.md#setup-of-a-new-service-did-not-finish)
- <a id="a-github-build-or-a-migration-failed"></a>[A GitHub build or a migration failed](fix-deploys.md#a-github-build-or-a-migration-failed)
- <a id="the-new-revision-did-not-start"></a>[The new revision did not start](fix-deploys.md#the-new-revision-did-not-start)
- <a id="a-rollout-is-waiting-or-stuck"></a>[A rollout is waiting or stuck](fix-deploys.md#a-rollout-is-waiting-or-stuck)

## Databases

- <a id="soldecks-own-database"></a>Soldeck's own database: see [Soldeck's own database](fix-starting.md#soldecks-own-database).
- <a id="cloud-sql-databases-you-manage"></a>Cloud SQL databases you manage: see [Cloud SQL databases you manage](fix-deploys.md#cloud-sql-databases-you-manage).

## Blueprints

See [Blueprints](fix-deploys.md#blueprints).

## Teardown

See [Teardown](fix-changes.md#teardown).

## Refused requests

See [Refused requests](fix-signing-in.md#refused-requests).

## Worker startup lines and logs

See [Worker startup lines and logs](fix-starting.md#worker-startup-lines-and-logs).

## Related pages

- [Settings, commands and environment variables](settings.md): every setting and command named in these pages.
- [How Soldeck works](how-it-works.md): changes, previews, the worker and the records bucket.
- [Services and jobs: identities, recovery and traffic](service-operations.md): deploy recovery and the permissions behind it.
- [Back up and restore Soldeck's database](backup-and-restore.md) and [Run more than one Soldeck install](multiple-installs.md): restoring Soldeck's own database.
