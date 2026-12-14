# Backup and restore

This page explains what Soldeck's local database holds, what a backup covers, the backups Soldeck takes by itself, how to take one with `pnpm backup`, and how to restore it.

## In short

- Soldeck's local PostgreSQL database is the only copy of your projects, environments, settings and history.
- Running the backup command writes a database dump to your backups folder without changing the database.
- Soldeck backs the database up by itself: once a day while the worker runs, and before each start that upgrades the database schema. It keeps the newest 7 daily backups, and pre-upgrade backups for the newest 5 schema versions. It never deletes backups of an earlier database, for example one that was lost.
- `pnpm doctor` and the Status page show the newest backup and warn when something is wrong.
- There is no built-in restore command.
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

Each project has a records bucket (`<project-id>-soldeck-state`). It holds Soldeck's record of every managed resource there, saved change previews, a small file per environment naming the install that manages it, and a copy of each environment's records (its settings, resources and deployment sources; see [ADR 0016](adr/0016-records-copy-in-project.md)). The bucket also keeps earlier versions of its objects. See [SECURITY.md](../SECURITY.md#what-soldeck-stores).

The records bucket is not a backup of your local database: it has no history, Activity or settings outside the environments. If you lose the database and start again with an empty one:

- the new install gets a new install id, and its environments are new;
- resources the lost install created are listed as made by another Soldeck install, and Soldeck leaves them alone;
- if the lost install is gone for good, rebuild its environments from the records copies in the project's records bucket: see [Rebuilding an environment from its records copy](rebuild-from-records.md). Every kind of resource is then managed again.

A database backup is the only way to get your projects, environments and history back as they were.

## Take a backup

```sh
pnpm backup
```

- It only reads and never changes the database.
- It writes one file, `backups/soldeck-<database>-<date>-<time>-install-<id>.dump`, in the Soldeck folder using PostgreSQL's custom dump format. `<id>` is the first 8 characters of the database's install id (see [Which database a backup holds](#which-database-a-backup-holds)). Git ignores `backups/`.
- It takes no arguments other than `--help`. It backs up the database in `DATABASE_URL`, or the bundled container when that is not set.
- For the bundled database, it runs `pg_dump` inside the container, so Docker and the container must be running and you need no PostgreSQL tools. For your own PostgreSQL, you need `pg_dump` on this computer in the same major version as the server or newer.
- It uses this folder's container when the database address really is that container: it is running and publishes exactly the port in the address, and the server inside it is the one the address reaches. Soldeck reads the server's identity (its `system_identifier` and the time it started) both ways. Only when both answers are read and differ does it not use the container; it then uses the `pg_dump` on this computer, or stops and says why. If an answer cannot be read, it uses the container as before.
- When this folder's container is not running, the address may belong to the database container of another Soldeck folder, for example when a second folder uses the first folder's database (see [Two folders and one database container](multiple-installs.md#two-folders-and-one-database-container)). Then the backup runs `pg_dump` inside that container with `docker exec`, and says so: `Backing up ... through the database container started by another Soldeck folder (...)`. It does this only after two checks. First, exactly one running container publishes the port in the address, on this computer's own address, and that container runs the official PostgreSQL image. Second, that container runs the same database server the address reaches: Soldeck reads the server's identity (its `system_identifier` and the time it started) through the address and inside the container, connected to the database named in the address, and the two must be equal. When the checks pass, this route is used even if `pg_dump` is installed on this computer, because the container's `pg_dump` always matches the server's version. When they fail, the `pg_dump` on this computer is used if there is one, and the backup says why; otherwise it stops. The password reaches `psql` and `pg_dump` through the environment, never on the command line.
- If two containers publish the port, or the one that does is not PostgreSQL, or none does, it stops and says what it found and what to do. With `pg_dump` on this computer it uses that instead and says why. It never backs up a different database than the one Soldeck uses.
- For your own PostgreSQL on this computer with no `pg_dump` installed, it uses a PostgreSQL container that publishes the address and passes the same two checks, when there is one.
- It prints the file name, its size, the schema version, and the commands to restore that file.
- If it fails, it says why and what to do, and exits with an error, for example "Backup failed: Soldeck's database is 127.0.0.1:5439/soldeck, but this checkout's database container is not running, and no other running container publishes 127.0.0.1:5439." A failed run leaves no file that looks like a backup.
- Docker can be slow to answer while it starts or is busy. `pnpm backup`, `pnpm doctor` and `pnpm setup:local` wait up to 90 seconds for each Docker command.
- The backup holds the database, not the database user's password. A restore into the bundled container keeps that container's own password (`SOLDECK_DB_PASSWORD` in its `.env`).

The file stays on this computer. Copy it somewhere else in case this computer fails.

## Automatic backups

Soldeck takes two kinds of backup by itself, with the same `pg_dump` that `pnpm backup` uses (also through another Soldeck folder's database container, as above) and into the same `backups/` folder. Each is a complete backup you restore the same way. The decision record is [ADR 0017](adr/0017-automatic-local-backups.md).

| Kind | When | File name | Kept |
|---|---|---|---|
| Before a schema upgrade | When `pnpm start` (or `pnpm worker` on its own) is about to upgrade the database schema | `soldeck-<database>-<date>-<time>-before-upgrade-v<N>-install-<id>.dump` | for the newest 5 schema versions: the first and the latest of each |
| Daily | While the worker runs: a few minutes after it starts, then whenever the newest backup is a day old | `soldeck-<database>-<date>-<time>-daily-install-<id>.dump` | the newest 7 |
| By hand | When you run `pnpm backup` | `soldeck-<database>-<date>-<time>-install-<id>.dump` | all; Soldeck never deletes them |

- `v<N>` in a pre-upgrade backup is the schema version the backup holds. Restore it with a Soldeck version that uses that schema version.
- A backup you took with `pnpm backup` counts as the day's backup, so the worker does not take another one on top.
- Old automatic backups are deleted after each new automatic backup. Only automatic backups of the database Soldeck uses now, with its install id, are counted and deleted.
- An upgrade that fails and is started again does not push out the backup you need to go back. Of each schema version Soldeck keeps the first pre-upgrade backup (the database before the first try) and the latest one. A start retried within 10 minutes takes no new backup of the same version; it prints `No new backup before the schema upgrade: backups/... was taken 4 minutes ago at the same schema version (57) ...`.
- The dump gives up after 60 seconds when another session holds a lock on a table, and is stopped after 10 minutes. The backup then fails with that reason instead of waiting for ever. A file that cannot be written (a full disk, no access) fails the backup the same way and never stops the worker.
- A backup whose name is dated more than an hour in the future (the computer's clock was wrong, or the file was renamed) does not count as the newest and is never deleted. `pnpm doctor` and the Status page name it.
- Each backup is written under a temporary name ending in `.partial` and renamed only when it is complete and not empty. A file left by a run that was stopped never looks like a backup, and is deleted after six hours.
- The worker's daily backup does not need a Google sign-in and also runs while you are signed out. It reads only the local database.
- A backup is quick and small: one of a new database with Soldeck's full schema and no projects took 0.8 seconds and was 153 KB. A database used for some weeks is a few MB.

### Which database a backup holds

Backups are named after the database name, which is the same for every install that uses the default (`soldeck`). So each backup's name also ends in `-install-<id>`: the first 8 characters of the install id of the database it holds (see [Multiple installs](multiple-installs.md)). A database that was lost and set up again, for example after `docker compose down -v`, is new and has a new install id.

- Soldeck deletes old automatic backups only among those of the install id it runs with now. The backups of the lost database stay until you delete them.
- `pnpm doctor` and the Status page name the backups of another install id in a note: `backups/ also holds 7 backups of an earlier database with the same name (install 1a2b3c4d), the newest from 2026-12-10 03:00.` The status stays ok: delete them when you no longer need them, and the note goes. When they are the only backups in the folder, it is a warning instead, because this database may be a new one set up after the earlier one was lost: if that database was lost, restore one of them.
- A restored database gets a new install id at its first start (see [A restore and a second copy](#a-restore-and-a-second-copy)), so the backups taken before the restore count as an earlier database's until you delete them or the install takes its old id back.
- Backups named before names carried the install id count as this database's and are never deleted.
- The install id of the database is also kept in `backups/.soldeck-<database>-install.json`, so `pnpm doctor` and the Status page can tell the backups apart without reading the database. The worker updates it every hour.

### Before a schema upgrade

When a newer Soldeck starts for the first time, the web app and the worker upgrade the database schema. Just before that, `pnpm start` backs the database up and prints, for example:

```text
Backing up the database before upgrading its schema from version 58 to 59...
Backed up the database before upgrading its schema from version 58 to 59: backups/soldeck-soldeck-20261211-090905-before-upgrade-v58-install-1a2b3c4d.dump (2.3 MB, 1.4 s).
```

It takes no backup when nothing changes: the database is new and empty, or its schema is already current.

If the backup fails, Soldeck does not start and does not change the database. It says why and what to do, for example:

```text
Soldeck did not start: it backs up its database before upgrading the schema (from version 58 to 59), and that backup failed.
  Reason: Soldeck's database is 127.0.0.1:5439/soldeck, but this checkout's database container is not running, and no other running container publishes 127.0.0.1:5439. ...
  Then run pnpm start again. Nothing was changed: the database is still at schema version 58.
```

Fix the cause and run `pnpm start` again. If the backup cannot be taken and you have another backup, or accept the risk, start once without it:

```powershell
$env:SOLDECK_SKIP_BACKUP=1; pnpm start; Remove-Item Env:SOLDECK_SKIP_BACKUP
```

```sh
SOLDECK_SKIP_BACKUP=1 pnpm start
```

Set `SOLDECK_SKIP_BACKUP` for one start only, not in `.env`.

`pnpm start` also stops when it cannot read the database to decide whether a backup is needed; `pnpm doctor` shows why. `pnpm worker` and `pnpm dev` (the development server, for changing Soldeck itself) on their own take the same backup before they upgrade the schema, with the same skip flag. When it fails, the worker stops; the development server keeps running but does not upgrade the database, and answers every page with an error until you fix the cause and start it again.

### If an automatic backup fails

A failed daily backup never stops Soldeck. The worker prints the reason, for example `Daily backup of the database failed: pg_dump was not found ...`, and tries again an hour later. The last attempt and its reason are kept in `backups/.soldeck-<database>-automatic.json`, so they survive a lost database.

### Where you see them

`pnpm doctor` shows a **Backups** line, and the Status page shows **Backups of Soldeck's database**: the newest backup's file, age and kind. Both warn when:

- the newest backup is older than two days;
- the last automatic backup failed, with its reason;
- automatic backups are off;
- there is no backup of the database yet;
- the folder holds backups of an earlier database with the same name and none of this database (next to this database's own backups they are only a note);
- a backup is dated in the future;
- Soldeck could not tell who can read the backups folder.

`pnpm doctor` also shows a "Backup route" line: how a backup would be taken right now, worked out live with the same checks (nothing is dumped). It warns when no backup can be taken, with the fix, so you learn it before a start that upgrades the schema stops on it.

When the last automatic backup went through the database container of another Soldeck folder, both also say so in a note, for example `The last automatic backup was taken through the database container started by another Soldeck folder (..., container soldeck-postgres-1). It works only while that container runs.` The status stays ok.

### Turning them off

Add this line to `.env` and restart Soldeck:

```sh
SOLDECK_AUTO_BACKUP=off
```

Soldeck then takes no daily backup and none before a schema upgrade, and `pnpm doctor` and the Status page say so. `pnpm backup` still works. Remove the line to turn them on again.

### Who can read the backups

A backup holds everything in the database except the database user's password. Soldeck keeps the `backups/` folder readable by you only, the same way it keeps its access key private, and refuses to write a backup into a folder others can read:

- macOS and Linux: the folder gets mode `700` and each backup `600`.
- Windows: the Soldeck folder often lets every user of the computer read it, for example on a second drive. Soldeck gives `backups/` its own access list with only you, the folder's owner, SYSTEM and Administrators: it turns off what it would inherit (`icacls /inheritance:r`) and removes any other account set on the folder itself. This also applies to the files already in it. It reads the list back as security ids, so it sees every other account, in every Windows language, also the groups of a Windows domain. If others can still read it, the backup fails and says so.
- The owner keeps access so that a start from another account does not lock you out. For example, when your everyday account is a standard user and you run `pnpm start` once in a terminal of a separate administrator account, the files stay readable by your everyday account. The owner can change the access list at any time anyway, so this opens nothing.
- On a drive that has no access control, such as an exFAT or FAT32 drive or some network shares, Soldeck cannot tell who can read the folder. It still writes the backup and warns: anyone who can use that drive can read the backups. Keep the Soldeck folder on your system drive or in your user folder.

The env files hold the database password, so they are kept readable by you only in the same way: the root `.env`, and `apps/web/.env.local` when you have one (Soldeck never writes it, but the web app reads it before `.env`, so it can hold `DATABASE_URL` with a password). `pnpm setup:local` and `pnpm start` set it (also on files from before this rule), and `pnpm doctor` warns when others can read one.

## When to take one

- Before every upgrade, if you want a backup you name and keep yourself. Soldeck also takes one by itself before it upgrades the schema. See [Upgrading](upgrading.md).
- Before moving Soldeck to another computer or another database.
- Before removing the Docker volume, for example with `docker compose down -v`.
- Before you copy the backups somewhere else. The daily backup covers the rest while the worker runs.

## Restore

There is no restore command on purpose, so you always type the commands that replace your database yourself. `pnpm backup` prints the commands for the file it wrote. When it backed up through another Soldeck folder's database container, the commands use `docker exec` and `docker cp` with that container's name, and it reminds you to stop every Soldeck that uses the database first, also the one in that folder when it uses the same database name. The steps are:

1. Stop Soldeck.
2. Delete the database, create it empty, and load the backup into it. See [Restore a backup](upgrading.md#restore-a-backup) for the commands.
3. Run the Soldeck version that matches the backup's schema version. An older Soldeck refuses to run on a newer database.
4. Start Soldeck and answer the question it asks about the restored database. See [Restoring a backup and take-over](upgrading.md#restoring-a-backup-and-take-over) for what to answer.

Anything done in Soldeck after the backup is missing from its records. What it changed in Google Cloud since the backup stays in Google Cloud, and the records copy in the project's bucket still names it. Soldeck does not overwrite that copy with the restored records: for an environment changed since the backup it says that the records copy of this environment in its bucket is newer than this database, and Soldeck changes nothing in it until you decide. See [When Soldeck stops changing an environment until you decide](multiple-installs.md#when-soldeck-stops-changing-an-environment-until-you-decide).

## A restore and a second copy

A restored database has the same environments as the original. If two installs run from copies of one database, both treat the same resources as their own. Tearing down an environment in one would destroy what the other runs.

- Restore a backup only into the install that replaces the original, after the original has stopped for good.
- Soldeck notices a restored or copied database and asks "This database was restored or copied. Is this install replacing the original?". Until you answer **Yes, this install replaces the original**, every change to those environments asks you to confirm first.
- To look at an old backup next to your real install, answer **No, this is a copy**. Give the copy its own `COMPOSE_PROJECT_NAME`, `SOLDECK_DB_PORT` and `SOLDECK_WEB_PORT`, and change nothing from it.

See [Multiple installs](multiple-installs.md) for the details and what Soldeck cannot detect.
