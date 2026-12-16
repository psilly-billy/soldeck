import { isUuid } from './applications';
import { cronScheduleProblem } from './cron-schedule';
import { aboutUsd, estimateCosts, type CostEstimate } from './cost-estimate';
import { POINT_IN_TIME_RECOVERY_COST, PRICED_REGIONS, regionPrices } from './gcp-prices';
import {
  DEFAULT_SERVICE_EXPOSURE, exposureServiceFields, parseServiceSpec, serviceUrlEnvVarName,
  type ManagedResource, type ServiceExposure, type ServiceSpec, type StructuralChange,
} from './managed-resources';
import {
  databaseDefaults, googleRefusesBucketName, parseBucketSpec, parseDatabaseSpec, parseJobSpec, parseSecretMetadata, secretNameProblem,
  type BucketSpec, type DatabaseSpec, type JobSpec, type SecretMetadata,
} from './managed-extras';

const entries = [
  ['web-app-postgres', 'Web app with PostgreSQL', 'applications', 'web', 'db', '', 'config'],
  ['api-async-worker', 'API with async worker', 'applications', 'api', '', '', 'config', 'worker'],
  ['scheduled-etl', 'Scheduled ETL', 'automation', 'etl', '', 'data', 'config'],
  ['internal-admin-tool', 'Internal admin tool', 'applications', 'admin', 'db', '', 'config'],
  ['n8n-automation', 'n8n automation', 'automation', 'n8n', 'db', '', 'encryption-key'],
  ['self-hosted-analytics', 'Self-hosted analytics', 'analytics', 'analytics', 'db', '', 'app-secret'],
  ['static-site-spa', 'Static site / SPA', 'content', 'site', '', 'assets', ''],
  ['webhook-receiver', 'Webhook receiver', 'automation', 'webhook', '', '', 'signing-key', 'processor'],
  ['ai-rag-service', 'AI RAG service', 'ai', 'api', 'db', 'documents', 'config'],
] as const;

export type BlueprintId = typeof entries[number][0];
export type BlueprintCategory = 'applications' | 'automation' | 'content' | 'analytics' | 'ai';

export interface BlueprintCostEstimate {
  currency: 'USD';
  period: 'month';
  /** In general terms; the preview's `cost` has the numbers for the project's region. */
  notes: string;
}

export type BlueprintParameter =
  | { key: 'stackPrefix'; label: string; required: true; maxLength: 32 }
  /** "Who can reach it" of the primary service, as for a Deploy. Public needs `confirmPublicAccess`. */
  | { key: 'exposure'; label: string; options: readonly ServiceExposure[]; default: ServiceExposure }
  | { key: 'databaseTier'; label: string; options: readonly ['micro', 'small', 'medium']; default: 'micro' }
  /** Point-in-time recovery of the database: on by default, as for any new database (`databaseDefaults`). */
  | { key: 'pointInTimeRecovery'; label: string; default: boolean; help: string }
  | { key: 'schedule'; label: string; default: string };

/**
 * The public application image a Blueprint's main service is meant to run. Soldeck never deploys a
 * tag as such: when it deploys the image it resolves the tag to its digest at that moment and
 * deploys `docker.io/…@sha256:…`, recording both (as for any image deploy). A tag that moves later
 * changes nothing that runs.
 */
export interface BlueprintImage {
  /** The resource (by key) that runs the image: always the main service. */
  resourceKey: string;
  /** A public Docker Hub image by tag, in canonical form: `docker.io/NAMESPACE/NAME:TAG`. */
  reference: string;
  /**
   * True: the launch deploys the image once the service is set up (the image starts without
   * further settings). False: the image needs settings only you can give first (a database
   * address and password); the post-deploy steps say which, and you deploy it from the service page.
   */
  deployOnLaunch: boolean;
  /** The image's own documentation, which the service settings below follow. */
  documentation: string;
}

export interface BlueprintDefinition {
  id: BlueprintId;
  name: string;
  category: BlueprintCategory;
  provisioningScope: 'infrastructure';
  version: 1;
  parameters: BlueprintParameter[];
  limitations: string[];
  postDeploySteps: string[];
  costEstimate: BlueprintCostEstimate;
  /** The GCP permissions the signed-in Google account needs to create the blueprint's resources. */
  requiredPermissions: string[];
  /** The application image of the main service, for Blueprints that name one. The others run Google's placeholder. */
  image?: BlueprintImage;
  /** What the launch sets up in the database once it exists, for Blueprints with a database. */
  setup?: BlueprintSetupDescription;
  /**
   * What is at risk when this app is Public before its first sign-in (an owner account anyone can
   * claim, or published default credentials). Shown with the Public confirmation.
   */
  publicExposureWarning?: string;
}

/** One step to take once the launch is done. `command` is a command to copy and run on your computer. */
export interface BlueprintStep {
  text: string;
  command?: string;
}

/** What the steps can name: who can reach the main service, and where it is. */
export interface BlueprintStepContext {
  exposure?: ServiceExposure;
  /** The main service's name (`<prefix>-<primary>`). */
  serviceName?: string;
  region?: string;
  /** The Google Cloud project ID. */
  projectId?: string;
}

/**
 * Opens an Authenticated Cloud Run service on this computer as the signed-in gcloud account
 * (http://localhost:8080), which a plain browser visit cannot: it gets 403 Forbidden.
 */
export function serviceProxyCommand(serviceName: string, region: string, projectId: string): string {
  return `gcloud run services proxy ${serviceName} --region=${region} --project=${projectId}`;
}

