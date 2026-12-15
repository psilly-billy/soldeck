# Upgrading Soldeck

This page is for you if you run Soldeck on your own computer and want a newer version. The upgrade takes about five minutes. You back up Soldeck's database, stop Soldeck, get the new code, install dependencies, start Soldeck, and check that it works. If something goes wrong, you put the old code and the backup back.

If you are upgrading from an older version that acted through a service account (a Google Cloud account for software) in each project, read [upgrading from the service-account model](#upgrading-from-the-service-account-model) as well. That applies to every version before Soldeck used your own Google login.

## In short

- Back up Soldeck's local PostgreSQL database with `pnpm backup` before you stop Soldeck. `pnpm start` also backs it up by itself before it upgrades the schema, and does not start when that backup fails.
- Pull or unpack the new version, run `pnpm install --frozen-lockfile`, `pnpm setup:local` and `pnpm doctor`, then run `pnpm start`.
- The first start after an upgrade builds Soldeck, which takes one to three minutes.
- Soldeck upgrades its database schema automatically when it starts.
- If you need to go back, stop Soldeck, return to the old code, restore the backup, and answer the take-over question.
- Upgrading Soldeck never changes the resources or data in your Google Cloud projects.

## What needs a backup, and what does not

Soldeck stores its own records in one PostgreSQL database. By default, this is the `soldeck` database inside the Docker container that `pnpm setup:local` starts. That database is the only copy of:

- your projects, applications and environments as Soldeck knows them, plus the resources you added (services, databases, buckets, jobs and secrets) and their settings;
- your history, including Activity, deployments, changes, operations, teardowns, audits and drift reviews (drift is any change made outside Soldeck);
- your install id (see [multiple installs](multiple-installs.md)) and settings such as discovery schedules and GitHub App connections.

Back up two more things yourself, once: your `.env` file, and any file it points to (for example, the GitHub App key in `SOLDECK_GITHUB_APP_CREDENTIALS_FILE`).

Everything in your Google Cloud projects stays in Google Cloud and needs no backup from Soldeck:

- your services, databases, buckets and other resources;
- the files Soldeck stores in each project's `<project>-soldeck-state` bucket, which hold the record of what it deployed, saved change previews and install markers;
- Cloud SQL's own backups.

Upgrading Soldeck does not touch any of those. Soldeck's backup is not a backup of your Cloud SQL data either: that data lives in Cloud SQL.

## Before you start

- Wait for running work to finish. In **Activity**, nothing should be applying, deploying or tearing down. Work waiting for your approval can stay; see the note on database deletions below.
- Note your current version so you can go back to it later. Run `git rev-parse --short HEAD`, or keep the folder of the release you unpacked.
- Run `pnpm doctor` to see your current database schema version (the version of Soldeck's database layout), for example `Database: 127.0.0.1:5439/soldeck, schema version 47 (current)`.

## 1. Back up the database

```sh
pnpm backup
```

Soldeck also backs the database up by itself just before the new version upgrades the schema (step 5). The backup you take here is still worth having: it is taken by the version you have now, while nothing runs, and Soldeck never deletes it.

This command reads the database named in `.env` (`DATABASE_URL`, or the bundled container when that variable is not set). It writes a backup file to `backups/` in the Soldeck folder and never changes the database. Example output:

```text
Backing up 127.0.0.1:5439/soldeck (the bundled PostgreSQL container)...

Backup written: backups/soldeck-soldeck-20261205-221530.dump
Size: 2.1 MB, took 3.3 s, schema version 47.
Restore it with a Soldeck version that uses schema version 47 (the one you have now), not an older one.
```

The output ends with the exact commands to restore the file. These are the same commands shown in "Restore a backup" below. If the backup fails, it explains why and exits with an error, for example:

```text
Backup failed: Soldeck's database is 127.0.0.1:5439/soldeck, but this checkout's database container is not running, and no other running container publishes 127.0.0.1:5439. Soldeck will not guess which database that is, and pg_dump was not found on this computer.
  If it is this checkout's database: start Docker and the container (pnpm setup:local), then try again
```

The command also reports two other failures:

- Docker is not running or does not respond.
- `DATABASE_URL` points to your own PostgreSQL server, and `pg_dump` is not installed on your computer.

A failed run never leaves behind a partial file that looks like a backup.

Git ignores `backups/`. Copy the backup file somewhere safe if your computer itself might fail.

For the bundled database, `pnpm backup` runs `pg_dump` inside the container, so you do not need PostgreSQL tools installed on your computer. Without `pnpm backup`, the equivalent command is:

```sh
docker compose exec -T postgres pg_dump --username soldeck --dbname soldeck --format=custom --no-owner > soldeck.dump
```

In Windows PowerShell 5.1, `>` damages binary output. Use `pnpm backup` instead, or run that command in Git Bash. `pnpm backup` runs the same dump, writes the file itself, and checks that the file is not empty.

## 2. Stop Soldeck

Press Ctrl-C in the terminal running `pnpm start` and wait until it exits. If you run `pnpm dev` and `pnpm worker` separately, stop both. Leave the database container running.

The backup does not include anything Soldeck records after you take it. Back up and stop Soldeck right after each other while nothing is running.

## 3. Get the new version

```sh
git pull
```

If `git pull` stops with `The following untracked working tree files would be overwritten by merge` and names `infra/opentofu/serverless-core/.terraform.lock.hcl` or `infra/opentofu/adopted-service/.terraform.lock.hcl`, delete those files and run `git pull` again. They exist only if you once ran `tofu init` in those folders yourself; the repository now carries its own copy.

You can also download the new release and unpack it. If you unpack it into a **new folder**, copy your `.env` file into the new folder and keep the same Docker Compose project name. Docker Compose names the database container and its data volume after the folder, so a folder with a different name starts a new, empty database. To avoid this, add `COMPOSE_PROJECT_NAME=<the old folder name>` to `.env` (for example `COMPOSE_PROJECT_NAME=soldeck`), or give the new folder the old folder's name.

## 4. Install

```sh
pnpm install --frozen-lockfile
pnpm setup:local
pnpm doctor
```

`--frozen-lockfile` installs exactly the versions in `pnpm-lock.yaml` and stops if the file does not match `package.json`, instead of choosing new versions on your computer.

Run `pnpm setup:local` with Soldeck stopped. This version pins the PostgreSQL image to an exact digest (`docker-compose.yml`), so on its first run after the upgrade `pnpm setup:local` (through `docker compose up`) downloads that image if Docker does not have it yet and recreates the database container when it ran another image. The data stays in its Docker volume, and the PostgreSQL version is still 16. On an install from before Soldeck gave the bundled database its own password, it gives the database a random password, keeps it in `.env` (`SOLDECK_DB_PASSWORD`) and keeps all your data. If anything fails, it puts everything back as it was. On an install that already has its own password it changes nothing. See [Backup and restore](backup-and-restore.md) for the database itself.

`pnpm doctor` checks Node, pnpm, Docker and other requirements against what the new version needs. When the new version changes the database schema, it reports the database before the first start as, for example, `schema version 59; this checkout expects 60` (your numbers depend on the version you come from and the one you install) with the fix "Restart the worker or web app (pnpm start); they apply migrations at startup, and pnpm start backs the database up first (backups/)". That message is expected. A version that does not change the schema shows no such message.

## 5. Start

```sh
pnpm start
```

Before it starts, `pnpm start` checks whether the web app was built from the files now in the folder. After an upgrade it was not, so it builds it first. That takes one to three minutes. It prints `Soldeck's files changed since it was last built … building it again` when the folder holds an older build, or `Building Soldeck for its first start` when it holds none (a folder that only ever ran the development server has none). Then it prints a line every 30 seconds, then `Built in … s`. The next start skips it. If the build fails, Soldeck does not start: it prints the end of the build output and the path of the whole log (`.local/logs/web-build.log`). The usual cause is a `pnpm install` that was skipped; run it and start again.

An upgrade from a version whose `pnpm start` ran the development server needs nothing else. Three things are different from then:

- Pages and API addresses no longer get compiled on their first visit, and the web process uses about a fifth of the memory.
- Soldeck no longer reads `apps/web/.env.development` or `apps/web/.env.development.local`. If either holds a setting, `pnpm start` says so; move the setting to `.env`. `apps/web/.env.local` is read as before.
- `SOLDECK_ALLOWED_DEV_ORIGINS` is gone and is ignored if it is still in `.env`.

Stop every running Soldeck of the folder before you start the new version. A `pnpm start` that has to build refuses while another `pnpm start` of the same folder still runs, because the build would replace the files the other one serves; it names that process.

The first change you preview after the upgrade downloads OpenTofu's Google provider once, into `.local/opentofu-providers`; later previews and applies use that copy instead of downloading it each time. Previews saved before the upgrade can still be applied: OpenTofu keeps the lock file a preview was made with inside it, and Soldeck applies the preview with that lock file. Stop Soldeck before you upgrade, so that no change is running while the files change. See [The Google provider](how-it-works.md#the-google-provider).

A teardown that was left halfway with no background job (it showed **Destroying** or **Planning** and never moved, for example after a restore from a backup) carries on by itself at the first start after the upgrade, without asking again. In an environment that does not review its changes, Soldeck makes a fresh destroy preview first when the old one no longer matches Google Cloud, and approves it as it did when you started the teardown. A protected environment, or one that reviews its changes, waits for your approval of that preview. A cost scan left the same way runs again.

Node.js 24 is supported from this version on, as well as Node.js 22.13 and later. To move to Node.js 24, install it, then run `pnpm install --frozen-lockfile` again; the next `pnpm start` builds once more.

When the new version will upgrade the database schema, `pnpm start` first prints, for example, `Backing up the database before upgrading its schema from version 62 to 63...` (with your own version numbers), backs the database up and prints, for example, `Backed up the database before upgrading its schema from version 62 to 63: backups/soldeck-soldeck-20261214-090905-before-upgrade-v62-install-1a2b3c4d.dump (2.3 MB, 1.4 s).` If that backup fails, Soldeck does not start and does not change the database. It prints the reason, what to do, and how to start once without the backup (`SOLDECK_SKIP_BACKUP=1`). See [Backup and restore](backup-and-restore.md#before-a-schema-upgrade). The first start of a version with automatic backups takes this backup only when the schema changes; the worker takes the first daily backup a few minutes after it starts.

`pnpm start` now needs to read the database before it starts anything, to decide whether that backup is needed. If the database is not running or cannot be read, it stops at once with a message, for example `Soldeck did not start: the database could not be read (connection refused).`, and tells you to run `pnpm doctor`. Earlier versions started the web app and the worker anyway, which then failed. Start the database (`pnpm setup:local` for the bundled one) and run `pnpm start` again.

Soldeck upgrades ("migrated") the database automatically on startup. The worker applies every missing migration (database update step) as soon as it starts, before it does anything else. The web app does the same on the first page that needs the database.

Each step runs in order, inside its own transaction, and is recorded in the database. If startup is interrupted, the next start continues from where it left off. The upgrade takes a few seconds. On the databases tested for this guide, it took 2 to 4 seconds from schema version 43, 44, 46 or 47.

Check the schema version with `pnpm doctor`:

```text
[ ok ] Database: 127.0.0.1:5439/soldeck, schema version 63 (current)
```

You can also check the web app's health endpoint at `http://127.0.0.1:3000/api/health`, in a browser that is linked to your Soldeck, or from a terminal with the access key:

```sh
curl -H "Cookie: $(pnpm --silent access-link --cookie)" http://127.0.0.1:3000/api/health
```

```json
{ "status": "ready", "schema": { "status": "current", "expectedVersion": 63, "actualVersion": 63 }, ... }
```

Older databases upgrade the same way because every migration since the first is still in the code. Upgrades were tested from schema versions 29, 43, 44, 46 and 47.

Soldeck refuses two kinds of databases instead of changing them:

- a database from a newer version of Soldeck (see "Roll back" below);
- a database that already has tables but was never set up by Soldeck ("This database already
has N tables but was never set up by Soldeck, so Soldeck will not add its own tables to it."), which usually means `DATABASE_URL` points at the wrong database.

## 6. Check that it works

- `pnpm doctor` finishes with no failed checks. It prints `Web app: http://127.0.0.1:3000 is ready` and `Worker: running (fresh heartbeat)`.
- `/api/health` returns `"status": "ready"` (HTTP 200). Until the worker reports in, it returns `"not_ready"` with `"worker": { "status": "stale" }` (HTTP 503). Wait a few seconds and check again.
- The **Projects** page lists your projects, and each environment opens with its resources.
- **Settings → Install** shows the same install id as before. Upgrading from a version before schema 47 creates an install id now. If instead every page asks "This database was restored or copied. Is this
install replacing the original?", read "Restoring a backup and take-over" below. A plain upgrade never asks this.

## If something goes wrong: roll back

An upgrade changes the database for the new code by adding new tables, columns and rules. Older code does not know about those changes and would run without newer safety checks. For example, it would ignore the backup choice recorded when you delete a database. Because of this, **do not run old code on an
upgraded database**.

From this version on, Soldeck checks the database before changing anything and refuses to run on a database from a newer version. The worker stops at startup (which also stops `pnpm start`), and the web app's pages fail. Both print this message in the terminal:

> This database was last used by a newer version of Soldeck (database schema version 61; this version
> of Soldeck knows versions up to 60). An older Soldeck cannot run on a newer database. Update this
> copy of Soldeck (git pull, then pnpm install), or restore the backup you took before upgrading and
> run the version that made it. See docs/upgrading.md.

`pnpm doctor` reports the same problem as `schema version 61 is newer than this checkout (60)`. Earlier versions of Soldeck do not check this: they start and run on the newer database without warning.

To roll back to your previous version:

1. Stop Soldeck.
2. Switch back to the old code with `git checkout <the commit you noted>` (or return to the old release folder), then run `pnpm install`.
3. Restore the backup you took in step 1, or the automatic one named `...-before-upgrade-v<N>.dump`, where N is the schema version of the code you went back to (see the next section).
4. Run `pnpm start`, then answer the take-over question (see the sections below).

Anything done in Soldeck after you took the backup is lost from Soldeck's records. Changes already made in Google Cloud during that time stay in Google Cloud. Soldeck will see them as drift or as resources it did not create.

## Restore a backup

Restoring **replaces the whole database** with the backup. Stop Soldeck first, then run these commands in the Soldeck folder. They delete the database, create an empty one, and load the backup in one all-or-nothing step. `pnpm backup` prints the same commands with your file name already filled in.

On Windows PowerShell (PowerShell has no `<` input redirection, so you copy the file into the container first):

```powershell
$backup = "backups/soldeck-soldeck-20261205-221530.dump"   # your file
docker compose cp $backup postgres:/tmp/restore.dump
docker compose exec -T postgres dropdb --username soldeck --force --if-exists soldeck
docker compose exec -T postgres createdb --username soldeck soldeck
docker compose exec -T postgres pg_restore --username soldeck --dbname soldeck --no-owner --single-transaction /tmp/restore.dump
```

On bash (macOS, Linux, and Git Bash on Windows):

```sh
backup=backups/soldeck-soldeck-20261205-221530.dump   # your file
docker compose exec -T postgres dropdb --username soldeck --force --if-exists soldeck
docker compose exec -T postgres createdb --username soldeck soldeck
docker compose exec -T postgres pg_restore --username soldeck --dbname soldeck --no-owner --single-transaction < "$backup"
```

Do not use the PowerShell commands in Git Bash. Git Bash converts `/tmp/restore.dump` into a Windows path before Docker sees it, so `pg_restore` cannot find the file.

`pg_restore` prints nothing when it succeeds. If it prints an error, nothing was loaded and the database is empty. Do not start Soldeck in that state, because it would set up a new, empty install. Fix the error and run the restore commands again.

After restoring, check the restored version with `pnpm doctor`. It should show `schema version 47` (or whatever `pnpm backup` printed), which must match the code you run.

You delete and recreate the database instead of restoring over it because restoring over an existing database leaves behind tables added by a newer version. Those leftover tables would cause the next upgrade to fail.

If `DATABASE_URL` points to your own PostgreSQL server, use your local PostgreSQL client tools instead. Make sure the client tools are the same major version as the server or newer, and fill in your host, port, user and database name:

```sh
dropdb --host <host> --port <port> --username <user> --force --if-exists <database>
createdb --host <host> --port <port> --username <user> <database>
pg_restore --host <host> --port <port> --username <user> --dbname <database> --no-owner --single-transaction <backup file>
```

To inspect a backup without touching your live database, restore it into a database with a different name (for example `createdb ... soldeck_check`, then `pg_restore ... --dbname soldeck_check ...`). Delete that temporary database afterwards. Never start Soldeck on it alongside your real install (see below).

There is no `pnpm restore` command on purpose. Any command that overwrites your database should be typed by you, so you know which database you are replacing.

## Restoring a backup and take-over

Soldeck detects when its database was restored or copied (see [multiple installs](multiple-installs.md#how-soldeck-detects-a-copied-database)). Restoring a backup as shown above always triggers this check, because the new database has a new internal id.

On the next start, Soldeck takes a new install id and warns before any work on an environment in the backup ("This environment was
made by another Soldeck install") until you answer one question. Your answer depends on how you are using the backup:

- **Restored on the same machine, replacing the database it came from** (for a rollback, or recovering from a mistake). Answer **Yes, this install replaces the original** in the banner at the top of the page, or run `pnpm doctor --take-over`. Nothing else is running those environments, so this is safe.
- **Restored onto a new machine, which replaces the old one.** First, make sure the old machine's Soldeck is stopped for good by stopping it or deleting its database. Then answer **Yes, this install replaces the original**. If Soldeck saw the other install running in the last 24 hours (it wrote its marker, lock or records in the bucket in that time, or created a resource labelled with its id), it asks you to type the previous install id instead of clicking once. If a change was made after the backup was taken, Soldeck also stops changing that environment and says the records copy in the bucket is newer than this database (see [multiple installs](multiple-installs.md#when-soldeck-stops-changing-an-environment-until-you-decide)). That prompt reminds you to confirm the old install really is stopped.
- **Running a restored copy next to the original** (to inspect old data, or to test). Answer **No, this is a copy**. Soldeck keeps warning before any change to those environments. Do not confirm those warnings in the copy, and never take over in a copy while the original is still running. Two installs managing the same cloud resources undo each other's work, and a teardown in one destroys what the other runs. Give the copy its own `COMPOSE_PROJECT_NAME`, `SOLDECK_DB_PORT` and `SOLDECK_WEB_PORT`. For anything more than a quick look, start a fresh install with an empty database instead.

An ordinary upgrade (`git pull`, `pnpm install`, `pnpm start` on the same database) is not a restore and never asks this question.

## Expensive changes ask first (schema version 63)

This version adds one small table to Soldeck's database (schema version 63) for settings of the whole install. The first one is the amount above which a change asks "Are you sure?" before it is recorded: $100 a month unless you change it in **Settings → Expensive changes**. See [Billing and cost](billing-and-cost.md#asking-before-an-expensive-change). Nothing else in the database is rewritten.

- Stop every Soldeck process before the upgrade, as always. An older worker would not ask about expensive changes.
- An older Soldeck cannot run on the upgraded database. To go back, restore the backup taken before the upgrade (see [roll back](#if-something-goes-wrong-roll-back)).
- A bucket deletion that waits for your approval and was asked for before the upgrade has no recorded file count. When you approve it, Soldeck counts the files and, if the bucket holds any, asks you once more to confirm the number.

## Deleting a database asks for a backup choice

When you delete a Cloud SQL database, Google Cloud also deletes all its Cloud SQL backups unless you take a final backup at that moment. From this version on, removing a database (or tearing down an environment that has one) asks you to type the database's name and make a choice:

- keep a final backup (for 1 to 365 days; 30 days by default), or
- delete without a final backup.

Soldeck records your choice, and the worker checks it again right before deleting anything.

A database removal or teardown that you staged **before** upgrading has no recorded choice. Soldeck refuses it and deletes nothing. The change or teardown fails with:

> Soldeck will not delete the Cloud SQL instance `<name>` without a confirmed backup choice. Delete
> the database again from Soldeck, type its name and choose whether to keep a final backup.

Follow the message: delete the database again (or request the teardown again) and choose your backup option. To avoid hitting this error, cancel staged database deletions before upgrading, then delete the databases again afterwards with the backup choice. Approving them before the upgrade deletes them the old way: no final backup is taken, and Cloud SQL deletes their backups with them.

## Google sign-in is the only way in

Soldeck now has only one way to sign in: **Sign in with Google**, on the computer where Soldeck runs. Operator token mode, Google OIDC (OpenID Connect) sign-in mode and the project allowlist have been removed. See [signing in](signing-in.md).

What happens when you upgrade:

- **An install on your own computer** (started with `pnpm start`, with no token or OIDC settings) works as before. You have nothing to change.
- **An install that used operator tokens or Google OIDC sign-in.** Those settings are now ignored. Tokens and OIDC sign-in no longer grant access, and any `Authorization` header is ignored. Soldeck now answers only the computer it runs on: requests through a reverse proxy, a public address or another computer's browser are refused (HTTP 403). Docker Compose packaging for servers is removed, and a production build answers every request with HTTP 503. Move the install to your own computer: back up the database (`pnpm backup`), restore it there (see [restore a backup](#restore-a-backup) and [take-over](#restoring-a-backup-and-take-over)), sign in with Google, and start it with `pnpm start`. Your projects and history move with the database.
- **An install that set `SOLDECK_ORG_ALLOWED_PROJECTS`.** The list is ignored. You can now connect any project your Google account can see.

Delete these settings from `.env`, as Soldeck now ignores them:

- `SOLDECK_AUTH_MODE`, `SOLDECK_OPERATOR_TOKENS`, `SOLDECK_SESSION_SECRET`
- `SOLDECK_OIDC_GOOGLE_CLIENT_ID`, `SOLDECK_OIDC_GOOGLE_CLIENT_SECRET`, `SOLDECK_OIDC_IDENTITIES`, `SOLDECK_PUBLIC_ORIGIN`
- `SOLDECK_ORGANIZATION_ID`, `SOLDECK_WEBHOOK_ORGANIZATION_ID`
- `SOLDECK_ORG_ALLOWED_PROJECTS`
- `SOLDECK_WORKER_HEARTBEAT_FILE`

For GitHub deploys, `SOLDECK_GITHUB_APP_BASE_URL` must match the address you open Soldeck at on this computer (`http://127.0.0.1:3000` by default). The GitHub App's setup and callback URLs must use that same address. See [GitHub App](github-app.md).

## Each Google account sees only its own projects

After this upgrade, Soldeck shows a project only while the signed-in Google account can reach it in Google Cloud. If you used this install with more than one Google account, each account now sees only the projects it can reach. Other projects are hidden rather than deleted, and they reappear when an account that can reach them signs in. Queued work for a hidden project waits until then.

If an expected project is missing after the upgrade, check in the Google Cloud console that your signed-in account can open it. Soldeck checks with Google again within a minute when you open the project's address, and every 15 minutes otherwise.

Projects added by an older version that still show **Not checked yet** are checked once when the worker starts, if your signed-in account reaches them; others keep **Not checked yet** until an account that reaches them signs in and the worker starts again, or until someone clicks **Check again**. See [Choosing a project to manage](projects.md#choosing-a-project-to-manage).

This upgrade adds five columns to stored projects (to track projects deleted in Google Cloud) and one small table that remembers which projects each account can reach. Existing data is not rewritten.

## Upgrading from the service-account model

Earlier versions acted in each project through a service account called `soldeck-operator`, which your login impersonated. Soldeck now uses your own Google login directly. It acts as the Google account you sign in with and can do only what that account can do.

What happens when you upgrade:

- **Sign in once.** The first page after the upgrade is **Sign in with Google**. Soldeck uses gcloud's application sign-in (`gcloud auth application-default login`), not the `gcloud auth login` that older versions used. Because of this, it may ask you to sign in even if gcloud already works in your terminal.
- **Your projects keep working.** Every connected project switches to your identity automatically. You do not need to reconnect anything, and nothing changes in your projects.
- **Soldeck can now do what your account can do.** If your account previously relied on the operator account's roles (for example, you are not Owner and only had Token Creator on `soldeck-operator`), some controls are now disabled with the reason "Your Google account doesn't have `<permission>` in `<project>`." Ask whoever manages access in that project to grant your account the roles you need, then choose **Check my access again**.
- **Safety checks are now confirmations.** Actions that earlier versions blocked (such as deleting a bucket that is part of Soldeck, making changes in a Protected environment, or granting Owner) now ask "Are you sure?" and proceed when you confirm.
- **The `soldeck-operator` service account stays.** Soldeck no longer uses it and never deletes it or its role bindings (IAM permission grants) automatically. It also leaves in place the bindings it once gave your own account: Token Creator on the operator account, and Storage Object Admin on the records bucket.

### Settings to delete

Delete these settings from `.env`, as Soldeck now ignores them:

- `SOLDECK_PRINCIPAL_EMAIL`
- `SOLDECK_RUNTIME_TOKEN`

`pnpm setup:local` no longer writes either setting.

### Remove the old service account

Every project that still has `soldeck-operator` shows a notice with **Remove it for me** and **Dismiss**.

When you choose **Remove it for me**, Soldeck first lists everything it will remove. Then, acting as you, it removes the service account's project role bindings and its bindings on every records bucket Soldeck used for the project. That covers both the project's own bucket and, if the install set `SOLDECK_STATE_BUCKET`, that shared bucket. Finally, it deletes the service account. It touches nothing else in your IAM policies.

If the account was deleted while it still held roles, Google keeps those policy entries as `deleted:serviceAccount:soldeck-operator@PROJECT_ID.iam.gserviceaccount.com?uid=NUMBER`. They grant nobody access. The notice stays visible, and **Remove it for me** cleans up those entries too, even when the account itself is already gone.

To remove the service account by hand, replace `PROJECT_ID` in the commands below. First, list the roles the account holds:

```sh
SA="serviceAccount:soldeck-operator@PROJECT_ID.iam.gserviceaccount.com"
gcloud projects get-iam-policy PROJECT_ID --flatten="bindings[].members" \
  --filter="bindings.members:$SA" --format="value(bindings.role)"
```

Next, remove each project role binding (`--all` also removes conditional bindings for that role):

```sh
for role in $(gcloud projects get-iam-policy PROJECT_ID --flatten="bindings[].members" \
    --filter="bindings.members:$SA" --format="value(bindings.role)"); do
  gcloud projects remove-iam-policy-binding PROJECT_ID --member="$SA" --role="$role" --all
done
```

Remove its bindings on the records bucket, if any exist. You can check them with `gcloud storage buckets get-iam-policy gs://PROJECT_ID-soldeck-state`:

```sh
gcloud storage buckets remove-iam-policy-binding gs://PROJECT_ID-soldeck-state \
  --member="$SA" --role=ROLE
```

If your install used a shared records bucket (`SOLDECK_STATE_BUCKET`), run the same removal command for that bucket.

An entry starting with `deleted:serviceAccount:soldeck-operator@` is what Google leaves behind after an account is deleted. Remove it using the exact member string shown in the policy, wrapped in quotes:

```sh
gcloud storage buckets remove-iam-policy-binding gs://BUCKET --role=ROLE \
  --member='deleted:serviceAccount:soldeck-operator@PROJECT_ID.iam.gserviceaccount.com?uid=NUMBER'
```

For a deleted-account entry on the project itself, use `gcloud projects remove-iam-policy-binding PROJECT_ID` with the same `--member`.

Finally, delete the service account:

```sh
gcloud iam service-accounts delete soldeck-operator@PROJECT_ID.iam.gserviceaccount.com --project=PROJECT_ID
```

Deleting the service account also removes who could act as it, so you do not need a separate Token Creator clean-up. If your records bucket has a different name (because a suffix was added when the plain name was taken), use that name instead.
