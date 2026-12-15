import { isUuid } from './applications';
import { cronScheduleProblem } from './cron-schedule';
import { aboutUsd, estimateCosts, type CostEstimate } from './cost-estimate';
import { PRICED_REGIONS, regionPrices } from './gcp-prices';
import {
  DEFAULT_SERVICE_EXPOSURE, exposureServiceFields, parseServiceSpec, serviceUrlEnvVarName,
  type ManagedResource, type ServiceExposure, type ServiceSpec, type StructuralChange,
} from './managed-resources';
import {
  googleRefusesBucketName, parseBucketSpec, parseDatabaseSpec, parseJobSpec, parseSecretMetadata, secretNameProblem,
  type BucketSpec, type DatabaseSpec, type JobSpec, type SecretMetadata,
} from './managed-extras';

const entries = [
  ['web-app-postgres', 'Web app with PostgreSQL', 'applications', 'web', 'db', '', 'config'],
  ['api-async-worker', 'API with async worker', 'applications', 'api', '', '', 'config', 'worker'],
  ['scheduled-etl', 'Scheduled ETL', 'automation', 'etl', '', 'data', 'config'],
  ['internal-admin-tool', 'Internal admin tool', 'applications', 'admin', 'db', '', 'config'],
  ['n8n-automation', 'n8n automation', 'automation', 'n8n', 'db', '', 'encryption-key'],
  ['self-hosted-analytics', 'Self-hosted analytics', 'analytics', 'analytics', 'db', '', 'config'],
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
  /** The approximate monthly cost of `resources` in the project's region (cost-estimate.ts). */
  cost: CostEstimate;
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

/** The permission to grant access to a Cloud Run service (Public, or another service allowed to call it). */
export const INVOKER_GRANT_PERMISSION = 'run.services.setIamPolicy';

/**
 * The application images, checked against each image's documentation:
 *
 * - n8n (https://docs.n8n.io/hosting/installation/server-setups/google-cloud-run/): listens on 5678;
 *   Cloud Run reserves `/healthz`, so n8n's health check moves to `/health`
 *   (`N8N_ENDPOINT_HEALTH=health`); reached over https (`N8N_PROTOCOL=https`); 2Gi of memory; a
 *   single instance, because n8n without queue mode is not built to run as several.
 * - Umami (https://docs.umami.is/docs): the PostgreSQL build listens on `PORT` (Cloud Run sets it to the
 *   container port, 3000) and needs `DATABASE_URL` and `APP_SECRET` before it starts, so the launch
 *   does not deploy it: you set both first.
 */
const blueprintImages: Partial<Record<BlueprintId, BlueprintImage & {
  service: { port: number; memoryPreset: ServiceSpec['memoryPreset']; maxInstances: number; env?: { name: string; value: string }[] };
  limitations: string[];
  postDeploySteps: string[];
}>> = {
  'n8n-automation': {
    resourceKey: 'n8n',
    reference: 'docker.io/n8nio/n8n:3.6.4',
    deployOnLaunch: true,
    documentation: 'https://docs.n8n.io/hosting/installation/server-setups/google-cloud-run/',
    service: {
      port: 5678, memoryPreset: '2Gi', maxInstances: 1,
      env: [
        { name: 'N8N_PORT', value: '5678' },
        { name: 'N8N_PROTOCOL', value: 'https' },
        { name: 'N8N_ENDPOINT_HEALTH', value: 'health' },
        { name: 'GENERIC_TIMEZONE', value: 'UTC' },
      ],
    },
    limitations: [
      'Deploys the n8n image docker.io/n8nio/n8n:3.6.4 once the service is set up. Soldeck pins the tag to its digest at launch, so what runs never changes on its own.',
      'Until you connect the database, n8n keeps workflows and credentials on the instance\'s own disk. Cloud Run discards that disk when the instance stops or a new revision starts, so connect the database before you build anything you want to keep.',
      'The service runs at most one instance: n8n without queue mode does not run as several. CPU is only allocated while a request is handled, so schedules and polling triggers run only while the service is handling requests.',
    ],
    postDeploySteps: [
      'To keep workflows, connect n8n to the database: on <prefix>-db create a user and a logical database (Connections), then set these variables on <prefix>-n8n: DB_TYPE=postgresdb, DB_POSTGRESDB_HOST (the database\'s private IP address), DB_POSTGRESDB_DATABASE and DB_POSTGRESDB_USER. Create a secret named db-postgresdb-password with the password and bind it to <prefix>-n8n: Soldeck passes it as DB_POSTGRESDB_PASSWORD.',
      'n8n reads its encryption key from N8N_ENCRYPTION_KEY. Soldeck passes a secret under its own name in capitals, so <prefix>-encryption-key arrives as <PREFIX>_ENCRYPTION_KEY, which n8n does not read. To set the key, create a secret named n8n-encryption-key with a long random value and bind it to <prefix>-n8n.',
    ],
  },
  'self-hosted-analytics': {
    resourceKey: 'analytics',
    reference: 'docker.io/umamisoftware/umami:3.5.1',
    deployOnLaunch: false,
    documentation: 'https://docs.umami.is/docs',
    service: { port: 3000, memoryPreset: '1Gi', maxInstances: 3 },
    limitations: [
      'Runs Umami (docker.io/umamisoftware/umami:3.5.1), an open-source web analytics app that stores its data in PostgreSQL. The launch does not deploy it yet: Umami does not start without DATABASE_URL and APP_SECRET, which only you can set.',
    ],
    postDeploySteps: [
      'On <prefix>-db create a user and a logical database for Umami (Connections).',
      'Create a secret named database-url with postgresql://USER:PASSWORD@PRIVATE_IP:5432/DATABASE, and a secret named app-secret with a long random value. Bind both to <prefix>-analytics: Soldeck passes them as DATABASE_URL and APP_SECRET.',
      'Deploy docker.io/umamisoftware/umami:3.5.1 to <prefix>-analytics (Deploy image on the service page). Soldeck pins the tag to its digest. Then sign in with Umami\'s first account, admin / umami, and change its password at once.',
    ],
  },
};

/** The main service of these is fixed; the others offer "Who can reach it". */
const fixedExposure: Partial<Record<BlueprintId, ServiceExposure>> = {
  // Authenticated, not Internal: Internal accepts requests only from the project's own network, so
  // nobody could open the tool from a browser or with `gcloud run services proxy`. Callers still
  // need a Google account allowed to invoke it.
  'internal-admin-tool': 'authenticated',
};

export const BLUEPRINT_CATALOG: readonly BlueprintDefinition[] = entries.map(([id, name, category, , db, bucket, secret, secondary]) => {
  const parameters: BlueprintParameter[] = [{ key: 'stackPrefix', label: 'Stack prefix', required: true, maxLength: 32 }];
  const job = id === 'scheduled-etl';
  if (!job && !fixedExposure[id]) {
    parameters.push({
      key: 'exposure', label: 'Who can reach it', options: ['internal', 'authenticated', 'public'], default: DEFAULT_SERVICE_EXPOSURE,
    });
  }
  if (db) parameters.push({ key: 'databaseTier', label: 'Database tier', options: ['micro', 'small', 'medium'], default: 'micro' });
  if (job) parameters.push({ key: 'schedule', label: 'Schedule (UTC)', default: defaultSchedule });
  // What the blueprint creates decides the permissions, as when each resource is added on its own.
  const requiredPermissions: string[] = [job ? createPermission.job : createPermission.service];
  if (db) requiredPermissions.push(createPermission.database);
  if (bucket) requiredPermissions.push(createPermission.bucket);
  if (secret) requiredPermissions.push(createPermission.secret);
  // The main service may call the second one: a Cloud Run invoker grant on it, which Public needs too.
  if (secondary) requiredPermissions.push(INVOKER_GRANT_PERMISSION);
  const app = blueprintImages[id];
  return {
    id, name, category, parameters, requiredPermissions, provisioningScope: 'infrastructure', version: 1,
    ...(app ? { image: {
      resourceKey: app.resourceKey, reference: app.reference, deployOnLaunch: app.deployOnLaunch, documentation: app.documentation,
    } } : {}),
    limitations: [
      ...(app ? app.limitations : ['Provisions infrastructure only. Application software is not installed.']),
      ...(secondary ? [`The ${secondary} service is Authenticated and has no public access: only the main service may call it ` +
        '(it gets the Cloud Run invoker role on this one service), and anyone else needs a Google account allowed to invoke it. ' +
        'No queue or topic is created between them.'] : []),
      ...(bucket ? ['The bucket name ends in five characters chosen for this launch, because bucket names are unique across all of Google Cloud.'] : []),
    ],
    postDeploySteps: [
      'In a Protected Environment, review the preview of changes and confirm it.',
      ...(secret && !app ? ['Set each secret value from its Secret page (Set value).'] : []),
      ...(app ? app.postDeploySteps : ['Deploy and configure your application or workload.']),
      ...(secondary ? [`The main service calls the ${secondary} service at the address in ${serviceUrlEnvVarName('<prefix>-' + secondary)}, ` +
        'with a Google ID token for that address in the Authorization header (Bearer). On Cloud Run the token comes from the ' +
        'metadata server: http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity?audience=<the address>, ' +
        'with the header Metadata-Flavor: Google.'] : []),
      ...(fixedExposure[id] === 'authenticated'
        ? ['Callers sign in with a Google account allowed to invoke the service. From your computer, open it with gcloud run services proxy.']
        : []),
    ],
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
  const { stackPrefix, databaseTier, schedule } = fields;
  if (typeof stackPrefix !== 'string' || !/^[a-z](?:[a-z0-9-]{0,30}[a-z0-9])?$/.test(stackPrefix) || stackPrefix.trim() !== stackPrefix) {
    throw new BlueprintError('invalid_blueprint_params', 'Use 1 to 32 lowercase letters, numbers or hyphens for the stack prefix. Start with a letter and end with a letter or number.');
  }
  const exposure = hasExposure ? requestedExposure(fields) : undefined;
  if (databaseTier !== undefined && databaseTier !== 'micro' && databaseTier !== 'small' && databaseTier !== 'medium') {
    throw new BlueprintError('invalid_blueprint_params', 'Choose a micro, small or medium database tier.');
  }
  if (schedule !== undefined && (typeof schedule !== 'string' || !validSchedule(schedule))) {
    throw new BlueprintError('invalid_blueprint_params', 'Enter a valid five-field cron schedule.');
  }
  return {
    stackPrefix,
    ...(hasExposure ? { exposure: exposure ?? DEFAULT_SERVICE_EXPOSURE } : {}),
    ...(blueprint.parameters.some(parameter => parameter.key === 'databaseTier') ? { databaseTier: databaseTier ?? 'micro' } : {}),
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
  const { stackPrefix, exposure, databaseTier, schedule } = parseParams(blueprint, input);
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
    boundWorkloads: [name(primary)],
  }) });
  if (bucket) {
    const bucketName = name(bucket) + '-' + blueprintBucketSuffix(requestId);
    assertGoogleAcceptsBucketName(bucketName);
    resources.push({ key: bucket, resourceType: 'bucket', spec: parseBucketSpec({
      name: bucketName, storageClass: 'STANDARD', boundWorkloads: [name(primary)],
    }) });
  }
  if (secret) {
    // Injected as an ordinary variable (`<PREFIX>_CONFIG`): the prefix must not make it a reserved name.
    const problem = secretNameProblem(name(secret));
    if (problem) throw new BlueprintError('invalid_blueprint_params', problem.replace('Choose another name.', 'Choose another stack prefix.'));
  }
  if (secret) resources.push({ key: secret, resourceType: 'secret', spec: parseSecretMetadata({
    name: name(secret), hasValue: false, boundWorkloads: secondary ? [name(primary), name(secondary)] : [name(primary)],
  }) });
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