/** Why an Authenticated service needs the proxy, in one sentence. */
export const AUTHENTICATED_PROXY_NOTE = 'An Authenticated service answers 403 Forbidden to a plain browser visit. '
  + 'To open it from this computer as your Google account, run this command, then open http://localhost:8080 '
  + '(run gcloud auth login first if gcloud asks you to sign in).';

/**
 * A value the launch makes on your computer once the database exists, and stores only as a new
 * version of one of the launch's secrets. It is never shown, logged, audited or kept by Soldeck.
 *
 * - `database-password`: the password of the database user.
 * - `database-url`: `postgresql://USER:PASSWORD@PRIVATE_IP:5432/DATABASE?…`, with that password.
 * - `random-key`: a long random value (an encryption key or an app secret).
 */
export type BlueprintGeneratedValue = 'database-password' | 'database-url' | 'random-key';

/** A secret the launch fills, and the variable the main service reads it as. */
export interface BlueprintSetupSecret {
  /** The secret's resource key (its name is `<prefix>-<key>`). */
  key: string;
  /** The variable the main service reads it as (the binding's chosen variable name). */
  variable: string;
  value: BlueprintGeneratedValue;
}

/** A plain variable the launch sets on the main service once the database exists. */
export interface BlueprintSetupVariable {
  name: string;
  /** The value, or `private-ip`: the database's private IP address, known once it exists. */
  value: string | { from: 'private-ip' };
}

/**
 * The database part of a launch, after the database instance exists: a logical database and a
 * built-in user with a long random password in it, the generated values written as new versions of
 * the launch's secrets, then one follow-up change that connects the main service (the secrets under
 * their variable names, and the plain variables). Approving the launch approves that change too.
 */
export interface BlueprintSetupDescription {
  /** The logical database created in the instance. */
  logicalDatabase: string;
  /** The built-in database user, the owner of the app's tables. */
  user: string;
  secrets: BlueprintSetupSecret[];
  variables: BlueprintSetupVariable[];
}

/** The setup of one launch with its resource names, as the preview shows it. Never holds a value it generates. */
export interface BlueprintSetupPreview {
  /** The database instance and the main service the setup connects. */
  database: string;
  service: string;
  logicalDatabase: string;
  user: string;
  secrets: { name: string; variable: string; value: string }[];
  variables: { name: string; value: string }[];
  /** Plain sentences: when it runs, what approving the launch approves, what it costs. */
  notes: string[];
}

export type BlueprintSetupState =
  /** The launch's resources are not all set up yet (its change waits, runs or failed). */
  | 'waiting_for_launch'
  /** Ready: the next sweep (within a minute) runs it. */
  | 'pending'
  /** A try failed; the next one comes by itself. */
  | 'retrying'
  /** It waits for your decision about this environment (a copied database, a records copy). */
  | 'held'
  /** It stopped after its last allowed try. */
  | 'stopped'
  /** Its follow-up change is in progress. */
  | 'connecting'
  /** Its follow-up change failed or was discarded. */
  | 'follow_up_stopped'
  | 'done';

/** A launch's setup as the page and the API show it. Never holds a value. */
export interface BlueprintSetupStatus {
  launchId: string;
  blueprintId: BlueprintId;
  service: string;
  database: string;
  state: BlueprintSetupState;
  /** What happens next, in plain words. */
  message: string;
  /** When the next try comes by itself (state `retrying`). */
  nextAttemptAt: string | null;
  /** "Try setup again" may be chosen now. */
  canRetry: boolean;
  /** The launch's image waits for the setup (it deploys once the follow-up change is applied). */
  imageWaiting: boolean;
}

export type BlueprintResource = { key: string } & (
  | { resourceType: 'service'; spec: ServiceSpec }
  | { resourceType: 'job'; spec: JobSpec }
  | { resourceType: 'database'; spec: DatabaseSpec }
  | { resourceType: 'secret'; spec: SecretMetadata }
  | { resourceType: 'bucket'; spec: BucketSpec }
);

export interface BlueprintParams {
  stackPrefix: string;
  exposure?: ServiceExposure;
  databaseTier?: 'micro' | 'small' | 'medium';
  pointInTimeRecovery?: boolean;
  schedule?: string;
}

export interface BlueprintPreviewRequest {
  blueprintId: BlueprintId;
  params: BlueprintParams;
  /**
   * The launch this preview is for. Bucket names end in a few characters taken from it, so the
   * preview names exactly what the launch with the same requestId creates. Omitted: a new one.
   */
  requestId?: string;
}
export interface BlueprintLaunchRequest extends BlueprintPreviewRequest {
  requestId: string;
  /** The user confirmed PUBLIC_ACCESS_STATEMENT. Required when the primary service is Public. */
  confirmPublicAccess?: boolean;
  /**
   * The digest the launch sheet showed for the Blueprint's image tag. The tag is resolved again at the
   * launch; another digest refuses it (`image_tag_moved`). Checked by the store (image-reference.ts).
   */
  expectedDigest?: unknown;
}
export interface BlueprintPreviewResponse {
  blueprint: BlueprintDefinition;
  /** The requestId the resource names were made for. Launch with it to create exactly these names. */
  requestId: string;
  resources: BlueprintResource[];
  canLaunch: boolean;
  blockers: BlueprintErrorBody[];
  /** The approximate monthly cost of `resources` in the project's region (cost-estimate.ts), with the values the launch stores. */
  cost: CostEstimate;
  /** What the launch sets up in the database once it exists, for Blueprints with a database. */
  setup?: BlueprintSetupPreview;
}
export interface BlueprintLaunchResponse {
  launchId: string;
  change: StructuralChange;
  resources: ManagedResource[];
  replayed: boolean;
}
export interface BlueprintErrorBody { error: string; code: string }
export class BlueprintError extends Error {
  constructor(public readonly code: string, message: string, public readonly status = 400) {
    super(message);
  }
}

