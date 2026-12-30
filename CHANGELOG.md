# Changelog

## Unreleased

- **Internal** services can now be called by other services in the same environment through **Services that may call it**. Choosing callers on an Internal service keeps the list enabled instead of clearing it, connects each caller to the environment's private network (creating the network if the environment has none yet), and adds a private Cloud DNS zone for `run.app` (about $0.20 a month; needs the Cloud DNS API, which Soldeck turns on when you apply the change) so requests to the service's normal `run.app` address travel inside Google's network. Callers still send a Google ID token with no code changes, their other internet traffic is unchanged, and changing a caller's network connection gives it a new revision. The resource map now draws calls between services and marks private network calls separately. A service set to **Only answer on these domains**, jobs, adopted services and services in another environment still cannot use this. See [Services that may call it](docs/services.md#services-that-may-call-it) and [ADR 0029](docs/adr/0029-callers-reach-an-internal-service-through-the-private-network.md).
- Larger sizes for services, jobs and databases, and custom time zones for job schedules:
  - Cloud Run services and jobs now offer `1`, `2`, `4` and `8` vCPU and `512Mi`, `1Gi`, `2Gi`, `4Gi`, `8Gi`, `16Gi` and `32Gi` of memory, enforcing Cloud Run's allowed CPU and memory ranges in the forms, deploy flow and AI agent proposals.
  - Cloud SQL databases and read replicas add `large` (`4 vCPU`, `15 GB` memory) and `xlarge` (`8 vCPU`, `30 GB` memory) alongside `micro`, `small` and `medium` (replicas use dedicated sizes `small` through `xlarge`). Blueprints keep their existing defaults.
  - Scheduled Cloud Run jobs can now pick any IANA **Time zone** next to **Schedule** (defaulting to **UTC**, `Etc/UTC`), with wall-clock daylight saving handled by Cloud Scheduler. Leaving it at UTC stores no `timeZone` field so existing jobs stay unchanged. No database migration; the records copy in the project becomes format 8. See [Services](docs/services.md), [Jobs and schedules](docs/jobs-and-schedules.md), [Databases](docs/databases.md) and [ADR 0028](docs/adr/0028-more-sizes-and-a-time-zone-for-schedules.md).
- Databases can now be **Cloud SQL for MySQL** (`8.0` and `8.4`, default `8.4`) as well as PostgreSQL. Pick **Engine** (**PostgreSQL** or **MySQL**) in **New resource → Database** (fixed once created; versions can upgrade, not downgrade). Backups, point-in-time recovery (via binary logging on MySQL), read replicas, IAM database authentication (using the part of the email before `@`, up to 32 characters), connection limits (`1` to `100000`), users, logical databases (with MySQL character sets and collations), metrics, cost estimates and external database bindings all support MySQL, while PostgreSQL-only settings (slow query logging, statement tracking and custom memory flags) stay disabled for MySQL and blueprints stay PostgreSQL. No database migration; the records copy in the project becomes format 7. See [Databases](docs/databases.md) and [ADR 0027](docs/adr/0027-mysql-is-a-second-engine-of-the-database-resource.md).
- You can now create, edit and delete monthly budget alerts for a project from **Cost & Billing → Configured budgets**. Click **New budget alert** to set an optional name, a monthly amount in your billing account's currency, up to 5 alert levels (1% to 500% of **Actual spend** or **Forecast spend**, starting at 50%, 90% and 100%, with live amount previews), and whether to **Also email the project's owners** alongside billing account administrators and users. Each project can have up to 5 budget alerts of its own; budgets covering multiple projects, the whole billing account, custom periods, last-period spend or extra filters stay read-only with their **Edit** and **Delete** buttons disabled and explained, and are still linked to **Budgets Console**. Alerts only send emails and never cap or stop spending. Changing budgets needs the Billing Account Costs Manager role (`roles/billing.costsManager`) on the project's billing account and the Billing Budgets API turned on in the project. See [Configured budgets](docs/billing-and-cost.md#configured-budgets).
- Saving a service with the settings it already has no longer creates an empty change that waits for approval. The form already said "Nothing changed"; a save sent straight to Soldeck's address (by a script, for example) now gets the same answer, as jobs, buckets and topics already did.
- The preview of a new load balancer no longer shows a "Range size" line under its public address. Only a private range has a size.
- Environments can now have Google Cloud Pub/Sub topics. Choose **New resource → Topic** to create a topic and pick which services and jobs in the environment may publish to it, which services receive each message as an authenticated HTTPS POST (with an optional path, working for Internal services too), and which services or jobs fetch messages themselves through a pull subscription. Soldeck grants narrow per-topic and per-subscription IAM permissions, sets `SOLDECK_TOPIC_<NAME>` on publishers and `SOLDECK_SUBSCRIPTION_<NAME>` on pullers in the same change, and lists those variables on each service's **Access & networking** panel and edit form. Every subscription uses fixed delivery settings (60 seconds to acknowledge, 7 days retention, exponential retry from 10 seconds to 10 minutes), with no fixed charge. The database gets one migration (the allowed resource kinds gain `topic`) and the records copy in the project becomes format 6: an older Soldeck refuses to rebuild from it and asks you to update. The service page no longer offers the proxy command for a service that only answers on its domains, where it could not work. See [Pub/Sub topics](docs/topics.md) and [ADR 0025](docs/adr/0025-pubsub-topics.md).
- A service with domains on the load balancer can now close its `run.app` address to the internet. Tick **Only answer on these domains** under **Domains** in the service's settings: requests to the `run.app` address from the internet then stop answering (Google answers 404), while the domains and Google's own callers inside the project keep working. It needs at least one domain and cannot be combined with **Services that may call it**, because those callers use the `run.app` address, or on a service whose Blueprint gives it its own `run.app` address (n8n). Soldeck's test of a staged revision calls the `run.app` address, so for such a service, and now for an **Internal** one too, it says it cannot test from your computer without trying. When it is on, the service page opens the first domain and notes that the `run.app` address does not answer from the internet. See [ADR 0024](docs/adr/0024-a-service-may-answer-only-on-its-domains.md). No database change. The records copy in the project is now format 5: an older Soldeck refuses to rebuild from it and asks you to update. See [Domains on a load balancer](docs/services.md#domains-on-a-load-balancer).
- A service can now have your own domains in every region. Enter them under **Domains** in the service's settings: the first domain in an environment creates one HTTPS load balancer for it (about $18 a month for the whole project, however many domains use it), each domain gets a certificate from Google, and port 80 redirects to HTTPS. Name a Cloud DNS zone of the project and Soldeck creates the address records too; otherwise the service page shows the address to point your DNS at, and how far each certificate is, under **Settings → Domains on the load balancer**. It goes through the usual preview and approval, and the cost estimate counts it once. Direct domain mapping stays as it was. No database change. The records copy in the project is now format 4: an older Soldeck refuses to rebuild from it and asks you to update. See [Custom domains](docs/services.md#custom-domains) and [ADR 0023](docs/adr/0023-domains-on-an-environment-load-balancer.md).
- AI agents (experimental) can now leave three more kinds of proposal, each waiting for you like the first: a new image for an existing service (**Use this proposal** opens the deploy form filled in), deleting a service (it opens the usual delete confirmation; the agent must say why), and turning on a Google Cloud API (a card on the project's **APIs** page, which opens the usual **Enable Google Cloud API** dialog). Nothing is deployed, deleted or turned on until you confirm it yourself. The agent has three new tools (`propose_image`, `propose_service_deletion`, `propose_api`); the limits of 5 waiting proposals and 20 an hour count over all kinds. In Activity, a proposal now reads "AI agent leaves a proposal". The database gets three new columns on one table. See [Connect an AI agent to Soldeck](docs/ai-agents.md) and [ADR 0022](docs/adr/0022-agent-proposals-of-more-kinds.md).

## 0.1.0-alpha.7 — 2026-12-20

- **Also hide project IDs** now also hides the project ID inside names and addresses (the Records copy line, bucket names on the map and Cost & Billing, full revision names, delete dialogs, tab titles) and the project's part of a Cloud Run address.
- The environment's **Records copy** line now follows the worker's saves while the page stays open. Before, it showed what it read when the page loaded, for example "Not yet" after the first apply had created the records bucket.
- An AI agent proposal you save from no longer shows "Out of date" because of your own save: it leaves the page once marked used. If Soldeck could not mark it used, the card keeps the error and no longer offers "Use this proposal".
- Two Soldeck installs on one computer no longer share their AI agent keys: each lists, accepts and revokes only its own (keys are tied to the install's web port). Existing keys keep working with no action: each install takes over the keys for projects in its own database.

## 0.1.0-alpha.6 — 2026-12-19

- Small layout fixes: the service form opened from an AI agent proposal is one tidy column, numbered from 1, and shows the start of the image address; agent setup commands no longer break inside a flag, and the dialog keeps its height when you switch tools; the approval card shows its "What this change does" heading; tall dialogs have a thin line under the title and above the buttons; proposal tables keep the same columns with or without the unchanged settings.
- On **Resources**, a service or job row shows the settings that run now, not those of a change still waiting, and says "Change waiting for approval" or "Change being applied" until it is done. After an update from the app, the page you watched it on loads again, so the sidebar matches the new version.
- `pnpm start` says why it builds: "for its first start" only on a folder never built, "after the update" during an update from the app. The docs name **Soldeck settings**, **Project settings** and **Environment settings** as the app does, and [Upgrade Soldeck](docs/upgrading.md) says when a rollback needs the backup.

## 0.1.0-alpha.5 — 2026-12-19

- New guide: [Connect an AI agent to Soldeck](docs/ai-agents.md).
- **Soldeck settings → AI agents** now sets up Claude Code, Codex CLI or Antigravity CLI for you: choose the tool in **Connect an agent** and Soldeck adds the connection to that tool's own settings, so you never copy the key or run a command. Revoking the key removes the connection again. **Another tool** shows the key and commands as before.
- The Codex CLI setup command in **Soldeck settings → AI agents** now names the key variable `AGENT_KEY_FOR_SOLDECK`. The earlier name started with `SOLDECK_`, so `pnpm start` warned about an unknown setting once it was set.
- [Upgrade Soldeck](docs/upgrading.md): the manual update now checks the release signature before merging, and the steps match the real order (backup, then build).
- A change that waits for approval now shows a plain summary above the preview: what it creates, changes and deletes, which services the internet can reach, and the approximate monthly cost. The preview is no longer cut off while it waits, so no cost line is out of sight. A change to several resources says so in its heading.
- Dialogs taller than the window keep their title and buttons in view while the middle scrolls. Before, the database delete dialog hid Cancel and Delete below the edge.
- The project map no longer calls a service that needs a Google sign-in a "Public endpoint". It says "Sign-in required", or "Sign-in unknown" for a service Soldeck does not manage.
- Text fields and menus have a white background and a border. Before, they were grey and looked switched off.
- When your account has full control of a project, Soldeck says so once. Only limited capabilities are listed on the Projects page and the environment Overview; the full list stays on **Access & setup**.
- The sign-in page no longer says background work is paused when nothing is waiting, and hides the navigation until you are signed in.
- Clearer names for where you are. The project page's button reads **Back to environment: default**, the level (Project or Environment) is marked above the title, the two settings tabs are **Project settings** and **Environment settings**, and the sidebar says **Soldeck settings** and **All activity**. No address changed.
- **Soldeck settings** has a row of links at the top that jump to each section.
- **Cost & Billing**: a resource with no fixed charge says **Pay per use** with a short line such as "$0 while idle", where it said only "Billable". Links to Google's billing report and budgets page are at the top, with a note when no budget alert is set.
- **Cost & Billing** no longer offers the BigQuery actual-costs setup (export table, **Refresh actual costs**). Soldeck shows estimates; your actual spend is in Google's billing report, linked at the top of the page.
- AI agent proposals: a proposal for a new service lists only the proposed values, and a change to an existing service lists only what changes. The form that **Use this proposal** opens names the agent and keeps its note. In Activity a proposal reads **Proposed**, not "Succeeded", and a waiting proposal is listed under **Needs attention**.
- **Connect an agent**: the agent name starts as the tool's name, and for another tool the dialog shows one command at a time.
- One way to make a service: **New resource → Service** opens Deploy, and the Services section no longer has its own Deploy button.

## 0.1.0-alpha.4 — 2026-12-19

This release adds a first, experimental way for an AI agent on your computer to work through Soldeck, fixes teardown of protected databases, and removes blueprints that did not work. Coming from 0.1.0-alpha.3, update from **Settings → Updates**. The database gets one new table.

**AI agents (experimental)**

- **Settings → AI agents** connects an AI agent on this computer (tested with Claude Code, Codex CLI and Antigravity CLI) to ONE project with its own key. The agent can read a reduced view of that project and leave proposals for one Cloud Run service. It cannot start, approve or block anything, and it never sees secret values, your email or other projects. Variable values and logs are shown to it only if you tick them for that key.
- A proposal changes nothing. The environment page shows it as a card with every setting, current and proposed, and risky rows marked. **Use this proposal** opens the usual service form filled in, and you save and approve it as your own change. **Dismiss** removes it.
- An agent may propose CPU, memory, instances, port, who can reach the service and plain variables, and for a new service an image from the project's own Artifact Registry. It cannot put new code on an existing service, and Protected environments take no proposals.
- This does not hold back an agent that can run commands on your computer: such an agent can use `gcloud` or read Soldeck's own key. For it this is the reviewable path you tell it to use, not a wall. Resetting the access key removes all agent keys.

**Other changes**

- **Tear down** and **Delete database** can now delete a database that has deletion protection on in one go: tick the checkbox that names it, and Soldeck turns protection off just before it deletes the database. Without the tick nothing is deleted, and a Protected environment still never deletes such a database.
- A teardown that is held up only because Google keeps an address of the deleted Cloud Run service in the environment's network now shows **Finishing teardown** and completes by itself, trying again every 10 minutes for up to 3 hours. Everything that costs money is already deleted by then.
- While a teardown shows **Finishing teardown**, the environment page now explains why at the top (the same words as the Danger zone), its step reads **Waiting for Google** instead of **Destroying**, and the Overview and Resources no longer count or flag the resources that are already deleted. Activity shows the entry as **Finishing teardown**, and the terminal prints one line each time Soldeck starts waiting or tries again.
- The **n8n automation** blueprint now works as an automation server: it stays running by default so schedules and triggers fire (**Stop when idle** is the cheaper choice), and Soldeck sets n8n's webhook and editor address to the service's own address at launch. Tested on Google Cloud: a one-minute schedule kept firing through 20 idle minutes, and a webhook answered at its real address.
- The cost estimate for a service that is kept running with CPU always allocated now uses Google's instance-based price (about $58 a month for n8n in a Tier 1 region) instead of the lower idle price. The confirmation for expensive changes and the project cost scan use it too.
- Removed five blueprints that did not provide what their names promised: **Internal admin tool**, **API with async worker**, **Webhook receiver**, **Static site / SPA** and **AI RAG service**. Environments launched from them keep working as ordinary resources. The cards of **Web app with PostgreSQL** and **Scheduled ETL** now say that they launch starter infrastructure with a placeholder image.
- `pnpm setup:local` no longer converts the shared database password of versions before 0.1.0-alpha.1, and settings from those versions get the general "no setting with that name" warning.
- Removed leftover wording from the time Soldeck had organizations: no **Organization** badge while signed out, **System health** now reads **Soldeck readiness**, and **Activity** no longer shows a second **Create environment** row when a project is added.
- Removed the note and **Remove it for me** button for the `soldeck-operator` service account of pre-release versions, and the upgrade notes for installs older than 0.1.0-alpha.1. No public release created that account or needs those notes.
- Soldeck now says that Google's free trial ends: after 90 days or when the $300 credit is used, resources stop, and Google deletes them unless you upgrade to a paid account within 30 days. The note is in **Set up Google Cloud for me**, on **Cost & Billing** and in [Check what your project costs](docs/billing-and-cost.md#googles-free-trial).
- `pnpm start` now starts Soldeck's own database container when it is stopped, for example after a restart of the computer, instead of sending you to `pnpm setup:local`. If Docker is not running, it says so. The container also comes back by itself when Docker starts; existing installs get this the next time the container is recreated, and the data stays.
- When Soldeck's database stops while Soldeck runs, pages say "Soldeck's database is not running" and what to do, instead of "Something went wrong". System health shows Google sign-in as unknown instead of "Signed out", and the terminal prints one line when the database goes and one when it is back.
- The README has an **Is Soldeck for you?** section and no longer says there is no released version; the install steps check out the newest release tag instead of running `main`. Advice that said `git pull` now points to updating by hand to a release tag.

## 0.1.0-alpha.3 — 2026-12-18

This release makes Soldeck work for someone who has a Google account but has never used Google Cloud, and shortens the time Soldeck is stopped during an update. Coming from 0.1.0-alpha.2, update from **Settings → Updates**. The shorter stop starts with the update after this one, because this update is still installed by 0.1.0-alpha.2.

**New to Google Cloud**

- Added **Set up Google Cloud for me** for a Google account that has never used Google Cloud: it chooses or waits for a billing account (sending you to Google's free trial page when you have none), proposes a first project with nothing to type, sends you to accept Google Cloud's terms when Google asks for that and tries again when you come back, then opens the new project. It offers to use the project Google's free trial may already have made, and when Soldeck cannot tell whether a project was created it sends you to your project list instead of retrying. **Create project** now explains the terms refusal in plain words with a link to the console, instead of "Google did not accept this project".
- **Set up Google Cloud for me** now turns on the Google Cloud APIs Soldeck needs after creating your first project (or offers to turn them on after you choose an existing project), sending you to **Open Google's terms page** when Google asks a new account to accept its terms on the first API and listing APIs that wait for billing on **Your project is ready** when no billing account is linked. Turning on APIs elsewhere in Soldeck (the **APIs** tab and before deploys) now explains both terms and missing-billing refusals in plain words with a link to fix them, and project cards show what your Google account can do as information rather than in the red problem list.
- Every link Soldeck shows to Google Cloud ("Open in Google Cloud", terms, free trial and billing) now names your signed-in Google account so Google opens it as the account Soldeck uses, with a note next to the terms, free-trial and billing links saying which account Google should show. Project cards and **Settings → Connection** now also offer **Turn on the APIs Soldeck needs** when the connection check finds needed APIs off (or cannot read the list because the Service Usage API is off): clicking it turns them on one at a time, walks through Google's terms step or lists APIs waiting for billing when needed, and runs the check again once something was turned on (without `serviceusage.services.enable`, a sentence says why instead).

**Updates**

- An in-app update now downloads the new version's packages while Soldeck still runs, so Soldeck is stopped for less time. If that download fails, the update goes on as before.
- Updating by hand now checks out the release tag instead of pulling `main`, which can hold unreleased changes; the docs show how to check the release's signature. `pnpm doctor` no longer calls an unreleased version "the newest release".
- [Upgrade Soldeck](docs/upgrading.md) now shows the update notice, **Settings → Updates** and the **Soldeck is updating** page.

## 0.1.0-alpha.2 — 2026-12-17

This release lets Soldeck update itself. From now on you update from **Settings → Updates**; this one time, coming from 0.1.0-alpha.1, update by hand as described in [Upgrade Soldeck](https://github.com/psilly-billy/soldeck/blob/main/docs/upgrading.md#update-by-hand). Release tags are now signed by the release workflow, and only signed releases can be installed from the app.

- Added an unobtrusive **Update available** chip in the sidebar when a newer Soldeck release is published on GitHub (switching to **Updating…** while an in-app update runs), linking to **Settings → Updates**.
- Added a **Settings → Updates** section showing the installed version, release channel, last-checked time, latest release notes, a **Check now** button, and instructions for updating by hand or turning checks off (`SOLDECK_UPDATE_CHECK=off`).
- Added an in-app **Update** button in **Settings → Updates** with a confirmation dialog, live step-by-step progress, a **Cancel** action before Soldeck stops, a self-contained **Soldeck is updating** status page during restart, result banners for completion, rollback, and guided repair, and updated [upgrading](docs/upgrading.md) and [startup troubleshooting](docs/fix-starting.md) guides.

## 0.1.0-alpha.1 — 2026-12-17

First public alpha of Soldeck, a local control panel for managing your own Google Cloud projects as your own Google account. Full pre-release development history is archived in [docs/history/pre-release-changelog.md](docs/history/pre-release-changelog.md). The app's header shows an **ALPHA** badge.

### Projects & environments

- Connect existing Google Cloud projects (read-only until you ask for a change), create new projects with optional billing links, and disconnect, delete or restore projects.
- Organise resources into **Standard** and **Protected** environments; new environments show a plain-language preview and wait for approval before applying, and Protected environments also require typing the environment name.
- View a project map of managed and existing resources alongside IAM access, APIs, bundled monthly cost estimates, Cloud Billing export spend and Activity history.
- Tear down an environment or delete an application with a named resource preview, bucket file counts, database backup choices and post-teardown checks.

### Deployments & GitHub

- Deploy Cloud Run services and jobs from Artifact Registry or public images on Docker Hub, `ghcr.io` and `quay.io`, pinned to an immutable digest.
- Build and deploy branches from GitHub via a GitHub App and Cloud Build (Dockerfile or Buildpacks), with automatic deploys on push by 5-minute polling or the optional Pub/Sub webhook receiver.
- Stage revisions at 0% traffic, split traffic, promote candidates, roll back, map custom domains, inspect logs and metrics, and run jobs on demand or on a UTC cron schedule.
- Clean up unused images in the `soldeck` Artifact Registry repository and old untagged Cloud Run revisions without deleting images still used by revisions or jobs.

### Databases

- Create private Cloud SQL for PostgreSQL instances (versions 13 to 18) with optional Regional HA, read replicas, deletion protection, point-in-time recovery and a default storage growth limit.
- Manage logical databases, built-in and IAM users, password rotation (prepared or manual switch-over), and start, stop, restart and fail-over actions.
- Take and delete on-demand backups, restore backups, clone instances (current state or point in time), import or export via Cloud Storage, and choose whether to keep a final backup on delete.
- Bind services and jobs to managed or external databases and monitor CPU, memory, disk, connections, replication lag and logs.

### Blueprints

- Launch common serverless stacks from nine blueprints, including ready-to-run n8n and Umami setups as well as API, web app, worker and scheduled job templates.
- Automatically create the logical database, user and Secret Manager versions for blueprints with a database, without storing secret values in Soldeck.

### Security & local access

- Act directly as your signed-in Google account via Application Default Credentials with no operator service account; each Google account sees only the projects it can reach.
- Listen on `127.0.0.1` only, guard every request with a per-install access key linked once per browser (`pnpm access-link`), and refuse local connections from other non-root OS users on Linux.
- Keep secret values out of Soldeck's database, logs, Activity and OpenTofu files; blur sensitive details on screen; and ask before risky or expensive changes or changes that overwrite outside edits.
- Run each service and job under its own least-privilege service account, and manage Cloud Storage buckets with uniform access, public access prevention, versioning and lifecycle rules.
- Change previews describe a service open to all traffic as `all traffic (reachable from the internet)`, separately from whether it requires sign-in; the optional GitHub webhook receiver's base image is pinned to a digest.

### Recovery & backups

- Store OpenTofu state and an environment records copy in a private, versioned bucket per project, with automatic stale-lock cleanup, lost-create recovery and in-app recovery controls.
- Take automatic local PostgreSQL backups daily and before schema upgrades (`backups/`), plus on-demand backups (`pnpm backup`) and environment checks (`pnpm doctor`).
- Detect copied or restored databases across installs, rebuild environments from a project's records copy, and claim orphaned Cloud Run services.
- Keep environment variables, database flags and bucket lifecycle rules added outside Soldeck while naming any outside change an apply would overwrite.
- Warn on the first Ctrl-C in `pnpm start` while a change in Google Cloud is running. On macOS and Linux Soldeck keeps running and stops once the change is done. On Windows, Ctrl-C reaches the running work directly: an apply is left to stop at a safe point (it may still need recovery), and a teardown stops at once and carries on at the next start. A second Ctrl-C stops at once.

### Docs

- One-command local setup (`install.ps1` / `install.sh`, `pnpm setup:local`, `pnpm start` production build) and task guides in [docs/README.md](docs/README.md), [Getting started](docs/getting-started.md), [Known limits](docs/known-limits.md), [Security](SECURITY.md) and [Troubleshooting](docs/troubleshooting.md).
- Pre-release development history archived in [docs/history/pre-release-changelog.md](docs/history/pre-release-changelog.md).
- [Known limits](docs/known-limits.md) covers computer sleep during OpenTofu applies and teardowns, private-IP-only databases, the fixed `10.8.0.0/24` VPC range, UTC-only job schedules and unsupported Google credential types; [Deploy from GitHub](docs/github-deploys.md) and [Security: what Soldeck changes](docs/security-changes.md) note the IAM permissions of the default Cloud Build and Compute Engine service accounts.
