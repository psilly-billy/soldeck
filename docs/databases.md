# Databases

This guide explains how you create, configure, connect, operate, back up, clone and delete Cloud SQL for PostgreSQL databases in Soldeck. For internal details on durable administration, password rotation cutover and recovery, read replicas, and metrics, see [Database recovery](database-recovery.md), [Database replicas](database-replicas.md), and [Database observability](database-observability.md).

## In short

- A managed database is a private Cloud SQL for PostgreSQL instance that Soldeck created; an external database was found in the project and is labelled Existing in GCP.
- Managed databases run on a private VPC network with no public IP address and encrypted connections.
- You can bind services and jobs to a database, manage PostgreSQL users and logical databases, rotate passwords, and add read replicas.
- You can start, stop, restart, fail over, back up, restore, clone, import and export databases from the database page.

## Creating a Database

In an environment workspace, choose **New resource → Database** (requires `cloudsql.instances.create`). Soldeck creates a Cloud SQL Enterprise PostgreSQL instance on a private VPC network through OpenTofu.

The form shows an approximate monthly cost while you choose: the instance, its storage, Regional HA and each read replica, and what the disk costs if it grows to its limit. When you edit a database, it shows the cost now and after the change. The figure comes from Google's list prices bundled with Soldeck (see [Billing and cost](billing-and-cost.md#approximate-cost-before-you-create-something)). The change preview names it again. Backups are not in the figure: Cloud SQL charges for the GB the backups store, and after the first full one each backup stores only what changed, so their size depends on how much your data changes. The form gives the price per GB instead (about $0.08 a month in us-central1).

| Setting | Allowed values | Default |
|---|---|---|
| **Name** | 1 to 48 lower-case letters, numbers or hyphens; starts with a letter, ends with a letter or number. Cannot be changed after creation. | None (required) |
| **PostgreSQL version** | `PostgreSQL 13` through `PostgreSQL 18` (`POSTGRES_13`–`POSTGRES_18`). Cannot be downgraded after creation. | `PostgreSQL 16` |
| **Machine size** | `micro` (`db-f1-micro`, shared vCPU), `small` (`db-custom-1-3840`, 1 vCPU, 3.75 GB), `medium` (`db-custom-2-7680`, 2 vCPU, 7.5 GB). Cloud SQL offers no shared vCPU machines in asia-southeast4 or us-west8, so `micro` is refused there before anything is created, and a new database starts on `small`. | `micro` (`small` where micro is not offered) |
| **Storage (GB)** | Integer `10` to `65536` GB. Cannot be reduced after creation. | `10` |
| **Networking** | Always **Private** (no public IP address; TLS required through `ENCRYPTED_ONLY`). | **Private** |
| **Deployment** | **Zonal (single zone)** (`ZONAL`) or **Regional HA (multi-zone)** (`REGIONAL`). Regional HA requires `small` or `medium`, automated backups, and point-in-time recovery. | **Zonal (single zone)** |
| **Preferred zone** | Optional zone in the project's default region (for example `europe-west1-b`). | **Automatic (Google chooses)** |
| **Automated daily backups** | Enabled or disabled. Required for Regional HA and read replicas. | Enabled |
| **Backup window (UTC)** | `HH:MM` UTC when automated backups are enabled. | `03:00` |
| **Backups retained** | Integer `1` to `365` backup snapshots (count, not days). | `7` |
| **Point-in-time recovery** | Enabled or disabled (requires automated backups). Transaction logs are kept for `min(retained backups, 7)` days. Required for Regional HA, read replicas, and point-in-time clones. Google keeps the logs at no extra charge. | Enabled (new databases with automated backups) |
| **Automatic storage increases** | Enabled or disabled. | Enabled |
| **Storage growth limit** | `0` (No limit) or integer from current storage size up to `65536` GB (when automatic storage increases is enabled). | Twice the storage size, at least `100` GB (new databases) |
| **IAM database authentication** | Enabled or disabled. Grants bound workloads `roles/cloudsql.instanceUser`. | Disabled |
| **Deletion protection** | Enabled or disabled on Standard environments; always enabled on Protected environments. While it is on, Google Cloud refuses to delete the database from Soldeck, the Cloud Console or gcloud. | Enabled (new databases) |
| **Database flags** | Optional **Maximum connections** (`14`–`262140`), **Slow query logging** (`-1`–`2147483647` ms), **Work memory (work_mem, KB)** (`64`–`2147483647`), **Maintenance work memory (maintenance_work_mem, KB)** (`1024`–`2147483647`), and **Query statistics (pg_stat_statements)**. | Cloud SQL defaults |
| **Bound workloads** | Optional managed services and jobs in the same environment. | None |

