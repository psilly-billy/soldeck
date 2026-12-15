# Two Soldeck installs on one GCP project

Soldeck is a tool for one person on their own computer. Each install is one checkout with its own PostgreSQL database. Two installs can connect to the same Google Cloud (GCP) project, such as a laptop install and a fresh test clone. They mostly ignore each other. This page explains what two installs share, what Soldeck protects, and the one setup you must never use.

## In short

- Two separate installs can connect to the same GCP project safely because every environment gets its own random id.
- Each install sees the other install's resources as read-only and refuses to change them.
- Never run two installs from copies of the same database at the same time.
- If you restore a database onto a replacement install, confirm the take-over prompt only after the original install is stopped for good.
- If an install is gone for good (for example, its database was lost), rebuild its environments in another install from the records copies in the records bucket. Every kind of resource is then managed again. See [Rebuilding an environment from its records copy](rebuild-from-records.md).
- You can claim a single orphaned Cloud Run service with **This is mine** only when the install that created it will never run again and its environment has no records copy.

## What separates two installs

When you create an environment, Soldeck gives it a random id. That id is the only thing that keeps two installs apart. The organisation id is the same fixed value on every install.

- **State paths.** Soldeck stores OpenTofu state (the record of what it deployed), state locks, saved change previews and the IAM ledger under the environment id (`soldeck/<org>/<environment>/…` and `soldeck-artifacts/…/<environment>/…`). Two separate installs never write to the same object.
- **Labels.** Every resource Soldeck creates carries `managed-by=soldeck`, `soldeck-org`, `soldeck-env=<environment id>` and (from schema version 47) `soldeck-install=<install id>`. When `soldeck-install` is present, it decides which install owns the resource.
- **Locks and history.** Every Soldeck lock, operation, audit entry and API lock lives inside that install's own database. There is no shared lock between installs. Project and bucket IAM writes are protected only by GCP etags (version tags that prevent conflicting updates).

## What they share

- **The project's records bucket.** A second install reuses the existing `<project>-soldeck-state` bucket instead of creating a new one, and writes only under its own environment ids. It adds no IAM binding: each install accesses the bucket using its own Google account's project permissions.
- **The project's APIs and IAM.** Disconnecting a project in one install updates only that install's database. Nothing is removed in GCP.
- **Deleting the project.** **Delete project** in any install deletes the whole project, with what every other install made there. Before you confirm, the dialog reads the project from Google Cloud and lists the other installs' resources by kind and every bucket holding Soldeck's records by name.

## What each install shows

- **Its own deployments** appear as usual.
- **The other install's resources, read-only.** Any resource labelled `managed-by=soldeck` for an environment this install has never owned is grouped under "Managed by another Soldeck install", with no links. A Cloud Run service there offers **This is mine** (see below); every kind comes back with its whole environment through **Rebuild this environment here** (see [Rebuilding an environment from its records copy](rebuild-from-records.md)). The project overview and Settings → Connection show how many of these resources exist. The cost audit lists them as managed by another install, not as orphans.
- Resources belonging to this install's own environments (including deleted environments it still remembers) never appear as another install's.

## Guards

- **No changes to another install's resources.** Adopting, deleting, emptying, starting, stopping, running, scheduling, rotating, editing traffic or domains, binding a database to a service, and database administration are all blocked. Both the server and the worker refuse them with "This
resource is managed by another Soldeck install."
  The only exception is explicitly claiming an orphan (see "Claiming an orphaned resource" below).
- **APIs in use.** If you try to turn off a project API that another install's services, jobs, databases, secrets or buckets use (or may use for builds, schedules or private networks), Soldeck asks you to confirm first. The warning names the other install.
- **Buckets that hold Soldeck's records.** Before deleting a bucket or any object inside it, the worker lists `soldeck/` and `soldeck-artifacts/` (including noncurrent versions). If it finds anything there, Soldeck warns you that the bucket holds Soldeck's records (possibly from another install) and that removing them means Soldeck loses track of what it manages. It deletes only after you confirm. Discovery also labels these buckets "Holds Soldeck records".

