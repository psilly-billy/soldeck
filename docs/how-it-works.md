# How Soldeck works

This page shows the parts of Soldeck, how a change moves from a click to Google Cloud, where Soldeck keeps its records, and what runs in the background.

> **In short**
> - Soldeck runs on your computer: a web app, a background worker and a local PostgreSQL database.
> - A change to a managed resource (one Soldeck created) goes through OpenTofu, a tool that previews a change before it applies it.
> - Day-to-day actions and reads go straight to Google Cloud APIs, as your signed-in Google account.
> - Each environment runs one change at a time. Background work pauses while you are signed out.
> - The detailed rules (provider cache, lock recovery, retries) are in [Soldeck internals](internals.md).

## The parts

| Part | Where it lives | What it does |
|---|---|---|
| Web app | `apps/web` | A Next.js app: the pages and the API routes they call. It listens on `127.0.0.1` only, saves what you ask for and queues work. Some pages, such as access, billing, buckets and jobs, call Google Cloud APIs directly. |
| Worker | `apps/worker` | A background process. It takes work from the queue, runs OpenTofu and calls Google Cloud APIs. |
| Queue | `packages/db` | A job queue (pg-boss) stored in the same PostgreSQL database. There is no separate queue server. |
| Local database | `packages/db`, `docker-compose.yml` | PostgreSQL 16 in Docker, or your own PostgreSQL. It stores Soldeck's records. Numbered migration files in `packages/db/src/migrations` define its tables. |
| Shared rules | `packages/core` | Types, validation and plain-language messages shared by the web app and the worker. |
| Google Cloud calls | `packages/gcp` | The code that calls Google Cloud APIs as your Google account, shared by the web app and the worker. In fake cloud mode (`SOLDECK_USE_FAKE_CLOUD=true`) fake adapters answer instead; they live in the `fakes/` folders. |
| OpenTofu | `infra/opentofu` | The `tofu` command on your computer, plus the modules Soldeck applies in your projects (`serverless-core`, `adopted-service`). |
| gcloud sign-in | outside the repository | gcloud's application sign-in on this computer. The web app, the worker and OpenTofu all act as that Google account. See [Signing in](signing-in.md). |
| Records bucket | in each project | One private Cloud Storage bucket per project, `<project-id>-soldeck-state`, holding Soldeck's record of what it created there. |

