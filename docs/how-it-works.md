# How it works

This page explains the parts of Soldeck, how a change moves from a click to Google Cloud, where Soldeck keeps its records, and what runs in the background.

## In short

- Soldeck runs on your computer as a web app, a background worker, and a local PostgreSQL database.
- Changes to managed resources (resources Soldeck created) go through OpenTofu, which previews each change before applying it.
- Day-to-day actions and read requests go straight to Google Cloud APIs using your signed-in Google account.
- Each environment runs one change at a time, and background work pauses whenever you are signed out.

## The parts

| Part | Where it lives | What it does |
|---|---|---|
| Web app | `apps/web` | A Next.js app that serves the pages you see and the API routes they call. `pnpm start` serves a production build of it, made on the first start and again after each update. It listens on `127.0.0.1` only. It saves what you ask for and puts work on the queue. For some pages, such as access, billing, buckets and jobs, it calls Google Cloud APIs directly. |
| Worker | `apps/worker` | A background process. It takes work from the queue, runs OpenTofu, and calls Google Cloud APIs. |
| Queue | `packages/db` | A job queue (pg-boss) stored in the same PostgreSQL database. There is no separate queue server. |
| Local database | `packages/db`, `docker-compose.yml` | PostgreSQL 16 in Docker, or your own PostgreSQL. It stores Soldeck's records. Numbered migration files in `packages/db/src/migrations` define its schema. |
| Shared rules | `packages/core` | Types, validation and plain-language messages shared by the web app and the worker. |
| Google Cloud calls | `packages/gcp` | The code that calls Google Cloud APIs as your Google account, shared by the web app and the worker. In the fake cloud mode (`SOLDECK_USE_FAKE_CLOUD=true`) fake adapters answer instead; they live in the `fakes/` folders of `packages/gcp`, `packages/core` and the apps. |
| OpenTofu | `infra/opentofu` | The `tofu` command on your computer, plus the modules Soldeck applies in your projects (`serverless-core`, `adopted-service`). |
| gcloud sign-in | outside the repository | gcloud's application sign-in on this computer. The web app, the worker and OpenTofu all act as that Google account. See [Signing in](signing-in.md). |
| Records bucket | in each project | One private Cloud Storage bucket per project, `<project-id>-soldeck-state`, holding Soldeck's record of what it created there. |

Run `pnpm start` to launch the web app and the worker together. When the web app's files changed since it was last built (or it was never built), `pnpm start` builds it first; the decision record is [ADR 0013](adr/0013-serve-a-production-build.md). `pnpm dev` runs the development server instead, for work on Soldeck itself. The commands live in `scripts/soldeck`; see [Settings](settings.md#commands).

```mermaid
flowchart LR
  Browser["Browser on this computer"] --> Web["Web app"]
  Web --> DB[("Local PostgreSQL: records and queue")]
  Worker["Worker"] --> DB
  Worker --> Tofu["OpenTofu"]
  Tofu --> Bucket[("Records bucket in the project")]
  Tofu --> GCP["Google Cloud APIs"]
  Worker --> GCP
  Worker --> Bucket
  Web --> GCP
  Gcloud["gcloud sign-in file"] -.-> Web
  Gcloud -.-> Worker
```

The decisions behind this layout are recorded in [ADR 0001](adr/0001-byoc-control-plane.md), [ADR 0004](adr/0004-typescript-monorepo-and-postgres-queue.md) and [ADR 0005](adr/0005-act-as-the-signed-in-google-account.md).

## How a change travels

This is the path of a change that adds, edits or removes a managed resource, such as a new service.

