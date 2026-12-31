# Soldeck internals: provider cache, locks and recovery

This page holds the detailed rules behind [How Soldeck works](how-it-works.md). Read it when you debug Soldeck or change its code; you do not need it to use Soldeck.

> **In short**
> - OpenTofu's Google provider is pinned by checksums and downloaded once into `.local/opentofu-providers`.
> - A worker that stopped in the middle of a change leaves a lock; a later worker removes it only when it can prove nothing still runs.
> - A resource Google made but OpenTofu did not record is taken into the records only when Soldeck can prove this change made it.
> - The preview names each setting a change would set again, and finds what changed outside Soldeck.
> - The records copy, reads and resends to Google Cloud, and which projects each account sees are on [Soldeck internals: records copy, reads and which projects you see](internals-records-and-reach.md).

## The Google provider and its cache

OpenTofu acts through a provider, a program it downloads from the OpenTofu registry. Soldeck uses `hashicorp/google`, version 7.21.0, for both of its modules.

**Pinned by checksums.**

- Each module folder in `infra/opentofu` has a lock file (`.terraform.lock.hcl`) in the repository. It records the provider's checksums for every platform the registry publishes it for, Linux, macOS and Windows on Intel and ARM included.
- Every `tofu init` runs with `-lockfile=readonly`. OpenTofu installs the provider only if its checksum is one of those, and never changes the lock file. A download that does not match is refused and nothing runs.
- OpenTofu stores the lock file it planned with inside the saved plan. It applies the plan only with a lock file that names exactly the same checksums, no more and no fewer. So Soldeck reads the lock file out of the saved plan and applies every preview with it. That covers a preview saved by an older Soldeck (whose lock file names the provider for your platform only) and an approved **This is mine** preview. A new preview is made with the lock file in the repository.

**Downloaded once.**

- The worker downloads the provider once, into `.local/opentofu-providers` in the Soldeck folder: a download of about 38 MB that unpacks to about 137 MB. Every later `tofu init` links to that copy. (The test suite moves the folder with `SOLDECK_PROVIDER_CACHE_DIR`.)
- Measured on Windows: a `tofu init` took 5.6 to 6 seconds with the download and 0.7 seconds with the copy. The copy works without a network connection.
- OpenTofu's cache is not safe for two `init`s at the same time, so the worker runs one `init` at a time; `plan` and `apply` still run in parallel. A second Soldeck process on the same folder waits for the first one's `init` too, and says so in its log after 5 seconds. If a worker stops in the middle of an `init` (a crash, a forced stop), the other one takes its turn over within about a minute.
- OpenTofu checks the cached copy against the lock file before it uses it. If the copy is damaged, for example by a download cut off half way, OpenTofu refuses it. The worker then removes that copy, downloads it again and runs `init` once more.
- You can delete `.local/opentofu-providers` while no change is running; the next change downloads the provider again. A running preview or apply uses the provider through a link into that folder, so deleting it then makes that change fail.

The decision record is [ADR 0015](adr/0015-pinned-provider-and-shared-provider-cache.md).

## Locks on a change

Three locks keep two pieces of work from changing the same thing at once. You cannot confirm past any of them.

| Lock | What it protects | Where it lives |
|---|---|---|
| One active change per environment | While a change is planning, waiting for approval, applying or waiting for your decision, Soldeck refuses another change to that environment. | Local database |
| Project lock | A running change locks its project, so other actions in that project wait. | Local database |
| OpenTofu's state lock | The recorded state. For every OpenTofu command that can change the records, Soldeck puts the lock object next to them in the records bucket, runs OpenTofu, and removes exactly that lock once the command has ended, also when Soldeck had to stop it. Another Soldeck worker, or OpenTofu run by hand, waits for that lock like for any OpenTofu lock. | Records bucket |

### When a worker stops in the middle of a change

A worker can be stopped while it changes Google Cloud: the computer crashes, loses power or sleeps, or the worker is ended in Task Manager. It cannot remove its lock then, and the OpenTofu program it started may even keep running for a while.

**How a later worker removes the lock.**

1. The lock names the worker and the install that took it. The worker also notes on this computer which OpenTofu program runs under it. The note is kept in `.local/tofu-lock-holders` in the Soldeck folder, which only your user account writes. When the note cannot be written, OpenTofu is not started. (The test suite moves the folder with `SOLDECK_LOCK_HOLDER_DIR`.)
2. A later worker of the same install on the same computer removes the lock once it can prove that nothing of that command still runs. Proof is one of these:
   - the operating system's boot ID shows the computer was started again since the note was written (never the clock, which can be wrong after a start), and no process with a noted number runs now;
   - neither that worker nor its OpenTofu program runs any more.
3. It removes exactly that lock, by its lock ID, so a lock someone takes in the meantime stays.

