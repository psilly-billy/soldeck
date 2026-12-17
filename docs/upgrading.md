# Upgrade Soldeck to a newer version

Update Soldeck from **Settings → Updates** in the app when you run it with `pnpm start`, or follow the manual steps below to update by hand or go back if something goes wrong. Either path takes about five minutes.

Soldeck notifies you in the sidebar and under **Settings → Updates** when a new release is available; update to tagged releases (such as `v0.1.0-alpha.2`) rather than tracking `main`.

> **In short**
> - **From the app:** open **Settings → Updates**, click **Update to <version>**, and confirm. Soldeck waits for running Google Cloud work, stops, backs up its database, installs the signed release, and restarts itself.
> - **By hand:** back up with `pnpm backup`, stop Soldeck, check out the release tag (`git fetch --tags`, `git merge --ff-only vX`), run `pnpm install --frozen-lockfile`, `pnpm setup:local` and `pnpm doctor`, then run `pnpm start`.
> - To go back after a database upgrade, stop Soldeck, return to the old code, restore the backup, and answer the take-over question.
> - Upgrading never changes the resources or data in your Google Cloud projects.

Coming from a version that acted through a `soldeck-operator` service account, also read [Upgrading from the service-account model](#upgrading-from-the-service-account-model). What changed in each version, with any upgrade notes, is in the [changelog](../CHANGELOG.md) from 0.1.0-alpha.1 on; changes from before the first alpha are in the [pre-release changelog](history/pre-release-changelog.md).

## Update from the app

If your copy of Soldeck is a clean git clone of the official repository started with `pnpm start`, you can update directly from **Settings → Updates**.

Versions before 0.1.0-alpha.2 have no Update button and no update notice: update to 0.1.0-alpha.2 [by hand](#update-by-hand) once; later releases can be installed from the app.

When a newer release is available, an **Update available** chip appears at the bottom of the sidebar and links straight to **Settings → Updates**:

![The Soldeck sidebar showing the Update available chip above System health](images/update-notice.png)

### How it works

**Settings → Updates** shows your current version, what changed in the new release, and the button to install it:

![The Updates section of Settings showing the installed version, the newer release with its release notes, Check now, and the Update button](images/update-settings.png)

1. Open **Settings → Updates** (or click the **Update available** chip in the sidebar).
2. Read the release notes, click **Update to <version>**, and confirm in the dialog.
3. Soldeck checks the release tag and its signature, and downloads the new version's packages while it keeps running, so it is stopped for less time (if that download fails, the update goes on and the install in step 5 downloads them). It then waits for any running Google Cloud change to finish. It looks once more right before it stops: if a change started meanwhile, it waits again.
4. Soldeck stops its web app and worker the way Ctrl-C does (the worker finishes what it is doing), then backs up its local database into `backups/`. This backup is always taken, even with `SOLDECK_AUTO_BACKUP=off`, and the new version counts it as its backup before the schema upgrade. If it fails, the update does not start and Soldeck starts again on your current version.
5. Soldeck switches to the new release, runs `pnpm install --frozen-lockfile`, builds the new web app, starts it, and checks that it comes up healthy.

You can click **Cancel** while Soldeck is preparing the release or waiting for a running Google Cloud change to finish. Once Soldeck starts stopping, it finishes the update without interruption.

Keep the terminal where `pnpm start` runs open until the update is done. Running `pnpm start` in a second terminal while an update runs changes nothing: it says `An update is running in another terminal` and ends.

When the new version does not answer within 10 minutes, Soldeck goes back to the previous version only if the new one had no database upgrade to make. If it may be upgrading the database, Soldeck leaves it running and says so, because stopping an upgrade halfway is worse than waiting; press Ctrl-C to stop it yourself.

### What you see

- While the update is starting, the sidebar chip changes to **Updating…** and **Settings → Updates** lists each step live, including any Google Cloud work Soldeck is waiting for.
- Once Soldeck stops to install and restart (usually one to three minutes), opening or refreshing any Soldeck page shows a **Soldeck is updating** status page on the same local port. It polls for progress automatically.
- When the new version is ready, the page shows **Soldeck is back, on version <version>** and returns to **Settings → Updates**, where an **Updated to <version>** banner confirms the upgrade.
- Your Google Cloud resources are never touched during an update.

While Soldeck is stopped to install the new version, any Soldeck tab in your browser shows this progress page until Soldeck is ready again:

![The Soldeck is updating page showing the version change, the current step Installing the new version, and the list of update steps](images/update-maintenance.png)

### What happens if an update fails

Soldeck keeps a full log of every in-app update in `.local/logs/update.log`. What happens depends on how far the update got:

- **Before Soldeck stops (`failed_before_stop`):** nothing changed. Soldeck keeps running on your current version and explains why the update did not start.
- **Before the database schema changes (`rolled_back`):** if switching versions, installing packages, building, or starting fails before any database migration runs, Soldeck automatically returns to your previous version, restores its dependencies and build, restarts, and shows **The update did not finish; Soldeck is back on <version>**.
- **After the database schema changes (`failed_after_migration`):** older code cannot run on a newer schema, so Soldeck does not restore the database automatically. It shows the backup file taken before the update and the exact commands to restore it; see [If something goes wrong: roll back](#if-something-goes-wrong-roll-back).
- **If automatic rollback fails (`needs_manual_repair`):** Soldeck shows the exact terminal commands to return your folder to a working state. It also stops there, without touching git, when something else moved the folder to another commit during the update.

If an update stops before the database changes, Soldeck returns to your previous version on its own and shows what happened along with the backup it took:

![The update status page after a failed update rolled back, showing Soldeck is back on the previous version, the reason it stopped, the database backup file, and a link to Settings → Updates](images/update-rolled-back.png)

After `failed_after_migration` or `needs_manual_repair`, every `pnpm start` prints the repair steps again until Soldeck starts and answers ready.

More troubleshooting details are in [A failed in-app update](fix-starting.md#a-failed-in-app-update).

### When the Update button is unavailable

When Soldeck cannot update a copy in place, the **Update** button is disabled and shows the reason. Use [Update by hand](#update-by-hand) instead in these cases:

- **Not started with `pnpm start`:** Soldeck is running under `pnpm dev`, `pnpm worker` on its own, or a second `pnpm start` instance.
- **Files changed in the Soldeck folder:** tracked files have uncommitted edits. Commit, stash, or discard them first, or update by hand.
- **A branch with changes not in a release:** your current commit is not an ancestor of the target release tag (for example, local commits on a branch).
- **A fork or mirror:** the git `origin` remote is not `github.com/psilly-billy/soldeck`. Bring the new release into your repository or update by hand.
- **A downloaded source archive:** the folder has no `.git` directory, so Soldeck cannot fetch signed release tags. Download the new release and follow the manual steps.
- **A release that asks for a manual upgrade:** a release can declare that older versions must upgrade by hand (for example, when manual migration steps are required).

## Update by hand

The diagram shows the six manual steps and the way back.

```mermaid
flowchart TD
  backup["1. pnpm backup"] --> stop["2. Stop Soldeck (Ctrl+C)"]
  stop --> pull["3. git fetch --tags<br/>git merge --ff-only vX"]
  pull --> install["4. pnpm install --frozen-lockfile<br/>pnpm setup:local, pnpm doctor"]
  install --> start["5. pnpm start<br/>(backs up, then upgrades the schema)"]
  start --> works{"6. Does it work?"}
  works -->|"Yes"| done["Done"]
  works -->|"No"| old["Stop, return to the old code,<br/>pnpm install --frozen-lockfile"]
  old --> restore["Restore the backup from step 1"]
  restore --> takeover["pnpm start, answer<br/>the take-over question"]
```

### Before you start

- **Know what needs a backup.** Soldeck's own PostgreSQL database is the only copy of your projects, environments, settings and history; see [Backup and restore](backup-and-restore.md#what-the-local-database-holds). Back up your `.env` file and any file it points to (for example the GitHub App key in `SOLDECK_GITHUB_APP_CREDENTIALS_FILE`) once, yourself. Your Google Cloud resources, the records bucket in each project and Cloud SQL's own backups stay in Google Cloud and need no backup from Soldeck.
- **Wait for running work to finish.** In **Activity**, nothing should be applying, deploying or tearing down. Work waiting for your approval can stay.
- **Note your current version**, so you can go back to it: run `git rev-parse --short HEAD`, or keep the folder of the release you unpacked.
- **Note your schema version** (the version of Soldeck's database layout): `pnpm doctor` prints, for example, `Database: 127.0.0.1:5439/soldeck, schema version 62 (current)`.

### 1. Back up the database

```sh
pnpm backup
```

It reads the database and never changes it, writes a file to `backups/` in the Soldeck folder, and ends with the commands to restore that file. Example output:

```text
Backing up 127.0.0.1:5439/soldeck (the bundled PostgreSQL container)...

Backup written: backups/soldeck-soldeck-20261205-221530-install-1a2b3c4d.dump
Size: 2.1 MB, took 3.3 s, schema version 62.
Restore it with a Soldeck version that uses schema version 62 (the one you have now), not an older one.
```

`pnpm start` also backs the database up by itself before it upgrades the schema (step 5). This one is still worth having: it is taken by the version you have now, while nothing runs, and Soldeck never deletes it. Copy it somewhere safe if your computer itself might fail. If the backup fails, it says why; see [Take a backup](backup-and-restore.md#take-a-backup).

### 2. Stop Soldeck

Press Ctrl-C in the terminal running `pnpm start` and wait until it exits. If you run `pnpm dev` and `pnpm worker` separately, stop both. Leave the database container running.

The backup does not include anything Soldeck records after you take it, so back up and stop right after each other. An older worker left running would not know the new version's rules.

### 3. Get the new version

```sh
git fetch --tags
git merge --ff-only v0.1.0-alpha.2   # stays on your branch (usually main)
```

Replace `v0.1.0-alpha.2` with the release you are updating to (see the [releases page](https://github.com/psilly-billy/soldeck/releases)). `git checkout v0.1.0-alpha.2` also works; it leaves you on a "detached HEAD", which Soldeck handles. Do not use `git pull`: it takes you to the newest code on `main`, which may not be released yet.

To check that the release is signed, run `git -c gpg.ssh.allowedSignersFile=.github/allowed_signers verify-tag v0.1.0-alpha.2`; it prints `Good "git" signature for soldeck-release@users.noreply.github.com`. (Updating from the app checks this against the keys of the version you already run, which is stronger.)

- If `git merge` stops with `The following untracked working tree files would be overwritten by merge` and names `infra/opentofu/serverless-core/.terraform.lock.hcl` or `infra/opentofu/adopted-service/.terraform.lock.hcl`, delete those files and run `git merge` again. They exist only if you once ran `tofu init` in those folders yourself; the repository now carries its own copy.
- You can also download the new release and unpack it. If you unpack it into a **new folder**, copy your `.env` file into it and keep the same Docker Compose project name: Compose names the database container and its data volume after the folder, so a folder with another name starts a new, empty database. Add `COMPOSE_PROJECT_NAME=<the old folder name>` to `.env` (for example `COMPOSE_PROJECT_NAME=soldeck`), or give the new folder the old folder's name.

### 4. Install

```sh
pnpm install --frozen-lockfile
pnpm setup:local
pnpm doctor
```

- `--frozen-lockfile` installs exactly the versions in `pnpm-lock.yaml` and stops if the file does not match `package.json`.
- Run `pnpm setup:local` with Soldeck stopped. It downloads the pinned PostgreSQL image if Docker does not have it yet and recreates the database container when it ran another image; the data stays in its Docker volume. On an install from before each database had its own password, it gives the database a random one, keeps it in `.env` (`SOLDECK_DB_PASSWORD`) and keeps all your data. If anything fails, it puts everything back as it was.
- `pnpm doctor` checks Node, pnpm, Docker and the rest against what the new version needs. When the new version changes the schema, it reports, for example, `schema version 62; this checkout expects 63`, with the fix "Restart the worker or web app (pnpm start); they apply migrations at startup, and pnpm start backs the database up first (backups/)". That is expected.

### 5. Start

```sh
pnpm start
```

1. **It builds.** The web app was built from the old files, so `pnpm start` builds it again first: `Soldeck's files changed since it was last built … building it again` (or `Building Soldeck for its first start`), a line every 30 seconds, then `Built in … s`. If the build fails, Soldeck does not start and names the log, `.local/logs/web-build.log`. The usual cause is a skipped `pnpm install`. A `pnpm start` that has to build refuses while another `pnpm start` of the same folder still runs, and names that process.
2. **It backs up.** When the schema will change, it prints, for example, `Backing up the database before upgrading its schema from version 62 to 63...` and then the file it wrote. If that backup fails, Soldeck does not start and does not change the database; it says why and how to start once without the backup (`SOLDECK_SKIP_BACKUP=1`). See [Before a schema upgrade](backup-and-restore.md#before-a-schema-upgrade). If the database cannot be read at all, it stops with, for example, `Soldeck did not start: the database could not be read (connection refused).`: start the database (`pnpm setup:local`) and try again.
3. **It upgrades the schema.** The worker applies every missing migration (database update step) as soon as it starts, before anything else; the web app does the same on the first page that needs the database. Each step runs in its own transaction and is recorded, so an interrupted start continues where it left off. It takes a few seconds. Every migration since the first is still in the code, so older databases upgrade the same way.

Soldeck refuses two kinds of database instead of changing them: one from a newer version of Soldeck (see [roll back](#if-something-goes-wrong-roll-back)), and one that already has tables but was never set up by Soldeck ("This database already has N tables but was never set up by Soldeck, so Soldeck will not add its own tables to it."), which usually means `DATABASE_URL` points at the wrong database.

### 6. Check that it works

- `pnpm doctor` finishes with no failed checks. It prints `[ ok ] Database: 127.0.0.1:5439/soldeck, schema version 63 (current)`, `Web app: http://127.0.0.1:3000 is ready` (or the port in `SOLDECK_WEB_PORT`) and `Worker: running (fresh heartbeat)`.
- The **Projects** page lists your projects, and each environment opens with its resources.
- **Settings → Install** shows the same install id as before. A plain upgrade never asks "This database was restored or copied. Is this install replacing the original?".
- Optional: the health endpoint answers `"status": "ready"` (HTTP 200). Until the worker reports in, it answers `"not_ready"` with `"worker": { "status": "stale" }` (HTTP 503); wait a few seconds. From a terminal:

  ```sh
  curl -H "Cookie: $(pnpm --silent access-link --cookie)" http://127.0.0.1:3000/api/health   # or your SOLDECK_WEB_PORT
  ```

  ```json
  { "status": "ready", "schema": { "status": "current", "expectedVersion": 63, "actualVersion": 63 }, ... }
  ```

## If something goes wrong: roll back

An upgrade adds tables, columns and rules to the database. Older code does not know them and would run without newer safety checks, so **do not run old code on an upgraded database**. Soldeck checks this itself: an older version stops at startup with

> This database was last used by a newer version of Soldeck (database schema version 63; this version
> of Soldeck knows versions up to 62). An older Soldeck cannot run on a newer database. Update this
> copy of Soldeck to the latest release (docs/upgrading.md), or restore the backup you took before upgrading and
> run the version that made it. See docs/upgrading.md.

and `pnpm doctor` reports `schema version 63 is newer than this checkout (62)`. Versions from before this check do not warn.

To roll back:

1. Stop Soldeck.
2. Switch back to the old code with `git checkout <the commit you noted>` (or return to the old release folder), then run `pnpm install --frozen-lockfile`.
3. Restore the backup you took in step 1, or the automatic one named `...-before-upgrade-v<N>-...dump`, where N is the schema version of the code you went back to. The commands are in [Restore a backup](backup-and-restore.md#restore-a-backup).
4. Run `pnpm start` and answer the take-over question: **Yes, this install replaces the original**. See [After a restore or copy: one question](copied-database.md#after-a-restore-or-copy-one-question).

Anything done in Soldeck after the backup is lost from Soldeck's records. Changes made in Google Cloud meanwhile stay there; Soldeck sees them as changes made outside Soldeck, or stops changing that environment until you decide (see [After a restore or copy](copied-database.md#when-soldeck-stops-changing-an-environment-until-you-decide)).

## Upgrading from an older version

Most upgrades need only the six steps. These older changes need one step of their own.

### Settings to delete

Soldeck ignores these settings now, and `pnpm start` and `pnpm doctor` warn while one is still set. Delete them from `.env`:

| Setting | Ignored since |
|---|---|
| `SOLDECK_AUTH_MODE`, `SOLDECK_OPERATOR_TOKENS`, `SOLDECK_SESSION_SECRET` | Google sign-in became the only way in |
| `SOLDECK_OIDC_GOOGLE_CLIENT_ID`, `SOLDECK_OIDC_GOOGLE_CLIENT_SECRET`, `SOLDECK_OIDC_IDENTITIES`, `SOLDECK_PUBLIC_ORIGIN` | Google sign-in became the only way in |
| `SOLDECK_ORGANIZATION_ID`, `SOLDECK_WEBHOOK_ORGANIZATION_ID`, `SOLDECK_ORG_ALLOWED_PROJECTS`, `SOLDECK_WORKER_HEARTBEAT_FILE` | Google sign-in became the only way in |
| `SOLDECK_PRINCIPAL_EMAIL`, `SOLDECK_RUNTIME_TOKEN` | Soldeck acts as your own Google login |
| `SOLDECK_ALLOWED_DEV_ORIGINS` | `pnpm start` serves a production build |
| `SOLDECK_GITHUB_WEBHOOK_SECRET` | The webhook secret is read from Secret Manager (`SOLDECK_GITHUB_WEBHOOK_SECRET_VERSION`), never from `.env` |

`pnpm start` also no longer reads `apps/web/.env.development` or `apps/web/.env.development.local`, and says so when either holds a setting: move it to `.env`.

### Google sign-in is the only way in

An install that used operator tokens or Google OIDC sign-in, or ran on a server: Soldeck now answers only the computer it runs on, and the Docker Compose packaging for servers is gone. Started any other way than `pnpm start` or `pnpm dev`, the web app answers every request with HTTP 503. Move the install to your own computer: back up the database (`pnpm backup`), restore it there ([Restore a backup](backup-and-restore.md#restore-a-backup)), answer the take-over question, sign in with Google and start it with `pnpm start`. Your projects and history move with the database.

For GitHub deploys, `SOLDECK_GITHUB_APP_BASE_URL` must match the address you open Soldeck at on this computer (`http://127.0.0.1:3000` by default), and the GitHub App's setup and callback URLs must use it too. See [GitHub App](github-app.md).

### Staged database deletions

A database removal or teardown that you staged **before** Soldeck asked for a backup choice has no recorded choice. Soldeck refuses it and deletes nothing, with:

> Soldeck will not delete the Cloud SQL instance `<name>` without a confirmed backup choice. Delete
> the database again from Soldeck, type its name and choose whether to keep a final backup.

Delete the database again (or request the teardown again) and choose whether to keep a final backup. To avoid the error, cancel staged database deletions before you upgrade and delete the databases again afterwards. Approving them before the upgrade deletes them the old way: no final backup is taken, and Cloud SQL deletes their backups with them.

### Upgrading from the service-account model

Earlier versions acted in each project through a service account called `soldeck-operator`, which your login impersonated. Soldeck now acts as the Google account you sign in with and can do only what that account can do.

- **Sign in once.** The first page after the upgrade is **Sign in with Google**. Soldeck uses gcloud's application sign-in (`gcloud auth application-default login`), not the `gcloud auth login` that older versions used, so it may ask even if gcloud already works in your terminal.
- **Your projects keep working.** Every connected project switches to your identity. Nothing to reconnect, and nothing changes in your projects.
- **Soldeck can now do what your account can do.** If you relied on the operator account's roles, some controls are turned off with "Your Google account doesn't have `<permission>` in `<project>`." Ask whoever manages access to grant your account the roles you need, then choose **Check my access again**.
- **Safety checks are now confirmations.** Actions that earlier versions blocked (such as deleting a bucket that is part of Soldeck, making changes in a Protected environment, or granting Owner) now ask "Are you sure?".
- **The `soldeck-operator` service account stays.** Soldeck never deletes it or its role bindings (IAM permission grants) by itself. It also leaves the bindings it once gave your own account: Token Creator on the operator account, and Storage Object Admin on the records bucket.

#### Remove the old service account

Every project that still has `soldeck-operator` shows a notice with **Remove it for me** and **Dismiss**.

**Remove it for me** first lists everything it will remove. Then, acting as you, it removes the account's project role bindings and its bindings on every records bucket Soldeck used for the project (the project's own, and the shared `SOLDECK_STATE_BUCKET` if the install set one), and deletes the account. It touches nothing else in your IAM policies. If the account was already deleted while it held roles, Google keeps entries like `deleted:serviceAccount:soldeck-operator@PROJECT_ID.iam.gserviceaccount.com?uid=NUMBER`. They grant nobody access; the notice stays, and **Remove it for me** cleans them up too.

To do it by hand, replace `PROJECT_ID` and run:

1. List the roles the account holds:

   ```sh
   SA="serviceAccount:soldeck-operator@PROJECT_ID.iam.gserviceaccount.com"
   gcloud projects get-iam-policy PROJECT_ID --flatten="bindings[].members" \
     --filter="bindings.members:$SA" --format="value(bindings.role)"
   ```

2. Remove each project role binding (`--all` also removes conditional bindings for that role):

   ```sh
   for role in $(gcloud projects get-iam-policy PROJECT_ID --flatten="bindings[].members" \
       --filter="bindings.members:$SA" --format="value(bindings.role)"); do
     gcloud projects remove-iam-policy-binding PROJECT_ID --member="$SA" --role="$role" --all
   done
   ```

3. Remove its bindings on the records bucket, if any (check with `gcloud storage buckets get-iam-policy gs://PROJECT_ID-soldeck-state`), and on a shared `SOLDECK_STATE_BUCKET` if your install used one. If your records bucket has another name (a suffix was added when the plain name was taken), use that name:

   ```sh
   gcloud storage buckets remove-iam-policy-binding gs://PROJECT_ID-soldeck-state \
     --member="$SA" --role=ROLE
   ```

4. Remove any `deleted:serviceAccount:soldeck-operator@` entry with the exact member string from the policy, in quotes (on the project, use `gcloud projects remove-iam-policy-binding PROJECT_ID` with the same `--member`):

   ```sh
   gcloud storage buckets remove-iam-policy-binding gs://BUCKET --role=ROLE \
     --member='deleted:serviceAccount:soldeck-operator@PROJECT_ID.iam.gserviceaccount.com?uid=NUMBER'
   ```

5. Delete the service account. This also removes who could act as it, so no separate Token Creator clean-up is needed:

   ```sh
   gcloud iam service-accounts delete soldeck-operator@PROJECT_ID.iam.gserviceaccount.com --project=PROJECT_ID
   ```

## Related pages

- [Backup and restore](backup-and-restore.md): taking, finding and restoring backups.
- [Multiple installs](multiple-installs.md): the take-over question after a restore.
- [Fix problems starting Soldeck](fix-starting.md): when `pnpm start` or `pnpm doctor` reports a problem.
- [Changelog](../CHANGELOG.md): what changed in each version from 0.1.0-alpha.1 on, with notes for upgrades. Changes from before the first alpha: [pre-release changelog](history/pre-release-changelog.md).
