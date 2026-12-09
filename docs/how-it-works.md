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
| Web app | `apps/web` | A Next.js app that serves the pages you see and the API routes they call. It listens on `127.0.0.1` only. It saves what you ask for and puts work on the queue. For some pages, such as access, billing, buckets and jobs, it calls Google Cloud APIs directly. |
| Worker | `apps/worker` | A background process. It takes work from the queue, runs OpenTofu, and calls Google Cloud APIs. |
| Queue | `packages/db` | A job queue (pg-boss) stored in the same PostgreSQL database. There is no separate queue server. |
| Local database | `packages/db`, `docker-compose.yml` | PostgreSQL 16 in Docker, or your own PostgreSQL. It stores Soldeck's records. Numbered migration files in `packages/db/src/migrations` define its schema. |
| Shared rules | `packages/core` | Types, validation and plain-language messages shared by the web app and the worker. |
| OpenTofu | `infra/opentofu` | The `tofu` command on your computer, plus the modules Soldeck applies in your projects (`serverless-core`, `adopted-service`). |
| gcloud sign-in | outside the repository | gcloud's application sign-in on this computer. The web app, the worker and OpenTofu all act as that Google account. See [Signing in](signing-in.md). |
| Records bucket | in each project | One private Cloud Storage bucket per project, `<project-id>-soldeck-state`, holding Soldeck's record of what it created there. |

Run `pnpm start` to launch the web app and the worker together. The commands live in `scripts/soldeck`; see [Settings](settings.md#commands).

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
3. **Preview.** The worker picks up the job and turns on the Google Cloud APIs the change needs, unless you are removing a resource. On the first change in a project, it creates the records bucket. Then it runs `tofu plan` and saves the change preview in the records bucket.
4. **Approval.** In a Standard environment, the worker queues the apply right away. In a Protected environment, the preview waits for you (see [Approval](#approval)).
5. **Apply.** The worker runs `tofu apply` on the saved preview, so what gets applied matches what was previewed. Before applying, it checks that the recorded state has not changed since the preview was made. OpenTofu calls Google Cloud as you.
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
  W->>G: Turn on the APIs the change needs, create the records bucket if missing
  W->>T: tofu plan
  T->>G: Read current resources
  W->>G: Store the saved preview in the records bucket
  W->>D: Save the preview summary
  Note over B,D: Protected environment only: you type the environment name to approve
  W->>T: tofu apply on the saved preview
  T->>G: Create, change or delete resources
  W->>D: Mark the change done, add an Activity entry
  B->>A: Ask for progress
  A-->>B: Status, preview and log
```

### Approval

How approval works today:

- **Standard environment.** There is no separate approval step. The worker applies the preview as soon as it finishes planning. The confirmations you gave in the form count as your approval.
- **Protected environment.** The change pauses with the status **Awaiting approval**. The environment shows the preview and this prompt: "This is a Protected Environment. Review the change preview, then type the Environment name to apply it." Click **Apply change** to proceed, or **Apply destructive change** when the preview deletes something. Only then does Soldeck queue the apply.
- **Protection turned on in between.** Suppose an environment becomes Protected after a change is planned, but before it runs. The worker holds the change for approval instead of applying it.
- **Database password switch-over.** Soldeck also holds a change prepared for a database password switch-over. You approve it on the database page instead of in the environment.

A change waiting for approval still counts as the environment's active change. Soldeck refuses any other change to that environment until you apply it or it ends.

### The log and Activity

Each change stores its preview, its status and, when it failed, the reason. Its preview also lists setup steps the worker ran along the way:

- "Soldeck created the bucket ... It is private." for the records bucket.
- "Soldeck turned on ... for this change." for each API.

The environment shows running work as it happens. **Activity** keeps the history: per environment on the **Activity** tab, and for everything under **Activity** in the sidebar.

## What goes through OpenTofu and what does not

Soldeck uses OpenTofu for the structure of managed resources and calls Google APIs directly for everything else ([ADR 0002](adr/0002-hybrid-opentofu-and-gcp-apis.md)).

| Through OpenTofu (preview, then apply) | Straight to Google APIs |
|---|---|
| Creating, changing and removing managed resources: services, jobs and their schedules, databases, secrets (the container, not the value), and buckets | Reading data: sync, the project map, your permissions, status, logs and metrics |
| The service accounts (Google Cloud identities) for those workloads, and the private network a database needs | Deployments: building from GitHub, creating new revisions (deployed versions of a service), and splitting traffic |
| Tearing down an environment | Day-to-day actions such as backups, running a job, and rotating a secret value |
| Taking over an existing service (an import) | Creating, deleting and restoring a project; the records bucket; turning APIs on; the Access, APIs and billing pages; deleting external resources Soldeck did not create |

Deployments change a service outside OpenTofu. To avoid undoing a deploy, the OpenTofu module ignores the image a service or job runs and a service's traffic split. Soldeck never gives secret values to OpenTofu.

## Where state and records are kept

| Place | What is there |
|---|---|
| Local PostgreSQL (the Docker volume `postgres-data`, or your `DATABASE_URL`) | Your projects, environments, managed resources and their settings, what a sync found, changes, deployments, operations, Activity, the queue, the install id, and the email of the signed-in account. No tokens and no secret values. |
| The records bucket in each project (`<project-id>-soldeck-state`, with a short suffix if that name is taken) | OpenTofu state for each environment, saved change previews, a record of the access bindings Soldeck gave workloads, and a small file per environment naming the Soldeck install that manages it. |
| gcloud's credential file (`application_default_credentials.json` in gcloud's configuration folder) | Your Google sign-in. gcloud writes it; Soldeck only reads it and keeps access tokens in memory. |
| A temp folder (`soldeck-work` in the system temp folder) | Working files for an OpenTofu run. Soldeck deletes each run's working folder when the run ends. A folder left behind by a crash or a power cut is deleted the next time the worker makes a working folder, once it is a day old. |
| `.env` in the repository root | Your settings. No sign-in secret. |
| Your browser | Display choices only, such as privacy on screen and the last region you chose. |

Running `pnpm backup` creates a `backups/` folder. See [SECURITY.md](../SECURITY.md#what-soldeck-stores) and [Backup and restore](backup-and-restore.md) for more.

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

## One change at a time

Each environment runs one active change at a time. While a change is planning, waiting for approval or applying, Soldeck refuses any other change to that environment. The environment explains why, for example "A change to your GCP resources is waiting for your approval."

A running change also locks its project in the database, so other actions in that project must wait. OpenTofu's state lock protects the recorded state as well: for every OpenTofu command that can change the records, Soldeck puts the lock object next to them in the records bucket, runs OpenTofu, and removes exactly that lock once the command has ended, also when Soldeck had to stop it. Another Soldeck worker or OpenTofu run by hand waits for that lock like for any OpenTofu lock. A lock Soldeck did not take is never removed; the message says who holds it and how to release it (see [Troubleshooting](troubleshooting.md#opentofus-lock-on-the-records-is-held)). You cannot confirm past any of these locks.

When an action has to wait, the page says so, for example "Waiting for the change that adds the database orders-db to finish in My project.", with a link to the running change. It retries the same request every 3 seconds and carries on by itself once the other change finishes. Click **Stop waiting** to give up; nothing has changed until then.

For API clients, this returns HTTP 409 with the code `waiting_for_change`, a `Retry-After` header and a `waitingFor` object (`kind`, `id`, `label`, `href`, `projectName`). That object is `null` when Soldeck cannot identify the running change. Send the same request again to retry.
