// The two Cloud SQL engines Soldeck creates databases with, and what differs between them.

/**
 * A stored database spec names its engine by the version field it has: `postgresVersion` or
 * `mysqlVersion`. A spec without `mysqlVersion` is PostgreSQL, so every database stored before MySQL
 * was offered stays exactly what it was.
 */
export const DATABASE_ENGINES = ['postgres', 'mysql'] as const;
export type DatabaseEngine = typeof DATABASE_ENGINES[number];

export interface DatabaseVersionOption { value: string; label: string }

/** Newest first, as the form lists them. */
export const POSTGRES_VERSION_OPTIONS: readonly DatabaseVersionOption[] = [18, 17, 16, 15, 14, 13]
  .map(major => ({ value: `POSTGRES_${major}`, label: `PostgreSQL ${major}` }));

/**
 * MySQL 5.7 is left out: Google keeps it only in paid extended support. 8.4 is the long-term
 * support release, so a new database gets it.
 */
export const MYSQL_VERSION_OPTIONS: readonly DatabaseVersionOption[] = [
  { value: 'MYSQL_8_4', label: 'MySQL 8.4' },
  { value: 'MYSQL_8_0', label: 'MySQL 8.0' },
];

export const DATABASE_VERSION_OPTIONS: Readonly<Record<DatabaseEngine, readonly DatabaseVersionOption[]>> = {
  postgres: POSTGRES_VERSION_OPTIONS,
  mysql: MYSQL_VERSION_OPTIONS,
};

/** The version a new database of each engine gets when the form is first opened. */
export const DEFAULT_DATABASE_VERSIONS: Readonly<Record<DatabaseEngine, string>> = {
  postgres: 'POSTGRES_16',
  mysql: 'MYSQL_8_4',
};

/** `MYSQL_8_0` → 8.0, `MYSQL_8_4` → 8.4; null for anything Soldeck does not offer. Comparable with `<`. */
export function mysqlMajorVersion(version: unknown): number | null {
  if (typeof version !== 'string') return null;
  const match = /^MYSQL_8_([04])$/.exec(version);
  return match ? Number(`8.${match[1]}`) : null;
}

/** The engine of a stored or parsed spec: MySQL only when it has `mysqlVersion`. */
export function databaseEngine(spec: { mysqlVersion?: unknown } | null | undefined): DatabaseEngine {
  return spec && typeof spec.mysqlVersion === 'string' && spec.mysqlVersion ? 'mysql' : 'postgres';
}

/** The Cloud SQL `database_version` of a spec, such as `POSTGRES_16` or `MYSQL_8_4`. */
export function databaseVersion(spec: { postgresVersion?: unknown; mysqlVersion?: unknown } | null | undefined): string {
  const version = databaseEngine(spec) === 'mysql' ? spec?.mysqlVersion : spec?.postgresVersion;
  return typeof version === 'string' ? version : '';
}

/**
 * The engine of a Cloud SQL `databaseVersion` as Google reports it (any instance in the project,
 * not only the versions Soldeck offers), or null for another engine such as SQL Server.
 */
export function engineOfDatabaseVersion(version: unknown): DatabaseEngine | null {
  if (typeof version !== 'string') return null;
  if (version.startsWith('POSTGRES_')) return 'postgres';
  if (version.startsWith('MYSQL_')) return 'mysql';
  return null;
}

export function databaseEngineLabel(engine: DatabaseEngine): 'PostgreSQL' | 'MySQL' {
  return engine === 'mysql' ? 'MySQL' : 'PostgreSQL';
}

/** `POSTGRES_16` → `PostgreSQL 16`, `MYSQL_8_0_31` → `MySQL 8.0.31`; anything else as it is. */
export function databaseVersionLabel(version: string): string {
  const postgres = /^POSTGRES_(\d+)$/.exec(version);
  if (postgres) return `PostgreSQL ${postgres[1]}`;
  const mysql = /^MYSQL_(\d+(?:_\d+)*)$/.exec(version);
  return mysql ? `MySQL ${mysql[1].replaceAll('_', '.')}` : version;
}

export function databasePort(engine: DatabaseEngine): 5432 | 3306 {
  return engine === 'mysql' ? 3306 : 5432;
}

/** The Cloud SQL flag that turns on IAM database authentication: MySQL spells it with an underscore. */
export function iamAuthenticationFlag(engine: DatabaseEngine): 'cloudsql.iam_authentication' | 'cloudsql_iam_authentication' {
  return engine === 'mysql' ? 'cloudsql_iam_authentication' : 'cloudsql.iam_authentication';
}

/**
 * The database user name Cloud SQL gives a service account with IAM database authentication.
 * PostgreSQL keeps the email without `.gserviceaccount.com`; MySQL keeps only the part before `@`.
 */
export function iamServiceAccountUserName(email: string, engine: DatabaseEngine): string {
  return engine === 'mysql' ? email.replace(/@.*$/, '') : email.replace(/\.gserviceaccount\.com$/, '');
}

/** Settings only PostgreSQL has, by spec field, with the words a refusal names them by. */
export const POSTGRES_ONLY_DATABASE_SETTINGS = {
  logMinDurationMs: 'Slow query logging',
  pgStatStatements: 'Statement tracking',
  databaseFlags: 'Custom memory flags (work_mem, maintenance_work_mem)',
} as const;

/** The refusal of a PostgreSQL-only setting sent for a MySQL database. */
export function postgresOnlySettingMessage(field: keyof typeof POSTGRES_ONLY_DATABASE_SETTINGS): string {
  return `${POSTGRES_ONLY_DATABASE_SETTINGS[field]} is a PostgreSQL setting. MySQL databases do not have it.`;
}

/** The refusal of an edit that would change a database's engine. */
export const DATABASE_ENGINE_CHANGE_MESSAGE =
  'A database keeps the engine it was created with. Create a new database to use the other engine.';

/** The `max_connections` values accepted per engine; MySQL's is Cloud SQL's documented range for the flag. */
export const MAX_CONNECTIONS_RANGE: Readonly<Record<DatabaseEngine, { min: number; max: number }>> = {
  postgres: { min: 14, max: 262140 },
  mysql: { min: 1, max: 100000 },
};

/**
 * The versions of an existing (external) Cloud SQL instance a Service or Job can be bound to. The SQL
 * twin is `BINDABLE_EXTERNAL_DATABASE_VERSION_SQL`: both must say the same.
 */
export const BINDABLE_EXTERNAL_DATABASE_VERSION = /^(?:POSTGRES_(?:1[3-8])|MYSQL_(?:5_7|8_0(?:_\d+)?|8_4))$/;
export const BINDABLE_EXTERNAL_DATABASE_VERSION_SQL = '^(POSTGRES_(1[3-8])|MYSQL_(5_7|8_0(_[0-9]+)?|8_4))$';

export function bindableExternalDatabaseVersion(version: unknown): boolean {
  return typeof version === 'string' && BINDABLE_EXTERNAL_DATABASE_VERSION.test(version);
}
