# Security

How Soldeck acts in your Google Cloud projects, who can reach it, what it stores, how to sign out or remove it, and how to report a vulnerability. The full security model is in two pages: [who can reach Soldeck](docs/security-access.md) and [what it changes](docs/security-changes.md).

> **In short**
> - Soldeck runs on your own computer and acts as your own Google account. There is no hosted service, no Soldeck account and no Soldeck service account.
> - Only this computer, and on it only your operating-system user, can reach Soldeck: it listens on 127.0.0.1 and every request must carry an access key only you can read.
> - Google Cloud IAM is the only permission system. Soldeck's confirmations stop mistakes, not people.
> - Nothing leaves your computer except calls to Google Cloud (and to GitHub and public image registries, if you use them), plus an unauthenticated GitHub Releases check for newer Soldeck versions (about once a day, more often after a failed check or when you press **Check now**; turn off with `SOLDECK_UPDATE_CHECK=off`).
> - Report a vulnerability privately through this repository's **Security** tab.

The diagram shows where Soldeck keeps things: on this computer, and in each project you manage.

```mermaid
flowchart LR
  subgraph computer["This computer (only your user)"]
    db["Soldeck's database"]
    backups["backups/"]
    env[".env"]
    key["Access key folder"]
    local[".local/"]
    gcloud["gcloud sign-in file"]
  end
  subgraph project["Each project you manage"]
    bucket["Records bucket:<br/>state, previews,<br/>records copy, install file"]
    resources["Your resources and<br/>their service accounts"]
  end
  computer -->|"calls as your Google account"| project
```

## Soldeck acts as you

- **Identity.** Soldeck uses gcloud's application default credentials on the machine it runs on: the account you signed in with through **Sign in with Google** (which runs `gcloud auth application-default login`), the file named by `GOOGLE_APPLICATION_CREDENTIALS`, or, on a Google Cloud VM, the VM's service account. Every call to Google Cloud is made as that account. There is no Soldeck service account and no key.
- **Permissions.** Soldeck can do exactly what your account can do, in every project your account can reach, and nothing more. It has no roles of its own. It reads your permissions in each project (`projects.testIamPermissions`, read-only) only to turn off controls Google would refuse anyway, with "Your Google account doesn't have `<permission>` in `<project>`." If Google refuses an action, Soldeck shows Google's reason.
- **Scope of the sign-in.** gcloud's application sign-in grants the `cloud-platform` scope. Anything holding that sign-in can do anything your account can do in Google Cloud, not only what Soldeck's pages offer.
- **Audit.** Cloud Audit Logs in your projects show your own account for every change Soldeck makes. Soldeck's Activity records the same account.
- **Background work.** While Soldeck runs, its worker also acts as you when nobody is looking: scheduled checks for outside changes, GitHub branch polling and deploys, and changes you approved earlier. It works only on projects your account can reach.

### Who can reach Soldeck

A request Soldeck accepts acts as you. So Soldeck serves only the computer it runs on, and on that computer only your user account. No setting opens it to another machine.

