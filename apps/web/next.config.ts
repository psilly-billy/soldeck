import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { NextConfig } from 'next';

// `next dev` writes apps/web/AGENTS.md when it detects a coding agent. Keep that file up to date only
// where a developer already has one; a fresh clone stays clean (no untracked file after the first run).
const agentRules = existsSync(fileURLToPath(new URL('./AGENTS.md', import.meta.url)));

const allowedDevOrigins = process.env.SOLDECK_ALLOWED_DEV_ORIGINS
  ?.split(',')
  .map(origin => origin.trim())
  .filter(Boolean);

const config: NextConfig = {
  agentRules,
  output: 'standalone',
  outputFileTracingRoot: fileURLToPath(new URL('../..', import.meta.url)),
  transpilePackages: ['@soldeck/core', '@soldeck/db'],
  serverExternalPackages: ['pg', 'pg-boss'],
  // Turbopack's cache writes can trigger repeated dev reloads on Windows.
  ...(process.platform === 'win32' ? { experimental: { turbopackFileSystemCacheForDev: false } } : {}),
  ...(allowedDevOrigins?.length ? { allowedDevOrigins } : {}),
};

export default config;