const defaultSchedule = '0 * * * *';

/** The cheapest smallest database in any priced region: a micro instance with 10 GB of storage. */
const cheapestDatabase = Math.min(...PRICED_REGIONS.map(region => {
  const prices = regionPrices(region)!;
  return prices.sqlMicro + 10 * prices.sqlSsdGib;
}));

/** The approximate monthly cost of a Blueprint's resources in `region`. */
export function blueprintCost(resources: readonly BlueprintResource[], region: string): CostEstimate {
  return estimateCosts(resources, region);
}

/**
 * How many characters of the launch's requestId end each bucket name. Bucket names are unique across
 * all of Google Cloud, so a name built from the prefix alone (`demo-data`) is often taken. Five base-36
 * characters keep the longest name (32-character prefix, `-documents`) within Soldeck's 48.
 */
export const BLUEPRINT_BUCKET_SUFFIX_LENGTH = 5;

/** The permission Soldeck checks before creating each kind of resource (as for a single resource). */
const createPermission = {
  service: 'run.services.create',
  job: 'run.jobs.create',
  database: 'cloudsql.instances.create',
  bucket: 'storage.buckets.create',
  secret: 'secretmanager.secrets.create',
} as const;

/**
 * What the database setup of a launch asks Google for, as the signed-in account, among the
 * permissions Soldeck checks (gcp-permissions.ts): setting a database user's password (the
 * Connections feature's check; Google decides on creating the user and the logical database), and
 * adding a version to each secret it fills.
 */
const setupPermissions = ['cloudsql.users.update', 'secretmanager.versions.add'];

/** The permission to grant access to a Cloud Run service (Public, or another service allowed to call it). */
export const INVOKER_GRANT_PERMISSION = 'run.services.setIamPolicy';

/**
 * The application images, checked against each image's documentation:
 *
 * - n8n (https://docs.n8n.io/hosting/installation/server-setups/google-cloud-run/): listens on 5678;
 *   Cloud Run reserves `/healthz`, so n8n's health check moves to `/health`
 *   (`N8N_ENDPOINT_HEALTH=health`); reached over https (`N8N_PROTOCOL=https`); 2Gi of memory; a
 *   single instance, because n8n without queue mode is not built to run as several; CPU always
 *   allocated (`--no-cpu-throttling` in n8n's guide): with CPU only during requests, n8n's start-up
 *   work, task runner and database connections stall between requests, and it never becomes usable
 *   (seen in a real project: database connection time-outs and an expired task runner token). Its database
 *   settings (https://docs.n8n.io/hosting/configuration/environment-variables/database/) are set by
 *   the launch's database setup (`blueprintSetups`).
 * - Umami (https://docs.umami.is/docs): the PostgreSQL build listens on `PORT` (Cloud Run sets it to the
 *   container port, 3000) and needs `DATABASE_URL` and `APP_SECRET` before it starts; the launch's
 *   database setup fills both, so it deploys once they are set.
 */
const blueprintImages: Partial<Record<BlueprintId, BlueprintImage & {
  service: {
    port: number; memoryPreset: ServiceSpec['memoryPreset']; maxInstances: number; env?: { name: string; value: string }[];
    cpuAlwaysAllocated?: boolean;
  };
  limitations: string[];
  /** The app's first visit (owner account, first sign-in), as it reads for each choice of who can reach it. */
  firstVisit: Record<ServiceExposure, string>;
  publicWarning: string;
}>> = {
  'n8n-automation': {
    resourceKey: 'n8n',
    reference: 'docker.io/n8nio/n8n:3.6.4',
    deployOnLaunch: true,
    documentation: 'https://docs.n8n.io/hosting/installation/server-setups/google-cloud-run/',
    service: {
      port: 5678, memoryPreset: '2Gi', maxInstances: 1, cpuAlwaysAllocated: true,
      env: [
        { name: 'N8N_PORT', value: '5678' },
        { name: 'N8N_PROTOCOL', value: 'https' },
        { name: 'N8N_ENDPOINT_HEALTH', value: 'health' },
        { name: 'GENERIC_TIMEZONE', value: 'UTC' },
      ],
    },
    limitations: [
      'Deploys the n8n image docker.io/n8nio/n8n:3.6.4 once the database is connected. Soldeck pins the tag to its digest at launch, so what runs never changes on its own.',
      'n8n keeps workflows and credentials in the PostgreSQL database the launch creates, encrypted with a key the launch generates. Deleting <prefix>-encryption-key makes the stored credentials unreadable.',
      'The service runs at most one instance: n8n without queue mode does not run as several. Its CPU stays allocated while the instance runs, as n8n needs, so the instance is charged for all the time it runs, not only while it handles requests. With no minimum instance Cloud Run stops it within about 15 minutes of the last request, and schedules and polling triggers run only while it runs.',
    ],
    firstVisit: {
      authenticated: 'Through the proxy, open n8n and create its owner account. Until you do, the first person who opens n8n can create it, so do this before you make the service Public.',
      public: 'Open the service address at once and create n8n\'s owner account: until you do, anyone who finds the address can create it and take over n8n.',
      internal: 'Internal: only the project\'s own network can reach n8n, so you cannot open it from your browser. To create n8n\'s owner account, change Who can reach it to Authenticated on the service page and open it with gcloud run services proxy.',
    },
    publicWarning: 'n8n\'s owner account is created by the first person who opens it. If n8n is Public before you create it, anyone who finds the address can claim it. '
      + 'Safer: launch as Authenticated, create the owner account through gcloud run services proxy, then make the service Public.',
  },
  'self-hosted-analytics': {
    resourceKey: 'analytics',
    reference: 'docker.io/umamisoftware/umami:3.5.1',
    deployOnLaunch: true,
    documentation: 'https://docs.umami.is/docs',
    service: { port: 3000, memoryPreset: '1Gi', maxInstances: 3 },
    limitations: [
      'Runs Umami (docker.io/umamisoftware/umami:3.5.1), an open-source web analytics app that stores its data in PostgreSQL. It deploys once the database is connected. Soldeck pins the tag to its digest at launch.',
    ],
    firstVisit: {
      authenticated: 'Through the proxy, open Umami, sign in with its first account, admin / umami, and change the password at once. Do this before you make the service Public.',
      public: 'Open the service address at once, sign in with Umami\'s first account, admin / umami, and change the password: until you do, anyone can sign in with these published credentials.',
      internal: 'Internal: only the project\'s own network can reach Umami, so you cannot open it from your browser. To sign in with its first account (admin / umami) and change the password, change Who can reach it to Authenticated on the service page and open it with gcloud run services proxy.',
    },
    publicWarning: 'Umami starts with the published sign-in admin / umami. If Umami is Public before you change that password, anyone can sign in. '
      + 'Safer: launch as Authenticated, sign in and change the password through gcloud run services proxy, then make the service Public.',
  },
};

