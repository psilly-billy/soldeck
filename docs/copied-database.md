# After a restore or copy of Soldeck's database

Understand how Soldeck notices that its database was restored or copied, what to answer, and what it refuses until you do.

> **In short**
> - A restored or copied database keeps the same environment ids as the original. Two installs running from copies of one database would undo each other's changes.
> - Restore a backup only into an install that replaces the original, and only after the original is stopped for good.
> - After a restore or copy, every page asks once: is this install replacing the original? Answer **Yes, this install replaces the original** only when the original no longer runs.
> - When the records copy in the bucket is newer than this database, or another running copy of this install writes, Soldeck stops changing that environment until you decide.

Two separate installs on one project are covered in [Run more than one Soldeck install](multiple-installs.md).

## Never run two installs from copies of one database

A restored backup or copied database keeps the **same environment ids** as the original. Two installs running from copies of one database share the same state objects, locks and labels. Without a guard, each install would treat the other's resources as its own, and tearing down an environment in one would destroy what the other is running.

- Restore a backup only into an install that **replaces** the original, and only after the original is stopped for good. Never run a restored copy alongside the original.
- Each backup's file name ends in the install id of the database it holds, so you can tell which backup belongs to which database, and Soldeck never deletes another database's backups. See [Which database a backup holds](backup-and-restore.md#which-database-a-backup-holds).
- For testing or rehearsals, start a fresh install with an empty database, signed in with a Google account that cannot access production projects.

## How Soldeck detects a copied database

Every install has an **install id**. This is a random id created on first start and stored in its database (from schema version 47). You can see it under **Settings → Install** (the Settings link in the sidebar, `/settings`), and `pnpm doctor` prints it too.

- **Startup check.** Each install stores a fingerprint of its Postgres database (the server's system identifier and the database's oid, or object identifier). If a later start sees a different fingerprint, the database was copied or restored. The install creates a **new** install id, keeps the old id in its history, and records "New install id (database copied)" in Activity. Existing environments in the database keep the id of the install that created them, so Soldeck knows they came from a copy.
- **Labels.** New resources also get `soldeck-install=<install id>` (through the OpenTofu variable `install_id`). Existing resources receive this label the next time their environment is applied for another reason. Soldeck never runs an apply only to add the label, and a missing label is not shown as drift or a pending change. Cloud Run revision templates keep the old three labels, so adding the label never triggers a new revision. Cloud SQL instances are an exception: they receive the label only when created. Cloud SQL rejects settings changes on stopped instances, so adding the label later could fail a whole apply. Existing databases keep their original labels and are still matched by their environment id.
- **State marker.** After every successful apply, the worker writes `soldeck/<org>/<environment>/install.json` in the state bucket with `installId`, `environmentId`, `writtenAt` and `lastAppliedAt`, and the database's own `instanceId`. Every 3 hours it rewrites it with `lastSeenAt`, even when nothing changed, as a sign that this install is running. OpenTofu ignores this file (it reads only `*.tfstate`), and a teardown deletes it. Soldeck never overwrites a marker that names another install, or one that another running copy of this install wrote (see [When Soldeck stops changing an environment until you decide](#when-soldeck-stops-changing-an-environment-until-you-decide)).

An environment counts as **from another install's database** if any of these is true:

1. it was created under another install id (this database is a copy);
2. its state marker names another install;
3. discovery finds a resource labelled with this environment's id and another install's id.

Such an environment displays a banner titled "Made by another Soldeck install". Every change (apply, deploy, replace, delete, teardown, operations and database administration) asks you to confirm on the server and again in the worker: "This environment was made by another Soldeck install (install `<short id>`): it came from a copy of its database or was rebuilt from its records." Confirm only when you are sure the original install is not running. One protection remains a hard refusal: two installs can never run OpenTofu against the same environment's state at the same time (enforced by the state lock).

Resources labelled with **this** install's id for an environment this install has no record of appear read-only as "this install's, environment not recorded".

## After a restore or copy: one question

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

### When the previous install id must still be typed

If another install was **seen running** on one of those environments, the original may still be running, so one click is not enough. "Seen running" means that, within the last **24 hours** (`LIVE_INSTALL_WINDOW_HOURS`), the other install wrote something Soldeck can date with Google's clock: its state marker (`install.json`, which a running install rewrites every few hours), its OpenTofu lock or its records in the state bucket, or it created a resource labelled with this environment and its id. A label alone is not a sign of life: resources keep their labels for years after their install is gone, so finding one again does not reset the timer. When this happens:

- the web app replaces the one-click button with a warning ("Another Soldeck install appears to be running") and an input box where you type the previous install id (or its 8-character short form);
- the server rejects a one-click request with HTTP 409 and code `install_live_marker`;
- `pnpm doctor --take-over` asks you to type the id instead of `y`, and refuses to run without a terminal, even with `--yes`.

Typing the id takes over that single earlier install. Do this only when you are sure the other install has stopped for good.

## When Soldeck stops changing an environment until you decide

Two situations stop every change to an environment, with no "Are you sure?" to click through. A notice at the top of every page (Settings included) names the environments and offers the one safe answer:

- **The records copy in the bucket is newer than this database.** This database was probably restored from a backup older than the environment's last change. Applying from here could delete what was made since the backup. Restore a newer backup if you have one. Otherwise, **Replace the copy in the bucket with this database** (type the environment's name) lets Soldeck write this database's records again. The first change after that waits for your approval and names every resource it would delete that you did not ask to delete. Activity records "Replace the records copy in the bucket with this database".
- **Another running copy of this install.** Two databases run with the same install id (for example a copied data folder, or a take-over while the original still ran), and the other one wrote this environment's marker or records copy after this database took over. Stop one of them, then answer **The other copy is stopped for good** (tick the box first). The answer covers the whole install: it also releases environments in projects your account cannot open, and each of those projects gets its own Activity entry. If the other copy writes again later, Soldeck stops again. Activity records "The other running copy of this install is stopped".

