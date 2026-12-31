# Work with projects and environments

This page helps you add Google Cloud projects to Soldeck, create new ones, organise environments inside them, and disconnect, delete or tear them down.

> **In short**
> - Choose **Add projects**, tick projects and choose **Manage with Soldeck**. Adding a project changes nothing in Google Cloud.
> - Each project gets a `default` environment. An environment is an isolated stage (such as `staging` or `prod`) with its own records.
> - A **Standard** environment reviews changes before they apply (you can turn that off); a **Protected** one also asks you to type its name.
> - **Disconnect project** leaves everything running in Google Cloud. **Delete project** deletes the whole Google Cloud project.
> - **Tear down all resources** deletes everything Soldeck created in one environment, data included.

## Add a project

When you have no projects yet, Soldeck opens the project chooser (**Choose your projects**). Later, choose **Add projects** on the **Projects** page.

### Choosing a project to manage

1. Find the project. The list groups projects by organisation and folder (or **No organisation**). Use **Search** (name or project ID) or filter by **All projects**, **Full control**, **Partial control**, **Read-only** or **Not managed yet**.
2. Tick one or more projects.
3. Check **Default region for new services**. It shows the region you chose last time in this browser, or `europe-west1` the first time. New services go there.
4. Choose **Manage with Soldeck**.

Each project gets a result line, such as "Added. Soldeck is reading what is there." with an **Open** link. Choose **Back to Projects** or **Go to Projects** when done.

If a project is not in the list, enter its ID under **Add a project by its ID** (6 to 30 lower-case letters, digits and hyphens, for example `acme-shop-prod`), choose its **Default region for new services** (always empty here; you choose), and choose **Manage with Soldeck**.

What happens:

- Soldeck first asks Google whether your account can see the project. If not (a typo, a project that does not exist, no role, being deleted, or Google cannot be reached), it adds nothing and says what to check.
- Otherwise it saves the project in its local database, creates its `default` environment, and starts a read-only check of your permissions. The project shows **Checking…**.
- A read-only project can be added too. Soldeck shows its data and disables controls that need permissions you lack.

### First time on Google Cloud

If your Google account has never used Google Cloud, the project chooser shows **Set up Google Cloud for me**. (With projects, the same setup is the small **Guided setup** button next to **Create project**.) It creates your first project with as few clicks as Google allows:

![The start page when your Google account has no projects yet, showing the New to Google Cloud panel and the Set up Google Cloud for me button](images/first-time-setup.png)