**When Soldeck leaves the lock alone.** A lock of OpenTofu run by hand, of another install or another computer, or one whose program Soldeck cannot prove has stopped, is never removed by itself. A change or a teardown that waits for recovery then offers **Release the lock and check again**. It releases exactly the lock it names once you confirm nothing else works on the environment. When Soldeck's note says the stopped worker's OpenTofu may still run, it says so first. See [OpenTofu's lock on the records is held](fix-opentofu.md#opentofus-lock-on-the-records-is-held).

**The change itself** waits for your decision (status **Needs your decision**). **Check again and continue** makes a fresh plan against Google Cloud:

- If Google Cloud already has everything the change needed, the change is finished.
- If something is not done yet, the change ends and says what is done and what is left. Make the change again to finish it.
- Nothing is applied by the check itself.

### Resources Google made that OpenTofu did not record

The Google provider records a new resource only once Google's create operation finishes. If that operation fails or takes longer than the provider waits (a Cloud SQL instance can), or OpenTofu is stopped while it waits, Google may still make the resource.

After such an apply, when a new plan wants to create a resource of one of eleven covered fixed-name kinds again, Soldeck asks Google for it by name:

- **Eight kinds with a creation time (eligible for `tofu import`):** Cloud SQL instances, Cloud Storage buckets, Cloud Run services, Cloud Run jobs, Secret Manager secrets, global IP addresses, VPC networks and VPC subnets.
- **Three kinds with no creation time (checked by name, never taken over automatically):** Pub/Sub topics, Cloud Scheduler jobs and service accounts.

Other resource kinds (such as load balancer parts, firewall policies, DNS zones and alerts) are not covered by this check. Labels alone do not prove that the change made a resource: a Cloud SQL clone, for example, copies its source's labels. So Soldeck takes a covered resource into the records with `tofu import` only when all of these hold:

- it carries this environment's and this install's ownership labels (by the same rule as everywhere else in Soldeck);
- Google's creation time of the resource lies within the apply that tried to create it;
- Google did not refuse that apply with "already exists".

That way the change can finish, trying again does not fail with "already exists", and deleting the resource in Soldeck deletes it in Google.

- A resource of that name that is not this environment's is never taken over; the message names it.
- One with this environment's labels that Soldeck cannot prove the change made is left alone too, and the message says that it may be a copy. That covers one made before or after that apply, and a kind with no creation time, such as a service account, a Cloud Scheduler job or a Pub/Sub topic.
- Soldeck asks only for names an unfinished change tried to create, so a new resource costs no extra step.

## How the preview is worded

[How Soldeck works](how-it-works.md#the-log-and-activity) shows an example preview. Soldeck reads its lines from the saved plan, so they are what the apply does. The rules:

- Each resource is named by the name you gave it, also one the change deletes. A service's or job's own service account and access grants are named by that service or job.
- A setting Soldeck has no plain name for is counted ("and 1 other setting"), never left out and never shown by its internal name. That includes a change deep inside a setting Soldeck does name (a part of a volume or a network setting it does not read). An update that changes something always has at least one line under it.
- Lists whose order matters (a container's command and arguments, environment variables) are compared in order. When only the order changed, the line says so ("Environment variables: order changed").
- Environment variables are named, never their values ("Environment variables: adds LOG_LEVEL; changes MODE"). A variable that reads a Secret names the Secret and its version ("changes DB_PASSWORD (the Secret db-password, version latest → 3)"), never the value. A container command or arguments, and any value OpenTofu marks sensitive, read "changed".
- A setting that only matters while another one is on reads "not used" when that one is turned off ("Storage increase limit: 50 GB → not used"). When it was off before and after, the change is counted.
- A line break inside a value (a description, for example) is shown as a space.
- A value Google Cloud decides only while applying reads "known after the change". A resource being replaced lists what the change sets, not every value the new resource gets later, and says why when the plan says so ("Replaced because Google Cloud cannot change range size in place.").
- Values Google Cloud keeps for itself (etags, timestamps, revision names) and the image of the last deploy are never listed.
- A setting that was also changed outside Soldeck is not listed under its resource: the sentence about the outside change covers it.
- The fake cloud (`SOLDECK_USE_FAKE_CLOUD=true`) words its preview the same way, from the settings before and after.

## How the preview finds outside changes

[How Soldeck works](how-it-works.md#the-log-and-activity) shows what the preview says. This is how Soldeck knows.

- Before planning, OpenTofu reads every resource from Google Cloud and records each setting that differs from what Soldeck last applied. Every such setting the change would set again, on any resource and for any setting, is named in the preview and makes the change wait, also in an environment that does not review its changes.
- Your own edit in Soldeck, and values Google Cloud keeps for itself (etags, timestamps, revision names of Soldeck's deploys), never count.
- The sentence names the setting in plain words and, where Soldeck has a plain name and the value can be shown, gives both values. Settings without a plain name are counted ("2 settings Soldeck does not show by name were changed outside Soldeck"). No sentence shows an internal setting path.
- A database's storage that Google Cloud grew by itself, while automatic storage increase is on, is not called an outside change.

### What an unfinished change left behind

An earlier change that failed, stopped or was abandoned may have left something in Google Cloud. The next change plans every other resource from its last successful settings, so it would delete what such a change made and set back what it wrote.

1. To tell that apart from your own edit, Soldeck also plans the change as if each unfinished change had finished: its settings in place of the last successful ones, read from nothing live.
2. It compares the two plans.
3. Each piece the change deletes, makes again or replaces, and each setting it changes from exactly the value the unfinished change set, is named in the preview with how to keep it (discard the change and save that resource again). The change waits for you.
4. Every piece of a resource Soldeck never finished making is named the same way.

Known limits:

- When a resource has several unfinished changes on record, only the latest is compared, so something only an earlier one wrote is not named.
- A value Google Cloud decides only while applying cannot be compared and is not named.
- If Soldeck cannot make the second plan, the preview says so in a sentence and the change waits without naming the pieces.

## Related pages

- [Soldeck internals: records copy, reads and which projects you see](internals-records-and-reach.md).
- [How Soldeck works](how-it-works.md): the parts and the path of a change.
- [Safety and permissions](safety-and-permissions.md): approval, warnings and refusals.
- [Fix a problem](troubleshooting.md): what to do when something stops.
- [Settings, commands and environment variables](settings.md): the folders and variables named here.

