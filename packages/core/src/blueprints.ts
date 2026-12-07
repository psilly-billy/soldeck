import { isUuid } from './applications';
import {
  DEFAULT_SERVICE_EXPOSURE, exposureServiceFields, parseServiceSpec,
  type ManagedResource, type ServiceExposure, type ServiceSpec, type StructuralChange,
} from './managed-resources';
import {
  parseBucketSpec, parseDatabaseSpec, parseJobSpec, parseSecretMetadata,
  type BucketSpec, type DatabaseSpec, type JobSpec, type SecretMetadata,
} from './managed-extras';

const entries = [
  ['web-app-postgres', 'Web app with PostgreSQL', 'applications', 'web', 'db', '', 'config'],
  ['api-async-worker', 'API with async worker', 'applications', 'api', '', '', 'config', 'worker'],
  ['scheduled-etl', 'Scheduled ETL', 'automation', 'etl', '', 'data', 'config'],
  ['internal-admin-tool', 'Internal admin tool', 'applications', 'admin', 'db', '', 'config'],
  ['wordpress-cms', 'CMS infrastructure starter (WordPress)', 'content', 'cms', 'db', 'media', 'config'],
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
  notes: string;
}

export type BlueprintParameter =
  | { key: 'stackPrefix'; label: string; required: true; maxLength: 32 }
  /** "Who can reach it" of the primary service, as for a Deploy. Public needs `confirmPublicAccess`. */
  | { key: 'exposure'; label: string; options: readonly ServiceExposure[]; default: ServiceExposure }
  | { key: 'databaseTier'; label: string; options: readonly ['micro', 'small', 'medium']; default: 'micro' }
  | { key: 'schedule'; label: string; default: string };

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