const appDatabase = (secret: BlueprintSetupSecret): BlueprintSetupDescription => ({
  logicalDatabase: 'app', user: 'app', secrets: [secret], variables: [],
});

/**
 * The database setup of each Blueprint with a database (`BlueprintSetupDescription`). Every secret
 * here is a resource of the launch, bound to the main service under `variable`.
 *
 * Soldeck connects a database to a service over the database's private IP address: the service
 * sends its traffic into the environment's private network (Direct VPC egress), and the database
 * has no public address. Cloud SQL accepts only encrypted connections there (`ENCRYPTED_ONLY`) with
 * its own certificate authority, so clients encrypt without checking the certificate against a public one:
 *
 * - n8n: `DB_POSTGRESDB_SSL_ENABLED=true` with `DB_POSTGRESDB_SSL_REJECT_UNAUTHORIZED=false`.
 * - Umami (Prisma with node-postgres): `sslmode=require&uselibpqcompat=true`, which node-postgres reads
 *   as libpq does (encrypted, certificate not checked); without `uselibpqcompat` it would check it.
 * - The others: `sslmode=require`, the libpq meaning most PostgreSQL clients follow.
 */
export const blueprintSetups: Partial<Record<BlueprintId, BlueprintSetupDescription & { urlOptions?: string }>> = {
  'web-app-postgres': appDatabase({ key: 'database-url', variable: 'DATABASE_URL', value: 'database-url' }),
  'internal-admin-tool': appDatabase({ key: 'database-url', variable: 'DATABASE_URL', value: 'database-url' }),
  'ai-rag-service': appDatabase({ key: 'database-url', variable: 'DATABASE_URL', value: 'database-url' }),
  'n8n-automation': {
    logicalDatabase: 'n8n', user: 'n8n',
    secrets: [
      { key: 'encryption-key', variable: 'N8N_ENCRYPTION_KEY', value: 'random-key' },
      { key: 'db-password', variable: 'DB_POSTGRESDB_PASSWORD', value: 'database-password' },
    ],
    variables: [
      { name: 'DB_TYPE', value: 'postgresdb' },
      { name: 'DB_POSTGRESDB_HOST', value: { from: 'private-ip' } },
      { name: 'DB_POSTGRESDB_PORT', value: '5432' },
      { name: 'DB_POSTGRESDB_DATABASE', value: 'n8n' },
      { name: 'DB_POSTGRESDB_USER', value: 'n8n' },
      { name: 'DB_POSTGRESDB_SSL_ENABLED', value: 'true' },
      { name: 'DB_POSTGRESDB_SSL_REJECT_UNAUTHORIZED', value: 'false' },
    ],
  },
  'self-hosted-analytics': {
    logicalDatabase: 'umami', user: 'umami', urlOptions: 'sslmode=require&uselibpqcompat=true',
    secrets: [
      { key: 'database-url', variable: 'DATABASE_URL', value: 'database-url' },
      { key: 'app-secret', variable: 'APP_SECRET', value: 'random-key' },
    ],
    variables: [],
  },
};

/** Failed tries of a launch's database setup after which Soldeck stops trying by itself (about two hours of waits: 1, 2, 4… 60 minutes). */
export const BLUEPRINT_SETUP_MAX_TRIES = 8;

/** Secret Manager's price in plain words, for the launch form and the docs. */
export const SECRET_MANAGER_COST_NOTE = 'Secret Manager: the first 6 active secret versions in a billing account are free, '
  + 'then each version costs about $0.06 a month. The launch keeps one version in each secret it fills: '
  + 'a try that fails destroys the versions it wrote, and a destroyed version costs nothing.';

/**
 * What a Node app must do with a `DATABASE_URL` that ends in `sslmode=require`: node-postgres (`pg`),
 * and Prisma or Drizzle on top of it, read `require` as "verify the certificate", and Cloud SQL's
 * certificate names no IP address. libpq, psycopg, pgx, postgres.js and Prisma's own engine read it
 * as libpq does (encrypt, do not verify).
 */