`pnpm start` runs the web app and the worker together. It builds the web app first when its files changed since the last build, or it was never built ([ADR 0013](adr/0013-serve-a-production-build.md)). `pnpm dev` runs the development server instead, for work on Soldeck itself. The commands live in `scripts/soldeck`; see [Settings](settings.md#commands).

The diagram shows which part talks to which. Dotted lines mean "reads the sign-in from".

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

The decisions behind this layout are [ADR 0001](adr/0001-byoc-control-plane.md), [ADR 0004](adr/0004-typescript-monorepo-and-postgres-queue.md) and [ADR 0005](adr/0005-act-as-the-signed-in-google-account.md).

## What goes through OpenTofu and what does not

Soldeck uses OpenTofu for the structure of managed resources and calls Google APIs directly for everything else ([ADR 0002](adr/0002-hybrid-opentofu-and-gcp-apis.md)). The diagram shows which path a click takes.

```mermaid
flowchart TD
  Click["You ask Soldeck to do something"] --> Q1{"Create, change or delete a managed resource?"}
  Q1 -->|Yes| Change["A change: OpenTofu makes a preview, the worker applies it"]
  Q1 -->|No| Q2{"A day-to-day action, such as a deploy, traffic, a backup, running a job or a secret value?"}
  Q2 -->|Yes| Op["An operation: the dialog shows its whole effect, and sending it is your approval"]
  Q2 -->|No| Direct["A read, or a page such as Access, APIs or billing: a Google API call as you"]
```

| Through OpenTofu (preview, then apply) | Straight to Google APIs |
|---|---|
| Creating, changing and removing managed resources: services, jobs and their schedules, databases, secrets (the container, not the value), buckets, topics and alerts | Reading: sync, the project map, your permissions, status, logs and metrics |
| The service accounts (Google Cloud identities) for those workloads, the private network (and private DNS zone) a database or private service calls need, and the environment's HTTPS load balancer with optional Cloud Armor firewall policies or Cloud CDN caching for services with domains | Deployments: building from GitHub, creating new revisions (deployed versions of a service), and splitting traffic |
| Tearing down an environment | Day-to-day actions such as backups, running a job, rotating a secret value, and clearing a service's domain cache |
| Taking over an existing service (an import) | Creating, deleting and restoring a project; the records bucket; turning APIs on; the Access, APIs and billing pages; deleting external resources Soldeck did not create |

- Deployments change a service outside OpenTofu. So that OpenTofu does not undo a deploy, the module ignores the image a service or job runs and a service's traffic split.
- Soldeck never gives secret values to OpenTofu.
- A change to a service's settings gives it a new revision that runs the image of the last deploy. Soldeck rolls it out like a deploy of that image; see [Settings changes and traffic](service-operations.md#settings-changes-and-traffic).

### The Google provider

OpenTofu acts through a provider, a program it downloads: `hashicorp/google`, version 7.21.0. Its checksums are committed in each module's lock file, and every `tofu init` refuses a download that does not match. The worker downloads it once into `.local/opentofu-providers` in the Soldeck folder (about 137 MB unpacked); you can delete that folder while no change is running. The details are in [Soldeck internals](internals.md#the-google-provider-and-its-cache) and [ADR 0015](adr/0015-pinned-provider-and-shared-provider-cache.md).

## How a change travels

This is the path of a change that adds, edits or removes a managed resource, such as a new service.

1. **Request.** You submit a form and the page calls an API route. The route checks that the request comes from this computer and that you are signed in. It validates your input and asks for confirmation when an action is risky (see [Safety and permissions](warnings-and-refusals.md#warnings-you-can-confirm)).
2. **Record and queue.** In one database transaction, the web app saves the resource you asked for and creates a change with the status **Planning**. It also adds an Activity entry and puts a job on the queue.
3. **Preview.** The worker runs `tofu plan`, which only reads Google Cloud, and saves the change preview in the records bucket. When the change waits for your approval, the preview changes nothing: the worker names the APIs the change needs that are off, and if the project has no records bucket yet it asks you to approve creating it first. When the change does not wait, the worker turns those APIs on and creates the bucket at once, because your request already counted as your approval.
4. **Approval.** An environment that reviews changes, and every Protected environment, holds the preview for you (see [Approval](#approval)). Otherwise the apply is queued at once.
5. **Apply.** The worker turns on the APIs the preview named, then runs `tofu apply` on the saved preview, so what is applied is what you saw. It first makes the checks in the table below. OpenTofu calls Google Cloud as you. Afterwards a follow-up step checks the Cloud SQL access of each service and job.
6. **Result.** The worker marks the change **Succeeded** or **Failed**, records Google's reason if it failed, and adds an Activity entry.

While OpenTofu runs (steps 3 and 5 can take many minutes), the worker keeps no database transaction open. It notes on the change that it is working on it, for 5 minutes at a time, renewed every 30 seconds, and records the result only if no other run has taken the change over. A worker that stopped is taken over once its note runs out. Meanwhile, changes to the same project's settings, access, APIs or billing, or to the environment, answer "Waiting for <that change> to finish" as before.

The checks before an apply:

| Situation | What the worker does |
|---|---|
| Always | Checks that the recorded state has not changed since the preview was made. |
| You approved more than a minute after the preview was made | Plans again and compares what it reads now with what the preview read. |
| The preview was made while an API its resources need was off (the preview says so) | Turns the API on first, then always plans again. It applies only when the new plan is exactly the same, including the image Soldeck deployed since and whether a database is stopped. |
| A resource changed in between, or the preview is more than 7 days old | Applies nothing. Makes a new preview of the same change, says why at its top, and waits for you again. |

The sequence below shows the same path, from the form to the finished change.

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

Whether a change waits for you, what you click, and what Protected environments add is explained in one place: [Reviewing and approving changes](safety-and-permissions.md#reviewing-and-approving-changes). The rule behind it ([ADR 0009](adr/0009-nothing-changes-before-approval.md)): Soldeck waits before it does something you have not seen. A change to resources is previewed only after you ask for it, so it waits. A deploy, rollback, traffic move or other operation shows its whole effect in the dialog before you send it, so sending it is the approval.

### The log and Activity

Each change stores its preview, its status and, when it failed, Google's reason. The environment shows running work as it happens. **Activity** keeps the history: per environment on the **Activity** tab, and for everything under **All activity** in the sidebar.

The preview first lists setup steps:

- "When you apply this change, Soldeck turns on ... It is off now." for each API a waiting change needs. Nothing is turned on before you approve.
- "Soldeck created the bucket ... It is private." for the records bucket.
- "Soldeck turned on ... for this change." for each API a change that does not wait turned on.
- For the first GitHub deploy of a service in a project, the setup Soldeck does when you apply: the Cloud Build and Artifact Registry APIs, the image repository, the source bucket and the access grant for the build.

Then, under each resource it creates, updates or replaces, the preview lists what changes, in plain words, with units and both values:

```text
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

Soldeck reads these lines from the saved plan, so they are what the apply does.

- Each resource is named by the name you gave it. A service's or job's own service account and access grants are named by that service or job.
- A setting Soldeck has no plain name for is counted ("and 1 other setting"), never left out and never shown by its internal name.
- Environment variables are named, never their values. A container command or arguments, and any value OpenTofu marks sensitive, read "changed". Other values, such as labels, database flags and descriptions, are shown as they are, so do not put secrets in them.

The full wording rules are in [Soldeck internals](internals.md#how-the-preview-is-worded).

**Changes made outside Soldeck.** A change that would set back or remove something changed outside Soldeck waits for you in every environment, also one that does not review its changes. Its preview starts by saying so, and names each such setting in plain words with both values where it can ("storage is 20 GB in Google Cloud, changed outside Soldeck. This change sets it to 50 GB."). Your own edits in Soldeck never count. What an earlier change that failed or stopped left behind is named the same way, with how to keep it. How Soldeck finds these is in [Soldeck internals](internals.md#how-the-preview-finds-outside-changes).

## Where state and records are kept

The diagram shows what stays on your computer and what lives in each project.

```mermaid
flowchart LR
  subgraph Computer["This computer"]
    DB[("Local database: projects, environments, history, queue")]
    Backups["backups/ folder"]
    Env[".env settings file"]
    Key["Access key file"]
    Gcloud["gcloud sign-in file"]
    Local[".local/ folder: provider cache, build log, lock notes"]
  end
  subgraph Project["Each Google Cloud project"]
    Bucket[("Records bucket: OpenTofu state, saved previews, records copy, install file")]
  end
  DB -->|"records copy, when records change"| Bucket
```

| Place | What is there |
|---|---|
| Local PostgreSQL (the Docker volume `postgres-data`, or your `DATABASE_URL`) | Your projects, environments, managed resources and their settings, what a sync found, changes, deployments, operations, Activity, the queue, the install id, and the email of the signed-in account. No tokens and no secret values. |
| The records bucket in each project (`<project-id>-soldeck-state`, with a short suffix if that name is taken) | OpenTofu state for each environment, saved change previews, a record of the access bindings Soldeck gave workloads, a small file per environment naming the Soldeck install that manages it (`install.json`), and the [records copy](#records-copy). |
| `backups/` in the Soldeck folder | Backups of the local database: daily, before a schema upgrade, and from `pnpm backup`. See [Backup and restore](backup-and-restore.md). |
| `.env` in the Soldeck folder | Your settings, including the local database password and any GitHub App secrets. No Google sign-in. |
| The access key folder (`%LOCALAPPDATA%\Soldeck` on Windows, `~/Library/Application Support/Soldeck` on macOS, `~/.config/soldeck` elsewhere) | The key every request must carry. See [Signing in](signing-in.md#link-your-browser-once). |
| gcloud's credential file (`application_default_credentials.json` in gcloud's configuration folder) | Your Google sign-in. gcloud writes it; Soldeck only reads it and keeps access tokens in memory. |
| `.local/` in the Soldeck folder | The OpenTofu provider cache (`opentofu-providers`), the last build's output (`logs/web-build.log`) and the worker's lock notes (`tofu-lock-holders`). |
| `soldeck-work` in the system temp folder | Working files of one OpenTofu run, deleted when it ends (or a day later, after a crash). |
| Your browser | Display choices only, such as privacy on screen and the last region you chose, and the access cookie. |

What each file holds, and who can read it, is in [SECURITY.md](../SECURITY.md#what-soldeck-stores).

### Records copy

The worker keeps a copy of each environment's records in the records bucket, next to its OpenTofu state. If the local database is lost, a new install can rebuild the environment from it ([Rebuilding from the records copy](rebuild-from-records.md)).

- It holds every resource's settings, never secret values, tokens or Activity. It is written within about 15 seconds of a change to the records, and never over a newer copy.
- The environment page has a **Records copy** line: when the copy was last saved, or why it could not be saved and what to do. It updates while the page stays open.

The full rules are in [Soldeck internals](internals-records-and-reach.md#the-records-copy-in-detail) and [ADR 0016](adr/0016-records-copy-in-project.md).

## Sync and outside changes

A sync reads what is in your project and compares it with Soldeck's records. It is read-only. It lists services, jobs, databases, secrets, buckets and Cloud Scheduler jobs.

- **By hand.** Click **Sync** in the project.
- **On a schedule.** Each project has a **Sync schedule** in its settings, off until you choose **Enable schedule**. The default interval is 24 hours; you can set it between 15 minutes and 7 days.
- **Where differences show up.** Changes made outside Soldeck appear on the project's **Map** tab under **Outside changes**. Resources found in the project that Soldeck did not create appear as "Existing in GCP"; see [Existing resources](existing-resources.md).

## Background work and the signed-in account

Because the worker acts as you, it starts work only while you are signed in.

- **Signed out.** No new work starts. Queued work stays in the queue and starts on its own after you sign in. Work already running finishes.
- **Another account in gcloud.** If gcloud on this computer is signed in as a different account from the one you confirmed in Soldeck, work pauses the same way until you confirm the account in Soldeck.
- **Projects the account cannot reach.** The worker leaves them alone. Queued work for them waits until an account that can reach them signs in ([ADR 0006](adr/0006-show-only-reachable-projects.md)).

What the worker does in the background:

| Work | How often | What it touches |
|---|---|---|
| Scheduled syncs | Looks for due schedules every 30 seconds and starts up to 10 at a time; skips disconnected, unhealthy, unreachable or already syncing projects | Reads the project |
| Checking GitHub branches for new commits | Each branch every 5 minutes, when a GitHub App is set up | GitHub; starts a deploy for a new commit |
| Deploys started by a push, and changes you approved | When they are queued | The project |
| Records copy | Every 15 seconds, writing only copies whose records changed | The records bucket |
| Sign of life for other installs | Every 3 hours | `install.json` in the records bucket |
| Image cleanup check | Every hour, while you are signed in | Image repositories with Soldeck's cleanup rules; see [Services](services.md) |
| Daily backup | Looks every hour (first 2 minutes after the start) and takes one when the newest is a day old | `backups/` on this computer |
| Lost-work check | Every minute | Work whose worker stopped is marked failed or set to wait for your decision, so nothing shows as running for ever |
| Restore dates of deleted projects | Every hour | Reads deleted projects from Google |
| Worker heartbeat | Every 15 seconds | The local database; **System health** uses it to show whether the worker runs |

## When Google Cloud is busy

Everything Soldeck does at once shares your account's per-minute read quotas in Google Cloud.

- **Reads are tried again.** When Google answers "quota used up" (HTTP 429) or "briefly unavailable", Soldeck waits and reads again. One read takes at most 45 seconds in all, so a page answers within about 45 seconds.
- **A read that still fails stops the step.** The message says what Soldeck could not read and what to do, for example "Wait a minute, then try again." Soldeck never goes on without a read.
- **A change preview waits longer:** Soldeck makes it again a minute later, up to three more times. Per-minute quotas usually clear within that time.
- **Changes are sent once**, because a change that got no clear answer may have been made. The few exceptions Google guards against doubles are in [Soldeck internals](internals-records-and-reach.md#reads-and-resends-to-google-cloud).
- **Database pages** say what could not be read and to wait a minute (HTTP 503), instead of a general "request failed".

When Google refuses, Soldeck shows Google's reason in plain words, such as an API that is turned off or the permission your account is missing. When something else answers instead, such as a company proxy or a network sign-in page, Soldeck says "Google Cloud answered HTTP 200 with something that is not JSON" and never reads it as "nothing there".

## One change at a time

Each environment runs one active change at a time. While a change is planning, waiting for approval, applying or waiting for your decision, Soldeck refuses another change to that environment, and says why, for example "A change to your GCP resources is waiting for your approval."

A running change also locks its project, so other actions in that project wait. OpenTofu's own lock on the records protects the recorded state. You cannot confirm past any of these locks.

When an action has to wait for a running change, the page says so, tries again every 3 seconds and carries on by itself; see [Waiting for a running change](safety-and-permissions.md#waiting-for-a-running-change).

### When the worker stops in the middle of a change

The computer can crash, lose power or sleep while the worker changes Google Cloud. Soldeck then:

- **The change** waits with the status **Needs your decision**. **Check again and continue** makes a fresh plan against Google Cloud. If everything is done, the change is finished; if not, it ends and says what is done and what is left. Nothing is applied by the check itself.
- **The lock** is removed by a later worker of the same install once it can prove nothing of the stopped command still runs. Otherwise the change offers **Release the lock and check again**. See [OpenTofu's lock on the records is held](fix-opentofu.md#opentofus-lock-on-the-records-is-held).
- **A resource Google made but OpenTofu did not record** (a slow Cloud SQL create, for example) is taken into the records only when Soldeck can prove this change made it.

The exact rules are in [Soldeck internals](internals.md#when-a-worker-stops-in-the-middle-of-a-change).

## Related pages

- [Safety and permissions](safety-and-permissions.md): approval, Protected environments, warnings and refusals.
- [Soldeck internals](internals.md): provider cache, locks, recovery, records copy rules.
- [Backup and restore](backup-and-restore.md) and [Rebuilding from the records copy](rebuild-from-records.md).
- [Glossary](../CONTEXT.md): the words this page uses.
