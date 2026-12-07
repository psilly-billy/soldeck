// Env-file helpers shared by the local tooling (setup, doctor, start) and the web dev wrapper.
// Plain JavaScript so `node scripts/soldeck/next-dev.mjs` runs without a TypeScript loader.
// Types: env.d.mts.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseEnv } from 'node:util';

/** Files `next dev` reads from apps/web, highest priority first. */
export const NEXT_DEV_ENV_FILES = ['.env.development.local', '.env.local', '.env.development', '.env'];

export function parseEnvText(text) {
  return { ...parseEnv(text) };
}

/** Parsed values of an env file, or {} when it does not exist. */
export function readEnvFile(path) {
  if (!existsSync(path)) return {};
  return parseEnvText(readFileSync(path, 'utf8'));
}

/**
 * Values from the repo-root .env that the web app should also see: every key that is not already set
 * in the real environment and not defined in any of apps/web's own env files (those keep precedence).
 */
export function rootEnvOverlay(rootValues, appValues, processEnv) {
  const overlay = {};
  for (const [key, value] of Object.entries(rootValues)) {
    if (processEnv[key] !== undefined) continue;
    if (Object.prototype.hasOwnProperty.call(appValues, key)) continue;
    overlay[key] = value;
  }
  return overlay;
}

/** Merged values of apps/web's env files as `next dev` would read them (earlier files win). */
export function readAppEnvValues(appDir, files = NEXT_DEV_ENV_FILES) {
  const merged = {};
  for (const file of files) {
    for (const [key, value] of Object.entries(readEnvFile(join(appDir, file)))) {
      if (!(key in merged)) merged[key] = value;
    }
  }
  return merged;
}

/**
 * The environment the local tooling should use: real environment first, then the repo-root .env.
 * Does not modify process.env.
 */
export function loadRootEnv(rootDir, processEnv = process.env) {
  const fileValues = readEnvFile(join(rootDir, '.env'));
  return { ...fileValues, ...stripUndefined(processEnv) };
}

function stripUndefined(env) {
  const out = {};
  for (const [key, value] of Object.entries(env)) if (value !== undefined) out[key] = value;
  return out;
}