export const NODE_POSTGRES_URL_NOTE = 'Node apps on node-postgres (pg), or Prisma or Drizzle using it: add &uselibpqcompat=true '
  + 'to DATABASE_URL before connecting, or the connection fails with a certificate error. The connection stays encrypted; '
  + 'the certificate is not verified (SECURITY.md says why). Other PostgreSQL clients need nothing.';

/** How the setup describes a generated value: never the value itself. */
const generatedValueLabel: Record<BlueprintGeneratedValue, string> = {
  'database-password': 'the database user\'s password, generated at launch',
  'database-url': 'postgresql://USER:PASSWORD@PRIVATE_IP:5432/DATABASE with the generated password',
  'random-key': 'a long random value, generated at launch',
};

/** What a plain variable of the setup is set to, in words for the preview. */
export function setupVariableLabel(variable: BlueprintSetupVariable): string {
  return typeof variable.value === 'string' ? variable.value : 'the database\'s private IP address, read once the database exists';
}

/**
 * The setup of one launch with its resource names, or null for a Blueprint without one. `resources`
 * are the launch's (`expandBlueprint`); a launch made before Blueprints set up their database lacks
 * the secrets, and has none.
 */
export function blueprintSetup(id: BlueprintId, resources: readonly BlueprintResource[]): BlueprintSetupPreview | null {
  const setup = blueprintSetups[id];
  const [, , , primary, database] = entries.find(entry => entry[0] === id)!;
  const byKey = (key: string) => resources.find(resource => resource.key === key);
  const db = byKey(database);
  const service = byKey(primary);
  if (!setup || !db || !service) return null;
  const secrets = setup.secrets.map(secret => ({ resource: byKey(secret.key), secret }));
  if (secrets.some(({ resource }) => resource?.resourceType !== 'secret')) return null;
  return {
    database: db.spec.name, service: service.spec.name, logicalDatabase: setup.logicalDatabase, user: setup.user,
    secrets: secrets.map(({ resource, secret }) => ({
      name: resource!.spec.name, variable: secret.variable, value: generatedValueLabel[secret.value],
    })),
    variables: setup.variables.map(variable => ({ name: variable.name, value: setupVariableLabel(variable) })),
    notes: [
      `Once ${db.spec.name} exists, the launch creates the logical database ${setup.logicalDatabase} and the database user `
        + `${setup.user} with a long random password, writes the generated values to the secrets below, and connects `
        + `${service.spec.name} to the database in one more change. Approving the launch approves that change too.`,
      'The generated values are made on your computer and stored only in Secret Manager: Soldeck never shows, logs or keeps them.',
      `If a step fails, Soldeck tries again (after 1, 2, 4… minutes, at most an hour, and at once when a change is applied in the Environment), `
        + `sets the user's password again and writes new versions, so the password and the secret always match. After ${BLUEPRINT_SETUP_MAX_TRIES} `
        + 'failed tries it stops; Try setup again on the Resources tab starts it again. Activity says what was made and what is missing.',
      'A value you set by hand in one of these secrets before the setup reaches it is kept: the setup writes the others.',
      ...(setup.urlOptions === undefined && setup.secrets.some(secret => secret.value === 'database-url') ? [NODE_POSTGRES_URL_NOTE] : []),
      SECRET_MANAGER_COST_NOTE,
    ],
  };
}

/**
 * The resources as they are once the launch has filled its secrets, for the cost estimate: a secret
 * the setup fills holds one stored version.
 */
export function blueprintCostResources(id: BlueprintId, resources: readonly BlueprintResource[]): BlueprintResource[] {
  const filled = new Set((blueprintSetup(id, resources)?.secrets ?? []).map(secret => secret.name));
  return resources.map(resource => resource.resourceType === 'secret' && filled.has(resource.spec.name)
    ? { ...resource, spec: { ...resource.spec, hasValue: true } } : resource);
}

/** The main service of these is fixed; the others offer "Who can reach it". */
const fixedExposure: Partial<Record<BlueprintId, ServiceExposure>> = {
  // Authenticated, not Internal: Internal accepts requests only from the project's own network, so
  // nobody could open the tool from a browser or with `gcloud run services proxy`. Callers still
  // need a Google account allowed to invoke it.
  'internal-admin-tool': 'authenticated',
};

/** The resource key of a blueprint's main service or job (`<prefix>-<key>` is its name). */
export function blueprintMainResourceKey(id: BlueprintId): string | undefined {
  return entries.find(item => item[0] === id)?.[3];
}

/** A step as one line of text, its command after it. */
function stepText(step: BlueprintStep): string {
  return step.command ? `${step.text} ${step.command}` : step.text;
}

/** Who can reach the main service of a blueprint: its fixed setting, the chosen one, or none for a job. */
function stepExposure(id: BlueprintId, chosen: ServiceExposure | undefined): ServiceExposure | null {
  if (id === 'scheduled-etl') return null;
  return fixedExposure[id] ?? chosen ?? DEFAULT_SERVICE_EXPOSURE;
}

/**
 * What to do once a launch is done, for the access chosen for the main service. An Authenticated
 * service cannot be opened by a plain browser visit (403), so it gets the `gcloud run services proxy`
 * command; an app's first visit (n8n's owner account, Umami's default sign-in) says what is at risk
 * while the service is Public. Names not known yet read as `<prefix>-<service>`, `<region>`, `<project>`.
 */
