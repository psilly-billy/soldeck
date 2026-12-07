# Services and Jobs: workload identities and day-2 operations

Everything below runs as the Google identity Soldeck uses (your own account on a laptop). Each Google permission named here is one that identity needs; Soldeck grants nothing to itself.

## Workload service accounts

Each Managed Service and Managed Job runs as its own service account, which Soldeck creates when you deploy:

- **Workload runtime service account**: `sdw-<first 26 hex chars of SHA-256(organizationId + "/" + environmentId + "/" + workloadType + "/" + resourceId)>` (30 characters).
- **Scheduled Job caller service account**: `sds-<first 26 hex chars of SHA-256(organizationId + "/" + environmentId + "/scheduler/" + resourceId)>` (30 characters), granted `roles/run.invoker` only on that specific Cloud Run Job.
- **Secret and Bucket access**: bound per `(resource, workload)` pair, only for workloads explicitly listed in `bound_workloads`.
- **Cloud SQL IAM**: `roles/cloudsql.instanceUser` is kept in line for workload accounts bound to Managed Databases with `iamAuthEnabled=true`, tracked in a durable ledger so removed workloads and legacy shared `soldeck-<20hex>` environment accounts lose it cleanly (also during teardown). This grants project-level `roles/cloudsql.instanceUser` only; PostgreSQL `GRANT`s remain managed inside PostgreSQL.

Creating these accounts and bindings needs, for your account, the permissions of a deploy (for example `iam.serviceAccounts.create`, `iam.serviceAccounts.actAs` and `resourcemanager.projects.setIamPolicy`). Google refuses them otherwise, and Soldeck shows Google's reason.

## Cloud Run Service operations

Live Services reads and candidate checks use your Google account. Cloud Monitoring requires the Monitoring API and `monitoring.timeSeries.list`. Cloud Logging requires the Logging API and `logging.logEntries.list` for the relevant logs or log view. Metrics and logs are filtered to the selected Service and revision. A missing sample or denied read appears separately from a measured zero. Deployment history fetches build and migration diagnostics when opened. Build diagnostics need `cloudbuild.builds.get` and access to the stored logs. If Cloud Build stores logs outside the project's Cloud Logging, use the Cloud Build Console link. [Monitoring API](https://docs.cloud.google.com/monitoring/api/ref_v3/rest/v3/projects.timeSeries/list) [Logging API](https://docs.cloud.google.com/logging/docs/reference/v2/rest/v2/entries/list) [Cloud Build log storage](https://docs.cloud.google.com/build/docs/securing-builds/store-manage-build-logs)

For a staged Managed Service revision, request a zero-percent testing tag under **Revisions**. Traffic changes in a Protected Environment ask you to confirm first. Use **Application health check** to send an authenticated GET to an application path such as `/health`, then remove the testing tag when done. Soldeck sends an identity token for its Google identity, which needs `run.routes.invoke` on the Service (typically through Cloud Run Invoker; Owner includes it). Internal ingress also requires a network path accepted by Cloud Run. An IAM or network failure produces a denied or unavailable check. [Cloud Run service authentication](https://docs.cloud.google.com/run/docs/authenticating/service-to-service)

Deploying a Protected Service from Git asks you to confirm the repository, branch, migration Job and automatic deploy setting first. Manual Protected Git staging resolves the configured branch tip.

Use **Refresh deployments** to load a deployment started outside the Service detail page. For recovery, open the deployment in the Environment's **Deployments** history.

- **Cloud Build.** Resume polling a recorded build. When Soldeck has the submission intent without the build ID, find the build in Cloud Build using the deployment tag shown in history and attach its ID. Soldeck checks the Git commit, build strategy, and image before continuing. Verify the provider outcome before marking a build failed.
- **Pre-deploy migration.** Recheck the recorded Cloud Run operation. If the submission lost its handle, attach the full operation name. Soldeck verifies a deployment-specific marker on the linked Job execution. Soldeck uses ordinary `run.jobs.run` for execution and adds the marker only when your account has `run.jobs.runWithOverrides` on that Job. Verification needs `run.jobs.get`, `run.operations.get`, and `run.executions.get`. A legacy execution or one launched without overrides has no marker. For an unresolved run, you can end recovery with provider evidence after checking the Job. A provider-confirmed running operation keeps its reservation. [Cloud Run IAM permissions](https://docs.cloud.google.com/run/docs/reference/iam/permissions)
- **Cloud Run rollout.** Resume rollout recovery against the recorded operation. If the rollout cannot be reconciled, verify live Cloud Run routing and follow the confirmation to mark it failed. Use **Review recorded traffic baseline** in history to review and restore the saved routing split and tags. Database migrations stay applied.
