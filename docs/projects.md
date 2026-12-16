# Projects, applications and environments

This guide explains how you connect, create, organise, sync, disconnect and delete Google Cloud projects in Soldeck. It also explains how you work with applications and environments inside a project.

## In short

- Connecting a project to Soldeck changes nothing in Google Cloud.
- Each project holds one or more environments, which are isolated stages with their own OpenTofu state.
- A Protected environment pauses changes at a preview until you type the environment name to confirm.
- Disconnecting a project leaves your Google Cloud resources running, while deleting a project deletes it in Google Cloud.

## The Projects page

![The Projects page: three projects, each with what your Google account can do there](images/projects.png)

Opening Soldeck takes you to the **Projects** page. It shows only projects your signed-in Google account can reach in Google Cloud (see [Security](../SECURITY.md)). Depending on what you have connected, the page shows up to three sections:

- **Managed projects**: cards for each connected Google Cloud project (called a Cloud Target in Soldeck) that you chose to manage. Each card shows the GCP project ID, default region, connection status (**Not checked yet**, **Checking…**, **Connected**, or **Can't reach it**), a summary of what your Google account can do there, and a **Check again** (or **Try again**) button.
- **Disconnected projects with environments**: projects you disconnected that still have environments. You can open those environments read-only or choose **Reconnect**.
- **Deleted projects**: projects deleted in Google Cloud, either from Soldeck or outside it. Each entry offers **History**, **Restore** (or **Add back to Soldeck** if restored outside Soldeck), and **Remove from list**.

When you have no connected or disconnected projects yet, Soldeck opens the project chooser (**Choose your projects** or **Add projects**). You can also open it at any time by choosing **Add projects**.

## Choosing a project to manage

The chooser lists the organisations, folders and projects your Google account can see. They are grouped by organisation and folder path, or listed under **No organisation**.

To connect projects:

1. Filter the list using **Search** (by name or project ID) or narrow it by access level: **All projects**, **Full control**, **Partial control**, **Read-only**, or **Not managed yet**.
2. Tick one or more projects.
3. Check the **Default region for new services**. The box shows the region you chose last time in this browser, or `europe-west1` the first time. Soldeck creates new services there.
4. Choose **Manage with Soldeck**.

Each project gets a result line, such as "Added. Soldeck is reading what is there." with an **Open** link. When it is your first project, the page becomes **Add projects**, so the result stays readable; choose **Back to Projects** or **Go to Projects** when you are done.

If a project you have access to does not appear in the list, enter its ID under **Add a project by its ID**, choose its **Default region for new services**, and choose **Manage with Soldeck**. This box has no region filled in: you always choose one. A project ID is 6 to 30 lower-case letters, digits and hyphens, for example `acme-shop-prod`.

Choosing a project changes nothing in Google Cloud. Before it saves anything, Soldeck asks Google Cloud whether your account can see the project. When Google does not show it to your account (a typing mistake, a project that does not exist, or one where your account has no role), Soldeck adds nothing and says what to check. It also adds nothing for a project that is being deleted, or when it cannot reach Google Cloud. Otherwise Soldeck saves the Cloud Target in its local database, creates its `default` environment, and starts a read-only check as your Google account to read your permissions and project status. You can still connect projects where you have read-only access. Soldeck shows their data and disables controls that need permissions your account does not hold.

Adding a project through the API works the same way: `POST /api/cloud-targets` with `projectId`, `displayName` and `defaultRegion` (required; Soldeck never picks a region for you). A project Google does not show to your account is answered `400` with the code `project_not_reachable` and nothing is stored; `503` with the same code means Google could not be asked, so try again. The answer is the same whether or not this Soldeck stores the project for another account. A project that was added starts as **Checking…**: its read-only check is already queued, so it never stays **Not checked yet**.

Projects added by an older version of Soldeck may still show **Not checked yet**. When the worker starts, it queues the read-only check once for each of them that your signed-in Google account reaches (Activity shows the request as made by "Soldeck at start"). A project your account does not reach, or one Soldeck has no answer from Google about yet, is left as it is: the check is stored on the project for every account, so a check as an account that cannot reach the project would wrongly show it as failed for one that can. Nothing is checked while nobody is signed in. **Check again** works on any of them at any time.

## Creating a project

On the project chooser, choose **Create project** to ask Google Cloud to create a new project as your signed-in account.

| Field | Rules and behaviour |
|---|---|
| **Project name** | 4 to 30 characters: letters, digits, spaces, hyphens, single quotes and exclamation marks. |
| **Project ID** | 6 to 30 lower-case letters, digits and hyphens. Must start with a letter and not end with a hyphen. Suggested automatically from the name with a 6-digit suffix. Cannot be changed later. |
| **Where it goes** | An organisation or folder where your account holds `resourcemanager.projects.create`, or **No organisation** (belongs to your Google account directly). Organisations or folders you lack permission for are shown disabled with the missing permission. |
| **Billing account (optional)** | **None for now** or an open billing account where your account holds `billing.resourceAssociate`. Closed or unauthorised billing accounts are shown disabled. Most resources fail to deploy until a billing account is linked. |
| **Default region for new services** | Stored in Soldeck only. Nothing is created in that region. |

Choose **Continue** to review a summary of what Soldeck will ask Google Cloud to do, then choose **Create project**. Soldeck creates the project, links the billing account if you selected one, and adds the project to Soldeck. Nothing else is created: no records bucket is made and no APIs are turned on. If Google creates the project but refuses to link billing, the project stays created and Soldeck reports Google's reason so you can link billing later.

Soldeck's background worker does the work, not the browser and not the web page. **Create project** saves what you asked for in Soldeck's database and returns at once. The worker then creates the project, waits for Google to finish, links the billing account and adds the project, and it saves each step as it goes. So you can close the window, the browser or the terminal at any time:

- When you open the project chooser again, it shows the creation as it really is: still running, finished, or stopped with a reason.
- When the worker stops halfway (a closed terminal, a crash, a restart), it carries on from the last saved step when it starts again. It never creates the project twice and never adds it to Soldeck twice. If it stopped just after Google accepted the request, or Google's answer was lost, it first looks for the project. It recognises the project by its ID and by the label `soldeck-creation`, which holds the id of the creation. This is the only label Soldeck puts on a project it creates.
- When Google says the project ID is already in use, Soldeck says the ID is taken only when it is sure: Google showed a project with that ID without this creation's label, or Soldeck had not asked Google for this project before. If an earlier request's answer was lost, the project in the way may be the one Soldeck asked for, which Google shows only once it has finished creating it. Soldeck then says it is checking, and looks again.
- While the worker is not running, the creation says it is waiting for the worker. It starts by itself when the worker starts, which `pnpm start` does for you.
- Until Soldeck asks Google, you can choose **Cancel creation**. The creation then ends and nothing is created. A creation that has not reached Google 24 hours after you asked for it ends by itself the same way ("nothing was created, try again"), without asking Google. So a creation you forgot about is never made days later.
- The creation runs as the Google account that asked for it. Soldeck checks which account is signed in right before every request to Google. When another account is signed in, or nobody is, it waits, and it carries on when that account signs in again. When the Google sign-in on this computer ends partway, the creation says so and waits for you to sign in again. If Soldeck had already asked Google and that account does not come back within 24 hours, the creation ends with what Soldeck knows.
- Soldeck waits for Google for up to 30 minutes, counted from its first request to Google: while Google is still creating the project, does not show it yet, or cannot be reached. While Google cannot be reached it tries again with longer and longer waits, up to 4 minutes apart. After 30 minutes it ends as "does not know" (below).

Every creation ends with one of these, on the project chooser and in Activity (**Create project**):

| What you see | What exists in Google Cloud | What to do |
|---|---|---|
| **Project created** | The project, with billing linked if you chose a billing account, and added to Soldeck. | Nothing. |
| **Project created, billing not linked** | The project, without billing. Google's reason is shown. | Link a billing account to the project in the Google Cloud console under **Billing**. Then choose **Check again** on the project. |
| **Project created** with a note to choose it from the list | The project. Soldeck could not add it, for example because Google still did not show it to your account after 30 minutes. | Choose it on the project chooser. |
| **The project was not created** | Nothing. Google's reason is shown, next to the field it is about (the project ID, or where it goes). | Change what Google refused, and try again. |
| **Project created** with a note that it is being deleted | The project, being deleted: someone deleted it in Google Cloud before Soldeck added it. Billing was not linked. | Nothing, or restore it in the Google Cloud console and choose it on the project chooser. |
| **The project was not created** after you cancelled, or after 24 hours without starting | Nothing. Soldeck never asked Google. | Try again if you still want the project. |
| **Soldeck does not know whether the project was created** | Perhaps the project. Google did not say whether it finished, or Soldeck could not reach Google, for 30 minutes after its first request. | Look for the project ID on the project chooser. If it is there, choose it. If not, try again. |

In Activity, a creation that did not add a project to Soldeck (refused, cancelled, not started, unknown, or created but not added) is shown only to the Google account that asked for it. One that added its project is shown to the accounts that reach that project, and to other accounts without the billing account ID.

## The project workspace and its tabs

Opening a project takes you to its default environment workspace. From the header, you can switch environments with the environment switcher, jump to the project area, open the project in **GCP Console**, or start a **Sync**.

### Environment workspace tabs

![The Resources tab of an environment: three services, a job and more, all managed by Soldeck](images/resources.png)

| Tab | What it holds |
|---|---|
| **Overview** | Read-only summary of the environment: status, items under **Needs attention**, cost scan summary and recent activity. |
| **Resources** | Managed resources (created by Soldeck) in this environment and external resources (found in the project and not created by Soldeck, marked **Existing in GCP**), with filters by kind. |
| **Deployments** | Rollout history and active deployments for services in this environment. |
| **Activity** | Work currently **In progress** (including approvals and recovery) and the timeline of events for this environment and project-wide events. |
| **Settings** | Environment settings in four sections: **General** (details and **Rename**), **Change protection** (**Standard** vs **Protected**), **Image cleanup** (how many deployment images to keep, see [Services](services.md#image-cleanup)), and **Danger zone** (**Tear down all resources** and **Delete environment** or **Forget this environment**). |

### Project area tabs

| Tab | What it holds |
|---|---|
| **Map** | Project architecture diagram, resource list, unassigned resources and **Outside changes** (changes made outside Soldeck, also called drift); see [Project map](project-map.md) and [Existing resources](existing-resources.md). |
| **Cost & Billing** | Billing configuration, cost reports and cost scans; see [Billing and cost](billing-and-cost.md). |
| **Access & setup** | What your Google account can do in the project, project IAM (Google Cloud's permission system) members and service accounts; see [Access](access.md). |
| **APIs** | Enabled and available Google Cloud APIs for the project; see [APIs](apis.md). |
| **Settings** | Project settings in four sections: **Connection** (display name, connection check, state bucket), **Sync schedule**, **Environments**, and **Danger zone** (**Disconnect project**, **Delete application**, **Delete project**). |

## Applications and Environments

In Soldeck's data model, an application groups one or more environments. Each environment is an isolated stage (such as `default`, `staging`, or `prod`) inside a Cloud Target, with its own OpenTofu state. When you add a project, Soldeck creates its `default` environment under a grouping named after the project ID. It is Standard and reviews changes to resources before they are applied. If an earlier record of the same project ID already uses the name `default`, the new one is called `default-` followed by the first eight characters of the project's Soldeck id.

Opening a page never changes anything in Soldeck, apart from remembering what Google answered (which projects and permissions your account has, and billing figures). Work whose background job stopped (a sync, a change, a rollback, an adoption) is marked failed by the worker within a minute, not by the page that shows it. A project can be left without an environment when you forget or delete its last one, or when an older version of Soldeck added it and nobody opened it. Its page then says so and offers **Create the default environment**, which creates the same `default` environment and opens it.

To add an environment:

1. Open the environment switcher in the workspace header (or **Open environment** in the project area) and choose **New environment**. You can also open project **Settings → Environments** and choose **New environment**.
2. Enter a name of 1 to 100 characters, unique within the project.
3. Pick a protection tier:
   - **Standard** (default): no typed confirmations. Best for development and sandboxes.
   - **Protected**: changes to GCP resources, traffic changes, rollbacks, password-user administration, and teardowns stop at a preview. They wait for you to type the environment name before Soldeck applies them. In OpenTofu, Protected environments also enable Cloud SQL deletion protection on managed databases.
4. Choose **Review changes to resources before they are applied** (on by default, always on for Protected). Turning it off for a new environment asks you to confirm, as it does in Settings. Each change to resources, and a teardown, then stops at its preview, which names everything it will change in Google Cloud, including the APIs it turns on. Nothing changes until you click **Apply change**. Turn it off and a Standard environment applies each change as soon as its preview is ready, except a change that would undo something changed outside Soldeck: that one always waits. Deploys, rollbacks and traffic moves show what they do before you send them, so they run when you send them; only a Protected environment asks again, for its name.

You can switch between **Standard** and **Protected**, and turn reviewing on or off, at any time in environment **Settings → Change protection** by choosing **Save protection**. Switching a Protected environment back to **Standard**, or turning reviewing off, asks you to confirm. Through the API, `POST /api/cloud-targets/{id}/environments` reviews changes when `reviewChanges` is left out; `"reviewChanges": false` for a Standard environment answers `409` with the `review_changes_off` warning until the request carries `"confirmOverrides": ["review_changes_off"]`. A Protected environment always reviews. Creating, renaming, or changing the protection tier of an environment changes only Soldeck's database and needs no Google Cloud permission.

To remove an entire application and all of its managed resources across its environments, use project **Settings → Danger zone → Delete application**. Soldeck previews every resource to be deleted, asks for database backup choices and bucket-object confirmation where needed, and asks you to type the application name. Typing it is the approval of each environment's teardown, also in an environment that reviews changes to resources, and the preview says so. Each Protected environment is named in a question of its own that you confirm in the same step. During deletion, it shows progress per resource with **Retry** and **Cancel what remains** if a run stops halfway. The deletion is carried by the worker. If the worker stops halfway (a closed terminal, a crash, a restart), the deletion carries on when it starts again.

## Syncing and checking access

- **Sync**: choose **Sync** in the workspace header to read the current resources in the project from Google Cloud (services, jobs, databases, secrets, buckets and Cloud Scheduler jobs). Syncing is read-only. You can also set up recurring background syncs in project **Settings → Sync schedule**. Use **Enable schedule** or **Pause schedule**, and pick an interval: **Every 15 minutes**, **Hourly (60 min)**, **Every 6 hours**, **Every 12 hours**, **Daily (24 hours)**, or **Weekly (7 days)**.
- **Check connection**: in project **Settings → Connection** (or **Check again** on a project card on the Projects page), Soldeck checks that your signed-in account can reach the project. It also checks your permissions and key APIs without changing anything in Google Cloud.
- **Check my access again**: available on the project chooser and in **Access & setup** (under **What your account can do here**). Choose **Check my access again** to re-read your account's IAM permissions right away instead of waiting for the 15-minute cache to expire. This check is read-only. See [Safety and permissions](safety-and-permissions.md).

## Activity

![The Activity page: filters at the top, then every change in order of time](images/activity.png)

The **Activity** tab in an environment workspace shows work **In progress** and a timeline grouped by day. The timeline lists deployments, operations, changes to resources, syncs, access changes and billing events for that environment, plus project-wide events (tagged **Project**). Select **View all activity** to see activity across all reachable projects.

Every entry records what happened, its status, and who started it: **Started by you** (or another account's email address), **GitHub push by** `<account>`, **GitHub branch update**, **Scheduled sync**, or **System**. Click any row to open its details in the inspector. You can filter by category, or tick **Show each step separately** to view raw audit entries instead of grouped events.

## Renaming

- **Project name in Soldeck**: open project **Settings → Connection** and choose **Rename** under **Name in Soldeck**. Enter 1 to 80 characters and choose **Save**. The name must start with a letter or number, and may contain letters, numbers, spaces and `. _ ( ) -`. This changes only how Soldeck displays the project; the GCP project name and ID do not change.
- **Environment name**: open environment **Settings → General → Rename** or project **Settings → Environments → Rename**. Enter 1 to 100 characters and choose **Save name**. Resources in Google Cloud are not renamed.

Both renames touch only Soldeck's database and need no Google Cloud permissions.

## Projects you can no longer reach

Soldeck shows a project only while your signed-in Google account can reach it in Google Cloud. When the project's owner removes your access, the project disappears from your lists within 15 minutes, together with everything Soldeck stores about it. Nothing is deleted: when your access comes back, the project shows again.

To stop seeing such a project, open **Settings**. The section **Projects you can no longer reach (N)** appears when there is at least one.

- It lists the project IDs of the projects your account could reach before. Google showed you those projects, so their IDs are nothing new to you.
- It also counts records that no Google account has ever reached: projects an older Soldeck added without checking with Google first. Their project IDs are not shown, because nothing says your account ever had anything to do with them. If you know one, you can type it.
- A project that only another Google account reaches, or reached, is not counted. Typing its ID gets the same answer as a project ID Soldeck never stored.

Type the project ID and choose **Disconnect**. Then:

1. Soldeck asks Google about that project again, as your account, right then. If Google cannot be asked (no internet, or Google is busy or failing), nothing changes and Soldeck says so; try again later. Soldeck never acts on an older answer. If Google shows you the project again, it is not disconnected and is back in your list of projects.
2. If another Google account that uses this Soldeck could still reach the project at its last check, that account still uses it. The project is only removed from **your** list, and Soldeck keeps managing it for the other account. If your access comes back later, the project shows for you again.
3. Otherwise, Soldeck disconnects the project for everyone and records it in Activity.

Either way nothing changes in Google Cloud: what Soldeck created there keeps running, and Google keeps billing for it, until someone with access removes it.

Through the API: `GET /api/cloud-targets/unreachable` answers `{"count": N, "projectIds": [...], "neverReached": M}`. `POST /api/cloud-targets/unreachable/disconnect` with `{"projectId": "<project ID>"}` answers:

- `200` with `{"outcome": "disconnected", "message": "..."}`, or `{"outcome": "removed_from_your_list", "message": "..."}` when another account still reaches the project;
- `503` with the code `project_not_reachable` when Google could not be asked;
- `409` with the code `project_reachable_again` when Google shows the project to your account again;
- `404` with the code `unreachable_project_not_found` for a project ID that names none of the projects in the section.

## Disconnect versus Delete project

**Disconnect project** and **Delete project** are both in project **Settings → Danger zone**, and they do very different things.

- **Disconnect project**: removes the project from Soldeck's active list and stops syncing, deploying and changing resources there. Nothing changes in Google Cloud: all resources keep running, and your environments and activity history stay in Soldeck's local database. No Google Cloud permission is needed. You can reconnect at any time using **Reconnect** on the Projects page (under **Disconnected projects with environments** or in **Add projects**) or in the banner at the top of a disconnected workspace.
- **Delete project** (**Delete project from Google Cloud**): asks Google Cloud (`projects.delete`) to delete the GCP project itself, as your signed-in account. Everything in the project stops working at once, whoever made it: this Soldeck install, another Soldeck install, or people outside Soldeck. That includes every bucket holding Soldeck's records. Billing stops, the project ID can never be used again, and the project counts against your project quota for 30 days.

### What Disconnect project asks

The dialog first shows what Soldeck still manages in the project, in every environment, and how many changes are still running or waiting there. When there is anything, it says that those resources keep running in Google Cloud and Google keeps billing for them, and you type the project ID to disconnect anyway. When there is nothing, one click disconnects.

Soldeck checks this again when the request arrives, so a request from a script is asked too: `DELETE /api/cloud-targets/{id}` answers `409 disconnect_confirmation_required` with the same list until the body names the project, `{"confirmProjectId": "<project ID>"}`. Activity records what was left running and that you confirmed it. Changes that were waiting do not run while the project is disconnected.

### What Delete project lists

When you open the dialog, Soldeck reads the project from Google Cloud again, as your signed-in account. It only reads. It lists:

- resources another Soldeck install made, by kind (that install stops working for them);
- every bucket holding Soldeck's records, by name, whoever's records they are: this project's records bucket, a bucket labelled as one, and any bucket that contains Soldeck's record files;
- Soldeck's other own resources, such as the GitHub source bucket;
- resources this install made, by kind;
- resources made outside Soldeck, by kind.

Soldeck looks for services, jobs, databases, secrets, buckets and Cloud Scheduler jobs. Anything else in the project (virtual machines, networks, other data) is deleted too, and the dialog says so. When Google shows only part of a kind, the dialog also lists what the latest sync found of that kind and says there may be more. A region a location policy closes counts as not shown, because it can still hold resources created before the policy; it says the same when Soldeck cannot look into a bucket. When Google cannot be read at all (no network, a refused request, or a sign-in Google no longer accepts), the dialog shows what the latest sync found, labelled with the time of that sync, and says why. It still names another install's resources and the records buckets the sync knew. If your sign-in has expired, it asks you to sign in with Google again. It says it found nothing only when Google answered every listing. A Cloud Scheduler job another install made is listed under that install. You cannot confirm before the list (or the reason it is missing) is shown. Activity records the records buckets, the other installs' resources and the resources made outside Soldeck that went with the project, as Soldeck last knew them.

Soldeck allows **Delete project** only when:

1. Your Google account holds `resourcemanager.projects.delete` in the project.
2. Nothing Soldeck manages is left in any environment of the project, and no change, deployment, operation, teardown, or application deletion is running, queued or awaiting confirmation. This check protects Soldeck's records and cannot be overridden.
3. You type the exact project ID to confirm.

Google keeps a deleted project for 30 days. During that time, it appears on the Projects page under **Deleted projects** as **Deleted, restorable until** `<date and time>`. Dates on this list are shown with their time in UTC, so you can read the deadline in your own time zone.

The 30 days count from the latest deletion. When Google reports the project as deleted, Soldeck uses Google's own deletion time, so a project somebody restored and deleted again outside Soldeck gets its new deadline. Opening the list only shows that time. Soldeck's worker checks the deleted projects every hour while someone is signed in, and stores a later deletion time it finds, with an entry in Activity; then an account that Google does not show the project to is judged by the latest deletion too. If no account signed in to this install can see the project, Soldeck only knows the deletion it recorded.

- Choose **Restore** (needs `resourcemanager.projects.undelete`) to call `projects.undelete` and manage the project again.
- Some data (such as Cloud Storage buckets and Pub/Sub) may already be gone, services can take up to 36 hours to recover, and you must re-link a billing account in Google Cloud yourself.
- If someone already restored the project outside Soldeck, the button reads **Add back to Soldeck**.
- If Google Cloud does not show the project to your Google account during the 30 days, it shows **Deleted, not visible to your Google account**. Google gives the same answer when a project was deleted for good and when your account lost its role in it, so Soldeck does not guess: **Restore** is disabled for your account, the entry stays, and nothing is recorded. Another account that still has a role in the project sees it as restorable.
- After 30 days, when Google no longer keeps the project, it shows **Permanently deleted**. You can then choose **Remove from list** to hide it while keeping its activity history.
- After 30 days, if Soldeck could not ask Google Cloud just now, it shows **Deleted over 30 days ago, no answer from Google Cloud yet** and offers neither **Restore** nor **Remove from list**. Reload the page to ask again.

## Tearing down or deleting an Environment

Open environment **Settings → Danger zone** to remove resources or the environment record:

- **Tear down all resources**: destroys every managed resource in the environment and its data, then runs a post-teardown cost scan to check for remaining billable items. External resources marked **Existing in GCP** are never touched.
  - On a **Standard** environment, you type the environment name and teardown starts immediately.
  - On a **Protected** environment, choose **Generate destroy preview**. Nothing is destroyed until you approve the preview in the **Activity** tab.
  - If the environment has managed databases, you must choose whether to keep a final backup or delete without one (see [Databases](databases.md)). If a managed database has deletion protection enabled, switch the environment to **Standard** and apply the database update first.
  - If the environment has buckets that Soldeck created, a teardown deletes them with every file in them. Soldeck counts the files in Google Cloud when you ask for the teardown and, if any bucket holds files (or cannot be listed), asks you to confirm by name and number ("Tearing down production deletes bucket uploads with the 124 files in it…"). A teardown that waits for your approval counts again when you approve it and asks with the new number, because files may have been added meanwhile. Nothing is deleted without that confirmation. Deleting a whole application asks about bucket files in its own preview instead.
  - The teardown preview names each resource you made, the way change previews do ("Delete Database orders-db", "Delete Bucket uploads and the 124 files in it, older versions included"), and counts what Soldeck made for them in one line ("And 6 supporting pieces Soldeck made for them: 3 service accounts, 2 access grants, 1 private network").
  - If the environment has a database that Soldeck created, your account needs `compute.networks.removePeering` so Soldeck can remove the private service connection peering after deletion.
  - The teardown is carried by the worker. If the worker stops halfway (a closed terminal, a crash, a restart), the teardown carries on when it starts again, within about ten minutes; after you stop Soldeck with Ctrl+C it carries on as soon as Soldeck starts. A cost scan does the same. A teardown or cost scan whose background job failed several times in a row is picked up again within a minute or two, without a restart. Soldeck does this three times; when the work has then failed 12 times in a row (about an hour), it stops trying, also across restarts: a teardown shows **Teardown recovery required** with the reason (an entry in Activity names the last error), and a cost scan shows as failed in **Cost & Billing**. Choosing a recovery action for the teardown, or running a new cost scan, starts again. A computer that sleeps during a teardown does not stop it. A teardown still running after 12 hours is stopped and shows **Teardown recovery required** with the reason, so you can check whether it finished in Google Cloud or prepare it again.
  - When Google Cloud is limiting requests (HTTP 429, a per-minute quota) or briefly unavailable, also after Soldeck's short retries of the request, the teardown waits a minute and tries the same step again, up to three times, before it stops with **Teardown recovery required** and Google's message. This happens before anything is deleted, and for the access grants Soldeck removes during the teardown.
  - The count of billable resources left comes only from the check after the teardown. A teardown that stopped before that check, or whose check failed, shows "Remaining resources not verified", never "0 billable resources", and the API answers `remainingBillableCount: null`.
- **Delete environment**: removes only the environment record from Soldeck after you type its name. Resources in Google Cloud keep running untouched. If managed resources remain, or if it is the project's only environment, Soldeck asks you to confirm before proceeding.
- **Forget this environment**: shown instead of **Delete environment** when an environment was made by another Soldeck install (from a copy of its database, or rebuilt from its records). It removes only this install's local records without touching Google Cloud (see [Multiple installs](multiple-installs.md)).