- **This computer only.** Soldeck listens on 127.0.0.1, answers only the names `127.0.0.1`, `localhost` and `[::1]`, and refuses requests started by any page other than its own.
- **Your user only.** Every request must carry an access key kept in a file only your operating-system user can read. A browser gets it once, from a one-time link: see [Link your browser once](docs/signing-in.md#link-your-browser-once).
- **Request size.** A request body is read through one function with a limit: 64 KiB unless the route sets its own: 512 KiB for starting an operation and for a Secret (a 64 KiB value can take up to 384 KiB once written as JSON), 1 MiB for a Service, a Job or a GitHub deploy (their environment variables are limited to 512 KiB together). No route may set more than 1 MiB. A larger body is answered with HTTP 413 before the route sees it.

Every protection, and what the key does **not** protect against (software running as you, other local web servers), is in [Security: who can reach Soldeck](docs/security-access.md#who-can-reach-soldeck).

### What another Google account sees on the same computer

Soldeck has one signed-in Google account at a time. Another account signed in on the same install sees only the projects it can reach, and the server enforces it on every request. This keeps Soldeck in line with Google; it does not make a shared computer safe, because all accounts share one local database. The rules, and the six things a hidden project can still give away: [Security: what another account sees](docs/security-access.md#what-another-google-account-sees-on-the-same-computer).

## What Soldeck changes in your projects

Signing in, choosing a project, syncing and looking things up change nothing in Google Cloud. The first change in a project creates one private records bucket; after that Soldeck creates, changes or deletes only what you asked for. A change that waits for approval reaches Google Cloud only after you approve it, and confirmations stop mistakes, not people. What each action changes, what an approval covers, and how secrets and images are handled: [Security: what Soldeck changes](docs/security-changes.md).

## What Soldeck stores

**On your computer:**

| What | Where | Who can read it |
|---|---|---|
| Soldeck's database: projects, environments, managed resources and their settings, discovered resources, deployments, operations, Activity, the signed-in account's email and sign-in time, and short-lived copies (15 minutes) of that account's permissions and reachable projects | The Docker volume `postgres-data`, or your own `DATABASE_URL` | Anyone who can read `.env` or use Docker on this computer. The bundled database listens on 127.0.0.1 only, with a random password per install. Secret **values** are never stored: only that a value exists and its version number. Projects stay until you disconnect them, whoever is signed in. |
| `.env`: your settings and the bundled database's password (no Google sign-in secret) | The Soldeck folder (git ignores it) | You only: mode `600` on macOS and Linux, on Windows an access list with only you, the file's owner, SYSTEM and Administrators, set by `pnpm setup:local` and `pnpm start`; `pnpm doctor` warns otherwise. `apps/web/.env.local`, `.env.production.local` and `.env.development.local` are kept private the same way when they exist. Installs from before per-install passwords used one that was the same everywhere; `pnpm doctor` warns until `pnpm setup:local` replaces it. |
| Backups of Soldeck's database: by hand, daily, and before each schema upgrade | `backups/` in the Soldeck folder | You only (mode `700`/`600`, or a Windows access list read back as security ids). A backup holds everything except the database user's password; copy it only to places you trust. Details in [Backup and restore](docs/backup-and-restore.md#who-can-read-the-backups). |
| The access key, unused one-time links (only their SHA-256) and a mark that a browser was linked | Your user account's settings folder (above) | You only. On macOS and Linux a link Soldeck opens passes through a file there only you can read, deleted after a minute. Deleting the folder, or `pnpm access-link --reset`, means a new link in each browser. |
| Temporary working folders for changes | `soldeck-plans` and `soldeck-work` in the system temp folder (or `SOLDECK_PLAN_DIR`, `SOLDECK_WORK_DIR`) | You only (mode `0700`/`0600`; on Windows your temp folder's protection). Each change's folder is deleted when it finishes; one left by a crash is deleted once a day old. |
| OpenTofu's provider cache, lock notes and update-check cache | `.local/opentofu-providers`, `.local/tofu-lock-holders` and `.local/update/check.json` in the Soldeck folder | You only on macOS and Linux. |
| Your Google sign-in | gcloud's own `application_default_credentials.json` | It holds a refresh token: protect it like a password. Other Google tools on this computer use it too. |

- **No Google tokens on disk.** Soldeck keeps access tokens in memory only.
- **Backups through a database container.** Before a backup goes through a container, Soldeck checks that its server has the same identity (system identifier and start time) as the one `DATABASE_URL` reaches; another folder's container that fails, or is not the only official PostgreSQL container on the port, is never used. The password reaches `psql` and `pg_dump` through the environment of `docker exec`, never a command line.
- **What OpenTofu is given.** Soldeck starts OpenTofu in one place with a short list of environment variables: what a program needs to start, find its temp and home folders, and use your proxy.
  - Soldeck's database address, GitHub secrets, and every `GOOGLE_*`, `CLOUDSDK_*`, `TF_*` and `AWS_*` variable are not passed; Soldeck sets only `TF_PLUGIN_CACHE_DIR` for `tofu init`.
  - OpenTofu never looks for credentials on the computer. It uses the signed-in account's token, which is never a command-line argument and is not saved in OpenTofu's settings or a saved preview.
  - A preview made while Soldeck signed in with a file is not applied after it signs in without one.
  - Every command has a time limit; when it runs out or is cancelled, Soldeck stops it and everything it started.
- **OpenTofu's lock on the records.** Soldeck takes it itself. Details: [OpenTofu's lock on the records is held](docs/fix-opentofu.md#opentofus-lock-on-the-records-is-held).
  - It removes only the exact lock object (by generation) its own command created, after that process exited.
  - It also removes a lock of a stopped worker of this install on this computer, once it can prove nothing of it still runs: boot ID or process checks, never the clock. When its note cannot be written, OpenTofu is not started.
  - A lock of another install, of OpenTofu run by hand, or anything it cannot identify, is never removed by itself. You can release it with **Release the lock and check again** after confirming nothing else works on the environment, and that release fails if the lock changed.
  - Records deleted with an environment take the lock object with them.
- **The OpenTofu provider is pinned by checksum.** It runs with your access token. The lock files in `infra/opentofu/*/.terraform.lock.hcl` name its checksums for every platform, every `tofu init` runs with `-lockfile=readonly`, and the cached copy is checked against them before each use (Soldeck removes one that does not match). A saved preview is applied with the lock file inside its plan. See [ADR 0015](docs/adr/0015-pinned-provider-and-shared-provider-cache.md).
- **On Windows, system programs are started by full path.** Windows PowerShell (with only its own modules folder) and taskkill run from the Windows folder, whatever shell started Soldeck and whatever is on PATH.
- **Dependencies and CI.** CI audits the packages Soldeck runs with (`pnpm audit --prod`, failing on a high or critical advisory) and pins every GitHub Action to a commit; the bundled PostgreSQL image is pinned to a digest; installs use `pnpm install --frozen-lockfile`.
- **What a failed change says.** The stored message of a failed OpenTofu command or Google call has tokens, keys, passwords, signed-URL parameters, people's email addresses and paths on your computer removed, and is cut at 1,000 characters. The terminal keeps the full output without secrets.

**In each project you manage:**

- **Soldeck's records bucket.** It holds Soldeck's record of every resource it manages (their full configuration, including plain environment variable values, but not secret values), change previews waiting for approval, progress records, a small file per environment naming the install that manages it, and a copy of each environment's records (`records.json`: names, resource settings, plain environment variables, repository and branch; never secret values, tokens, users or emails). The copy and the install file also hold a random instance id of the writing database and when it was last seen running. Soldeck does not encrypt the copy: anyone who can read the bucket can read it, as they can read the OpenTofu state.
- **Two copies of one database cannot both change an environment.** A database restored from an older backup cannot quietly delete what was made after the backup, and two databases with one install id cannot both change it: changes stop until you decide, with no "Are you sure?" to click through. The worker checks the install file's instance id before every plan, apply and teardown. Labels on Google resources are not trusted as proof that another install runs or stopped.
- **Rebuilding an environment from its records copy** only reads the bucket and writes this install's database; it never writes, moves or deletes objects in Google Cloud. A rebuilt environment counts as one from another install until you take it over; when that install was seen running in the last 24 hours (dated by Google's clock, never by a label alone), the take-over needs its id typed.
- **The resources you create**, with the service accounts Soldeck creates for them.

## Update check

By default, Soldeck checks whether a newer release is available by sending one unauthenticated request to `https://api.github.com/repos/psilly-billy/soldeck/releases?per_page=20`, only when Soldeck is open, run by `pnpm start`, or run by `pnpm doctor`. How often:

- **About once a day** while the last answer is good.
- **After a failed check**, again an hour later (six hours later when GitHub answers "not found").
- **When you press Check now** in **Settings → Updates**, at most once a minute.

- **What is sent.** Only the request itself, with the headers `User-Agent: soldeck-update-check` and `Accept`, and `If-None-Match` carrying the ETag of GitHub's previous answer, so GitHub can answer "not changed". No installed version, install id or account data is sent; GitHub sees your IP address.
- **While the repository is not public**, GitHub answers "not found" and the check reports that it could not check.
- **Turn it off.** Add `SOLDECK_UPDATE_CHECK=off` to `.env` in the Soldeck folder and restart Soldeck. When turned off, Soldeck makes no update-check requests.

## Sign out and revoke

- **Sign out** (account menu): Soldeck forgets who you are and the permissions it read, and asks Google again which projects the next account can reach. gcloud stays signed in, so **Sign in with Google** can continue as the same account.
  - Background work pauses until you sign in: nothing new starts, queued work waits, running jobs finish.
  - GitHub pushes meanwhile are not deployed until you sign in. With polling, the next check after sign-in deploys the latest commit. With a webhook receiver they wait in its Pub/Sub subscription as long as it keeps messages (7 days as set up by the [receiver guide](infra/github-webhook/README.md), 31 days at most) and are lost after that ([pushes while you are signed out](docs/github-app.md#pushes-while-you-are-signed-out)).
  - The same happens when gcloud switches to another account, until you confirm it in Soldeck.
- **Sign out and revoke** (account menu, asks first): also runs `gcloud auth application-default revoke`, which revokes the sign-in at Google and deletes gcloud's application sign-in file. Every other tool that uses that sign-in is signed out too. `gcloud auth login` is not affected.
- **By hand:** `gcloud auth application-default revoke` does the same. You can also remove the access on your Google account's security page (Third-party apps with account access), where gcloud's application sign-in appears as "Google Auth Library".

Signing out changes nothing in your projects. The resources Soldeck created keep running.

### Remove Soldeck completely

1. **Decide what happens to the resources Soldeck created.** To remove them, tear down each environment first (the environment's **Settings → Danger zone**). To keep them, skip this: they keep running without Soldeck.
2. **Disconnect each project** (the project's **Settings → Danger zone**). Its Activity history stays in your local database.
3. **Soldeck's records bucket.** Keep it if you might manage the project with Soldeck again, or while Soldeck-managed resources still run: it is the only record of what Soldeck manages, and without it Soldeck cannot change or tear them down later. Once you are sure, delete it with every object version:

   ```sh
   gcloud storage rm --recursive gs://PROJECT_ID-soldeck-state
   ```

   If the bucket has a soft delete policy, Cloud Storage keeps deleted objects for that period.
4. **Other things Soldeck made in each project**, if you no longer need them. They stay when an environment is torn down, because other environments may use them:
   - the Artifact Registry repositories `soldeck` (GitHub builds), `soldeck-ghcr` and `soldeck-quay` (pulled public images), in each region used: `gcloud artifacts repositories delete REPOSITORY --location REGION --project PROJECT_ID`;
   - the GitHub source bucket: `gcloud storage rm --recursive gs://PROJECT_ID-github-app-source`;
   - the webhook receiver, if you deployed one: its Cloud Run service, service account, Pub/Sub topic and subscription, and Secret Manager secret.
5. **Optional.** The APIs Soldeck turned on can stay on; they cost nothing on their own. If you used GitHub deploys, uninstall the GitHub App from your GitHub account or organization.
6. **The old service account**, if a project still has one from an earlier version: see [upgrading from the service-account model](docs/upgrading.md#upgrading-from-the-service-account-model).
7. **On your computer.**
   1. **Sign out and revoke** (above), then stop Soldeck (Ctrl-C).
   2. `docker compose down -v` in the Soldeck folder removes the local database and its volume.
   3. Delete `.env`, `backups/` and `.local/` in the Soldeck folder (or the whole folder).
   4. Delete the access key folder: `%LOCALAPPDATA%\Soldeck` on Windows, `~/Library/Application Support/Soldeck` on macOS, `~/.config/soldeck` elsewhere, or the folder `SOLDECK_ACCESS_DIR` named.
   5. Delete `soldeck-plans` and `soldeck-work` from the system temp folder, if they are there.

## Reporting a vulnerability

Report vulnerabilities privately through GitHub: open this repository's **Security** tab and choose **Report a vulnerability**. For bugs and feature ideas that are not security issues, open an issue or a pull request.

Please include what you found, how to reproduce it, and what an attacker could do with it. Do not open a public issue for a vulnerability. We aim to acknowledge a report within a few working days.
