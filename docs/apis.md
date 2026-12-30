# Turn Google Cloud APIs on and off

This page helps you see which APIs are on in a project, turn one on or off on the **APIs** tab, and know which ones Soldeck turns on by itself.

> **In short**
> - Most Google Cloud products are switched on per project as an API, for example the Cloud Run Admin API (`run.googleapis.com`).
> - The **APIs** tab lists the APIs that are on. Turn one on by its name or with a button for a common one.
> - Turning an API off asks you to type its name, and warns you when something still uses it.
> - When a change needs an API that is off, Soldeck turns it on for you. It never turns one off unless you ask.

## See which APIs are on

![The APIs tab of a project](images/apis.png)

Open a project and choose **APIs**. The tab lists the APIs that are enabled in the project. It does not list every API Google offers.

- **Refresh APIs** reads the list again from Google.
- A card above the form, `AI agent <name> proposes: turning on API <name>`, is a proposal an AI agent left for you (experimental). It turns nothing on until you click **Use this proposal** and confirm in the usual dialog. See [Review a proposal to turn on an API](ai-agents.md#review-a-proposal-to-turn-on-an-api).
- **Enabled APIs** has a filter box.
- Each row has the pill **Enabled**. A row also has **In use** when something in the project depends on that API.
- If the project has more enabled APIs than Google returns in one read, a notice headed **Only part of the list** says so. Search for the API by name, or check the full list in the Google Cloud console.

To see the list, your account needs `serviceusage.services.list`.

## Turn an API on

1. Under **Enable an API**, enter the service name (for example `cloudscheduler.googleapis.com`), or choose one of the buttons under **Common APIs not yet active:**. They cover six APIs when off: Cloud Billing, Billing Budgets, Cloud Run, Cloud SQL Admin, Secret Manager and Cloud Scheduler.
2. Choose **Enable API** and confirm.

Your account needs `serviceusage.services.enable`. Without it, the field and buttons are disabled; point at a button, or focus it, to see why. When the connection check reports that APIs Soldeck needs are off, you can also turn them on together with **Turn on the APIs Soldeck needs** on the project card or in **Project settings → Connection** (see [below](#apis-that-soldeck-turns-on-by-itself)).

## Turn an API off

1. Choose **Disable** on a row. The dialog is titled **Disable Google Cloud API**.
2. Type the service name to confirm.

Your account needs `serviceusage.services.disable`. Soldeck never asks Google to turn off the APIs that depend on this one ("Dependent APIs will not be force-disabled.").

### The "in use" warning

Soldeck asks you to confirm when the API is still needed. Google allows the change, so you can continue. Your confirmation is recorded.

You are asked when:

- Something in the project uses the API, for example turning off `run.googleapis.com` while the project has Cloud Run services.
- Soldeck's own connection check needs the API. Those seven are `serviceusage`, `cloudresourcemanager`, `iam`, `storage`, `run`, `sqladmin` and `secretmanager` (each followed by `.googleapis.com`). Without one of them, the check fails.

The warning names what uses the API and ends with "Turning off `<api>` can stop it working."

A project that runs a Protected environment adds a second warning of its own, both when you turn an API on and when you turn one off, because the change affects the whole project.

## Reference

### APIs that Soldeck turns on by itself

When a change needs an API that is off, Soldeck turns it on as you and writes one line in the log of that operation:

```text
Soldeck turned on run.googleapis.com in acme-shop-prod for this change.
```

| What you add | APIs turned on if they are off |
|---|---|
| A service or a job | `iam.googleapis.com`, `run.googleapis.com` |
| A job with a schedule | The two above, and `cloudscheduler.googleapis.com` |
| A service with a domain on the load balancer | The two for a service, and `compute.googleapis.com`. With a Cloud DNS zone, also `dns.googleapis.com` |
| An Internal service with callers | The two for a service, `compute.googleapis.com`, and `dns.googleapis.com` |
| A database | `sqladmin.googleapis.com`, `compute.googleapis.com`, `servicenetworking.googleapis.com` |
| A secret | `secretmanager.googleapis.com` |
| A bucket | `storage.googleapis.com` |
| A Pub/Sub topic | `pubsub.googleapis.com`. With a push target, also `iam.googleapis.com` |
| An alert or uptime check | `monitoring.googleapis.com` |
| A deploy from GitHub | `artifactregistry.googleapis.com`, `cloudbuild.googleapis.com`, `cloudresourcemanager.googleapis.com`, `iam.googleapis.com`, `run.googleapis.com`, `storage.googleapis.com` |

Three things to know:

- For a change that waits for your approval (in a Protected environment, or one that reviews changes to resources), the preview only checks which of these APIs are off and names them. Soldeck turns them on when you apply the change. In an environment that does not review changes, Soldeck turns them on while preparing the preview. The extra APIs a build from GitHub needs are turned on when the first deploy is applied, and its preview says so.
- Soldeck turns an API off only when you ask for it in this tab.
- Choosing a project on the project list and running the connection check turn nothing on. **Set up Google Cloud for me** turns on the six APIs Soldeck needs (Service Usage, Cloud Resource Manager, Cloud Storage, Cloud Run, Cloud SQL and Secret Manager) after creating your first project (as its summary says), or after you press **Turn them on** for an existing project it offers to use. When a connection check finds that APIs Soldeck needs are off — or could not read the list because the Service Usage API is off — that appears in the red problem list on the project card and under **Project settings → Connection** (the sentence about what your Google account can do there, such as "Your Google account has full control in …", is shown separately as information). Both places also show a sentence naming the APIs and a **Turn on the APIs Soldeck needs** button. Nothing is turned on without your click. Clicking it turns them on one at a time (Service Usage first when the list could not be read, then whichever others are off), shows Google's terms step if Google asks (with a link for your signed-in account, automatic retry when you come back, and **I've accepted them, continue**), lists any APIs waiting for billing with **Open Cost & Billing**, and runs the connection check again. Without `serviceusage.services.enable`, there is no button and a sentence says why.

## What can go wrong

| Symptom | Fix |
|---|---|
| "Google Cloud needs you to accept its terms once before APIs can be turned on…" | Google asks every new Google account to accept the Google Cloud Terms of Service once, on its own page, before any API can be turned on. Click **Open Google's terms page** (shown in the dialog here, on the project card, in **Project settings → Connection** and in **Activity** when a change or deploy hits this), accept the terms, then try again. The link opens Google as your signed-in account, and Soldeck notes underneath: "Make sure Google shows you signed in as `<email>` on that page." If Google says the terms are already accepted while Soldeck is still refused, your browser was on a different Google account: open the link from Soldeck or sign in to Google as that account. |
| "Billing is turned off for `<project>`, or it has no billing account…" | Some Google Cloud APIs (such as Cloud Run, Cloud SQL Admin and Secret Manager) only turn on in a project with an open billing account. Link a billing account under **Cost & Billing**, then try again. |
| A change fails because an API could not be turned on | Your account cannot enable APIs, or Google refused the request; Google's reason is shown. Fix the cause (or ask someone who can to turn the API on in this tab), then try again. |
| Google refuses to turn an API off | Other enabled APIs still depend on it. The dialog lists them; turn those off first. |
| **Only part of the list** | The project has more APIs than Google returns at once. Search by name, or use the console. |
| Turning an API on or off waits | Another change in the same project is still running. It goes next. |

More: [Google Cloud refused or was busy](fix-changes.md#google-cloud-refused-or-was-busy).

## How it works

- Turning an API on or off waits its turn behind a change still running in the same project (see [Safety and permissions](safety-and-permissions.md)).
- Each one is recorded in **Activity** with your account as the actor. When turning an API on fails because Google Cloud's terms were not accepted or billing is missing, **Activity** explains the cause and links to **Open Google's terms page** or **Open Cost & Billing**.

## Related pages

- [Safety and permissions](safety-and-permissions.md): the full list of warnings.
- [Billing and cost](billing-and-cost.md): the APIs the cost views need.
- [The project map](project-map.md): an API that is off is not reported as a gap in the map.
