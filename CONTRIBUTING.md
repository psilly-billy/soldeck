# Contributing to Soldeck

Thanks for helping. This page covers the development setup, how to run the tests, how the repository is laid out, and the rules every change follows.

## Development setup

You need:

- **Node.js** 24, or 22.13 or later in the Node 22 line (`"engines": { "node": "^22.13.0 || ^24.0.0" }` in `package.json`).
- **pnpm** 11 (`"packageManager": "pnpm@11.2.2"`). `corepack enable` gives you the right version.
- **Docker** with Compose v2, for the local PostgreSQL. Or your own PostgreSQL via `DATABASE_URL`.
- **Google Cloud CLI** (`gcloud`), if you want to use a real Google account. Soldeck's start page signs you in through it (`gcloud auth application-default login`).
- **OpenTofu** (`tofu`), only if you want to make real changes in GCP.

```sh
pnpm install
pnpm setup:local   # checks tools, creates .env, starts PostgreSQL in Docker (safe to re-run)
pnpm start         # builds the web app when its files changed, then runs it and the worker; open http://127.0.0.1:3000
pnpm doctor        # re-runs the checks without changing anything
pnpm backup        # backs up the database to backups/ (read-only; restore steps in docs/backup-and-restore.md)
```

`pnpm start` serves a production build and builds it again whenever files in the folder changed, which takes a minute or more. While you work on Soldeck, use `pnpm dev` (the web app's development server, which picks up changes at once) and `pnpm worker` (worker only) instead; they run the two processes separately. [docs/settings.md](docs/settings.md) has the details, including ports and running a second copy. [docs/how-it-works.md](docs/how-it-works.md) describes the parts and how a change travels.

The web app is Next.js. Its version differs from what you may know: read the guides in `node_modules/next/dist/docs/` before changing routing or rendering code.

## Tests

```sh
pnpm test                               # the whole suite (vitest run): all three groups below
pnpm test:unit                          # plain logic only: no browser page, no database (under a minute)
pnpm test:ui                            # React components and pages in jsdom
pnpm test:db                            # everything that needs PostgreSQL
pnpm vitest run tests/foo.test.ts       # one file
pnpm test:coverage                      # the whole suite with a coverage report in coverage/
pnpm typecheck                          # tsc --noEmit over the whole repo
pnpm lint                               # ESLint over the whole repo (about two minutes)
pnpm build                              # typecheck, then the production web build
```

- The suite runs as three groups, one after another, quickest first: `unit`, `ui`, `database`. A test file is put in its group by what it contains (`vitest.config.ts`): the line `// @vitest-environment jsdom` makes it `ui`, an import of `tests/harness.ts` or `tests/test-database.ts` makes it `database`, anything else is `unit`. Nothing has to be registered. Run `pnpm test` before a pull request; the quicker commands are for while you work.
- Tests never use your dev database. Each test that needs PostgreSQL gets its own throw-away `soldeck_test_*` database (`tests/test-database.ts`; `createHarness()` in `tests/harness.ts` wraps it) and drops it afterwards. `tests/database-guard.ts` refuses any other connection. `TEST_DATABASE_URL` overrides the server used to create those databases; the default is the bundled database, with `SOLDECK_DB_PORT` and `SOLDECK_DB_PASSWORD` from the environment or, when unset there, from the root `.env`. The database user must be allowed to create databases. Each run also drops leftover `soldeck_test_*` databases that are older than six hours and that nothing is connected to.
- To keep that fast, the migrations run once per run of the suite, into a template database (`soldeck_test_template_<hash>`), and `createHarness()` copies it. The template is rebuilt by itself when anything under `packages/db/src` or the lockfile changes, and it is safe to drop by hand. Tests of the migrations themselves (`tests/schema-upgrade.test.ts` and the tests that rewind a migration) still migrate for real. The harness also asks the job queue for work twice a second instead of once, so worker tests wait less.
- Integration tests use `FakeCloudExecutionAdapter` and never call Google Cloud. They never use your Google sign-in: they run signed in as a fake `you@example.com`.
- Tests never start the real `gcloud` or a browser, and never send a request to Google: `tests/process-guard.ts` refuses all three. Pass your own `spawn`, and use a local fake server on 127.0.0.1, an in-memory store or a stubbed `fetch`.
- UI tests run in jsdom: start the file with `// @vitest-environment jsdom`. A test of a pure function, or of a server component rendered to a string, does not need it and starts faster without.
- Keep the suite lean. One file per page or module, not one per fix. Before adding a test, look for the test that already covers the behaviour and extend it. Do not test by reading source files and matching text, and do not use real waits where fake timers or a poll on the result will do.

### Continuous integration

Every pull request and every push to `main` runs `.github/workflows/ci.yml` on GitHub Actions, in four jobs:

- **Typecheck, build and test:** `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint` (once, with Node 24), the production web build, which it then starts once and checks that it answers, and `pnpm test`, on Linux with Node 22 and Node 24 and a PostgreSQL service container with the same image as `docker-compose.yml`. With Node 24 it then runs the browser smoke test (below) against that build.
- **Typecheck, build and test on Windows:** the same install, typecheck, build and `pnpm test` (all three groups) on Windows with Node 24. GitHub cannot run a service container on Windows, so the job unpacks PostgreSQL 16 itself from EnterpriseDB's binaries, a fixed release checked against its SHA-256 (`PG_VERSION` and `PG_SHA256` in the workflow), and starts it with the same user, password and port as the Linux job. Tests with a Windows-only branch (`it.runIf(process.platform === 'win32')`) run for real here, among them `tests/private-path-windows.test.ts`, which runs the real `icacls` on a temporary folder and checks the access list it leaves.
- **Dependency audit:** `pnpm audit --prod --audit-level high`. It fails on a known high or critical advisory in a package Soldeck runs with; moderate and low ones are listed without failing.
- **OpenTofu modules:** `tofu fmt -check -recursive infra/opentofu`, then for `serverless-core` and `adopted-service` `tofu init -backend=false -lockfile=readonly`, `tofu validate` and `tofu test`, with OpenTofu 1.13.9.

It uses no Google credentials and no secrets, so it also runs for pull requests from forks. A pull request needs a green run; run the same commands locally first (see above and below).

Every action in the workflow is pinned to a full commit, with its release in a comment, and the PostgreSQL image is pinned to a digest, with its version in the tag. A tag can be moved to other contents; a commit or digest cannot. To update an action, find the commit of the new release (`git ls-remote --tags https://github.com/<owner>/<action>`) and change the commit and the comment. To update PostgreSQL, read the digest with `docker buildx imagetools inspect postgres:16` and change it in `docker-compose.yml` and the workflow together (a test checks that they match). For the Windows job, download `https://get.enterprisedb.com/postgresql/postgresql-<version>-windows-x64-binaries.zip`, take its SHA-256 (`Get-FileHash` or `sha256sum`) and change `PG_VERSION` and `PG_SHA256` together.

### Browser smoke test

`tests/browser` holds one test that walks through Soldeck in a real browser (Chromium, through Playwright): it opens a one-time access link, signs in as the fake Google account, adds a project by its ID, opens the project, its environment tabs and its project tabs, and then Blueprints, Activity, Settings and System health. Any error in the browser console, any uncaught error in a page and any failed request to Soldeck fails it, also before the sign-in. It also checks that the result line of the first project added stays on the page, and that the project page's question about the old operator account is answered by the fake cloud.

It is not part of `pnpm test`. Run it on its own:

```sh
pnpm exec playwright install --only-shell chromium   # once, and after a Playwright update
pnpm test:browser                                     # starts its own Soldeck, runs the test, stops it
```

It starts its own Soldeck (web app and worker) in the fake cloud mode, so nothing calls Google Cloud and your Google sign-in is not used. It never uses your Soldeck: it runs on port 3129, in its own database `soldeck_browser_smoke` on the PostgreSQL server the tests use (`TEST_DATABASE_URL`, or the bundled database), with an access key in its own temporary folder. It refuses port 3000 and the database `soldeck`, stops with an error when something already listens on its port, creates the database fresh, and drops it at the end. Settings, all optional:

| Setting | Default | |
|---|---|---|
| `SOLDECK_BROWSER_PORT` | `3129` | The web port. |
| `SOLDECK_BROWSER_DATABASE` | `soldeck_browser_smoke` | The database it creates and drops. |
| `SOLDECK_BROWSER_SERVER` | `dev` | `dev` runs the development server, which compiles each page on its first visit (about a minute in all). `start` serves the production build: run `pnpm --filter @soldeck/web build` first (CI does this). |

The screenshot and trace of a failed run are in `.local/browser-smoke` (`pnpm exec playwright show-trace <folder>/trace.zip`).

### OpenTofu modules

The modules Soldeck applies are in `infra/opentofu` (`serverless-core`, and `adopted-service` for **This is mine**). `serverless-core` has its own tests in `tests/*.tftest.hcl`. They use mock providers, so they need no Google sign-in, no records bucket and no network apart from the provider download:

```sh
cd infra/opentofu/serverless-core
tofu init -backend=false -lockfile=readonly
tofu validate
tofu test
tofu fmt -check -recursive ..
```

`tofu init` here creates `.terraform/` in the module folder; git ignores it. Do not run `tofu init` without `-lockfile=readonly`: it may rewrite the committed lock file.

#### Changing the OpenTofu provider version

The provider version is set in `serverless-core/versions.tf` and `adopted-service/main.tf`, and each module's `.terraform.lock.hcl` holds its checksums. Soldeck runs every `init` with `-lockfile=readonly`, so a version without a matching lock file is refused. Change both modules together, then in each module folder run:

```sh
tofu providers lock -platform=linux_amd64 -platform=linux_arm64 -platform=darwin_amd64 -platform=darwin_arm64 -platform=windows_amd64
```

Commit the changed lock files with the version change. Saved previews keep the lock file they were made with, so a preview made before the change still applies with the old version.

### Live tests against real GCP

`tests/smoke/**` is excluded from `pnpm test`. These tests call real Google Cloud APIs and run only through the dedicated config:

```sh
SOLDECK_LIVE_SMOKE_PROJECT_ID=<throwaway-project-id> \
pnpm exec vitest run --config vitest.live.config.ts tests/smoke/<file>.smoke.test.ts
```

They act as the Google account of your application default credentials (the same sign-in Soldeck uses), with that account's permissions.

Safety rules for live tests:

- Use a throw-away project that holds nothing you care about. Never point a live test at a production project.
- `vitest.live.config.ts` runs one file at a time, serially, with long timeouts. Keep it that way.
- The database smoke test is locked to the project in `SOLDECK_LIVE_SMOKE_PROJECT_ID` and to one region, instance and project record, and wraps every HTTP call in a guard that refuses IAM policy writes, Storage writes, Secret Manager writes and any change outside the names that run generated (`tests/smoke/live-database-guard.ts`). A new live test that changes anything needs the same kind of guard.
- A live test must clean up what it created, in `afterAll`, even when it fails.

### Never send a destructive test request to a real instance

A request that "should be refused" or "should ask for confirmation" is still destructive if the check has a bug. Send such requests only to a throw-away Soldeck instance that cannot reach GCP (no worker running, `SOLDECK_USE_FAKE_CLOUD=true` or a separate empty `CLOUDSDK_CONFIG`, so it has no usable Google sign-in) and that uses a throw-away database. Before each request, check the target URL and port and which database that instance uses. Never replay a test script against the instance you use day to day. Prefer a server-side test with `createHarness()`: it is faster and cannot touch anything real.

## Repository layout

| Path | What is there |
|---|---|
| `apps/web` | The Next.js web app: pages and components in `src/app` and `src/components`, API handlers in `src/*-api.ts`, shared UI helpers in `src/lib`. |
| `apps/worker` | The background worker: runs OpenTofu (`opentofu-*.ts`), resource adoption and the queued jobs (`main.ts`). Only the worker uses this code. |
| `packages/gcp` | The Google Cloud code the web app and the worker share (`@soldeck/gcp`): the client every call goes through (`gcp-token-provider.ts`), Google's errors (`gcp-api-error.ts`), one file per adapter, and the fakes in `src/fakes`. |
| `packages/core` | Shared types, validation and rules used by both the web app and the worker. No database, no network. The fakes of its ports are in `src/fakes`. |
| `packages/db` | PostgreSQL access, job queues (pg-boss) and numbered migrations (`src/migrations`). The parts of a store split by concern are in `src/internal`. |
| `infra/opentofu` | The OpenTofu modules Soldeck applies in your projects (`serverless-core`, `adopted-service`). |
| `infra/github-webhook` | The optional GitHub webhook receiver. |
| `scripts/soldeck` | `setup:local`, `start`, `doctor`, `backup` and the take-over helper. |
| `scripts` | `register-github-app.mjs` and `activate-github-app.ps1`, for registering a GitHub App ([docs/github-app.md](docs/github-app.md)). |
| `tests` | Vitest suites for every package (unit, integration and UI). `tests/smoke` holds the opt-in live tests, `tests/browser` the browser smoke test. |
| `docs` | User guides; `docs/adr` holds design decisions. |
| `CONTEXT.md` | The domain glossary (Environment, Managed Resource, Operation…). Use these words in code and copy. |

### Where code goes

[ADR 0018](docs/adr/0018-package-boundaries.md) explains the layout; `pnpm lint` enforces it (`soldeck/import-boundaries` in `eslint.config.mjs`).

- **Code both apps need goes into a package, never into an app.** A Google Cloud call goes into `packages/gcp`. Rules, types and validation without a database or network go into `packages/core`; database access and queues into `packages/db`.
- **The web app never imports the worker, and the worker never imports the web app.** If the web app needs something that lives in the worker, move it into a package and update every importer. Do not leave a file behind that only forwards the old path.
- **A package never imports an app or a script, and a script never imports an app.** The packages are layered: `packages/core` imports no other package, `packages/gcp` only `packages/core`, `packages/db` only `packages/core` and `packages/gcp`.
- **A store split by concern keeps its parts in `packages/db/src/internal/`.** The store's own file re-exports what other code uses; nothing outside `packages/db` imports a part directly, because the parts share helpers that take ids without checking the account's projects (the store does). The store walk covers `internal/` too.
- **Code only the worker runs stays in `apps/worker/src`:** the OpenTofu runner, resource adoption and the background workers.
- **Fakes go in a `fakes/` folder,** next to the real adapter (`packages/gcp/src/fakes/<same file name>.ts`, `packages/core/src/fakes/<same file name>.ts`, `apps/web/src/fakes/`), modelled on what Google really answers. No other file defines one, and `@soldeck/core` does not re-export them. Only the files that choose between the fake cloud (`SOLDECK_USE_FAKE_CLOUD=true`) and Google may import them; they are listed in `FAKE_OR_REAL_CHOOSERS` in `eslint.config.mjs`. Tests may import anything.
- **One concern per file, under 1,000 lines** in every source file of `apps/` and `packages/` (`tests/package-boundaries.test.ts`). The few longer files waiting for a split of their own are listed in that test with the reason, and may not grow. When a file grows past that, split it by meaning, with a name that says what it holds, and move the code without rewriting it.

## Conventions

### Plain-language UI copy

Soldeck is for one person running it on their own computer, who does not know OpenTofu or Soldeck's internals.

- No engine terms in anything the UI shows: no "OpenTofu", "plan", "state", "state bucket", "marker", "lock", "reconcile", "drift" or "backfill". Say "change preview", "Soldeck's records", "Soldeck's records bucket", "outside change", "check again".
- No raw ids, UUIDs or label keys where a name exists.
- Short sentences. No em dashes.
- Messages stored in database rows are never rewritten. `apps/web/src/lib/plain-messages.ts` maps known stored and worker messages to plain text when they are shown, and `errorMessage()` in `apps/web/src/lib/api.ts` applies it to every API error. When you add a worker or server message with an engine word in it, add a mapping there (with a test in `tests/plain-messages.test.ts`), or better, write the message in plain words.
- Raw error output from Google may stay as it is under "Technical details" or "Show full error".
- Everything must work at 390px width as well as on a desktop.
- A control the signed-in Google account cannot use is shown disabled with the reason, not hidden. The reason is exactly "Your Google account doesn't have `<permission>` in `<project>`." Gate on a permission from `ALL_CHECKED_PERMISSIONS` in `packages/core/src/gcp-permissions.ts` (`useProjectAccess().gate(permission)`). Never gate on anything else: Soldeck has no roles.
- When Google refuses an action, show its reason as it came (`errorMessage(error, fallback)`), never a generic message.

Code identifiers, API field names, logs and developer docs keep their technical names.

### Identity and checks on the server

Soldeck uses your own Google login and nothing more. Every call to Google Cloud uses the Application Default Credentials read in `packages/gcp/src/gcp-user-credentials.ts`; never add another way to get a token, a service account to act through, or a role check. Server checks come in three kinds:

1. **GCP permissions.** Google decides when the action runs. The server does not check them first; it passes Google's refusal on as `403 { code: "gcp_permission_denied" }` with Google's reason.
2. **Overridable warnings** (Protected Environments, Soldeck's own resources and records bucket, APIs in use, things still in use, basic roles, your own access, access for everyone or a whole domain, access for an identity from outside Google (workload and workforce identity, GKE workload identity), a copied database, skipping a final backup). Use `requireOverrides(...)` from `packages/core/src/overrides.ts`: collect every warning of the action and ask once. The request answers `409 confirmation_required` until it carries `confirmOverrides` with the matching codes, then proceeds. Record the accepted codes in the audit entry, and pass them to the worker when it checks the same thing again.
3. **Data-integrity guards** stay hard refusals: OpenTofu state locks, one operation at a time per resource or environment, schema and version guards, input validation, optimistic concurrency, and the check that stops two installs from writing the same state at once.

Typed-name confirmations on delete stay as they are. A delete with no typed name (a service, a secret, a job, an environment teardown) needs the `permanent_delete` code instead: the page's own "Delete?" dialog sends it with the first request, and a bare request is asked `409 confirmation_required`, so nothing is deleted from Google Cloud by accident. Every check is enforced in the API or the worker, not only in the UI. Every behaviour change gets a test. Every warning gets a server-side test for both cases (without the confirmation: `409` and nothing changed; with it: it proceeds and the confirmation is recorded), and every hard guard gets a test that sends the request the UI would never send and checks it is refused. Under Vitest the session is signed in as `you@example.com` with a fake account adapter, so tests never use a real Google account.

### Migrations

- One file per migration in `packages/db/src/migrations`, numbered in order (`NNN-short-name.ts`). Follow `047-install-id.ts`: take the advisory lock, check `soldeck_migrations` for the version, run the SQL, insert the version, all in one transaction.
- Register it at the end of the list in `packages/db/src/index.ts` and bump `DATABASE_SCHEMA_VERSION` in `packages/db/src/schema-version.ts`. `tests/schema-upgrade.test.ts` checks they agree. Update tests and docs that mention the current version.
- Prefer additive changes (new tables, new nullable columns). Never rewrite existing rows to change wording; map at render time instead.
- Old stored values must keep working: readers handle rows written before the migration.

### Linting

`pnpm lint` runs ESLint with `eslint.config.mjs`. It looks for mistakes, not style: the recommended rules of ESLint and typescript-eslint, a promise nobody waits for or handles (`no-floating-promises`, `no-misused-promises`), `==` where `===` was meant, unused variables and imports (a name starting with `_` is unused on purpose), imports used only as types without `type`, the React hooks rules (`rules-of-hooks`, `exhaustive-deps`) and the Next.js rules for the web app. Fix what it finds. A `// eslint-disable-next-line <rule> -- <why>` comment is only for a line where the code is right and the rule is wrong, and it says why; an unused one is itself an error.

Comments, test names and docs say why something is the way it is, not when it changed or which review found it: no internal round names or review finding numbers (`tests/no-internal-review-names.test.ts` checks every file except CHANGELOG.md).
- A migration must upgrade every older schema. `tests/schema-upgrade.test.ts` upgrades a real version-44 database (`tests/fixtures/schema-v44-6fd81a9.sql`) and checks that a database from a newer version is refused before anything changes. See [docs/upgrading.md](docs/upgrading.md) for what the person upgrading does.

### Commits and pull requests

- Keep a change focused. Run `pnpm typecheck`, `pnpm lint` and `pnpm test` before opening a pull request. CI runs them again, with the build, on every pull request.
- Describe what the person using Soldeck will notice, and how you checked it.
- Do not commit `.env`, credentials or anything from `.scratch/`.

By contributing you agree that your contributions are licensed under the Apache License 2.0 (see [LICENSE](LICENSE)).