## Never run two installs from copies of one database

A restored backup or copied database keeps the **same environment ids** as the original. Two installs running from copies of one database share the same state objects, locks and labels. Without a guard, each install would treat the other's resources as its own, and tearing down an environment in one would destroy what the other is running.

- Restore a backup only into an install that **replaces** the original, and only after the original is stopped for good. Never run a restored copy alongside the original.
- Each backup's file name ends in the install id of the database it holds, so you can tell which backup belongs to which database, and Soldeck never deletes another database's backups. See [Which database a backup holds](backup-and-restore.md#which-database-a-backup-holds).
- For testing or rehearsals, start a fresh install with an empty database, signed in with a Google account that cannot access production projects.

### How Soldeck detects a copied database

Every install has an **install id**. This is a random id created on first start and stored in its database (from schema version 47). You can see it under **Settings → Install** (the Settings link in the sidebar, `/settings`), and `pnpm doctor` prints it too.

- **Startup check.** Each install stores a fingerprint of its Postgres database (the server's system identifier and the database's oid, or object identifier). If a later start sees a different fingerprint, the database was copied or restored. The install creates a **new** install id, keeps the old id in its history, and records "New install id (database copied)" in Activity. Existing environments in the database keep the id of the install that created them, so Soldeck knows they came from a copy.
- **Labels.** New resources also get `soldeck-install=<install id>` (through the OpenTofu variable `install_id`). Existing resources receive this label the next time their environment is applied for another reason. Soldeck never runs an apply only to add the label, and a missing label is not shown as drift or a pending change. Cloud Run revision templates keep the old three labels, so adding the label never triggers a new revision. Cloud SQL instances are an exception: they receive the label only when created. Cloud SQL rejects settings changes on stopped instances, so adding the label later could fail a whole apply. Existing databases keep their original labels and are still matched by their environment id.
- **State marker.** After every successful apply, the worker writes `soldeck/<org>/<environment>/install.json` in the state bucket with `installId`, `environmentId`, `writtenAt` and `lastAppliedAt`, and the database's own `instanceId`. Every 3 hours it rewrites it with `lastSeenAt`, even when nothing changed, as a sign that this install is running. OpenTofu ignores this file (it reads only `*.tfstate`), and a teardown deletes it. Soldeck never overwrites a marker that names another install, or one that another running copy of this install wrote (see [When Soldeck stops changing an environment until you decide](#when-soldeck-stops-changing-an-environment-until-you-decide)).

An environment counts as **from another install's database** if any of these is true:

1. it was created under another install id (this database is a copy);
2. its state marker names another install;
3. discovery finds a resource labelled with this environment's id and another install's id.

Such an environment displays a banner titled "Made by another Soldeck install". Every change (apply, deploy, replace, delete, teardown, operations and database administration) asks you to confirm on the server and again in the worker: "This environment was made by another Soldeck install (install
`<short id>`): it came from a copy of its database or was rebuilt from its records." Confirm only when you are sure the original install is not running. One protection remains a hard refusal: two installs can never run OpenTofu against the same environment's state at the same time (enforced by the state lock).

Resources labelled with **this** install's id for an environment this install has no record of appear read-only as "this install's, environment not recorded".

### After a restore or copy: one question

When Soldeck finds environments created under an earlier install id, it shows a prompt at the top of every page:

> **This database was restored or copied. Is this install replacing the original?**

The prompt lists every earlier install and its environments (by project and environment name). Each affected environment also shows a banner.

- **Yes, this install replaces the original.** One click, with no ids to type. This install manages those environments again. If they came from several earlier installs, one click takes over all of them and tells you how many environments are included. Only choose this if the original install is no longer running: two installs managing the same cloud resources undo each other's changes. This updates only the database. This install reclaims the original's id (the one most recently copied from) and treats any other earlier ids as its own. It also keeps its own id so nothing created since is lost, and records "This install replaces the original" in Activity.
- **No, this is a copy.** The banner and warnings remain on those environments, and the prompt stops appearing on every page. Soldeck saves this answer in the database for the whole install and logs it in Activity. You can reverse it later: **Settings → Install** still offers the take-over, and **Ask again on every page** brings the prompt back. A future restore or copy asks again.

