# Run more than one Soldeck install

Understand what happens when two Soldeck installs meet the same Google Cloud project, and what to do after a restore or a copy of Soldeck's database.

Soldeck is a tool for one person on their own computer. Each install is one checkout with its own PostgreSQL database. Two installs can connect to the same Google Cloud (GCP) project, such as a laptop install and a fresh test clone, and mostly ignore each other.

> **In short**
> - Two separate installs can share a GCP project safely: every environment has its own random id.
> - Each install shows the other install's resources read-only and refuses to change them.
> - Never run two installs from copies of the same database at the same time.
> - After a restore onto a replacement install, confirm the take-over only once the original is stopped for good.
> - An install that is gone for good can be brought back from the records copies in the project's records bucket ([Rebuild an environment from its records copy](rebuild-from-records.md)).

The diagram shows what to do in each situation.

```mermaid
flowchart TD
  what{"What happened?"}
  what -->|"Database lost, no backup"| rebuild["Another install:<br/>Rebuild this environment here"]
  what -->|"Restored a backup"| ask["Every page asks:<br/>restored or copied?"]
  what -->|"Copied the database<br/>to a second install"| never["Never run both:<br/>stop one for good"]
  what -->|"Records copy newer<br/>than the database"| wait["Soldeck stops changing that<br/>environment until you decide"]
  rebuild -->|"Old install gone for good"| install["Soldeck settings → Install:<br/>This install replaces the original"]
  never --> ask
  ask -->|"Original stopped for good"| yes["Yes, this install<br/>replaces the original"]
  ask -->|"Original still runs"| no["No, this is a copy"]
```

## What separates two installs

When you create an environment, Soldeck gives it a random id. That id is the only thing that keeps two installs apart. The organisation id is the same fixed value on every install.

- **State paths.** Soldeck stores OpenTofu state (the record of what it deployed), state locks, saved change previews and the IAM ledger under the environment id (`soldeck/<org>/<environment>/…` and `soldeck-artifacts/…/<environment>/…`). Two separate installs never write to the same object.
- **Labels.** Every resource Soldeck creates carries `managed-by=soldeck`, `soldeck-org`, `soldeck-env=<environment id>` and `soldeck-install=<install id>`. When `soldeck-install` is present, it decides which install owns the resource.
- **Locks and history.** Every Soldeck lock, operation, audit entry and API lock lives inside that install's own database. There is no shared lock between installs. Project and bucket IAM writes are protected only by GCP etags (version tags that prevent conflicting updates).

## What they share

- **The project's records bucket.** A second install reuses the existing `<project>-soldeck-state` bucket instead of creating a new one, and writes only under its own environment ids. It adds no IAM binding: each install accesses the bucket using its own Google account's project permissions.
- **The project's APIs and IAM.** Disconnecting a project in one install updates only that install's database. Nothing is removed in GCP.
- **Deleting the project.** **Delete project** in any install deletes the whole project, with what every other install made there. Before you confirm, the dialog reads the project from Google Cloud and lists the other installs' resources by kind and every bucket holding Soldeck's records by name.

## What each install shows

- **Its own deployments** appear as usual.
- **The other install's resources, read-only.** Any resource labelled `managed-by=soldeck` for an environment this install has never owned is grouped under "Managed by another Soldeck install", with no links. A Cloud Run service there offers **This is mine** (see below); every kind comes back with its whole environment through **Rebuild this environment here** (see [Rebuilding an environment from its records copy](rebuild-from-records.md)). The project overview and Project settings → Connection show how many of these resources exist. The cost audit lists them as managed by another install, not as orphans.
- Resources belonging to this install's own environments (including deleted environments it still remembers) never appear as another install's.

## Guards

- **No changes to another install's resources.** Adopting, deleting, emptying, starting, stopping, running, scheduling, rotating, editing traffic or domains, binding a database to a service, and database administration are all blocked. Both the server and the worker refuse them with "This resource is managed by another Soldeck install." The only exception is explicitly claiming an orphan (see [Claiming an orphaned resource](#claiming-an-orphaned-resource-this-is-mine) below).
- **APIs in use.** If you try to turn off a project API that another install's services, jobs, databases, secrets or buckets use (or may use for builds, schedules or private networks), Soldeck asks you to confirm first. The warning names the other install.
- **Buckets that hold Soldeck's records.** Before deleting a bucket or any object inside it, the worker lists `soldeck/` and `soldeck-artifacts/` (including noncurrent versions). If it finds anything there, Soldeck warns you that the bucket holds Soldeck's records (possibly from another install) and that removing them means Soldeck loses track of what it manages. It deletes only after you confirm. Discovery also labels these buckets "Holds Soldeck records".

## Never run two installs from copies of one database

