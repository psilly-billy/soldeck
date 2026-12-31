# Working on Soldeck

Reference for AI coding agents and contributors: architecture boundaries, commands, enforced invariants and where to look first.

> **In short**
> - Soldeck is a local-only Google Cloud control panel for one person acting as their own Google account (no hosted service, no teams, no Soldeck roles).
> - Run targeted tests (`pnpm vitest run <file>`, `pnpm test:unit`, `pnpm test:ui`) while iterating; run `pnpm typecheck`, `pnpm lint`, `pnpm test` and `pnpm build` before finishing.
> - Most rules under [Invariants](#invariants) name the lint rule or Vitest test that enforces them in CI. A rule marked *convention* has none: nothing fails if you break it, so follow it yourself.
> - Read `apps/web/node_modules/next/dist/docs/` before editing Next.js routing or rendering code.

## What Soldeck is

Soldeck runs on one person's own computer (Next.js web app, Node.js background worker, local PostgreSQL) and acts as that person's Google account through Application Default Credentials (ADC). It manages Cloud Run services and jobs, Cloud SQL databases (PostgreSQL and MySQL), Cloud Storage buckets, Secret Manager secrets, Pub/Sub topics, alerts and uptime checks, domains on a load balancer with firewall rules and caching, project APIs, IAM bindings, budget alerts and billing summaries across their Google Cloud projects, and takes proposals from AI agents that the person reads and may use. There is no hosted deployment, no multi-user mode, no Soldeck role system and no service-account impersonation.

## Repository map and import boundaries

| Path | What lives there |
|---|---|
| `apps/web` | Next.js UI (`src/app`, `src/components`), API handlers (`src/*-api.ts`), shared UI helpers (`src/lib`) and fakes (`src/fakes`). |
| `apps/worker` | Background worker (`src/main.ts`), OpenTofu runner, resource adoption and scheduled loops. Only the worker runs this code. |
| `packages/core` | Pure types, validation and domain rules (no database, no network); fakes in `src/fakes`. |
| `packages/gcp` | Shared Google Cloud REST adapters (`@soldeck/gcp/<file>` via `"./*": "./src/*.ts"` in `packages/gcp/package.json`), ADC auth (`src/gcp-user-credentials.ts`), client (`src/gcp-token-provider.ts`), errors (`src/gcp-api-error.ts`) and fakes (`src/fakes`). |
| `packages/db` | PostgreSQL stores, pg-boss queues, numbered migrations (`src/migrations`) and package-private store helpers (`src/internal`). |
| `infra/opentofu` | OpenTofu modules (`serverless-core`, `adopted-service`) and mock-provider tests (`tests/*.tftest.hcl`). |
| `infra/github-webhook` | Optional Cloud Run GitHub webhook receiver. |
| `scripts/soldeck` | Local CLI scripts: `setup:local`, `start`, `doctor`, `backup`, `access-link` and the take-over helper. |
| `scripts` | GitHub App registration helpers (`register-github-app.mjs`, `activate-github-app.ps1`). |
| `scripts/docs-screenshots` | `pnpm docs:screenshots`: retakes the pictures in `docs/images/` from a throw-away Soldeck in fake cloud mode (port 3131). Run by hand, not in CI. |
| `tests` | Vitest suites (`unit`, `ui`, `database` groups in `vitest.config.ts`), Playwright smoke (`tests/browser`) and opt-in live GCP tests (`tests/smoke`). |
| `docs` | User guides, reference docs and ADRs (`docs/adr`). |
| `CONTEXT.md` | Domain glossary (UI words and code identifiers). |

The diagram below shows the allowed and forbidden imports enforced by `soldeck/import-boundaries` in `eslint.config.mjs` ([ADR 0018](docs/adr/0018-package-boundaries.md)).

```mermaid
flowchart TD
  Web["apps/web\nNext.js UI and API routes"]
  Worker["apps/worker\nOpenTofu and background jobs"]
  Scripts["scripts/\nCLI helpers (start, doctor, backup)"]
  DB["packages/db\nPostgreSQL stores and pg-boss\n(src/internal is private)"]
  GCP["packages/gcp\nShared Google Cloud REST adapters"]
  Core["packages/core\nPure types, rules and validation"]

  Web --> DB
  Web --> GCP
  Web --> Core
  Worker --> DB
  Worker --> GCP
  Worker --> Core
  Scripts --> DB
  Scripts --> GCP
  Scripts --> Core
  DB --> GCP
  DB --> Core
  GCP --> Core

  Web x-.-x|"forbidden"| Worker
  Scripts -.-x|"forbidden"| Web
  Scripts -.-x|"forbidden"| Worker
```

Packages never import apps, scripts or tests, and product code never imports `tests/`. Files in `packages/*/src/internal/` are package-private. Fakes live only in `fakes/` folders and may be imported only by files listed in `FAKE_OR_REAL_CHOOSERS` in `eslint.config.mjs`, other fakes, or tests.

## Commands in order

Run targeted commands while iterating and the full checks before finishing:

```sh
pnpm install                                 # link workspace packages
pnpm typecheck                               # tsc --noEmit over apps, packages, scripts/soldeck, scripts/docs-screenshots, tests
pnpm vitest run tests/<file>.test.ts         # single test file (fast inner loop)
pnpm test:unit                               # pure logic tests (no jsdom, no PostgreSQL)
pnpm test:ui                                 # React components and pages in jsdom
pnpm test:db                                 # integration tests on throw-away soldeck_test_* DBs
pnpm lint                                    # ESLint + soldeck/import-boundaries (~2 min)
pnpm test                                    # all three groups (25-50 min on 4 cores; run before PR)
pnpm build                                   # typecheck + production Next.js build
pnpm test:browser                            # Playwright smoke test (port 3129, soldeck_browser_smoke DB)
pnpm docs:screenshots                        # retake docs/images (port 3131, soldeck_docs_shots DB)
```

For OpenTofu module changes, run `tofu fmt -check -recursive infra/opentofu`, and in both `infra/opentofu/serverless-core` and `infra/opentofu/adopted-service` run `tofu init -backend=false -lockfile=readonly`, `tofu validate` and `tofu test`.

## Invariants

- **Google calls and identity** (*convention*): All Google Cloud calls go through `packages/gcp` over REST using ADC (`packages/gcp/src/gcp-user-credentials.ts`, `packages/gcp/src/gcp-token-provider.ts`). Never add `@google-cloud/*` SDKs, service-account impersonation or Soldeck roles.
- **UI permission gating** (*convention*): Disable controls rather than hiding them, using `useProjectAccess().gate(permission)` (`apps/web/src/components/project-access.tsx`) with a permission from `ALL_CHECKED_PERMISSIONS` (`packages/core/src/gcp-permissions.ts`). The disabled reason must read `"Your Google account doesn't have <permission> in <project>."`
- **Three kinds of server checks** (*convention*; each warning and guard has its own feature test): (1) *GCP permissions:* let Google decide and pass refusals on as `403 { code: "gcp_permission_denied" }` (exception: `packages/gcp/src/gcp-database-metrics.ts` returns a sanitized `403 PERMISSION_DENIED` when every queried metric is denied). (2) *Overridable warnings:* collect warnings with `requireOverrides()` (`packages/core/src/overrides.ts`) to answer `409 confirmation_required` until `confirmOverrides` names all accepted codes; record accepted codes in audit entries and test both blocked and confirmed paths. Deletes without a typed name require `permanent_delete`. (3) *Data-integrity guards:* keep state locks, single-operation locks, schema guards, validation, optimistic concurrency and install-conflict checks as hard refusals.
- **API route wrapper:** Every `apps/web/src/app/api/**/route.ts` wraps its exported handlers with `apiRoute()` (`apps/web/src/api-route.ts`; 64 KiB default body limit, 1 MiB max). Enforced by `tests/api-route-table.test.ts`.
- **Reachable-project isolation:** Hidden projects must return the exact same error or empty result as nonexistent ones ([ADR 0006](docs/adr/0006-show-only-reachable-projects.md)). Every exported `packages/db/src` function taking an `actor` (including `src/internal/`) is walked automatically by `tests/scope-store-walk.test.ts`.
- **Boundaries, fakes and file size:** `eslint.config.mjs` (`soldeck/import-boundaries`) and `tests/package-boundaries.test.ts` enforce import boundaries, fake placement (`fakes/` + `FAKE_OR_REAL_CHOOSERS`) and a 1,000-line ceiling per source file in `apps/` and `packages/`. The few longer files listed in `LONG_FILES_TO_SPLIT` in that test are exempt but may not grow; a listed file that drops to 1,000 lines or fewer must be taken off the list.
- **Plain-language UI copy:** Never show engine terms (`OpenTofu`, `plan`, `state`, `drift`, `lock`, `reconcile`, `backfill`) or em dashes in UI text, and support 390 px width (*convention*; the change preview's own summary line, such as "Plan: 4 to add", still names the plan). Map stored or worker strings at render time in `apps/web/src/lib/plain-messages.ts` and `errorMessage()` (`apps/web/src/lib/api.ts`); never rewrite stored DB rows to change wording. `tests/plain-messages.test.ts` checks only that every known stored message is mapped to text without engine words.
- **Database migrations:** Add additive numbered migrations in `packages/db/src/migrations/NNN-short-name.ts` (follow `047-install-id.ts`), register them in `packages/db/src/index.ts` and bump `DATABASE_SCHEMA_VERSION` in `packages/db/src/schema-version.ts`. Verified against the v64 fixture by `tests/schema-upgrade.test.ts`.
- **Known settings list:** Every `SOLDECK_*` environment variable read by code must be registered in `scripts/soldeck/known-settings.ts`. Enforced by `tests/known-settings.test.ts`.
- **Clean comments and docs:** Say why something is the way it is, never when it changed or which review found it. No internal round numbers, evaluation numbers, gap codes or finding labels anywhere except `CHANGELOG.md`. Enforced by `tests/no-internal-review-names.test.ts`.
- **Test isolation guards:** `tests/database-guard.ts` refuses connections outside `soldeck_test_*` databases; `tests/process-guard.ts` blocks real `gcloud`, desktop browser launches and requests to Google domains.

## Never

- Call real Google Cloud or `gcloud` from tests, or run `tests/smoke/**` (`vitest.live.config.ts`) unless explicitly asked on a throw-away project.
- Touch port `3000`, the `soldeck` database, `.env`, the local access-key folder or `backups/` of a running instance.
- Send destructive test requests to a running instance; write server tests with `createHarness()` in `tests/harness.ts` instead.
- Run `tofu init` without `-lockfile=readonly`.
- Commit `.scratch/`, `.env`, credentials or database dumps.
- Push directly to `main` or `nightly`, or open a feature pull request against `main`. Work on `feat/...` or `fix/...` branches and merge into `nightly` by squash pull request after CI passes and review. Only a promotion of `nightly`, a release and an urgent fix go to `main` ([Branches and pull requests](CONTRIBUTING.md#branches-and-pull-requests)).
- Edit `apps/web/AGENTS.md` (auto-generated by `next dev` and gitignored).
- Add another auth mechanism, service-account impersonation, team roles, or rewrite stored DB rows to change UI copy.

## Next.js note

`apps/web` uses a Next.js version whose APIs and conventions may differ from earlier releases. Before changing routing, server components or rendering code, read the relevant guide under `apps/web/node_modules/next/dist/docs/`.

## How a change flows

1. Work on a `feat/...` or `fix/...` branch cut from `nightly`, never directly on `nightly` or `main`. Open the pull request against `nightly` and merge it by squash after CI passes and review. A feature reaches `main` later, when the maintainer has tried it on `nightly` and promotes `nightly`.
2. Add or extend tests for every behaviour change (prefer extending an existing test file over adding a file per fix).
3. Update the relevant user guide in `docs/` (and `CONTEXT.md` if terminology changes), following [Writing docs](CONTRIBUTING.md#writing-docs). Renamed headings break links: run `pnpm vitest run tests/docs-links.test.ts`. If a page with a screenshot changed, run `pnpm docs:screenshots --only <name>` and look at the pictures ([Screenshots](CONTRIBUTING.md#screenshots)).
4. If adding or changing a `SOLDECK_*` variable, update `scripts/soldeck/known-settings.ts`, `docs/settings.md` and `.env.example`.
5. Add a user-facing entry to `CHANGELOG.md`.
6. Add an ADR under `docs/adr/` when making a constraining architectural decision.
7. Write commit messages describing what the user notices and how you verified it.

## Where to look first

| Task | Start here |
|---|---|
| Add or change an overridable warning | `packages/core/src/overrides.ts` |
| Add a Google Cloud API call and fake | `packages/gcp/src/` and `packages/gcp/src/fakes/` |
| Change a change-preview setting line | `apps/worker/src/plan-setting-changes.ts` and `packages/core/src/setting-change-words.ts` |
| Change outside-change wording | `apps/worker/src/outside-changes.ts` |
| Add or check a UI permission gate | `packages/core/src/gcp-permissions.ts` and `apps/web/src/components/project-access.tsx` |
| Map a stored/worker error to plain UI copy | `apps/web/src/lib/plain-messages.ts` and `apps/web/src/lib/api.ts` |
| Add an API route or handler | `apps/web/src/api-route.ts`, `apps/web/src/app/api/` and `apps/web/src/*-api.ts` |
| Add a store method or DB migration | `packages/db/src/`, `packages/db/src/migrations/`, `packages/db/src/index.ts`, `packages/db/src/schema-version.ts` |
| Add an environment variable | `scripts/soldeck/known-settings.ts`, `docs/settings.md`, `.env.example` |
| Check UI words vs code identifiers | `CONTEXT.md` |
| Change a docs page or screenshot | [Documentation](CONTRIBUTING.md#documentation) (page layout, link test), `docs/README.md` (the index), `scripts/docs-screenshots/scenario.ts` |

## Related pages

- [Contributing guide](CONTRIBUTING.md): local setup, test infrastructure, CI jobs, OpenTofu lock updates, PR workflow, and how to write docs and retake screenshots.
- [Domain glossary](CONTEXT.md): canonical terms for UI copy and code.
- [Package boundaries ADR](docs/adr/0018-package-boundaries.md): rationale for workspace layering and fake isolation.
- [How Soldeck works](docs/how-it-works.md): architecture and how a change travels end to end.
