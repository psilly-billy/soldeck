# Serve a Production Build

**Status:** Accepted (2026-12-11).

`pnpm start` serves a production build of the web app, on 127.0.0.1 only, and builds it first when the files it is made from changed. The development server is for work on Soldeck itself, through `pnpm dev` (decided 2026-12-11; builds on [ADR 0008](0008-access-key-for-the-local-port.md)).

Before this decision, `pnpm start` ran the Next.js development server, and the app answered every request with HTTP 503 when `NODE_ENV` was `production`. Every user ran a development tool: each page and API address was compiled on its first request after every start (seconds each, sometimes tens of seconds), the web process held one to two gigabytes, the development tools button covered part of the page, and the development server's own addresses were part of what had to be guarded. The refusal of `NODE_ENV=production` stood for what it was meant to protect, listening only on this computer, without checking it.

## Decision

- **`pnpm start` serves `next start`.** The web process runs `next start --hostname 127.0.0.1 --port <port>` through `scripts/soldeck/next-dev.mjs`, with the check in front of the server loaded as before (`front-check.mjs`). The worker, the migrations at startup, the one-time link, opening the browser, Ctrl-C and stopping when the parent goes away work as before.
- **It builds when needed.** After a successful build, `pnpm start` writes a fingerprint next to it (`apps/web/.next/soldeck-build.json`): a SHA-256 over the contents of the web app, the worker code and packages it imports, the workspace files, the lockfile, the dependencies pnpm really installed (`node_modules/.pnpm/lock.yaml`), and the Node.js major version. Each start computes the fingerprint again (about 0.2 seconds) and builds when there is no build, when the fingerprints differ, or when the build has no fingerprint (made by hand or by an older Soldeck). Contents are compared, not dates or git commits, so an update with or without git, an edit and a `pnpm install` are all seen. Settings files (`.env*`) are not part of it: Next.js reads them when the server starts. Nor are files an operating system or editor leaves next to the sources (`.DS_Store`, `._*`, `Thumbs.db`, `desktop.ini`, `*~`, `*.orig`, `*.rej`, `*.bak`, vim swap and Emacs lock files): no code imports them, so leaving them out cannot serve a stale build, and counting them would cost a build for nothing.
- **The build is quiet and fails clearly.** Its output goes to `.local/logs/web-build.log`; the terminal gets one line when it starts, one every 30 seconds and one when it is done. A failed build stops the start with the last 25 lines of the log and the log's path. A failed or stopped build leaves no fingerprint, so the next start builds again. Each running `pnpm start` notes its process id in `.local/starts`. A start that has to build refuses, naming the process, while another start of the same folder still runs, because `next build` empties the folder that one serves from; two starts of one folder therefore never build together. A note whose process is gone is removed. The log is closed only when the build's output has ended (`close`, not `exit`).
- **No type check while starting.** `pnpm start` builds with `SOLDECK_BUILD_SKIP_TYPE_CHECK=1` (`typescript.ignoreBuildErrors` in `next.config.ts`). The code was type-checked before it was published (`pnpm typecheck` and CI), and the check would add about half a minute. `pnpm build` and CI keep it.
- **Where the server listens is what is checked, not how it was built.** Three layers, each enough on its own:
  - `next-dev.mjs` gives Next.js `--hostname 127.0.0.1` when no address is given, accepts only `127.0.0.1`, `::1` or `localhost`, and refuses to start on any other address. It reads every spelling Next.js accepts (`--hostname x`, `--hostname=x`, `-H x`, `-Hx`), refuses `--` (after it Next.js would read options as plain words), and puts the address first. It passes the address to the app as `SOLDECK_LOCAL_BIND_ADDRESS`, whatever a setting said.
  - The check in front of the server closes, unanswered, every connection that arrived at an address of this computer that is not loopback (`socket.localAddress`), before anything reads it. It says so in the terminal when the server listens on such an address.
  - The app answers HTTP 503 when the declared address is not loopback, or when it runs without the check in front of it, in production and development alike. Only a test runner, as a test, runs app code without it.
- **The guards are unchanged.** The `Host` check, the access key, the check that no other page started the request, and the security headers are the same functions in production. The access cookie has no `Secure` attribute (plain http on this computer), so linking a browser works the same way; `tests/local-access.test.ts` runs the checks with `NODE_ENV=production`.
- **No `output: 'standalone'`.** The build is served from this folder, so a separate copy of the server and its dependencies is never used and is no longer made.
- **The worker still runs through `tsx`.** It imports TypeScript from the packages directly. A compiled worker would need a build step and a fingerprint of its own for a start-up saving of about a second and a few tens of megabytes; it is not worth that now.
- **No Next.js telemetry.** The wrapper sets `NEXT_TELEMETRY_DISABLED=1` unless the user set it, because every install now builds.
- **`pnpm dev` stays the development server**, through the same wrapper and checks. `SOLDECK_ALLOWED_DEV_ORIGINS` is gone: nothing but Soldeck's own pages may use the development server's addresses.

## Measured

On one Windows computer with the fake cloud, after signing in, the first and second request of each address after a start:

| | Development server (before) | Production build (after) |
|---|---|---|
| Web process memory | 1,217 MB | 241 MB |
| `GET /api/cloud-targets` | 478 ms, then 77 ms | 38 ms, then 33 ms |
| `GET /api/activity` | 478 ms, then 58 ms | 33 ms, then 26 ms |
| `GET /api/install` | 345 ms, then 80 ms | 46 ms, then 39 ms |
| Start page | 11,234 ms, then 217 ms | 970 ms, then 41 ms |

A first build from nothing took 41 seconds there; a later start with nothing changed is ready in about 5 seconds.

## Considered Options

- **Keep the development server:** Rejected, for the reasons above.
- **Build in `pnpm install` (a `postinstall` script) or in the installer only:** Rejected. A `git pull` or an edit without `pnpm install` would then serve a stale build. Comparing the fingerprint at every start costs a fifth of a second.
- **Decide by git commit:** Rejected. A download without git, an uncommitted edit and a `pnpm install` do not change the commit.
- **Decide by file dates:** Rejected. A checkout or a copy changes dates without changing content, and some copies keep old dates on new content.
- **Serve the standalone output:** Rejected. It needs the static files copied in after each build, and the check in front of the server loads the app's TypeScript from the folder anyway.

## Consequences

- The first start after installing or updating takes one to three minutes longer, once. Later starts are faster than before, and every page is fast on its first visit.
- Changing a file in this folder and running `pnpm start` builds again. For work on Soldeck itself, `pnpm dev` and `pnpm worker` reload on every change.
- `apps/web/.env.development` and `apps/web/.env.development.local` are not read by `pnpm start`; it warns when either holds a setting.
- A second `pnpm start` of the same folder that would have to build refuses until the first one stops. A `pnpm build` by hand is not held back; do not run one while Soldeck runs from that folder.