A restored backup or copied database keeps the **same environment ids** as the original, so two installs running from copies of one database would treat each other's resources as their own. Restore a backup only into an install that replaces the original, after the original is stopped for good. How Soldeck detects a copy, the question it asks, and what it refuses until you answer: [After a restore or copy of Soldeck's database](copied-database.md).

### After a restore or copy: one question

See [After a restore or copy: one question](copied-database.md#after-a-restore-or-copy-one-question).

### When Soldeck stops changing an environment until you decide

See [When Soldeck stops changing an environment until you decide](copied-database.md#when-soldeck-stops-changing-an-environment-until-you-decide).

## Two folders and one database container

A second Soldeck folder can use the PostgreSQL container that the first folder started, with a database name of its own, instead of starting a container of its own. `pnpm setup:local` in the second folder then leaves that container alone (see [Fix problems starting Soldeck](fix-starting.md#starting-soldeck)).

Backups still work in the second folder. Its own Compose project has no container, so `pnpm backup`, the backup `pnpm start` takes before a schema upgrade, and the worker's daily backup run `pg_dump` inside the first folder's container with `docker exec`. They say so: "through the database container started by another Soldeck folder". `pnpm doctor` shows it as "Backup route" every time it runs, and **System health** says it after the first automatic backup. The backups go to the second folder's own `backups/` folder.

Soldeck uses that container only after two checks:

1. It is the only running container that publishes the address's port on this computer, and it runs the official PostgreSQL image.
2. It runs the same database server that `DATABASE_URL` reaches. Soldeck asks the server for its identity (its `system_identifier` and the time it started) once through `DATABASE_URL` and once inside the container, connected to the database named in `DATABASE_URL`, and the two answers must be equal.

What happens next:

- When both checks pass, this route is used even if `pg_dump` is installed on this computer, because the container's `pg_dump` always matches the server's version.
- If either check fails, Soldeck uses the `pg_dump` installed on this computer when there is one, because it connects through `DATABASE_URL` itself. Otherwise the backup stops and says what it found and what to do.
- The password reaches `psql` and `pg_dump` through the environment, never on the command line.
- The first folder's container must be running for the second folder's backups. See [Take a backup](backup-and-restore.md#take-a-backup).

## Two installs in one browser

Two Soldeck folders on one computer run on two ports, for example `127.0.0.1:3000` and `127.0.0.1:3001`. A browser keeps cookies per host name and ignores the port, so both installs see the same cookies. Each cookie Soldeck sets therefore has the port in its name:

- **The access cookie** (`soldeck_access_<port>`) that links the browser. Both installs use the same access key when you run them as the same user, so one link is enough for both. If one install keeps its key elsewhere (`SOLDECK_ACCESS_DIR`), each install has its own cookie, and linking one does not unlink the other.
- **The "hide sensitive details" choice** (`soldeck-sensitive-preferences-<port>`). Each install remembers its own choice and shows it from the first moment a page appears.
- **The GitHub setup cookie** (`soldeck_github_setup_<port>`), so two installs can connect GitHub at the same time.

Files in the private settings folder are shared the same way, because both installs run as your user. The access key is shared on purpose. **AI agent keys** (`agents.json`) are kept per install, by web port: each install lists, accepts and revokes only its own, so revoking a key in one install never cuts off the other install's agent. Note that an agent tool holds one connection named `soldeck`: connecting the same tool from the second install replaces the first install's connection in that tool (see [Connect an AI agent](ai-agents.md)).

After an upgrade, a browser that was linked before keeps working: the older `soldeck_access` cookie is still accepted. The first page of each install may hide more than you chose (sensitive details, and project IDs if you hid them before) until that page has read your choice again; it never shows more. A GitHub setup that was halfway through asks you to start again.

## Rebuilding an environment from its records copy

When another install is gone for good, its resources stay read-only here until you rebuild its environments from their records copies (**Project settings → Connection → Records from another install**). A rebuilt environment is treated like one from a copied database: every change asks first until you answer **Yes, this install replaces the original**, and that needs the old install id typed if it was seen running in the last 24 hours. See [Rebuild an environment from its records copy](rebuild-from-records.md).

## Claiming an orphaned resource ("This is mine")

When another install is gone for good and its environment has no records copy, you can claim a single Cloud Run service with **This is mine**. The steps and every check are in [Resources from another Soldeck install](existing-resources.md#resources-from-another-soldeck-install).

## Related pages

- [After a restore or copy of Soldeck's database](copied-database.md): copied databases, the take-over question and what Soldeck refuses.
- [Back up and restore Soldeck's database](backup-and-restore.md): taking and restoring backups, and what to answer after a restore.
- [Rebuild an environment from its records copy](rebuild-from-records.md): bringing back a lost install's environments.
- [Work with resources Soldeck did not create](existing-resources.md): adopting resources, and claiming another install's service.
- [ADR 0016](adr/0016-records-copy-in-project.md): why each environment keeps a records copy in its project.