### Safety defaults for new databases

A new database starts with **Deletion protection** and **Point-in-time recovery** on, in every environment. This applies to the form, to blueprints that create a database, and to API requests that leave these settings out.

- **Deletion protection** guards against deleting the database by mistake. While it is on, Google Cloud refuses to delete the database and its read replicas, whoever asks. To delete the database, turn it off and apply that change first. You can turn it off when you create the database.
- **Point-in-time recovery** lets you restore or clone the database as it was at any moment in the last few days, not only at the last daily backup. It has no extra monthly charge: since January 2023 Google keeps the recovery logs in Cloud Storage at no added cost. A few copies of the logs also stay on the database disk, which you already pay for. It needs automated backups; a new database without backups gets it off. On a database that already runs, turning it on or off restarts the database, so plan a quiet moment for it. Source: Google's [Restore an instance](https://cloud.google.com/sql/docs/postgres/backup-recovery/restore) page, "Log storage for point-in-time recovery".

If the first change of a new database fails after Google Cloud created the instance (for example a later step of the same change failed), the instance is in Google Cloud with deletion protection on, but Soldeck never recorded it as applied. You can save the database again to finish it, or delete it from Soldeck: Soldeck then turns that protection off just before it deletes the instance, with the backup choice you make, and the preview says so. The same holds when you tear down the environment. A database Soldeck applied keeps the rule above: turn deletion protection off and apply that first. Another change in the environment that would remove such an instance stops and asks you to delete the database from Soldeck first.

A database created before these defaults keeps what it has. Saving it from the form keeps the values the form shows, and an API request that leaves either setting out keeps the stored value. Nothing about it changes until you change it.

### Storage growth limit

Cloud SQL storage can grow, but it can never be made smaller. Without a limit, a runaway (a log table nobody prunes, a stuck replication slot) keeps adding disk you pay for every month. So a new database gets a limit by default: twice the storage you choose, and at least 100 GB. A 10 GB database can grow to 100 GB; a 300 GB database to 600 GB. The form and the change preview show what the disk costs at that size.

You can change the limit at any time, or set it to `0` for no limit. When the disk reaches the limit, it stops growing. A database whose disk is full can go offline, so raise the limit before it is reached; the database page shows the disk size.

Databases created before this default keep what they have. A database with no limit keeps no limit: Soldeck does not add one on its own. Every change preview of its environment says so ("storage increases on its own with no limit, as before"), and the database page says so too, until you set a limit in its settings. An edit that does not name a limit keeps the database's own. An edit that makes the disk larger than its limit is refused; raise the limit too.

Read replicas grow with their primary, up to the same limit (or their own size when that is larger). Cloud SQL gives a clone the settings of the database it was cloned from, a growth limit of "no limit" too. Soldeck then sets the clone's limit: the one you enter under **Clone to a new instance**, or by default twice the clone's disk size, at least 100 GB. Enter 0 to keep no limit. The preview of the clone names the limit.

### Changes made outside Soldeck

Soldeck changes only the database flags it sets: maximum connections, slow query logging, work memory, maintenance work memory, query statistics and IAM database authentication, when you set them in Soldeck now or did at its last applied change. A setting Soldeck tried to set in an apply that then failed, stopped or was abandoned counts as Soldeck's too, until the next successful apply: that apply may have written it, so taking it out again in Soldeck removes it. A flag added in the Google Cloud console or with `gcloud sql instances patch --database-flags`, on the database or on a read replica, is kept by every later change Soldeck applies, also one that deletes another resource of the environment. The preview of a change that updates the database says so ("Database main keeps the database flag temp_file_limit, set outside Soldeck."). To take over such a flag, set it in Soldeck; from then on Soldeck manages its value. A flag Soldeck sets that was changed in the console is set back to the value saved in Soldeck; the preview names it, and the change waits for your approval.