export interface BlueprintPreviewRequest { blueprintId: BlueprintId; params: BlueprintParams }
export interface BlueprintLaunchRequest extends BlueprintPreviewRequest {
  requestId: string;
  /** The user confirmed PUBLIC_ACCESS_STATEMENT. Required when the primary service is Public. */
  confirmPublicAccess?: boolean;
}
export interface BlueprintPreviewResponse {
  blueprint: BlueprintDefinition;
  resources: BlueprintResource[];
  canLaunch: boolean;
  blockers: BlueprintErrorBody[];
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
export const BLUEPRINT_CATALOG: readonly BlueprintDefinition[] = entries.map(([id, name, category, , db, bucket, secret]) => {
  const parameters: BlueprintParameter[] = [{ key: 'stackPrefix', label: 'Stack prefix', required: true, maxLength: 32 }];
  if (id !== 'scheduled-etl' && id !== 'internal-admin-tool') {
    parameters.push({
      key: 'exposure', label: 'Who can reach it', options: ['internal', 'authenticated', 'public'], default: DEFAULT_SERVICE_EXPOSURE,
    });
  }
  if (db) parameters.push({ key: 'databaseTier', label: 'Database tier', options: ['micro', 'small', 'medium'], default: 'micro' });
  if (id === 'scheduled-etl') parameters.push({ key: 'schedule', label: 'Schedule (UTC)', default: defaultSchedule });
  const requiredPermissions = ['run.services.create'];
  if (db) requiredPermissions.push('cloudsql.instances.create');
  if (bucket) requiredPermissions.push('storage.buckets.create');
  return {
    id, name, category, parameters, requiredPermissions, provisioningScope: 'infrastructure', version: 1,
    limitations: ['Provisions infrastructure only. Application software is not installed.',
      ...(id === 'wordpress-cms' ? ['WordPress is not installed automatically.'] : [])],
    postDeploySteps: [
      'In a Protected Environment, review the preview of changes and confirm it.',
      ...(secret ? ['Set each secret value from its Secret page (Set value).'] : []),
      'Deploy and configure your application or workload.',
    ],
    costEstimate: { currency: 'USD', period: 'month', notes: db
      ? 'Cloud SQL incurs charges while the instance runs. Compute, storage and network charges depend on usage.'
      : 'Compute, storage and network charges depend on usage.' },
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

function validSchedule(value: string) {
  if (value.length > 128) return false;
  const fields = value.trim().split(/[ \t]+/);
  const bounds = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 6]];
  return fields.length === bounds.length && fields.every((field, index) => {
    const [min, max] = bounds[index];
    return field.split(',').every(part => {
      const match = /^(\*|\d{1,2})(?:-(\d{1,2}))?(?:\/(\d{1,2}))?$/.exec(part);
      if (!match) return false;
      const [, first, last, step] = match;
      const start = first === '*' ? min : Number(first);
      const end = last === undefined ? (first === '*' ? max : start) : Number(last);
      return !(first === '*' && last) && start >= min && end >= start && end <= max &&
        (step === undefined || ((first === '*' || last !== undefined) && Number(step) >= 1 && Number(step) <= max - min + 1));
    });
  });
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
  const { blueprintId, params } = object(input, ['blueprintId', 'params']);
  const blueprint = requireBlueprint(blueprintId);
  return { blueprintId: blueprint.id, params: parseParams(blueprint, params) };
}

export function parseBlueprintLaunchRequest(input: unknown): BlueprintLaunchRequest {
  const { blueprintId, params, requestId, confirmPublicAccess } = object(input, ['blueprintId', 'params', 'requestId', 'confirmPublicAccess']);
  if (!isUuid(requestId)) throw new BlueprintError('invalid_request_id', 'Provide a UUID requestId.');
  if (confirmPublicAccess !== undefined && typeof confirmPublicAccess !== 'boolean') {
    throw new BlueprintError('invalid_blueprint_request', 'Set confirmPublicAccess to true or false.');
  }
  return {
    ...parseBlueprintPreviewRequest({ blueprintId, params }), requestId: requestId.toLowerCase(),
    ...(confirmPublicAccess === undefined ? {} : { confirmPublicAccess }),
  };
}

/** Whether a Blueprint's resources include a Public service (anyone on the internet, without signing in). */
export function blueprintHasPublicService(resources: readonly BlueprintResource[]): boolean {
  return resources.some(resource => resource.resourceType === 'service' && resource.spec.allowUnauthenticated === true);
}

export function expandBlueprint(id: BlueprintId, input: unknown): BlueprintResource[] {
  const { stackPrefix, exposure, databaseTier, schedule } = parseParams(requireBlueprint(id), input);
  const [, , , primary, database, bucket, secret, secondary] = entries.find(entry => entry[0] === id)!;
  const name = (key: string) => stackPrefix + '-' + key;
  const workload = { cpuPreset: '1', memoryPreset: '512Mi' };
  const service = (key: string, access: ServiceExposure): BlueprintResource => ({
    key, resourceType: 'service', spec: parseServiceSpec({
      ...workload, name: name(key), port: 8080, minInstances: 0, maxInstances: 3, ...exposureServiceFields(access),
    }),
  });
  const resources: BlueprintResource[] = id === 'scheduled-etl'
    ? [{ key: primary, resourceType: 'job', spec: parseJobSpec({ ...workload, name: name(primary), schedule }) }]
    : [service(primary, exposure ?? 'internal')];
  // The background worker or processor is never reachable from outside the project.
  if (secondary) resources.push(service(secondary, 'internal'));
  if (database) resources.push({ key: database, resourceType: 'database', spec: parseDatabaseSpec({
    name: name(database), postgresVersion: 'POSTGRES_16', tierPreset: databaseTier, storageGb: 10,
    boundWorkloads: [name(primary)],
  }) });
  if (bucket) resources.push({ key: bucket, resourceType: 'bucket', spec: parseBucketSpec({
    name: name(bucket), storageClass: 'STANDARD', boundWorkloads: [name(primary)],
  }) });
  if (secret) resources.push({ key: secret, resourceType: 'secret', spec: parseSecretMetadata({
    name: name(secret), hasValue: false, boundWorkloads: secondary ? [name(primary), name(secondary)] : [name(primary)],
  }) });
  return resources;
}