You can also run the same take-over from a terminal:

```sh
pnpm doctor --take-over          # prints what it found, then asks "Take over all N environments? [y/N]"
pnpm doctor --take-over --yes    # confirms without the question (for scripts)
```

This command calls the same database function as the web app, so the rules and Activity entry match. The actor is recorded as `pnpm doctor --take-over (<your OS user>)`. The default answer is No. If stdin is not an interactive terminal and you do not pass `--yes`, the command refuses and explains why.

#### When the previous install id must still be typed

If another install was **seen running** on one of those environments, the original may still be running, so one click is not enough. "Seen running" means that, within the last **24 hours** (`LIVE_INSTALL_WINDOW_HOURS`), the other install wrote something Soldeck can date with Google's clock: its state marker (`install.json`, which a running install rewrites every few hours), its OpenTofu lock or its records in the state bucket, or it created a resource labelled with this environment and its id. A label alone is not a sign of life: resources keep their labels for years after their install is gone, so finding one again does not reset the timer. When this happens:

- the web app replaces the one-click button with a warning ("Another Soldeck install appears to be
running") and an input box where you type the previous install id (or its 8-character short form);
- the server rejects a one-click request with HTTP 409 and code `install_live_marker`;
- `pnpm doctor --take-over` asks you to type the id instead of `y`, and refuses to run without a terminal, even with `--yes`.

Typing the id takes over that single earlier install. Do this only when you are sure the other install has stopped for good.

### When Soldeck stops changing an environment until you decide

Two situations stop every change to an environment, with no "Are you sure?" to click through. A notice at the top of every page (Settings included) names the environments and offers the one safe answer:

- **The records copy in the bucket is newer than this database.** This database was probably restored from a backup older than the environment's last change. Applying from here could delete what was made since the backup. Restore a newer backup if you have one. Otherwise, **Replace the copy in the bucket with this database** (type the environment's name) lets Soldeck write this database's records again. The first change after that waits for your approval and names every resource it would delete that you did not ask to delete. Activity records "Replace the records copy in the bucket with this database".
- **Another running copy of this install.** Two databases run with the same install id (for example a copied data folder, or a take-over while the original still ran), and the other one wrote this environment's marker or records copy after this database took over. Stop one of them, then answer **The other copy is stopped for good** (tick the box first). The answer covers the whole install: it also releases environments in projects your account cannot open, and each of those projects gets its own Activity entry. If the other copy writes again later, Soldeck stops again. Activity records "The other running copy of this install is stopped".

The worker checks the same thing right before it plans, applies or tears down, so a change admitted before the notice appeared is refused too.

### Forgetting a copied environment

If you do not want a copied environment in this install at all, open its **Settings → Danger zone** and choose **Forget this environment**. Type the environment's name to confirm.

This deletes only Soldeck's local records for that environment: its resource list, changes, deployments, teardowns and blueprint launches in this database. Any unfinished work recorded for it (waiting for approval, queued or needing recovery) is marked failed or cancelled so nothing runs later. Nothing changes in Google Cloud, nothing is torn down, and no state files are touched. If the original install is still running, it continues managing those resources. Activity records "Forget environment (copied database)".

Every other action on a copied environment (apply, deploy, teardown, ordinary delete and so on) asks you to confirm first. **Forget this environment** is refused for environments that did not come from another install's database; for those, tear down their resources first, then delete the environment. If you forget the last environment of a connected project, the project page offers to create a new `default` environment.

### Existing databases and the install label

Databases created before install ids existed (schema version 47) do not get the `soldeck-install` label added to existing resources for this alone. This is intentional: Soldeck never runs an apply solely to add a label, and existing resources are matched by their `soldeck-env` label instead (see "Labels" above). They receive the label the next time their environment is applied for another reason, except Cloud SQL instances, which keep their original labels.

### Refusals

