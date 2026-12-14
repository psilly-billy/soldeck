import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { NextConfig } from 'next';

// `next dev` writes apps/web/AGENTS.md when it detects a coding agent. Keep that file up to date only
// where a developer already has one; a fresh clone stays clean (no untracked file after the first run).
const agentRules = existsSync(fileURLToPath(new URL('./AGENTS.md', import.meta.url)));

// This file imports nothing of the app, on purpose. Next.js restarts itself whenever this file
// changes and stops for good when the file does not load, so it must load by itself: a second file
// that is missing or half-written at that moment (an update in progress) would take Soldeck down.
// The two values below are the ones in src/security-headers.ts; tests/next-config.test.ts fails
// when they differ or when an import of the app comes back.
const BASELINE_PAGE_CONTENT_SECURITY_POLICY = "object-src 'none'; base-uri 'self'; frame-ancestors 'none'";
const PAGE_REFERRER_POLICY = 'same-origin';
const API_CONTENT_SECURITY_POLICY = "default-src 'none'; frame-ancestors 'none'";
const API_REFERRER_POLICY = 'no-referrer';
// The one API address whose handler answers with a page and that page's own policy (API_ADDRESSES_WITH_OWN_PAGE).
const API_ADDRESS_WITH_OWN_PAGE = 'github/app/start';

// `pnpm start` builds the web app when its files changed, and checks no types while it does: what it
// builds was type-checked before it was published (`pnpm typecheck`, and CI), and the check would add
// about half a minute to that start. `pnpm build` and CI build with the check.
const SKIP_TYPE_CHECK_SETTING = 'SOLDECK_BUILD_SKIP_TYPE_CHECK';

const config: NextConfig = {
  agentRules,
  // No `output: 'standalone'`: `pnpm start` serves the build from this folder with `next start`
  // (scripts/soldeck/next-dev.mjs), so a separate copy of the server and its dependencies is never used.
  outputFileTracingRoot: fileURLToPath(new URL('../..', import.meta.url)),
  transpilePackages: ['@soldeck/core', '@soldeck/db', '@soldeck/gcp'],
  serverExternalPackages: ['pg', 'pg-boss'],
  experimental: {
    // Because a proxy runs for every path, Next.js keeps the start of every request body in memory
    // before any check of ours runs, and silently cuts off what is over this size (10 MB when not
    // set). 2 MiB is twice the most any route may accept (MAX_BODY_LIMIT_BYTES in src/json-body.ts):
    // less memory per request, and a body that was cut off here is still longer than every route's
    // own limit, so the route answers 413 and never works with a shortened body.
    // tests/next-config.test.ts keeps the two numbers in step.
    proxyClientMaxBodySize: 2 * 1024 * 1024,
    // Turbopack's cache writes can trigger repeated dev reloads on Windows.
    ...(process.platform === 'win32' ? { turbopackFileSystemCacheForDev: false } : {}),
  },
  typescript: { ignoreBuildErrors: process.env[SKIP_TYPE_CHECK_SETTING] === '1' },
  // The security headers every answer carries are set per request by the proxy (src/proxy.ts) and
  // by `apiRoute` (src/api-route.ts). This is the fixed baseline for what Next.js answers without
  // running either: its own redirects and the development server's internal addresses. Where the
  // proxy runs, the header it sets replaces the one set here. The one API address that answers with
  // a page of its own gets no policy here: a header set here would replace the one its handler chose.
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
        ],
      },
      {
        source: `/api/((?!${API_ADDRESS_WITH_OWN_PAGE}).*)`,
        headers: [
          { key: 'Content-Security-Policy', value: API_CONTENT_SECURITY_POLICY },
          { key: 'Referrer-Policy', value: API_REFERRER_POLICY },
        ],
      },
      {
        source: '/((?!api/).*)',
        headers: [
          { key: 'Content-Security-Policy', value: BASELINE_PAGE_CONTENT_SECURITY_POLICY },
          { key: 'Referrer-Policy', value: PAGE_REFERRER_POLICY },
        ],
      },
    ];
  },
};

export default config;
