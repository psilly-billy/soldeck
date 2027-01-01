# Create and manage buckets

This page helps you create a Cloud Storage bucket for files such as uploads, exports or backups, give services access to it, and delete it safely.

> **In short**
> - Choose **New resource → Bucket**. The name must be unique across all of Google Cloud.
> - Managed buckets always use uniform bucket-level access (one permission setting for the whole bucket) and block public access by default.
> - Tick a service or job under **Bound workloads** to let it read, write and delete files in the bucket.
> - Soldeck does not pass the bucket name to your app: set it as a plain environment variable or a secret.
> - Deleting a bucket deletes every file in it. Soldeck counts the files first and asks you to confirm the number.

A **managed bucket** is one Soldeck created. An **external bucket** was found in the project and is labelled **Existing in GCP** (see [Existing resources](existing-resources.md)).

## Create a bucket

1. Open an environment, go to **Resources** and choose **New resource → Bucket** (needs `storage.buckets.create`).
2. Enter a name and choose the settings (see [Bucket settings](#bucket-settings-and-allowed-values)).
3. Save. The bucket is created in the project's default region.

Soldeck always turns on uniform bucket-level access and adds its own labels (`managed-by`, `soldeck-org`, `soldeck-env`, `soldeck-install`) next to yours.

## Give a service or job access

1. Create or edit the bucket and tick services or jobs under **Bound workloads**.
2. Save. Soldeck grants each one's runtime service account `roles/storage.objectUser` on this bucket only: read, create, update and delete files, with no project-wide storage access.
3. Tell your app the bucket name: add it as a plain **Environment variable** on the service or job, or put it in a secret (see [Services](services.md#configuration-and-bindings) and [Secrets](secrets.md)). Soldeck does not set it for you.

Deleting a bound service or job also removes it from the buckets it was attached to, so a new service or job with the same name gets nothing until you attach it again.

## Edit a managed bucket

Open **Edit configuration** on the bucket page or in **Resources**. You can change **Storage class**, **Labels**, **Object versioning**, **Public access prevention**, the lifecycle rules and **Bound workloads**. The bucket is changed in place, never recreated.

Changes that open access or can delete stored data ask you to tick a box under **Confirm these changes**:

- changing **Public access prevention** to **Inherited**;
- turning **Object versioning** off when it is on;
- adding or shortening **Delete objects after (days)**;
- adding or lowering **Noncurrent versions to keep**.

External buckets cannot be edited in Soldeck; change them in the Cloud Console.

## Delete a bucket

Deleting needs `storage.buckets.delete`. A deleted bucket takes every file and older version with it.

### Managed bucket

1. Choose **Delete bucket…** in the bucket page's menu or its row menu on **Resources**, or use **Delete bucket** on the bucket's **Settings** tab.
2. If the bucket holds files, Soldeck counts them in Google Cloud and asks you to confirm the number ("Bucket uploads holds 124 files, older versions included…"). An empty bucket is not asked about.
3. Type the exact bucket name and choose **Delete bucket**.
4. On a Protected environment, or one that reviews changes, the deletion waits for your approval. On the **Settings** tab you can type the environment name and choose **Confirm deletion** there, or approve it on **Activity**.

How the count works:

- A very large bucket is counted up to 10,000 files and shown as "at least 10,000 files".
- If Soldeck cannot list the files, it says so and asks too; a failed listing is never taken for an empty bucket.
- A bucket Soldeck never recorded as made is counted too, because a failed change may still have made it. One Google does not have asks nothing.
- When the deletion waits for approval, its preview says how many files the bucket holds then. Soldeck counts once more when you approve, and asks again if there are more.

### External bucket

1. Choose **Delete bucket…** on **Settings**, in the page's menu, or in its row menu (on an environment's **Resources** tab when linked to it, otherwise under **Map → Not in any environment**).
2. If it has files or cannot be listed, tick **Also delete the `<count>` in it** (or **Also delete everything in it**).
3. Type the exact bucket name and choose **Delete bucket**.

The deletion runs in the background with progress: **Checking the bucket**, **Deleting files**, **Deleting the bucket**, **Confirming**. If it stops part way, earlier batches may already have removed files, and Soldeck says so.

### Getting a deleted bucket back

Only Cloud Storage soft delete can bring it back. When soft delete is on, Google keeps the bucket and its deleted files for its retention time (**Soft-delete retention** on the bucket page, 7 days by default); restore them in Google Cloud before then. Restore the bucket first (it comes back empty, because Soldeck deletes files before the bucket), then its files. Soldeck does not restore buckets. The delete dialog says which applies. With soft delete off, deletion cannot be undone.

## Reference

### Bucket settings and allowed values

| Setting | Allowed values | Notes |
|---|---|---|
| Bucket name | 3 to 48 lower-case letters, numbers or hyphens; starts with a letter, ends with a letter or number (for example `acme-shop-uploads`). | Unique across all of Google Cloud. Cannot start with `goog` or contain `google` (or a close misspelling such as `g00gle`): Google refuses those, so Soldeck does too. Cannot be changed later. |
| Location | The project's default region | Set automatically. |
| **Storage class** | `STANDARD` (default), `NEARLINE` or `ARCHIVE` | By how often files are read and how long they are kept. |
| **Object versioning** | Off (default) or on | Keeps older versions when a file is overwritten or deleted. Stored versions are billed. |
| **Public access prevention** | **Enforced (recommended)** (default) or **Inherited** | **Inherited** lets files be made public if project rules allow it, so it asks for a confirmation. |
| **Delete objects after (days)** | Blank (off) or `1` to `3650` | Lifecycle rule that deletes files once they reach that age. |
| **Noncurrent versions to keep** | Blank (off) or `1` to `100` | Lifecycle rule; only when **Object versioning** is on. |
| **Labels** | Up to 32 `key = value` pairs | Keys: 1 to 63 lower-case letters, digits, hyphens or underscores, starting with a letter. `managed-by`, `soldeck*` and `goog*` are reserved. |
| **Bound workloads** | Managed services and jobs in the same environment | Each gets file read, write and delete access. |

### The bucket page

Open a managed bucket from **Resources**, or an external one from the project **Map**. The header has **Browse objects** (opens the Cloud Storage browser in the console) and a menu: **Edit configuration** (managed only), **Permissions in GCP Console**, **Lifecycle rules in GCP Console** and **Delete bucket…**.

| Tab | What it holds |
|---|---|
| **Overview** | **Bucket configuration**: location and type, storage class, uniform access, public access prevention, versioning, soft-delete retention, retention policy (**Locked** badge if locked), Autoclass, lifecycle rules, labels, **Technical details**. **Files in this bucket**: counts up to the **first 100** files and older versions (**All files counted**, **First 100 only**, **Empty when checked** or **Listing unavailable**), their total size, and older versions seen. Soft-deleted files are not counted. |
| **Settings** | Managed: **Edit configuration** and **Delete bucket**. External: a note that configuration is read-only, and **Delete bucket from Google Cloud**. |

Buckets have no Logs & Metrics tab.

### Soldeck's own buckets

Soldeck creates these when needed. Both appear on the project **Map** under **Soldeck system** with the **Soldeck system** badge.

| Bucket | Name | Holds |
|---|---|---|
| Records bucket | `<project-id>-soldeck-state`, or with an eight-character ending if that name was taken | OpenTofu state, saved previews, progress records and install markers |
| GitHub source bucket | `<project-id>-github-app-source` | Source archives during GitHub builds (see [Deploys from GitHub](github-deploys.md)) |

Another bucket that holds `soldeck/` or `soldeck-artifacts/` files is badged **Holds Soldeck records**. After records move to a new bucket, the old one is badged **Previous records location (kept)**. Soldeck asks before deleting or emptying any of them and says what would break: removing the active records bucket breaks Soldeck's record of what it manages in that project. See [Existing resources](existing-resources.md#soldeck-system-resources) and [Backup and restore](backup-and-restore.md).

## What can go wrong

| Symptom | Fix |
|---|---|
| The name is refused | It is taken somewhere in Google Cloud, or contains `google` or starts with `goog`. Choose another. When you save a new bucket, Soldeck asks Google about the name: one that a bucket in another project already uses is refused there, before any change is made. |
| A bucket shows **Failed** because its name was taken, and it was never created | Delete it on its **Settings** tab and create a bucket with another name. Soldeck removes its own record: the project has no bucket of that name, so nothing is deleted in Google Cloud. |
| Deleting is refused because of a **locked retention policy** | Google does not delete files still under retention, so the deletion would stop half way. Soldeck checks when you ask and again before deleting. Delete the bucket in the console once every file is past its retention time. |
| A change says it removes a lifecycle rule | A rule whose only condition is zero could not be kept safely. See below. |
| The preview stops while keeping a lifecycle rule | Soldeck could not read the bucket's rules, or they changed meanwhile. Preview the change again. |

More: [Fix a change that waits or failed](fix-changes.md).

## How it works

### Changes made outside Soldeck

Soldeck sets two kinds of lifecycle rule: **Delete objects after (days)** and **Noncurrent versions to keep**. A rule of either kind is Soldeck's while you set that kind in Soldeck, did at its last applied change, or tried to in an apply that failed, stopped or was abandoned (until the next successful apply).

- Every other lifecycle rule, for example one added in the console that moves old files to a colder class, is kept by every later change, also one that deletes another resource. The preview says so ("Bucket uploads keeps 1 lifecycle rule added outside Soldeck.").
- A rule of a kind Soldeck sets that was changed in the console is set back; the preview names it and the change waits for your approval. To take over a console rule, set the same kind in Soldeck.
- Kept rules come after Soldeck's; order does not change what they do. A change that only reorders rules, or removes one of Soldeck's own kinds, is not reported as setting back an outside change.
- Other settings changed in the console, such as CORS rules or the retention policy, are set back by the next change after the same warning (see [Known limits](known-limits.md)).

**Zero conditions.** A condition such as "age 0 days" acts on every file at once. OpenTofu's records store 0 both for zero and for "not set", so written back from the records alone, "files under tmp/ that became noncurrent 0 days ago" would become "files under tmp/", which also deletes live files. So before a change keeps a rule added outside Soldeck, Soldeck reads the rules from Cloud Storage and sends exactly the zeros it has. If that read fails, or the rules change before the plan, the preview stops and nothing changes. Should a rule whose only condition is zero still reach the plan unsettled, the change says it removes that rule and waits for your approval.

## Related pages

- [Services](services.md) and [Jobs and schedules](jobs-and-schedules.md): what you bind a bucket to.
- [Existing resources](existing-resources.md): buckets you made elsewhere.
- [Billing and cost](billing-and-cost.md): buckets are charged by use.
