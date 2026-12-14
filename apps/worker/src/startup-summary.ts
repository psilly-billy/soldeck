import { describeCredentials, getSignedInAccount, type CredentialsDescription } from '@soldeck/gcp/gcp-user-credentials';

type Env = Record<string, string | undefined>;

/** host:port/database of a connection string. Never includes the user or password. */
export function describeConnection(connectionString: string): string {
  try {
    const url = new URL(connectionString);
    return `${url.hostname}:${url.port || 5432}${url.pathname || ''}`;
  } catch {
    return '(unparseable DATABASE_URL)';
  }
}

/** Startup lines for the worker log: which database, Google identity source and state-bucket mode it uses. */
export function workerStartupSummary(env: Env, connectionString: string): { lines: string[]; warnings: string[] } {
  const fake = env.SOLDECK_USE_FAKE_CLOUD === 'true';
  const sharedBucket = env.SOLDECK_STATE_BUCKET?.trim();
  const lines = [
    `database: ${describeConnection(connectionString)}${env.DATABASE_URL?.trim() ? '' : ' (local default; set DATABASE_URL to change)'}`,
    `Google identity: ${fake
      ? 'none (SOLDECK_USE_FAKE_CLOUD=true, no GCP calls)'
      : 'your own Google account (Application Default Credentials); Soldeck adds no permissions of its own'}`,
    `OpenTofu state: ${sharedBucket
      ? `per-project buckets; projects connected before SOLDECK_STATE_BUCKET was set keep gs://${sharedBucket}`
      : 'a private bucket in each project, created the first time a change there needs it (<project-id>-soldeck-state)'}`,
  ];
  return { lines, warnings: [] };
}

/** The "signed in as" line: honest about which credential Soldeck found, never a secret. */
export function signedInLine(credentials: CredentialsDescription, account: string | null): string {
  const where = credentials.source === 'environment_file' ? ` (GOOGLE_APPLICATION_CREDENTIALS: ${credentials.path})`
    : credentials.source === 'gcloud_file' ? ` (gcloud sign-in file ${credentials.path})`
      : credentials.source === 'metadata_server' ? ' (this Google Cloud machine\'s own identity)' : '';
  if (credentials.source === 'none') {
    return 'Google account: not signed in. Open Soldeck and click "Sign in with Google".';
  }
  return `Google account: ${account ?? 'signed in, but Google did not say which account'}${where}`;
}

/** Logs the startup summary. The account lookup runs in the background and never delays startup. */
export function logWorkerStartupSummary(env: Env, connectionString: string, log: (line: string) => void = console.log): void {
  const { lines, warnings } = workerStartupSummary(env, connectionString);
  log(`Soldeck worker starting\n${lines.map(line => `  ${line}`).join('\n')}`);
  for (const warning of warnings) console.warn(`Warning: ${warning}`);
  if (env.SOLDECK_USE_FAKE_CLOUD === 'true' || env.VITEST) return;
  void (async () => {
    try {
      const credentials = await describeCredentials();
      const account = credentials.source === 'none' ? null : await getSignedInAccount();
      log(`  ${signedInLine(credentials, account)}`);
    } catch (error) {
      log(`  Google account: could not be read (${error instanceof Error ? error.message : 'unknown error'})`);
    }
  })();
}
