# Fix a change that waits or failed

Find out why a change to your resources does not move, why Google Cloud refused it, or how to finish one that stopped in the middle.

> **In short**
> - A change that does not move usually means the worker is not running. **System health** shows it; `pnpm start` starts it.
> - "Doesn't have `<permission>`" comes from Google Cloud. Ask for the role, then click **Check my access again**.
> - After a refusal, the message lists what was applied and what was not. Fix the cause and save the change again.
> - A change the worker stopped in the middle waits for you: choose **Check again and continue**.
> - Problems with OpenTofu itself, and its lock on the records, are on [Fix OpenTofu problems](fix-opentofu.md).

A change is how Soldeck creates, edits or deletes a managed resource: it makes a preview with OpenTofu, and the worker applies it. See [How it works](how-it-works.md) for the words used here.

## The worker and waiting

| What you see | Cause and fix |
|---|---|
| A notice at the top of every page: "The background worker is not running" (or "… has not started"), and items in progress read "…: waiting for the worker" | The worker is the part of Soldeck that makes changes in Google Cloud and runs syncs and scans. What you asked for is saved and waits. Start Soldeck again with `pnpm start` (it starts the web app and the worker together), or run `pnpm worker` in a second terminal if you started the web app on its own. A worker left open from before an update also counts as not running: stop it with Ctrl+C first. The notice goes away within 30 seconds of the worker reporting in (a few seconds on a workspace page). |
| A change stays where it is and nothing happens | The worker is not running. **System health** shows **Background worker** as Missing or Stale, and `pnpm doctor` says the worker "has never reported in" or its "heartbeat is stale". The worker counts as running if it reported in during the last 60 seconds. Start it as in the row above. |
| `[worker] Worker heartbeat could not be updated: <reason>` | The worker could not tell the database it is alive (for example `connect ECONNREFUSED 127.0.0.1:5439` when the database is down). While it keeps failing, the line repeats at most once a minute; `Worker heartbeat is updated again` follows when it works. A single line right after a start or a busy moment is harmless. If it keeps repeating, fix the reason, then run `pnpm doctor`. |
| A dialog titled "Waiting for another change" | Another change is running in the same project. Soldeck sends your request again every 3 seconds and carries on by itself. Click **Stop waiting** to give up; nothing changes until then. See [How it works](how-it-works.md#one-change-at-a-time). |
| "A change to your GCP resources is waiting for your approval." | The environment reviews changes (or is Protected) and has a change waiting for you. Apply or discard it first. See [Reviewing and approving changes](safety-and-permissions.md#reviewing-and-approving-changes). |

## Google Cloud refused or was busy

| What you see | Cause and fix |
|---|---|
| "Your Google account doesn't have `<permission>` in `<project>`." | Google refused the action for your account. Ask someone who manages the project's access to grant you a role with that permission, then click **Check my access again**. |
| Google's terms page says the terms are already accepted, but Soldeck is still refused | Your browser is signed in to more than one Google account and opened Google's page as a different one from the account Soldeck uses. Click **Open Google's terms page** in Soldeck (every Google Cloud link in Soldeck names your signed-in account) and check that Google shows the account named in Soldeck's note ("Make sure Google shows you signed in as `<email>` on that page."), or sign in to Google as that account and accept the terms there. |
| A change ended as failed with "Google Cloud refused to create `<what>`: `<Google's reason>`. Applied: …. Not applied: …" (or "… Nothing was changed in Google Cloud, so nothing is half-applied.") | Google Cloud gave a definite refusal (HTTP 400 or 403, for example an invalid setting or a missing permission), so that request made nothing. For a refusal Soldeck knows (an API that is off, a missing permission, an organization policy) a plain sentence replaces Google's words. Soldeck then made a fresh preview to see what was and was not done, and the message lists both. Fix what Google refused, then save the change again (delete again, for a deletion); what was applied stays applied. If Soldeck cannot be sure what happened, the change needs recovery instead (see [A change that stopped in the middle](#a-change-that-stopped-in-the-middle)). |
| A delete ended as failed with "`<name>` was deleted from Google Cloud. … The next change in this environment finishes that step." | The resource itself was deleted in Google Cloud and Soldeck already recorded it as deleted, so do not try to delete it again. A follow-up step after the deletion did not finish (for example updating access or network settings for the remaining resources); the next change in the environment finishes that step. |
| A change ended as failed with "Google Cloud asked Soldeck to slow down (a rate limit) when it tried to …" | A per-minute limit (HTTP 429, or 403 `rateLimitExceeded`) stopped a request, still after OpenTofu tried it again itself. That request made nothing, and the message lists what was and was not applied. Wait a minute, then save the change again. |
| A change ended as failed with "A Google Cloud quota is full, so Google Cloud refused to …" | A quota that does not empty with time is full, such as the maximum number of service accounts in the project (Soldeck makes one or two per service and job). Delete what you no longer need of that kind, or ask for a higher quota under IAM & Admin, Quotas, then save the change again. |
| "Soldeck could not read `<what>` (`<product>`): Google Cloud is limiting requests from your account right now (HTTP 429, a per-minute quota) …" or "… was briefly unavailable (HTTP 503) …" | Google Cloud still answered "busy" after Soldeck tried the read again for a while. The step stopped and did nothing based on that read. Wait a minute, then try again. If it keeps happening, many things read the same project at once; see [How it works](how-it-works.md#when-google-cloud-is-busy). |
| "Google Cloud did not answer this request, so Soldeck cannot tell whether it was carried out. …" | The connection was lost or timed out after a change was sent. Google may have made it. Look in Google Cloud (or refresh the page) before you try again. For a secret value, setting the value again is safe: it writes a new version. The server console also gets one line with the request id. |
| "Google Cloud answered HTTP 200 with something that is not JSON" (or "… with an empty answer") "… A proxy or network sign-in page … may have answered instead" | Something between this computer and Google Cloud answered in Google's place, for example a company proxy or a hotel or office network's sign-in page. Soldeck did not use that answer. Open any web page in your browser to finish a network sign-in, or check the proxy settings, then try again. |
| "Your Google account can't use `<project>` for API quota … OpenTofu sends the quota project named in your sign-in file (quota_project_id …" | Your gcloud sign-in file names a quota project your account may not use, or that no longer exists. Pick another with `gcloud auth application-default set-quota-project <project>`, or ask for `serviceusage.services.use` on that project. See [Known limits](known-limits.md). |
| "The Cloud Scheduler API (cloudscheduler.googleapis.com) is turned off in `<project>`. Turn it on in APIs, then try again." when you pause or resume a schedule | The API was turned off after the schedule was made. Nothing was changed. Turn it on in the project's **APIs** tab, then pause or resume again. Google may name the project by its number. |
| Cost & Billing, budgets: "Google would not count this request against `<project>`: your Google account may not use that project for API quota." | Google counts every budget read and change against the project you are looking at, and your account lacks `serviceusage.services.use` there. Ask for the Service Usage Consumer role on that project, then refresh or try again; no restart is needed. See [Billing and cost](billing-and-cost.md#what-your-account-needs). |
| Cost & Billing, budgets: "The billingbudgets.googleapis.com API is turned off in `<project>`." | Turn on the Billing Budgets API in the project's **APIs** tab (or with the button next to the message), then refresh or try again. With a service-account key or a VM's own identity, Soldeck also tries once without naming a project and shows this only if that fails too. |
| Cost & Billing, budgets: "Google Cloud did not let your account change budgets on this billing account." | Your Google account needs the Billing Account Costs Manager role (`roles/billing.costsManager`) on the billing account this project uses. Ask a billing account administrator for it, then refresh or try again. |
| Cost & Billing, budgets: "This budget changed in Google Cloud. Refresh and try again." | The budget was edited in Google Cloud after Soldeck last read it. Click **Refresh billing** and make your change again. |
| **Adopt into Soldeck** or **This is mine** failed with "… The worker log has the details." | Something failed that Soldeck did not foresee. The terminal where Soldeck runs has one line for that change with the cause. When Google or OpenTofu refused, the message itself says what they said. |

## A change that stopped in the middle

When the worker stopped while it applied a change, the change waits for your decision. Choose **Check again and continue**. Soldeck makes a fresh preview against Google Cloud:

| What Soldeck finds | What it says and what to do |
|---|---|
| Google Cloud already has everything the change needed | The change is finished. |
| Part of it is not done, and nothing works on the environment any more | "The change is not complete in Google Cloud. Done: … Not done yet: …". Make the change again; the new preview shows what is left. |
| Google made a resource after OpenTofu stopped waiting for it | "Google Cloud had already made … during the change that did not finish, though OpenTofu had not recorded it; Soldeck took it into the records." Information only. Soldeck takes a resource in only when it carries this environment's and install's labels and Google says it was created while that change ran. |
| A resource has this environment's labels, but its creation time does not prove the change made it | "Google Cloud has … with this environment's labels, but Soldeck cannot prove that the change made it". It may be a copy, such as a database cloned from this one. Soldeck leaves it alone and never deletes it. Delete, rename or import it yourself, then make the change again. |
| A resource of that name exists without this environment's labels | "Google Cloud already has … under that name, and it was not made by this environment". Choose another name, or delete or import that resource first. |

**Discard this change and start over** is still there for a change you no longer want.

## Teardown

A teardown deletes every managed resource in an environment. The worker carries it, and it carries on after a restart.

| What you see | Cause and fix |
|---|---|
| **Teardown recovery required** with a reason | The teardown failed 12 times in a row (about an hour), Google stayed busy after three tries a minute apart, it ran longer than 12 hours, or the computer slept for more than about 5 minutes while OpenTofu was running. Activity names the last error. Check what is left in Google Cloud, then choose **Prepare teardown again**, or **Check again and continue** if it had finished. A Protected environment asks for its name. |
| **Finishing teardown**: "Everything in this teardown that costs money is deleted. Only its private network is left, which is free: Google Cloud keeps an address of the deleted Cloud Run service in it for up to about two hours. Soldeck deletes the network by itself …" | Google Cloud keeps the address a deleted Cloud Run service used in the subnet for 1 to 2 hours ([Google's advice](https://docs.cloud.google.com/run/docs/configuring/vpc-direct-vpc)), and refuses to delete the subnet until then. Nothing to do: while Soldeck runs it tries again every 10 minutes, for up to 3 hours after the stop, deleting only the network pieces the approved preview named. It goes on after a restart. Other environments' changes are not held up. |
| **Teardown recovery required**: "Google Cloud still held an address in this environment's private network after 3 hours…" or "… what is left is no longer only that network …" | Soldeck stopped finishing by itself and deleted nothing more. Check what is left in Google Cloud, then choose **Prepare teardown again** for a new preview. |
| **Teardown recovery required** with **Release the lock and check again** | OpenTofu's lock on the records is held. See [OpenTofu's lock on the records is held](fix-opentofu.md#opentofus-lock-on-the-records-is-held). |
| "Remaining resources not verified" | The check after the teardown did not run or failed, so Soldeck does not claim nothing is left. Run a cost scan from **Cost & Billing**. |

See [Tearing down or deleting an Environment](projects.md#tearing-down-or-deleting-an-environment). An environment with a database also needs `compute.networks.removePeering` on your account; see [Private network cleanup](databases.md#private-network-cleanup).

## Related pages

- [Fix a problem](troubleshooting.md): find your message, and `pnpm doctor`.
- [Fix OpenTofu problems](fix-opentofu.md): installing OpenTofu, its provider, and its lock on the records.
- [Safety and permissions](safety-and-permissions.md): how a change waits for approval.
- [How Soldeck works](how-it-works.md): changes, previews, the worker and the records bucket.