export function blueprintPostDeploySteps(id: BlueprintId, context: BlueprintStepContext = {}): BlueprintStep[] {
  const entry = entries.find(item => item[0] === id);
  if (!entry) return [];
  const [, , , primary, , , secret, secondary] = entry as readonly string[];
  const app = blueprintImages[id];
  const setup = blueprintSetups[id];
  const generated = new Set(setup?.secrets.map(item => item.key));
  const exposure = stepExposure(id, context.exposure);
  const proxy = exposure === 'authenticated'
    ? [{ text: AUTHENTICATED_PROXY_NOTE, command: serviceProxyCommand(
      context.serviceName || `<prefix>-${primary}`, context.region || '<region>', context.projectId || '<project>') }]
    : [];
  return [
    { text: 'In a Protected Environment, review the preview of changes and confirm it.' },
    ...(setup ? [{ text: `Once the database exists, the launch creates the logical database ${setup.logicalDatabase} and the user ${setup.user}, `
      + `fills ${setup.secrets.map(item => `<prefix>-${item.key}`).join(' and ')} and connects <prefix>-${primary} to the database `
      + `(${setup.secrets.map(item => item.variable).join(', ')}${setup.variables.length ? ', and the DB_ variables' : ''}). Nothing to do by hand.` }] : []),
    ...(secret && !app && !generated.has(secret) ? [{ text: `Set the value of <prefix>-${secret} from its Secret page (Set value) if your app needs it.` }] : []),
    ...proxy,
    ...(app ? [{ text: app.firstVisit[exposure ?? DEFAULT_SERVICE_EXPOSURE] }] : [{ text: 'Deploy and configure your application or workload.' }]),
    ...(secondary ? [{ text: `The main service calls the ${secondary} service at the address in ${serviceUrlEnvVarName('<prefix>-' + secondary)}, ` +
      'with a Google ID token for that address in the Authorization header (Bearer). On Cloud Run the token comes from the ' +
      'metadata server: http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity?audience=<the address>, ' +
      'with the header Metadata-Flavor: Google.' }] : []),
    ...(fixedExposure[id] === 'authenticated'
      ? [{ text: 'Callers sign in with a Google account allowed to invoke the service.' }]
      : []),
  ];
}

export const BLUEPRINT_CATALOG: readonly BlueprintDefinition[] = entries.map(([id, name, category, , db, bucket, secret, secondary]) => {
  const parameters: BlueprintParameter[] = [{ key: 'stackPrefix', label: 'Stack prefix', required: true, maxLength: 32 }];
  const job = id === 'scheduled-etl';
  if (!job && !fixedExposure[id]) {
    parameters.push({
      key: 'exposure', label: 'Who can reach it', options: ['internal', 'authenticated', 'public'], default: DEFAULT_SERVICE_EXPOSURE,
    });
  }
  if (db) {
    parameters.push({ key: 'databaseTier', label: 'Database tier', options: ['micro', 'small', 'medium'], default: 'micro' });
    parameters.push({ key: 'pointInTimeRecovery', label: 'Point-in-time recovery', default: databaseDefaults.pointInTimeRecovery,
      help: `Lets you restore the database to any moment of the last days, not only to a nightly backup. ${POINT_IN_TIME_RECOVERY_COST.note}` });
  }
  if (job) parameters.push({ key: 'schedule', label: 'Schedule (UTC)', default: defaultSchedule });
  // What the blueprint creates decides the permissions, as when each resource is added on its own.
  const requiredPermissions: string[] = [job ? createPermission.job : createPermission.service];
  if (db) requiredPermissions.push(createPermission.database);
  if (bucket) requiredPermissions.push(createPermission.bucket);
  if (secret) requiredPermissions.push(createPermission.secret);
  // The main service may call the second one: a Cloud Run invoker grant on it, which Public needs too.
  if (secondary) requiredPermissions.push(INVOKER_GRANT_PERMISSION);
  const app = blueprintImages[id];
  const setup = blueprintSetups[id];
  // The database setup: the logical database, the user and its password, and the secrets' new versions.
  if (setup) requiredPermissions.push(...setupPermissions);
  return {
    id, name, category, parameters, requiredPermissions, provisioningScope: 'infrastructure', version: 1,
    ...(app ? { image: {
      resourceKey: app.resourceKey, reference: app.reference, deployOnLaunch: app.deployOnLaunch, documentation: app.documentation,
    } } : {}),
    ...(setup ? { setup: {
      logicalDatabase: setup.logicalDatabase, user: setup.user,
      secrets: setup.secrets.map(entry => ({ ...entry })), variables: setup.variables.map(entry => ({ ...entry })),
    } } : {}),
    limitations: [
      ...(app ? app.limitations : ['Provisions infrastructure only. Application software is not installed.']),
      ...(secondary ? [`The ${secondary} service is Authenticated and has no public access: only the main service may call it ` +
        '(it gets the Cloud Run invoker role on this one service), and anyone else needs a Google account allowed to invoke it. ' +
        'No queue or topic is created between them.'] : []),
      ...(bucket ? ['The bucket name ends in five characters chosen for this launch, because bucket names are unique across all of Google Cloud.'] : []),
    ],
    postDeploySteps: blueprintPostDeploySteps(id).map(stepText),
    ...(app ? { publicExposureWarning: app.publicWarning } : {}),
    costEstimate: { currency: 'USD', period: 'month', notes: db
      ? `The Cloud SQL database is charged all month, from ${aboutUsd(cheapestDatabase)} a month (micro, 10 GB) depending on the region. `
        + 'The launch form shows the estimate for the project\'s region. Services, buckets and traffic are charged by use.'
      : 'Charged by use: nothing is kept running when idle. The launch form shows the estimate for the project\'s region.' },
  };
});

export function getBlueprintDefinition(id: string): BlueprintDefinition | undefined {
  return BLUEPRINT_CATALOG.find(blueprint => blueprint.id === id);
}

function object(input: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(key => !keys.includes(key))) {
    throw new BlueprintError('invalid_blueprint_request', 'Provide a Blueprint configuration containing only supported fields.');
  }
  return input as Record<string, unknown>;
}

