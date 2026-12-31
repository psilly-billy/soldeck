# Run jobs and schedules

This page helps you create a Cloud Run job, deploy an image to it, run it now or on a schedule, and read its run history.

> **In short**
> - Create a job with **New resource → Job**, then put your image on it with **Deploy image**, or connect a GitHub repository on the **Deployments** tab.
> - Choose **Run job** to run it once, with optional one-off overrides.
> - Enter a five-field cron expression in **Schedule** and choose a **Time zone** (defaults to UTC) to run it on a schedule.
> - Jobs take plain **Environment variables**, and receive secrets, databases and buckets through bindings, like services.
> - Schedules you made elsewhere can be listed, paused, resumed and deleted, not created or edited.

A **managed job** is a Cloud Run job Soldeck created. An **external job** was found in the project and is labelled **Existing in GCP** (see [Existing resources](existing-resources.md)). An **execution** is one run of a job.

## Create a job

1. In an environment, choose **New resource → Job** (needs `run.jobs.create`).
2. Fill in the settings (see [Job settings](#job-settings-and-allowed-values)) and save. Soldeck creates the job with a placeholder image.

## Deploy an image to a job

1. Open the job's **Settings** tab and choose **Deploy image** under **Container image**.
2. Enter the image under **Image to deploy**: an Artifact Registry image, or a public image from Docker Hub, ghcr.io or quay.io, by tag or digest. The field lists tags and shows the digest a tag points to now (see [Choose an image to deploy](images-and-registries.md)).
3. Type the same image again to confirm. On a Protected environment, type the environment name instead.
4. Choose **Confirm deploy**.

Soldeck deploys the digest, so the job keeps running the same image when the tag moves later. New executions run the new image; running ones keep the old one. The **Container image** panel shows the image with its tag, for example "nginx:1.27 (sha256:ab12cd34ef56…)".

A ghcr.io or quay.io image is pulled through a small Artifact Registry repository in your project. The first time in a region, Soldeck asks "Are you sure?" before the deploy creates it (see [Images from ghcr.io and quay.io](images-and-registries.md#images-from-ghcrio-and-quayio)).

### Deploy a job from GitHub

A job has no Git source control on its own page. Open the environment's **Deployments** tab, find the job under **Sources**, and choose **Connect repository** (or **Configure** once it has one). See [Deploys from GitHub](github-deploys.md) for what a build needs and creates.

## Run a job now

1. Choose **Run job** in the job page header (needs `run.jobs.run`).
2. Set one-off overrides if you need them; the saved job does not change:
   - **Target container**: when the job has several containers and you override arguments or variables.
   - **Container arguments**: **Inherit job defaults**, **Clear arguments (empty)**, or **Custom arguments** (one per line, up to 100).
   - **Environment variable overrides**: **Add env var** (up to 100).
   - **Task count override**: `1` to `10000`.
   - **Timeout override (seconds)**: `1` to `604800`.
3. For an external job, tick the authorisation checkbox. When the job belongs to a Protected environment (or affects a project hosting one), type the environment names shown.
4. Choose **Run execution**.

## Read run history and logs

The **Executions** tab lists executions with status (**Succeeded**, **Running**, **Failed**, **Cancelled**, **Unknown**), task counts, duration and start time.

- Choose **Cancel** on a **Running** execution to stop it. Soldeck asks first if the job is external or the environment is Protected.
- Choose **Logs** on an execution to read its log entries below. Filter by **All**, **Warnings+** or **Errors+**; 50 entries per page with **Load more logs**, up to 7 days back. Needs `logging.logEntries.list`.

To get an email when a managed job's run fails, add an alert from the **Alerts** panel on its **Overview** tab or **New resource → Alert**. See [Alerts and uptime checks](alerts.md).

## Adding and managing a schedule

1. Edit the job, enter a five-field cron expression in **Schedule** (for example `0 2 * * *` for 02:00 every day), and choose a **Time zone** (defaults to **UTC**, or any IANA time zone such as `Europe/Bucharest` or `America/New_York`).
2. Save. Soldeck creates a Cloud Scheduler job in the project's default region, in the chosen time zone (`Etc/UTC` by default), that calls the job's `:run` endpoint. Cron fields follow wall-clock time in that zone, including daylight saving.
3. Open the job's **Schedule** tab to see the trigger. Choose **Pause** or **Resume**, then **Confirm pause** or **Confirm resume**.

To remove the schedule, clear **Schedule**; Soldeck asks you to tick a box under **Confirm these changes** before it deletes the trigger. Adding a schedule turns the Cloud Scheduler API on when the change is applied, as the preview says.

### Cron rules

| Field | Values |
|---|---|
| Minute | `0`–`59` |
| Hour | `0`–`23` |
| Day of month | `1`–`31` |
| Month | `1`–`12` |
| Day of week | `0`–`7` (`0` and `7` are Sunday) |

- Each field takes numbers, `*`, ranges (`1-5`), lists (`1,15`) and steps (`*/15`, `5/10`). Names such as `MON` are not accepted.
- A step is at most the field's highest value (`*/12` for months, `*/31` for days of the month, `*/7` for days of the week).
- Soldeck refuses the schedules Cloud Scheduler was seen to refuse, including a date that never exists such as `0 0 31 4 *` (31 April), also with a day of week (`0 3 31 4 1`). Should Cloud Scheduler still refuse one when the change is applied, the change fails and says what was and was not applied.

## Edit or delete a job

- **Edit**: open **Settings → Edit configuration** on a managed job, or use the menu in **Resources** (needs `run.jobs.update`). Saving prepares a change preview. On a Protected environment, or one that reviews changes, it waits for your approval on **Activity** (see [Safety and permissions](safety-and-permissions.md)). External jobs are read-only.
- **Delete**: open **Settings** and choose **Delete job…**, or use the menu (needs `run.jobs.delete`). Soldeck deletes the job, its execution history and its schedule, and removes it from any secrets, databases, buckets, topics and alerts it was attached to so a new job with the same name gets nothing until you attach it again. On a Protected environment, or one that reviews changes, it waits for your approval on **Activity**. For an external job, use **Delete job…** under **Delete job from Google Cloud** (see [Existing resources](existing-resources.md)).

## Reference

### Job settings and allowed values

| Setting | Allowed values | Default |
|---|---|---|
| **Name** | 1 to 48 lower-case letters, numbers or hyphens; starts with a letter, ends with a letter or number. Cannot be changed later. | Required |
| **Command** | Optional entrypoint override, one element per line. | Image entrypoint |
| **Arguments** | Optional, one per line. | Blank |
| **Schedule** | Optional five-field cron expression. | On demand only |
| **Time zone** | Shown when **Schedule** is set. Any IANA time zone Cloud Scheduler knows (such as `Europe/Berlin` or `America/New_York`). | **UTC** (`Etc/UTC`) |
| **CPU** | `1 vCPU`, `2 vCPU`, `4 vCPU` or `8 vCPU`. | `1 vCPU` |
| **Memory** | `512Mi`, `1Gi`, `2Gi`, `4Gi`, `8Gi`, `16Gi` or `32Gi`. `1 vCPU` takes `512Mi` to `2Gi`, `2 vCPU` takes `512Mi` to `8Gi`, `4 vCPU` takes `2Gi` to `16Gi`, and `8 vCPU` takes `4Gi` to `32Gi`. | `512Mi` |
| **Maximum retries** | Optional, `0` to `10` per failed task. | Not set ([Cloud Run task retries](https://docs.cloud.google.com/run/docs/configuring/max-retries)) |
| **Task timeout** | Optional, `1` to `86400` seconds (24 hours). | Not set ([Cloud Run task timeout](https://docs.cloud.google.com/run/docs/configuring/task-timeout)) |
| **Environment variables** | Up to 100 pairs (**Add variable**). Names up to 255 characters, starting with a letter or underscore; values up to 32 KiB. `PORT`, `K_*`, `CLOUD_RUN_*`, `SOLDECK_*` and `X_GOOGLE_*` are reserved. All together at most 512 KiB (a quote, backslash or line break counts as two bytes, another control character as six). Keep a large value in a secret. | None |
| **External databases** | Up to 16 synced external Cloud SQL databases. | None |

Plain variables are visible to anyone who can read the job's configuration, and are stored in Soldeck's records bucket. For passwords and keys, bind a secret (see [Secrets](secrets.md)). To bind databases, secrets and buckets, open those resources' forms. Deleting a job also removes it from the secrets, databases and buckets it was attached to, so a new job with the same name gets nothing.

### The job page

| Tab | What it holds |
|---|---|
| **Overview** | **Live job configuration**: task count, parallelism, retries, timeout, service account, containers (image, variable names, secret references), secret volumes, and **Alerts** (managed jobs). |
| **Executions** | **Execution history** (25 per page, **Load more executions**) and **Execution logs**. Jobs have no separate Logs & Metrics tab. |
| **Schedule** | **Cloud Scheduler triggers** for this job, with cron expression, time zone, state, and **Pause** / **Resume**. |
| **Settings** | **Edit configuration**, **Container image** (**Deploy image**) and **Delete job…**. |

### Service accounts

| Account | Name | What it may do |
|---|---|---|
| Runtime account (the identity the job runs as) | `sdw-` and 26 hex characters | Only what its bound secrets, buckets and databases need. |
| Scheduler caller (scheduled jobs only) | `sds-` and 26 hex characters | `roles/run.invoker` on this one job. |

See [Services and jobs: identities, recovery and traffic](service-operations.md#workload-service-accounts).

### Schedules Soldeck did not create

A sync finds Cloud Scheduler jobs in every location as external resources. Soldeck never creates or edits a standalone schedule.

- A schedule that starts a job an environment manages appears on that environment's **Resources** tab (filter **Schedules**). Others appear on the project's **Map** under **Not in any environment**.
- A schedule has no detail page. Its row shows the cron expression, time zone, state (**Enabled**, **Paused**, **Disabled** or **Last change failed**) and what it calls. For HTTP targets Soldeck strips query strings, user names, passwords, headers and request bodies before storing anything.
- Choose **Delete schedule…** (needs `cloudscheduler.jobs.delete`). If an external schedule targets a job you open, you can **Pause** or **Resume** it from that job's **Schedule** tab.

## What can go wrong

| Symptom | Fix |
|---|---|
| **Pause** or **Resume** says the Cloud Scheduler API is turned off | Turn on `cloudscheduler.googleapis.com` in **APIs**, then try again. |
| **Schedule lookup was partial** | The tab reads every Cloud Scheduler location of the project, several at a time; some could not be read in time, so the list may miss a trigger. Open the tab again. |
| The schedule is refused when you save | Check the [cron rules](#cron-rules). |
| An execution failed | Open **Logs** on it. For deploy and build failures, see [Fix a deploy or build](fix-deploys.md). |
| A change waits for you on a Standard environment | It would set back a setting changed outside Soldeck. See below. |

## How it works

### Changes made outside Soldeck

Soldeck changes only the environment variables it set on a job: the ones listed on the job in Soldeck now or at its last applied change, the ones it injects for bound secrets, and the external databases variable. A variable Soldeck tried to set in an apply that failed, stopped or was abandoned counts as Soldeck's until the next successful apply.

- A variable added in the console or with `gcloud run jobs update --update-env-vars` is kept by every later change, also one that deletes another resource. The preview says so ("Job nightly keeps the variable DEBUG, set outside Soldeck."). Values never appear.
- To take over such a variable, add it in Soldeck with the same name.
- Other settings changed in the console, such as memory or the task timeout, are set back by the next change. The preview names each one first, and the change waits for your approval.

## Related pages

- [Services](services.md): image forms and bindings work the same way.
- [Deploys from GitHub](github-deploys.md): builds.
- [Secrets](secrets.md), [Databases](databases.md), [Buckets](buckets.md): what you can bind.
- [Alerts and uptime checks](alerts.md): email alerts when a managed job run fails.
- [Existing resources](existing-resources.md): jobs and schedules you made elsewhere.
