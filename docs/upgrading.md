# Upgrade Soldeck to a newer version

Update Soldeck from **Soldeck settings → Updates** in the app when you run it with `pnpm start`, or follow the manual steps below to update by hand or go back if something goes wrong. Either path takes about five minutes.

Soldeck notifies you in the sidebar and under **Soldeck settings → Updates** when a new release is available; update to tagged releases (such as `v0.1.0-alpha.7`) rather than tracking `main`.

> **In short**
> - **From the app:** open **Soldeck settings → Updates**, click **Update to <version>**, and confirm. Soldeck waits for running Google Cloud work, stops, backs up its database, installs the signed release, and restarts itself.
> - **By hand:** back up with `pnpm backup`, stop Soldeck, check out the release tag (`git fetch --tags`, `git merge --ff-only vX`), run `pnpm install --frozen-lockfile`, `pnpm setup:local` and `pnpm doctor`, then run `pnpm start`.
> - To go back after a database upgrade, stop Soldeck, return to the old code, restore the backup, start Soldeck, and answer the take-over question it shows in the browser.
> - Upgrading never changes the resources or data in your Google Cloud projects.

What changed in each version, with any upgrade notes, is in the [changelog](../CHANGELOG.md) from 0.1.0-alpha.1 on; changes from before the first alpha are in the [pre-release changelog](history/pre-release-changelog.md).

## Update from the app

If your copy of Soldeck is a clean git clone of the official repository started with `pnpm start`, you can update directly from **Soldeck settings → Updates**.