/** Cloud Scheduler's own rules (cron-schedule.ts). */
function validSchedule(value: string) {
  return cronScheduleProblem(value) === null;
}

/** The exposure a request asked for: `exposure`, or the older `ingress` field (private: Internal, public: Authenticated). */
function requestedExposure(fields: Record<string, unknown>): ServiceExposure | undefined {
  const { exposure, ingress } = fields;
  if (exposure !== undefined && ingress !== undefined) {
    throw new BlueprintError('invalid_blueprint_params', 'Choose who can reach the service once.');
  }
  if (ingress !== undefined) {
    if (ingress !== 'private' && ingress !== 'public') throw new BlueprintError('invalid_blueprint_params', 'Choose public or private ingress.');
    return ingress === 'private' ? 'internal' : 'authenticated';
  }
  if (exposure !== undefined && exposure !== 'internal' && exposure !== 'authenticated' && exposure !== 'public') {
    throw new BlueprintError('invalid_blueprint_params', 'Choose Internal, Authenticated or Public for who can reach the service.');
  }
  return exposure;
}

function parseParams(blueprint: BlueprintDefinition, input: unknown): BlueprintParams {
  const hasExposure = blueprint.parameters.some(parameter => parameter.key === 'exposure');
  const fields = object(input, [...blueprint.parameters.map(parameter => parameter.key), ...(hasExposure ? ['ingress'] : [])]);
  const { stackPrefix, databaseTier, schedule, pointInTimeRecovery } = fields;
  if (typeof stackPrefix !== 'string' || !/^[a-z](?:[a-z0-9-]{0,30}[a-z0-9])?$/.test(stackPrefix) || stackPrefix.trim() !== stackPrefix) {
    throw new BlueprintError('invalid_blueprint_params', 'Use 1 to 32 lowercase letters, numbers or hyphens for the stack prefix. Start with a letter and end with a letter or number.');
  }
  const exposure = hasExposure ? requestedExposure(fields) : undefined;
  if (databaseTier !== undefined && databaseTier !== 'micro' && databaseTier !== 'small' && databaseTier !== 'medium') {
    throw new BlueprintError('invalid_blueprint_params', 'Choose a micro, small or medium database tier.');
  }
  if (pointInTimeRecovery !== undefined && typeof pointInTimeRecovery !== 'boolean') {
    throw new BlueprintError('invalid_blueprint_params', 'Set point-in-time recovery to true or false.');
  }
  if (schedule !== undefined && (typeof schedule !== 'string' || !validSchedule(schedule))) {
    throw new BlueprintError('invalid_blueprint_params', 'Enter a valid five-field cron schedule.');
  }
  return {
    stackPrefix,
    ...(hasExposure ? { exposure: exposure ?? DEFAULT_SERVICE_EXPOSURE } : {}),
    ...(blueprint.parameters.some(parameter => parameter.key === 'databaseTier') ? { databaseTier: databaseTier ?? 'micro' } : {}),
    ...(blueprint.parameters.some(parameter => parameter.key === 'pointInTimeRecovery')
      ? { pointInTimeRecovery: pointInTimeRecovery ?? databaseDefaults.pointInTimeRecovery } : {}),
    ...(blueprint.id === 'scheduled-etl' ? { schedule: (schedule ?? defaultSchedule).trim().replace(/[ \t]+/g, ' ') } : {}),
  };
}

function requireBlueprint(id: unknown) {
  const blueprint = typeof id === 'string' ? getBlueprintDefinition(id) : undefined;
  if (!blueprint) throw new BlueprintError('blueprint_not_found', 'Blueprint not found.', 404);
  return blueprint;
}

export function parseBlueprintPreviewRequest(input: unknown): BlueprintPreviewRequest {
  const { blueprintId, params, requestId } = object(input, ['blueprintId', 'params', 'requestId']);
  const blueprint = requireBlueprint(blueprintId);
  if (requestId !== undefined && !isUuid(requestId)) throw new BlueprintError('invalid_request_id', 'Provide a UUID requestId.');
  return {
    blueprintId: blueprint.id, params: parseParams(blueprint, params),
    ...(requestId === undefined ? {} : { requestId: requestId.toLowerCase() }),
  };
}

export function parseBlueprintLaunchRequest(input: unknown): BlueprintLaunchRequest {
  const { blueprintId, params, requestId, confirmPublicAccess, expectedDigest } = object(input,
    ['blueprintId', 'params', 'requestId', 'confirmPublicAccess', 'expectedDigest']);
  if (!isUuid(requestId)) throw new BlueprintError('invalid_request_id', 'Provide a UUID requestId.');
  if (confirmPublicAccess !== undefined && typeof confirmPublicAccess !== 'boolean') {
    throw new BlueprintError('invalid_blueprint_request', 'Set confirmPublicAccess to true or false.');
  }
  return {
    ...parseBlueprintPreviewRequest({ blueprintId, params }), requestId: requestId.toLowerCase(),
    ...(confirmPublicAccess === undefined ? {} : { confirmPublicAccess }),
    ...(expectedDigest === undefined ? {} : { expectedDigest }),
  };
}

/** Whether a Blueprint's resources include a Public service (anyone on the internet, without signing in). */
export function blueprintHasPublicService(resources: readonly BlueprintResource[]): boolean {
  return resources.some(resource => resource.resourceType === 'service' && resource.spec.allowUnauthenticated === true);
}

