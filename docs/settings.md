# Settings, commands and environment variables

This page lists what you can configure in Soldeck: the `.env` file, the environment variables, the terminal commands, the Settings page in the app, and what a second copy needs.

> **In short**
> - Local settings live in `.env` in the repository root. Nothing in it needs a value for your first run.
> - Restart Soldeck after changing any environment variable.
> - Everyday tasks use a few terminal commands: `pnpm setup:local`, `pnpm start`, `pnpm doctor`, `pnpm backup`.
> - To run a second copy on the same computer, give it its own Compose project name, database port and web port.

## The `.env` file

All local settings live in one file, `.env` in the repository root. Running `pnpm setup:local` creates it from `.env.example` when none exists, and never changes an existing file. Nothing in it needs a value for a first run, and it holds no sign-in secret.

When a variable is set in more than one place, each part checks in this order:

| Reader | Order, strongest first |
|---|---|
| `pnpm start`, `pnpm setup:local`, `pnpm doctor`, `pnpm backup` | the real environment, then the root `.env` |
| The worker | the real environment, then the root `.env` |
| The web app | the real environment, then the web app's own files in `apps/web`, then the root `.env`. Under `pnpm start` the files are `.env.production.local`, `.env.local`, `.env.production` and `.env`; under `pnpm dev` they are `.env.development.local`, `.env.local`, `.env.development` and `.env`. `pnpm start` warns when `apps/web/.env.development` or `.env.development.local` holds a setting, because it does not read them. |
| Docker Compose | reads the root `.env` for `SOLDECK_DB_PORT`, `SOLDECK_DB_PASSWORD` and `COMPOSE_PROJECT_NAME` |

Because of this, a value in `apps/web/.env.local` wins over the root `.env` for the web app only. Keep shared values in the root `.env`, and restart Soldeck after changing a setting.

## Environment variables

Every `SOLDECK_` variable you can set is listed below; the last table names the few that Soldeck sets for itself or that only its tests read. When a `SOLDECK_` variable is set that Soldeck does not read (a typo or a made-up name), `pnpm start`, `pnpm doctor` and a worker started on its own print a warning that it has no effect, with the setting you probably meant. For example, there is no setting that only skips the daily backup: `SOLDECK_AUTO_BACKUP=off` turns off the automatic backups.

### Everyday