1. **Request.** You submit a form and the page calls an API route. The route checks that the request comes from this computer and that you are signed in. It validates your input and asks for confirmation when an action is risky (see [Safety and permissions](safety-and-permissions.md)).
2. **Record and queue.** In one database transaction, the web app saves the resource you asked for and creates a change with the status Planning. It also adds an Activity entry and puts a job on the queue.
3. **Preview.** The worker picks up the job and runs `tofu plan`, which only reads Google Cloud. It saves the change preview in the records bucket. When the change waits for your approval (see [Approval](#approval)), the preview changes nothing in Google Cloud: the worker only checks which APIs the change needs are off and names them in the preview, and if the project has no records bucket yet it stops and asks you to approve creating it first. When the change does not wait, the worker turns those APIs on and creates the records bucket right away, because your request already counted as your approval.
4. **Approval.** An environment that reviews changes to resources, and every Protected environment, holds the preview for you. An environment that does not review changes queues the apply right away.
5. **Apply.** The worker turns on the APIs the preview named, then runs `tofu apply` on the saved preview, so what gets applied matches what was previewed. Before applying, it checks that the recorded state has not changed since the preview was made. A preview approved more than a minute after it was made is also checked against Google Cloud: the worker plans again and compares what it reads now with what the preview read. A preview made while an API its resources need was off (it says so) is applied the other way round: the worker turns the API on first and then always checks the preview against Google Cloud, however new it is. Because that preview was made from what Soldeck last applied, the check is strict: it is applied only when a plan made now is exactly the same, including the image Soldeck deployed since and whether a database is stopped. If a resource changed in between, or the preview is more than 7 days old, nothing is applied: Soldeck makes a new preview of the same change, says why at its top, and waits for you again. OpenTofu calls Google Cloud as you. After the apply, a follow-up step checks the Cloud SQL access of each service and job. Its reads (the project's IAM policy, Cloud SQL users, Soldeck's own records) are tried again like every other read (see "When Google Cloud is busy" below).
6. **Result.** The worker marks the change as succeeded or failed, records Google's reason if it failed, and adds an Activity entry.

```mermaid
sequenceDiagram
  participant B as Browser
  participant A as API route
  participant D as Database and queue
  participant W as Worker
  participant T as OpenTofu
  participant G as Google Cloud
  B->>A: Submit the form
  A->>D: Store the resource, the change and an Activity entry
  A->>D: Queue the plan job
  A-->>B: Change accepted
  W->>D: Take the plan job
  W->>G: Check which APIs the change needs are off, find the records bucket
  W->>T: tofu plan
  T->>G: Read current resources
  W->>G: Store the saved preview in the records bucket
  W->>D: Save the preview summary
  Note over B,D: Environment that reviews changes: you click Apply change (Protected: you also type its name)
  W->>G: Turn on the APIs the preview named
  W->>T: tofu apply on the saved preview
  T->>G: Create, change or delete resources
  W->>D: Mark the change done, add an Activity entry
  B->>A: Ask for progress
  A-->>B: Status, preview and log
```

### Approval

Each environment has a **Review changes to resources before they are applied** setting. It is on by default for new environments and always on for Protected ones. You choose it when you create the environment and can change it in the environment's **Settings**. Turning it off asks you to confirm first, and Activity records who changed it. Lowering a Protected environment to Standard keeps it on unless you turn it off in the same step, and the question says which.

- **Standard environment that reviews changes.** The change pauses with the status **Awaiting approval**. The environment shows the preview and this prompt: "This environment reviews changes to resources. Nothing has changed in Google Cloud yet. Review the change preview, then apply it." Click **Apply change**, or **Apply destructive change** when the preview deletes something. Only then does Soldeck queue the apply.
- **Protected environment.** The same, but you also type the environment name: "This is a Protected Environment. Review the change preview, then type the Environment name to apply it."
- **Standard environment that does not review changes.** There is no separate approval step. The worker applies the preview as soon as it finishes planning. The confirmations you gave in the form count as your approval.
- **Records bucket setup.** If a change that waits for you is the first one in a project, Soldeck has nowhere to save its preview yet. The change pauses first with **Setup needed before the preview** and explains that approving creates only the private records bucket. Click **Create records bucket and preview**. Soldeck creates the bucket, makes the preview, and the preview waits for you again.
- **Review turned on in between.** Suppose an environment starts reviewing changes, or becomes Protected, after a change is planned but before it runs. The worker holds the change for approval instead of applying it.
- **Teardown.** A teardown follows the same setting: in an environment that reviews changes, the destroy preview waits for you. You can approve it or click **Discard this teardown**, which destroys nothing. A destroy preview approved more than a minute after it was made is checked against Google Cloud first, like a change; if a resource changed, or the preview is more than 7 days old, Soldeck makes a new destroy preview and waits for you again.
- **Discard.** Instead of applying a waiting change you can click **Discard this change**. Nothing changes in Google Cloud. The resource goes back to what was last applied, and a resource the change would have created is removed from Soldeck. Use it when the preview would undo something changed outside Soldeck that you want to keep. Activity records the discard.
- **Which preview you approve.** Each approval and each discard names the step the page showed (the records bucket step or the change) and the preview it showed. If the change has moved on since, for example another tab already approved the bucket step, Soldeck refuses the request and asks you to refresh the page.
- **Where a waiting change is shown.** A change that waits for you is shown in full, with its preview and its Apply and Discard buttons, exactly once on the page. On the environment's overview it is in the live bar above the tabs. On the **Activity** tab it is under **In progress**, also with **Show each step separately** on, and the live bar shows a one-line summary with **Review below**, which opens it there. If an Activity filter hides it, the live bar shows it in full instead. On a database or secret page, the side panel shows the change it is about while the panel is open; when it is closed, the live bar shows it again. A waiting change for another environment or resource is a one-line notice with a link to where it is shown.
- **Database password switch-over.** Soldeck also holds a change prepared for a database password switch-over. You approve it on the database page instead of in the environment.

A change waiting for approval still counts as the environment's active change. Soldeck refuses any other change to that environment until you apply or discard it, or it ends.

### The log and Activity

Each change stores its preview, its status and, when it failed, the reason. Its preview also lists setup steps:

- "When you apply this change, Soldeck turns on ... It is off now." for each API a waiting change needs. Nothing is turned on before you approve.
- "Soldeck created the bucket ... It is private." for the records bucket.
- "Soldeck turned on ... for this change." for each API a change that does not wait turned on.
- For the first GitHub deploy of a service in a project, the setup Soldeck does when you apply: the Cloud Build and Artifact Registry APIs, the image repository, the source bucket and the access grant for the build.

A change that would set back or remove something changed outside Soldeck waits for you in every environment, also one that does not review its changes. Its preview starts by saying so. Soldeck knows what was changed outside it from the preview itself: before planning, OpenTofu reads every resource from Google Cloud and records each setting that differs from what Soldeck last applied. Every such setting the change would set again, on any resource and for any setting, is named in the preview and makes the change wait. Your own edit in Soldeck, and values Google Cloud keeps for itself (etags, timestamps, revision names of Soldeck's deploys), never do. The same holds for what an earlier change that failed, stopped or was abandoned left in Google Cloud: the next change plans every other resource from its last successful settings, so it deletes what such a change made and sets back what it wrote. To tell that apart from your own edit, Soldeck also plans the change as if each unfinished change had finished (its settings in place of the last successful ones, read from nothing live) and compares the two plans. Each piece the change deletes, makes again or replaces, and each setting it changes from exactly the value the unfinished change set, is named in the preview with how to keep it (discard the change and save that resource again), and the change waits for you. Every piece of a resource Soldeck never finished making is named the same way. Known limits: when a resource has several unfinished changes on record, only the latest is compared, so something only an earlier one wrote is not named; a value Google Cloud decides only while applying cannot be compared and is not named; and if Soldeck cannot make the second plan, the preview says so in a sentence and the change waits without naming the pieces.

The preview names each resource by the name you gave it, also a resource the change deletes, and names a service's or job's own service account and access grants by that service or job.

Under each resource it creates, updates or replaces, the preview lists what changes, in plain words, with units and both values:

```
~ Update Service web
  Max instances: 1 → 2
  Memory: 512 MiB → 1 GiB
~ Update Database orders
  Deletion protection: on → off
  Database tier: db-f1-micro → db-custom-2-7680
  and 1 other setting
+ Create Bucket media-files
  Location: EUROPE-WEST1, Storage class: STANDARD, Object versioning: off, Public access prevention: enforced
Plan: 1 to add, 2 to change, 0 to destroy.
```

Soldeck reads these lines from the saved plan, so they are what the apply does. Rules:

- A setting Soldeck has no plain name for is counted ("and 1 other setting"), never left out and never shown by its internal name. That includes a change deep inside a setting Soldeck does name (a part of a volume or a network setting it does not read): the change is counted. An update that changes something always has at least one line under it.
- Lists whose order matters (a container's command and arguments, environment variables) are compared in order. When only the order changed, the line says so ("Environment variables: order changed").
- Environment variables are named, never their values ("Environment variables: adds LOG_LEVEL; changes MODE"). A variable that reads a Secret names the Secret and its version ("changes DB_PASSWORD (the Secret db-password, version latest → 3)"), never the value. A container command or arguments, and any value OpenTofu marks sensitive, read "changed".
- A setting that only matters while another one is on reads "not used" when that one is turned off ("Storage increase limit: 50 GB → not used"). When it was off before and after, the change is counted.
- Values are kept on one line: a line break inside a value (a description, for example) is shown as a space.
- A value Google Cloud decides only while applying reads "known after the change". A resource being replaced lists what the change sets, not every value the new resource gets later.
- A setting that was also changed outside Soldeck is not listed here: the sentence about the outside change covers it. That sentence names the setting in plain words and, where Soldeck has a plain name and the value can be shown, gives both values ("storage is 20 GB in Google Cloud, changed outside Soldeck. This change sets it to 50 GB."). Settings without a plain name are counted ("2 settings Soldeck does not show by name were changed outside Soldeck"). No sentence shows an internal path. A database's storage that Google Cloud grew by itself, while automatic storage increase is on, is not called an outside change.
- A resource being replaced says why, when the plan says so ("Replaced because Google Cloud cannot change range size in place.").
- Values Google Cloud keeps for itself (etags, timestamps, revision names) and the image of the last deploy are never listed.

The fake cloud (`SOLDECK_USE_FAKE_CLOUD=true`) words its preview the same way, from the settings before and after.

The rule behind both: Soldeck waits for you before it does something you have not seen. A change to resources is previewed only after you ask for it, so it waits when the environment reviews changes. Deploys, rollbacks, traffic moves and other Operations show their whole effect in the dialog before you send them (which revision, how much traffic, which database), so sending them is the approval. A Protected environment also asks you to type its name for those.

The environment shows running work as it happens. **Activity** keeps the history: per environment on the **Activity** tab, and for everything under **Activity** in the sidebar.

**How the workspace stays current.** An open workspace asks one address, `/api/environments/{id}/workspace`, every 2 seconds while anything is in flight, every 12 seconds otherwise, and every 30 seconds while the browser tab is hidden. The page sends back what it already holds, so an unchanged answer is "not modified" with no body, and while a change applies only that change is sent. The found resources are refreshed every minute the same way. The architecture map is loaded only while the map diagram is open. See [ADR 0014](adr/0014-one-workspace-request-per-poll.md).

## What goes through OpenTofu and what does not

Soldeck uses OpenTofu for the structure of managed resources and calls Google APIs directly for everything else ([ADR 0002](adr/0002-hybrid-opentofu-and-gcp-apis.md)).

| Through OpenTofu (preview, then apply) | Straight to Google APIs |
|---|---|
| Creating, changing and removing managed resources: services, jobs and their schedules, databases, secrets (the container, not the value), and buckets | Reading data: sync, the project map, your permissions, status, logs and metrics |
| The service accounts (Google Cloud identities) for those workloads, and the private network a database needs | Deployments: building from GitHub, creating new revisions (deployed versions of a service), and splitting traffic |
| Tearing down an environment | Day-to-day actions such as backups, running a job, and rotating a secret value |
| Taking over an existing service (an import) | Creating, deleting and restoring a project; the records bucket; turning APIs on; the Access, APIs and billing pages; deleting external resources Soldeck did not create |

Deployments change a service outside OpenTofu. To avoid undoing a deploy, the OpenTofu module ignores the image a service or job runs and a service's traffic split. Soldeck never gives secret values to OpenTofu.

### The Google provider

OpenTofu acts through a provider, a program it downloads from the OpenTofu registry: `hashicorp/google`, version 7.21.0, for both modules. Each module folder in `infra/opentofu` has a lock file (`.terraform.lock.hcl`) in the repository. It records the provider's checksums for every platform the registry publishes it for, Linux, macOS and Windows on Intel and ARM included. Every `tofu init` runs with `-lockfile=readonly`: OpenTofu installs the provider only if its checksum is one of those, and it never changes the lock file. A download that does not match is refused and nothing runs. OpenTofu stores the lock file it planned with inside the saved plan and applies the plan only with a lock file that names exactly the same checksums, no more and no fewer. So Soldeck reads the lock file out of the saved plan and applies every preview with it, also one saved by an older Soldeck (whose lock file names the provider for your platform only) and an approved **This is mine** preview. A new preview is made with the lock file in the repository.

The worker downloads the provider once, into `.local/opentofu-providers` in the Soldeck folder (a download of about 38 MB that unpacks to about 137 MB), and every later `tofu init` links to that copy. Before, each preview and each apply downloaded it again. Measured on Windows: a `tofu init` took 5.6 to 6 seconds with the download and 0.7 seconds with the copy, and the copy works without a network connection. OpenTofu's cache is not safe for two `init`s at the same time, so the worker runs one `init` at a time; `plan` and `apply` still run in parallel. A second Soldeck process on the same folder waits for the first one's `init` too, and says so in its log after 5 seconds. If a worker stops in the middle of an `init` (a crash, a forced stop), the other one takes its turn over within about a minute. OpenTofu checks the cached copy against the lock file before it uses it. If the copy is damaged, for example by a download cut off half way, OpenTofu refuses it; the worker then removes that copy, downloads it again and runs `init` once more. You can delete `.local/opentofu-providers` while no change is running; the next change downloads the provider again. A running preview or apply uses the provider through a link into that folder, so deleting it then makes that change fail. See [ADR 0015](adr/0015-pinned-provider-and-shared-provider-cache.md).

A change to a service's settings gives it a new revision that runs the image of the last deploy. Soldeck rolls it out like a deploy of that image: once Cloud Run reports the new revision ready, it gets the traffic of the revisions that run the same image. Traffic stays where it is when automatic promotion is paused, when the image would differ (a staged or rolled-back image) or is a tag rather than a digest, when the traffic changed after the preview, or when the new revision does not become ready. The preview says which, and Activity records where the traffic went. See [Settings changes and traffic](services.md#settings-changes-and-traffic).

## Where state and records are kept

| Place | What is there |
|---|---|
| Local PostgreSQL (the Docker volume `postgres-data`, or your `DATABASE_URL`) | Your projects, environments, managed resources and their settings, what a sync found, changes, deployments, operations, Activity, the queue, the install id, and the email of the signed-in account. No tokens and no secret values. |
| The records bucket in each project (`<project-id>-soldeck-state`, with a short suffix if that name is taken) | OpenTofu state for each environment, saved change previews, a record of the access bindings Soldeck gave workloads, a small file per environment naming the Soldeck install that manages it, and a copy of Soldeck's records of each environment (see [Records copy](#records-copy)). |
| gcloud's credential file (`application_default_credentials.json` in gcloud's configuration folder) | Your Google sign-in. gcloud writes it; Soldeck only reads it and keeps access tokens in memory. |
| `.local/opentofu-providers` in the Soldeck folder | The Google provider OpenTofu uses, downloaded once (see [The Google provider](#the-google-provider)). Safe to delete while no change is running. |
| A temp folder (`soldeck-work` in the system temp folder) | Working files for an OpenTofu run. Soldeck deletes each run's working folder when the run ends. A folder left behind by a crash or a power cut is deleted the next time the worker makes a working folder, once it is a day old. |
| `.env` in the repository root | Your settings. No sign-in secret. |
| Your browser | Display choices only, such as privacy on screen and the last region you chose. |

Running `pnpm backup` creates a `backups/` folder. See [SECURITY.md](../SECURITY.md#what-soldeck-stores) and [Backup and restore](backup-and-restore.md) for more.

### Records copy

The database is the only full record of your applications, environments and resource settings. So Soldeck also keeps a copy of each environment's records in the bucket that holds its OpenTofu state: `soldeck/<organisation id>/<environment id>/records.json`, next to the state. If the database is lost, a new install can rebuild the environment from it (see [Multiple installs](multiple-installs.md)).

- **What is in it.** The application, the environment and its settings, every resource's settings (the saved ones and the ones last applied), deployment sources (repository and branch), plain environment variables, which services have their traffic paused, and the project, region and instance name of each database added from Google Cloud that a workload uses. It also says which install and which database wrote it, when the last change was applied, and which version of the OpenTofu state it was written against, so a rebuild can tell when the state changed after the copy. Never secret values, tokens, access keys, sessions, users, emails or Activity. Soldeck adds only fields on a fixed list; a value of the wrong type is left out and named in the worker's log.
- **When it is written.** The worker looks every 15 seconds and writes an environment's copy only when its records changed: after an edit, a saved setting, a new deployment source or an apply. Each time the worker starts, its first look checks every copy in its bucket and writes the ones that are missing or out of date, so after an upgrade every environment gets its copy. An unchanged copy is not written again.
- **When it is not written.** For an environment that came from a copy of another install's database, or whose state another install applies (take over with **This install replaces the original** in Settings first). For a project where Soldeck has not used a records bucket yet: the first change you apply finds the project's records bucket or creates it, and the copy is saved then. Until then the line says **Not yet**, never that the project has no bucket, because Soldeck does not know before that change. In fake cloud mode, which keeps no bucket, the line says so. After a teardown removed the environment's resources, until the next apply.
- **Never over a newer copy.** Soldeck replaces a copy only when this database wrote that very version. After a restore from a backup, the copy in the bucket can be newer than the database: it may name resources the restored database does not know, and replacing it would lose them. Soldeck then leaves the copy alone, says "the records copy ... is newer than this database", and waits for you to decide. The same happens when the copy was written by another database since this one took over.
- **Another running copy.** Each database has its own random instance id, which a take-over does not move. The marker and the copy carry it next to the install id. When they show another database under the same install id that wrote since this one became that install, two copies of the install are running: Soldeck stops writing for that environment and says so. Stop the copy that should not run, then say in Settings that it is stopped.
- **A sign of life.** Every 3 hours the worker also rewrites the small install file (`install.json`) of each environment it holds with the time (`lastSeenAt`), even when nothing changed. Another install can then tell a running install from one that stopped: a running one was seen within the last 24 hours.
- **Where you see it.** The environment page has a **Records copy** line: when the copy was last saved and where, or why it could not be saved and what to do. A failure is tried again later and never holds up other work.
- **What removes it.** Tearing an environment down deletes it with the state. Moving the state to the project's own bucket copies it there; the old copy stays in the shared bucket with a note beside it (`moved.json`), so it is never used for a rebuild. It is not encrypted by Soldeck: the bucket is private and already holds the state, which says more. See [ADR 0016](adr/0016-records-copy-in-project.md).

## Sync and outside changes

A sync reads what is in your project and compares it with Soldeck's records. It is read-only. It lists services, jobs, databases, secrets, buckets and Cloud Scheduler jobs.

- **By hand.** Click **Sync** in the project to start one.
- **On a schedule.** Each project has a **Sync schedule** in its settings, which stays off until you choose **Enable schedule**. The default interval is 24 hours, and you can set it between 15 minutes and 7 days. Every 30 seconds, the worker checks for due schedules and queues up to 10 syncs at a time. It skips projects that are disconnected, unhealthy, unreachable by the signed-in account, or already syncing.
- **Where differences show up.** Changes made outside Soldeck appear on the project's **Map** tab under **Outside changes**. External resources (resources found in the project that Soldeck did not create) appear as "Existing in GCP"; see [Existing resources](existing-resources.md).

## Background work and the signed-in account

Because the worker acts as you, it starts work only while you are signed in.

- **Signed out.** No new work starts. Queued work stays untouched in the queue and starts on its own after you sign in. Jobs already running finish.
- **Another account in gcloud.** Suppose gcloud on this computer is signed in as a different account from the one you confirmed in Soldeck. Work pauses in the same way until you confirm the account in Soldeck.
- **Projects the account cannot reach.** The worker leaves them alone. Queued work for them waits until an account that can reach them signs in ([ADR 0006](adr/0006-show-only-reachable-projects.md)).

Background work covers:

- Scheduled syncs.
- Checking GitHub branches for new commits every 5 minutes, when a GitHub App is set up.
- Deploys started by a push.
- Changes you approved earlier.

### When Google Cloud is busy

Everything Soldeck does at once shares your account's per-minute read quotas in Google Cloud. When Google answers a read with "quota used up" (HTTP 429, or a 403 that says the rate limit was exceeded) or "briefly unavailable" (408 or 5xx), Soldeck waits and reads again: after 2, 5 and 10 seconds, longer when Google asks for it. One read takes at most 45 seconds in all, every try and every wait included (each try is cut to the time that is left, and a re-send after Soldeck refreshes your sign-in counts against the same 45 seconds), so a page that reads Google Cloud answers within about 45 seconds. This covers every read: IAM policies of projects, buckets, secrets and service accounts, permission checks, listings, the reads before a preview and the checks after an apply.

If a read still fails, the step stops and says what it could not read and what to do, for example "Soldeck could not read the IAM policy of projects/my-project (Resource Manager): Google Cloud is limiting requests from your account right now (HTTP 429, a per-minute quota), also after trying again for a while. Soldeck stopped here instead of going on without it. Wait a minute, then try again." Soldeck never goes on with a read it could not make.

A preview of a change (the plan) is made in the background, so it waits longer: when Google is still busy after a read's own tries, Soldeck makes the preview again a minute later, up to three more times, before the change fails with that message. Per-minute quotas usually clear within that time.

Changes are sent once, because a change that got no clear answer may have been made. The exceptions are changes Google itself guards against being made twice: uploads and deletes in Soldeck's records bucket (made only if the object is still the version Soldeck read), the BigQuery queries of the Billing page (Google runs a query with the same request ID once), and IAM policy changes and Cloud Run traffic changes that carry the version tag (etag) of what Soldeck just read. Google makes those only while the policy or service still has that tag, so Soldeck sends one again only when Google answered 429 or 503 (it did not make the change), never after a timeout or another error. If the tag no longer matches (HTTP 409 or 412), Soldeck does not send it again. After a resend, a 409 or 412 can mean that the first try did land behind its 503, so Soldeck reads the policy or service back: if it already holds what Soldeck sent, the change succeeded; if it holds something else, Soldeck says it changed, as it always has; if it cannot be read, the outcome is unknown and Soldeck checks again later instead of calling it rejected.

The database pages work the same way: when a read of Cloud SQL or Secret Manager stays busy, the page says what could not be read and to wait a minute (HTTP 503), instead of a general "request failed".

Every answer from Google Cloud is read the same way, whatever page or step asked. When Google refuses, Soldeck shows Google's reason in plain words: an API that is turned off ("The Cloud Scheduler API (cloudscheduler.googleapis.com) is turned off in … Turn it on in APIs, then try again.") or the permission your account is missing. Sometimes something between your computer and Google answers instead, for example a company proxy or a network sign-in page. Its answer is not Google's, so Soldeck does not show it. It says "Google Cloud answered HTTP 200 with something that is not JSON" (or "with an empty answer"), and that a proxy or network sign-in page may have answered. Soldeck never reads such an answer as "nothing there", so a page never shows billing as off or a list as empty because of it.

## One change at a time

Each environment runs one active change at a time. While a change is planning, waiting for approval or applying, Soldeck refuses any other change to that environment. The environment explains why, for example "A change to your GCP resources is waiting for your approval."

A running change also locks its project in the database, so other actions in that project must wait. OpenTofu's state lock protects the recorded state as well: for every OpenTofu command that can change the records, Soldeck puts the lock object next to them in the records bucket, runs OpenTofu, and removes exactly that lock once the command has ended, also when Soldeck had to stop it. Another Soldeck worker or OpenTofu run by hand waits for that lock like for any OpenTofu lock. You cannot confirm past any of these locks.

### When the worker stops in the middle of a change

A worker can be stopped while it changes Google Cloud: the computer crashes, loses power or sleeps, or the worker is ended in Task Manager. It cannot remove its lock then, and the OpenTofu program it started may even keep running for a while. Soldeck handles this itself:

- **The lock.** The lock names the worker and the install that took it, and the worker notes on this computer which OpenTofu program runs under it. A later worker of the same install on the same computer removes the lock once it can prove that nothing of that command still runs: the operating system's boot ID shows the computer was started again since the note was written (never the clock, which can be wrong after a start) and no process with a noted number runs now, or neither that worker nor its OpenTofu program runs any more. The note is kept in `.local/tofu-lock-holders` in the Soldeck folder, which only your user account writes; when it cannot be written, OpenTofu is not started. It removes exactly that lock (by its lock ID), so a lock someone takes in the meantime stays. A lock of OpenTofu run by hand, of another install or another computer, or one whose program Soldeck cannot prove has stopped, is never removed by itself; a change or a teardown that waits for recovery then offers **Release the lock and check again**, which releases exactly the lock it names once you confirm nothing else works on the environment (and says so first when Soldeck's note says the stopped worker's OpenTofu may still run) (see [Troubleshooting](troubleshooting.md#opentofus-lock-on-the-records-is-held)).
- **The change.** It waits for your decision. **Check again and continue** makes a fresh plan against Google Cloud. If Google Cloud already has everything the change needed, the change is finished. If something is not done yet, the change ends and says what is done and what is left; make the change again to finish it. Nothing is applied by the check itself.
- **Resources Google made that OpenTofu did not record.** The Google provider records a new resource only once Google's create operation finishes. If that operation fails or takes longer than the provider waits (a Cloud SQL instance can), or OpenTofu is stopped while it waits, Google may still make the resource. Whenever a plan after such an apply wants to create a resource with a fixed name again, Soldeck asks Google for it by name. Labels alone do not prove that the change made it: a Cloud SQL clone, for example, copies its source's labels. So Soldeck takes it into the records with `tofu import` only when it carries this environment's and this install's ownership labels (by the same rule as everywhere else in Soldeck) and Google's creation time of the resource lies within the apply that tried to create it, and Google did not refuse that apply with "already exists". That way the change can finish, trying again does not fail with "already exists", and deleting it in Soldeck deletes it in Google. A resource of that name that is not this environment's is never taken over; the message names it. One with this environment's labels that Soldeck cannot prove the change made (made before or after that apply, or a kind with no creation time, such as a service account or a Cloud Scheduler job) is left alone too, and the message says that it may be a copy. Soldeck asks only for names an unfinished change tried to create, so a new resource costs no extra step.

When an action has to wait, the page says so, for example "Waiting for the change that adds the database orders-db to finish in My project.", with a link to the running change. It retries the same request every 3 seconds and carries on by itself once the other change finishes. Click **Stop waiting** to give up; nothing has changed until then.

For API clients, this returns HTTP 409 with the code `waiting_for_change`, a `Retry-After` header and a `waitingFor` object (`kind`, `id`, `label`, `href`, `projectName`). That object is `null` when Soldeck cannot identify the running change. Send the same request again to retry.
