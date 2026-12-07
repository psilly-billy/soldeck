# Two Soldeck installs on one GCP project

Soldeck is a single-operator tool: each install is one clone with its own Postgres database. Two
installs can connect the same GCP project (for example a laptop install and a fresh test clone).
They mostly ignore each other. This page says what they share, what Soldeck guards, and the one
setup you must never use.

## What separates two installs

Every environment gets a random id when it is created, and that id is the only thing that keeps two
installs apart. The organization id is the same constant on every install.

- **State paths.** OpenTofu state, its lock, saved plans and the IAM ledger are stored under the
  environment id (`soldeck/<org>/<environment>/…` and `soldeck-artifacts/…/<environment>/…`). Two
  independent installs never write the same object.
- **Labels.** Everything Soldeck creates carries `managed-by=soldeck`, `soldeck-org`,
  `soldeck-env=<environment id>` and (from schema version 47) `soldeck-install=<install id>`. When
  `soldeck-install` is present it decides which install a resource belongs to.
- **Locks and history.** Every Soldeck lock, operation, audit entry and API lock lives in that
  install's own database. There is no lock across installs; project and bucket IAM writes are
  protected by GCP etags only.

## What they share

- **The project's records bucket.** A second install reuses the existing `<project>-soldeck-state`
  bucket instead of creating another one, and writes only under its own environment ids. It adds no
  access binding: each install reaches the bucket with its own Google account's project access.
- **The project's APIs and IAM.** Disconnecting a project in one install changes only that install's
  database; nothing in GCP is removed.

## What each install shows

- **Its own deployments** as usual.
- **The other install's resources, read-only.** A resource labelled `managed-by=soldeck` for an
  environment this install has never had is listed in its own group, "Managed by another Soldeck
  install", with no links. Its only action is **This is mine** (see below). The
  project overview and Settings → Connection say how many there are. The cost audit lists them
  as managed by another install, not as orphans.
- Resources of this install's own environments, including deleted environments it still has a
  record of, are never shown as another install's.

## Guards

- **No changes to another install's resources.** Adopting, deleting, emptying, starting, stopping,
  running, scheduling, rotating, editing traffic or domains, binding a database to a service, and
  database administration are all refused on the server and again in the worker, with "This
  resource is managed by another Soldeck install." The one exception is your explicit claim of an
  orphan (see "Claiming an orphaned resource" below).
- **APIs in use.** Turning off a project API that another install's services, jobs, databases,
  secrets or buckets use (or may use: builds, schedules, private networks) asks you to confirm
  first. The warning names the other install.
- **Buckets that hold Soldeck's records.** Before deleting a bucket, or any object in it, the worker
  lists `soldeck/` and `soldeck-artifacts/` (noncurrent versions included). If anything is there,
  Soldeck warns that the bucket holds Soldeck's records (possibly another install's) and that
  without them Soldeck no longer knows what it manages there. It deletes only after you confirm.
  Discovery also marks such buckets "Holds Soldeck records".

## Never run two installs from copies of one database

A restored backup or a copied database has the **same environment ids** as the original. Two
installs running from copies of one database share the same state objects, the same locks and the
same labels, so without a guard each one would treat the other's resources as its own, and a
teardown in one would destroy the resources the other is running.

- Restore a backup only into the install that **replaces** the original, after the original is
  stopped for good. Never run a restored copy alongside it.
- For a test or rehearsal, start a fresh install with an empty database, signed in with a Google
  account that has no access to production projects.

### How Soldeck detects a copied database

Each install has an **install id**: a random id created at its first start and kept in its
database (schema version 47). **Settings → Install** (the Settings link in the sidebar, `/settings`)
shows it, and `pnpm doctor` prints it.

