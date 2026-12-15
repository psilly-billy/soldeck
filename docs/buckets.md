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
- **Settings**: for a managed bucket, lets you open **Edit configuration** and access **Delete bucket**. For an external bucket, it notes that configuration is read-only in Soldeck and holds **Delete bucket from Google Cloud**.

## Editing a Managed Bucket

Open **Edit configuration** from the bucket page or from the **Resources** tab. You can change **Storage class**, **Labels**, **Object versioning**, **Public access prevention**, lifecycle rules and **Bound workloads**. Soldeck previews and applies the change in place without recreating the bucket.

Changes that relax access or can delete stored data require ticking a box under **Confirm these changes** before saving:

- Changing **Public access prevention** to **Inherited**.
- Turning **Object versioning** off on a bucket that currently has it on.
- Adding or shortening **Delete objects after (days)**.
- Adding or lowering **Noncurrent versions to keep**.

External buckets cannot be edited in Soldeck. Change their settings in the Google Cloud Console instead.

### Changes made outside Soldeck

Soldeck sets two kinds of lifecycle rule: **Delete objects after (days)** and **Noncurrent versions to keep**. A rule of either kind on the bucket is Soldeck's while you set that kind in Soldeck, or did at its last applied change, or tried to in an apply that then failed, stopped or was abandoned (until the next successful apply). Every other lifecycle rule, for example one added in the Google Cloud console that moves old objects to a colder storage class or deletes objects under a prefix, is kept by every later change Soldeck applies, also one that deletes another resource of the environment. The preview of a change that updates the bucket says so ("Bucket uploads keeps 1 lifecycle rule added outside Soldeck."). A rule of a kind Soldeck sets that was changed in the console is set back to the value saved in Soldeck; the preview names it first, and the change waits for your approval. To take over a rule made in the console, set the same kind in Soldeck: Soldeck's rule then replaces it. Kept rules come after Soldeck's own rules; their order does not change what they do. So a change that only reorders the rules, or that removes one of Soldeck's own kinds (you cleared **Delete objects after**, for example), is not reported as setting back a change made outside Soldeck: Soldeck compares the rules themselves, not their order or the empty conditions Cloud Storage adds when it reads them back.

A condition that is zero, such as "age 0 days" (a common way to act on every object at once) or "0 days since an object became noncurrent", needs care: OpenTofu's records store 0 both for a zero and for a condition that is not set, and the OpenTofu provider leaves a zero out of what it sends unless told to send it. Written back from those records alone, "objects under tmp/ that became noncurrent 0 days ago" would become "objects under tmp/", which also deletes live files. So before a change keeps a rule added outside Soldeck, Soldeck reads the bucket's lifecycle rules from Cloud Storage and sends exactly the zeros Cloud Storage has. If that read fails, the preview stops and nothing is changed. If the rules change between that read and the plan, the preview stops too; preview the change again. Should a rule whose only condition is zero still reach the plan unsettled, a change that writes the bucket's lifecycle rules says in its preview that it removes that rule and waits for your approval.

Other bucket settings changed in the console, such as CORS rules or the retention policy, are set back by the next change, after the same warning (see [Known limits](known-limits.md)).

## Emptying and deleting a Bucket

Deleting a bucket requires `storage.buckets.delete` on your signed-in Google account. Soldeck refuses to delete a bucket with a **locked retention policy**: Google Cloud does not delete files that are still under retention, so the deletion would stop halfway with part of the files gone. Soldeck reads the bucket in Google Cloud when you ask, and again when it prepares the deletion, and nothing is deleted if the lock is on. Delete such a bucket in the Google Cloud console once every file is past its retention time.

- **Managed Bucket**: deleting a managed bucket deletes every file and older version inside it along with the bucket itself. So when you ask, Soldeck counts the files in Google Cloud. If the bucket holds any, Soldeck asks you to confirm that number first ("Bucket uploads holds 124 files, older versions included…"). A very large bucket is counted up to 10,000 files and shown as "at least 10,000 files". If Soldeck cannot list the files, it says so and asks too; it never takes a failed listing for an empty bucket. Nothing is queued until you confirm. An empty bucket is not asked about. Soldeck also counts a bucket it never recorded as made, because a change that failed may still have made it in Google Cloud; one that Google does not have asks nothing. When the deletion waits for your approval, its preview says how many files the bucket holds then, and Soldeck counts them once more when you approve: if there are more than when you asked, it asks again with the new number. There are two ways in, with the same checks:
  - **Delete bucket…** in the bucket page's menu, or in the bucket's row menu on the **Resources** tab, opens a dialog. Type the exact bucket name and click **Delete bucket**. On a Protected environment, or one that reviews changes, the deletion then waits for your approval on the environment's **Activity** tab.
  - **Delete bucket** on the bucket page's **Settings** tab. Type the exact bucket name and click **Delete bucket**. When the deletion waits for your approval (a Protected environment, or one that reviews changes), type the environment name there and click **Confirm deletion**, or approve it on the **Activity** tab.
- **External Bucket**: choose **Delete bucket…** on **Settings**, in the bucket page's menu, or in the bucket's row menu: on an environment's **Resources** tab when the bucket is linked to that environment, otherwise under **Map → Not in any environment**.
  - Soldeck checks the bucket first. If it has files or Soldeck cannot list it, tick **Also delete the `<count>` in it** (or **Also delete everything in it**) so Soldeck deletes live and noncurrent file versions before removing the bucket.
  - Type the exact bucket name and click **Delete bucket**.
  - Deletion runs in the background with live progress (**Checking the bucket**, **Deleting files**, **Deleting the bucket**, **Confirming**). If deletion stops mid-way, Soldeck warns you that earlier batches may already have removed files.

A deleted bucket can come back only through Cloud Storage soft delete. When soft delete is on, Google Cloud keeps the bucket and its deleted files for the bucket's retention time (**Soft-delete retention** on the bucket page, 7 days by default) and you can restore them in Google Cloud until then; Soldeck does not restore buckets. Restore the bucket first: it comes back empty, because Soldeck deletes the files before the bucket. Then restore its files, which Google Cloud kept for the same time. The delete dialog says which applies. When soft delete is off, the deletion cannot be undone.

## Soldeck's own Buckets

Soldeck creates and uses two system buckets in your Google Cloud project when needed. Both appear in the project **Map** under unassigned resources, grouped under **Soldeck system**:

- **Records (state) bucket** (`<project-id>-soldeck-state`, or with an eight-character suffix if the plain name was taken): stores OpenTofu state, saved plans, progress records and install markers. It carries the **Soldeck system** badge. If another bucket in the project holds `soldeck/` or `soldeck-artifacts/` objects, Soldeck badges it **Holds Soldeck records**. After moving state to a new bucket, the old one is badged **Previous records location (kept)**.
- **GitHub source bucket** (`<project-id>-github-app-source`): holds source archives during GitHub builds (see [GitHub deploys](github-deploys.md)). It also carries the **Soldeck system** badge.

Soldeck warns you before deleting or emptying any of its own buckets and explains what would break if you continue. Removing the active records bucket breaks Soldeck's record of what it manages in that project. See [Existing resources](existing-resources.md) and [Backup and restore](backup-and-restore.md).