1. **Billing.** One open billing account is chosen for you; with several you pick one. With none, Soldeck explains that deploying needs billing and that Google makes billing accounts only on its own page, and opens Google's free trial page in a new tab (new accounts get free credit; Google asks for a card). Soldeck looks for the new billing account by itself (every few seconds for about 12 minutes, and as soon as you come back to the tab) and moves on when it appears. **Skip for now** creates the project without billing.

   ![The Set up billing first step: link to Google's free trial page, automatic check status, Skip for now, and Check now](images/first-time-setup-billing.png)

2. **Project.** Soldeck proposes **Soldeck project** with a generated project ID, no organisation (unless your account has one it may create projects in) and your usual region. The summary also lists the APIs Soldeck will turn on after the project exists: Service Usage, Cloud Resource Manager, Cloud Storage, Cloud Run, Cloud SQL and Secret Manager (without billing, it notes that Google refuses some of them, usually Cloud Run and Secret Manager, and that Soldeck shows which). **Edit details** opens the **Create project** form filled in; **Create my project** creates it the same way **Create project** does, billing included.

   ![The Ready to create your project summary after Soldeck found a billing account, showing the generated project name, ID, region, APIs Soldeck will turn on, Edit details, and Create my project](images/first-time-setup-summary.png)

3. **APIs and Google Cloud's terms.** Keep the page open while the project is created: once it exists, **Turning on Google Cloud APIs** lists each API as Soldeck asks Google to turn it on, skipping any that are already on. Google lets a new account create a project, then asks it to accept the Google Cloud Terms of Service once, on its own page, the first time an API is turned on, and offers no way to do it for you. When Google asks for that, **Accept Google Cloud's terms** confirms your project was created, shows an **Open Google's terms page** link, and lets you open the project now (**Open project**) or accept and continue. Accept the terms there and come back: Soldeck tries again by itself when you return to the tab (up to 5 times, at least 10 seconds apart), and after that asks you to click **I've accepted them, continue**, carrying on from the API Google refused. (If Google asks for the terms during project creation instead, the same screen appears; a refused creation creates nothing. When Soldeck cannot tell whether Google created the project, or your account already has a project with that ID, it does not offer a plain retry: **Check my projects** shows what your account has, so you never end up with two.)

   ![The Accept Google Cloud's terms step: project created notice, Open Google's terms page link, Open project, and the I've accepted them, continue button](images/first-time-setup-terms.png)

4. **Done.** When every API is on (and billing was linked, if chosen), the new project opens in Soldeck. If Google refused any API because the project has no billing account (usually Cloud Run and Secret Manager), or if any API could not be confirmed or turned on, **Your project is ready** stays open, lists each API's status, and offers **Open Cost & Billing**, **Turn them on now** and **Open project**. An API Google did not confirm shows as "Google did not confirm it is on" (Soldeck reads the list of APIs once more before it finishes); in a project with a protected environment, the APIs wait for your confirmation and the step links to the project's **APIs** tab. If your account may not turn on APIs in a project you chose, there is no **Turn them on**: the step says why and offers **Open project**. A creation that finished while the page was closed or reloaded opens on **Your project is ready** with **Turn on the APIs Soldeck needs**.

   ![The Your project is ready step for a project created without billing: creation steps, APIs turned on and waiting for billing, Open Cost & Billing, Turn them on now, and Open project](images/first-time-setup-ready.png)

Google's free trial sign-up often makes a project of its own, called **My First Project**. When your account can see such a project and Soldeck manages none yet, the setup offers **Use My First Project** next to creating a new one. Using it changes nothing in Google Cloud: Soldeck adds it, shows which of the six APIs are off there, and turns them on only if you press **Turn them on** (or **Not now** to leave them alone). On the summary, **Create it without billing** skips billing even when a billing account was found. If you close the window while the project is being created or while APIs are being turned on, the start page shows how it is going, with **Show progress** or **Show** to open the window again (keep the page open while APIs are being turned on, because they are turned on from it).

### Creating a project

1. On the project chooser, choose **Create project**.
2. Fill in the fields (see [the table](#create-project-fields)).
3. Choose **Continue** to review what Soldeck will ask Google to do, then **Create project**.

Soldeck creates the project, links the billing account if you chose one, and adds it. Nothing else is created: no records bucket and no APIs. The background worker does the work, so you can close the browser or the terminal at any time; the chooser shows the creation as it really is when you come back. While the worker is not running, the creation waits for it (`pnpm start` starts it). Until Soldeck asks Google, you can choose **Cancel creation**.

Every creation ends with one of these, on the chooser and in Activity (**Create project**):

| What you see | What exists in Google Cloud | What to do |
|---|---|---|
| **Project created** | The project, billing linked if chosen, added to Soldeck. | Nothing. |
| **Project created, billing not linked** | The project, without billing; Google's reason is shown. | Link billing in the console under **Billing**, then **Check again** on the project. |
| **Project created** with a note to choose it from the list | The project; Soldeck could not add it (for example Google still did not show it after 30 minutes). | Choose it on the project chooser. |
| **The project was not created** | Nothing; Google's reason is shown next to the field it is about. | Change what Google refused and try again. |
| **The project was not created**: your account has not accepted the Google Cloud Terms of Service | Nothing. | Click **Open Google's terms page** (shown with the message), accept the terms, then try again. |
| **Project created** with a note that it is being deleted | The project, deleted by someone before Soldeck added it. Billing not linked. | Nothing, or restore it in the console and choose it. |
| **The project was not created** after you cancelled, or 24 hours without starting | Nothing; Soldeck never asked Google. | Try again if you still want it. |
| **Soldeck does not know whether the project was created** | Perhaps the project: no answer from Google for 30 minutes. | Look for the ID on the chooser. Choose it if it is there, otherwise try again. |

## Add an environment

1. Open the environment switcher in the workspace header (or **Open environment** in the project area) and choose **New environment**. Or use **Project settings → Environments → New environment**.
2. Enter a name of 1 to 100 characters, unique in the project.
3. Pick a protection tier: **Standard** (default) or **Protected**.
4. Keep **Review changes to resources before they are applied** on (the default, always on for Protected). Turning it off asks you to confirm.

What each choice means, and how a waiting change is approved, is explained once in [Safety and permissions](safety-and-permissions.md). In short: with review on, each change and each teardown stops at its preview until you click **Apply change**; with review off, a Standard environment applies a change as soon as its preview is ready, except one that would undo something changed outside Soldeck. A Protected environment also asks for its name before traffic changes, rollbacks and database password-user administration, and turns on Cloud SQL deletion protection for its databases.

Change the tier or reviewing later in **Environment settings → Change protection** with **Save protection**; switching to **Standard** or turning reviewing off asks you to confirm. Creating, renaming or changing an environment touches only Soldeck's database and needs no Google Cloud permission.

When you add a project, its `default` environment is Standard with review on, under a grouping named after the project ID. If an earlier record of the same project ID already uses `default`, the new one is called `default-` and the first eight characters of the project's Soldeck id. A project left without an environment offers **Create the default environment**.

## Sync and check access

- **Sync** in the workspace header reads the project's services, jobs, databases, secrets, buckets and Cloud Scheduler jobs again. It is read-only. For syncs on a timer, use **Project settings → Sync schedule**: **Enable schedule** or **Pause schedule**, every **15 minutes**, **Hourly (60 min)**, **Every 6 hours**, **Every 12 hours**, **Daily (24 hours)** or **Weekly (7 days)**.
- **Check connection** (**Project settings → Connection**, or **Check again** on a project card) checks that your account reaches the project, and reads your permissions and key APIs.
- **Check my access again** (on the chooser and in **Access & setup**) reads your permissions now instead of waiting for the 15-minute cache. See [Safety and permissions](safety-and-permissions.md).

## Activity

![The Activity page: filters at the top, then every change in order of time](images/activity.png)

The **Activity** tab shows work **In progress** (approvals and recovery included) and a timeline by day: deployments, operations, changes, syncs, access changes and billing events for the environment, plus project-wide events (tagged **Project**). **View all activity** shows every project you can reach.

Each entry says what happened, its status and who started it: **Started by you** (or another account's email), **GitHub push by** `<account>`, **GitHub branch update**, **Scheduled sync** or **System**. Click a row for details. Filter by category, or tick **Show each step separately** for the raw entries.

## Rename

| What | Where | Rules |
|---|---|---|
| Project name in Soldeck | **Project settings → Connection → Rename** under **Name in Soldeck**, then **Save** | 1 to 80 characters, starting with a letter or number; letters, numbers, spaces and `. _ ( ) -`. The Google Cloud name and ID do not change. |
| Environment name | **Environment settings → General → Rename**, or **Project settings → Environments → Rename**, then **Save name** | 1 to 100 characters. Nothing in Google Cloud is renamed. |

Both touch only Soldeck's database.

## Projects you can no longer reach

When your access to a project is removed, it disappears from your lists within 15 minutes. To stop seeing it, see [Projects you can no longer reach](project-removal.md#projects-you-can-no-longer-reach).

## Disconnect versus delete project

Both are in **Project settings → Danger zone**. **Disconnect project** changes nothing in Google Cloud; **Delete project** deletes the whole Google Cloud project. What each asks, what Delete lists, and how to restore a deleted project: [Disconnect, delete or restore a project](project-removal.md).

## Tearing down or deleting an environment

Open **Environment settings → Danger zone**.

### Tear down all resources

This deletes every managed resource in the environment and its data, then runs a cost scan for anything billable left. Resources marked **Existing in GCP** are never touched.

1. Choose **Tear down all resources**.
2. For databases, choose whether to keep a final backup. For each database with deletion protection on, tick "Database `<name>` has deletion protection on. Turn it off and delete `<name>` with this teardown." Soldeck turns it off just before it deletes that database. On a Protected environment Soldeck never deletes such a database: switch to Standard first. See [Databases](databases.md#delete-a-database).
3. If Soldeck's buckets hold files, confirm by name and number ("Tearing down production deletes bucket uploads with the 124 files in it…").
4. Confirm:

| Environment | What you do | What happens |
|---|---|---|
| Standard, review on (default) | Type the environment name, choose **Generate destroy preview** | Nothing is destroyed until you approve the preview on **Activity** (or **Discard this teardown**). Bucket files are counted again when you approve. |
| Standard, review off | Type the environment name, choose **Tear down all resources** | Starts at once and cannot be undone. |
| Protected | Choose **Generate destroy preview** | Nothing is destroyed until you approve it on **Activity** with the environment name. |

The preview names each resource you made ("Delete Database orders-db", "Delete Bucket uploads and the 124 files in it, older versions included") and counts what Soldeck made for them in one line ("And 6 supporting pieces Soldeck made for them: 3 service accounts, 2 access grants, 1 private network"). With a database, your account also needs `compute.networks.removePeering`.

The remaining count comes only from the check after the teardown. A teardown that stopped before it shows "Remaining resources not verified", never "0 billable resources".

### Delete or forget an environment

- **Delete environment** removes only Soldeck's record, after you type its name. Resources in Google Cloud keep running. If managed resources remain, or it is the only environment, Soldeck asks you to confirm.
- **Forget this environment** appears instead for an environment another install made (from a copied database or rebuilt from records). It removes only this install's records (see [Multiple installs](multiple-installs.md)).

### Delete an application

**Project settings → Danger zone → Delete application** removes an application and all its managed resources across its environments: services, jobs (with their schedules), databases, buckets, secrets, topics and alerts. The preview names every resource and also lists what is deleted from Google Cloud with them:

- the service accounts, container images and build source archives of services and jobs;
- the private network created for databases;
- the load balancer serving their domains, with its address, certificates and caching;
- the firewall rules of their domains;
- the subscriptions of their topics;
- the uptime checks and email notification channels of their alerts.

Soldeck asks for database backup choices and bucket file confirmations, and asks you to type the application name. Typing it approves each environment's teardown, also where changes are reviewed; each Protected environment is named in its own question in the same step. Your account needs the delete permission for each kind present (including `pubsub.topics.delete` for topics and `monitoring.alertPolicies.delete` for alerts, plus `compute.networks.removePeering` when databases are present). Progress shows per resource, with **Retry** and **Cancel what remains** if a run stops.

## Reference

### The Projects page

![The Projects page: three projects, each with what your Google account can do there](images/projects.png)

It shows only projects your Google account can reach, in up to three sections:

- **Managed projects**: a card per project with its ID, default region, status (**Not checked yet**, **Checking…**, **Connected** or **Can't reach it**), what your account can do there, and **Check again** (or **Try again**). The connection check's access sentence (such as "Your Google account has full control in …") is shown as information above any red problem list (for example, an API that is off or a project Soldeck cannot reach). When the check reports that APIs Soldeck needs are off (or could not read the list because the Service Usage API is off), the card shows a sentence naming what will be turned on and a **Turn on the APIs Soldeck needs** button (the same button also appears in **Project settings → Connection**). Nothing is turned on without your click. Clicking it turns them on one at a time (Service Usage first when the list could not be read, then whichever others are off), shows Google's terms step if Google asks (with a link for your signed-in account, automatic retry when you come back, and **I've accepted them, continue**), lists any APIs waiting for billing with **Open Cost & Billing**, and runs the connection check again. Without `serviceusage.services.enable`, there is no button and a sentence says why.
- **Disconnected projects with environments**: open their environments read-only, or **Reconnect**.
- **Deleted projects**: **History**, **Restore** (or **Add back to Soldeck**) and **Remove from list**.

### Environment workspace tabs

![The Resources tab of an environment: services, a job, a database and more, managed by Soldeck](images/resources.png)

Opening a project takes you to its default environment. A label above the name says which level you are on: **Environment** here, **Project** in the project area. The header has the environment switcher, **GCP Console**, **Sync**, and a row **Project pages** that leads to the project area's tabs. The project area has **Back to environment:** with the environment's name.

| Tab | What it holds |
|---|---|
| **Overview** | Status, **Needs attention**, cost scan summary, recent activity. |
| **Resources** | Managed resources and external ones (**Existing in GCP**), with filters by kind. |
| **Deployments** | Rollout history and active deployments; Git sources of services and jobs. |
| **Activity** | **In progress** work and the timeline. |
| **Environment settings** | **General** (**Rename**), **Change protection**, **Image cleanup** (see [Image cleanup](image-cleanup.md)), **Danger zone**. |

### Project area tabs

| Tab | What it holds |
|---|---|
| **Map** | Architecture diagram, resource list, resources not in any environment, **Outside changes**. See [Project map](project-map.md). |
| **Cost & Billing** | Billing link, cost reports and scans. See [Billing and cost](billing-and-cost.md). |
| **Access & setup** | Your access, members and service accounts. See [Access](access.md). |
| **APIs** | Enabled APIs. See [APIs](apis.md). |
| **Project settings** | **Connection** (name, connection check, records bucket), **Sync schedule**, **Environments**, **Danger zone** (**Disconnect project**, **Delete application**, **Delete project**). |

### Create project fields

| Field | Rules |
|---|---|
| **Project name** | 4 to 30 characters: letters, digits, spaces, hyphens, single quotes and exclamation marks. |
| **Project ID** | 6 to 30 lower-case letters, digits and hyphens; starts with a letter, does not end with a hyphen. Suggested from the name with a 6-digit ending. Cannot be changed. |
| **Where it goes** | An organisation or folder where you hold `resourcemanager.projects.create`, or **No organisation**. Others are shown disabled with the missing permission. |
| **Billing account (optional)** | **None for now** or an open billing account where you hold `billing.resourceAssociate`. Most resources fail to deploy until billing is linked. |
| **Default region for new services** | Stored in Soldeck only. |

### API requests

| Request | Behaviour |
|---|---|
| `POST /api/cloud-targets` | Body `projectId`, `displayName`, `defaultRegion` (required). `400 project_not_reachable` when Google does not show the project to you (nothing stored); `503` with the same code when Google could not be asked. The answer is the same whether or not this Soldeck stores the project for another account. |
| `POST /api/cloud-targets/{id}/environments` | Reviews changes when `reviewChanges` is left out. `"reviewChanges": false` on Standard answers `409` with the `review_changes_off` warning until the request carries `"confirmOverrides": ["review_changes_off"]`. |
| `DELETE /api/cloud-targets/{id}` | `409 disconnect_confirmation_required` with the list until the body has `{"confirmProjectId": "<project ID>"}`. |
| `GET /api/cloud-targets/unreachable` | `{"count": N, "projectIds": [...], "neverReached": M}`. |
| `POST /api/cloud-targets/unreachable/disconnect` | Body `{"projectId": "<project ID>"}`. `200` with `outcome` `disconnected` or `removed_from_your_list`; `503 project_not_reachable` (Google not asked); `409 project_reachable_again`; `404 unreachable_project_not_found`. |

The teardown API answers `remainingBillableCount: null` when the remaining resources were not verified.

## What can go wrong

| Symptom | Fix |
|---|---|
| A project is not in the chooser | Add it by ID. If Soldeck says Google does not show it, check the ID and your role. |
| **Project created, billing not linked** | Link billing in the console, then **Check again**. |
| "Your Google account has not accepted the Google Cloud Terms of Service yet" (or "Google Cloud needs you to accept its terms once before APIs can be turned on…") | Click **Open Google's terms page** in Soldeck (or open [Google's terms page](https://console.developers.google.com/terms/cloud), making sure Google shows the account Soldeck uses), accept the terms, then try again. **Set up Google Cloud for me** walks you through it. |
| A teardown is refused with "Database … has deletion protection on. Nothing was deleted…" | Tick the named checkbox in the teardown dialog (or send `turnOffDeletionProtection` with the names). On a Protected environment, switch to Standard first. |
| **Teardown recovery required** | The teardown stopped (see below). Read the reason in Activity, check Google Cloud, and choose a recovery action or **Prepare teardown again**. See [Fix a change that waits or failed: teardown](fix-changes.md#teardown). |
| **Finishing teardown** | Only the free private network is left, held by Google for up to about two hours after Cloud Run is deleted. Soldeck finishes by itself. See [Fix a change that waits or failed: teardown](fix-changes.md#teardown). |
| "Environment teardown is incomplete … Google advises waiting one to two hours…" | Only network pieces are left, held by something other than a deleted Cloud Run service. Wait, then **Prepare teardown again**. See [Databases](databases.md#private-network-cleanup). |
| An old project still shows **Not checked yet** | Choose **Check again**. |

## How it works

### Project creation in the background

The worker saves each step. If it stops halfway, it carries on from the last step when it starts again, and never creates or adds the project twice: it looks for the project by its ID and by the label `soldeck-creation` (the only label Soldeck puts on a project it creates).

- It says the ID is taken only when sure: Google showed a project with that ID without this creation's label, or Soldeck had not asked before. Otherwise it says it is checking and looks again.
- A creation that has not reached Google 24 hours after you asked ends by itself ("nothing was created, try again").
- It runs as the account that asked, checked before every request. When another account or nobody is signed in, it waits. If Soldeck had already asked Google and that account does not come back within 24 hours, it ends with what Soldeck knows.
- It waits for Google up to 30 minutes from its first request, retrying with longer waits (up to 4 minutes apart), then ends as "does not know".
- In Activity, a creation that added no project is shown only to the account that asked. One that added its project is shown to accounts that reach the project, and to others without the billing account ID.

### Teardown recovery

A teardown (or application deletion, or cost scan) is carried by the worker. If the worker stops halfway, it carries on when it starts again: within about ten minutes, or at once after you stop Soldeck with Ctrl+C.

Keep your computer awake while applying a change or tearing down an environment. While OpenTofu runs, the worker renews a 5-minute lease on the run; if your computer sleeps for more than about 5 minutes, renewal fails when it wakes and Soldeck stops OpenTofu. A change then waits with **Needs your decision** (choose **Check again and continue** or **Discard this change and start over**), and a teardown stops with **Teardown recovery required** (choose **Check again and continue** or **Prepare teardown again**). See [Fix a change that waits or failed](fix-changes.md#a-change-that-stopped-in-the-middle).

- Work whose background job failed several times in a row is picked up again within a minute or two, three times. After 12 failures in a row (about an hour) it stops, also across restarts: a teardown shows **Teardown recovery required** with the reason; a cost scan shows as failed in **Cost & Billing**. A recovery action or a new scan starts again.
- A teardown still running after 12 hours is stopped with **Teardown recovery required**.
- When Google limits requests (HTTP 429) or is briefly unavailable, the teardown waits a minute and tries the same step again, up to three times, before it stops with Google's message.

Opening a page never changes anything in Soldeck, apart from remembering what Google answered. Work whose background job stopped is marked failed by the worker within a minute.

## Related pages

- [Safety and permissions](safety-and-permissions.md): review, approval and Protected environments.
- [Project map](project-map.md): what is in a project.
- [Multiple installs](multiple-installs.md): environments made by another install.
- [Getting started](getting-started.md): your first project.
