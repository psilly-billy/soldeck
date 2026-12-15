# Jobs and schedules

This guide explains how you create, configure, run, inspect, schedule, edit and delete Cloud Run jobs in Soldeck. It also explains how Soldeck handles Cloud Scheduler triggers it did not create. For workload service account internals, see [Services and Jobs internals](service-operations.md).

## In short

- A managed job is a Cloud Run job that Soldeck created; an external job was found in the project and is labelled Existing in GCP.
- You can run a job on demand with one-off overrides, or run a managed job on a UTC cron schedule.
- Managed jobs, like managed services, support plain environment variables alongside bound secrets, databases and buckets.
- You can inspect execution history and logs, cancel running executions, and pause or resume Cloud Scheduler triggers.

## Creating a Job

Inside an environment workspace, choose **New resource → Job**. Your Google account needs `run.jobs.create`. Soldeck creates the Cloud Run job through OpenTofu with a placeholder container image.

To deploy your own container image to that managed job:

- Open the job's **Settings** tab and choose **Deploy image** under **Container image**.
- Enter the image under **Image to deploy**: an Artifact Registry image or a public image from Docker Hub, ghcr.io or quay.io, by tag or digest. A ghcr.io or quay.io image is pulled through a small Artifact Registry repository in your project; the field says so before you deploy, and the first time in a region Soldeck asks "Are you sure?" before the deploy creates it (see [Images from ghcr.io and quay.io](services.md#images-from-ghcrio-and-quayio)). The field lists the repository's tags and shows the digest a tag points to now, as described in [Choosing the image](services.md#choosing-the-image). Soldeck deploys that digest, so the job keeps running the same image when the tag moves later.
- Type the same image reference again to confirm it. On a Protected environment, type the environment name instead.
- Choose **Confirm deploy**.

New executions run the updated image. Executions that are already running keep their previous image. The **Container image** panel shows the running image with the tag it was deployed from, for example "nginx:1.27 (sha256:ab12cd34ef56…)".

## Job settings and allowed values

| Setting | Allowed values | Default |
|---|---|---|
| **Name** | 1 to 48 lower-case letters, numbers or hyphens; starts with a letter, ends with a letter or number. Cannot be changed after creation. | None (required) |
| **Command** | Optional container entrypoint override, one element per line. | Blank (uses image entrypoint) |
| **Arguments** | Optional container arguments, one per line. | Blank |
| **Schedule** | Optional five-field cron expression in UTC (`Etc/UTC`), for example `0 2 * * *`. | Blank (on demand only) |
| **CPU** | `1 vCPU` or `2 vCPU`. | `1 vCPU` |
| **Memory** | `512Mi`, `1Gi`, `2Gi`, `4Gi`. `4Gi` requires `2 vCPU`. | `512Mi` |
| **Maximum retries** | Optional integer `0` to `10` retries per failed task. | Blank (not set by Soldeck; see [Cloud Run task retries](https://docs.cloud.google.com/run/docs/configuring/max-retries)) |
| **Task timeout** | Optional integer `1` to `86400` seconds (24 hours). | Blank (not set by Soldeck; see [Cloud Run task timeout](https://docs.cloud.google.com/run/docs/configuring/task-timeout)) |
| **Environment variables** | Optional, up to 100 plain key/value pairs (names up to 255 characters starting with a letter or underscore; values up to 32 KiB). Reserved names (`PORT`, `K_*`, `CLOUD_RUN_*`, `SOLDECK_*`, `X_GOOGLE_*`) are not allowed. All variables together are at most 512 KiB (a quote, backslash or line break counts as two bytes, another control character as six), so the request stays under the 1 MiB Soldeck takes. Keep a large value in a Secret. | None |
| **External databases** | Optional, up to 16 synced external Cloud SQL databases. | None |

Like services, managed jobs support plain **Environment variables** (choose **Add variable**). Plain values are visible to anyone who can read the job's configuration, and they are stored in Soldeck's records bucket. For passwords and keys, bind a secret instead (see [Secrets](secrets.md)). To bind managed databases, secrets and buckets to a job, open those resources' forms.

### Changes made outside Soldeck

Soldeck changes only the environment variables it set on a job: the ones listed on the job in Soldeck now or at its last applied change, the ones it injects for secrets bound to the job, and the external databases variable. A setting Soldeck tried to set in an apply that then failed, stopped or was abandoned counts as Soldeck's too, until the next successful apply: that apply may have written it, so taking it out again in Soldeck removes it. A variable added in the Google Cloud console or with `gcloud run jobs update --update-env-vars` is kept by every later change Soldeck applies, also one that deletes another resource of the environment. The preview of a change that updates the job says so ("Job nightly keeps the variable DEBUG, set outside Soldeck."). Values never appear in the preview. To take over such a variable, add it in Soldeck with the same name; from then on Soldeck manages its value. Other job settings changed in the console, such as memory or the task timeout, are set back by the next change; the preview names each one first, and the change waits for your approval.

## The Job page

Select a job in **Resources** to open its detail page. It has four tabs:

| Tab | What it holds |
|---|---|
| **Overview** | **Live job configuration** from Cloud Run: task count, parallelism, max retries, timeout, service account, containers (image, literal env var names and secret references), and secret volumes. |
| **Executions** | **Execution history** table (25 per page, with **Load more executions**) and **Execution logs** for the selected execution. Jobs do not have a separate Logs & Metrics tab. |
| **Schedule** | **Cloud Scheduler triggers** pointing to this job, with cron expression, time zone, state, and **Pause** / **Resume**. |
| **Settings** | **Edit configuration** and **Container image** (**Deploy image**) for managed jobs, and the danger zone (**Delete job…**). |

## Running a Job now

Choose **Run job** in the job page header (requires `run.jobs.run`). The dialog starts a single execution without changing the saved job template. You can optionally set one-off overrides:

- **Target container**: used when a job has multiple containers and you override arguments or environment variables.
- **Container arguments**: choose **Inherit job defaults**, **Clear arguments (empty)**, or **Custom arguments** (one per line, up to 100).
- **Environment variable overrides**: choose **Add env var** (up to 100).
- **Task count override**: integer `1` to `10000`.
- **Timeout override (seconds)**: integer `1` to `604800`.

For an external job, tick the authorisation checkbox. When the job belongs to a Protected environment (or affects a project hosting one), type the environment name(s) shown. Choose **Run execution** to start it.

## Run history and logs

The **Executions** tab lists past and running executions with their status (**Succeeded**, **Running**, **Failed**, **Cancelled**, **Unknown**), task counts, duration, and start time:

- Choose **Cancel** on a **Running** execution to stop it. Soldeck asks for confirmation if the job is external or the environment is Protected.
- Choose **Logs** on any execution to read its Cloud Logging entries below. You can filter by **All**, **Warnings+**, or **Errors+**, with 50 entries per page and **Load more logs**, covering up to 7 days. Reading logs requires `logging.logEntries.list`.

## Adding and managing a schedule

To run a managed job on a schedule, enter a five-field cron expression in **Schedule** when creating or editing the job (for example `0 2 * * *` for 02:00 every day). Each field takes numbers (minute `0`–`59`, hour `0`–`23`, day of month `1`–`31`, month `1`–`12`, day of week `0`–`7`, where `0` and `7` are Sunday), `*`, ranges such as `1-5`, lists such as `1,15` and steps such as `*/15` or `5/10`; names such as `MON` are not accepted (Soldeck takes numbers only). A step can be at most the field's highest value (`*/12` for months, `*/31` for days of the month, `*/7` for days of the week). When you save, Soldeck refuses the schedules Cloud Scheduler was seen to refuse, including a date that never exists such as `0 0 31 4 *` (31 April), also together with a day of week (`0 3 31 4 1`). The check follows Cloud Scheduler's answers on a real project; should Cloud Scheduler still refuse a schedule when the change is applied, the change fails and says what was and was not applied. Soldeck creates a Cloud Scheduler job in the project's default region. Its time zone is fixed to **`Etc/UTC`**, and it triggers the Cloud Run job's `:run` endpoint.

Open the job's **Schedule** tab to inspect its Cloud Scheduler trigger. The tab looks for triggers in every Cloud Scheduler location of the project, several locations at a time, so the lookup normally finishes in a few seconds; if some locations could not be read in time, it says **Schedule lookup was partial**. You can choose **Pause** or **Resume**, then confirm with **Confirm pause** or **Confirm resume**. If you clear the **Schedule** field while editing a managed job, Soldeck asks you to tick a confirmation under **Confirm these changes** before deleting the Cloud Scheduler trigger.

If the Cloud Scheduler API is turned off in the project, **Pause** and **Resume** change nothing and say so: "The Cloud Scheduler API (cloudscheduler.googleapis.com) is turned off in … Turn it on in APIs, then try again." Adding a schedule to a job turns the API on when you apply the change, as the preview says.

## Service accounts used

Each managed job uses dedicated Google Cloud service accounts (identities that run or trigger the job):

- **Workload runtime service account**: each managed job runs as its own service account (`sdw-<26 hex characters>`). Soldeck grants it only the permissions needed for its bound secrets, buckets and databases.
- **Scheduler caller service account**: each scheduled managed job gets a dedicated Cloud Scheduler caller service account (`sds-<26 hex characters>`). It is granted `roles/run.invoker` only on that specific Cloud Run job.

See [Services and Jobs internals](service-operations.md#workload-service-accounts).

## Schedules Soldeck did not create

A project sync discovers Cloud Scheduler jobs across all locations as external resources (found in the project and not created by Soldeck, labelled **Existing in GCP**). Soldeck never creates or edits a standalone **Schedule**:

- A schedule that starts a job an environment manages (in the same project) appears on that environment's **Resources** tab, where you can filter under **Schedules**. Other schedules appear on the project's **Map** tab under **Not in any environment**.
- A schedule has no detail page. Its row shows the cron expression, time zone, state (**Enabled**, **Paused**, **Disabled**, or **Last change failed**), and what it calls. For HTTP targets, Soldeck strips query strings, usernames, passwords, headers and request bodies before storing metadata.
- You can choose **Delete schedule…** (requires `cloudscheduler.jobs.delete`) after confirmation. If an external schedule targets a job you open, you can also **Pause** or **Resume** it from that job's **Schedule** tab.

See [Existing resources](existing-resources.md) for how Soldeck handles external resources.

## Editing and deleting a Job

- **Editing**: open **Settings → Edit configuration** on a managed job, or use the menu in **Resources** (requires `run.jobs.update`). Saving plans and applies changes through OpenTofu. On a Protected environment, it waits for your typed approval on **Activity**. External jobs are read-only in Soldeck.
- **Deleting**: open **Settings** and choose **Delete job…** under **Delete job**, or choose **Delete job…** from the menu (requires `run.jobs.delete`). Soldeck destroys the Cloud Run job, its execution history, and its Cloud Scheduler trigger if scheduled. On a Protected environment, it waits for your approval on **Activity**. For an external job, choose **Delete job…** under **Delete job from Google Cloud** on **Settings** (see [Existing resources](existing-resources.md)).