- **Startup check.** The install also records a fingerprint of its Postgres database (the server's
  system identifier and the database's oid). If a later start finds a different fingerprint, the
  database was copied or restored: the install takes a **new** install id, keeps the old one in its
  history, and records "New install id (database copied)" in Activity. The environments in the
  database keep the id of the install that created them, so Soldeck knows they came from a copy.
- **Labels.** New resources also carry `soldeck-install=<install id>` (OpenTofu variable
  `install_id`). Existing resources get it the next time their environment is applied for another
  reason; Soldeck never applies only to add it, and a missing label is not shown as drift or as a
  pending change. Cloud Run revision templates keep the old three labels, so adding the label never
  rolls out a new revision. Cloud SQL instances are the
  exception: they get the label only when they are created. Cloud SQL refuses any settings change on
  a stopped instance, so adding the label later could fail a whole apply; existing databases keep
  their original labels and are recognised by their environment id, as before.
- **State marker.** After each successful apply, the worker writes
  `soldeck/<org>/<environment>/install.json` in the state bucket (`installId`, `environmentId`,
  `writtenAt`, `lastAppliedAt`). OpenTofu ignores it (it reads only `*.tfstate`), and a teardown
  removes it. Soldeck never overwrites a marker that names another install.

An environment is **from another install's database** when any of these is true:

1. it was created under another install id (this database is a copy);
2. its state marker names another install;
3. discovery finds a resource labelled with this environment's id and another install's id.

Such an environment shows a banner, and every change (apply, deploy, replace, delete, teardown,
operations, database administration) first asks you to confirm, on the server and again in the
worker: "This environment came from a copy of another Soldeck install's database (install
`<short id>`). The original install may still be running its resources." Confirm only when you are
sure the original install is not running. What stays a hard refusal is the part that protects the
records themselves: two installs never run OpenTofu on the same environment's state at the same
moment (the state lock).

Resources labelled with **this** install's id but for an environment this install has no record of
are shown read-only, as "this install's, environment not recorded".

### After a restore or copy: one question

When Soldeck finds environments created under an earlier install id, it shows one question at the
top of every page:

> **This database was restored or copied. Is this install replacing the original?**

It lists every earlier install with its environments (by project and environment name). Each
affected environment also shows a banner.

- **Yes, this install replaces the original.** One click, no ids to type. This install manages
  those environments again. If they came from several earlier installs, the one click takes over all
  of them, and says how many environments that is. Only do this if the original install is no
  longer running: two installs managing the same cloud resources will undo each other's changes.
  It changes only the database: this install takes back the original's id (the one it was most
  recently copied from), counts any other earlier ids as its own, keeps its own id as well (so
  nothing it created since is lost), and records "This install replaces the original" in Activity.
- **No, this is a copy.** The banner and the warnings stay on those environments, and you are no
  longer asked on every page. The answer is kept in the database for the whole install and
  recorded in Activity. It is reversible: **Settings → Install** still offers the take-over, and
  **Ask again on every page** brings the question back. A later restore or copy asks again.

The same take-over is available in a terminal:

```sh
pnpm doctor --take-over          # prints what it found, then asks "Take over all N environments? [y/N]"
pnpm doctor --take-over --yes    # confirms without the question (for scripts)
```

It uses the same database function as the web app, so the rules and the Activity entry are the
same (the actor is recorded as `pnpm doctor --take-over (<your OS user>)`). The default answer is
No. When stdin is not a terminal and `--yes` is not given, it refuses and says so.

#### When the previous install id must still be typed

