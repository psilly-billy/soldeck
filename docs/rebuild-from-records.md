# Rebuild an environment from its records copy

Bring a lost install's environments back under Soldeck's management, from the copy of their records kept in the project.

> **In short**
> - Soldeck keeps a copy of each environment's records in the project's records bucket, next to its OpenTofu state: `soldeck/<organisation id>/<environment id>/records.json` (see [How it works](how-it-works.md)).
> - Use it when your database is lost with no backup, or another install is gone for good. With a backup, restore it instead.
> - **Settings → Connection → Read records bucket**, then **Rebuild this environment here**. Nothing changes in Google Cloud.
> - Afterwards every change asks first, until **Settings → Install → This install replaces the original**. The first change always waits for your approval.
> - Every kind of resource is then managed again: Cloud Run services and jobs, databases, buckets and secrets.

## When to use it

- Your database was lost (for example after `docker compose down -v`, a Docker Desktop reset or a dead disk), and you have no backup to restore. With a backup, restore it instead: see [Backup and restore](backup-and-restore.md).
- Another install on the same project was shut down for good without tearing down its environments, and you want to manage them from here.

Do not use it while the install that wrote the records is still running. Two installs managing the same resources undo each other's changes, and one can destroy what the other runs.

## How to do it

1. Connect the project in the new install, with the same default region as before.
2. Open the project's **Settings → Connection**. Under **Records from another install**, choose **Read records bucket**. Soldeck reads the records bucket only when you ask; it never reads it on page load.
3. The list shows each records copy for an environment this install does not have: application, environment, region, the install that wrote it (short id), when it was written, and whether that install was seen running. When a copy of one environment is in more than one bucket, only the newest is offered and the list names the other buckets. Copies of other projects (in a legacy bucket shared by several projects) are counted, not listed.
4. Choose **Rebuild this environment here** on one copy and confirm. When the OpenTofu state changed after the copy was written, the dialog says so and you tick a box to go on (see "The state next to the copy" below).
5. The environment appears in the project. It still names the install that wrote the records, so every change asks you first, as for a copied database. When that install is gone for good, open **Settings → Install** and choose **This install replaces the original** (see [After a restore or copy](copied-database.md#after-a-restore-or-copy-one-question)). From then on, the environment is this install's own, and the next sync shows all its resources as managed by this install.

## What Soldeck reads

The worker reads, as your Google account, the project's records bucket (`<project>-soldeck-state`, or the bucket this install has recorded for the project) and, if `SOLDECK_STATE_BUCKET` is set, the shared legacy bucket. It lists `soldeck/` and reads each `records.json`, `install.json`, `moved.json` and `default.tfstate` it finds, and the time of the `default.tflock` lock object. It needs `storage.objects.list` and `storage.objects.get` on those buckets. It never creates a bucket and never writes, moves or deletes an object there.

A copy that cannot be used is listed with the reason instead: an object that is not a records copy, a copy written by a newer version of Soldeck (a newer records format or a newer database schema; update Soldeck first), or a copy that names another environment than the place it is in.

**Move state to this project** copies an environment's records to the project's own bucket and keeps the originals in the shared bucket. It leaves a note (`moved.json`) beside the copy it moved away from, naming the new bucket. Soldeck never offers or rebuilds that left-behind copy: it is no longer kept up to date. When no other copy of the environment is found, the list says the state was moved and names the bucket it was moved to.

## What a rebuild does

It writes, in one database transaction, all of these rows or none of them:

- the application, with its original id (reused if this database already has an application with that id);
- the environment, with its original id, name, protection tier, review setting and image cleanup settings, and the install that wrote the records as its origin;
- every resource with its original id, name, saved settings, last applied settings and status, including Cloud Run services added from Google Cloud;
- the deployment source of each service or job: repository, branch and build choices. Automatic deploys of a protected environment must be allowed again;
- a pause of automatic promotion on a service: the service stays paused, and the notes say so;
- each connection to a database added from Google Cloud, pointed at this install's record of that database (matched by project, instance name and region). A database this install has not added yet is left out, and the notes name it.

Nothing changes in Google Cloud. The OpenTofu state is not moved, copied or changed: the environment keeps its id, so its state path `soldeck/<organisation id>/<environment id>` is exactly the one it had. If this install has not recorded a records bucket for the project yet, it records the bucket the copy was found in.

Each step is in Activity: **Rebuild environment from records: asked** (who asked, and which copy), **Rebuild environment from records: refused** (with the reason) and **Rebuild environment from records: rebuilt** (with what was created, what the state check found and any notes).

## The state next to the copy

Before it rebuilds, Soldeck reads the environment's OpenTofu state (`default.tfstate`) next to the copy and compares the two:

- **The state holds a resource the copy does not know**: refused, and the refusal names those resources. The copy was written before they were made, so the first change after a rebuild would delete them. If the install that wrote it still runs, let it write a new copy, then read the bucket again.
- **The state changed after the copy was written** (its generation is not the one the copy recorded), but the copy knows every resource in it: the copy may hold older settings than Google Cloud. The dialog asks you to tick a box to go on.
- **The copy says resources were applied but there is no state**: refused. A rebuild would plan to create them all again.
- **The state cannot be read**: refused.

Whatever the check found, **the first change after a rebuild always waits for your approval**, whatever the environment's review setting says. Its review lists every resource the plan would delete or replace that you did not ask to delete.

## Notes after a rebuild

- **A name is taken.** A fresh install creates a `default` environment in an application named after the project when you add the project. If a rebuilt application or environment name is already in use here, Soldeck adds ` (from install <short id>)` to it. Rename it in Settings when you like.
- **GitHub App.** A deployment source that used a GitHub App installation this install has not connected loses that link. Set up the GitHub App for this install (see [GitHub App](github-app.md)), then choose the repository again on that service.
- **Databases added from Google Cloud.** Add the database from Google Cloud in this install before you rebuild, and the connection comes back with it. A connection to a database this install has not added is left out, and the notes name it: add the database, then choose it again on the service or job.

## What can go wrong: when Soldeck refuses

Each refusal is one sentence, and nothing is rebuilt:

- the copy was written by a newer version of Soldeck (records format or database schema);
- the environment is already in this install;
- the application id belongs to another organisation in this install;
- the copy was written for another Soldeck organisation. Every install uses the same fixed organisation id, so this happens only with a copy that was edited by hand. State paths and resource names include the organisation id, so a rebuild would point at other resources;
- the copy belongs to another project, or this project's default region here differs from the one the environment's resources were made in;
- this install keeps the project's records in another bucket than the one the environment's state is in (Soldeck never moves state during a rebuild);
- the copy changed or was removed since you read the list (read it again);
- the copy was left behind in the shared bucket when the project's state was moved to its own bucket;
- a newer copy of the environment is in another bucket of this project (read the list again and rebuild from that one), or one of the project's buckets could not be read, so a newer copy may be there;
- the OpenTofu state next to the copy holds resources the copy does not know, cannot be read, or is missing although the copy says resources were applied (see "The state next to the copy");
- the bucket could not be read.

## "Seen running" and the take-over

The install that wrote a copy was seen running when, within the last 24 hours (`LIVE_INSTALL_WINDOW_HOURS`), one of these happened, each dated by Google's clock: it held the OpenTofu lock, it rewrote its install marker (a running install does so every few hours), it wrote the records copy or the state, or it created a resource labelled with its id for that environment. A label alone is not a sign of life: resources keep their labels long after their install is gone. The list says which sign it saw and when, and that the resources are still labelled when that is all it found.

A rebuild of a copy whose install was seen running records that time, so the take-over afterwards asks you to type that install's id instead of offering one click. Do that only when you are sure the other install has stopped for good.

## "This is mine" and rebuilding

**This is mine** takes over a single Cloud Run service. When the records bucket has a copy of the service's environment that can be rebuilt here, the claim is refused and points to **Rebuild this environment here**: a claim would leave the service owned by two OpenTofu states, while a rebuild brings back the whole environment. When the copy cannot be rebuilt here (a newer Soldeck, another region or bucket), the claim goes ahead and its preview says why the rebuild is not possible. Databases, buckets, secrets and jobs cannot be claimed one by one; they come back only with a rebuild of their environment. Without a records copy, manage them in the Google Cloud console.

## Related pages

- [Multiple installs](multiple-installs.md): the take-over question and how installs are told apart.
- [Backup and restore](backup-and-restore.md): when you have a backup, restore it instead.
- [ADR 0016](adr/0016-records-copy-in-project.md): why the records copy exists and what it holds.
