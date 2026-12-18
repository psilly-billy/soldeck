# Fix problems starting Soldeck

Find what a message means when `pnpm start`, `pnpm setup:local`, `pnpm doctor` or `pnpm backup` stops, and how to fix it.

> **In short**
> - Run `pnpm doctor` first: it changes nothing and names the problem with its fix.
> - A port "already in use" means another program, or another Soldeck, has it. Do not move the database port unless you want a new, empty database.
> - Docker that is busy is not the same as Docker that is stopped. Wait, then run the command again.
> - After a restart of the computer, start Docker, then `pnpm start`: it starts the database container itself. No need for `pnpm setup:local`.
> - A password problem with the bundled database is fixed by `pnpm setup:local`, which keeps your data.
> - Soldeck prints to the terminal where you started it. Log files live in `.local/logs/` (`web-build.log` for builds and `update.log` for in-app updates).

## Starting Soldeck

| What you see | Cause and fix |
|---|---|
| `Port 3000 is already in use. Set SOLDECK_WEB_PORT to a free port in .env, or run pnpm start --port <free port>.` (from `pnpm start`) | Another program uses the web port. Follow the steps in the message. |
| `Soldeck is already running at http://127.0.0.1:3000.` | Another `pnpm start` of Soldeck already answers on that port. Use it, or stop it first. |
| `pnpm start` says the port is already in use, or `pnpm doctor` does not recognise the web app, although Soldeck runs there | The Soldeck on that port was started before an update, or runs as another user account or with another `SOLDECK_ACCESS_DIR`. The tools recognise only a Soldeck of the same version that holds the same key. Stop it and start it again. `pnpm doctor` names both causes next to "HTTP 401". |
| `Soldeck could not be built (exit code N)` (from `pnpm start`) | The build of the web app failed. The lines above the message and `.local/logs/web-build.log` say why. Run `pnpm install`, then `pnpm start`. If you changed files in the Soldeck folder, undo the change. |
| `Soldeck listens on …, which other computers can reach.` | The web app was started with another `--hostname`. Stop it and start it with `pnpm start`. Until then it closes every connection that does not come to `127.0.0.1` or `::1`. |
| Docker reports that port 5439 is already allocated, or `pnpm doctor` says the database port is "already in use by another program or another Soldeck checkout" | Another program uses the database port, and this folder's settings do not sign in to it. If it is the database this folder should use, fix its password in `.env` (`SOLDECK_DB_PASSWORD`, or `DATABASE_URL`). Only if this folder should get a separate, new and empty database, add `SOLDECK_DB_PORT=<free port>` to `.env`, then run `pnpm setup:local` and `pnpm start` again. |
| "Database port 5439: in use by the PostgreSQL container of the Compose project "..." in <folder>" or "Compose project: the Compose project "..." belongs to <folder>" | This folder uses the database container of another Soldeck folder. When this folder's settings sign in to it, that is fine: `pnpm setup:local` here neither starts nor changes it. To change its password, do it from the folder that owns it (stop every Soldeck that uses it, then `pnpm setup:local` there), then copy the `SOLDECK_DB_PASSWORD` line from that folder's `.env` into this one's (or the new password into `DATABASE_URL`). Do not move to another port for this: that gives this folder a new, empty database. |
| "Database port 5439: in use; Docker did not answer within 90 seconds, so it is not known whose database that is" | Docker is busy or starting. Run the command again once Docker answers. Do not change `SOLDECK_DB_PORT` for this. `pnpm setup:local` then says "Setup is not complete" and leaves the database as it is; Soldeck can run. |
| "DATABASE_URL: is set but empty" | `.env` (or your shell) has `DATABASE_URL=` with nothing after it. Delete the whole line to use the bundled database, or give it a full `postgres://` address. |
| `PostgreSQL was not running on 127.0.0.1:5439: starting this folder's database container (docker compose up -d --wait).` | Not a problem: the database container was stopped, for example after a restart of the computer, and `pnpm start` starts it before Soldeck. Your data stays. From this version on the container also comes back by itself when Docker starts, unless you stopped it with `docker stop`. |
| `PostgreSQL is not running on 127.0.0.1:5439, and Soldeck cannot start it without Docker. Docker: installed but the Docker daemon is not running.` | Start Docker Desktop (Linux: `sudo systemctl start docker`), then run `pnpm start` again. If it says Docker was "not found", install Docker first. |
| `PostgreSQL is not running on 127.0.0.1:5439, and this folder has no database container yet. Run pnpm setup:local first.` | `pnpm setup:local` was never run in this folder, so there is no database to start. Run it, then `pnpm start`. If this folder uses the database of another Soldeck folder, run `pnpm start` in that folder first instead. |
| `PostgreSQL is not running on 127.0.0.1:5439. This folder uses the database container of <folder>, so it is not started from here.` | See [Two folders and one database container](multiple-installs.md#two-folders-and-one-database-container). Run `pnpm start` in that folder first, then here again. |
| `The database container did not start:` followed by Docker's last lines (from `pnpm start`) | Run `docker compose logs postgres` in the Soldeck folder to see why, fix it, then run `pnpm start` again. |
| `Soldeck's database cannot be reached. Queued work waits until it is back.` (in the terminal while Soldeck runs), and pages say "Soldeck's database is not running" | The database container stopped while Soldeck was running (Docker was closed or restarted, or the container was stopped). Start Docker; the container comes back by itself. If it does not, stop Soldeck (Ctrl-C) and run `pnpm start` again. Soldeck prints `Soldeck's database can be reached again` when it is back and goes on by itself. |
| "installed but the Docker daemon is not running" | Start Docker Desktop (Linux: `sudo systemctl start docker`), then run the command again. |
| "`docker info` did not answer within 90 seconds" or "`docker compose version` did not answer within 90 seconds" | Docker is running but busy, or still starting. This is not the same as stopped. While the database already answers on its port, `pnpm doctor` shows it as a warning and Soldeck can run. If it lasts, restart Docker Desktop (Linux: `sudo systemctl restart docker`). |
| `pnpm doctor`: "Database address: this checkout's PostgreSQL container listens on 0.0.0.0:..." | The container was created by hand or from an edited `docker-compose.yml`, and other computers on your network may reach it. Run `pnpm setup:local` to recreate it on 127.0.0.1 only; the data stays. |
| "permission denied on the Docker socket" (Linux) | Run `sudo usermod -aG docker $USER`, log out and back in (or run `newgrp docker`), then run `pnpm setup:local` again. Or skip Docker and set `DATABASE_URL` to a PostgreSQL you already have. |
| `the Compose project "..." belongs to another checkout` | Two copies of Soldeck share a Compose project name. Give this copy its own `COMPOSE_PROJECT_NAME`, `SOLDECK_DB_PORT` and `SOLDECK_WEB_PORT` in `.env`. See [Settings](settings.md#running-a-second-copy). |
| `Soldeck is up at ... but reports "...". Run pnpm doctor to see why.` | The web app answers, but the database, schema or worker has a problem. Run `pnpm doctor`. |
| `pnpm backup`: "Soldeck's database is 127.0.0.1:5439/soldeck, but this checkout's database container ..." | The address uses the bundled port, but neither this folder's container nor exactly one official PostgreSQL container of another Soldeck folder serves it (the message says which). Start Docker and the container (`pnpm setup:local` in the folder that owns it), or install the PostgreSQL client tools so `pg_dump` on this computer backs it up through `DATABASE_URL`, then run `pnpm backup` again. A PostgreSQL image with extensions (pgvector, PostGIS) always needs the client tools. See [Multiple installs](multiple-installs.md). |

## Database password

Each install's bundled database has its own random password, kept in `.env` as `SOLDECK_DB_PASSWORD`. `pnpm setup:local` sets it and is safe to run again.

| What you see | Cause and fix |
|---|---|
| `pnpm doctor`: "Database password: the bundled database still has the password of older versions" | Your install is from before each install had its own password, so its database still has the one that is the same on every computer. Stop Soldeck and run `pnpm setup:local`: it gives the database a random password, writes it to `.env` and keeps your data. If `DATABASE_URL` in `.env` names the bundled database with that old password, remove `DATABASE_URL` first. |
| `pnpm doctor`: "cannot connect to 127.0.0.1:5439/soldeck (password authentication failed for user "soldeck")" | The password in `.env` is not the database's password, for example after a `pnpm setup:local` that was stopped half way, or after `SOLDECK_DB_PASSWORD` was changed by hand. Run `pnpm setup:local`: when the database still has the old shared password, it gives it the one in `.env`. |
| `pnpm setup:local`: "Database password: the database takes neither the password of older versions nor a new one" or "the database does not take the password in .env" | The database's password was changed outside Soldeck. Nothing was changed. If you know it, set `SOLDECK_DB_PASSWORD=<that password>` in `.env`. Otherwise change it from inside the container (`docker compose exec postgres psql -U soldeck -d soldeck`, then `\password soldeck`) to the value of `SOLDECK_DB_PASSWORD`. Then run `pnpm setup:local` again. |
| `pnpm setup:local`: "could not change the database password (...); nothing was changed" or "could not sign in to the database to check its password (...)" | Nothing was changed: `.env` is as it was and Soldeck keeps working with the old password. Setup writes the new password to `.env` only after the database has it. Fix the cause it names, then run `pnpm setup:local` again. |
| `pnpm setup:local`: "Database password: not changed while Soldeck is running" | Open connections hold the old password, so it changes only while Soldeck is stopped. Stop Soldeck (Ctrl+C where `pnpm start` runs), run `pnpm setup:local` again, then start Soldeck. |
| `pnpm setup:local`: "... putting the old one back failed ..." or "... signing in with it could not be tried ..." | The database was given the new password and `.env` holds it, so the two agree. Run `pnpm doctor` to check that Soldeck signs in. |

## Soldeck's own database

| What you see | Cause and fix |
|---|---|
| "This database was last used by a newer version of Soldeck (database schema version N; this version of Soldeck knows versions up to M). An older Soldeck cannot run on a newer database. ..." | Your code is older than the database, so the worker and `pnpm start` stop at startup. Update this copy by hand to the newest release, as [Update by hand](upgrading.md#update-by-hand) says (check out the release tag; do not use `git pull`, which takes you to code on `main` that may not be released yet), or restore the backup you took before upgrading and run the version that made it. `pnpm doctor` reports this as "schema version N is newer than this checkout (M)". See [Upgrading](upgrading.md). |
| `pnpm doctor`: "schema version N; this checkout expects M" | The database is older than the code, which is normal after an update. Start Soldeck with `pnpm start`; it brings the database up to date. |
| "This database already has 12 tables but was never set up by Soldeck, so Soldeck will not add its own tables to it. ..." | `DATABASE_URL` points at a database holding something else. Point it at an empty database, remove `DATABASE_URL` to use the bundled one, or restore a Soldeck backup into it. |
| "This database was restored or copied. Is this install replacing the original?" at the top of every page | Click **Yes, this install replaces the original** only when the original no longer runs; otherwise click **No, this is a copy**. See [After a restore or copy](copied-database.md#after-a-restore-or-copy-one-question). |
| "Made by another Soldeck install" on an environment | Same cause, or the environment was rebuilt from another install's records copy. Every change to that environment asks you to confirm first until you answer the question above. |
| "Soldeck stopped changing … until you decide" at the top of every page | The records copy of an environment is newer than this database (a restore from an older backup), or another running copy of this install writes it. Nothing in that environment changes until you answer the notice. See [After a restore or copy](copied-database.md#when-soldeck-stops-changing-an-environment-until-you-decide). |

Backups and restores of this database are in [Backup and restore](backup-and-restore.md).

## A failed in-app update

Every in-app update writes its log (each step, git fetches, signature verification, `pnpm install` and the rollback) to `.local/logs/update.log` in the Soldeck folder. The new version's web build writes to `.local/logs/web-build.log`, and its startup output is in the terminal. Read those first when an update does not finish.

| Update state | What happened and what to do |
|---|---|
| `rolled_back` | The update failed while switching versions, installing packages, building, or starting before the database schema changed. Soldeck returned to the previous version on its own. Read `.local/logs/update.log` to find the cause (such as a lost network connection, low disk space, or a file lock), fix it, and try again. |
| `failed_after_migration` | The new version started and upgraded Soldeck's local database schema, then did not pass its startup check. Because older code cannot run on a newer schema, Soldeck does not restore the database automatically. Either fix why the new version failed to start (check `.local/logs/update.log` and run `pnpm doctor`), or run the restore commands shown in Soldeck using the backup recorded before the update. See [If something goes wrong: roll back](upgrading.md#if-something-goes-wrong-roll-back). |
| `needs_manual_repair` | The update failed and automatic rollback could not finish (for example because a file was locked or `git` or `pnpm` returned an error during rollback), or the folder was moved to another commit during the update, so Soldeck did not touch git. Stop Soldeck if it is still running, run the exact commands shown on screen (or check `.local/logs/update.log` for the commit to check out), then run `pnpm install --frozen-lockfile`, `pnpm doctor`, and `pnpm start`. Until a start answers ready, each `pnpm start` prints these steps again. |
| `failed_before_stop` with "the backup of the database failed" | The web app and worker had stopped, then the backup before the update failed. Nothing changed, and Soldeck started again on the same version. Fix the cause the message gives (see [If an automatic backup fails](backup-and-restore.md#if-an-automatic-backup-fails)), then update again. |
| "An update is running in another terminal" | Another `pnpm start` of this folder is carrying out an update. Wait for it to finish in that terminal. This start changed nothing. If no other `pnpm start` of this folder is running (you closed that terminal, or the computer restarted and the message stays), delete the file the message names, `.local/update/supervisors/<pid>.json`, then run `pnpm start` again: it finishes or undoes the update that stopped. |

## Worker startup lines and logs

When the worker starts, it prints what it uses. Check these lines first when something does not work:

```text
[worker] Soldeck worker starting
[worker]   database: 127.0.0.1:5439/soldeck (local default; set DATABASE_URL to change)
[worker]   Google identity: your own Google account (Application Default Credentials); Soldeck adds no permissions of its own
[worker]   OpenTofu state: a private bucket in each project, created the first time a change there needs it (<project-id>-soldeck-state)
[worker] Soldeck install <install id>
[worker]   Google account: you@example.com (gcloud sign-in file <path>)
```

- **database** names the host, port and database, never the user or password. "(local default ...)" means `DATABASE_URL` is not set.
- **OpenTofu state** changes to "per-project buckets; projects connected before SOLDECK_STATE_BUCKET was set keep gs://..." when `SOLDECK_STATE_BUCKET` is set.
- **Google account** names the account and where the sign-in came from: the gcloud sign-in file, `GOOGLE_APPLICATION_CREDENTIALS`, or a Google Cloud machine's own identity. When nobody is signed in, it reads `Google account: not signed in. Open Soldeck and click "Sign in with Google".`.
- "Background work is paused: nobody is signed in to Soldeck. Queued work waits. Jobs already running finish." and later "Background work resumed." appear when you sign out and in.
- "Soldeck's database cannot be reached. ..." and later "Soldeck's database can be reached again (it could not be reached for N s)." appear once each, from `[web]` and from `[worker]`, when the database stops and comes back while Soldeck runs.

Soldeck writes two log files under `.local/logs/`: the web app's build output in `.local/logs/web-build.log` (written when `pnpm start` builds), and the in-app updater log in `.local/logs/update.log` (written during updates from **Settings → Updates**). Otherwise the web app and the worker print to the terminal running `pnpm start`, each line prefixed `[web]` or `[worker]`. To keep the output, redirect it yourself. What happened to a change is also in its own log and in **Activity**.

## Related pages

- [Fix a problem](troubleshooting.md): find your message, and `pnpm doctor`.
- [Settings, commands and environment variables](settings.md): every setting and command named here.
- [Back up and restore Soldeck's database](backup-and-restore.md) and [Run more than one Soldeck install](multiple-installs.md): restoring Soldeck's own database.
- [Upgrade Soldeck to a newer version](upgrading.md): what happens to the database on an update.
