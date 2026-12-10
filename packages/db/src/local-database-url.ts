/** Host port of the Compose PostgreSQL service when `SOLDECK_DB_PORT` is not set (see docker-compose.yml). */
export const DEFAULT_LOCAL_DB_PORT = 5439;

type Env = Record<string, string | undefined>;

/** Parses a TCP port. Returns null for anything that is not a whole number from 1 to 65535. */
export function parsePort(value: string | undefined): number | null {
  const text = value?.trim();
  if (!text || !/^\d+$/.test(text)) return null;
  const port = Number(text);
  return port >= 1 && port <= 65_535 ? port : null;
}

/** The Compose database port: `SOLDECK_DB_PORT` when valid, else 5439. */
export function localDatabasePort(env: Env = process.env): number {
  return parsePort(env.SOLDECK_DB_PORT) ?? DEFAULT_LOCAL_DB_PORT;
}

/** Connection string for the local Compose database, honouring `SOLDECK_DB_PORT` and `SOLDECK_DB_PASSWORD`
 *  (`pnpm setup:local` writes a random one; installs from before that setting still have `soldeck`).
 *  The password is used as it is, not trimmed, because Compose passes it on unchanged. */
export function localDatabaseUrl(env: Env = process.env): string {
  const password = env.SOLDECK_DB_PASSWORD || 'soldeck';
  return `postgres://soldeck:${encodeURIComponent(password)}@127.0.0.1:${localDatabasePort(env)}/soldeck`;
}

/** `DATABASE_URL` when set, else the local Compose database. */
export function databaseUrlFromEnv(env: Env = process.env): string {
  return env.DATABASE_URL?.trim() || localDatabaseUrl(env);
}
