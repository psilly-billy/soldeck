# Backup and restore

This page explains what Soldeck's local database holds, what a backup covers, how to take one with `pnpm backup`, and how to restore it.

## In short

- Soldeck's local PostgreSQL database is the only copy of your projects, environments, settings and history.
- Running the backup command writes a database dump to your backups folder without changing the database.
- Backups are manual, with no automatic schedule and no built-in restore command.
- Only restore a backup into an install that replaces the original after the original has stopped for good.

## What the local database holds

Soldeck keeps its own records in one PostgreSQL database on your computer: either the bundled container or the database in `DATABASE_URL`. It is the only copy of:

- your projects and environments as Soldeck knows them, plus the managed resources (ones Soldeck created) and their settings;
- the history: Activity, changes, deployments and operations;
- the install id, and settings such as sync schedules and GitHub App connections.

Without this database, Soldeck no longer knows which resources it manages. The resources themselves keep running in Google Cloud.

## What a backup does not cover

| Thing | Where it lives | Backed up by `pnpm backup` |
|---|---|---|
| Soldeck's local database | your computer | Yes |
| `.env`, and files it points to, such as the GitHub App key in `SOLDECK_GITHUB_APP_CREDENTIALS_FILE` | your computer | No. Copy them yourself. |
| Your Google sign-in | gcloud's own file | No. Sign in again. |
| The resources in your projects | Google Cloud | No. They are not in the database. |
| The data in a Cloud SQL database | Cloud SQL | No. Cloud SQL has its own backups; see [Database recovery](database-recovery.md). |
| Secret values | Secret Manager | No. Soldeck never stores them. |
| Soldeck's records bucket in each project | Google Cloud | No. It stays in the project. |

## What the records bucket can and cannot give back

Each project has a records bucket (`<project-id>-soldeck-state`). It holds Soldeck's record of every managed resource there, saved change previews, and a small file per environment naming the install that manages it. The bucket also keeps earlier versions of its objects. See [SECURITY.md](../SECURITY.md#what-soldeck-stores).

The records bucket is not a backup of your local database, and Soldeck has no command to rebuild the database from it. If you lose the database and start again with an empty one:

- the new install gets a new install id, and its environments are new;
- resources the lost install created are listed as made by another Soldeck install, and Soldeck leaves them alone;
- if the lost install is gone for good, you can take over a Cloud Run service with **This is mine**. Other kinds of resource stay read-only. See [Multiple installs](multiple-installs.md#claiming-an-orphaned-resource-this-is-mine).

A database backup is the only way to get your projects, environments and history back as they were.

## Take a backup

```sh
pnpm backup
```

- It only reads and never changes the database.
- It writes one file, `backups/soldeck-<database>-<date>-<time>.dump`, in the Soldeck folder using PostgreSQL's custom dump format. Git ignores `backups/`.
- It takes no arguments other than `--help`. It backs up the database in `DATABASE_URL`, or the bundled container when that is not set.
- For the bundled database, it runs `pg_dump` inside the container, so Docker and the container must be running and you need no PostgreSQL tools. For your own PostgreSQL, you need `pg_dump` on this computer in the same major version as the server or newer.
- It uses the container only when the database address really is this folder's own container: the container is running and publishes exactly the port in the address. Another program can use the same port, such as another Soldeck folder's container, a PostgreSQL installed on this computer, or this folder's container still on a port you have since changed. Then `pnpm backup` uses `pg_dump` on this computer and says why, or, when there is none, stops and says what it found. It never backs up a different database than the one Soldeck uses.
- It prints the file name, its size, the schema version, and the commands to restore that file.
- If it fails, it says why and exits with an error, for example "Backup failed: Soldeck's database is 127.0.0.1:5439/soldeck, but this checkout's database container is not running." A failed run leaves no file that looks like a backup.
- Docker can be slow to answer while it starts or is busy. `pnpm backup`, `pnpm doctor` and `pnpm setup:local` wait up to 90 seconds for each Docker command.
- The backup holds the database, not the database user's password. A restore into the bundled container keeps that container's own password (`SOLDECK_DB_PASSWORD` in its `.env`).

The file stays on this computer. Copy it somewhere else in case this computer fails.

Soldeck never takes backups by itself. There is no schedule and no backup before an upgrade unless you run the command.

## When to take one

- Before every upgrade. See [Upgrading](upgrading.md).
- Before moving Soldeck to another computer or another database.
- Before removing the Docker volume, for example with `docker compose down -v`.
- Now and then while using Soldeck, so a lost disk costs you little history.

## Restore

There is no restore command on purpose, so you always type the commands that replace your database yourself. `pnpm backup` prints the commands for the file it wrote. The steps are:

1. Stop Soldeck.
2. Delete the database, create it empty, and load the backup into it. See [Restore a backup](upgrading.md#restore-a-backup) for the commands.
3. Run the Soldeck version that matches the backup's schema version. An older Soldeck refuses to run on a newer database.
4. Start Soldeck and answer the question it asks about the restored database. See [Restoring a backup and take-over](upgrading.md#restoring-a-backup-and-take-over) for what to answer.

Anything done in Soldeck after the backup is missing from its records. What it changed in Google Cloud during that time stays in Google Cloud.

## A restore and a second copy

A restored database has the same environments as the original. If two installs run from copies of one database, both treat the same resources as their own. Tearing down an environment in one would destroy what the other runs.

- Restore a backup only into the install that replaces the original, after the original has stopped for good.
- Soldeck notices a restored or copied database and asks "This database was restored or copied. Is this install replacing the original?". Until you answer **Yes, this install replaces the original**, every change to those environments asks you to confirm first.
- To look at an old backup next to your real install, answer **No, this is a copy**. Give the copy its own `COMPOSE_PROJECT_NAME`, `SOLDECK_DB_PORT` and `SOLDECK_WEB_PORT`, and change nothing from it.

See [Multiple installs](multiple-installs.md) for the details and what Soldeck cannot detect.
