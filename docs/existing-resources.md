# Existing resources

When you connect and sync a Google Cloud project, Soldeck discovers resources already in the project alongside resources Soldeck created. You can inspect them, run safe day-to-day actions on them, adopt existing Cloud Run services into an environment, delete unwanted resources from Google Cloud, and review changes made outside Soldeck.

## In short

- Syncing a project finds external resources (resources in the project that Soldeck did not create, labelled Existing in GCP) alongside managed resources created by Soldeck.
- Configuration of an external resource is read-only in Soldeck, though you can inspect it, run day-to-day actions, and delete it from Google Cloud.
- You can adopt an existing Cloud Run service in the project's default region into an environment without changing anything in Google Cloud.
- Soldeck separates resources from other Soldeck installs and its own system resources, and tracks changes made outside Soldeck.

## What a sync finds and where it appears

A sync scans the connected project for six resource kinds created outside Soldeck: Cloud Run **Services**, Cloud Run **Jobs**, Cloud SQL **Databases**, Cloud Storage **Buckets**, Secret Manager **Secrets** and Cloud Scheduler **Schedules**. The same sync also refreshes the [project map](project-map.md). The two share their reads: each listing is asked of Google Cloud once, and an API that is off in the project is not asked at all (see [How a sync reads the project](gcp-project-architecture.md#how-a-sync-reads-the-project)). A kind whose API is off is shown as not read because the API is turned off, with how to turn it on (`gcloud services enable …`); it is not reported as a permission problem. Cloud Scheduler is the exception: with its API off a project has no schedules, so the list is complete and empty. Above the list, a box names each kind the last sync could not read in full and why: the API is turned off (with the command that turns it on), permission denied, closed by a location policy, or a failed read. What an earlier sync found of that kind is kept.

External resources (found in the project and not created by Soldeck) are labelled **Existing in GCP** (or **GCP** in compact badges). Where they appear depends on whether they are linked to an environment:

- **Linked to an Environment**: appear on that environment's **Resources** tab alongside managed resources (created by Soldeck). A resource is linked when something Soldeck manages in that environment is connected to it, when it carries the label `soldeck-env` with the environment's id, or, for a schedule, when it starts a job the environment manages. You can filter the list by origin: **Managed by Soldeck** or **Existing in GCP**.
- **Not in any Environment**: appear on the project **Map** tab under **Not in any environment** (see [Project map](project-map.md)). When unassigned resources exist, a banner on the **Resources** tab links straight to them.

## What you can see and do

Configuration of an external resource is read-only in Soldeck; edit its structure in the Google Cloud Console. Day-to-day actions depend on the kind:

| Kind | What you can see and do in Soldeck |
| --- | --- |
| Service | Inspect status, revisions, traffic, custom domains, logs and metrics; shift traffic, roll back or manage custom domains (asks before each change unless you switch to **Change without asking**, switchable back to **Ask before each change**); **Adopt into Soldeck** (in the project's default region); **Delete service…**. |
| Job | Inspect executions and logs; trigger a run (**Run job**); **Delete job…**. |
| Database | Inspect status, metrics, logs, backups, users, databases and replicas; take backups, restore, clone, fail over, import/export, manage users/databases; connect a managed service or job to it; **Delete database…**. |
| Bucket | Inspect live configuration and a sample of the first 100 files; **Browse objects** in Google Cloud Console; **Delete bucket…** (optionally emptying objects first). |
| Secret | Inspect versions (never values) and **Recent changes in GCP**; add a version with **Rotate**; **Delete secret…**. |
| Schedule | Listed on the **Resources** tab of an environment it is linked to, or in **Not in any environment** (no detail page); open in Google Cloud Console or **Delete schedule…**. |

## Adopting an existing Service

Only Cloud Run services in the project's default region can be adopted into a Soldeck environment. Jobs, databases, buckets, secrets, schedules and services in other regions stay **Existing in GCP**.

1. Open the service's page (or its row menu on **Not in any environment**) and choose **Adopt into Soldeck**.
2. Pick the **Target Environment** and click **Preview adoption**. When the project has one environment, there is nothing to pick: the sheet shows that environment.
3. Review the preview. Soldeck inspects the live service, checks referenced Cloud SQL and Secret Manager dependencies (**In inventory**, **Scope unread** or **Not in inventory**), and prepares an import preview that changes nothing in Google Cloud (`Import 1 · Create 0 · Update 0 · Destroy 0`).
4. Click **Confirm adoption**. On a Protected environment, type the environment name first.

Adoption imports the service into its own isolated OpenTofu state without changing anything in Google Cloud. Its live container image, traffic, IAM policy, secrets, environment variables, probes, labels and networking stay untouched.

Adoption is blocked if the service has:

- More than one container, or no reported image.
- CPU, memory, ingress, scaling, port or timeout settings outside Soldeck's supported presets.
- Incompatible service-level scaling, or existing Soldeck ownership labels.

Once adopted, the service carries the note **Adopted · configuration remains external** and appears in the environment's **Resources** list. It supports inspection, traffic changes, custom domains and logs and metrics. It cannot have changes made to its resources in Soldeck, be deployed to from Soldeck, be bound to managed data resources, or be deleted directly.

To stop tracking an adopted service in Soldeck, choose **Release ownership** on its page (or **Release from Soldeck** in the row menu). Click **Preview release** (`Forget 1 · Destroy 0`), then click **Confirm release**. Soldeck removes only its own record. The live Cloud Run service keeps running untouched in Google Cloud and returns to **Existing in GCP**.

## Deleting an External Resource

Every external resource kind offers **Delete `<kind>`…** (in its row menu, its page's menu and on its **Settings** tab) when your signed-in Google account holds the matching delete permission. The permissions are `run.services.delete`, `run.jobs.delete`, `cloudsql.instances.delete`, `secretmanager.secrets.delete`, `storage.buckets.delete` and `cloudscheduler.jobs.delete` (see [Safety and permissions](safety-and-permissions.md)).

1. Soldeck displays **Soldeck didn't create this**, states what will be deleted from Google Cloud, and checks preconditions.
2. Complete any kind-specific choice:
   - For a primary external database, choose whether to keep a final backup. Deletion protection blocks deletion until you turn it off in Google Cloud. Read replicas need no backup choice.
   - For an external bucket that may hold files, tick **Also delete the `<count>` in it** (or **Also delete everything in it**). A locked retention policy blocks deletion.
3. Type the exact resource name and click **Delete `<kind>`**.

Deletion runs as a tracked operation using your Google account. You can click **Close and keep deleting** and follow progress on the **Activity** tab.

## Resources from another Soldeck install

Every resource Soldeck creates carries ownership labels. If a sync finds resources labelled for an environment this install does not know, Soldeck shows a project-level notice and places them in a separate read-only group. That group is labelled **Managed by another Soldeck install**. If this install's own label appears for an environment missing from its database (for example, after restoring an older backup), the group is labelled **Made by this install, environment not recorded**. Soldeck refuses changes to those resources so two installs do not fight over them. See [Running multiple installs](multiple-installs.md).

If the other Soldeck install is gone for good, you can take over an orphaned Cloud Run service in the project's default region with **This is mine**. Only Cloud Run services can be claimed this way. If the records bucket has a copy of that environment, rebuild the whole environment instead (see [Rebuilding an environment](rebuild-from-records.md)); the claim is then refused.

To claim a service:

1. Click **This is mine** on the service's row and choose an **Environment** (not one in install conflict). Type the exact service name and click **Check and preview claim**.
2. Before preparing the import preview, and again right before importing, Soldeck checks the project's records bucket for a live install marker. If another install still has a live marker, the marker is unreadable, or the bucket cannot be read, Soldeck refuses the claim.
3. Review the live-install check and import preview, then click **Confirm claim**. On a Protected environment, type the environment name first.

Claiming imports the service into Soldeck the same way Adopt does and changes nothing in Google Cloud.

When **Adopt into Soldeck** or **This is mine** fails, the message says what Google or OpenTofu said: the permission your account is missing and on which resource, the API that is off, or that the service no longer exists. It never contains a token, a password, a private key, the email address of a person (also when it is URL-encoded or not written in ASCII), the user name of your computer, or a path on your computer. The address of a service account, of a Google group (`group:...`) and the `git@` of a Git address stay, because they name no person. A rule about a password ("password: must be at least 8 characters") also stays; a password written as a value is removed. If the failure happened after the import had started, the message begins "The isolated state change needs administrator reconciliation." and the reason follows, also when the service or its records changed under the preview. A failure Soldeck did not foresee (a defect in Soldeck) says "The worker log has the details." and is written to the terminal where Soldeck runs.

Cancelling a preview that is still being prepared stops OpenTofu within a few seconds. Soldeck asks Google for nothing more for it and saves no plan.

A preview waits for your confirmation for a limited time. Once that time is over, the page shows it as expired and **Confirm adoption** is refused; request a new preview. If Soldeck stops while it prepares or carries out an adoption, the worker notices within a minute after it runs again: it marks the adoption failed, or, when Google Cloud may already have been changed, as needing recovery. Opening the page or the API only shows what is stored; it never records anything.

A service can use a secret or a database of another project. The preview lists it by the name Cloud Run gives it. If that project is in Soldeck but your account cannot reach it, the preview shows it like any resource Soldeck does not know: no link into Soldeck, and no word on whether it exists.

## Soldeck system resources

Resources Soldeck itself uses in a project appear in their own **Soldeck system** group under **Map → Not in any environment**. They are never mixed with **Existing in GCP** or an environment's resources.

This group covers Soldeck's records (state) bucket, GitHub source bucket, GitHub webhook receiver Cloud Run service, Soldeck's own service accounts (the GitHub push receivers' accounts, the legacy `soldeck-operator` account and any named in `SOLDECK_SYSTEM_SERVICE_ACCOUNTS`; they come from the project's **Access & setup** read, so they show once Soldeck has checked the project's access, and the accounts of your own services and jobs are not among them) and any resource labelled `soldeck-system` or `soldeck-purpose`. Artifact Registry repositories are not on the Map, because discovery does not read them. That includes Soldeck's image repository `soldeck` and the remote repositories `soldeck-ghcr` and `soldeck-quay` that ghcr.io and quay.io images are pulled through. See them in the Google Cloud console.

System resources carry one of three badges:

- **Soldeck system**: active system resources.
- **Holds Soldeck records**: any other bucket found to contain `soldeck/` or `soldeck-artifacts/` objects.
- **Previous records location (kept)**: an old state bucket after you move state.

Before Soldeck changes, empties, adopts or deletes a system resource, it asks "Are you sure?" and says what would break. It goes ahead once you confirm.

## Outside changes (drift)

Soldeck detects changes made outside Soldeck (also called drift) by comparing each sync with the one before it, for services, jobs, databases, secrets and buckets. Schedules are not compared. A kind of resource (for jobs, each region) is compared only when both syncs read it in full; if either could not, Soldeck skips it and flags nothing in it as added or deleted. For each kind it compares a fixed set of settings, for example the image, CPU, memory and scaling of a service, the tier, disk and backups of a database, and the storage class, versioning and public access of a bucket.

Open the project **Map** tab and select **Outside changes**. The count badge on **Map** and **Outside changes** shows how many items are still open.

Each item shows:

- Whether the resource was **Added**, **Removed** (**Deleted in Google Cloud.**) or **Changed**, with a **Field** / **Before** / **After** table for configuration changes.
- A classification badge: **Changed outside Soldeck**, **Possibly done by Soldeck**, or **Done by Soldeck**. Changes explained by a finished Soldeck action are resolved automatically on sync.
- **Related Soldeck activity** when a recent Soldeck action overlapped with the change, plus **Inspect**, **Fix in Soldeck** (where available) and **Console** links.

Filter the queue by **All**, **Open**, **Acknowledged**, **Investigating** or **Resolved**. To work through open items, use **Acknowledge**, **Investigate** and **Resolve…** (enter a note explaining your review and click **Confirm resolve**). Reviewing updates only Soldeck's records, needs no extra Google Cloud permission, and is read-only while a project is disconnected.
