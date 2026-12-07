# Upgrading Soldeck

This page is for the person who runs Soldeck on their own machine and wants a newer
version. It takes about five minutes. You back up Soldeck's database, stop Soldeck, get the new code,
install, start, and check that it works. If something goes wrong, you put the old code and the backup
back.

Coming from a version that acted through a service account in each project (every version before
round 17)? Read [upgrading from the service-account model](#upgrading-from-the-service-account-model)
as well.

## What needs a backup, and what does not

Soldeck keeps its own records in one PostgreSQL database (by default the `soldeck` database in the
Docker container that `pnpm setup:local` starts). That database is the only copy of:

- your projects, applications and environments as Soldeck knows them, and the resources you added
  (services, databases, buckets, jobs, secrets) with their settings;
- the history: Activity, deployments, changes, operations, teardowns, audits and drift reviews;
- the install id (see [multiple installs](multiple-installs.md)) and settings such as discovery
  schedules and GitHub App connections.

Back up two more things yourself, once: your `.env` file, and any file it points to (for example the
GitHub App key in `SOLDECK_GITHUB_APP_CREDENTIALS_FILE`).

Everything in your Google Cloud projects stays there and needs no backup from Soldeck: the services,
databases, buckets and other resources themselves, the files Soldeck keeps in each project's
`<project>-soldeck-state` bucket (the record of what it deployed, saved change previews and install
markers), and Cloud SQL's own backups. Upgrading Soldeck does not touch any of it. Soldeck's backup
is not a backup of your Cloud SQL data either: that lives in Cloud SQL.

## Before you start

- Let running work finish. In **Activity**, nothing should be applying, deploying or tearing down.
  Work that is waiting for your approval can stay; see the note on database deletions below.
- Note which version you run now, so you can go back to it: `git rev-parse --short HEAD` (or keep the
  folder of the release you unpacked). `pnpm doctor` shows the database's schema version, for example
  `Database: 127.0.0.1:5439/soldeck, schema version 47 (current)`.

## 1. Back up the database

```sh
pnpm backup
```

It reads the database named in `.env` (`DATABASE_URL`, or the bundled container when it is not set)
and writes a file to `backups/` in the Soldeck folder. It never changes the database. Example output:

```text
Backing up 127.0.0.1:5439/soldeck (the bundled PostgreSQL container)...

Backup written: backups/soldeck-soldeck-20261205-221530.dump
Size: 2.1 MB, took 3.3 s, schema version 47.
Restore it with a Soldeck version that uses schema version 47 (the one you have now), not an older one.
```

followed by the exact commands to restore it (the same ones as in "Restore a backup" below). If it
fails, it says why and exits with an error, for example:

```text
Backup failed: the Soldeck database container is not running.
  Start it with pnpm setup:local (or docker compose up -d --wait), then run pnpm backup again.
```

The other failures it names: Docker is not running or does not answer, and, when `DATABASE_URL`
points at your own PostgreSQL, `pg_dump` is not installed on this machine. A failed run leaves no
file behind that looks like a backup.

`backups/` is ignored by git. Copy the file somewhere safe if the machine itself might fail.

The bundled database is backed up by running `pg_dump` inside its container, so you do not need any
PostgreSQL tools installed. Without `pnpm backup`, the same backup is:

```sh
docker compose exec -T postgres pg_dump --username soldeck --dbname soldeck --format=custom --no-owner > soldeck.dump
```

(In Windows PowerShell 5.1, `>` damages binary output; use `pnpm backup`, or run that line in
Git Bash.) `pnpm backup` does the same, writes the file itself, and checks that it is not empty.

## 2. Stop Soldeck

Press Ctrl-C in the terminal running `pnpm start` and wait until it has exited. If you run
`pnpm dev` and `pnpm worker` separately, stop both. Leave the database container running.

Anything Soldeck records after the backup is not in it, so take the backup and stop Soldeck right
after each other, while nothing is running.

## 3. Get the new version

```sh
git pull
```

Or download the new release and unpack it. If you unpack it into a **new folder**, copy your `.env`
into it and keep the same Docker Compose project name: Compose names the database container and its
data volume after the folder, so a folder with another name would start a new, empty database. Add
`COMPOSE_PROJECT_NAME=<the old folder name>` to `.env` (for example `COMPOSE_PROJECT_NAME=soldeck`),
or give the new folder the old folder's name.

## 4. Install

```sh
pnpm install
pnpm doctor
```

`pnpm doctor` checks Node, pnpm, Docker and the rest against what the new version needs. Before the
first start it reports the database as `schema version 54; this checkout expects 55` with the fix
"Restart the worker or web app (pnpm start); they apply migrations at startup". That is expected.

## 5. Start

```sh
pnpm start
```

The database is upgraded ("migrated") automatically: the worker applies every missing migration as
soon as it starts, before it does anything else, and the web app does the same on the first page
that needs the database. Each step is applied in order, each in its own transaction, and is recorded
in the database, so an interrupted start simply continues next time. It takes a few seconds; on the
databases tested for this guide it took 2 to 4 seconds from schema version 43, 44, 46 or 47.

See the schema version with `pnpm doctor`:

```text
[ ok ] Database: 127.0.0.1:5439/soldeck, schema version 55 (current)
```

or in the web app's health check, `http://127.0.0.1:3000/api/health`:

```json
{ "status": "ready", "schema": { "status": "current", "expectedVersion": 51, "actualVersion": 51 }, ... }
```

Older databases are upgraded the same way: every migration since the first is still in the code
(upgrades were tested from schema versions 29, 43, 44, 46 and 47). Soldeck refuses two databases
instead of changing them: one from a newer version (see "Roll back" below), and one that has tables but was never set up by Soldeck ("This database already
has N tables but was never set up by Soldeck, so Soldeck will not add its own tables to it."), which
usually means `DATABASE_URL` points at the wrong database.

## 6. Check that it works

- `pnpm doctor` ends with no failed checks, and says `Web app: http://127.0.0.1:3000 is ready` and
  `Worker: running (fresh heartbeat)`.
- `/api/health` answers `"status": "ready"` (HTTP 200). Until the worker has reported in, it answers
  `"not_ready"` with `"worker": { "status": "stale" }` (HTTP 503); give it a few seconds.
- The **Projects** page lists your projects, and an environment opens with its resources.
- **Settings → Install** shows the same install id as before (upgrading from a version before schema
  47 creates one now). If instead every page asks "This database was restored or copied. Is this
  install replacing the original?", read "Restoring a backup and take-over" below: a plain upgrade
  never asks this.

## If something goes wrong: roll back

An upgrade changes the database for the new code (new tables, columns and rules). The old code does
not know about them. It would run without the newer safety checks (for example, it would ignore the
backup choice that is now recorded when you delete a database), so **do not run old code on an
upgraded database**. From this version on, Soldeck refuses to run on a database from a newer
version, before changing anything: the worker stops at startup (so `pnpm start` stops too), and the
web app's pages fail, both with this message in the terminal:

> This database was last used by a newer version of Soldeck (database schema version 55; this version
> of Soldeck knows versions up to 55). An older Soldeck cannot run on a newer database. Update this
> copy of Soldeck (git pull, then pnpm install), or restore the backup you took before upgrading and
> run the version that made it. See docs/upgrading.md.

`pnpm doctor` reports the same case as `schema version 55 is newer than this checkout (54)`. Versions
of Soldeck before this one do not check: they start and run on the newer database without warning.

To go back:

1. Stop Soldeck.
2. Go back to the old code: `git checkout <the commit you noted>` (or use the old release folder),
   then `pnpm install`.
3. Restore the backup you took in step 1 (next section).
4. `pnpm start`, then answer the take-over question (next sections).

Anything done in Soldeck since the backup is lost from Soldeck's records. Changes it made in Google
Cloud in that time stay in Google Cloud; Soldeck will see them as drift or as resources it did not
create.

## Restore a backup

Restoring **replaces the whole database** with the backup. Stop Soldeck first. Run these in the
Soldeck folder. They delete the database, create it empty and load the backup into it (all or
nothing). `pnpm backup` prints the same commands with your file name filled in.

Windows PowerShell (it has no `<` redirection, so the file is first copied into the container):

```powershell
$backup = "backups/soldeck-soldeck-20261205-221530.dump"   # your file
docker compose cp $backup postgres:/tmp/restore.dump
docker compose exec -T postgres dropdb --username soldeck --force --if-exists soldeck
docker compose exec -T postgres createdb --username soldeck soldeck
docker compose exec -T postgres pg_restore --username soldeck --dbname soldeck --no-owner --single-transaction /tmp/restore.dump
```

bash (macOS, Linux, and Git Bash on Windows):

```sh
backup=backups/soldeck-soldeck-20261205-221530.dump   # your file
docker compose exec -T postgres dropdb --username soldeck --force --if-exists soldeck
docker compose exec -T postgres createdb --username soldeck soldeck
docker compose exec -T postgres pg_restore --username soldeck --dbname soldeck --no-owner --single-transaction < "$backup"
```

(In Git Bash, do not use the PowerShell lines: Git Bash turns `/tmp/restore.dump` into a Windows
path before Docker sees it, and `pg_restore` then cannot find the file.)

`pg_restore` prints nothing when it succeeds. If it prints an error, nothing was loaded and the
database is empty: do not start Soldeck (it would set up a new, empty install), fix the cause and run
the commands again. Then check the version you restored: `pnpm doctor` shows `schema version 47` (or
whatever `pnpm backup` printed), and that must match the code you run.

Why delete and create the database instead of restoring over it: a restore over the existing database
leaves behind any table the newer version added, and the next upgrade would then fail on it.

If `DATABASE_URL` points at your own PostgreSQL, use the PostgreSQL client tools instead (the same
major version as the server, or newer), with your own host, port, user and database name:

```sh
dropdb --host <host> --port <port> --username <user> --force --if-exists <database>
createdb --host <host> --port <port> --username <user> <database>
pg_restore --host <host> --port <port> --username <user> --dbname <database> --no-owner --single-transaction <backup file>
```

To look at a backup without touching your database, restore it into a database with another name
(for example `createdb ... soldeck_check`, then `pg_restore ... --dbname soldeck_check ...`) and
delete that database afterwards. Do not start Soldeck on it next to your real install (see below).

There is no `pnpm restore` on purpose: a command that overwrites the database should be typed by you,
knowing which database it is.

## Restoring a backup and take-over

Soldeck notices when its database was restored or copied (see
[multiple installs](multiple-installs.md#how-soldeck-detects-a-copied-database)). A restore made as
above always counts: the new database has a new internal id, so at the next start Soldeck takes a new
install id, and Soldeck warns before any work on an environment in the backup ("This environment came
from a copy of another Soldeck install's database") until you answer one question. What to answer
depends on where the backup runs:

- **Restored on the same machine, replacing the database it came from** (a rollback, or recovering
  from a mistake). Answer **Yes, this install replaces the original** in the question at the top of
  the page, or run `pnpm doctor --take-over`. Nothing else is running those environments, so this is
  safe.
- **Restored onto a new machine, which replaces the old one.** First make sure the old machine's
  Soldeck is stopped for good (stop it, or delete its database). Then answer **Yes, this install
  replaces the original**. If Soldeck saw signs in the last 24 hours that another install still works
  on those environments, it asks you to type the previous install id instead of one click; that is
  your reminder to check that the old one really is stopped.
- **Running a restored copy next to the original** (to look at old data, or to test). Answer
  **No, this is a copy**: Soldeck keeps warning before any change to those environments. Do not
  confirm those warnings in the copy, and never take over in a copy while the original is running: two
  installs managing the
  same cloud resources undo each other's work, and a teardown in one destroys what the other runs.
  Give the copy its own `COMPOSE_PROJECT_NAME`, `SOLDECK_DB_PORT` and `SOLDECK_WEB_PORT`. For anything
  more than a look, start a fresh install with an empty database instead.

An ordinary upgrade (`git pull`, `pnpm install`, `pnpm start` on the same database) is not a restore
and never asks.

## Round 16 change: deleting a database now asks for a backup choice

Deleting a Cloud SQL database also deletes all its Cloud SQL backups, unless a final backup is taken
at that moment. From this version, removing a database (or tearing down an environment that has
one) asks you to type the database's name and to choose: keep a final backup (for 1 to 365 days,
30 by default) or delete without a final backup. Soldeck records the choice, and the worker checks it
again right before it deletes anything.

A database removal or teardown that you staged **before** upgrading has no recorded choice. It is
refused, and nothing is deleted. The change or teardown fails with:

> Soldeck will not delete the Cloud SQL instance `<name>` without a confirmed backup choice. Delete
> the database again from Soldeck, type its name and choose whether to keep a final backup.

Do what it says: delete the database again (or request the teardown again) and make the choice. To
avoid this, cancel staged database deletions before you upgrade and delete the databases again
afterwards, with the backup choice. (Approving them before the upgrade deletes them the old way:
no final backup, and Cloud SQL deletes their backups with them.)

## Round 18 change: Google sign-in is the only way in

Soldeck has one way in now: **Sign in with Google**, on the computer it runs on. The operator token
mode, the Google OIDC sign-in mode and the project allowlist are gone. See
[signing in](signing-in.md).

What happens when you upgrade:

- **An install on your own computer** (started with `pnpm start`, no token or OIDC settings) works as
  before. Nothing to do.
- **An install that used operator tokens or Google OIDC sign-in.** The settings are ignored. The
  tokens and the OIDC sign-in open nothing any more, and an `Authorization` header is ignored.
  Soldeck answers only the computer it runs on: a request that arrives through a reverse proxy, a
  public address or another machine's browser is refused (HTTP 403). The Docker Compose packaging
  for a server is removed, and a production build answers every request with HTTP 503. Move the
  install to your own computer: take a backup (`pnpm backup`), restore it there (see
  [restore a backup](#restore-a-backup) and [take-over](#restoring-a-backup-and-take-over)), sign in
  with Google, and start it with `pnpm start`. Your projects and history come with the database.
- **An install that set `SOLDECK_ORG_ALLOWED_PROJECTS`.** The list is ignored. Every project your
  Google account can see can be connected.

Delete these from `.env`. They are ignored now:

- `SOLDECK_AUTH_MODE`, `SOLDECK_OPERATOR_TOKENS`, `SOLDECK_SESSION_SECRET`
- `SOLDECK_OIDC_GOOGLE_CLIENT_ID`, `SOLDECK_OIDC_GOOGLE_CLIENT_SECRET`, `SOLDECK_OIDC_IDENTITIES`,
  `SOLDECK_PUBLIC_ORIGIN`
- `SOLDECK_ORGANIZATION_ID`, `SOLDECK_WEBHOOK_ORGANIZATION_ID`
- `SOLDECK_ORG_ALLOWED_PROJECTS`
- `SOLDECK_WORKER_HEARTBEAT_FILE`

GitHub deploys: `SOLDECK_GITHUB_APP_BASE_URL` must be the address you open Soldeck at on this
computer (`http://127.0.0.1:3000` by default), and the GitHub App's setup and callback URLs must use
the same address. See [GitHub App](github-app.md).

## Round 21 change: each Google account sees only its own projects

After this upgrade Soldeck shows a project only while the signed-in Google account can reach it in Google Cloud. If your install was used with more than one Google account, each account now sees only the projects it can reach; the others are hidden, not deleted, and are back when an account that can reach them signs in. Queued work for a hidden project waits until then.

If a project you expect is missing after the upgrade, check in the Google Cloud console that the account you are signed in as can open it. Soldeck asks Google again within a minute when you open the project's address, and every 15 minutes otherwise.

The upgrade adds five columns to the stored projects (for projects deleted in Google Cloud) and one small table that remembers which projects each account can reach. Nothing existing is rewritten.

## Upgrading from the service-account model

Earlier versions acted in each project as a service account called `soldeck-operator`, which your
login impersonated. From round 17, Soldeck uses your own Google login and nothing more: it acts as
the Google account you sign in with, and can do exactly what that account can do.

What happens when you upgrade:

- **Sign in once.** The first page after the upgrade is **Sign in with Google**. Soldeck uses gcloud's
  application sign-in (`gcloud auth application-default login`), not the `gcloud auth login` the old
  version used, so it may ask you to sign in even though gcloud works in your terminal.
- **Your projects keep working.** Every connected project switches to your identity automatically.
  Nothing to reconnect, and nothing changes in the projects.
- **Soldeck can now do what your account can do.** If your account relied on the operator's roles
  (for example you are not Owner and had only Token Creator on `soldeck-operator`), some controls are
  now turned off with the reason "Your Google account doesn't have `<permission>` in `<project>`." Ask
  whoever manages the project's access to grant your account the roles you need, then choose
  **Check my access again**.
- **Safety checks are now confirmations.** Actions that earlier versions refused (deleting a bucket
  that is part of Soldeck, changes in a Protected Environment, granting Owner, and others) now ask
  "Are you sure?" and go ahead when you confirm.
- **The `soldeck-operator` service account stays.** Soldeck no longer uses it, and never deletes it
  or its role bindings on its own. It also leaves the bindings it once gave your own account in place
  (Token Creator on the operator account, and Storage Object Admin on the records bucket).

### Settings to delete

Delete these from `.env`. They are ignored now:

- `SOLDECK_PRINCIPAL_EMAIL`
- `SOLDECK_RUNTIME_TOKEN`

`pnpm setup:local` no longer writes either of them.

### Remove the old service account

Each project that still has `soldeck-operator` shows a note saying so, with **Remove it for me** and
**Dismiss**. **Remove it for me** first lists exactly what it will remove, then, as you, removes the
account's project role bindings and its bindings on every records bucket Soldeck used for the
project (the project's own bucket and, if the install set `SOLDECK_STATE_BUCKET`, that shared
bucket), and deletes the service account. It touches nothing else in the policies.

If the account was deleted while it still had roles, Google keeps those entries in the policy as
`deleted:serviceAccount:soldeck-operator@PROJECT_ID.iam.gserviceaccount.com?uid=NUMBER`. They give
nobody access. The note stays, and **Remove it for me** removes them too, also when the account
itself is already gone.

To do it by hand, replace `PROJECT_ID`. List the roles the account holds:

```sh
SA="serviceAccount:soldeck-operator@PROJECT_ID.iam.gserviceaccount.com"
gcloud projects get-iam-policy PROJECT_ID --flatten="bindings[].members" \
  --filter="bindings.members:$SA" --format="value(bindings.role)"
```

Remove each project role binding (`--all` also removes conditional bindings of that role):

```sh
for role in $(gcloud projects get-iam-policy PROJECT_ID --flatten="bindings[].members" \
    --filter="bindings.members:$SA" --format="value(bindings.role)"); do
  gcloud projects remove-iam-policy-binding PROJECT_ID --member="$SA" --role="$role" --all
done
```

Remove its bindings on the records bucket, if it has any (check with
`gcloud storage buckets get-iam-policy gs://PROJECT_ID-soldeck-state`):

```sh
gcloud storage buckets remove-iam-policy-binding gs://PROJECT_ID-soldeck-state \
  --member="$SA" --role=ROLE
```

If the install used a shared records bucket (`SOLDECK_STATE_BUCKET`), do the same for that bucket.

An entry that starts with `deleted:serviceAccount:soldeck-operator@` is what Google keeps after the
account is deleted. Remove it with the member exactly as the policy shows it, in quotes:

```sh
gcloud storage buckets remove-iam-policy-binding gs://BUCKET --role=ROLE \n  --member='deleted:serviceAccount:soldeck-operator@PROJECT_ID.iam.gserviceaccount.com?uid=NUMBER'
```

Use `gcloud projects remove-iam-policy-binding PROJECT_ID` with the same `--member` for such an entry
on the project.

Then delete the service account:

```sh
gcloud iam service-accounts delete soldeck-operator@PROJECT_ID.iam.gserviceaccount.com --project=PROJECT_ID
```

Deleting the account also removes who could act as it, so no separate Token Creator clean-up is
needed. If your records bucket has a different name (a suffix was added because the plain name was
taken), use that name.