Any request acting on a copied environment returns HTTP 409 with code `confirmation_required` and warning `copied_database` until you send it again with `confirmOverrides: ["copied_database"]`. The database's guard trigger allows a confirmed request through and still blocks an unconfirmed one (HTTP 409, code `install_conflict`).

Soldeck stores your confirmation with the work it starts (the change, teardown, deployment, operation, database administration step or ownership change; added in schema version 51). That way, neither the worker nor the OpenTofu runner's state-marker check refuses what you already confirmed. Work started before the environment entered conflict, and never confirmed afterwards, is refused by the worker with the message shown above. Automatic work that nobody can confirm interactively (such as a deploy triggered by a GitHub push) is also refused.

### Limits

- Copying the whole Postgres data directory at the file level keeps the same database fingerprint, so Soldeck does **not** detect it. Treat it like any other copy and never run it alongside the original.
- Some hosted Postgres services do not expose the database fingerprint. In that case copy detection is off and the install id never changes automatically; `pnpm doctor` tells you when this applies.
- A `pg_dump` and restore (including a Postgres major version upgrade done that way) changes the fingerprint. Afterwards, the install takes a new id and warns before working on its environments until you answer **Yes, this install replaces the original** (or run `pnpm doctor --take-over`).

## Two folders and one database container

A second Soldeck folder can use the PostgreSQL container that the first folder started, with a database name of its own, instead of starting a container of its own. `pnpm setup:local` in the second folder then leaves that container alone (see [Troubleshooting](troubleshooting.md)).

Backups still work in the second folder. Its own Compose project has no container, so `pnpm backup`, the backup `pnpm start` takes before a schema upgrade, and the worker's daily backup run `pg_dump` inside the first folder's container with `docker exec`. They say so: "through the database container started by another Soldeck folder". `pnpm doctor` shows it as "Backup route" every time it runs, and the Status page says it after the first automatic backup. The backups go to the second folder's own `backups/` folder.

Soldeck uses that container only after two checks. First, it is the only running container that publishes the address's port on this computer, and it runs the official PostgreSQL image. Second, it runs the same database server that `DATABASE_URL` reaches: Soldeck asks the server for its identity (its `system_identifier` and the time it started) once through `DATABASE_URL` and once inside the container, connected to the database named in `DATABASE_URL`, and the two answers must be equal. If either check fails, Soldeck uses the `pg_dump` installed on this computer when there is one, because it connects through `DATABASE_URL` itself. Otherwise the backup stops and says what it found and what to do. The first folder's container must be running for the second folder's backups. See [Take a backup](backup-and-restore.md#take-a-backup).

## Two installs in one browser

Two Soldeck folders on one computer run on two ports, for example `127.0.0.1:3000` and `127.0.0.1:3001`. A browser keeps cookies per host name and ignores the port, so both installs see the same cookies. Each cookie Soldeck sets therefore has the port in its name:

- **The access cookie** (`soldeck_access_<port>`) that links the browser. Both installs use the same access key when you run them as the same user, so one link is enough for both. If one install keeps its key elsewhere (`SOLDECK_ACCESS_DIR`), each install has its own cookie, and linking one does not unlink the other.
- **The "hide sensitive details" choice** (`soldeck-sensitive-preferences-<port>`). Each install remembers its own choice and shows it from the first moment a page appears.
- **The GitHub setup cookie** (`soldeck_github_setup_<port>`), so two installs can connect GitHub at the same time.

After an upgrade, a browser that was linked before keeps working: the older `soldeck_access` cookie is still accepted. The first page of each install may hide more than you chose (sensitive details, and project IDs if you hid them before) until that page has read your choice again; it never shows more. A GitHub setup that was halfway through asks you to start again.

## Rebuilding an environment from its records copy

If another install is gone for good (for example, its database was lost or it was shut down without tearing down its environments), its resources stay read-only here. Each environment's records copy is in the project's records bucket, next to its state. Under **Records from another install** in the project's **Settings → Connection**, **Read records bucket** lists those copies, and **Rebuild this environment here** recreates the environment in this database with its original ids, resources and deployment sources. Nothing changes in Google Cloud and the state is not moved.

