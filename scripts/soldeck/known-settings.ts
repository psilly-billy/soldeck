// The SOLDECK_* environment variables Soldeck reads (docs/settings.md), and a warning for any other one
// that is set. A misspelt or made-up name is otherwise ignored without a word: a user who sets it believes
// it works (for example a made-up "skip automatic backups" name, while the worker goes on taking its daily
// backup). tests/known-settings.test.ts checks this list against every name the code reads.

type Env = Record<string, string | undefined>;

/** Every SOLDECK_* setting Soldeck reads, documented in docs/settings.md unless marked otherwise. */
export const SOLDECK_SETTINGS: readonly string[] = [
  // Everyday
  'SOLDECK_DB_PORT', 'SOLDECK_DB_PASSWORD', 'SOLDECK_AUTO_BACKUP', 'SOLDECK_SKIP_BACKUP', 'SOLDECK_WEB_PORT', 'SOLDECK_TOFU_BIN',
  'SOLDECK_UPDATE_CHECK', 'SOLDECK_UPDATE_CHANNEL',
  // GitHub
  'SOLDECK_GITHUB_APP_CREDENTIALS_FILE', 'SOLDECK_GITHUB_APP_CLIENT_ID', 'SOLDECK_GITHUB_APP_CLIENT_SECRET', 'SOLDECK_GITHUB_APP_SLUG',
  'SOLDECK_GITHUB_APP_PRIVATE_KEY', 'SOLDECK_GITHUB_APP_BASE_URL', 'SOLDECK_GITHUB_APP_SOURCE_BUCKET', 'SOLDECK_GITHUB_APP_SOURCE_BUCKET_PROJECT',
  'SOLDECK_GITHUB_APP_WEBHOOK_SUBSCRIPTION', 'SOLDECK_GITHUB_APP_WEBHOOK_SECRET_VERSION',
  'SOLDECK_GITHUB_WEBHOOK_SUBSCRIPTION', 'SOLDECK_GITHUB_WEBHOOK_SECRET_VERSION', 'SOLDECK_GITHUB_WEBHOOK_URL', 'SOLDECK_GITHUB_WEBHOOK_REPOSITORY',
  'SOLDECK_GITHUB_TOKEN',
  // Advanced and legacy
  'SOLDECK_STATE_BUCKET', 'SOLDECK_PLAN_DIR', 'SOLDECK_WORK_DIR', 'SOLDECK_ARTIFACT_REPOSITORY', 'SOLDECK_GITHUB_WEBHOOK_SERVICE',
  'SOLDECK_GITHUB_WEBHOOK_SERVICE_ACCOUNTS', 'SOLDECK_GITHUB_WEBHOOK_PROJECT', 'SOLDECK_SYSTEM_SERVICE_ACCOUNTS', 'SOLDECK_LOCAL_BIND_ADDRESS',
  'SOLDECK_OPEN_BROWSER', 'SOLDECK_DEV_TOOLS', 'SOLDECK_ACCESS_DIR',
  // Tests and development
  'SOLDECK_USE_FAKE_CLOUD', 'SOLDECK_FAKE_NEW_ACCOUNT', 'SOLDECK_LIVE_SMOKE_PROJECT_ID',
  // Set by Soldeck itself for the processes it starts, or by its own tests (not documented as settings)
  'SOLDECK_MIGRATION_BACKUP_CHECKED', 'SOLDECK_MIGRATION_CORRELATION_ID', 'SOLDECK_BUILD_SKIP_TYPE_CHECK', 'SOLDECK_PROVIDER_CACHE_DIR',
  'SOLDECK_LOCK_HOLDER_DIR', 'SOLDECK_ROOT_ENV',
  // Set by pnpm start's supervisor (scripts/soldeck/launch.mjs) and start.ts for an update from the app
  'SOLDECK_UPDATER', 'SOLDECK_LAUNCHER_PROTOCOL', 'SOLDECK_UPDATE_TARGET', 'SOLDECK_START_PID',
];

/** Families of names: the opt-in live tests read more `SOLDECK_LIVE_*` variables (each test file names its own). */
const SETTING_PREFIXES = ['SOLDECK_LIVE_'];

/** Settings earlier versions read and this one ignores (docs/upgrading.md). */
export const REMOVED_SOLDECK_SETTINGS: readonly string[] = [
  'SOLDECK_AUTH_MODE', 'SOLDECK_OPERATOR_TOKENS', 'SOLDECK_SESSION_SECRET', 'SOLDECK_OIDC_GOOGLE_CLIENT_ID',
  'SOLDECK_OIDC_GOOGLE_CLIENT_SECRET', 'SOLDECK_OIDC_IDENTITIES', 'SOLDECK_PUBLIC_ORIGIN', 'SOLDECK_ORG_ALLOWED_PROJECTS',
  'SOLDECK_WORKER_HEARTBEAT_FILE', 'SOLDECK_ALLOWED_DEV_ORIGINS', 'SOLDECK_ORGANIZATION_ID', 'SOLDECK_WEBHOOK_ORGANIZATION_ID',
  'SOLDECK_PRINCIPAL_EMAIL', 'SOLDECK_RUNTIME_TOKEN',
  // The webhook secret is read from Secret Manager (SOLDECK_GITHUB_WEBHOOK_SECRET_VERSION), never from .env.
  'SOLDECK_GITHUB_WEBHOOK_SECRET',
];

const words = (name: string) => name.replace(/^SOLDECK_/, '').split('_').filter(Boolean);

/** The known settings that share the most words with `name` (at most two), for "did you mean". */
function closest(name: string): string[] {
  const own = new Set(words(name));
  const scored = SOLDECK_SETTINGS.map(known => ({ known, shared: words(known).filter(word => own.has(word)).length }))
    .filter(entry => entry.shared > 0);
  const best = Math.max(0, ...scored.map(entry => entry.shared));
  return scored.filter(entry => entry.shared === best).map(entry => entry.known).slice(0, 2);
}

/** SOLDECK_* names set (in the environment or `.env`) that Soldeck does not read, sorted. */
export function unknownSoldeckSettings(env: Env): string[] {
  return Object.keys(env)
    .filter(name => name.startsWith('SOLDECK_') && env[name] !== undefined)
    .filter(name => !SOLDECK_SETTINGS.includes(name) && !SETTING_PREFIXES.some(prefix => name.startsWith(prefix)))
    .sort();
}

/**
 * One warning line for each SOLDECK_* name that is set but not a Soldeck setting: it has no effect. Names a
 * close known setting when there is one, and where the settings are listed. Never prints a value.
 */
export function unknownSettingLines(env: Env): string[] {
  return unknownSoldeckSettings(env).map(name => {
    if (REMOVED_SOLDECK_SETTINGS.includes(name)) {
      return `Warning: ${name} is set, but this version of Soldeck no longer reads it, so it has no effect. You can remove it (see docs/upgrading.md).`;
    }
    const near = closest(name);
    const hint = near.length ? ` Did you mean ${near.join(' or ')}?` : '';
    return `Warning: ${name} is set, but Soldeck has no setting with that name, so it has no effect.${hint} `
      + 'The settings are listed in docs/settings.md.';
  });
}
