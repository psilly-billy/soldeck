# Create and run databases

This page helps you create a Cloud SQL for PostgreSQL or MySQL database, connect services to it, and back it up, restore, clone or delete it.

> **In short**
> - Choose **New resource → Database**. The form shows about what it costs a month.
> - A new database is private (no public IP address, encrypted connections only) and starts with **Deletion protection** and **Point-in-time recovery** on.
> - Connect a service or job by ticking it under **Bound workloads** on the database.
> - Back up, restore, clone and move data on the **Backups & restore** tab; manage users on **Connections**.
> - To delete a database, type its name and choose whether to keep a final backup. With deletion protection on, also tick that Soldeck may turn it off.

A **managed database** is a Cloud SQL instance Soldeck created. An **external database** was found in the project and is labelled **Existing in GCP** (see [Existing resources](existing-resources.md)). Internals: [Database recovery](database-recovery.md), [Database replicas](database-replicas.md), [Database observability](database-observability.md).

## Create a database

1. In an environment, choose **New resource → Database** (needs `cloudsql.instances.create`).
2. Choose the **Engine** (**PostgreSQL** or **MySQL**) and fill in the settings (see [Database settings](#database-settings-and-allowed-values)). The form shows an approximate monthly cost as you choose: the instance, storage, Regional HA, each read replica, and what the disk costs if it grows to its limit.
3. Save. Soldeck creates a Cloud SQL Enterprise PostgreSQL or MySQL instance on the environment's private network. The change preview names the cost again.

Backups are not in the cost figure: Cloud SQL charges per GB they store, and after the first full backup each stores only what changed. The form gives the price per GB instead (about $0.08 a month in us-central1). Prices come from Google's list prices bundled with Soldeck (see [Billing and cost](billing-and-cost.md#approximate-cost-before-you-create-something)).

## PostgreSQL or MySQL

Soldeck manages both engines through the same **Database** resource, with the same tiers, storage limits, backups, read replicas, cost estimates and bound workloads. What differs:

| | PostgreSQL | MySQL |
|---|---|---|
| **Versions** | `13` to `18` (default `16`). Cannot be downgraded. | `8.0` and `8.4` (default `8.4`). Cannot be downgraded. |
| **Port** | `5432` | `3306` |
| **Admin user** | `postgres` | None on a new database: create a **Built-in** user under **Connections → Users**, which may grant permissions. `root` exists only on instances made outside Soldeck. |
| **IAM database user name** | Service account email without `.gserviceaccount.com` | The part of the email before `@` (up to 32 characters) |
| **Connection limit (`max_connections`)** | `14` to `262140` | `1` to `100000` |
| **PostgreSQL-only settings** | **Slow query logging**, **Work memory (`work_mem`)**, **Maintenance work memory (`maintenance_work_mem`)**, **Query statistics (`pg_stat_statements`)** | Not offered in Soldeck (disabled in the form; flags set in Google Cloud are kept) |

- **Engine is fixed at creation.** Cloud SQL cannot switch an existing instance between engines. To move from one engine to the other, create a new database and move the data yourself.
- **Point-in-time recovery** works the same for you on both engines (Google implements it with write-ahead log archiving on PostgreSQL and binary logging on MySQL; turning it on or off on a running database restarts it).
- **Pricing** is the same for MySQL and PostgreSQL instances of the same size and storage.
- **Blueprints** stay PostgreSQL.

### Safety defaults for new databases

A new database starts with **Deletion protection** and **Point-in-time recovery** on, in every environment. This applies to the form, to blueprints, and to API requests that leave these settings out.

- **Deletion protection**: while it is on, Google Cloud refuses to delete the database and its read replicas, whoever asks (Soldeck, the Cloud Console or gcloud). You can turn it off when you create the database.
- **Point-in-time recovery**: lets you restore or clone the database as it was at any moment of the last few days, not only at the last daily backup. Google implements it with write-ahead log archiving on PostgreSQL and binary logging on MySQL. No extra monthly charge: since January 2023 Google keeps the recovery logs in Cloud Storage at no added cost; a few copies also stay on the database disk you already pay for. It needs automated backups (a new database without backups gets it off). Turning it on or off on a running database restarts it. Source: Google's [Restore an instance](https://cloud.google.com/sql/docs/postgres/backup-recovery/restore) page, "Log storage for point-in-time recovery".

Saving an existing database from the form keeps the values the form shows, and an API request that leaves either setting out keeps the stored value.

### Storage growth limit

Cloud SQL storage can grow but never shrink. Without a limit, a runaway (a log table nobody prunes, a stuck replication slot) keeps adding disk you pay for every month. So a new database gets a limit: twice the storage you choose, at least 100 GB. A 10 GB database can grow to 100 GB; a 300 GB one to 600 GB.

- Change the limit at any time, or set `0` for no limit. The form and preview show what the disk costs at the limit.
- When the disk reaches the limit it stops growing. A database whose disk is full can go offline, so raise the limit in time; the database page shows the disk size.
- An edit that does not name a limit keeps the database's own. An edit that makes the disk larger than its limit is refused; raise the limit too.
- Read replicas grow with their primary, up to the same limit (or their own size when larger).
- A clone gets the limit you enter under **Clone to a new instance**, or by default twice the clone's disk size, at least 100 GB. Enter `0` for no limit. The clone's preview names it.

## Connect a service or job

- **Managed database**: tick the service or job under **Bound workloads** when you create or edit the database. Soldeck connects it to the environment's private network and grants its service account `roles/cloudsql.client` (and `roles/cloudsql.instanceUser` when **IAM database authentication** is on). Attaching a new service or job updates the project's access policy (`resourcemanager.projects.setIamPolicy`); without that permission, the form shows why and disables saving when a new workload is ticked. Deleting a bound service or job also removes it from the database's bound workloads, so a new one with the same name gets nothing until you attach it again. SQL `GRANT`s stay inside PostgreSQL or MySQL.
- **External database**: select synced PostgreSQL or MySQL instances under **External databases** on the service or job form (up to 16). Soldeck mounts `/cloudsql` (or adds private network access) and sets `SOLDECK_EXTERNAL_DATABASES` with connection details that are not secret (including the engine's port, `5432` or `3306`, and MySQL's shorter IAM user name).

Open **Connections → Connect** on the database page to copy the **Cloud SQL Auth Proxy command**, **Instance connection name**, **Cloud SQL Auth Proxy URL template** (`postgresql://` on port `5432` or `mysql://` on port `3306`) and **Direct Private-VPC URL template**.

## Start, stop, restart and fail over

On **Overview** under **Instance**, choose **Start**, **Stop**, **Restart** or **Fail over** (Regional HA only), then confirm with **Start instance**, **Stop instance**, **Restart instance** or **Fail over instance**.

- **Stop** disconnects clients until you start it again.
- **Start** resumes compute billing.
- **Restart** and **Fail over** disconnect clients for a moment.

## Users, logical databases and password rotation

- **Logical databases** (**Connections → Databases**): create or delete databases inside the instance.
  - On PostgreSQL, optional **Charset** (`UTF8`, `SQL_ASCII`, `LATIN1`) and **Collation** follow Cloud SQL's `template1`.
  - On MySQL, optional **Character set** (`utf8mb4`, `utf8mb3`, `latin1`, `ascii`) and **Collation** (such as `utf8mb4_0900_ai_ci`) default to the server default (`utf8mb4`) when left empty.
  - Built-in system databases (`postgres`, `template0`, `template1` on PostgreSQL; `mysql`, `sys`, `information_schema`, `performance_schema` on MySQL) cannot be deleted from the list.
- **Users** (**Connections → Users**): choose **Create user**.
  - A **Built-in** user takes a password of 8 to 1024 characters, or leave it blank and pick a managed secret in the same environment so Soldeck makes and stores the password. MySQL user names are up to 32 characters.
  - With **IAM database authentication** on, you can also create an **IAM user** or an **IAM service account**. Enter the full email address; on MySQL, Cloud SQL signs IAM users in by the part before `@` (up to 32 characters). Choose **SQL GRANTs** on an IAM user to copy engine-specific `GRANT` statements to run as `postgres` on PostgreSQL, or as a **Built-in** user created under **Connections → Users** on MySQL (a new managed MySQL database has no `root` user, and a **Built-in** user created here may grant permissions; `root` exists only on instances made outside Soldeck).
  - Built-in admin and system users (`postgres`, `pg_*` on PostgreSQL; `root`, `mysql.*` on MySQL) are protected from deletion in the list.
  - On a Protected environment, creating a built-in user or deleting a user or database asks for the environment name.
- **Password rotation**:
  1. Choose **Rotate password** on a built-in user and give a new password or a managed secret.
  2. Pick **Soldeck updates the apps (prepared switch-over)** or **I update the apps myself (manual switch-over)**.
  3. Tick the interruption acknowledgement and choose **Prepare password rotation**. Soldeck stages and checks the rollout before it changes Cloud SQL. Approval and recovery: [Database recovery](database-recovery.md).

## Backups, restore, clone and transfer

Open **Backups & restore**, or choose **Back up** in the header.

| Action | Steps |
|---|---|
| **On-demand backup** | Choose **Back up now** and confirm **Back up now** (needs `cloudsql.backupRuns.create`; not while the instance is stopped). Delete an on-demand backup from the list by typing its backup ID. |
| **Restore** | Choose **Restore** on a successful backup, pick a **Restore destination** (a managed database in the project), check the summary, choose **Restore backup**. |
| **Clone** | Under **Clone to a new instance**, choose **Current state** or **Point in time (UTC)**, enter a **New Cloud SQL instance name** and optionally **Storage growth limit of the clone (GB)** (empty for the default, `0` for none). Choose **Clone instance** or **Clone to point in time**. |
| **Import / Export** | Export to or import from a Cloud Storage bucket that uses uniform bucket-level access (one permission setting for the whole bucket, no per-file permissions). |

A point-in-time clone needs point-in-time recovery on and a UTC time written like `2026-03-01T14:30:00Z` (the RFC 3339 format, ending in `Z`). Internals: [Database recovery](database-recovery.md).

## Read replicas

A read replica is a read-only copy that stays in sync with the primary. Edit the database (**Settings → Edit configuration**), expand **Read replicas** and choose **Add read replica**.

- Needs automated backups and point-in-time recovery on the primary, a dedicated size (`small`, `medium`, `large` or `xlarge`), storage at least as large as the primary, and private networking.
- You can pick another region and **Zonal (default)** or **Regional HA**. Region cannot be changed and storage cannot shrink after creation.
- **Connections → Replicas** shows read-only connection templates. For an external replica, **Promote replica to standalone** makes it a writable instance (not offered for Soldeck's replicas). See [Database replicas](database-replicas.md).

## Metrics and logs

**Logs & Metrics** shows five cards over `1h` (default), `6h`, `24h` or `7d`: **CPU utilization**, **Memory utilization**, **Disk utilization**, **Connections** (idle sessions included) and **Replication lag**. Each has the current value, **Min**, **Avg**, **Max** and a small chart, with log entries below. Needs `monitoring.timeSeries.list`. See [Database observability](database-observability.md).

To get an email when CPU, memory or disk usage on a managed database stays high, add an alert from the **Alerts** panel on its **Overview** tab or **New resource → Alert**. See [Alerts and uptime checks](alerts.md).

## Delete a database

Cloud SQL deletes an instance's backups with it, unless you keep them.

1. On a Protected environment with **Deletion protection** on, switch the environment to Standard first: Soldeck never deletes such a database there.
2. Open **Settings → Delete database** (needs `cloudsql.instances.delete`) and type the database name. With deletion protection on, also tick "Database `<name>` has deletion protection on. Turn it off and delete `<name>`." Soldeck turns it off (and on its read replicas) just before it deletes the instance, and the preview says so.
3. Under **What happens to the data**, choose:
   - **Keep a final backup (recommended)**: kept `1` to `365` days (default `30`), billed as backup storage (about $0.08 per GB a month). You can also tick **Also keep the existing automated and on-demand backups** (only while the database runs).
   - **Delete without a final backup**: Soldeck asks once more. All data and backups are gone for good.

The delete dialog defaults to keeping a final backup and lets you choose how many days to keep it:

![The Delete database dialog, with Keep a final backup (recommended) selected and the retention period in days](images/database-delete.png)

Kept backups appear under **Resources → Databases → Backups of deleted databases**. Expand **How to restore** for the `gcloud sql backups restore` command; Soldeck does not restore them itself, and a restored instance shows as **Existing in GCP**. To remove one, choose **Delete** and type the deleted instance name (needs `cloudsql.backupRuns.delete`).

Tearing down the environment asks the same tick for each protected database (see [Projects](projects.md#tearing-down-or-deleting-an-environment)).

## Reference

### Database settings and allowed values

| Setting | Allowed values | Default |
|---|---|---|
| **Name** | 1 to 48 lower-case letters, numbers or hyphens; starts with a letter, ends with a letter or number. Cannot be changed later. | Required |
| **Engine** | **PostgreSQL** or **MySQL**. Cannot be changed after creation. | **PostgreSQL** |
| **PostgreSQL version / MySQL version** | `PostgreSQL 13` to `PostgreSQL 18`, or `MySQL 8.0` and `MySQL 8.4`. Cannot be downgraded. | `PostgreSQL 16` / `MySQL 8.4` |
| **Machine size** | `micro` (`db-f1-micro`, shared vCPU), `small` (`db-custom-1-3840`, 1 vCPU, 3.75 GB), `medium` (`db-custom-2-7680`, 2 vCPU, 7.5 GB), `large` (`db-custom-4-15360`, 4 vCPU, 15 GB), `xlarge` (`db-custom-8-30720`, 8 vCPU, 30 GB). No `micro` in asia-southeast4 or us-west8: refused there before anything is created. | `micro` (`small` where micro is not offered) |
| **Storage (GB)** | `10` to `65536`. Cannot be reduced. | `10` |
| **Networking** | Always **Private** (no public IP; encrypted connections only, `ENCRYPTED_ONLY`). | **Private** |
| **Deployment** | **Zonal (single zone)** or **Regional HA (multi-zone)**. Regional HA needs a dedicated size (`small`, `medium`, `large` or `xlarge`), automated backups and point-in-time recovery. | **Zonal (single zone)** |
| **Preferred zone** | Optional zone in the project's default region. | **Automatic (Google chooses)** |
| **Automated daily backups** | On or off. Needed for Regional HA and read replicas. | On |
| **Backup window (UTC)** | `HH:MM` UTC. | `03:00` |
| **Backups retained** | `1` to `365` backups (a count, not days). | `7` |
| **Point-in-time recovery** | On or off (needs automated backups). Logs kept for the smaller of retained backups and 7 days. Needed for Regional HA, read replicas and point-in-time clones. | On (new databases with backups) |
| **Automatic storage increases** | On or off. | On |
| **Storage growth limit** | `0` (No limit) or current size up to `65536` GB. | Twice the storage, at least `100` GB |
| **IAM database authentication** | On or off. Grants bound workloads `roles/cloudsql.instanceUser`. | Off |
| **Deletion protection** | On or off on Standard environments; always on in Protected ones. | On (new databases) |
| **Database flags** | **Maximum connections** (`14`–`262140` on PostgreSQL, `1`–`100000` on MySQL). PostgreSQL only: **Slow query logging** (`-1`–`2147483647` ms), **Work memory (work_mem, KB)** (`64`–`2147483647`), **Maintenance work memory (maintenance_work_mem, KB)** (`1024`–`2147483647`), **Query statistics (pg_stat_statements)**. | Cloud SQL defaults |
| **Bound workloads** | Managed services and jobs in the same environment. | None |

### The database page

![A database page: instance facts, the start, stop and restart buttons, and the connected services](images/database.png)

| Tab | What it holds |
|---|---|
| **Overview** | **Instance** facts, **Start**, **Stop**, **Restart**, **Fail over**, **Alerts** (managed databases), bound workloads, **Recent Cloud SQL operations**. |
| **Connections** | **Connect**, **Users**, **Databases**, **Replicas**, **Migration jobs**. |
| **Backups & restore** | **Backups** (take, restore, delete, **Clone to a new instance**) and **Import / Export**. |
| **Logs & Metrics** | Metric cards and log entries. |
| **Settings** | **Edit configuration** (managed databases) and **Delete database**. |

## What can go wrong

| Symptom | Fix |
|---|---|
| "Database demo-db has deletion protection on. Nothing was deleted…" | Tick the named checkbox in the delete or teardown dialog. On a Protected environment switch to Standard first. |
| `micro` is refused | The region offers no shared vCPU machines (asia-southeast4, us-west8). Choose `small`. |
| A larger disk is refused | It would pass the storage growth limit. Raise the limit in the same edit. |
| The database went offline with a full disk | Raise the storage growth limit (or set `0`). |
| A teardown shows **Finishing teardown** | Only network pieces are left, and they cost nothing. Soldeck deletes them by itself once Google releases the address. See below. |
| A teardown stops with "Environment teardown is incomplete … Google advises waiting one to two hours…" | Only network pieces are left, and they cost nothing. Wait, then choose **Prepare teardown again**. See below. |
| Delete controls are disabled | Your account lacks `compute.networks.removePeering` (needed when the last managed database goes). |

More: [Fix a change that waits or failed: teardown](fix-changes.md#teardown).

## How it works

### A database whose first change failed

If the first change of a new database fails after Google created the instance, the instance exists with deletion protection on, but Soldeck never recorded it as applied. Save the database again to finish it, or delete it from Soldeck: Soldeck then turns protection off just before it deletes the instance, with the backup choice you make, and the preview says so. The same holds in a teardown. A database Soldeck did apply follows the normal rule: the delete or teardown dialog asks you to tick that Soldeck turns protection off. Another change that would remove such an instance stops and asks you to delete the database from Soldeck first.

### Changes made outside Soldeck

Soldeck changes only the flags it sets (the ones in the form, and **IAM database authentication**) when you set them in Soldeck now or did at its last applied change, or tried to in an apply that failed, stopped or was abandoned.

- A flag added in the console or with `gcloud sql instances patch --database-flags`, on the database or a read replica, is kept by every later change. The preview says so ("Database main keeps the database flag temp_file_limit, set outside Soldeck."). To take it over, set it in Soldeck.
- A flag Soldeck sets that was changed in the console is set back; the preview names it and the change waits for your approval.
- Other settings changed in the console, such as the maintenance window or a network setting, are set back by the next change after the same warning (see [Known limits](known-limits.md)).

### Private network cleanup

When the last managed database of an environment is deleted (also in a teardown or an application deletion), Soldeck removes the `servicenetworking-googleapis-com` peering from the network's side (`compute.networks.removePeering`). For hours or days after an instance is deleted, Google's Service Networking API refuses to delete that connection; removing it from the network's side is accepted at once, so the change can go on to delete the address range and the network. This step is best effort: if Google refuses, the change goes on and reports what is in the way.

A service connected to a database takes an address in the environment's subnet. After the service is deleted, Google keeps that address for one to two hours and refuses to delete the subnet and network until then. That is why a teardown can stop with only network pieces left. When that address is the only thing in the way, the teardown shows **Finishing teardown** and Soldeck retries the approved network deletions every 10 minutes for up to 3 hours, then falls back to **Prepare teardown again**. Deleting an external database touches no network and needs no extra permission.

## Related pages

- [Blueprints](blueprints.md): a database set up with a user and secrets for you.
- [Secrets](secrets.md): passwords for apps.
- [Backup and restore](backup-and-restore.md): Soldeck's own database, not yours.
- [Billing and cost](billing-and-cost.md): what a database costs.
- [Alerts and uptime checks](alerts.md): CPU, memory and disk email alerts for managed databases.