A rebuilt environment keeps the writing install as its origin, so it is treated exactly like an environment from a copied database: every change asks first, and **This install replaces the original** (above) makes it this install's own. If that install was seen running within `LIVE_INSTALL_WINDOW_HOURS` (see above: its marker, lock or records were written, or it created a labelled resource, in that time), the take-over needs its id typed. The first change after a rebuild always waits for your approval, and its review names every resource it would delete that you did not ask to delete. After the take-over, all its resources (services, jobs, databases, buckets and secrets) are managed by this install again. See [Rebuilding an environment from its records copy](rebuild-from-records.md) for the details and the refusals.

## Claiming an orphaned resource ("This is mine")

When an orphan's environment has no records copy (or one that cannot be rebuilt here), you can claim a single Cloud Run service with **This is mine** on its row under "Managed by another Soldeck install". The same button also appears for a resource labelled with **this** install's id whose environment is not recorded in this install.

**When it is safe.** Claim a resource only when the install that created it will never run again. If that install is still running, both installs will try to control the same resource (two OpenTofu states would own it) and one can destroy what the other runs.

**What you choose.** Pick one of this install's environments in the same project as the resource, then type the resource's exact name. If the target environment itself came from another install's database, Soldeck asks you to confirm first, like any other change there. Only Cloud Run services can be claimed, because only they can be adopted. A database, bucket, secret or job can be managed again only with its whole environment, through **Rebuild this environment here**; without a records copy, manage it in the Google Cloud console.

**What Soldeck checks.** The web app records the claim (who requested it, the typed name checked on the server, the target environment, and the resource's `soldeck-env` and `soldeck-install` labels). Before building the preview and again right before importing, the worker checks `soldeck/<org>/<soldeck-env>/install.json` in the project's state bucket (and in this install's legacy `SOLDECK_STATE_BUCKET`, if set):

- A marker naming another install: **refused**, with "Another Soldeck install (install `<short
id>`, last applied `<date>`) still manages this resource's environment. Claim it only after that
install is shut down for good. An install gives up an environment when it tears that environment down." There is no override.
- An unreadable object at that path, or a bucket Soldeck cannot read: **refused**. Soldeck never claims blind.
- A records copy of that environment (`records.json`) in the bucket that can be rebuilt here: **refused**, pointing to **Rebuild this environment here**. A claim would leave the service owned by two OpenTofu states; a rebuild brings back the whole environment. When a marker of another install also refuses the claim, its sentence says the same.
- A records copy that cannot be rebuilt here (written by a newer Soldeck, for another region or another records bucket, and so on): the claim is allowed, because it is then the only way back for the service. The preview says why the rebuild is not possible.
- Another install's label with no marker: allowed. The preview notes that no live install was detected.
- No install label and no marker (created before install ids existed): allowed. The preview notes that Soldeck cannot tell whether the original install is still running.
- A marker naming this install: allowed.
- That environment's `default.tfstate` still existing in the bucket is **not** a refusal (a deleted install leaves its state behind). The preview mentions it.
- The worker also checks that the live service still has the exact same labels the claim recorded.

**What it does.** A claim works like an ordinary adoption (bringing an existing cloud resource under Soldeck's management). You review the preview (Import 1 · Create 0 · Update 0 · Destroy 0), confirm it, and Soldeck imports the service into the chosen environment's isolated OpenTofu state. Afterwards, the service is an adopted managed service of that environment. It leaves the "other install" group, no longer locks its APIs, and does not return to that group on the next sync.

**What it does not change.** Nothing changes in GCP. The service's settings and labels (including the old `soldeck-env` and `soldeck-install`) stay unchanged. The other install's marker and OpenTofu state in the bucket are not touched. Ordinary **Adopt** on another install's resource remains refused, along with every other action on it (start, stop, delete, edit, bind and so on).

**Activity.** Each claim is logged as "Claim resource ("This is mine")". The entry records whether it was requested, refused (with the reason), succeeded or failed, along with the labels, target environment and live check result.
