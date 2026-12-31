# Contributing to Soldeck

Guide for human contributors: local development setup, test infrastructure, CI jobs, OpenTofu modules and pull request conventions.

> **In short**
> - Install prerequisites, run `pnpm install` and `pnpm setup:local`, then develop with `pnpm dev` and `pnpm worker` in separate terminals.
> - Iterate with `pnpm vitest run <file>`, `pnpm test:unit` and `pnpm test:ui`; run `pnpm typecheck`, `pnpm lint`, `pnpm test` and `pnpm build` before opening a pull request.
> - Tests run in throw-away `soldeck_test_*` databases against fake cloud adapters and never call Google Cloud.
> - Changing a page in `docs/`? Follow [Documentation](#documentation): the page layout, the link test and `pnpm docs:screenshots`.
> - Working with an AI coding agent or looking for the package diagram, invariants checklist and task index? Start in [AGENTS.md](AGENTS.md) ([CLAUDE.md](CLAUDE.md) points there too).

## Development setup

You need:

- **Git**, to clone the repository and work with branches.
- **Node.js** 24, or 22.13 or later in the Node 22 line (`"engines": { "node": "^22.13.0 || ^24.0.0" }` in `package.json`).
- **pnpm** 11 (`"packageManager": "pnpm@11.2.2"`). `corepack enable` gives you the right version.
- **Docker** with Compose v2, for the local PostgreSQL. Or your own PostgreSQL via `DATABASE_URL`.
- **Google Cloud CLI** (`gcloud`), if you want to use a real Google account. Soldeck's start page signs you in through it (`gcloud auth application-default login`).
- **OpenTofu** (`tofu`), only if you want to make real changes in Google Cloud.

```sh
pnpm install
pnpm setup:local   # checks tools, creates .env, starts PostgreSQL in Docker (safe to re-run)
pnpm start         # builds the web app when its files changed, then runs it and the worker; open http://127.0.0.1:3000
pnpm doctor        # re-runs the checks without changing anything
pnpm backup        # backs up the database to backups/ (read-only; restore steps in docs/backup-and-restore.md)
pnpm access-link   # prints a fresh one-time link to link a browser (or --cookie / --reset)
```

`pnpm start` serves a production build and rebuilds it whenever files change, which takes a minute or more. While developing, run `pnpm dev` (the web development server) and `pnpm worker` (the background worker) in separate terminals instead. See [docs/settings.md](docs/settings.md) for ports and running a second copy, and [docs/how-it-works.md](docs/how-it-works.md) for the architecture.

The web app uses a Next.js version whose APIs may differ from earlier releases: read the guides in `apps/web/node_modules/next/dist/docs/` before changing routing or rendering code.

## Tests

```sh
pnpm test                               # all three groups below (about 7 minutes on Linux CI and 10 on Windows CI; varies by machine)
pnpm test:unit                          # plain logic only: no browser page, no database (under a minute)
pnpm test:ui                            # React components and pages in jsdom
pnpm test:db                            # everything that needs PostgreSQL
pnpm vitest run tests/foo.test.ts       # one file
pnpm test:coverage                      # the whole suite with a coverage report in coverage/
pnpm typecheck                          # tsc --noEmit over apps, packages, scripts/soldeck, scripts/docs-screenshots and tests
pnpm lint                               # ESLint over the whole repo (about two minutes)
pnpm build                              # typecheck, then the production web build
```

- **Three test groups:** `pnpm test` runs `unit`, `ui` and `database` in order (`vitest.config.ts`). A file is grouped by what it contains: `// @vitest-environment jsdom` makes it `ui`, an import of `tests/harness.ts` or `tests/test-database.ts` makes it `database`, and everything else is `unit`. Iterate with single files or `pnpm test:unit` / `pnpm test:ui`, and run `pnpm test` before opening a pull request.
- **Throw-away databases:** Tests never touch your dev database (`tests/database-guard.ts` refuses any connection outside `soldeck_test_*`). Each database test copies a migrated template database (`soldeck_test_template_<hash>`) through `tests/test-database.ts` or `createHarness()` in `tests/harness.ts`, then drops its copy. The template rebuilds automatically when `packages/db/src` or the lockfile changes, and leftover `soldeck_test_*` databases older than six hours are swept on each run. `TEST_DATABASE_URL` overrides the PostgreSQL server (default: the bundled database using `SOLDECK_DB_PORT` and `SOLDECK_DB_PASSWORD` from the environment or `.env`; the user must be able to create databases).
- **Fake cloud and process guards:** Integration tests use `FakeCloudExecutionAdapter` and run signed in as `you@example.com`. `tests/process-guard.ts` blocks tests from launching real `gcloud`, opening a browser or calling Google domains. Pass your own `spawn`, and use a local fake server on `127.0.0.1`, an in-memory store or a stubbed `fetch`.
- **Keep the suite lean:** Keep one test file per page or module, not one per fix. Extend an existing test file before adding a new one. Do not test by matching source text with regexes, and avoid real waits when fake timers or polling on the result work.

### Continuous integration

Every pull request and every push to `main` or `nightly` runs `.github/workflows/ci.yml` as six checks from five job definitions (no Google credentials or secrets needed, so fork pull requests run all checks):

- **Decide whether to check:** A fast gate job that skips duplicate runs when `nightly` is fast-forwarded to `main`'s already-checked commit after a promotion, and runs the remaining five checks on every pull request and every other push.
- **Typecheck, build and test (Node 22 and Node 24 on Linux):** Two matrix runs (`Typecheck, build and test (Node 22)` and `Typecheck, build and test (Node 24)`): `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint` (Node 24), production web build (started once to verify it answers), `pnpm test` against a PostgreSQL service container matching `docker-compose.yml`, and the browser smoke test (Node 24).
- **Typecheck, build and test on Windows (Node 24):** The same install, typecheck, build and `pnpm test`, using pinned EnterpriseDB PostgreSQL 16 binaries verified by `PG_VERSION` and `PG_SHA256`. Windows-only tests (`it.runIf(process.platform === 'win32')`), such as `tests/private-path-windows.test.ts`, run for real here.
- **Dependency audit:** `pnpm audit --prod --audit-level high`. Fails on known high or critical advisories in runtime dependencies.
- **OpenTofu modules:** `tofu fmt -check -recursive -diff infra/opentofu`, then `tofu init -backend=false -input=false -lockfile=readonly`, `tofu validate` and `tofu test` for `serverless-core` and `adopted-service` with OpenTofu 1.13.9.

Every GitHub Action is pinned to a full commit SHA (with its release tag in a comment), and PostgreSQL is pinned to an image digest. To update them:

- **GitHub Action:** Find the release commit with `git ls-remote --tags https://github.com/<owner>/<action>` and update both the SHA and the comment.
- **PostgreSQL image:** Read the digest with `docker buildx imagetools inspect postgres:16` and update `docker-compose.yml` and `.github/workflows/ci.yml` together (a test checks they match).
- **Windows PostgreSQL zip:** Download `https://get.enterprisedb.com/postgresql/postgresql-<version>-windows-x64-binaries.zip`, compute its SHA-256 (`Get-FileHash` or `sha256sum`) and update `PG_VERSION` and `PG_SHA256` together.

### Browser smoke test

`tests/browser` walks through Soldeck in Chromium via Playwright: it opens a one-time access link, signs in as the fake Google account, adds a project, opens the project's tabs and environment tabs, and visits Blueprints, Activity, Settings and System health. Any browser console error, uncaught page error or failed request fails the test.

It is not part of `pnpm test`. Run it separately:

```sh
pnpm exec playwright install --only-shell chromium   # once, and after a Playwright update
pnpm test:browser                                     # starts its own Soldeck, runs the test, stops it
```

It runs in fake cloud mode on port `3129` with a fresh `soldeck_browser_smoke` database and a temporary access-key folder. It refuses port `3000` and the `soldeck` database, stops if its port is already in use, and drops its database at the end. Optional settings:

| Setting | Default | Notes |
|---|---|---|
| `SOLDECK_BROWSER_PORT` | `3129` | Web port for the smoke run. |
| `SOLDECK_BROWSER_DATABASE` | `soldeck_browser_smoke` | Throw-away database created and dropped by the run. |
| `SOLDECK_BROWSER_SERVER` | `dev` | `dev` runs the development server (~1 min); `start` serves the production build (run `pnpm --filter @soldeck/web build` first). |

Failed runs save screenshots and traces to `.local/browser-smoke` (`pnpm exec playwright show-trace <folder>/trace.zip`).

### OpenTofu modules

The OpenTofu modules live in `infra/opentofu` (`serverless-core`, and `adopted-service` for **This is mine**). `serverless-core` has mock-provider tests in `tests/*.tftest.hcl` that need no Google sign-in or records bucket:

```sh
cd infra/opentofu/serverless-core
tofu init -backend=false -lockfile=readonly
tofu validate
tofu test
tofu fmt -check -recursive ..
```

`tofu init` creates a gitignored `.terraform/` folder. Always pass `-lockfile=readonly` so you do not rewrite the committed lock file.

#### Changing the OpenTofu provider version

The provider version is pinned in `infra/opentofu/serverless-core/versions.tf` and `infra/opentofu/adopted-service/main.tf`, with checksums in each module's `.terraform.lock.hcl`. Change both modules together, then run in each module folder:

```sh
tofu providers lock -platform=linux_amd64 -platform=linux_arm64 -platform=darwin_amd64 -platform=darwin_arm64 -platform=windows_amd64
```

Commit the updated lock files with the version change. Saved previews keep the lock file they were created with, so older previews continue to apply.

### Live tests against real GCP

`tests/smoke/**` is excluded from `pnpm test` and runs only via `vitest.live.config.ts`:

```sh
SOLDECK_LIVE_SMOKE_PROJECT_ID=<throwaway-project-id> \
pnpm exec vitest run --config vitest.live.config.ts tests/smoke/<file>.smoke.test.ts
```

These tests act as your Application Default Credentials account. Follow these rules:

- Always use a throw-away project that holds nothing you care about. Never point a live test at a production project.
- Keep `vitest.live.config.ts` serial (one file at a time) with long timeouts.
- Any live test that changes resources needs a guard like `tests/smoke/live-database-guard.ts` (locked to `SOLDECK_LIVE_SMOKE_PROJECT_ID` and generated resource names, blocking IAM, Storage and Secret Manager writes).
- Clean up created resources in `afterAll`, even when the test fails.

### Never send a destructive test request to a real instance

A request that "should be refused" or "should ask for confirmation" is still destructive if the check has a bug. Never replay a test script against the Soldeck instance you use day to day. Prefer server-side tests with `createHarness()` in `tests/harness.ts`: they are faster and cannot reach real Google Cloud resources.

If you must test manually over HTTP, use a throw-away instance with no worker running, `SOLDECK_USE_FAKE_CLOUD=true` (or an empty `CLOUDSDK_CONFIG`) and a throw-away database, and verify the target port and database before sending each request.

## Repository layout

See [AGENTS.md](AGENTS.md#repository-map-and-import-boundaries) for the full folder table, the package-import Mermaid diagram, `scripts/soldeck` helpers (including `access-link`) and the "Where to look first" task table.

### Where code goes

[ADR 0018](docs/adr/0018-package-boundaries.md) explains the workspace layout; `pnpm lint` (`soldeck/import-boundaries` in `eslint.config.mjs`) and `tests/package-boundaries.test.ts` enforce it.

- **Shared code belongs in a package, never in an app:** Put Google Cloud calls in `packages/gcp`, pure types and rules in `packages/core`, and PostgreSQL stores or queues in `packages/db`. Never import across `apps/web` and `apps/worker`, and never import an app from `scripts/` or a package.
- **Store internals stay private:** When splitting a store in `packages/db/src`, put its parts in `packages/db/src/internal/` and re-export the public API from the store file. Every exported `packages/db/src` function taking an `actor` (including `internal/`) is checked for reachable-project isolation by `tests/scope-store-walk.test.ts`.
- **Fakes live in `fakes/` folders:** Place fakes next to their real adapters (`packages/gcp/src/fakes/`, `packages/core/src/fakes/`, `apps/web/src/fakes/`, `apps/worker/src/fakes/`). Only files in `FAKE_OR_REAL_CHOOSERS` (`eslint.config.mjs`), other fakes, and tests may import them.
- **One concern per file, under 1,000 lines:** Every source file in `apps/` and `packages/` must stay at or under 1,000 lines (`tests/package-boundaries.test.ts`). The few longer files waiting for a split of their own are listed there and may not grow. When a file exceeds 1,000 lines, split it by meaning with clear file names and move code without rewriting it.

## Conventions

See [AGENTS.md](AGENTS.md#invariants) for the compact checklist of every enforced invariant and its test. The sections below explain the reasoning and human contributor expectations.

### Plain-language UI copy

Soldeck is for one person running it on their own computer, who does not know OpenTofu or Soldeck's internals. Check [CONTEXT.md](CONTEXT.md) for canonical user-facing words vs code identifiers.

- Keep engine terms out of UI text: no "OpenTofu", "plan", "state", "state bucket", "marker", "lock", "reconcile", "drift" or "backfill". Say "change preview", "Soldeck's records", "Soldeck's records bucket", "outside change" and "check again".
- Avoid raw IDs, UUIDs or label keys where a name exists. Use short sentences and no em dashes.
- Never rewrite stored database rows to change wording. Map stored or worker messages at render time in `apps/web/src/lib/plain-messages.ts` (with a test in `tests/plain-messages.test.ts`), and let `errorMessage()` in `apps/web/src/lib/api.ts` pass API errors through it. Raw Google error details may stay under "Technical details" or "Show full error".
- Support 390 px mobile widths as well as desktop layouts.
- Disable controls the signed-in Google account cannot use instead of hiding them. Gate only on permissions from `ALL_CHECKED_PERMISSIONS` (`packages/core/src/gcp-permissions.ts`) via `useProjectAccess().gate(permission)` (`apps/web/src/components/project-access.tsx`), with the exact reason `"Your Google account doesn't have <permission> in <project>."`
- When Google refuses an action, show Google's reason through `errorMessage(error, fallback)`, never a generic message.

Code identifiers, API field names, logs and developer docs keep their technical names.

### Identity and checks on the server

Soldeck acts solely as your signed-in Google account via Application Default Credentials (`packages/gcp/src/gcp-user-credentials.ts`). Never add another token path, service-account impersonation or Soldeck role check. Every API route under `apps/web/src/app/api/**/route.ts` wraps its handlers in `apiRoute()` (`apps/web/src/api-route.ts`, checked by `tests/api-route-table.test.ts`).

Server checks fall into three kinds:

1. **GCP permissions:** Google decides when the action runs. Pass Google's refusal on as `403 { code: "gcp_permission_denied" }` with Google's reason. (One exception: `packages/gcp/src/gcp-database-metrics.ts` returns a sanitized `403 PERMISSION_DENIED` when every queried metric fails with permission denied.)
2. **Overridable warnings:** Use `requireOverrides(...)` (`packages/core/src/overrides.ts`) for risky actions Google allows (Protected Environments, Soldeck system resources, APIs or resources in use, basic roles, own access, public or external-identity access, copied databases, skipping a final backup, high cost, pull-through repos). Collect all warnings and return `409 confirmation_required` once until the request carries matching `confirmOverrides`, then record accepted codes in the audit log and pass them to the worker if it checks again.
3. **Data-integrity guards:** Keep OpenTofu state locks, single-operation locks, schema/version guards, input validation, optimistic concurrency and install-conflict checks as hard refusals.

Deletes without a typed-name confirmation require the `permanent_delete` override code (sent by the UI dialog; bare API calls receive `409 confirmation_required`). Enforce every check on the server, not only in the UI. Test every warning both ways (without confirmation: `409` and no change; with confirmation: succeeds and records the override) and test every hard guard with a request the UI would not send.

### Migrations

- Put each migration in `packages/db/src/migrations/NNN-short-name.ts`, following `047-install-id.ts`: take the advisory lock, check `soldeck_migrations` for the version, run the SQL and insert the version in one transaction.
- Register it at the end of the migration list in `packages/db/src/index.ts` and bump `DATABASE_SCHEMA_VERSION` in `packages/db/src/schema-version.ts`. Update any tests or docs that name the current version.
- Prefer additive changes (new tables, new nullable columns) and keep older stored rows readable. Never rewrite existing rows just to change UI copy.
- A migration must upgrade every older schema. `tests/schema-upgrade.test.ts` checks that `DATABASE_SCHEMA_VERSION` matches the newest migration, upgrades a version-64 database (the oldest schema from the first public release) all the way to the current schema version, and verifies that a database from a newer version is refused before anything changes. See [docs/upgrading.md](docs/upgrading.md) for the user upgrade flow.

### Linting

`pnpm lint` runs ESLint (`eslint.config.mjs`) to catch real mistakes rather than formatting style: recommended ESLint and typescript-eslint rules, unhandled or misused promises (`no-floating-promises`, `no-misused-promises`), `eqeqeq`, unused variables or imports (prefix intentionally unused names with `_`), `consistent-type-imports`, React hooks (`rules-of-hooks`, `exhaustive-deps`), Next.js rules and `soldeck/import-boundaries`.

Use `// eslint-disable-next-line <rule> -- <why>` only when the code is right and the rule does not fit, explaining why; unused disable directives are errors.

Comments, test names and docs must explain why something is the way it is, never when it changed or which review found it. No internal round numbers, evaluation numbers, gap codes or finding labels may appear anywhere except `CHANGELOG.md` (`tests/no-internal-review-names.test.ts`).

### Branches and pull requests

There are two long-lived branches:

| Branch | What it holds | What goes into it |
|---|---|---|
| `nightly` | Finished features that are being tried out. It may be ahead of `main`, and it is not released. | Squash pull requests from `feat/...` and `fix/...` branches. |
| `main` | What has been tried on `nightly`. Releases are cut from it. | A promotion of `nightly`, a release pull request, and an urgent fix. |

- Do all work on a short-lived `feat/...` or `fix/...` branch cut from `nightly`. Never push directly to `nightly` or `main`.
- Open the pull request against `nightly` and merge it by squash after CI passes and review. Do not open a feature pull request against `main`.
- A feature reaches `main` when a maintainer has tried it and promotes `nightly` ([Promoting nightly to main](docs/releasing.md#promoting-nightly-to-main)).
- An urgent fix for something already on `main` may go to `main` directly, from a `fix/...` branch cut from `main`. Open the same fix against `nightly` too, so the two do not drift apart.
- To try `nightly` yourself, run it from its own checkout with its own port and database, next to the install you rely on ([Run more than one Soldeck install](docs/multiple-installs.md)).
- Keep each pull request focused. Run `pnpm typecheck`, `pnpm lint`, `pnpm test` and `pnpm build` before opening a pull request.
- Update relevant guides in `docs/`, register any new `SOLDECK_*` setting in `scripts/soldeck/known-settings.ts`, `docs/settings.md` and `.env.example`, and add a user-facing note to `CHANGELOG.md`.
- Describe what the person using Soldeck will notice, and how you checked it.
- Never commit `.env`, credentials or anything from `.scratch/`.
- Maintainers cutting a release follow [docs/releasing.md](docs/releasing.md).

By contributing you agree that your contributions are licensed under the Apache License 2.0 (see [LICENSE](LICENSE)).

## Documentation

The pages in `docs/` are for one person who runs Soldeck on their own computer, and for AI agents that work on it. Update the page a change affects in the same pull request.

### Writing docs

Every guide page follows the same layout:

```text
# Task-shaped title, sentence case
One line: what this page helps you do.
> **In short** 3 to 5 bullets a reader can act on
## Before you start      (only if needed)
## <Tasks>               numbered steps, one action each, UI labels in bold exactly as in the code
## Reference             tables: settings, values, limits, what gets created
## What can go wrong     symptom and fix, linking into the troubleshooting pages
## How it works          optional, or a link to the reference page or ADR
## Related pages
```

- **Truth first.** Every claim must match the code. Look up button labels in `apps/web/src/components`, commands in `package.json` and `scripts/soldeck`, settings in the code. If you cannot confirm a claim, leave it out.
- **Short.** Paragraphs of at most about 120 words; past that use a list or a table. Pages of at most about 3,000 words; past that split off a reference page.
- **One home per concept.** Explain a thing once, on its own page; elsewhere write one sentence and a link.
- **Plain words.** Short sentences. Explain a technical word the first time, or link the [glossary](CONTEXT.md): the bold word is the one for screen text, the _In code_ name the one for code. Put code names in table cells, not in headings. No em dashes in quoted UI text.
- **Nothing internal or personal.** No review or round numbers, no internal names, no personal details, real project IDs, email addresses or local paths. Demo names are invented (`demo-project`, `shop-web`, `you@example.com`).
- **Diagrams** are Mermaid blocks, which GitHub renders: `flowchart`, `sequenceDiagram` or `stateDiagram-v2`, at most about 12 nodes, with one sentence above saying what the diagram shows. The link test checks only a diagram's first line, so render a changed diagram once by hand: save it as `diagram.mmd` outside the repository and run `npx -y @mermaid-js/mermaid-cli@11 -i diagram.mmd -o diagram.svg`.

### Links

`tests/docs-links.test.ts` checks every relative link and `#anchor` in the top-level Markdown files, every page under `docs/` and every `README.md` under `infra/`, case-sensitively, by GitHub's anchor rules. It also checks that every picture in `docs/images/` is used by a page, and the first line of each Mermaid diagram. It is part of `pnpm test`; run it alone with:

```sh
pnpm vitest run tests/docs-links.test.ts
```

Renaming a heading changes its anchor. Search the whole repository for the old anchor and fix every link. Two headings are also named by text in messages the code prints, so keep them: "Database password" and "OpenTofu's lock on the records is held" in `docs/troubleshooting.md`.

### Screenshots

The images in `docs/images/` are made by a script, not by hand. Run `pnpm docs:screenshots` while the bundled PostgreSQL container is running; Soldeck itself does not need to be running, but stop `pnpm dev` in this folder first, because both use `apps/web/.next`. The script starts its own Soldeck in fake cloud mode on port 3131 with its own database `soldeck_docs_shots`, creates demo data with invented names, saves the pictures into `docs/images/`, and removes the database again. Nothing reaches Google Cloud.

| Option | What it does |
|---|---|
| `--only <name>[,<name>]` | Takes only these pictures (the whole demo is still built). Use it after a change to one screen. |
| `--out <folder>` | Writes into another folder first, to compare before replacing. |
| `--server start` | Runs against the production build (run `pnpm build` first). The default is the development server. |
| `--keep-on-failure` | Leaves Soldeck running after an error so you can look at the page; Ctrl+C ends it. |

- On a failure it saves the page to `.local/docs-screenshots-failure.png`.
- A picture whose pixels did not change is not written again. Pictures with clock times (Activity, the map's snapshot date) differ on every run, so redo only the ones you changed.
- Look at every changed picture before you commit it: a picture can be correct for the script and still wrong for the page that uses it. Keep alt texts free of counts, so the next re-shoot cannot make them wrong.
- To add a picture, add a step to `scripts/docs-screenshots/scenario.ts` and use the picture in a page.
- The script writes a few rows of its own database directly and is run only by hand, not in CI. After a database migration it may need repair: it stops with a message when the database schema version differs from the one it was written for (`WRITTEN_FOR_SCHEMA` in `run.ts`).

## Related pages

- [AGENTS.md](AGENTS.md): AI agent reference, repository map, package import diagram, enforced invariants and "Where to look first".
- [CONTEXT.md](CONTEXT.md): domain glossary for UI copy and code identifiers.
- [ADR 0018: Package boundaries](docs/adr/0018-package-boundaries.md): workspace layering and fake isolation design.
- [Settings reference](docs/settings.md): environment variables, ports and running a second copy.
- [How Soldeck works](docs/how-it-works.md): system components and change lifecycle.