| Variable | Default | Purpose |
|---|---|---|
| `SOLDECK_DB_PORT` | `5439` | Host port for the bundled PostgreSQL container. After changing it, run `pnpm setup:local` again to recreate the container on the new port. |
| `SOLDECK_DB_PASSWORD` | written by `pnpm setup:local` | Password of the bundled PostgreSQL container: 32 random characters that `pnpm setup:local` adds to `.env`. Compose and Soldeck both read it. Do not change it by hand; see [The database password](#the-database-password). Not used when `DATABASE_URL` is set. |
| `SOLDECK_AUTO_BACKUP` | on | `off` turns off the automatic backups of Soldeck's database (daily while the worker runs, and before a start that upgrades the database schema). See [Backup and restore](backup-and-restore.md#automatic-backups). |
| `SOLDECK_SKIP_BACKUP` | not set | Set it to `1` for one start only, in the shell, to start without the backup before a schema upgrade when that backup fails. Do not put it in `.env`. |
| `SOLDECK_UPDATE_CHECK` | `on` | `off` disables automatic checks for newer Soldeck releases on GitHub (in the web app, `pnpm start` and `pnpm doctor`). |
| `SOLDECK_UPDATE_CHANNEL` | follows installed version | Which releases the update check looks at: `stable` or `prerelease`. By default, prerelease builds (versions with a hyphen, such as `0.1.0-alpha.1`) follow `prerelease` and stable builds follow `stable`. |
| `DATABASE_URL` | the bundled database: `postgres://soldeck:<SOLDECK_DB_PASSWORD>@127.0.0.1:<SOLDECK_DB_PORT>/soldeck` | Connect to your own PostgreSQL: `postgres://user:password@host:port/db`. That user must be able to create tables. When set, `pnpm setup:local` does not start Docker and ignores `SOLDECK_DB_PORT`. |
| `SOLDECK_WEB_PORT` | `3000` | Port for the web app under `pnpm start`. Both `pnpm setup:local` and `pnpm doctor` check this port. With `pnpm dev`, pass `pnpm dev --port <port>` instead. |
| `SOLDECK_TOFU_BIN` | `tofu` on `PATH` | Full path to the OpenTofu program when `tofu` is not on `PATH`. Quotes around the value are fine. A relative path is read from the Soldeck folder. It must be the program itself (`tofu.exe` on Windows): a `.cmd` or `.bat` file is refused, because Soldeck starts OpenTofu directly, without a shell. On Windows, a path that starts with a slash and names no drive is read on the drive of the Soldeck folder, and a drive without a folder (`C:tofu.exe`) is refused. `pnpm doctor` and the worker read it the same way. |
| `COMPOSE_PROJECT_NAME` | the folder name | Docker Compose project name, which names the database container and its volume. Set it for a second copy, or when you move Soldeck to a folder with another name. |
| `NO_COLOR` | unset | Any non-empty value turns off terminal colours in `pnpm start`, `pnpm setup:local` and `pnpm doctor`. |

#### The database password

- PostgreSQL reads `SOLDECK_DB_PASSWORD` only when it creates its data. Changed by hand, the database keeps the password it has and Soldeck could no longer sign in.
- A value set only in your shell is written to `.env` too.
- When the database belongs to another Soldeck folder's Compose project, change it from that folder and copy the line.

### Google sign-in

| Variable | Default | Purpose |
|---|---|---|
| `GOOGLE_APPLICATION_CREDENTIALS` | unset | Path to a credential file to use instead of gcloud's sign-in. When set, Soldeck uses that file and ignores your gcloud sign-in. It must be a Google sign-in file or a service account key. |
| `CLOUDSDK_CONFIG` | gcloud's own folder | gcloud's configuration folder. Soldeck looks for `application_default_credentials.json` there. |
| `GCE_METADATA_HOST` | `169.254.169.254` | Address of the metadata server, used only on a Google Cloud VM when no credential file exists. Only Linux VMs are detected automatically; on a Windows Google Cloud VM, set `GCE_METADATA_HOST=169.254.169.254`. |

See [Signing in](signing-in.md#how-soldeck-uses-your-google-login) for the order Soldeck checks.

### GitHub

You only need these for deploys from GitHub. See [GitHub App](github-app.md) and the [webhook receiver guide](../infra/github-webhook/README.md) for what they mean and how to fill them in.

- The GitHub App: `SOLDECK_GITHUB_APP_CREDENTIALS_FILE`, or `SOLDECK_GITHUB_APP_CLIENT_ID`, `SOLDECK_GITHUB_APP_CLIENT_SECRET`, `SOLDECK_GITHUB_APP_SLUG` and `SOLDECK_GITHUB_APP_PRIVATE_KEY`; and `SOLDECK_GITHUB_APP_BASE_URL`.
- The source bucket: `SOLDECK_GITHUB_APP_SOURCE_BUCKET`, `SOLDECK_GITHUB_APP_SOURCE_BUCKET_PROJECT`.
- Pushes through a webhook receiver for the App: `SOLDECK_GITHUB_APP_WEBHOOK_SUBSCRIPTION`, `SOLDECK_GITHUB_APP_WEBHOOK_SECRET_VERSION`.
- Pushes through a webhook receiver for one repository: `SOLDECK_GITHUB_WEBHOOK_SUBSCRIPTION`, `SOLDECK_GITHUB_WEBHOOK_SECRET_VERSION`, `SOLDECK_GITHUB_WEBHOOK_URL`, `SOLDECK_GITHUB_WEBHOOK_REPOSITORY`, `SOLDECK_GITHUB_TOKEN`.

The webhook secret itself is never in `.env`: the worker reads it from the Secret Manager version that `SOLDECK_GITHUB_WEBHOOK_SECRET_VERSION` (or `SOLDECK_GITHUB_APP_WEBHOOK_SECRET_VERSION`) names, and the receiver gets it as `GITHUB_WEBHOOK_SECRET` from Secret Manager.

### Advanced

| Variable | Default | Purpose |
|---|---|---|
| `SOLDECK_STATE_BUCKET` | unset (uses `<project-id>-soldeck-state`) | Legacy override that points Soldeck at a single shared records bucket instead of one per project. Kept for older installs; leave unset on new installs. |
| `SOLDECK_WORK_DIR` | `soldeck-work` in the system temp folder | Folder where the worker creates the temporary working folder for each OpenTofu run. |
| `SOLDECK_ARTIFACT_REPOSITORY` | `soldeck` | The Artifact Registry repository Soldeck builds images into. Soldeck also lists it as "Soldeck system". |
| `SOLDECK_GITHUB_WEBHOOK_SERVICE` | `soldeck-github-webhook` | Comma-separated Cloud Run service names to list as "Soldeck system". |
| `SOLDECK_GITHUB_WEBHOOK_SERVICE_ACCOUNTS` | `soldeck-github-webhook,soldeck-github-app-receiver` | Comma-separated service account ids to list as "Soldeck system". |
| `SOLDECK_GITHUB_WEBHOOK_PROJECT` | read from the webhook settings | Comma-separated project IDs that host the webhook receiver. |
| `SOLDECK_SYSTEM_SERVICE_ACCOUNTS` | empty | Extra comma-separated service account ids to list as "Soldeck system". |
| `SOLDECK_LOCAL_BIND_ADDRESS` | `127.0.0.1` | The address the web app listens on, as the web app sees it. `pnpm start` and `pnpm dev` set it themselves to the address they listen on, so a value in `.env` has no effect there. Only `127.0.0.1`, `::1` or `localhost` are accepted; any other value makes Soldeck answer every request with HTTP 503. It does not open Soldeck to another machine. |
| `SOLDECK_OPEN_BROWSER` | on | Set to `0` and Soldeck never opens a browser: `pnpm start` only prints the one-time link, and the "Link this browser" page offers only the field to paste a link into. Without it, `pnpm start` opens the link the first time, and the page's button opens one on request. Soldeck opens no browser over SSH, in CI or on Linux without a display, whatever this says. |
| `SOLDECK_DEV_TOOLS` | off | Only for work on Soldeck's own code. The web server behind Soldeck can start the Node debugger and open a file in a code editor when one of its own addresses is asked. Soldeck refuses both (HTTP 403) unless this is `1`; then they answer scripts of Soldeck's own pages only. Leave it off otherwise: once the debugger runs, any user of the computer can connect to it and run code as you. |
| `SOLDECK_ACCESS_DIR` | your user account's settings folder | Folder that holds Soldeck's access key, unused one-time links and a mark that a browser has been linked. Set it only to keep the key somewhere else; the folder must be readable by you alone. On Linux and macOS Soldeck makes it so or refuses to work; on Windows `pnpm setup:local` and `pnpm start` tighten the folder's access list and `pnpm doctor` warns if it stays open. See [Link your browser once](signing-in.md#link-your-browser-once). |

Resources listed as "Soldeck system" belong to Soldeck itself. Soldeck asks you to confirm before deleting, emptying, adopting or revoking them. This always includes every records bucket and the GitHub source bucket.

Soldeck also refuses to work (HTTP 503) when the web app was started without `pnpm start` or `pnpm dev` (for example with `next start` or `next dev` by hand), because its request check is then not in place. `pnpm start` and `pnpm dev` refuse to start on an address other than `127.0.0.1`, `::1` or `localhost`. Always start it with `pnpm start`.

### Tests and development

| Variable | Default | Purpose |
|---|---|---|
| `TEST_DATABASE_URL` | the bundled database | The PostgreSQL server where the test suite creates throw-away databases. See [CONTRIBUTING.md](../CONTRIBUTING.md). |
| `SOLDECK_USE_FAKE_CLOUD` | unset | Set to `true` to make the web app and worker use built-in fakes without calling Google Cloud. Every screen that reads Google Cloud answers from the fakes then, even when this computer has a real gcloud sign-in. For development only. |
| `SOLDECK_FAKE_NEW_ACCOUNT` | unset | With `SOLDECK_USE_FAKE_CLOUD=true`, set to `true` to make the fake Google account act like one that never used Google Cloud: no billing account at first (one appears about 20 seconds after Soldeck first looks), project creation succeeds at once, the first API switch-on is refused until the Terms of Service count as accepted, and APIs that need billing (Cloud Run, Cloud SQL and Secret Manager) are refused unless the project has billing. Restart Soldeck to start over. For development and the documentation pictures only. |
| `SOLDECK_LIVE_SMOKE_PROJECT_ID` | unset | Throw-away project for the opt-in live tests. See [CONTRIBUTING.md](../CONTRIBUTING.md). Live tests read more `SOLDECK_LIVE_*` variables (such as region, image and switches that turn single tests on); each test file under `tests/smoke/` names the ones it reads. |
| `SOLDECK_BROWSER_*` | see the file | The browser smoke test (`pnpm test:browser`) reads its port, database name and server kind from these. `tests/browser/settings.ts` lists them; it refuses port 3000 and the database `soldeck`. |

### Set by Soldeck itself, or read only by its tests

You do not set these. They are listed so that every name the code reads appears on this page.

| Variable | Who sets it | What it does |
|---|---|---|
| `SOLDECK_BUILD_SKIP_TYPE_CHECK` | `pnpm start`, for the build it runs | Builds the web app without the type check, which `pnpm typecheck` and CI already ran. `pnpm build` keeps the check. |
| `SOLDECK_MIGRATION_BACKUP_CHECKED` | `pnpm start`, for the web app and worker it starts | Tells them the backup before a schema upgrade was already decided, so they do not take it again. |
| `SOLDECK_MIGRATION_CORRELATION_ID` | Soldeck, on a pre-deploy migration job run in Google Cloud | A marker on the job execution that ties it to one deployment, so Soldeck can find that run again. |
| `SOLDECK_PROVIDER_CACHE_DIR` | the test suite | Moves the OpenTofu provider cache (default `.local/opentofu-providers`). |
| `SOLDECK_LOCK_HOLDER_DIR` | the test suite | Moves the notes of the records locks this computer holds (default `.local/tofu-lock-holders`). |
| `SOLDECK_ROOT_ENV` | the browser smoke test | `off` leaves the root `.env` out, so the test server uses only its own settings. |
| `SOLDECK_UPDATER` | `pnpm start`'s supervisor (`scripts/soldeck/launch.mjs`) | Marks that `pnpm start` is running under its updater supervisor so **Soldeck settings → Updates** can offer **Update**. |
| `SOLDECK_LAUNCHER_PROTOCOL` | `pnpm start`'s supervisor (`scripts/soldeck/launch.mjs`) | Protocol version used between the supervisor and `pnpm start` during an in-app update. |
| `SOLDECK_UPDATE_TARGET` | `pnpm start`'s supervisor (`scripts/soldeck/launch.mjs`) | Target version tag handed to the next start during an in-app update so the build message reads "after the update". |
| `SOLDECK_START_PID` | `pnpm start` (`scripts/soldeck/start.ts`) | Process ID of the running `pnpm start` so the web app can signal it to restart for an in-app update. |

## Commands

Run these commands in the repository root.

| Command | What it does |
|---|---|
| `pnpm setup:local` | Checks your tools and prints the fix for anything missing, creates or completes `.env`, and starts PostgreSQL in Docker with a random password. Safe to run again. Details in [What pnpm setup:local does](#what-pnpm-setuplocal-does). |
| `pnpm start` | Builds the web app when its files changed, then runs the web app's production build and the worker in one terminal. Details in [What pnpm start does](#what-pnpm-start-does). |
| `pnpm start --port <port>` | Starts Soldeck on another web port. Overrides `SOLDECK_WEB_PORT`. |
| `pnpm start --open`, `pnpm start --no-open` | `--open` opens the one-time link in your default browser also when a browser is already linked. `--no-open` opens none, also the first time. `SOLDECK_OPEN_BROWSER=0` wins over `--open`. |
| `pnpm doctor` | Checks tools, Google sign-in, database, its password and schema version, install id, and whether the web app and worker are running. Changes nothing, and exits with an error if a check fails. A Docker that does not answer within 90 seconds is reported as such (not as stopped); while the database already answers, that is only a warning. |
| `pnpm doctor --project <project-id>` | Also checks what your Google account can do in that project. Read-only. |
| `pnpm doctor --take-over` | After restoring or copying a database, makes this install replace the original. Asks first; `--yes` skips that question. If another install worked on those environments recently, you must type the previous install id in a terminal, even with `--yes`. Changes only the database. See [Multiple installs](multiple-installs.md). |
| `pnpm access-link` | Prints a new one-time link that links a browser to your Soldeck (works once, for 10 minutes). `--port <port>` for another web port. `--cookie` prints the `Cookie` header for scripts and command-line clients. `--reset` replaces the access key, after which every browser needs a new link and all AI agent keys are removed. See [Link your browser once](signing-in.md#link-your-browser-once). |
| `pnpm backup` | Writes a backup of Soldeck's database to `backups/` and prints how to restore it. Read-only. See [Backup and restore](backup-and-restore.md). |
| `pnpm dev` | Runs the web app only, with the development server instead of the production build. For work on Soldeck itself: it picks up changes without a build. Pass `pnpm dev --port <port>` to change the port. |
| `pnpm worker` | Runs the worker only. |

Running `pnpm dev` and `pnpm worker` in two terminals does the same as `pnpm start`, with the development server instead of the production build. Contributor checks (`pnpm typecheck`, `pnpm build`, `pnpm test`) are in [CONTRIBUTING.md](../CONTRIBUTING.md).

### What pnpm setup:local does

- Checks your tools and prints the fix for anything missing.
- Creates `.env` from `.env.example` when there is none, and keeps `.env` readable by you only (mode `600`; on Windows an access list with only you, the file's owner, SYSTEM and Administrators), because it holds the database password. `pnpm start` does the same for an existing `.env`.
- Starts PostgreSQL in Docker (`docker compose up -d --wait`) unless `DATABASE_URL` points to your own database, and gives it a random password kept in `.env` (`SOLDECK_DB_PASSWORD`).
- An existing `.env` gets only that one line added, and only when it is missing; no other byte changes.
- It leaves a database that belongs to another folder's Compose project alone, and does not change the password while Soldeck runs.
- It is not called `pnpm setup` because pnpm already has a command with that name.

### What pnpm start does

- Starts this folder's database container first when it is stopped, for example after a restart of the computer while Docker was not running yet. It only starts the container that `pnpm setup:local` made here; a folder that uses another folder's database container leaves it alone. If Docker itself is not running, it says so and stops.
- Builds the web app first when its files changed since the last build (after installing, updating or `pnpm install`; one to three minutes, output in `.local/logs/web-build.log`).
- Then runs the web app's production build and the worker in one terminal, with lines prefixed `[web]` and `[worker]`.
- Prints "Soldeck is ready" when up, with a one-time link that opens Soldeck and links your browser to it. While no browser is linked yet, it also opens that link in your default browser.
- Press Ctrl-C to stop both and wait until they exit; press Ctrl-C again to force it. If one exits, the other stops too.
- If Soldeck is changing something in Google Cloud when you press Ctrl-C (a change being applied, a teardown, a deployment, a deletion), it warns you first, because stopping halfway can leave that change needing recovery. On macOS and Linux it keeps running, prints a line about once a minute while it waits, and stops by itself once the change is done. On Windows, Ctrl-C reaches the running work directly: a teardown stops at once and carries on the next time you start Soldeck, and an apply is left to stop at a safe point (Soldeck waits for it without forcing it, and it may still need recovery). Either way, press Ctrl-C again to stop at once.

## Settings in the app

**Soldeck settings** in the sidebar has six sections, and a seventh when it applies. A row of links at the top of the page jumps to each one. Settings for a single project live on that project's own **Project settings** tab, and those for an environment on its **Environment settings** tab.

- **Google account.** Shows the account Soldeck is signed in as, since when, and where the sign-in is kept. You can click **Sign out**, **Switch account** or **Sign out and revoke Google access on this computer…**. See [Signing in](signing-in.md).
- **Projects you can no longer reach (N).** Shown only while Soldeck stores projects that Google Cloud no longer shows to this account. See [Projects](project-removal.md#projects-you-can-no-longer-reach).
- **Privacy on screen.** Has two switches:
  - **Hide sensitive details** is on by default. It blurs email addresses, account and organisation IDs, local file paths, database addresses and GitHub account names. Click a blurred value, or press Enter or Space on it, to show it. The account menu has the same switch as **Hide sensitive details** / **Show sensitive details**.
  - **Also hide project IDs** is off by default. It blurs GCP project IDs, also inside names and addresses (a bucket called `<project>-tfstate`, a `gs://` address), and the part of a Cloud Run address that identifies the project, and removes them from page titles in the browser tab.

  These choices save in your browser only. They are for screenshots and people looking at your screen, not for security. The page still loads the values, and anyone using the browser can show them.
- **Expensive changes.** The amount, in US dollars a month, above which Soldeck asks "Are you sure?" before a change that adds to the estimated fixed charges. The default is $100; 0 asks about every change that adds a fixed charge. Choose **Save amount**. It is saved in Soldeck's database for this whole install and recorded in **Activity**. See [Billing and cost](billing-and-cost.md#asking-before-an-expensive-change).
- **AI agents.** Connect an AI agent on this computer to read one project and leave proposals (Cloud Run services and APIs) for you to review, or revoke existing agent keys. See [Connect an AI agent to Soldeck](ai-agents.md).
- **Install.** Shows this install's id with **Copy**, and what to do after restoring or copying a database. See [Multiple installs](multiple-installs.md).
- **Updates.** Shows the installed version, release channel, when Soldeck last checked for updates, and any newer release with its date and release notes. Click **Check now** to check immediately, or set `SOLDECK_UPDATE_CHECK=off` in `.env` to turn update checks off. See [Upgrade Soldeck](upgrading.md).

  When a newer release is ready to install, the **Updates** section shows its release notes and the button to update from the app:

  ![The Updates section of Soldeck settings showing the installed version, the newer release with its release notes, Check now, and the Update button](images/update-settings.png)

**System health** at the bottom of the sidebar shows whether Soldeck is ready: the database, schema version, worker, local-only configuration, Google sign-in and the newest local backup. See [Back up and restore](backup-and-restore.md).

## Running a second copy

You can run a second copy of Soldeck, such as from another clone on the same computer. Before running `pnpm setup:local`, copy `.env.example` to `.env` in that folder and give it its own values:

```sh
COMPOSE_PROJECT_NAME=soldeck-second
SOLDECK_DB_PORT=5440
SOLDECK_WEB_PORT=3001
```

`pnpm setup:local` then gives that copy's database its own random password.

If the Compose project name already belongs to another checkout, `pnpm setup:local` refuses to start the database and tells you to set these three.

Both copies share the same Google sign-in on this computer. Two copies can manage the same project: each manages only what it deployed and shows the other copy's resources read-only. Never run two copies from copies of the same database. See [Multiple installs](multiple-installs.md).

## Related pages

- [Getting started](getting-started.md): the first setup, which writes `.env`.
- [Fix a problem](troubleshooting.md): what to do when a setting is wrong or missing.
- [Multiple installs](multiple-installs.md): running more than one copy.
- [Back up and restore](backup-and-restore.md): the backup settings in use.
