# Buckets

A bucket in Soldeck is a Cloud Storage bucket used to store files such as uploads, exports or backups. You can create and manage buckets inside an environment, grant services and jobs access to them, inspect live settings and file counts, and delete buckets you no longer need.

## In short

- A managed bucket is a Cloud Storage bucket that Soldeck created; an external bucket was found in the project and is labelled Existing in GCP.
- Managed buckets always use uniform bucket-level access and block public access by default.
- Binding a bucket to a service or job grants its runtime service account permission to read, write and delete objects inside that bucket.
- You can inspect live configuration and a sample of files, edit settings in place, or empty and delete buckets.

## Creating a Bucket

Open an environment, go to the **Resources** tab and choose **New resource**, then **Bucket**. Your signed-in Google account needs `storage.buckets.create` on the project (see [Safety and permissions](safety-and-permissions.md)).

| Setting | Allowed values | Notes |
| --- | --- | --- |
| Bucket name | 3 to 48 lower-case letters, numbers or hyphens; starts with a letter and ends with a letter or number (for example `acme-shop-uploads`) | Must be globally unique across all of Google Cloud. Cannot start with `goog` or contain `google` (or a close misspelling such as `g00gle`): Google refuses those, so Soldeck refuses them when you save. Cannot be changed after creation. |
| Location | Project's default region | Set automatically from the project's default region when you create the bucket. |
| **Storage class** | `STANDARD` (default), `NEARLINE` or `ARCHIVE` | Choose based on how often the files are read and how long they are kept. |
| **Object versioning** | Off (default) or on | When on, Google Cloud keeps older versions when a file is overwritten or deleted. Stored versions are billed. |
| **Public access prevention** | **Enforced (recommended)** (default) or **Inherited** | **Enforced (recommended)** blocks public access at the bucket level. **Inherited** lets objects be made public if project rules allow it, so choosing it asks you to tick a confirmation. |
| **Delete objects after (days)** | Blank (off) or `1` to `3650` | Optional lifecycle rule that deletes files once they reach that age. |
| **Noncurrent versions to keep** | Blank (off) or `1` to `100` | Optional lifecycle rule; available only when **Object versioning** is on. |
| **Labels** | Optional; up to 32 `key = value` pairs | Keys use 1 to 63 lower-case letters, digits, hyphens or underscores, starting with a letter. Reserved keys and prefixes (`managed-by`, `soldeck*`, `goog*`) cannot be used. |
| **Bound workloads** | Optional list of managed services and jobs in the same environment | Grants each selected workload permission to read, write and delete objects in the bucket. |

Soldeck always turns on uniform bucket-level access for managed buckets. It also adds its own management labels (`managed-by`, `soldeck-org`, `soldeck-env` and `soldeck-install`) alongside any labels you add.

## Giving a Service or Job access

When you select services or jobs under **Bound workloads** while creating or editing a managed bucket, Soldeck grants each selected workload's runtime service account the `roles/storage.objectUser` role on that bucket. That lets the service or job read, create, update and delete objects inside the bucket without broad project-wide storage access.

Soldeck does not inject the bucket name as an environment variable automatically. Pass the bucket name to your application through your own configuration or a secret (see [Secrets](secrets.md) and [Known limits](known-limits.md)).

## What the Bucket page shows

Click any managed bucket on the **Resources** tab, or an external bucket in the project **Map**, to open its bucket page. The header includes **Browse objects** (which opens the Cloud Storage browser in the Google Cloud Console) and a menu. The menu holds **Edit configuration** (managed buckets only), **Permissions in GCP Console**, **Lifecycle rules in GCP Console** and **Delete bucket…**.

The bucket page has two tabs: **Overview** and **Settings**. Buckets do not have a Logs & Metrics tab.

- **Overview**: shows live data read from Google Cloud across two cards:
  - **Bucket configuration**: location and location type, storage class, uniform access, public access prevention, file versioning, soft-delete retention, retention policy (with a **Locked** badge if locked), Autoclass, lifecycle rules, labels and **Technical details** (metageneration, project number and files sampled).
  - **Files in this bucket**: counts up to the **first 100** files and older versions (labelled **All files counted**, **First 100 only**, **Empty when checked** or **Listing unavailable**). It also shows the total size of the counted files, whether the bucket has files, and how many older file versions were seen in that sample. Soft-deleted files are not counted.
- **Settings**: for a managed bucket, lets you open **Edit configuration** and access **Remove this bucket**. For an external bucket, it notes that configuration is read-only in Soldeck and holds **Delete this bucket from GCP**.

## Editing a Managed Bucket

Open **Edit configuration** from the bucket page or from the **Resources** tab. You can change **Storage class**, **Labels**, **Object versioning**, **Public access prevention**, lifecycle rules and **Bound workloads**. Soldeck previews and applies the change in place without recreating the bucket.

Changes that relax access or can delete stored data require ticking a box under **Confirm these changes** before saving:

- Changing **Public access prevention** to **Inherited**.
- Turning **Object versioning** off on a bucket that currently has it on.
- Adding or shortening **Delete objects after (days)**.
- Adding or lowering **Noncurrent versions to keep**.

External buckets cannot be edited in Soldeck. Change their settings in the Google Cloud Console instead.

## Emptying and deleting a Bucket

Deleting a bucket requires `storage.buckets.delete` on your signed-in Google account. Deletion is blocked if the bucket has a **locked retention policy**, because Google Cloud refuses to delete buckets with one.

- **Managed Bucket**: managed buckets are created with force-destroy enabled, so removing one deletes every file and older version inside it along with the bucket itself.
  - Open **Settings** on the bucket page and use **Remove this bucket** (or delete it from the **Resources** tab).
  - Type the exact bucket name and click **Preview bucket removal**.
  - On a Protected environment, Soldeck waits for you to type the environment name and click **Confirm removal** before deleting.
- **External Bucket**: open **Settings** and click **Delete bucket from GCP…** (or delete it from the **Resources** tab).
  - Soldeck checks the bucket first. If it has files or Soldeck cannot list it, tick **Also delete the `<count>` in it** (or **Also delete everything in it**) so Soldeck deletes live and noncurrent file versions before removing the bucket.
  - Type the exact bucket name and click **Delete bucket**.
  - Deletion runs in the background with live progress (**Checking the bucket**, **Deleting files**, **Deleting the bucket**, **Confirming**). If deletion stops mid-way, Soldeck warns you that earlier batches may already have removed files.

Even after a bucket is deleted, Cloud Storage soft-delete retention may keep recoverable copies of deleted objects for the bucket's soft-delete window.

## Soldeck's own Buckets

Soldeck creates and uses two system buckets in your Google Cloud project when needed. Both appear in the project **Map** under unassigned resources, grouped under **Soldeck system**:

- **Records (state) bucket** (`<project-id>-soldeck-state`, or with an eight-character suffix if the plain name was taken): stores OpenTofu state, saved plans, progress records and install markers. It carries the **Soldeck system** badge. If another bucket in the project holds `soldeck/` or `soldeck-artifacts/` objects, Soldeck badges it **Holds Soldeck records**. After moving state to a new bucket, the old one is badged **Previous records location (kept)**.
- **GitHub source bucket** (`<project-id>-github-app-source`): holds source archives during GitHub builds (see [GitHub deploys](github-deploys.md)). It also carries the **Soldeck system** badge.

Soldeck warns you before deleting or emptying any of its own buckets and explains what would break if you continue. Removing the active records bucket breaks Soldeck's record of what it manages in that project. See [Existing resources](existing-resources.md) and [Backup and restore](backup-and-restore.md).