Other settings changed in the console, such as the maintenance window or a network setting, are set back by the next change, after the same warning (see [Known limits](known-limits.md)).

## The Database page

![A database page: instance facts, the start, stop and restart buttons, and the connected services](images/database.png)

Select a database in **Resources** to open its detail page. It has five tabs:

- **Overview**: **Instance** facts, **Start**, **Stop**, **Restart**, and **Fail over** controls, bound workloads, and **Recent Cloud SQL operations**.
- **Connections**: five sections: **Connect**, **Users**, **Databases** (logical databases), **Replicas**, and **Migration jobs**.
- **Backups & restore**: **Backups** (take, restore, delete backups, and **Clone to a new instance**) and **Import / Export** (Cloud Storage transfer).
- **Logs & Metrics**: Cloud Monitoring metric cards and Cloud Logging entries.
- **Settings**: **Edit configuration** (managed databases) and **Delete database**.

## Connecting a Service or Job

- **Managed Database**: tick the service or job under **Bound workloads** when creating or editing the database. Soldeck connects those workloads to the environment's private VPC network and grants each workload's service account `roles/cloudsql.client`. If **IAM database authentication** is on, Soldeck also grants `roles/cloudsql.instanceUser`. PostgreSQL `GRANT`s remain managed inside PostgreSQL.
- **External Database**: select the synced external database under **External databases** on the service or job form (up to 16). Soldeck mounts `/cloudsql` (or attaches private VPC access) and sets `SOLDECK_EXTERNAL_DATABASES` with non-secret connection details.

Open **Connections → Connect** on the database page to copy the **Cloud SQL Auth Proxy command**, **Instance connection name**, **Cloud SQL Auth Proxy URL template**, and **Direct Private-VPC URL template**.

## Starting, stopping, restarting and failing over

On the **Overview** tab under **Instance**, you can choose **Start**, **Stop**, **Restart**, or **Fail over** (for Regional HA instances only). Each action asks for an inline confirmation: **Start instance**, **Stop instance**, **Restart instance**, or **Fail over instance**.

- **Stop** disconnects active clients until you start the instance again.
- **Start** resumes compute billing for the instance.
- **Restart** and **Fail over** temporarily disconnect clients.

## Users, logical databases and password rotation

- **Logical databases** (**Connections → Databases**): create or delete PostgreSQL databases inside the instance.
- **Users** (**Connections → Users**): choose **Create user** to add a user.
  - A **Built-in** password user takes a password of 8 to 1024 characters. You can also leave it blank and pick a managed secret in the same environment so Soldeck generates and stores the password.
  - You can also create an **IAM user** or an **IAM service account** when **IAM database authentication** is enabled.
  - On a Protected environment, creating a built-in user or deleting a user or database asks you to confirm with the environment name.
- **Password rotation**: choose **Rotate password** on a built-in user and provide a new password or a managed secret. Pick **Soldeck updates the apps (prepared switch-over)** or **I update the apps myself (manual switch-over)**, tick the interruption acknowledgement, and choose **Prepare password rotation**. Soldeck stages and verifies the rollout before changing Cloud SQL. See [Database recovery](database-recovery.md) for cutover approval and recovery.

## Backups, restore, clone and transfer

Open **Backups & restore**, or choose **Back up** in the header:

