# Work with resources Soldeck did not create

This page helps you find, inspect, adopt or delete resources that were already in your project, and review changes made outside Soldeck.

> **In short**
> - A sync finds **external resources**: ones in the project that Soldeck did not create, labelled **Existing in GCP**.
> - Their configuration is read-only in Soldeck, but you can run day-to-day actions on them and delete them from Google Cloud.
> - You can adopt an existing Cloud Run service in the project's default region with **Adopt into Soldeck**; nothing changes in Google Cloud.
> - Resources of another Soldeck install, and Soldeck's own system resources, are kept in groups of their own.
> - **Map → Outside changes** lists changes made outside Soldeck for you to review.

## Find external resources

1. Run **Sync** in the workspace header. It reads six kinds: Cloud Run **Services** and **Jobs**, Cloud SQL **Databases**, Cloud Storage **Buckets**, Secret Manager **Secrets** and Cloud Scheduler **Schedules**.
2. Look where they appear:
   - **Linked to an environment**: on that environment's **Resources** tab, next to managed resources. Filter by **Managed by Soldeck** or **Existing in GCP**. A resource is linked when something Soldeck manages there is connected to it, when it carries the label `soldeck-env` with the environment's id, or, for a schedule, when it starts a job the environment manages.
   - **Not in any environment**: on the project **Map** under **Not in any environment** (see [Project map](project-map.md)). A banner on **Resources** links there when there are any.