If another install was **seen recently** on one of those environments, the original may still be
running, and one click is not enough. "Seen" means Soldeck recorded evidence of another install for
that environment (its state marker naming another install, or a resource labelled with this
environment and another install's id; see "How Soldeck detects a copied database") within the last
**24 hours** (`LIVE_INSTALL_WINDOW_HOURS`). Each new sighting refreshes the time. Then:

- the web app replaces the one-click button with a warning ("Another Soldeck install appears to be
  running") and a box to type the previous install id (or its 8-character short form);
- the server refuses a one-click request with HTTP 409 and code `install_live_marker`;
- `pnpm doctor --take-over` asks you to type the id instead of `y`, and refuses without a terminal,
  even with `--yes`.

Typing the id takes over that one earlier install. Only do it when you are sure the other install has
stopped for good.

### Forgetting a copied environment

If you do not want a copied environment in this install at all, open its
**Settings → Danger zone** and choose **Forget this environment** (typing its name to confirm). This
removes only Soldeck's record of it: its resource list, changes, deployments, teardowns and Blueprint
launches in this database. Work recorded for it that never ran here (waiting for approval, queued, or
needing recovery) is closed as failed or cancelled, so nothing can pick it up later. Nothing in
Google Cloud is changed, nothing is torn down and no state is touched; if the original install still
runs, it keeps managing those resources. Activity records "Forget environment (copied database)".

Every other change to a copied environment (apply, deploy, teardown, ordinary delete and so on)
asks you to confirm first. **Forget this environment** is refused on an environment that did not come from
another install's database: there, tear down its resources first, then delete it. If it was the last
environment of a connected project, the project gets a fresh `default` environment on the next visit.

### Existing databases and the install label

Databases that existed before install ids (schema version 47) never get the `soldeck-install` label
added to their existing resources just for this. That is by design: Soldeck never applies only to
add a label, and such resources are recognised by their `soldeck-env` label instead (see "Labels"
above). They get the label the next time their environment is applied for another reason, except
Cloud SQL instances, which keep their original labels.

### Refusals

A request that works on a copied environment answers HTTP 409 with code `confirmation_required` and
the warning `copied_database` until it is sent again with `confirmOverrides: ["copied_database"]`.
The database's guard trigger lets a confirmed request through and still stops an unconfirmed one
(HTTP 409, code `install_conflict`).

The confirmed answer is kept with the work it started (the change, teardown, deployment, operation,
database administration step or ownership change; schema version 51), so the worker and the
OpenTofu runner's state-marker check do not refuse later what you confirmed. Work started before the
environment came into conflict, and never confirmed since, is refused by the worker with the
sentence above. Automatic work nobody can be asked about (a deploy started by a GitHub push) is
refused too.

### Limits

- A file-level copy of the whole Postgres data directory keeps the fingerprint, so it is **not**
  detected. Treat it like any other copy: never run it alongside the original.
- Some hosted Postgres services do not expose the fingerprint. Copy detection is then off and the
  install id never changes on its own; `pnpm doctor` says so.
- A `pg_dump`/restore, including a Postgres major upgrade done that way, changes the fingerprint.
  After it, the install takes a new id and Soldeck warns before work on its environments until you
  answer **Yes, this install replaces the original** (or run `pnpm doctor --take-over`).

## Claiming an orphaned resource ("This is mine")

If the other install is gone for good (its database was lost, or it was shut down without tearing
its environments down), its resources stay here read-only and nobody can manage them. You can
claim one with **This is mine** on its row in "Managed by another Soldeck install". The same action
is offered for a resource labelled with **this** install's id but for an environment this install has
no record of.

**When it is safe.** Only when the install that made the resource will never run again. If it still
runs, both installs will try to control the resource and one can destroy what the other runs (two
OpenTofu states would own one resource). Claim only when that install is gone for good.

**What you choose.** One of this install's environments on the same project as the target (an
environment from another install's database asks you to confirm first, like any other change
there), and you type the resource's exact name. Only Cloud Run services can be claimed today, because only they can be adopted;
other types stay read-only and say so.

**What Soldeck checks.** The web app records the claim (who, the typed name checked on the server,
the target environment, the resource's `soldeck-env` and `soldeck-install` labels). The worker then
reads the project's state bucket (and this install's legacy `SOLDECK_STATE_BUCKET`, when it has one)
for `soldeck/<org>/<soldeck-env>/install.json`, before preparing the preview and again right before
importing:

- A marker naming another install: **refused**, with "Another Soldeck install (install `<short
  id>`, last applied `<date>`) still manages this resource's environment. Claim it only after that
  install is shut down for good. An install gives up an environment when it tears that environment down." There is
  no override.
- An object at that key that is not a readable marker, or a bucket Soldeck cannot read: **refused**.
  Soldeck never claims blind.
- Another install's label and no marker: allowed; the preview says no live install was detected.
- No install label and no marker (made before install ids existed): allowed; the preview says Soldeck
  cannot tell whether the install that made it is still running.
- A marker naming this install: allowed.
- That environment's `default.tfstate` still in the bucket is **not** a refusal (a removed install
  leaves its state behind); the preview mentions it.
- The worker also checks that the live service still carries exactly the labels the claim recorded.

**What it does.** A claim is an ordinary adoption: the usual preview (Import 1 · Create 0 · Update 0
· Destroy 0), then your confirmation, then an import into the chosen environment's isolated OpenTofu
state. Afterwards the service is an adopted managed service of that environment; it leaves the
"other install" group (and no longer locks its APIs) and does not come back on the next sync.

**What it does not change.** Nothing in GCP: the service's configuration and its labels (including
the old `soldeck-env` and `soldeck-install`) stay as they are. The other install's marker and
OpenTofu state in the bucket are not touched. Ordinary **Adopt** of another install's resource is
still refused, as is every other change to it (start, stop, delete, edit, bind and so on).

**Activity.** Each claim is recorded as "Claim resource ("This is mine")": requested, refused (with
the reason), succeeded or failed, with the labels, the target environment and the live check.
