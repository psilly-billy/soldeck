# Services and Jobs: workload identities and day-2 operations

Everything on this page runs using the Google identity Soldeck acts as (your own Google account on a laptop). Every Google Cloud permission listed here is one that identity needs. Soldeck never grants permissions to itself.

## Workload service accounts

Each managed service and managed job (created by Soldeck) runs as its own service account (a Google Cloud account for software), which Soldeck creates when you deploy:

- **Workload runtime service account**: `sdw-<first 26 hex chars of SHA-256(organizationId + "/" + environmentId + "/" + workloadType + "/" + resourceId)>` (30 characters).
- **Scheduled Job caller service account**: `sds-<first 26 hex chars of SHA-256(organizationId + "/" + environmentId + "/scheduler/" + resourceId)>` (30 characters). Soldeck grants it `roles/run.invoker` only on that specific Cloud Run job.
- **Secret and Bucket access**: granted per `(resource, workload)` pair, and only for workloads explicitly listed in `bound_workloads`.
- **Cloud SQL IAM**: Soldeck keeps `roles/cloudsql.instanceUser` up to date for workload accounts bound to managed databases with `iamAuthEnabled=true`. It tracks these grants in a durable ledger so removed workloads and legacy shared `soldeck-<20hex>` environment accounts lose the role cleanly, including during teardown. This grants project-level `roles/cloudsql.instanceUser` only; PostgreSQL `GRANT`s stay managed inside PostgreSQL.

Creating these accounts and IAM bindings requires deploy permissions on your Google account, such as `iam.serviceAccounts.create`, `iam.serviceAccounts.actAs` and `resourcemanager.projects.setIamPolicy`. If your account lacks them, Google refuses the request and Soldeck shows Google's reason.

## Cloud Run Service operations

Live service reads and candidate checks run as your Google account:

- Metrics and logs: Cloud Monitoring requires the Monitoring API and `monitoring.timeSeries.list` ([Monitoring API](https://docs.cloud.google.com/monitoring/api/ref_v3/rest/v3/projects.timeSeries/list)). Cloud Logging requires the Logging API and `logging.logEntries.list` for the relevant logs or log view ([Logging API](https://docs.cloud.google.com/logging/docs/reference/v2/rest/v2/entries/list)). Soldeck filters metrics and logs to the selected service and revision (one deployed version of a service). A missing sample or denied read is shown separately from a measured zero.
- Deployment history: opening deployment history fetches build and migration diagnostics. Build diagnostics need `cloudbuild.builds.get` and read access to the stored logs. If Cloud Build stores logs outside the project's Cloud Logging, use the Cloud Build Console link instead ([Cloud Build log storage](https://docs.cloud.google.com/build/docs/securing-builds/store-manage-build-logs)).

You can test a staged managed service revision before sending it live traffic:

- Request a zero-percent testing tag on the service's **Deployments** tab. Traffic changes in a Protected environment ask you to confirm first.
- Use **Application health check** to send an authenticated GET request to an application path such as `/health`, then remove the testing tag when finished.
- Soldeck sends an identity token for its Google identity. That identity needs `run.routes.invoke` on the service, typically through Cloud Run Invoker (Owner includes it).
- Internal ingress (private-only incoming traffic) also needs a network path that Cloud Run accepts. An IAM or network failure returns a denied or unavailable check ([Cloud Run service authentication](https://docs.cloud.google.com/run/docs/authenticating/service-to-service)).

Deploying a Protected service from Git asks you to confirm the repository, branch, migration job and automatic deploy setting first. Manual Protected Git staging resolves the configured branch tip.

Use **Refresh deployments** to load a deployment started outside the service detail page. To recover an interrupted deployment, open it in the environment's **Deployments** history:

- **Cloud Build.** Resume polling a recorded build. When Soldeck recorded the submission intent without a build ID, find the build in Cloud Build using the deployment tag shown in history and attach its ID. Soldeck verifies the Git commit, build strategy and image before continuing. Always verify the outcome in Cloud Build before marking a build failed.
- **Pre-deploy migration.** Recheck the recorded Cloud Run operation. If the submission lost its handle, attach the full operation name. Soldeck checks a deployment-specific marker on the linked job execution. It runs the job with ordinary `run.jobs.run` and adds the marker only if your account has `run.jobs.runWithOverrides` on that job. Verification requires `run.jobs.get`, `run.operations.get` and `run.executions.get` ([Cloud Run IAM permissions](https://docs.cloud.google.com/run/docs/reference/iam/permissions)). A legacy execution or one started without overrides has no marker. For an unresolved run, you can finish recovery using provider evidence after checking the job. A running operation confirmed by Google keeps its reservation.
- **Cloud Run rollout.** Resume rollout recovery against the recorded operation. If the rollout cannot be reconciled, check live Cloud Run routing and follow the confirmation prompt to mark it failed. Use **Review recorded traffic baseline** in history to inspect and restore the saved routing split and tags. Any applied database migrations remain applied.