Versions before 0.1.0-alpha.2 have no Update button and no update notice: update to 0.1.0-alpha.2 [by hand](#update-by-hand) once; later releases can be installed from the app.

When a newer release is available, an **Update available** chip appears at the bottom of the sidebar and links straight to **Soldeck settings → Updates**:

![The Soldeck sidebar showing the Update available chip above System health](images/update-notice.png)

### How it works

**Soldeck settings → Updates** shows your current version, what changed in the new release, and the button to install it:

![The Updates section of Soldeck settings showing the installed version, the newer release with its release notes, Check now, and the Update button](images/update-settings.png)

1. Open **Soldeck settings → Updates** (or click the **Update available** chip in the sidebar).
2. Read the release notes, click **Update to <version>**, and confirm in the dialog.
3. Soldeck checks the release tag and its signature, and downloads the new version's packages while it keeps running, so it is stopped for less time (if that download fails, the update goes on and the install in step 5 downloads them). It then waits for any running Google Cloud change to finish. It looks once more right before it stops: if a change started meanwhile, it waits again.
4. Soldeck stops its web app and worker the way Ctrl-C does (the worker finishes what it is doing), then backs up its local database into `backups/`. This backup is always taken, even with `SOLDECK_AUTO_BACKUP=off`, and the new version counts it as its backup before the schema upgrade. If it fails, the update does not start and Soldeck starts again on your current version.
5. Soldeck switches to the new release, runs `pnpm install --frozen-lockfile`, builds the new web app, starts it, and checks that it comes up healthy.

You can click **Cancel** while Soldeck is preparing the release or waiting for a running Google Cloud change to finish. Once Soldeck starts stopping, it finishes the update without interruption.

Keep the terminal where `pnpm start` runs open until the update is done. Running `pnpm start` in a second terminal while an update runs changes nothing: it says `An update is running in another terminal` and ends.

When the new version does not answer within 10 minutes, Soldeck goes back to the previous version only if the new one had no database upgrade to make. If it may be upgrading the database, Soldeck leaves it running and says so, because stopping an upgrade halfway is worse than waiting; press Ctrl-C to stop it yourself.

### What you see

- While the update is starting, the sidebar chip changes to **Updating…** and **Soldeck settings → Updates** lists each step live, including any Google Cloud work Soldeck is waiting for.
- Once Soldeck stops to install and restart (usually one to three minutes), opening or refreshing any Soldeck page shows a **Soldeck is updating** status page on the same local port. It polls for progress automatically. For a few seconds, while one part hands the port to the other, the browser may say it cannot connect. Refresh the page.
- When the new version is ready, the page shows **Soldeck is back, on version <version>** and returns to **Soldeck settings → Updates**, where an **Updated to <version>** banner confirms the upgrade.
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

![The update status page after a failed update rolled back, showing Soldeck is back on the previous version, the reason it stopped, the database backup file, and a link to Soldeck settings → Updates](images/update-rolled-back.png)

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
  old --> restore["Restore the backup from step 1<br/>(only if the schema changed)"]
  restore --> takeover["pnpm start, then answer the<br/>take-over question in the browser"]
```

### Before you start

- **Know what needs a backup.** Soldeck's own PostgreSQL database is the only copy of your projects, environments, settings and history; see [Backup and restore](backup-and-restore.md#what-the-local-database-holds). Back up your `.env` file and any file it points to (for example the GitHub App key in `SOLDECK_GITHUB_APP_CREDENTIALS_FILE`) once, yourself. Your Google Cloud resources, the records bucket in each project and Cloud SQL's own backups stay in Google Cloud and need no backup from Soldeck.
- **Wait for running work to finish.** In **Activity**, nothing should be applying, deploying or tearing down. Work waiting for your approval can stay.
- **Note your current version**, so you can go back to it: run `git rev-parse --short HEAD`, or keep the folder of the release you unpacked.
- **Note your schema version** (the version of Soldeck's database layout): `pnpm doctor` prints, for example, `Database: 127.0.0.1:5439/soldeck, schema version 64 (current)`.

### 1. Back up the database

```sh
pnpm backup
```

It reads the database and never changes it, writes a file to `backups/` in the Soldeck folder, and ends with the commands to restore that file. Example output:

```text
Backing up 127.0.0.1:5439/soldeck (the bundled PostgreSQL container)...

Backup written: backups/soldeck-soldeck-20261205-221530-install-1a2b3c4d.dump
Size: 2.1 MB, took 3.3 s, schema version 64.
Restore it with a Soldeck version that uses schema version 64 (the one you have now), not an older one.
```

`pnpm start` also backs the database up by itself before it upgrades the schema (step 5). This one is still worth having: it is taken by the version you have now, while nothing runs, and Soldeck never deletes it. Copy it somewhere safe if your computer itself might fail. If the backup fails, it says why; see [Take a backup](backup-and-restore.md#take-a-backup).

### 2. Stop Soldeck

Press Ctrl-C in the terminal running `pnpm start` and wait until it exits. If you run `pnpm dev` and `pnpm worker` separately, stop both. Leave the database container running.

The backup does not include anything Soldeck records after you take it, so back up and stop right after each other. An older worker left running would not know the new version's rules.

### 3. Get the new version

```sh
git fetch --tags
git -c gpg.ssh.allowedSignersFile=.github/allowed_signers verify-tag v0.1.0-alpha.7
git -c gpg.ssh.allowedSignersFile=.github/allowed_signers merge --ff-only v0.1.0-alpha.7
```

Replace `v0.1.0-alpha.7` with the release you are updating to (see the [releases page](https://github.com/psilly-billy/soldeck/releases)). On a branch such as `main`, the merge moves that branch to the release. If you installed from a tag, there is no branch: after the merge, `git status` says `HEAD detached from v…` with the tag you started from. That is fine; Soldeck handles it. `git checkout v0.1.0-alpha.7` also works; `git status` then says `HEAD detached at v0.1.0-alpha.7`. Do not use `git pull`: it takes you to the newest code on `main`, which may not be released yet.

The first command checks that the release is signed; it prints `Good "git" signature for soldeck-release@users.noreply.github.com`. If it prints anything else, stop and do not merge. A plain `git merge --ff-only` without the `-c` setting still works, but git then prints `error: gpg.ssh.allowedSignersFile needs to be configured` because it cannot check the signature by itself. (Updating from the app checks this against the keys of the version you already run, which is stronger.)

- You can also download the new release and unpack it. If you unpack it into a **new folder**, copy your `.env` file into it and keep the same Docker Compose project name: Compose names the database container and its data volume after the folder, so a folder with another name starts a new, empty database. Add `COMPOSE_PROJECT_NAME=<the old folder name>` to `.env` (for example `COMPOSE_PROJECT_NAME=soldeck`), or give the new folder the old folder's name.

### 4. Install

```sh
pnpm install --frozen-lockfile
pnpm setup:local
pnpm doctor
```

- `--frozen-lockfile` installs exactly the versions in `pnpm-lock.yaml` and stops if the file does not match `package.json`.
- Run `pnpm setup:local` with Soldeck stopped. It downloads the pinned PostgreSQL image if Docker does not have it yet and recreates the database container when it ran another image or when the new version changed the container's settings (it prints `Recreate`); the data stays in its Docker volume.
- `pnpm doctor` checks Node, pnpm, Docker and the rest against what the new version needs. When the new version changes the schema, it reports, for example, `schema version 64; this checkout expects 65`, with the fix "Restart the worker or web app (pnpm start); they apply migrations at startup, and pnpm start backs the database up first (backups/)". That is expected.

### 5. Start

```sh
pnpm start
```

1. **It backs up.** When the schema will change, it first prints, for example, `Backing up the database before upgrading its schema from version 64 to 65...` and then the file it wrote. If that backup fails, Soldeck does not start and does not change the database; it says why and how to start once without the backup (`SOLDECK_SKIP_BACKUP=1`). See [Before a schema upgrade](backup-and-restore.md#before-a-schema-upgrade). If the database cannot be read at all, it stops with, for example, `Soldeck did not start: the database could not be read (connection refused).`: start the database (`pnpm setup:local`) and try again.
2. **It builds.** The web app was built from the old files, so `pnpm start` builds it again: `Soldeck's files changed since it was last built … building it again` (in a new folder, `Building Soldeck for its first start`), a line every 30 seconds, then `Built in … s`. If the build fails, Soldeck does not start and names the log, `.local/logs/web-build.log`. The usual cause is a skipped `pnpm install`. A `pnpm start` that has to build refuses while another `pnpm start` of the same folder still runs, and names that process.
3. **It upgrades the schema.** The worker applies every missing migration (database update step) as soon as it starts, before anything else; the web app does the same on the first page that needs the database. Each step runs in its own transaction and is recorded, so an interrupted start continues where it left off. It takes a few seconds.

Soldeck refuses two kinds of database instead of changing them: one from a newer version of Soldeck (see [roll back](#if-something-goes-wrong-roll-back)), and one that already has tables but was never set up by Soldeck ("This database already has N tables but was never set up by Soldeck, so Soldeck will not add its own tables to it."), which usually means `DATABASE_URL` points at the wrong database.

### 6. Check that it works

- `pnpm doctor` finishes with no failed checks. It prints `[ ok ] Database: 127.0.0.1:5439/soldeck, schema version 65 (current)`, `Web app: http://127.0.0.1:3000 is ready` (or the port in `SOLDECK_WEB_PORT`) and `Worker: running (fresh heartbeat)`.
- The **Projects** page lists your projects, and each environment opens with its resources.
- **Soldeck settings → Install** shows the same install id as before. While **Hide sensitive details** is on, the id is blurred: click it to show it. `pnpm doctor` prints it too, as `Install id`. A plain upgrade never asks "This database was restored or copied. Is this install replacing the original?".
- Optional: the health endpoint answers `"status": "ready"` (HTTP 200). Until the worker reports in, it answers `"not_ready"` with `"worker": { "status": "stale" }` (HTTP 503); wait a few seconds. From a terminal:

  ```sh
  # macOS and Linux (passes the cookie on stdin so it stays off the command line)
  { printf 'Cookie: '; pnpm --silent access-link --cookie; } | curl -H @- http://127.0.0.1:3000/api/health   # or your SOLDECK_WEB_PORT

  # Windows PowerShell
  "Cookie: $(pnpm --silent access-link --cookie)" | curl.exe -H @- http://127.0.0.1:3000/api/health
  ```

  ```json
  { "status": "ready", "schema": { "status": "current", "expectedVersion": 65, "actualVersion": 65 }, ... }
  ```

## If something goes wrong: roll back

An upgrade adds tables, columns and rules to the database. Older code does not know them and would run without newer safety checks, so **do not run old code on an upgraded database**. Soldeck checks this itself: an older version stops at startup with

> This database was last used by a newer version of Soldeck (database schema version 65; this version
> of Soldeck knows versions up to 64). An older Soldeck cannot run on a newer database. Update this
> copy of Soldeck to the latest release (docs/upgrading.md), or restore the backup you took before upgrading and
> run the version that made it. See docs/upgrading.md.

and `pnpm doctor` reports `schema version 65 is newer than this checkout (64)`.

To roll back:

1. Stop Soldeck.
2. Switch back to the old code with `git checkout <the commit you noted>` (or return to the old release folder), then run `pnpm install --frozen-lockfile`.
3. Restore a backup only if the upgrade changed the database. The first `pnpm start` of the new version said so: it printed a line about the schema upgrade, for example `Backed up the database before upgrading its schema from version 64 to 65`. With the old code back, `pnpm doctor` shows it too: `schema version 65 is newer than this checkout (64)` means the database changed; `schema version 64 (current)` means it did not, and there is nothing to restore. To restore, use the backup you took in step 1, or the automatic one named `...-before-upgrade-v<N>-...dump`, where N is the schema version of the code you went back to. The commands are in [Restore a backup](backup-and-restore.md#restore-a-backup).
4. Run `pnpm start`. If you restored a backup, Soldeck sees a restored database and asks on every page: "This database was restored or copied. Is this install replacing the original?". Answer **Yes, this install replaces the original**. From a terminal, `pnpm doctor --take-over` asks the same question. See [After a restore or copy: one question](copied-database.md#after-a-restore-or-copy-one-question).

Anything done in Soldeck after the backup is lost from Soldeck's records. Changes made in Google Cloud meanwhile stay there; Soldeck sees them as changes made outside Soldeck, or stops changing that environment until you decide (see [After a restore or copy](copied-database.md#when-soldeck-stops-changing-an-environment-until-you-decide)).

## Related pages

- [Backup and restore](backup-and-restore.md): taking, finding and restoring backups.
- [Multiple installs](multiple-installs.md): the take-over question after a restore.
- [Fix problems starting Soldeck](fix-starting.md): when `pnpm start` or `pnpm doctor` reports a problem.
- [Changelog](../CHANGELOG.md): what changed in each version from 0.1.0-alpha.1 on, with notes for upgrades. Changes from before the first alpha: [pre-release changelog](history/pre-release-changelog.md).