The same sync refreshes the project map; each listing is asked of Google once, and an API that is off is not asked (see [How a sync reads the project](gcp-project-architecture.md#how-a-sync-reads-the-project)). Above the list, a box names each kind the last sync could not read in full and why: API turned off (with the `gcloud services enable …` command), permission denied, closed by a location policy, or a failed read. What an earlier sync found of that kind is kept. With the Cloud Scheduler API off, a project has no schedules, so that list is complete and empty.

## Adopting an existing service

Only Cloud Run services in the project's default region can be adopted. Jobs, databases, buckets, secrets, schedules and services elsewhere stay **Existing in GCP**.

1. Open the service's page (or its row menu under **Not in any environment**) and choose **Adopt into Soldeck**.
2. Pick the **Target Environment** (shown without a choice when the project has one) and choose **Preview adoption**.
3. Review the preview. Soldeck inspects the live service, checks the Cloud SQL and Secret Manager resources it uses (**In inventory**, **Scope unread** or **Not in inventory**), and prepares an import that changes nothing (`Import 1 · Create 0 · Update 0 · Destroy 0`).
4. Choose **Confirm adoption**. On a Protected environment, type its name first.

Adoption imports the service into its own records without changing anything in Google Cloud: image, traffic, IAM policy, secrets, variables, probes, labels and networking stay as they are. Afterwards it carries **Adopted · configuration remains external**. You can inspect it, change traffic, map domains and read logs and metrics. You cannot change its settings, deploy to it, bind managed resources to it or delete it directly from Soldeck.

Adoption is blocked when the service has more than one container or no reported image; CPU, memory, ingress, scaling, port or timeout outside Soldeck's presets; incompatible service-level scaling; or Soldeck ownership labels already.

To stop tracking it, choose **Release ownership** on its page (or **Release from Soldeck** in the row menu), then **Preview release** (`Forget 1 · Destroy 0`) and **Confirm release**. Soldeck forgets only its own record; the service returns to **Existing in GCP**.

A preview waits for your confirmation for a limited time; then it shows as expired and **Confirm adoption** is refused, so request a new one. Cancelling a preview still being prepared stops within a few seconds and saves nothing.

## Deleting an external resource

Every kind offers **Delete `<kind>`…** (row menu, page menu, **Settings** tab) when your account holds the matching permission: `run.services.delete`, `run.jobs.delete`, `cloudsql.instances.delete`, `secretmanager.secrets.delete`, `storage.buckets.delete` or `cloudscheduler.jobs.delete`.

1. Read the dialog: **Soldeck didn't create this**, what will be deleted, and the checks it made.
2. Make the kind's choice, if any:
   - a primary database: keep a final backup or not (deletion protection blocks it until you turn it off in Google Cloud; replicas need no choice);
   - a bucket that may hold files: tick **Also delete the `<count>` in it** (or **Also delete everything in it**). A locked retention policy blocks it.
3. Type the exact name and choose **Delete `<kind>`**.

It runs as a tracked operation with your account. Choose **Close and keep deleting** and follow it on **Activity**.

## Reviewing outside changes

1. Open the project **Map** and choose **Outside changes**. The badge counts open items.
2. Filter by **All**, **Open**, **Acknowledged**, **Investigating** or **Resolved**.
3. For each item, use **Acknowledge**, **Investigate**, or **Resolve…** (write a note, then **Confirm resolve**). **Inspect**, **Fix in Soldeck** (where offered) and **Console** open the resource.

Reviewing changes only Soldeck's records, needs no Google Cloud permission, and is read-only while a project is disconnected. How changes are found: [Outside changes (drift)](#outside-changes-drift).

## Reference

### What you can see and do

| Kind | In Soldeck |
|---|---|
| Service | Status, revisions, traffic, custom domains, logs and metrics; move traffic, roll back, manage domains (asks before each change unless you choose **Change without asking**; switch back with **Ask before each change**); **Adopt into Soldeck** (default region); **Delete service…** |
| Job | Executions and logs; **Run job**; **Delete job…** |
| Database | Status, metrics, logs, backups, users, databases and replicas; backups, restore, clone, fail over, import/export, users and databases; connect a managed service or job; **Delete database…** |
| Bucket | Live configuration and a sample of the first 100 files; **Browse objects** in the console; **Delete bucket…** |
| Secret | Versions (never values) and **Recent changes in GCP**; **Rotate** to add a version; **Delete secret…** |
| Schedule | A row (no detail page); open in the console or **Delete schedule…** |

### Resources from another Soldeck install

Every resource Soldeck creates carries ownership labels. Resources labelled for an environment this install does not know go into a separate read-only group, with a notice:

- **Managed by another Soldeck install**: another install's environment.
- **Made by this install, environment not recorded**: this install's label, but the environment is missing from its database (for example after restoring an older backup).

Soldeck refuses changes to them so two installs do not fight. See [Multiple installs](multiple-installs.md).

If the other install is gone for good, you can take over one of its Cloud Run services in the default region with **This is mine**:

1. Choose **This is mine** on the row and an **Environment** (not one in install conflict). Type the exact service name and choose **Check and preview claim**.
2. Soldeck checks the records bucket for a live install marker, before the preview and again right before importing. A live marker, an unreadable marker or an unreadable bucket refuses the claim.
3. Review the check and preview, then choose **Confirm claim** (type the environment name on a Protected one).

Claiming imports the service like **Adopt into Soldeck** and changes nothing in Google Cloud. If the records bucket has a copy of that environment, rebuild the whole environment instead; the claim is then refused (see [Rebuild an environment from its records copy](rebuild-from-records.md)).

The same button also appears for a resource labelled with **this** install's id whose environment is not recorded in this install. If the target environment itself came from another install's database, Soldeck asks you to confirm first, like any other change there. Only Cloud Run services can be claimed, because only they can be adopted. A database, bucket, secret or job can be managed again only with its whole environment, through **Rebuild this environment here**; without a records copy, manage it in the Google Cloud console.

**When it is safe.** Claim a resource only when the install that created it will never run again. If that install is still running, both installs will try to control the same resource (two OpenTofu states would own it) and one can destroy what the other runs.

**What Soldeck checks.** The web app records the claim (who requested it, the typed name checked on the server, the target environment, and the resource's `soldeck-env` and `soldeck-install` labels). Before building the preview and again right before importing, the worker checks `soldeck/<org>/<soldeck-env>/install.json` in the project's state bucket (and in this install's legacy `SOLDECK_STATE_BUCKET`, if set):

- A marker naming another install: **refused**, with "Another Soldeck install (install `<short id>`, last applied `<date>`) still manages this resource's environment. Claim it only after that install is shut down for good. An install gives up an environment when it tears that environment down." There is no override.
- An unreadable object at that path, or a bucket Soldeck cannot read: **refused**. Soldeck never claims blind.
- A records copy of that environment (`records.json`) in the bucket that can be rebuilt here: **refused**, pointing to **Rebuild this environment here**. A claim would leave the service owned by two OpenTofu states; a rebuild brings back the whole environment. When a marker of another install also refuses the claim, its sentence says the same.
- A records copy that cannot be rebuilt here (written by a newer Soldeck, for another region or another records bucket, and so on): the claim is allowed, because it is then the only way back for the service. The preview says why the rebuild is not possible.
- Another install's label with no marker: allowed. The preview notes that no live install was detected.
- No install label and no marker (created before install ids existed): allowed. The preview notes that Soldeck cannot tell whether the original install is still running.
- A marker naming this install: allowed.
- That environment's `default.tfstate` still existing in the bucket is **not** a refusal (a deleted install leaves its state behind). The preview mentions it.
- The worker also checks that the live service still has the exact same labels the claim recorded.

**What it does.** A claim works like an ordinary adoption (bringing an existing cloud resource under Soldeck's management). You review the preview (Import 1 · Create 0 · Update 0 · Destroy 0), confirm it, and Soldeck imports the service into the chosen environment's isolated OpenTofu state. Afterwards, the service is an adopted managed service of that environment. It leaves the "other install" group, no longer locks its APIs, and does not return to that group on the next sync.

**What it does not change.** Nothing changes in GCP. The service's settings and labels (including the old `soldeck-env` and `soldeck-install`) stay unchanged. The other install's marker and OpenTofu state in the bucket are not touched. Ordinary **Adopt** on another install's resource remains refused, along with every other action on it (start, stop, delete, edit, bind and so on).

**Activity.** Each claim is logged as "Claim resource ("This is mine")". The entry records whether it was requested, refused (with the reason), succeeded or failed, along with the labels, target environment and live check result.

### Soldeck system resources

Resources Soldeck itself uses appear in their own **Soldeck system** group under **Map → Not in any environment**, never mixed with **Existing in GCP** or an environment:

- the records bucket and the GitHub source bucket (see [Buckets](buckets.md#soldecks-own-buckets));
- the GitHub webhook receiver's Cloud Run service;
- Soldeck's own service accounts: the push receivers' accounts, the legacy `soldeck-operator` account and any named in `SOLDECK_SYSTEM_SERVICE_ACCOUNTS`. They come from the **Access & setup** read, so they show once Soldeck has checked access. Your services' and jobs' accounts are not among them;
- any resource labelled `soldeck-system` or `soldeck-purpose`.

| Badge | Meaning |
|---|---|
| **Soldeck system** | An active system resource. |
| **Holds Soldeck records** | Another bucket with `soldeck/` or `soldeck-artifacts/` files. |
| **Previous records location (kept)** | An old records bucket after you moved records. |

Before Soldeck changes, empties, adopts or deletes one, it asks "Are you sure?" and says what would break.

Artifact Registry repositories are not on the Map, because a sync does not read them. That includes `soldeck` and the remote repositories `soldeck-ghcr` and `soldeck-quay`; see them in the console.

## What can go wrong

| Symptom | What it means |
|---|---|
| A kind shows as not read because its API is off | Not a permission problem. Run the shown `gcloud services enable …` or turn it on in **APIs**. |
| **Adopt into Soldeck** is blocked | The service has settings outside Soldeck's presets or more than one container (see above). |
| **Confirm adoption** is refused | The preview expired. Request a new one. |
| Adoption or claim fails | The message says what Google or OpenTofu said: the missing permission and on what, the API that is off, or that the service is gone. "The isolated state change needs administrator reconciliation." means it failed after the import began. "The worker log has the details." means a defect in Soldeck; the details are in the terminal where Soldeck runs. |
| **This is mine** is refused | Another install still has a live marker, the marker or bucket cannot be read, or a records copy exists (rebuild instead). |
| Soldeck stopped during an adoption | The worker notices within a minute after it runs again and marks it failed, or as needing recovery when Google Cloud may have changed. |

Failure messages never contain a token, password, private key, a person's email address (also URL-encoded or not in ASCII), your computer's user name or a local path. Service account addresses, `group:...` and the `git@` of a Git address stay, because they name no person. A rule about a password ("password: must be at least 8 characters") stays; a password written as a value is removed. More: [Google Cloud refused or was busy](fix-changes.md#google-cloud-refused-or-was-busy).

## How it works

### Outside changes (drift)

Soldeck finds changes made outside Soldeck (also called drift) by comparing each sync with the one before, for services, jobs, databases, secrets and buckets. Schedules are not compared. A kind (for jobs, each region) is compared only when both syncs read it in full. For each kind it compares a fixed set of settings, for example a service's image, CPU, memory and scaling, a database's tier, disk and backups, and a bucket's storage class, versioning and public access.

Each item shows whether the resource was **Added**, **Removed** (**Deleted in Google Cloud.**) or **Changed** (with a **Field** / **Before** / **After** table), a badge (**Changed outside Soldeck**, **Possibly done by Soldeck** or **Done by Soldeck**), and **Related Soldeck activity** when a Soldeck action overlapped. Changes explained by a finished Soldeck action are resolved on sync.

A service can use a secret or database of another project. The adoption preview lists it by the name Cloud Run gives it; if that project is in Soldeck but your account cannot reach it, the preview shows no link and says nothing about whether it exists.

## Related pages

- [Project map](project-map.md): where unassigned resources appear.
- [Multiple installs](multiple-installs.md) and [Rebuild an environment from its records copy](rebuild-from-records.md): another install's resources.
- [Safety and permissions](safety-and-permissions.md): delete permissions and warnings.
- [Known limits](known-limits.md): what cannot be edited.