The worker checks the same thing right before it plans, applies or tears down, so a change admitted before the notice appeared is refused too.

## Forgetting a copied environment

If you do not want a copied environment in this install at all, open its **Settings → Danger zone** and choose **Forget this environment**. Type the environment's name to confirm.

This deletes only Soldeck's local records for that environment: its resource list, changes, deployments, teardowns and blueprint launches in this database. Any unfinished work recorded for it (waiting for approval, queued or needing recovery) is marked failed or cancelled so nothing runs later. Nothing changes in Google Cloud, nothing is torn down, and no state files are touched. If the original install is still running, it continues managing those resources. Activity records "Forget environment (copied database)".

Every other action on a copied environment (apply, deploy, teardown, ordinary delete and so on) asks you to confirm first. **Forget this environment** is refused for environments that did not come from another install's database; for those, tear down their resources first, then delete the environment. If you forget the last environment of a connected project, the project page offers to create a new `default` environment.

## Existing databases and the install label

Databases created before install ids existed (schema version 47) do not get the `soldeck-install` label added to existing resources for this alone. This is intentional: Soldeck never runs an apply solely to add a label, and existing resources are matched by their `soldeck-env` label instead (see "Labels" above). They receive the label the next time their environment is applied for another reason, except Cloud SQL instances, which keep their original labels.

## Refusals

Any request acting on a copied environment returns HTTP 409 with code `confirmation_required` and warning `copied_database` until you send it again with `confirmOverrides: ["copied_database"]`. The database's guard trigger allows a confirmed request through and still blocks an unconfirmed one (HTTP 409, code `install_conflict`).

Soldeck stores your confirmation with the work it starts (the change, teardown, deployment, operation, database administration step or ownership change; added in schema version 51). That way, neither the worker nor the OpenTofu runner's state-marker check refuses what you already confirmed. Work started before the environment entered conflict, and never confirmed afterwards, is refused by the worker with the message shown above. Automatic work that nobody can confirm interactively (such as a deploy triggered by a GitHub push) is also refused.

## Limits

- Copying the whole Postgres data directory at the file level keeps the same database fingerprint, so Soldeck does **not** detect it. Treat it like any other copy and never run it alongside the original.
- Some hosted Postgres services do not expose the database fingerprint. In that case copy detection is off and the install id never changes automatically; `pnpm doctor` tells you when this applies.
- A `pg_dump` and restore (including a Postgres major version upgrade done that way) changes the fingerprint. Afterwards, the install takes a new id and warns before working on its environments until you answer **Yes, this install replaces the original** (or run `pnpm doctor --take-over`).

## Related pages

- [Run more than one Soldeck install](multiple-installs.md): two separate installs on one project.
- [Back up and restore Soldeck's database](backup-and-restore.md): taking and restoring backups.
- [Rebuild an environment from its records copy](rebuild-from-records.md): bringing back a lost install's environments.
- [Security: what another account sees](security-access.md#what-a-hidden-project-can-still-give-away): how a take-over covers projects another account cannot see.
