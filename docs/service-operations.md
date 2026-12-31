# Services and jobs: identities, recovery and traffic

Reference for what Soldeck does behind a service or job: the accounts they run as, the permissions each action needs, how to recover an interrupted deploy, what happens to changes made outside Soldeck, and how traffic moves after a settings change.

> **In short**
> - Everything here runs as your own Google account. Every permission listed is one your account needs; Soldeck never grants permissions to itself.
> - Each service and job Soldeck creates runs as its own service account (a Google Cloud account for software), with access only to what it is bound to.
> - An interrupted deploy is recovered from the environment's **Deployments** tab: attach a lost build, recheck a migration, or recheck the rollout.
> - Before each change Soldeck reads the live service. Variables set outside Soldeck are kept; other outside changes are named in the preview, and the change waits for your approval.
> - After a settings change, traffic moves to the new revision only when it runs the same image and Cloud Run reports it ready.

For everyday use, see [Services](services.md) and [Jobs and schedules](jobs-and-schedules.md). For symptoms and fixes, see [Fix a deploy or build](fix-deploys.md).

## Workload service accounts

Each managed service and managed job (created by Soldeck) runs as its own service account (a Google Cloud account for software), which Soldeck creates when you deploy:

- **Workload runtime service account**: `sdw-<first 26 hex chars of SHA-256(organizationId + "/" + environmentId + "/" + workloadType + "/" + resourceId)>` (30 characters).
- **Scheduled Job caller service account**: `sds-<first 26 hex chars of SHA-256(organizationId + "/" + environmentId + "/scheduler/" + resourceId)>` (30 characters). Soldeck grants it `roles/run.invoker` only on that specific Cloud Run job.
- **Secret and Bucket access**: granted per `(resource, workload)` pair, and only for workloads explicitly listed in `bound_workloads`.
- **Calling another service**: a service listed under **Services that may call it** on another service of the same environment gets `roles/run.invoker` on that one service only, granted per `(service, caller)` pair (see [Services](services.md#services-that-may-call-it)). When the called service is **Internal**, Soldeck also connects the caller to the environment's private network and creates a private Cloud DNS zone for `run.app` on that network so the call stays inside Google's network. Granting it needs `run.services.setIamPolicy` on your Google account. Planning such a change also reads the project (`resourcemanager.projects.get`) for its project number, which is part of the address the caller gets.
- **Cloud SQL IAM**: Soldeck keeps `roles/cloudsql.instanceUser` up to date for workload accounts bound to managed databases with `iamAuthEnabled=true`. It tracks these grants in a durable ledger so removed workloads lose the role cleanly, including during teardown. This grants project-level `roles/cloudsql.instanceUser` only; SQL `GRANT`s stay managed inside the database.

Creating these accounts and IAM bindings requires deploy permissions on your Google account, such as `iam.serviceAccounts.create`, `iam.serviceAccounts.actAs` and `resourcemanager.projects.setIamPolicy`. If your account lacks them, Google refuses the request and Soldeck shows Google's reason.

## Cloud Run service operations

### Reads and health checks

Live service reads and candidate checks run as your Google account:

- Metrics and logs: Cloud Monitoring requires the Monitoring API and `monitoring.timeSeries.list` ([Monitoring API](https://docs.cloud.google.com/monitoring/api/ref_v3/rest/v3/projects.timeSeries/list)). Cloud Logging requires the Logging API and `logging.logEntries.list` for the relevant logs or log view ([Logging API](https://docs.cloud.google.com/logging/docs/reference/v2/rest/v2/entries/list)). Soldeck filters metrics and logs to the selected service and revision (one deployed version of a service). A missing sample or denied read is shown separately from a measured zero.
- Deployment history: opening deployment history fetches build and migration diagnostics. Build diagnostics need `cloudbuild.builds.get` and read access to the stored logs. If Cloud Build stores logs outside the project's Cloud Logging, use the Cloud Build Console link instead ([Cloud Build log storage](https://docs.cloud.google.com/build/docs/securing-builds/store-manage-build-logs)).

You can test a staged managed service revision before sending it live traffic:

- Request a zero-percent testing tag on the service's **Deployments** tab. Traffic changes in a Protected environment ask you to confirm first.
- Use **Application health check** to send an authenticated GET request to an application path such as `/health`, then remove the testing tag when finished.
- Soldeck sends an identity token for its Google identity. That identity needs `run.routes.invoke` on the service, typically through Cloud Run Invoker (Owner includes it).
- Internal ingress (private-only incoming traffic) also needs a network path that Cloud Run accepts. An IAM or network failure returns a denied or unavailable check ([Cloud Run service authentication](https://docs.cloud.google.com/run/docs/authenticating/service-to-service)).

### Clearing the domain cache

For a **Public** managed service with domain caching applied, **Clear the cache** (under **Settings → Domains on the load balancer**) calls Google's URL map cache invalidation directly as your Google account and asks Google to drop every cached copy for the service's domains (`compute.urlMaps.invalidateCache`). It changes no service settings and needs no change preview. Google allows only a few cache clears a minute per load balancer; wait a minute and try again if Google refuses.

### Recovering an interrupted deploy

Deploying a Protected service from Git asks you to confirm the repository, branch, migration job and automatic deploy setting first. Manual Protected Git staging resolves the configured branch tip.

Use **Refresh** at the top of the service page to load a deployment started elsewhere. To recover an interrupted deployment, open it in the environment's **Deployments** history:

- **Cloud Build.** Choose **Check build again** for a recorded build. When Soldeck recorded the submission without a build ID, find the build in Cloud Build by its tag (`soldeck-deploy-<deployment id>`), paste it into **Cloud Build ID** and choose **Watch this build**. Soldeck verifies the Git commit, build strategy and image before continuing. Always verify the outcome in Cloud Build before marking a build failed.
- **Pre-deploy migration.** Recheck the recorded Cloud Run operation. If the submission lost its handle, attach the full operation name. Soldeck checks a deployment-specific marker on the linked job execution. It runs the job with ordinary `run.jobs.run` and adds the marker only if your account has `run.jobs.runWithOverrides` on that job. Verification requires `run.jobs.get`, `run.operations.get` and `run.executions.get` ([Cloud Run IAM permissions](https://docs.cloud.google.com/run/docs/reference/iam/permissions)). An execution started without overrides has no marker. For an unresolved run, you can finish recovery using provider evidence after checking the job. A running operation confirmed by Google keeps its reservation.
- **Cloud Run rollout.** Choose **Recheck rollout** to check the recorded operation again. If the rollout cannot finish, check live Cloud Run routing, then choose **Mark rollout failed** and type the name to confirm. Use **Review recorded traffic baseline** in history to inspect and restore the saved routing split and tags. Any applied database migrations remain applied.

## Changes made outside Soldeck

Before each change Soldeck reads the live service. It changes only the environment variables it set:

- the ones listed on the service in Soldeck;
- the ones it injects for secrets bound to this service;
- `SOLDECK_SERVICE_URL_<NAME>` for each service it may call, and the external databases variable;
- the variables a blueprint asked to hold the service's own address (n8n's `N8N_WEBHOOK_URL` and `N8N_EDITOR_BASE_URL`);
- one Soldeck tried to set in an apply that failed, stopped or was abandoned, until the next successful apply.

Every other variable, for example one added with `gcloud run services update --update-env-vars`, is passed back unchanged. A variable named like a secret bound to a *different* service is kept too. To take over such a variable, add it in Soldeck with the same name. A variable Soldeck injects from a bound secret that was changed in Google Cloud is named in the preview, which sets it back to the secret.

The change preview says, in plain words:

- which variables the change adds, changes or removes (names only; values never appear in the preview or Activity);
- which variables set outside Soldeck it keeps;
- each setting Soldeck shows (instances, concurrency, timeout, CPU, memory, port, ingress) that differs in Google Cloud, with both values;
- what it would remove that Soldeck does not show: extra containers (sidecars), volumes, a VPC connector, a liveness probe and revision labels;
- any other setting it would set back, for example "Service api: the runtime service account is console-made@… in Google Cloud, changed outside Soldeck. This change sets it to sdw-…@…". Settings without a plain name are counted, for example "a setting Soldeck does not show by name". A resource deleted outside Soldeck that the change creates again is named too.

Such a change always waits for your **Apply change**, also in a Standard environment that does not review changes; a Protected environment asks for its name as usual. To keep what was changed outside Soldeck, choose **Discard this change** and make the same edit in Soldeck. Values Google keeps for itself (the etag, timestamps), the revision name and image of Soldeck's own deploys, and variables that only come back in another order do not count. What is not kept yet: [Known limits](known-limits.md#services-jobs-databases-and-buckets).

## Settings changes and traffic

Changing a setting that is part of the revision (memory, CPU, scaling, concurrency, timeout, port, variables, bound secrets and databases, a caller's address or private network connection, the runtime service account) makes Cloud Run create a new revision with the image of the last deploy. Soldeck rolls it out like a deploy of that image: once Cloud Run reports it ready, it gets the traffic the same image had. The preview says so, for example "Service api gets a new revision with these settings. Once Cloud Run reports it ready, Soldeck sends it the 100% that api-00004 (100%) serves now (same image), like a deploy of the same image." With split traffic only that share moves; tags stay at 0%.

Traffic stays where it is, and the preview says why, when:

- automatic promotion is paused (after a rollback);
- the serving revisions run another image (after **Stage a revision**, a deploy without traffic, or a rollback). The new revision then has the staged image and the new settings; send it traffic in **Traffic controls** when ready;
- the image is a tag such as `:latest`, which Cloud Run resolves again (Soldeck's own deploys always use digests; a never-deployed service's placeholder counts as the same image);
- the move would need more than 10 traffic entries (Cloud Run's limit); remove unused tags first;
- Soldeck cannot read which image a serving revision runs.

A service whose traffic follows the latest revision is left to Cloud Run; when that would put another image live, Soldeck first pins its traffic (no traffic moves) and previews the change again. **Traffic routing** says why the newest revision has no traffic, and **Activity** records each move as **Send traffic to new settings**. A service whose traffic follows the latest revision but that has no ready revision (nothing serves) can still be changed: Cloud Run sends the new revision all traffic once it is ready. Every step and check: [Traffic after a settings change](#traffic-after-a-settings-change).

## Changes after a deploy

A Soldeck deploy names its revision. The next change keeps that name when nothing else in the revision changes, so Cloud Run makes no new revision. When settings do change, Cloud Run names the new revision, so a name is never used twice. If the service gets a newer revision between the preview and applying it, nothing is applied and the change is previewed again.

## Traffic after a settings change

A change to a managed service's settings (memory, CPU, scaling, variables, secrets, the address of a service it may call, the runtime account) gives it a new revision that runs the image of the last deploy. The worker rolls it out like a deploy of that image, as your Google account:

- **While preparing the preview** it reads the service (`run.services.get`) and each serving revision (`run.revisions.get`) to compare images, and reads whether automatic promotion is paused. The preview says what will happen to traffic. Nothing is changed.
- **What counts as a settings change**: any change to a service's revision template, except the revision name alone. Soldeck's deploys name their revisions (`template.revision`). When a plan would only clear that name, which would make Cloud Run create an identical revision, the worker plans again with the name kept (the module's `services[...].revision`), so the service has no change. A service with other template changes keeps no name and Cloud Run names its new revision, so no name collides. Before applying a plan that keeps a name, the worker checks that the named revision is still the service's newest and its template still has the name; otherwise nothing is applied and the change is previewed again.
- **Same image** compares what the template names with the digest Cloud Run reports for each revision (Cloud Run resolves a tag to a digest when it makes a revision). A digest matches the same digest. The module's placeholder image (`us-docker.pkg.dev/cloudrun/container/hello`, for a service never deployed) matches any digest of that repository: it holds no user code. Any other tag never matches, because Cloud Run resolves it again for the new revision.
- **Before `tofu apply`** it checks that the traffic is still what the preview read; when it changed, nothing is applied. It checks every service of the change before it pins any. A service whose traffic follows the latest revision, where that is no longer safe (automatic promotion paused, or the latest ready revision runs another image or a tag), is first pinned to the revisions serving now (`run.services.update`). That moves no traffic. OpenTofu writes a service's traffic back as it was planned, so nothing else is applied: the change is previewed again with the pinned traffic, and Activity records `structural_preview_outdated` with the reason.
- **While preparing the preview** it also reads whether each configured revision is ready. Traffic set to a revision that failed, while Cloud Run serves other revisions (`trafficStatuses`), is named in the preview with Cloud Run's reason, and the apply-time check accepts it. Both read the live service through the same reader and map `trafficStatuses` the same way: an entry that names a revision is that revision, also one Cloud Run still types "latest". A revision that fails between preview and apply makes the apply ask for a new preview.
- **After `tofu apply`** it waits up to 10 minutes for the new revision to become ready, and within the same 10 minutes for Cloud Run to finish updating the service. It then sends the new revision the share of the serving revisions that run the same image, in one traffic update guarded by the service's etag (`run.services.update`).
  - It moves nothing when the traffic changed after the preview, automatic promotion was paused since, or the new revision runs another image than the preview read.
  - A move that would need more than 10 traffic entries (Cloud Run's limit) is not made; the preview says so up front.
  - When the traffic update gets no answer, the worker reads the service again: if the traffic is as intended it counts as moved, if it is as before it says the move was not made, and otherwise it says it could not confirm the move.
- **After the move** (also when Cloud Run moved it for a service that follows the latest revision) it waits, up to the same limit, until Cloud Run reports the service ready (`terminalCondition`) with the new revision in `trafficStatuses`.
  - A revision that fails once it gets traffic (Cloud Run checks a secret version's access only then) has its traffic put back to what Cloud Run served before, guarded by the etag. A service that followed the latest revision is pinned to that revision, because "latest" would keep pointing at the failed one. The change ends as failed with Cloud Run's reason.
  - A revision that fails before any traffic reaches it is not pinned around: Cloud Run never routed to it and keeps serving the latest ready revision, so a service that follows the latest revision keeps following it.
- **When the new revision does not become ready**, Cloud Run does not finish updating the service in time, or Cloud Run refuses the move, the change ends as failed. For a service whose traffic follows the latest revision and whose revision is still starting at the time limit, the message says Cloud Run sends it the traffic if it becomes ready. Its message names the revision, Cloud Run's reason and where traffic is. The settings stay applied. It is not retried, because applying the same settings again makes no new revision: correct the settings and apply again, deploy again, or send traffic to the revision in **Traffic controls**.

Activity records one **Send traffic to new settings** entry per service, with the outcome **Traffic moved**, **Traffic kept**, **Revision not ready** or **Traffic not moved** and a sentence that names the revisions.

## Related pages

- [Services](services.md): deploying, traffic controls and rollback in everyday use.
- [Alerts and uptime checks](alerts.md): uptime, server error rate, latency and failed-run alerts via Google Cloud Monitoring.
- [Fix a deploy or build](fix-deploys.md): a deploy, build or rollout that failed.
- [Safety and permissions](safety-and-permissions.md): what Soldeck asks before it acts.
