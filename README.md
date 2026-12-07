# Soldeck

Soldeck is a control plane for your own Google Cloud projects. You run it on your own computer and manage GCP projects your Google account can reach. It is for one person; there is no hosted service.

**Soldeck uses your own Google login and nothing more.** It acts as you. It can do exactly what your Google account can do in Google Cloud, and nothing else. Google Cloud IAM is the only permission system: Soldeck has no roles or permissions of its own, and it creates no service account to act through. When your account lacks a permission, Soldeck shows the control turned off with the reason ("Your Google account doesn't have `run.services.update` in Shop."). Soldeck stores no tokens or passwords: your sign-in stays in gcloud's own credential file on your machine.

- [Upgrading](docs/upgrading.md): how to move to a newer version, including [from the service-account model](docs/upgrading.md#upgrading-from-the-service-account-model) of earlier versions.
- [Security](SECURITY.md): what Soldeck does in your projects, what it stores, how to sign out and revoke, and how to report a vulnerability.
- [Contributing](CONTRIBUTING.md): development setup, tests and conventions.
- [Changelog](CHANGELOG.md) and [licence](LICENSE) (Apache 2.0).

## Quick start: run Soldeck locally

### What you need

| Tool | Version | What it is for |
|---|---|---|
| [Node.js](https://nodejs.org/en/download) | 22.13 or later in the Node 22 line | Runs the web app and the worker. |
| [pnpm](https://pnpm.io/installation) | 11 | Installs dependencies and runs the commands below. `corepack enable` gives you the right version (on Linux, when Node is installed system-wide: `sudo corepack enable`). |
| [Docker](https://docs.docker.com/get-docker/) with Compose v2 | any current version | Runs the local PostgreSQL database. Docker must be running, and on Linux your user must be in the `docker` group. Not needed if you use your own PostgreSQL (see [Settings](#settings)). |
| [Google Cloud CLI](https://cloud.google.com/sdk/docs/install) (`gcloud`) | any current version | Soldeck uses it to sign you in with Google. You do not need to sign in beforehand. |
| [OpenTofu](https://opentofu.org/docs/intro/install/) (`tofu`) | any current version | Creates and changes resources. Needed only when you deploy. |
| A Google account | | With access to at least one GCP project. To deploy, the project needs billing enabled and your account needs the permissions for what you deploy (Owner covers everything; Editor covers most, but not changing access). |

You do not create a service account, grant roles or fill in any setting before the first start.

### Start

```sh
git clone https://github.com/psilly-billy/soldeck.git soldeck
cd soldeck
```

Then run the installer. It checks for the tools above, offers to install the missing ones, downloads Soldeck's own dependencies (they are not part of the repository) and prepares the local database:

```sh
# Windows
powershell -ExecutionPolicy Bypass -File install.ps1

# macOS and Linux
./install.sh
```

```sh
pnpm start
```

The installer asks before it installs each tool (add `-Yes` on Windows or `--yes` on macOS and Linux to skip the questions). It uses winget on Windows and Homebrew on macOS. On Linux it installs pnpm and prints the official install page for anything else that is missing. You can run it again at any time. If you already have the tools, `pnpm install` followed by `pnpm setup:local` does the same.

Then open http://127.0.0.1:3000.

1. **Sign in with Google.** The first screen has one button. Soldeck starts gcloud's sign-in (`gcloud auth application-default login`), which opens Google's sign-in page in your browser. Sign in and allow access. If gcloud on this computer is already signed in, Soldeck offers "Continue as <your email>" and "Use a different account". If the browser does not open, Soldeck shows the link and the command to run yourself.
2. **See what you can reach.** Soldeck lists your organisations, folders and every project your account can see, and what your account can do in each (full control, partial or read-only). It only reads: it asks Google which permissions you hold, and changes nothing.
3. **Choose the projects to manage.** Choosing a project changes nothing in Google Cloud. A project where you can only look can be chosen too; Soldeck then shows everything and turns off the controls that need more access.
   Or **create a project**: give it a name and a project ID, choose where it goes (an organisation, a folder, or no organisation) and, if you want, a billing account. Soldeck shows what it will create, creates the project as you, and then manages it.
4. **Deploy.** The first change in a project creates one private bucket there for Soldeck's records (see [What Soldeck changes in your projects](#what-soldeck-changes-in-your-projects)).

The commands:

- `pnpm setup:local` checks the tools above and prints the exact fix for anything missing. It creates `.env` from `.env.example` when there is none (it never changes an existing `.env`), and starts PostgreSQL in Docker. You can run it again at any time. (It is not called `pnpm setup` because pnpm already has a command with that name.)
- `pnpm start` runs the web app and the worker in one terminal. Their output is prefixed `[web]` and `[worker]`. Ctrl-C stops both and waits until they have exited (press Ctrl-C again to force it). If one of them exits, the other is stopped too. It prints "Soldeck is ready" when the app is up.
- `pnpm doctor` re-runs the checks without changing anything. It also checks the database schema, whether the web app and worker are running, and which Google account Soldeck would act as. `pnpm doctor --project <project-id>` also says what that account can do in the project (read-only). After restoring or copying the database, `pnpm doctor --take-over` makes this install replace the original (it asks first; see [docs/multiple-installs.md](docs/multiple-installs.md)).
- `pnpm backup` writes a backup of Soldeck's database to `backups/` and prints how to restore it. It only reads. Run it before every upgrade; see [docs/upgrading.md](docs/upgrading.md).

You can still run the two processes in separate terminals: `pnpm dev` (web app) and `pnpm worker`.

The web app and the worker create the database tables when they start. The web server only listens on 127.0.0.1, and Soldeck refuses requests that do not come from this computer: see [signing in](docs/signing-in.md).

### How Soldeck uses your Google login

Soldeck uses gcloud's **application default credentials** on this computer: the sign-in that `gcloud auth application-default login` writes. That is a different sign-in from `gcloud auth login`, which only the `gcloud` command itself uses. The two can be different accounts. Soldeck's sign-in screen offers the second one too, only in case you also use the `gcloud` command yourself.

Where Soldeck looks, in this order:

1. the file named by `GOOGLE_APPLICATION_CREDENTIALS`, if that variable is set;
2. gcloud's file: `%APPDATA%\gcloud\application_default_credentials.json` on Windows, `~/.config/gcloud/application_default_credentials.json` elsewhere (or inside `CLOUDSDK_CONFIG`, if you set it);
3. on a Google Cloud VM, the VM's own service account.

Soldeck reads that sign-in and asks Google for short-lived access tokens, which it keeps in memory only. If the sign-in changes on disk (you switched account or signed out with gcloud), Soldeck notices without a restart and asks you to sign in again.

Everything Soldeck does in Google Cloud is done as you. Cloud Audit Logs show your account, not a Soldeck account. Background work (scheduled checks for outside changes, GitHub branch polling, changes you approved) also runs as you, while Soldeck is running and you are signed in.

**You see only the projects your account can reach.** Soldeck shows a project only while the signed-in Google account can reach it in Google Cloud. If you sign in as another account, the projects the first account added are not shown unless the new account can reach them too, and background work leaves them alone. Nothing is deleted: Soldeck keeps its records of those projects, and they are back, with their history, when an account that can reach them signs in. This keeps Soldeck in line with Google; it does not hide anything from somebody who can use this computer (see [SECURITY.md](SECURITY.md#what-another-google-account-sees-on-the-same-computer)).

**Sign out** (the account menu) makes Soldeck forget you and pauses background work until you sign in again; gcloud stays signed in. **Sign out and revoke** also removes gcloud's application sign-in from this computer, which signs out every other tool that uses it. See [SECURITY.md](SECURITY.md#sign-out-and-revoke).

### What Soldeck changes in your projects

- **Choosing a project: nothing.** Soldeck only reads.
- **Creating a project** creates the project and, if you chose a billing account, links it to the project. Nothing else: no bucket, and no APIs are turned on. Your account needs `resourcemanager.projects.create` where the project goes, and `billing.resourceAssociate` on the billing account. Most resources need billing, so without a billing account most things you deploy into the project fail until you link one.
- **The first change in a project** creates a private bucket, `<project-id>-soldeck-state`, where Soldeck keeps its record of what it creates there. The operation's log says so. Your account needs `storage.buckets.create` for this.
- **A deploy** turns on the Google Cloud APIs it needs (for example Cloud Run), and the operation's log names each one. It creates the resources you asked for, and a service account for each service or job, with only the access that workload needs.

- **Deleting a project** (Project settings → Danger zone → **Delete project**) asks Google to delete the project itself, with everything in it, as you. Soldeck allows it only when nothing it manages is left in the project. Google keeps a deleted project for 30 days; until then **Restore** on the Projects page brings it back, though some data may already be gone and billing has to be linked again. Your account needs `resourcemanager.projects.delete`, and `resourcemanager.projects.undelete` to restore.
- **What Soldeck did not create** (services, jobs, databases, secrets, buckets and Cloud Scheduler jobs it finds in the project) is listed as "Existing in GCP". Soldeck never changes it on its own; **Delete from Google Cloud** deletes one after you confirm.

Each change is done as you, so Google refuses what your account may not do. Soldeck then shows Google's reason in plain words.

### Safety checks are confirmations

Soldeck adds no restrictions on top of Google Cloud. Where an action is risky but allowed (deleting the bucket with Soldeck's records, changing a Protected Environment, turning off an API something still uses, granting Owner, giving access to an identity from outside Google), Soldeck asks "Are you sure?" and lists what could go wrong. You can continue anyway. Typing a name to confirm a delete stays as it is. A few checks protect Soldeck's own records and stay hard: only one change at a time per environment, and OpenTofu's state lock. When something you ask for has to wait for a change that is still running in the same project, Soldeck says so ("Waiting for the change that adds the database orders-db to finish in My project."), links to that change, and carries on by itself when it has finished. You can stop waiting; nothing has been changed until then. For API clients this is HTTP 409 with code `waiting_for_change`, a `Retry-After` header and a `waitingFor` object (`kind`, `id`, `label`, `href`): send the same request again.

**Disconnect** removes a project from Soldeck's list. Its Activity history is kept. Nothing changes in Google Cloud. **Delete project** is a different thing: it deletes the project in Google Cloud.

### Settings

All settings live in one file, `.env` in the repo root. The web app, the worker and Docker Compose all read it. `.env.example` lists every local setting with a comment; none is needed for a first run. If you also have `apps/web/.env.local`, the web app reads that file first, and its values win.

- **Database port.** Set `SOLDECK_DB_PORT=5440` (default 5439). Then run `pnpm setup:local` again to recreate the container on the new port.
- **Your own PostgreSQL.** Set `DATABASE_URL=postgres://user:password@host:port/db`. The user needs to be able to create tables. `pnpm setup:local` then skips Docker.
- **Web port.** Set `SOLDECK_WEB_PORT=3001` for `pnpm start` (or run `pnpm start --port 3001`). With `pnpm dev`, use `pnpm dev --port 3001`.
- **OpenTofu not on PATH.** Set `SOLDECK_TOFU_BIN` to the full path of the `tofu` binary.
- **Privacy on screen.** Soldeck blurs personal and account details (email addresses, organisation, folder and billing account IDs, local file paths, database addresses and GitHub account names) by default so screenshots and screen recordings stay clean. Click any blurred value (or press Enter or Space) to show it. Use the account menu to switch hiding on or off at once, or open **Settings → Privacy on screen** to also hide GCP project IDs (including in browser tab titles). These choices stay in your browser only and are not a security feature.

### Running a second copy

You can run a second copy of Soldeck, for example another clone on the same machine. Before `pnpm setup:local`, copy `.env.example` to `.env` in that copy and set its own `COMPOSE_PROJECT_NAME`, `SOLDECK_DB_PORT` and `SOLDECK_WEB_PORT` there. Both copies use the same Google sign-in on this computer. Two copies can manage the same GCP project. Each copy manages only what it deployed and shows the other copy's resources read-only. Never run two copies from copies of the same database. See [multiple installs](docs/multiple-installs.md).

### Troubleshooting

Run `pnpm doctor` first. It names the problem and the fix. Common cases:

- **`Port 3000 is already in use`** (from `pnpm start`), or Docker reports **`Bind for 127.0.0.1:5439 failed: port is already allocated`**: another program uses the port. Set `SOLDECK_WEB_PORT` or `SOLDECK_DB_PORT` in `.env` to a free port, then run `pnpm setup:local` and `pnpm start` again.
- **`PostgreSQL is not running on 127.0.0.1:5439`**: start Docker, then run `pnpm setup:local` (or `docker compose up -d --wait`).
- **`permission denied on the Docker socket`** (Linux): add yourself to the `docker` group with `sudo usermod -aG docker $USER`, log out and back in, then run `pnpm setup:local` again. Or skip Docker and set `DATABASE_URL` to a PostgreSQL you already have.
- **The sign-in screen says gcloud is not installed**: install the [Google Cloud CLI](https://cloud.google.com/sdk/docs/install), then reload the page.
- **`Soldeck is not signed in to Google`** or **`Your Google sign-in has expired or was revoked`**: open Soldeck and click **Sign in with Google**. Some organisations make Google ask you to sign in again every few hours; that is the same fix.
- **Soldeck signs in as the wrong account**: check whether `GOOGLE_APPLICATION_CREDENTIALS` is set in your environment or in `.env`. When it is, Soldeck uses that file and not your gcloud sign-in. Otherwise use **Use a different account** on the sign-in screen.
- **"Your Google account doesn't have <permission> in <project>"**: that is Google's answer for your account. Ask someone who manages the project's access to grant you a role that includes that permission, then choose **Check my access again**.
- **"Soldeck needs OpenTofu to make changes, and the worker cannot find it"** (older versions: `The OpenTofu CLI is unavailable on this worker.`) when you deploy: install OpenTofu (`winget install OpenTofu.Tofu`, `brew install opentofu`, on Linux the .deb/.rpm repository or `snap install --classic opentofu`; see the [install guide](https://opentofu.org/docs/intro/install/)), or set `SOLDECK_TOFU_BIN`. Restart the worker afterwards.

At startup the worker prints which database, Google account and state bucket mode it uses. Check those lines first when something does not work.

## Run it on your own computer

Soldeck is made to run on your own computer, started with `pnpm start`. Google sign-in is the only way in, and only this computer can reach it: there is no setting that opens it to another machine, and no server or container packaging. Do not put a reverse proxy or a tunnel in front of it for other people. Details are in [signing in](docs/signing-in.md).

## Checks

```sh
pnpm typecheck
pnpm build
pnpm test
```

GitHub Actions runs the same checks on every pull request and every push to `main` (`.github/workflows/ci.yml`), with no Google credentials and no secrets.

The integration suite creates and drops an isolated PostgreSQL database and runs pg-boss with `FakeCloudExecutionAdapter`. Set `TEST_DATABASE_URL` to override the Compose connection (the default is the local Compose database; it honours `SOLDECK_DB_PORT` when that is set in the environment). The test database user needs permission to create databases.

Tests never use your dev database. Each one creates its own throw-away `soldeck_test_*` database, migrates and uses that, and drops it afterwards (`tests/test-database.ts`; `createHarness()` in `tests/harness.ts` wraps it). The server named by `TEST_DATABASE_URL` is only used to create and drop those databases. A Vitest setup file (`tests/database-guard.ts`) refuses any other connection from a test, so a test that points at the dev database fails with a message telling you to use the helper. Each run also drops leftover `soldeck_test_*` databases older than six hours that nothing is connected to. Tests never call Google Cloud and never use your Google sign-in: they run signed in as a fake `you@example.com`.