- **On-demand backups**: choose **Back up now** (requires `cloudsql.backupRuns.create`; unavailable while the instance is stopped) and confirm **Back up now**. You can delete an on-demand backup from the list by typing its backup ID.
- **Restore**: choose **Restore** on a successful backup, select a **Restore destination** (a managed database in the project), review the source-to-destination summary, and choose **Restore backup**.
- **Clone**: under **Clone to a new instance**, choose **Current state** or **Point in time (UTC)**. Point-in-time cloning requires point-in-time recovery enabled and an explicit UTC RFC3339 timestamp ending in `Z`. Enter a **New Cloud SQL instance name**. **Storage growth limit of the clone (GB)** is empty for the default (twice the clone's disk size, at least 100 GB), 0 for no limit, or a size in GB. Then choose **Clone instance** or **Clone to point in time**.
- **Import / Export**: export to or import from a Cloud Storage bucket with uniform bucket-level access.

See [Database recovery](database-recovery.md) for backup, clone and transfer internals.

## Read replicas

A read replica is a read-only copy of a database that stays in sync with the primary. When editing a managed database (**Settings → Edit configuration**), expand **Read replicas** and choose **Add read replica**.

Read replicas require:

- Automated backups and point-in-time recovery on the primary.
- A dedicated machine size (`small` or `medium`) and storage at least as large as the primary.
- Private networking with encrypted connections.

You can pick a different region and **Zonal (default)** or **Regional HA** availability. Region and storage decreases cannot be changed in place after creation.

Open **Connections → Replicas** to view read-only connection templates. For an external read replica, **Promote replica to standalone** turns it into a writable standalone instance. This action is not offered for Soldeck-managed replicas. See [Database replicas](database-replicas.md).

## Metrics and logs

Open **Logs & Metrics** on the database page to view five Cloud Monitoring cards across `1h` (default), `6h`, `24h`, and `7d`: **CPU utilization**, **Memory utilization**, **Disk utilization**, **Connections** (includes idle sessions), and **Replication lag**. Each card shows the current value, **Min**, **Avg**, **Max** and a sparkline, with Cloud Logging entries underneath. Viewing metrics requires `monitoring.timeSeries.list`. See [Database observability](database-observability.md).

## Deleting a Database and kept backups

Cloud SQL deletes an instance's automated and on-demand backups along with the instance. When you delete a managed database (**Settings → Delete database**, requires `cloudsql.instances.delete`), type the database name and choose **What happens to the data**:

- **Keep a final backup (recommended)**: Cloud SQL takes a final backup kept for `1` to `365` days (default `30`), billed as Cloud SQL backup storage (roughly $0.08 per GB per month). You can also tick **Also keep the existing automated and on-demand backups**, which works only while the database is running.
- **Delete without a final backup**: Soldeck asks you once more to confirm. All data and backups are deleted permanently.

If deletion protection is on (new databases have it on), switch the environment to Standard (if it is Protected), turn off **Deletion protection**, and apply that change before deleting. The same applies before tearing down the environment or deleting the application. A teardown that meets such a database stops and names it, for example "Deletion protection is on for the database demo-db, so it cannot be deleted. Turn it off first: edit the database, untick Deletion protection and apply. Then tear down the Environment again."

Backups kept after deletion appear at project scope under **Resources → Databases → Backups of deleted databases**. Expand **How to restore** for the `gcloud sql backups restore` command. Soldeck does not restore deleted-instance backups directly, and a restored instance appears as **Existing in GCP**. To remove a kept backup, choose **Delete** and type the deleted instance name (requires `cloudsql.backupRuns.delete`).

### Private network cleanup

When you delete the last managed database in an environment, Soldeck removes the `servicenetworking-googleapis-com` peering from the environment's private network through Compute Engine (`compute.networks.removePeering`). The same cleanup runs when you tear down an environment or delete an application that has a managed database. For hours, sometimes days, after a Cloud SQL instance is deleted, Google's Service Networking API refuses to delete that connection, so the change would stop half way and leave the network behind. Removing the peering from the network's side is accepted at once, and the change then deletes the address range and the network. This step is best effort: if Google refuses it, the change goes on and reports what is still in the way.

A service connected to a database sends its traffic into the private network through an address Cloud Run takes in the environment's subnet. After the service is deleted, Google keeps that address for one to two hours, and refuses to delete the subnet and the network until it lets it go. A teardown that reaches the network in that time stops with "Environment teardown is incomplete … Google advises waiting one to two hours for Cloud Run to release Direct VPC egress IP addresses": the service, the database and the secrets are already gone, and only the network pieces are left. They cost nothing. Wait, then choose **Prepare teardown again** under **Danger zone** in the environment's **Settings** tab to finish it.

Your Google account must hold `compute.networks.removePeering`; without it, those delete controls are disabled. Deleting an external database does not touch any network and does not need this permission.
