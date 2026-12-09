# APIs

Most Google Cloud products are switched on per project as an API, for example the Cloud Run Admin API (`run.googleapis.com`). This page covers the **APIs** tab of a project: which APIs are on, how to turn one on or off, and which ones Soldeck turns on by itself.

## In short

- Google Cloud products are switched on per project as APIs, and the APIs tab lists the ones currently enabled.
- You can turn an API on by service name or from a short list of common APIs, and turn an API off after typing its name.
- Soldeck warns you before turning off an API that your project or Soldeck's own connection check relies on.
- When a change needs an API that is off, Soldeck turns it on for you, and never turns an API off unless you ask.

## What the tab shows

![The APIs tab of a project](images/apis.png)

Open a project and choose **APIs**. The tab lists the APIs that are enabled in the project. It does not list every API Google offers.

- **Refresh APIs** reads the list again from Google.
- **Enabled APIs** has a filter box.
- Each row has the pill **Enabled**. A row also has **In use** when something in the project depends on that API.
- If the project has more enabled APIs than Google returns in one read, a notice headed **Only part of the list** says so. Search for the API by name, or check the full list in the Google Cloud console.

To see the list, your account needs `serviceusage.services.list`.

## Turning an API on

Under **Enable an API**, enter the service name (for example `cloudscheduler.googleapis.com`) and choose **Enable API**.

Below the field, **Common APIs not yet active:** offers a button for each of seven APIs when it is off: Cloud Billing, Billing Budgets, BigQuery, Cloud Run, Cloud SQL Admin, Secret Manager and Cloud Scheduler. Choosing a button opens the same confirmation as typing the name.

Your account needs `serviceusage.services.enable`. Without it, the field and the button are disabled. Point at the button, or focus it, to see the reason.

## Turning an API off

Choose **Disable** on a row. The dialog is titled **Disable Google Cloud API** and asks you to type the service name to confirm.

- Soldeck never asks Google to turn off the APIs that depend on this one. The dialog says "Dependent APIs will not be force-disabled."
- If other enabled APIs still depend on it, Google refuses. The dialog then lists those APIs and tells you to disable them first.
- Your account needs `serviceusage.services.disable`.

### The "in use" warning

Soldeck asks you to confirm when the API is still needed. Google allows the change, so you can continue. Your confirmation is recorded.

You are asked when:

- Something in the project uses the API, for example turning off `run.googleapis.com` while the project has Cloud Run services.
- Soldeck's own connection check needs the API. Those seven are `serviceusage`, `cloudresourcemanager`, `iam`, `storage`, `run`, `sqladmin` and `secretmanager` (each followed by `.googleapis.com`). Without one of them, the check fails.

The warning names what uses the API and ends with "Turning off `<api>` can stop it working."

A project that runs a Protected environment adds a second warning of its own, both when you turn an API on and when you turn one off, because the change affects the whole project.

## APIs that Soldeck turns on by itself

When a change needs an API that is off, Soldeck turns it on as you and writes one line in the log of that operation:

```text
Soldeck turned on run.googleapis.com in acme-shop-prod for this change.
```

| What you add | APIs turned on if they are off |
|---|---|
| A service or a job | `iam.googleapis.com`, `run.googleapis.com` |
| A job with a schedule | The two above, and `cloudscheduler.googleapis.com` |
| A database | `sqladmin.googleapis.com`, `compute.googleapis.com`, `servicenetworking.googleapis.com` |
| A secret | `secretmanager.googleapis.com` |
| A bucket | `storage.googleapis.com` |
| A deploy from GitHub | `artifactregistry.googleapis.com`, `cloudbuild.googleapis.com`, `cloudresourcemanager.googleapis.com`, `iam.googleapis.com`, `run.googleapis.com`, `storage.googleapis.com` |

Three things to know:

- For a change that waits for your approval (in a Protected environment, or one that reviews changes to resources), the preview only checks which of these APIs are off and names them. Soldeck turns them on when you apply the change. In an environment that does not review changes, Soldeck turns them on while preparing the preview. The extra APIs a build from GitHub needs are turned on when the first deploy is applied, and its preview says so.
- Soldeck turns an API off only when you ask for it in this tab.
- Choosing a project and running the connection check turn nothing on.

If your account cannot enable APIs, the change fails with Google's reason. Ask someone who can to turn the API on in this tab, then try again.

## How a change is applied

- Turning an API on or off waits its turn behind a change that is still running in the same project. See [Waiting for a running change](safety-and-permissions.md#waiting-for-a-running-change).
- Each one is recorded in **Activity** with your account as the actor.

## Related pages

- [Safety and permissions](safety-and-permissions.md): the full list of warnings.
- [Billing and cost](billing-and-cost.md): the APIs the cost views need.
- [The project map](project-map.md): an API that is off is not reported as a gap in the map.
