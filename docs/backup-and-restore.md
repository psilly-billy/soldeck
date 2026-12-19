# Back up and restore Soldeck's database

Keep a copy of Soldeck's own records, see the backups Soldeck takes by itself, and put a backup back when you need to.

> **In short**
> - Soldeck's local PostgreSQL database is the only copy of your projects, environments, settings and history. Your Google Cloud resources are not in it.
> - `pnpm backup` writes a backup to `backups/` and never changes the database.
> - Soldeck also backs up by itself: once a day while the worker runs, and before each start that upgrades the database schema.
> - `pnpm doctor` and **System health** (at the bottom of the sidebar) show the newest backup and warn when something is wrong.
> - There is no restore command: you type the commands yourself, and restore only into an install that replaces the original.

## What the local database holds

Soldeck keeps its own records in one PostgreSQL database on your computer: the bundled container, or the database in `DATABASE_URL`. It is the only copy of:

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

### What the records bucket can and cannot give back

Each project has a records bucket (`<project-id>-soldeck-state`). It holds Soldeck's record of every managed resource there, saved change previews, a small file per environment naming the install that manages it, and a copy of each environment's records (its settings, resources and deployment sources; see [ADR 0016](adr/0016-records-copy-in-project.md)). The bucket keeps earlier versions of its objects. See [SECURITY.md](../SECURITY.md#what-soldeck-stores).

The records bucket is not a backup of your local database: it has no history, Activity or settings outside the environments. If you lose the database and start again with an empty one, the new install gets a new install id, and the lost install's resources are listed as made by another Soldeck install. If the lost install is gone for good, rebuild its environments from the records copies: see [Rebuild an environment from its records copy](rebuild-from-records.md). Only a database backup gives back your projects, environments and history as they were.

## Take a backup

```sh
pnpm backup
```

- It only reads, and never changes the database. It takes no arguments other than `--help`.
- It writes one file, `backups/soldeck-<database>-<date>-<time>-install-<id>.dump`, in PostgreSQL's custom dump format. `<id>` is the first 8 characters of the database's install id (see [Which database a backup holds](#which-database-a-backup-holds)). Git ignores `backups/`.
- It prints the file name, its size, the schema version, and the commands to restore that file.
- For the bundled database it runs `pg_dump` inside the container, so Docker and the container must be running and you need no PostgreSQL tools. For your own PostgreSQL, you need `pg_dump` on this computer in the same major version as the server or newer.
- It uses this folder's container only when the database address really is that container: it runs, publishes exactly the port in the address, and the server inside is the one the address reaches (Soldeck compares the server's `system_identifier` and start time both ways). Only when both answers are read and differ does it use the `pg_dump` on this computer instead, or stop and say why.
- When the address belongs to the database container of another Soldeck folder, it backs up through that container after two checks, and says so. See [Two folders and one database container](multiple-installs.md#two-folders-and-one-database-container). The same applies to your own PostgreSQL on this computer when no `pg_dump` is installed: a PostgreSQL container that publishes its address and passes both checks is used.
- It never backs up a different database than the one Soldeck uses. When it cannot tell, it stops and says what it found and what to do. A failed run leaves no file that looks like a backup.
- Docker can be slow while it starts or is busy. `pnpm backup`, `pnpm doctor` and `pnpm setup:local` wait up to 90 seconds for each Docker command.
- The backup holds the database, not the database user's password. A restore into the bundled container keeps that container's own password (`SOLDECK_DB_PASSWORD` in its `.env`).

The file stays on this computer. Copy it somewhere else in case this computer fails.

Without `pnpm backup`, the same dump of the bundled database is:

```sh
docker compose exec -T postgres pg_dump --username soldeck --dbname soldeck --format=custom --no-owner > soldeck.dump
```

In Windows PowerShell 5.1, `>` damages binary output: use `pnpm backup`, or run that command in Git Bash. `pnpm backup` writes the file itself and checks that it is not empty.

### When to take one

- Before every upgrade, if you want a backup you name and keep yourself. Soldeck also takes one before it upgrades the schema. See [Upgrading](upgrading.md).
- Before moving Soldeck to another computer or another database.
- Before removing the Docker volume, for example with `docker compose down -v`.
- Before you copy the backups somewhere else. The daily backup covers the rest while the worker runs.

## Automatic backups

Soldeck takes two kinds of backup by itself, with the same `pg_dump` that `pnpm backup` uses, into the same `backups/` folder. Each is a complete backup you restore the same way. The decision record is [ADR 0017](adr/0017-automatic-local-backups.md).

| Kind | When | File name | Kept |
|---|---|---|---|
| Before a schema upgrade | When `pnpm start` (or `pnpm worker` on its own) is about to upgrade the database schema | `soldeck-<database>-<date>-<time>-before-upgrade-v<N>-install-<id>.dump` | for the newest 5 schema versions: the first and the latest of each |
| Daily | While the worker runs: a few minutes after it starts, then whenever the newest backup is a day old | `soldeck-<database>-<date>-<time>-daily-install-<id>.dump` | the newest 7 |
| By hand | When you run `pnpm backup` | `soldeck-<database>-<date>-<time>-install-<id>.dump` | all; Soldeck never deletes them |

- `v<N>` in a pre-upgrade backup is the schema version the backup holds. Restore it with a Soldeck version that uses that schema version.
- A backup you took with `pnpm backup` counts as the day's backup, so the worker does not take another one on top.
- Old automatic backups are deleted after each new automatic backup, and only among the backups of the database Soldeck uses now (its install id).
- An upgrade that fails and is started again does not push out the backup you need to go back: of each schema version Soldeck keeps the first pre-upgrade backup and the latest one. A start retried within 10 minutes takes no new backup of the same version and prints `No new backup before the schema upgrade: backups/... was taken 4 minutes ago at the same schema version (64) ...`.
- The dump gives up after 60 seconds when another session holds a lock on a table, and is stopped after 10 minutes. A file that cannot be written (a full disk, no access) fails the backup the same way and never stops the worker.
- A backup whose name is dated more than an hour in the future (a wrong clock, or a renamed file) does not count as the newest and is never deleted. `pnpm doctor` and **System health** name it.
- Each backup is written under a temporary name ending in `.partial` and renamed only when it is complete and not empty. A leftover `.partial` file is deleted after six hours.
- The daily backup needs no Google sign-in and also runs while you are signed out. It reads only the local database.
- A backup is quick and small: a new database with no projects took 0.8 seconds and 153 KB. A database used for some weeks is a few MB.

### Before a schema upgrade

When a newer Soldeck starts for the first time, the web app and the worker upgrade the database schema. Just before that, `pnpm start` backs the database up and prints, for example:

```text
Backing up the database before upgrading its schema from version 64 to 65...
Backed up the database before upgrading its schema from version 64 to 65: backups/soldeck-soldeck-20261214-090905-before-upgrade-v64-install-1a2b3c4d.dump (2.3 MB, 1.4 s).
```

It takes no backup when nothing changes: the database is new and empty, or its schema is already current.

If the backup fails, Soldeck does not start and does not change the database. It says why and what to do, for example:

```text
Soldeck did not start: it backs up its database before upgrading the schema (from version 64 to 65), and that backup failed.
  Reason: Soldeck's database is 127.0.0.1:5439/soldeck, but this checkout's database container is not running, and no other running container publishes 127.0.0.1:5439. ...
  Then run pnpm start again. Nothing was changed: the database is still at schema version 64.
```

Fix the cause and run `pnpm start` again. If the backup cannot be taken and you have another backup, or accept the risk, start once without it:

```powershell
$env:SOLDECK_SKIP_BACKUP=1; pnpm start; Remove-Item Env:SOLDECK_SKIP_BACKUP
```

```sh
SOLDECK_SKIP_BACKUP=1 pnpm start
```

Set `SOLDECK_SKIP_BACKUP` for one start only, not in `.env`.

`pnpm start` also stops when it cannot read the database to decide whether a backup is needed; `pnpm doctor` shows why. `pnpm worker` and `pnpm dev` on their own take the same backup before they upgrade the schema, with the same skip flag. When it fails, the worker stops; the development server keeps running but does not upgrade the database, and answers every page with an error until you fix the cause and start it again.

### Which database a backup holds

Backups are named after the database name, which is `soldeck` for every install that uses the default. So each name also ends in `-install-<id>`: the first 8 characters of the install id of the database it holds (see [Multiple installs](multiple-installs.md)). A database that was lost and set up again, for example after `docker compose down -v`, is new and has a new install id.

- Soldeck deletes old automatic backups only among those of the install id it runs with now. The backups of a lost database stay until you delete them.
- `pnpm doctor` and **System health** name the backups of another install id in a note: `backups/ also holds 7 backups of an earlier database with the same name (install 1a2b3c4d), the newest from 2026-12-10 03:00.` The status stays ok; delete them when you no longer need them. When they are the only backups in the folder, it is a warning instead: this database may be a new one set up after the earlier one was lost, and then you should restore one of them.
- A restored database gets a new install id at its first start, so backups taken before the restore count as an earlier database's until you delete them or the install takes its old id back.
- Backups named before names carried the install id count as this database's and are never deleted.
- The install id is also kept in `backups/.soldeck-<database>-install.json`, so `pnpm doctor` and **System health** can tell backups apart without reading the database. The worker updates it every hour.

### Where you see them

`pnpm doctor` shows a **Backups** line, and **System health** shows **Backups of Soldeck's database**: the newest backup's file, age and kind. Both warn when:

- the newest backup is older than two days;
- the last automatic backup failed, with its reason;
- automatic backups are off;
- there is no backup of the database yet;
- the folder holds backups of an earlier database with the same name and none of this database;
- a backup is dated in the future;
- Soldeck could not tell who can read the backups folder.

**System health** shows readiness checks together with the latest local backup at the bottom:

![System health showing Soldeck ready and Backups of Soldeck's database up to date with the newest daily backup](images/system-health.png)

`pnpm doctor` also shows a "Backup route" line: how a backup would be taken right now, worked out with the same checks (nothing is dumped). It warns when no backup can be taken, with the fix, so you learn it before a start that upgrades the schema stops on it. When the last automatic backup went through another Soldeck folder's container, both say so in a note.

### If an automatic backup fails

A failed daily backup never stops Soldeck. The worker prints the reason, for example `Daily backup of the database failed: pg_dump was not found ...`, and tries again an hour later. The last attempt and its reason are kept in `backups/.soldeck-<database>-automatic.json`, so they survive a lost database.

### Turning them off

Add this line to `.env` and restart Soldeck:

```sh
SOLDECK_AUTO_BACKUP=off
```

Soldeck then takes no daily backup and none before a schema upgrade, and `pnpm doctor` and **System health** say so. `pnpm backup` still works. Remove the line to turn them on again.

An update from **Soldeck settings → Updates** backs the database up even with this setting: if the new version upgrades the schema and then fails, that backup is what you restore. It is taken after the web app and worker have stopped, so it holds everything up to the update. When it fails, the update does not start and Soldeck starts again on the version you had.

### Who can read the backups

A backup holds everything in the database except the database user's password. Soldeck keeps `backups/` readable by you only, and refuses to write a backup into a folder others can read:

- **macOS and Linux:** the folder gets mode `700` and each backup `600`.
- **Windows:** the Soldeck folder often lets every user read it, for example on a second drive. Soldeck gives `backups/` its own access list with only you, the folder's owner, SYSTEM and Administrators: it turns off inheritance (`icacls /inheritance:r`) and removes any other account, also from files already there. It reads the list back as security ids, so it sees every other account in any Windows language, domain groups included. If others can still read it, the backup fails and says so.
- **The owner keeps access**, so a start from another account (for example a separate administrator account) does not lock your everyday account out. The owner can change the list at any time anyway, so this opens nothing.
- **A drive without access control** (exFAT, FAT32, some network shares): Soldeck cannot tell who can read the folder. It still writes the backup and warns. Keep the Soldeck folder on your system drive or in your user folder.

The env files hold the database password, so they are kept readable by you only in the same way: the root `.env`, and `apps/web/.env.local` when you have one (Soldeck never writes it, but the web app reads it before `.env`). `pnpm setup:local` and `pnpm start` set this, and `pnpm doctor` warns when others can read one.

## Restore a backup

Restoring **replaces the whole database** with the backup. There is no restore command on purpose, so you always type the commands that replace your database yourself. `pnpm backup` prints them with your file name filled in. When it backed up through another Soldeck folder's container, the printed commands use `docker exec` and `docker cp` with that container's name, and remind you to stop every Soldeck that uses the database first.

1. **Stop Soldeck.** Stop every Soldeck that uses this database.
2. **Replace the database.** The commands delete it, create an empty one, and load the backup in one all-or-nothing step.

   On Windows PowerShell (it has no `<` input redirection, so the file is copied into the container first):

   ```powershell
   $backup = "backups/soldeck-soldeck-20261205-221530-install-1a2b3c4d.dump"   # your file
   docker compose cp $backup postgres:/tmp/restore.dump
   docker compose exec -T postgres dropdb --username soldeck --force --if-exists soldeck
   docker compose exec -T postgres createdb --username soldeck soldeck
   docker compose exec -T postgres pg_restore --username soldeck --dbname soldeck --no-owner --single-transaction /tmp/restore.dump
   ```

   On bash (macOS, Linux, and Git Bash on Windows):

   ```sh
   backup=backups/soldeck-soldeck-20261205-221530-install-1a2b3c4d.dump   # your file
   docker compose exec -T postgres dropdb --username soldeck --force --if-exists soldeck
   docker compose exec -T postgres createdb --username soldeck soldeck
   docker compose exec -T postgres pg_restore --username soldeck --dbname soldeck --no-owner --single-transaction < "$backup"
   ```

   Do not use the PowerShell commands in Git Bash: Git Bash turns `/tmp/restore.dump` into a Windows path before Docker sees it.
3. **Check it loaded.** `pg_restore` prints nothing when it succeeds. If it prints an error, nothing was loaded and the database is empty: do not start Soldeck, because it would set up a new, empty install. Fix the error and run the commands again.
4. **Run the matching version.** `pnpm doctor` shows the restored schema version, which must match the code you run. An older Soldeck refuses to run on a newer database.
5. **Start Soldeck and answer its question.** Soldeck notices the restored database and asks "This database was restored or copied. Is this install replacing the original?". See [After a restore](#after-a-restore) below.

You delete and recreate the database instead of restoring over it, because restoring over it leaves behind tables added by a newer version, and those make the next upgrade fail.

**Your own PostgreSQL.** If `DATABASE_URL` points to your own server, use your PostgreSQL client tools, in the same major version as the server or newer:

```sh
dropdb --host <host> --port <port> --username <user> --force --if-exists <database>
createdb --host <host> --port <port> --username <user> <database>
pg_restore --host <host> --port <port> --username <user> --dbname <database> --no-owner --single-transaction <backup file>
```

**Looking inside a backup.** Restore it into a database with another name (for example `createdb ... soldeck_check`, then `pg_restore ... --dbname soldeck_check ...`) and delete it afterwards. Never start Soldeck on it next to your real install.

## After a restore

A restored database has the same environments as the original. If two installs run from copies of one database, both treat the same resources as their own, and tearing down an environment in one destroys what the other runs. So Soldeck asks one question, and your answer depends on how you use the backup:

| Situation | Answer |
|---|---|
| Restored on the same computer, replacing the database it came from (a rollback, or a mistake) | **Yes, this install replaces the original** in the banner, or `pnpm doctor --take-over`. |
| Restored onto a new computer that replaces the old one | Stop the old computer's Soldeck for good first (stop it or delete its database), then **Yes, this install replaces the original**. If the old install was seen running in the last 24 hours, Soldeck asks you to type its install id. |
| A copy next to the original, to inspect old data or to test | **No, this is a copy**. Give the copy its own `COMPOSE_PROJECT_NAME`, `SOLDECK_DB_PORT` and `SOLDECK_WEB_PORT`, change nothing from it, and never take over while the original runs. For more than a quick look, start a fresh install instead. |

Anything done in Soldeck after the backup is missing from its records. What it changed in Google Cloud since then stays there, and the records copy in the project's bucket still names it. Soldeck does not overwrite that copy: for an environment changed since the backup it stops changing that environment until you decide. See [When Soldeck stops changing an environment until you decide](copied-database.md#when-soldeck-stops-changing-an-environment-until-you-decide).

An ordinary upgrade on the same database is not a restore and never asks the question. The details, and what Soldeck cannot detect, are in [After a restore or copy](copied-database.md#after-a-restore-or-copy-one-question).

## What can go wrong

| Symptom | Fix |
|---|---|
| `pnpm backup` stops with "Soldeck's database is 127.0.0.1:5439/soldeck, but this checkout's database container ..." | Start Docker and the container, or install the PostgreSQL client tools. See [Fix problems starting Soldeck](fix-starting.md#starting-soldeck). |
| `pnpm start` stops because the backup before a schema upgrade failed | Fix the reason it prints, or start once with `SOLDECK_SKIP_BACKUP=1` (see [Before a schema upgrade](#before-a-schema-upgrade)). |
| **System health** warns that backups are old, failed or off | Read the reason under **Backups of Soldeck's database**, then see [If an automatic backup fails](#if-an-automatic-backup-fails). |
| Every page asks "This database was restored or copied." | Answer it as in [After a restore](#after-a-restore). |

## Related pages

- [Upgrading](upgrading.md): when Soldeck takes a backup by itself, and how to roll back.
- [Multiple installs](multiple-installs.md): the take-over question and two folders sharing one database container.
- [Rebuild an environment from its records copy](rebuild-from-records.md): when the database is lost and there is no backup.
- [ADR 0017](adr/0017-automatic-local-backups.md): why the backups work this way.