/**
 * The ending of a bucket name for one launch: five base-36 characters from a hash (32-bit FNV-1a) of
 * the requestId. The same launch always gets the same ending, so a preview and a repeated request
 * name the same bucket; another launch, in this project or any other, gets a different one.
 */
export function blueprintBucketSuffix(requestId: string): string {
  if (!isUuid(requestId)) throw new BlueprintError('invalid_request_id', 'Provide a UUID requestId.');
  let hash = 0x811c9dc5;
  for (const char of requestId.toLowerCase()) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return (hash % 36 ** BLUEPRINT_BUCKET_SUFFIX_LENGTH).toString(36).padStart(BLUEPRINT_BUCKET_SUFFIX_LENGTH, '0');
}

/**
 * Google refuses bucket names that start with "goog" or contain "google" or a close misspelling
 * (https://cloud.google.com/storage/docs/buckets#naming). Checked here so the launch is refused with
 * a plain reason instead of failing when the change is applied.
 */
function assertGoogleAcceptsBucketName(bucketName: string) {
  if (googleRefusesBucketName(bucketName)) {
    throw new BlueprintError('invalid_blueprint_params',
      'Google Cloud does not accept bucket names that start with "goog" or contain "google". Choose another stack prefix.');
  }
}

/**
 * The resources of one launch. `requestId` is the launch's: bucket names end in characters taken
 * from it (`blueprintBucketSuffix`), because bucket names are unique across all of Google Cloud.
 */
export function expandBlueprint(id: BlueprintId, input: unknown, requestId: string): BlueprintResource[] {
  const blueprint = requireBlueprint(id);
  const { stackPrefix, exposure, databaseTier, schedule, pointInTimeRecovery } = parseParams(blueprint, input);
  const [, , , primary, database, bucket, secret, secondary] = entries.find(entry => entry[0] === blueprint.id)!;
  const name = (key: string) => stackPrefix + '-' + key;
  const workload = { cpuPreset: '1', memoryPreset: '512Mi' };
  // The main service of a Blueprint with an application image gets the port, memory and variables that image needs.
  const app = blueprintImages[blueprint.id];
  const service = (key: string, access: ServiceExposure, invokers?: string[]): BlueprintResource => ({
    key, resourceType: 'service', spec: parseServiceSpec({
      ...workload, name: name(key), port: 8080, minInstances: 0, maxInstances: 3, ...exposureServiceFields(access),
      ...(invokers ? { invokers } : {}),
      ...(app && app.resourceKey === key ? app.service : {}),
    }),
  });
  const resources: BlueprintResource[] = blueprint.id === 'scheduled-etl'
    ? [{ key: primary, resourceType: 'job', spec: parseJobSpec({ ...workload, name: name(primary), schedule }) }]
    : [service(primary, fixedExposure[blueprint.id] ?? exposure ?? 'internal')];
  // The background worker or processor: Authenticated with no public access, and only the main
  // service may call it. Internal would refuse the main service's calls, which come over the internet.
  if (secondary) resources.push(service(secondary, 'authenticated', [name(primary)]));
  if (database) resources.push({ key: database, resourceType: 'database', spec: parseDatabaseSpec({
    name: name(database), postgresVersion: 'POSTGRES_16', tierPreset: databaseTier, storageGb: 10,
    boundWorkloads: [name(primary)], pointInTimeRecovery,
  }) });
  if (bucket) {
    const bucketName = name(bucket) + '-' + blueprintBucketSuffix(requestId);
    assertGoogleAcceptsBucketName(bucketName);
    resources.push({ key: bucket, resourceType: 'bucket', spec: parseBucketSpec({
      name: bucketName, storageClass: 'STANDARD', boundWorkloads: [name(primary)],
    }) });
  }
  // The secrets the database setup fills reach the main service under the variable the app reads
  // (the binding's chosen name, `variables`); the others under the secret's own name in capitals.
  const setup = blueprintSetups[blueprint.id];
  const secretKeys = [...new Set([...(secret ? [secret] : []), ...(setup?.secrets.map(entry => entry.key) ?? [])])];
  for (const key of secretKeys) {
    // Injected as an ordinary variable (`<PREFIX>_CONFIG`): the prefix must not make it a reserved name.
    // A secret the setup fills reaches the app only under its chosen variable, so its own name does not matter.
    if (setup?.secrets.some(entry => entry.key === key)) continue;
    const problem = secretNameProblem(name(key));
    if (problem) throw new BlueprintError('invalid_blueprint_params', problem.replace('Choose another name.', 'Choose another stack prefix.'));
  }
  for (const key of secretKeys) {
    const filled = setup?.secrets.find(entry => entry.key === key);
    resources.push({ key, resourceType: 'secret', spec: parseSecretMetadata({
      name: name(key), hasValue: false,
      boundWorkloads: secondary && !filled ? [name(primary), name(secondary)] : [name(primary)],
      ...(filled ? { variables: { [name(primary)]: filled.variable } } : {}),
    }) });
  }
  return resources;
}

/**
 * The image a launch deploys once the main service is set up, or null when the Blueprint deploys
 * none at launch. The server resolves `reference` to its digest when the launch is requested, and
 * carries the digest on the launch's change as the new service's first image, the same way the
 * Deploy page's first image travels with a new service.
 */
export function blueprintLaunchImage(id: BlueprintId, resources: readonly BlueprintResource[]):
  { resourceKey: string; serviceName: string; reference: string } | null {
  const image = getBlueprintDefinition(id)?.image;
  if (!image?.deployOnLaunch) return null;
  const service = resources.find(resource => resource.key === image.resourceKey && resource.resourceType === 'service');
  return service ? { resourceKey: image.resourceKey, serviceName: service.spec.name, reference: image.reference } : null;
}
